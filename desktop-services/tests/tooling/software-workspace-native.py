"""Windows unit tests for capture quality and isolated input message encoding."""
import os
from pathlib import Path
import socket
import threading
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch

from PIL import Image
import win32con

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "software-workspace"))
import native
from rpc_proxy import BridgeEndpoint, OwnedRelay


class CaptureTests(unittest.TestCase):
    def test_detects_uniform_frames_without_mistaking_small_details_for_blank(self):
        for color, reason in (((0, 0, 0), "black"), ((255, 255, 255), "white"), ((30, 40, 50), "solid-color")):
            image = Image.new("RGB", (801, 603), color)
            self.assertEqual(native.blank_reason(image), reason)
            image.putpixel((511, 379), (25, 50, 100))
            self.assertIsNone(native.blank_reason(image))


    def test_blocked_print_window_does_not_block_fallback_or_enqueue_more_paints(self):
        started, release = threading.Event(), threading.Event()
        attempts = []
        image = Image.new("RGB", (2, 2), "white")
        image.putpixel((0, 0), (15, 25, 35))

        def render(hwnd, pid, method):
            attempts.append((hwnd, pid, method))
            if method == "PrintWindow":
                started.set()
                release.wait(5)
                return Image.new("RGB", (2, 2), "black")
            return image if method == "BitBlt" else None

        with patch.object(native.USER, "SetThreadDesktop", return_value=True):
            capture = native.WindowCapture(print_timeout=0.05)
            with patch.object(capture, "render", side_effect=render):
                try:
                    _, first = capture.capture(101, 99)
                    self.assertTrue(started.wait(1))
                    _, second = capture.capture(102, 99)
                    self.assertEqual(first, {"captureMethod": "BitBlt", "captureDegraded": False})
                    self.assertEqual(second, first)
                    self.assertEqual([attempt for attempt in attempts if attempt[2] == "PrintWindow"], [(101, 99, "PrintWindow")])
                finally:
                    release.set()


    def test_unavailable_uia_provider_keeps_captured_pixels(self):
        from worker import Workspace
        import worker

        workspace = Workspace.__new__(Workspace)
        workspace.window = lambda *_args, **_options: {"id": "41", "title": "fixture", "dialog": False}
        workspace.pids = lambda: {99}
        workspace.revision = 0
        workspace.pointer_frames = {}
        workspace.capture = SimpleNamespace(capture=lambda *_args: (Image.new("RGB", (2, 2)), {"captureDegraded": True}))
        workspace.accessibility = SimpleNamespace(inspect=unavailable_controls)
        with (patch.object(worker.win32process, "GetWindowThreadProcessId", return_value=(4, 99)),
              patch.object(worker, "pointer_geometry", return_value=((0, 0, 2, 2), ((0, 0), (1, 1)))),
              patch.object(worker, "window_dpi", return_value=96),
              patch.object(worker.sys, "stderr")):
            result = workspace.snapshot({"includeControls": True})
        self.assertTrue(result["controlsUnavailable"])
        self.assertTrue(result["data"])


def unavailable_controls(*_args):
    from _ctypes import COMError
    raise COMError(-2147220991, "fixture UIA provider unavailable", None)


class InputTests(unittest.TestCase):
    def test_double_click_preserves_middle_button_and_modifier_state(self):
        action = {"kind": "doubleClick", "button": "middle", "x": 1, "y": 2, "modifiers": ["Ctrl", "Shift"]}
        with (patch.object(native, "screen_point", return_value=(1, 2)),
              patch.object(native, "target_at", return_value=(42, (3, 4))),
              patch.object(native, "window_coordinates") as coordinates,
              patch.object(native.win32gui, "PostMessage") as post):
            self.assertEqual(native.pointer(41, action, 100), 42)
        coordinates.assert_called_once_with(42)
        flags = win32con.MK_CONTROL | win32con.MK_SHIFT
        self.assertEqual([call.args for call in post.call_args_list], [
            (42, win32con.WM_MBUTTONDOWN, flags | win32con.MK_MBUTTON, 0x40003),
            (42, win32con.WM_MBUTTONUP, flags, 0x40003),
            (42, win32con.WM_MBUTTONDBLCLK, flags | win32con.MK_MBUTTON, 0x40003),
            (42, win32con.WM_MBUTTONUP, flags, 0x40003),
        ])

    def test_shortcuts_release_modifiers_and_alt_f4_only_closes_selected_window(self):
        with patch.object(native, "post_key") as post:
            self.assertEqual(native.keyboard(41, 42, {"kind": "key", "key": "Ctrl+Shift+S"}, 100),
                             "window-message")
        self.assertEqual([call.args for call in post.call_args_list], [
            (42, "Ctrl", True), (42, "Shift", True), (42, "S", True),
            (42, "S", False), (42, "Shift", False), (42, "Ctrl", False),
        ])
        with patch.object(native.win32gui, "PostMessage") as post:
            self.assertEqual(native.keyboard(41, 42, {"kind": "key", "key": "Alt+F4"}, 100),
                             "window-message")
        post.assert_called_once_with(41, win32con.WM_SYSCOMMAND, win32con.SC_CLOSE, 0)


    def test_agent_pointer_rejects_a_model_frame_stale_geometry_and_outside_drag(self):
        import worker

        workspace = worker.Workspace.__new__(worker.Workspace)
        workspace.window = lambda *_args, **_options: {"id": "41", "rect": (0, 0, 10, 10), "dialog": False}
        workspace.pids = lambda: {99}
        workspace.focus = None
        rect = (0, 0, 10, 10)
        geometry = ((0, 0), (10, 10))
        workspace.pointer_frames = {}
        click = {"windowId": "41", "source": "agent", "kind": "click", "x": 1, "y": 2}
        with (patch.object(worker.win32process, "GetWindowThreadProcessId", return_value=(4, 99)),
              patch.object(worker, "pointer_geometry", return_value=(rect, geometry)),
              patch.object(worker, "pointer", return_value=41) as pointer):
            with self.assertRaisesRegex(RuntimeError, "软件窗口画面"):
                workspace.input(click)
            workspace.pointer_frames["agent"] = (7, 41, 99, rect, geometry)
            with self.assertRaisesRegex(RuntimeError, "软件窗口画面"):
                workspace.input({**click, "frameSeq": 6})
            with self.assertRaisesRegex(RuntimeError, "画面尺寸已变化"):
                workspace.input({**click, "path": [[10, 2]]})
            pointer.assert_not_called()
            self.assertTrue(workspace.input({**click, "frameSeq": 7})["ok"])
            pointer.assert_called_once()


class RelayTests(unittest.TestCase):
    def test_listener_discovery_is_limited_to_own_windows_job(self):
        import subprocess
        import uuid
        import win32api
        import win32job

        runtime = Path(__file__).resolve().parents[2] / "toolchain" / "software-workspace"
        check = """
import os
import socket
import sys
from types import SimpleNamespace

assert sys.stdin.readline() == 'start\\n'
sys.path.insert(0, sys.argv[1])
from rpc_proxy import BridgeEndpoint, OwnedRelay, listening_endpoint

outside_pid, outside_port = map(int, sys.argv[2:])
with socket.create_server(('127.0.0.1', 0)) as listener:
    inside_port = listener.getsockname()[1]
    assert listening_endpoint(os.getpid(), inside_port, inside_port) == BridgeEndpoint(os.getpid(), inside_port)
    assert listening_endpoint(outside_pid, outside_port, outside_port) is None, 'listener from another Job was admitted'

relay = OwnedRelay(lambda: BridgeEndpoint(outside_pid, outside_port))
relay.start(SimpleNamespace(pid=os.getpid()))
try:
    with socket.create_connection(('127.0.0.1', relay.port), timeout=3) as client:
        try:
            client.sendall(b'fixture')
            assert client.recv(16) == b''
        except ConnectionResetError:
            pass  # Windows can reset a connection with unread request bytes.
finally:
    relay.close()
"""
        with socket.create_server(("127.0.0.1", 0)) as outside:
            port = outside.getsockname()[1]
            job = win32job.CreateJobObject(None, f"TryloRelayTest_{uuid.uuid4().hex}")
            try:
                arguments = [sys.executable, "-B", "-c", check, str(runtime), str(os.getpid()), str(port)]
                with subprocess.Popen(arguments, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                      text=True, creationflags=subprocess.CREATE_NO_WINDOW) as child:
                    access = win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE
                    handle = win32api.OpenProcess(access, False, child.pid)
                    try:
                        win32job.AssignProcessToJobObject(job, handle)
                    finally:
                        handle.Close()
                    try:
                        _, error = child.communicate("start\n", timeout=10)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.communicate()
                        raise
                    self.assertEqual(child.returncode, 0, error)
                outside.setblocking(False)
                with self.assertRaises(BlockingIOError):
                    outside.accept()
            finally:
                job.Close()

    def test_same_kind_instances_keep_separate_profiles_and_bridge_ports(self):
        import applications
        import worker

        with patch.object(applications, "app_profile", side_effect=lambda _app, profile: {"profile": profile}):
            _, first, _ = applications.application_launch(Path("build-one/blender.exe"), [], Path("workspace"))
            _, second, _ = applications.application_launch(Path("build-two/blender.exe"), [], Path("workspace"))
        self.assertNotEqual(first["profile"], second["profile"])
        self.assertEqual(first["profile"].parent, Path("workspace/blender"))
        workspace = worker.Workspace.__new__(worker.Workspace)
        workspace.apps = {str(pid): {"id": str(pid), "pid": pid, "kind": "blender"} for pid in (10, 20)}
        workspace.processes = {pid: SimpleNamespace(poll=lambda: None) for pid in workspace.apps}
        workspace.bridge_ports = {"10": 9991, "20": 9992}
        workspace.blender_bridges = {}
        descriptor = applications.APPLICATIONS["blender-mcp"]
        with patch.object(worker, "listening_endpoint", side_effect=lambda pid, start, end, **_opts: (pid, start, end)):
            self.assertEqual(workspace.bridge_endpoint(descriptor, "10"), (10, 9991, 9991))
            self.assertEqual(workspace.bridge_endpoint(descriptor, "20"), (20, 9992, 9992))
            self.assertIsNone(workspace.bridge_endpoint(descriptor, "30"))
        with self.assertRaisesRegex(RuntimeError, "多个相同类型"):
            workspace.active_application("blender")

    def test_relays_bytes_only_after_both_connection_owners_are_verified(self):
        with socket.create_server(("127.0.0.1", 0)) as server:
            port = server.getsockname()[1]
            received = []

            def backend():
                for _ in range(2):
                    peer, _ = server.accept()
                    with peer:
                        data = peer.recv(32)
                        received.append(data)
                        if data:
                            peer.sendall(b"reply")

            server.settimeout(4)
            thread = threading.Thread(target=backend, daemon=True)
            thread.start()
            for expected_pid in (os.getpid(), 0):
                relay = OwnedRelay(lambda: BridgeEndpoint(expected_pid, port), job_members=lambda: {os.getpid(), 0})
                relay.start(SimpleNamespace(pid=os.getpid()))
                try:
                    with socket.create_connection(("127.0.0.1", relay.port), timeout=3) as client:
                        client.sendall(b"request")
                        if expected_pid:
                            self.assertEqual(client.recv(32), b"reply")
                        else:
                            try:
                                self.assertEqual(client.recv(32), b"")
                            except ConnectionResetError:
                                pass  # Windows may reset a connection with unread request bytes.
                finally:
                    relay.close()
            thread.join(5)
            self.assertFalse(thread.is_alive())
            self.assertEqual(received, [b"request", b""])


if __name__ == "__main__":
    unittest.main()
