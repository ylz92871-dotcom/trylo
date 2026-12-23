"""Installed application discovery; launch targets are never shell commands."""
from dataclasses import dataclass, field
import glob
import hashlib
import json
import os
from pathlib import Path
import secrets
import uuid
import winreg

import pythoncom
import pywintypes
import win32api
from win32com.shell import shell, shellcon

from blender_bootstrap import ACCEPTED, ADDON_ENV, DIGEST_ENV, PACKAGE_ROOT_ENV, PROOF_BYTES, RECEIPT_ENV, TOKEN_ENV, read_pinned_source

SHELL_LINK_RAW_PATH = 4  # IShellLink::GetPath SLGP_RAWPATH
APPLICATIONS = json.loads(Path(__file__).with_name("registry.json").read_text(encoding="utf-8"))
BY_EXECUTABLE = {name: app for app in APPLICATIONS.values() for name in app["executables"]}


@dataclass(frozen=True)
class BlenderBridge:
    receipt: Path
    proof: bytes = field(repr=False)

    def authenticate(self, peer):
        peer.sendall(self.proof)
        return peer.recv(1) == ACCEPTED

    def state(self, pid):
        try:
            data = json.loads(self.receipt.read_text(encoding="ascii"))
        except (OSError, ValueError):
            return {}
        if not isinstance(data, dict) or type(data.get("pid")) is not int or data["pid"] != pid:
            return {}
        port = data.get("port")
        if type(port) is int and 1 <= port <= 65535:
            return {"pid": pid, "port": port}
        error = data.get("error")
        return {"pid": pid, "error": error} if isinstance(error, str) else {}


def blender_bridge(command, addon, profile):
    executable = Path(command).resolve(strict=True)
    if executable.name.lower() != "blender-mcp.exe" or executable.parent.name.lower() != "scripts":
        raise RuntimeError("Blender MCP 包缺少受支持的私有插件入口。")
    venv = executable.parent.parent
    try:
        source = (venv / addon["relativePath"]).resolve(strict=True)
        if not source.is_relative_to(venv):
            raise ValueError("Blender add-on is outside the managed package")
        read_pinned_source(source, addon["sha256"])
    except (OSError, ValueError) as error:
        raise RuntimeError("Blender MCP 的固定插件文件缺失或完整性校验失败，请修复工具包后重试。") from error
    bridge = BlenderBridge(Path(profile) / f"bridge-{uuid.uuid4().hex}.json", secrets.token_bytes(PROOF_BYTES))
    args = ["--factory-startup", "--disable-autoexec", "--python", str(Path(__file__).with_name("blender_bootstrap.py"))]
    env = {ADDON_ENV: str(source), DIGEST_ENV: addon["sha256"], RECEIPT_ENV: str(bridge.receipt), TOKEN_ENV: bridge.proof.hex()}
    if addon.get("dependencyWheels"):
        env[PACKAGE_ROOT_ENV] = str(venv.parent)
    return bridge, args, env


def describe_application(path, name=None):
    app = BY_EXECUTABLE.get(path.name.lower())
    return {"path": str(path), "name": app["name"] if app else name or path.stem,
            "kind": app["kind"] if app else "application"}


def application_launch(path, arguments, workspace_directory):
    app = BY_EXECUTABLE.get(path.name.lower())
    if not app:
        vscode = vscode_launch_arguments(path, arguments, workspace_directory)
        return (vscode or arguments), {}, vscode is not None
    protected = set(app.get("ownedFlags", []))
    for argument in arguments:
        if argument == "--":
            break
        option = argument.partition("=")[0].lower()
        if option in protected or any(len(flag) == 2 and option.startswith(flag) for flag in protected):
            raise RuntimeError("软件由工作区设置独立配置目录，请移除覆盖该目录的启动参数。")
    profile = workspace_directory / app["kind"]
    if app.get("multiple"):
        identity = hashlib.sha256(os.path.normcase(str(path)).encode("utf-8")).hexdigest()[:16]
        profile /= identity
    env = app_profile(app, profile)
    prefix = [argument.format(profile=profile) for argument in app.get("launchArgs", [])]
    return [*prefix, *arguments], env, app.get("multiple", False)


def app_profile(app, profile):
    env = {key: value.format(profile=profile) for key, value in app.get("profileEnv", {}).items()}
    for directory in env.values():
        Path(directory).mkdir(parents=True, exist_ok=True)
    return env


def vscode_launch_arguments(path, arguments, workspace_directory):
    if path.name.lower() != "code.exe" or (path.parent / "data").is_dir() or os.environ.get("VSCODE_PORTABLE"):
        return None
    try:
        translations = win32api.GetFileVersionInfo(str(path), r"\VarFileInfo\Translation")
        products = [win32api.GetFileVersionInfo(str(path),
                    rf"\StringFileInfo\{language:04x}{codepage:04x}\ProductName") for language, codepage in translations]
    except pywintypes.error:
        return None  # Use the ordinary launcher for unidentified executables.
    if "Visual Studio Code" not in products:
        return None

    for argument in arguments:
        if argument == "--":
            break
        if argument.split("=", 1)[0] in ("--user-data-dir", "--extensions-dir"):
            raise RuntimeError("VS Code 使用工作区独立配置，请移除自定义 user-data-dir 或 extensions-dir 启动参数后重试。")
    profile = workspace_directory / "vscode"
    return ["--user-data-dir", str(profile / "user-data"), "--extensions-dir", str(profile / "extensions"),
            "--disable-gpu", *arguments]


def registered_paths():
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                with winreg.OpenKey(hive, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths", 0, winreg.KEY_READ | view) as key:
                    for index in range(winreg.QueryInfoKey(key)[0]):
                        try:
                            with winreg.OpenKey(key, winreg.EnumKey(key, index)) as child:
                                yield winreg.QueryValue(child, None)
                        except OSError:
                            continue
            except OSError:
                continue
    for progid in (app["progId"] for app in APPLICATIONS.values() if app["binding"] == "com"):
        try:
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, progid + r"\CLSID") as key:
                clsid = winreg.QueryValue(key, None)
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, "CLSID\\" + clsid + r"\LocalServer32") as key:
                command = winreg.QueryValue(key, None)
                end = command.lower().find(".exe")
                if end >= 0:
                    yield command[:end + 4]
        except OSError:
            continue


def shell_folder(folder):
    try:
        return Path(shell.SHGetFolderPath(0, folder, None, 0))
    except pythoncom.com_error:
        return None  # This Windows profile may not supply the folder.


def start_menu_programs():
    for programs_id, startup_id in ((shellcon.CSIDL_PROGRAMS, shellcon.CSIDL_STARTUP),
                                    (shellcon.CSIDL_COMMON_PROGRAMS, shellcon.CSIDL_COMMON_STARTUP)):
        programs = shell_folder(programs_id)
        if programs is None:
            continue
        startup = shell_folder(startup_id)
        for directory, folders, files in os.walk(programs):
            folders[:] = sorted(folder for folder in folders if Path(directory, folder) != startup)
            for file in sorted(files):
                shortcut = Path(directory, file)
                if shortcut.suffix.lower() != ".lnk":
                    continue
                try:
                    link = pythoncom.CoCreateInstance(shell.CLSID_ShellLink, None, pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink)
                    link.QueryInterface(pythoncom.IID_IPersistFile).Load(str(shortcut))
                    # Only advertise launch targets representable by the existing path-only picker.
                    if not link.GetArguments().strip():
                        yield link.GetPath(SHELL_LINK_RAW_PATH)[0], shortcut.stem
                except pythoncom.com_error:
                    continue  # An unreadable link must not hide other applications.


def discover(*, include_shortcuts=True):
    found = {}

    def add(value, name=None):
        path = Path(os.path.expandvars(str(value).strip().strip('"')))
        if not path.is_absolute() or path.suffix.lower() != ".exe":
            return
        key = os.path.normcase(str(path))
        if key not in found and path.is_file():
            found[key] = describe_application(path, name)

    if include_shortcuts:
        for value, name in start_menu_programs():
            add(value, name)
    for value in registered_paths():
        add(value)
    for app in APPLICATIONS.values():
        for location in app.get("locations", []):
            for value in glob.glob(os.path.expandvars(location)):
                add(value)
    return sorted(found.values(), key=lambda app: (app["kind"] == "application", app["name"].casefold()))
