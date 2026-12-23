"""Commands execute only inside the owned hidden desktop and process job."""
from _ctypes import COMError
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import traceback

import psutil
import pythoncom
import pywintypes
import win32com.client.dynamic
import win32con
import win32gui
import win32process
from PIL import Image
from accessibility import Accessibility
from applications import APPLICATIONS, BY_EXECUTABLE, app_profile, application_launch, blender_bridge, describe_application, discover
from native import WindowCapture, frame, keyboard, pointer, pointer_geometry, windows, window_coordinates, window_dpi
from launcher import launch
from rpc_proxy import BridgeEndpoint, OwnedRelay, listening_endpoint

OUTPUT_LOCK = threading.Lock()


def emit(value):
    with OUTPUT_LOCK:
        print(json.dumps(value, ensure_ascii=False), flush=True)


class Workspace:
    def __init__(self, desktop, owner_pids):
        self.desktop = desktop
        self.apps = {}
        self.servers = {}
        self.focus = None
        self.accessibility = Accessibility()
        self.capture = WindowCapture()
        self.revision = 0
        self.pointer_frames = {}
        self.binding = Path(os.environ["TEMP"]) / "software-binding.json"
        self.binding.write_text("{}", encoding="utf-8")
        self.runtime_pids = set(owner_pids) | {os.getpid(), os.getppid()}
        self.owned_pids = set()
        self.processes = {}
        self.bridge_ports = {}
        self.blender_bridges = {}

    def pids(self):
        return self.owned_pids - self.runtime_pids

    def status(self):
        live = self.pids()
        observed = windows(live)
        for app in self.apps.values():
            app["exitCode"] = self.processes[app["id"]].poll()
            app["running"] = app["pid"] in live and app["exitCode"] is None
        return {"applications": list(self.apps.values()), "windows": observed}

    def launch(self, executable, args=None, bridge_port=None, *, api_command=None):
        path = Path(executable).resolve(strict=True)
        if path.suffix.lower() != ".exe":
            raise RuntimeError("请选择软件的 .exe 可执行文件")
        args = args or []
        descriptor = BY_EXECUTABLE.get(path.name.lower())
        if bridge_port is not None and (not descriptor or not descriptor.get("configurablePort")):
            raise RuntimeError("该软件不支持工作区独立桥接端口")
        managed_args, profile_env, multiple = application_launch(path, args, self.binding.parent)
        for app in self.apps.values():
            if app["path"].lower() == str(path).lower() and self.processes[app["id"]].poll() is None:
                if bridge_port is not None:
                    if app["id"] in self.blender_bridges:
                        raise RuntimeError("该 Blender 实例使用工作区分配的私有端口。")
                    self.bridge_ports[app["id"]] = bridge_port
                if descriptor and descriptor["binding"] == "com":
                    self.publish_binding()
                return app
        if descriptor and not multiple and self.active_application(descriptor["kind"]):
            raise RuntimeError("工作区已运行该软件的单实例版本。请保存并关闭对应实例后重试。")
        # The managed interpreter may have a venv launcher and controller
        # ancestors using the same executable. They are not user app instances.
        if not multiple:
            owned = self.pids() | self.runtime_pids
            for process in psutil.process_iter(["pid", "exe", "name"]):
                other = process.info["exe"]
                same_path = other and str(path).casefold() == other.casefold()
                process_name = Path(other).name if other else process.info["name"]
                same_family = descriptor and process_name and process_name.lower() in descriptor["executables"]
                same_app = same_path or same_family
                if same_app and process.pid not in owned:
                    raise RuntimeError("此软件已在其他桌面运行。请保存并关闭现有实例，再在工作区启动；不会接管它。")
        bridge = None
        if api_command and descriptor and descriptor.get("privateAddon"):
            bridge, bootstrap_args, bootstrap_env = blender_bridge(api_command, descriptor["privateAddon"], profile_env["BLENDER_USER_RESOURCES"])
            managed_args = [*managed_args, *bootstrap_args]
            profile_env.update(bootstrap_env)
        process = launch([str(path), *managed_args], self.desktop, cwd=str(path.parent),
                         environment={**os.environ, **profile_env})
        app = {**describe_application(path), "id": str(process.pid), "pid": process.pid, "running": True}
        self.apps[app["id"]] = app
        self.processes[app["id"]] = process
        self.bridge_ports.pop(app["id"], None)
        self.blender_bridges.pop(app["id"], None)
        if bridge_port is not None:
            self.bridge_ports[app["id"]] = bridge_port
        if bridge:
            self.blender_bridges[app["id"]] = bridge
        if descriptor and descriptor["binding"] == "com":
            self.publish_binding()
        emit({"event": "applicationLaunched", "application": app})
        return app

    def publish_binding(self):
        owned = {}
        for descriptor in APPLICATIONS.values():
            if descriptor["binding"] == "com":
                app = self.active_application(descriptor["kind"])
                if app:
                    owned[app["kind"]] = app["pid"]
        replacement = self.binding.with_suffix(".new")
        replacement.write_text(json.dumps(owned), encoding="utf-8")
        replacement.replace(self.binding)

    def prepare_stop(self, _params):
        closing = {}
        for window in windows(self.pids()):
            hwnd = int(window["id"])
            if window["dialog"] or win32gui.GetWindow(hwnd, win32con.GW_OWNER) or not win32gui.IsWindowEnabled(hwnd):
                continue
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            process = self.processes.get(str(pid))
            if process is None:
                continue
            try:
                win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
                closing[pid] = process
            except pywintypes.error:
                continue  # The window can disappear while its process exits.
        # The Host owns the stop deadline and releases the Job if an app waits for input.
        for process in closing.values():
            process.wait()
        return {"ok": True}

    def window(self, requested=None, prefer_dialog=False):
        choices = self.status()["windows"]
        if requested is not None:
            selected = next((window for window in choices if window["id"] == requested), None)
            if not selected:
                raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
            if prefer_dialog and not selected["dialog"]:
                pid = win32process.GetWindowThreadProcessId(int(selected["id"]))[1]
                dialog = next((window for window in choices if window["dialog"] and win32process.GetWindowThreadProcessId(int(window["id"]))[1] == pid), None)
                if dialog:
                    return dialog
            return selected
        dialogs = [window for window in choices if window["dialog"]]
        if dialogs:
            return dialogs[0]
        if not choices:
            raise RuntimeError("软件正在启动，尚未提供窗口画面")
        return max(choices, key=lambda w: (w["rect"][2] - w["rect"][0]) * (w["rect"][3] - w["rect"][1]))

    def solidworks(self):
        owned = next((app for app in self.apps.values() if app["kind"] == "solidworks" and app["running"]), None)
        if not owned:
            raise RuntimeError("请先在工作区启动 SOLIDWORKS")
        raw = pythoncom.GetActiveObject(pywintypes.IID("SldWorks.Application"))
        app = win32com.client.dynamic.Dispatch(raw.QueryInterface(pythoncom.IID_IDispatch))
        app._FlagAsMethod("GetProcessID")
        if int(app.GetProcessID()) != owned["pid"]:
            raise RuntimeError("SOLIDWORKS API 属于其他实例；没有操作该实例")
        return app

    def snapshot(self, params):
        selected = self.window(params.get("windowId"), prefer_dialog=True)
        mode = params.get("mode", "window")
        source = params.get("source", "user")
        pointer_frame = None
        if mode == "model" and not selected["dialog"]:
            app = self.solidworks()
            model = app.ActiveDoc
            if model is None:
                raise RuntimeError("SOLIDWORKS 尚未打开模型，请先建模或切换到软件窗口")
            destination = Path(os.environ["TEMP"]) / "software-model-view.jpg"
            model._FlagAsMethod("SaveAs3")
            if model.SaveAs3(str(destination), 0, 2) != 0 or not destination.is_file():
                raise RuntimeError("SOLIDWORKS 没有返回模型画面，请查看软件窗口中的提示")
            with Image.open(destination) as image:
                model._FlagAsMethod("GetTitle")
                result = frame(image.copy(), mode="model", windowId=selected["id"], title=model.GetTitle())
        else:
            hwnd = int(selected["id"])
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            if pid not in self.pids():
                raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
            observed_geometry = pointer_geometry(hwnd)
            image, quality = self.capture.capture(hwnd, pid)
            rect, mapping = pointer_geometry(hwnd)
            size = (rect[2] - rect[0], rect[3] - rect[1])
            if observed_geometry == (rect, mapping) and image.size == size:
                pointer_frame = (self.revision + 1, hwnd, pid, rect, mapping)
            result = frame(image, mode="window", windowId=selected["id"],
                           title=selected["title"], dpi=window_dpi(hwnd), **quality)
            if params.get("includeControls"):
                try:
                    result["controls"], result["controlsTruncated"] = self.accessibility.inspect(hwnd, pid, source)
                except (OSError, ImportError, RuntimeError, COMError, pywintypes.com_error) as error:
                    # Provider failure still leaves a usable window frame.
                    print(f"UI Automation observation failed: {error}", file=sys.stderr)
                    result["controlsUnavailable"] = True
        self.revision += 1
        self.pointer_frames[source] = pointer_frame
        return {**result, "seq": self.revision, "dialog": selected["dialog"]}

    def view(self, params):
        app = self.solidworks()
        model = app.ActiveDoc
        if model is None:
            raise RuntimeError("请先打开模型")
        model._FlagAsMethod("ShowNamedView2", "ViewZoomtofit2", "GraphicsRedraw2")
        model.ShowNamedView2("", {"front": 1, "top": 5, "right": 4, "isometric": 7}[params["preset"]])
        model.ViewZoomtofit2()
        model.GraphicsRedraw2()
        return {"ok": True}

    def input(self, params):
        selected = self.window(params["windowId"])
        if params.get("dialogOnly") and not selected["dialog"]:
            raise RuntimeError("对话框已经关闭，本次输入没有发送")
        hwnd = int(selected["id"])
        pid = win32process.GetWindowThreadProcessId(hwnd)[1]
        if pid not in self.pids():
            raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
        kind = params["kind"]
        if kind == "semantic":
            self.accessibility.execute(hwnd, pid, params)
            return {"ok": True, "delivery": "uia-pattern", "verification": "Inspect a fresh software_snapshot to confirm the control state."}
        delivery = "window-message"
        if kind in ("click", "doubleClick", "hover", "wheel"):
            rect, mapping = pointer_geometry(hwnd)
            width, height = rect[2] - rect[0], rect[3] - rect[1]
            source = params.get("source", "user")
            seq = params.get("frameSeq")
            if source == "agent" or seq is not None:
                receipt = self.pointer_frames.get(source)
                if (not receipt or receipt[1:] != (hwnd, pid, rect, mapping)
                        or seq is not None and seq != receipt[0]):
                    raise RuntimeError("请先读取或刷新软件窗口画面，再根据画面坐标执行操作")
            if any(not (0 <= x < width and 0 <= y < height)
                   for x, y in [(params["x"], params["y"]), *params.get("path", ())]):
                raise RuntimeError("画面尺寸已变化，请刷新后重试")
            target = pointer(hwnd, params, pid)
            if kind in ("click", "doubleClick"):
                self.focus = target
        else:
            target = self.focus
            if (not target or not win32gui.IsWindow(target)
                    or (target != hwnd and not win32gui.IsChild(hwnd, target))
                    or win32process.GetWindowThreadProcessId(target)[1] != pid):
                target = hwnd
            delivery = keyboard(hwnd, target, params, pid)
        return {"ok": True, "delivery": delivery, "verification": "Inspect a fresh software_snapshot; delivery is not proof the app accepted the action."}

    def resize(self, params):
        hwnd = int(self.window(params["windowId"])["id"])
        with window_coordinates(hwnd):
            win32gui.SetWindowPos(hwnd, 0, 0, 0, params["width"], params["height"], 0x0010 | 0x0004 | 0x0002)
        return {"ok": True}

    def live_application(self, app_id):
        app = self.apps.get(app_id)
        return app if app and self.processes[app_id].poll() is None else None

    def active_application(self, kind):
        matches = [app for app in self.apps.values() if app["kind"] == kind and self.live_application(app["id"])]
        if len(matches) > 1:
            raise RuntimeError("工作区有多个相同类型的软件实例；请关闭未使用的实例，或通过对应窗口操作。")
        return matches[0] if matches else None

    def bridge_endpoint(self, descriptor, app_id):
        app = self.live_application(app_id)
        if not app or app["kind"] != descriptor["kind"]:
            return None
        private = self.blender_bridges.get(app_id)
        if private:
            port = private.state(app["pid"]).get("port")
            if port and listening_endpoint(app["pid"], port, port, direct_owner=True):
                return BridgeEndpoint(app["pid"], port, private.authenticate)
            return None
        port = self.bridge_ports.get(app_id)
        start, end = (port, port) if port is not None else descriptor["ports"]
        return listening_endpoint(app["pid"], start, end, direct_owner=descriptor.get("directOwner", False))

    def bound_bridge_endpoint(self, descriptor, binding):
        app_id, process = binding["appId"], binding["process"]
        if process is not None and self.processes.get(app_id) is process:
            return self.bridge_endpoint(descriptor, app_id)
        return None

    def rpc(self, request_id, params):
        package = params["packageId"]
        descriptor = APPLICATIONS[package]
        server_key = package + ":" + params["clientId"]
        message = params["message"]
        kind = descriptor["kind"]
        spec = params["server"]
        environment = {key.upper(): value for key, value in os.environ.items()}
        environment.update({key.upper(): value for key, value in spec.get("env", {}).items()})
        for key in list(environment):
            if key.startswith("TRYLO_SOFTWARE_") or key == "TRYLO_FREECAD_PROXY_PORT":
                del environment[key]
        environment["PYTHONIOENCODING"] = "utf-8"
        prog_id = descriptor.get("progIdEnv")
        if prog_id:
            if environment.get(prog_id, descriptor["progId"]).casefold() != descriptor["progId"].casefold():
                raise RuntimeError("自定义 CAD_PROGID 尚无独立进程绑定。")
            environment[prog_id] = descriptor["progId"]
        server = self.servers.get(server_key)
        binding = server["binding"] if server else {"appId": None, "process": None}
        # Transport discovery is read-only. Each TCP client keeps the specific
        # instance it first used. Another running version cannot retarget it.
        if (message.get("method") == "tools/call" and descriptor["binding"] != "local-files"
                and not message.get("params", {}).get("name", "").startswith("cadstudio_")):
            app_id = binding["appId"]
            if app_id:
                app = self.live_application(app_id)
                if not app or self.processes.get(app_id) is not binding["process"]:
                    self.rpc_close({"key": server_key})
                    raise RuntimeError("软件 API 绑定的实例已退出；请确认新窗口后再试。本次操作没有投递。")
            else:
                app = self.active_application(kind)
            if not app:
                installed = next((item for item in discover() if item["kind"] == kind), None)
                if not installed:
                    raise RuntimeError("未发现所需软件，请从软件工作区选择其可执行文件")
                app = self.launch(installed["path"], api_command=spec["command"])
            binding.update(appId=app["id"], process=self.processes[app["id"]])
            if descriptor["binding"] == "tcp" and not self.bridge_endpoint(descriptor, app["id"]):
                private = self.blender_bridges.get(app["id"])
                if private:
                    error = private.state(app["pid"]).get("error")
                    reason = {
                        "dependency": "当前 Blender 的 Python 缺少固定插件所需的依赖。",
                        "package-dependencies": "工作区 Blender 插件的固定依赖缺失或校验失败，请修复工具包。",
                        "startup": "工作区 Blender 插件启动失败。",
                    }.get(error, "工作区 Blender 私有桥接尚未就绪，请确认窗口后重试。")
                    raise RuntimeError(reason + "本次操作没有投递。")
                raise RuntimeError("工作区实例尚未启动独立的本地桥接端口。请在该窗口安装或启用插件并检查端口；不会连接其他实例。")
        if descriptor.get("launchTool") and message.get("method") == "tools/call" and message.get("params", {}).get("name") == descriptor["launchTool"]:
            raise RuntimeError("请用 software_open 启动独立 KiCad 窗口；此环境的 API 使用文件模式。")
        if server is None:
            relay = None
            if descriptor["binding"] == "com":
                environment.update(TRYLO_SOFTWARE_BINDING=str(self.binding), TRYLO_SOFTWARE_APP_KIND=kind,
                                   TRYLO_SOFTWARE_COM_PROGID=descriptor["progId"],
                                   TRYLO_SOFTWARE_COM_PID_SOURCE=descriptor["pidSource"])
            elif descriptor["binding"] == "tcp":
                relay = OwnedRelay(lambda: self.bound_bridge_endpoint(descriptor, binding), direct_owner=descriptor.get("directOwner", False))
                environment.update({key: value.format(port=relay.port) for key, value in descriptor["proxyEnv"].items()})
            if descriptor["binding"] == "local-files":
                environment.update(descriptor.get("proxyEnv", {}))
            environment.update(app_profile(descriptor, self.binding.parent / "api-profiles" / kind))
            if descriptor["binding"] == "com" or "TRYLO_FREECAD_PROXY_PORT" in descriptor.get("proxyEnv", {}):
                guard = str(Path(__file__).with_name("guard"))
                environment["PYTHONPATH"] = os.pathsep.join(filter(None, (guard, environment.get("PYTHONPATH"))))
            try:
                child = launch([spec["command"], *spec["args"]], self.desktop, environment=environment, pipes=True)
                if relay:
                    relay.start(child)
            except Exception:
                if relay:
                    relay.close()
                raise
            bootstrap = message.get("method") != "initialize" and params.get("initialize") is not None
            server = {"process": child, "pending": {}, "binding": binding,
                      "next": 0, "ready": not bootstrap, "queue": [], "lock": threading.Lock(), "relay": relay}
            self.servers[server_key] = server

            def receive():
                try:
                    for line in child.stdout:
                        value = json.loads(line)
                        if value.get("id") == "__trylo_initialize":
                            if "error" in value:
                                raise RuntimeError("软件 API 重连初始化失败：" + str(value["error"]))
                            with server["lock"]:
                                child.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
                                server["ready"] = True
                                for queued in server["queue"]:
                                    child.stdin.write(json.dumps(queued) + "\n")
                                server["queue"].clear()
                                child.stdin.flush()
                            continue
                        pending = server["pending"].pop(value.get("id"), None)
                        if pending:
                            caller, original_id = pending
                            emit({"id": caller, "result": {**value, "id": original_id}})
                finally:
                    if relay:
                        relay.close()
                    for caller, _ in list(server["pending"].values()):
                        emit({"id": caller, "error": "软件 API 服务已断开；该调用的结果未知，请先检查当前模型，再决定后续操作。"})
                    server["pending"].clear()
                    if self.servers.get(server_key) is server:
                        del self.servers[server_key]

            threading.Thread(target=receive, daemon=True).start()
            if bootstrap:
                child.stdin.write(json.dumps({"jsonrpc": "2.0", "id": "__trylo_initialize", "method": "initialize", "params": params["initialize"]}) + "\n")
                child.stdin.flush()
        server = self.servers[server_key]
        outgoing = message.copy()
        if message.get("method") == "notifications/cancelled":
            original = message.get("params", {}).get("requestId")
            translated = next((key for key, (_, value) in server["pending"].items() if value == original), None)
            if translated:
                outgoing["params"] = {**message["params"], "requestId": translated}
        if "id" in message:
            server["next"] += 1
            outgoing["id"] = str(server["next"])
            server["pending"][outgoing["id"]] = (request_id, message["id"])
        with server["lock"]:
            if server["ready"]:
                server["process"].stdin.write(json.dumps(outgoing) + "\n")
                server["process"].stdin.flush()
            else:
                server["queue"].append(outgoing)
        return "deferred" if "id" in message else {"ok": True}

    def rpc_close(self, params):
        server = self.servers.pop(params["key"], None)
        if server:
            if server["relay"]:
                server["relay"].close()
            server["process"].terminate()
        return {"ok": True}


def main():
    bootstrap = json.loads(sys.stdin.readline())
    pythoncom.CoInitialize()
    workspace = Workspace(bootstrap["desktop"], bootstrap["ownerPids"])
    emit({"event": "ready"})
    for line in sys.stdin:
        request = json.loads(line)
        workspace.owned_pids = set(request.get("ownedPids", []))
        try:
            operation, params = request["operation"], request.get("params", {})
            if operation == "discover":
                result = {"applications": discover()}
            elif operation == "launch":
                result = workspace.launch(params["path"], params.get("args"), params.get("bridgePort"))
            elif operation == "rpc":
                result = workspace.rpc(request["id"], params)
            else:
                result = getattr(workspace, operation)(params) if operation != "status" else workspace.status()
            if result != "deferred":
                emit({"id": request["id"], "result": result})
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            emit({"id": request["id"], "error": str(error)})
        pythoncom.PumpWaitingMessages()


if __name__ == "__main__":
    main()
