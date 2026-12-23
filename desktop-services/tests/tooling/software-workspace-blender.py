import hashlib
import importlib
import json
import os
from pathlib import Path
import socket
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "software-workspace"))

from applications import APPLICATIONS, BlenderBridge, blender_bridge
from blender_bootstrap import ADDON_ENV, DIGEST_ENV, PACKAGE_ROOT_ENV, RECEIPT_ENV, TOKEN_ENV, activate_dependency_wheels, main, start_addon
from rpc_proxy import BridgeEndpoint, OwnedRelay
from worker import Workspace


ADDON = '''
import socket
import threading

received = []
running = True

def serve():
    while running:
        try:
            peer, _ = listener.accept()
        except socket.timeout:
            continue
        except OSError:
            return
        with peer:
            request = peer.recv(32)
            received.append(request)
            peer.sendall(b"reply")

def register():
    global listener, thread
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("0.0.0.0", 9876))
    listener.listen(5)
    listener.settimeout(0.1)
    thread = threading.Thread(target=serve, daemon=True)
    thread.start()

def stop():
    global running
    running = False
    listener.close()
    thread.join(2)

if __name__ == "__main__":
    register()
'''


class BlenderBridgeTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(dir=os.getenv("TRYLO_BLENDER_TEST_TEMP"))
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.addon = self.root / "addon.py"
        self.addon.write_text(ADDON, encoding="ascii")
        self.digest = hashlib.sha256(self.addon.read_bytes()).hexdigest()
        self.receipt = self.root / "bridge.json"
        self.bridge = BlenderBridge(self.receipt, bytes(range(32)))

    def test_pinned_addon_authenticates_before_receiving_any_rpc(self):
        with socket.create_server(("127.0.0.1", 0)) as foreign:
            start_addon(self.addon, self.digest, self.receipt, self.bridge.proof)
            addon = sys.modules["trylo_workspace_blender_addon"]
            self.addCleanup(addon.stop)
            self.addCleanup(sys.modules.pop, addon.__name__)
            state = self.bridge.state(os.getpid())
            port = state["port"]
            self.assertEqual(state, {"pid": os.getpid(), "port": port})
            self.assertEqual(addon.listener.getsockname(), ("127.0.0.1", port))
            self.assertNotEqual(port, 9876)
            self.assertNotEqual(port, foreign.getsockname()[1])

            with socket.create_connection(("127.0.0.1", port), timeout=2) as client:
                client.sendall(b"x" * 32)
                self.assertEqual(client.recv(32), b"")

            endpoint = BridgeEndpoint(os.getpid(), port, self.bridge.authenticate)
            relay = OwnedRelay(lambda: endpoint, job_members=lambda: {os.getpid()})
            relay.start(SimpleNamespace(pid=os.getpid()))
            self.addCleanup(relay.close)
            with socket.create_connection(("127.0.0.1", relay.port), timeout=3) as client:
                client.sendall(b"approved request")
                self.assertEqual(client.recv(32), b"reply")
            self.assertEqual(addon.received, [b"approved request"])
            self.assertNotIn(self.bridge.proof.hex(), self.receipt.read_text(encoding="ascii"))

    def test_digest_validation_precedes_python_import_and_clears_child_environment(self):
        self.addon.write_text("raise AssertionError('mismatched code executed')", encoding="ascii")
        env = {ADDON_ENV: str(self.addon), DIGEST_ENV: self.digest,
               RECEIPT_ENV: str(self.receipt), TOKEN_ENV: self.bridge.proof.hex()}
        with patch.dict(os.environ, env):
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                start_addon(self.addon, self.digest, self.receipt, self.bridge.proof)
            main()
            self.assertTrue(all(key not in os.environ for key in env))
        self.assertEqual(self.bridge.state(os.getpid()), {"pid": os.getpid(), "error": "startup"})

    def test_only_the_owned_pid_and_private_receipt_can_choose_an_endpoint(self):
        workspace = Workspace.__new__(Workspace)
        app = {"pid": 40, "id": "40", "kind": "blender"}
        workspace.apps = {"40": app}
        workspace.processes = {"40": SimpleNamespace(poll=lambda: None)}
        workspace.bridge_ports = {"40": 9876}
        workspace.blender_bridges = {"40": self.bridge}
        descriptor = APPLICATIONS["blender-mcp"]
        binding = {"appId": "40", "process": workspace.processes["40"]}
        with patch("worker.listening_endpoint", return_value=BridgeEndpoint(40, 45001)) as lookup:
            self.assertIsNone(workspace.bridge_endpoint(descriptor, "40"))
            self.receipt.write_text(json.dumps({"pid": 41, "port": 45001}), encoding="ascii")
            self.assertIsNone(workspace.bridge_endpoint(descriptor, "40"))
            lookup.assert_not_called()
            self.receipt.write_text(json.dumps({"pid": 40, "port": 45001}), encoding="ascii")
            self.assertEqual(workspace.bound_bridge_endpoint(descriptor, binding),
                             BridgeEndpoint(40, 45001, self.bridge.authenticate))
            lookup.assert_called_once_with(40, 45001, 45001, direct_owner=True)
            workspace.processes["40"] = SimpleNamespace(poll=lambda: None)
            self.assertIsNone(workspace.bound_bridge_endpoint(descriptor, binding))
            lookup.assert_called_once()

    def test_existing_private_endpoint_cannot_be_redirected_by_another_open(self):
        executable = self.root / "blender.exe"
        executable.touch()
        workspace = Workspace.__new__(Workspace)
        workspace.apps = {"40": {"pid": 40, "id": "40", "path": str(executable), "kind": "blender"}}
        workspace.processes = {"40": SimpleNamespace(poll=lambda: None)}
        workspace.bridge_ports = {}
        workspace.blender_bridges = {"40": self.bridge}
        workspace.binding = self.root / "software-binding.json"
        with patch("worker.launch") as launch:
            with self.assertRaisesRegex(RuntimeError, "私有端口"):
                workspace.launch(executable, bridge_port=9876)
            launch.assert_not_called()
        self.assertEqual(workspace.bridge_ports, {})

    def test_isolated_launch_parameters_keep_credentials_in_the_blender_child_environment(self):
        command = self.root / "package" / ".venv" / "Scripts" / "blender-mcp.exe"
        command.parent.mkdir(parents=True)
        command.touch()
        source = command.parent.parent / "fixture.py"
        source.write_bytes(self.addon.read_bytes())
        profile = self.root / "isolated-profile"
        descriptor = {"relativePath": source.name, "sha256": self.digest, "dependencyWheels": [{}]}
        bridge, args, env = blender_bridge(command, descriptor, profile)
        self.assertEqual(args[:3], ["--factory-startup", "--disable-autoexec", "--python"])
        self.assertEqual(bridge.receipt.parent, profile)
        self.assertEqual(env[TOKEN_ENV], bridge.proof.hex())
        self.assertNotIn(env[TOKEN_ENV], repr(bridge))
        self.assertTrue(all(env[TOKEN_ENV] not in argument for argument in args))
        self.assertEqual(env[ADDON_ENV], str(source))
        self.assertEqual(env[PACKAGE_ROOT_ENV], str(command.parent.parent.parent))
        self.assertFalse(bridge.receipt.exists())

    def test_dependency_wheels_only_activate_after_full_validation(self):
        directory = self.root / "isolated-wheels"
        directory.mkdir()
        module_name = "blender_wheel_fixture"
        wheel = directory / f"{module_name}-0.0-py3-none-any.whl"
        with ZipFile(wheel, "w") as archive:
            archive.writestr(f"{module_name}/__init__.py", "PINNED = True\n")
        digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
        dependency = {"url": f"https://example.invalid/{wheel.name}", "sha256": "0" * 64}
        descriptor = {"dependencyDirectory": directory.name, "dependencyWheels": [dependency]}
        with patch.object(sys, "path", sys.path.copy()):
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                activate_dependency_wheels(self.root, descriptor)
            self.assertNotIn(str(wheel), sys.path)
            dependency["sha256"] = digest
            with patch.dict(sys.modules, {module_name: SimpleNamespace(__file__="system")}):
                with self.assertRaisesRegex(ValueError, "different location"):
                    activate_dependency_wheels(self.root, descriptor)
            self.assertNotIn(str(wheel), sys.path)
            activate_dependency_wheels(self.root, descriptor)
            module = importlib.import_module(module_name)
            self.addCleanup(sys.modules.pop, module_name)
            self.assertTrue(module.PINNED)
            self.assertTrue(Path(module.__file__).is_relative_to(wheel))


if __name__ == "__main__":
    unittest.main()
