"""Start the pinned Blender add-on with an authenticated, instance-local listener."""
from contextlib import suppress
import hashlib
from hmac import compare_digest
import json
import os
from pathlib import Path
import socket
import sys
from time import monotonic
from types import ModuleType, SimpleNamespace
from urllib.parse import urlsplit
from zipimport import ZipImportError, zipimporter

ADDON_ENV = "TRYLO_SOFTWARE_BLENDER_ADDON"
DIGEST_ENV = "TRYLO_SOFTWARE_BLENDER_ADDON_DIGEST"
RECEIPT_ENV = "TRYLO_SOFTWARE_BLENDER_RECEIPT"
TOKEN_ENV = "TRYLO_SOFTWARE_BLENDER_TOKEN"
PACKAGE_ROOT_ENV = "TRYLO_SOFTWARE_BLENDER_PACKAGE_ROOT"
PROOF_BYTES = 32
ACCEPTED = b"\x01"


def write_receipt(path, **state):
    replacement = path.with_suffix(".new")
    try:
        replacement.write_text(json.dumps({"pid": os.getpid(), **state}), encoding="ascii")
        replacement.replace(path)
    finally:
        replacement.unlink(missing_ok=True)


def read_pinned_source(path, digest):
    with path.open("rb") as stream:
        source = stream.read(1_048_577)
    if hashlib.sha256(source).hexdigest() != digest:
        raise ValueError("Workspace Blender package file checksum mismatch")
    return source


def activate_dependency_wheels(package_root, descriptor):
    directory = (package_root / descriptor["dependencyDirectory"]).resolve(strict=True)
    if not directory.is_relative_to(package_root):
        raise ValueError("Blender dependency directory is outside the package")
    verified = []
    for wheel in descriptor["dependencyWheels"]:
        filename = Path(urlsplit(wheel["url"]).path).name
        path = (directory / filename).resolve(strict=True)
        if path.parent != directory:
            raise ValueError("Blender dependency wheel is outside the package")
        read_pinned_source(path, wheel["sha256"])
        module = filename.split("-", 1)[0]
        imported = zipimporter(str(path)).find_spec(module)
        if imported is None:
            raise ValueError("Blender dependency wheel has no importable module")
        if module in sys.modules and getattr(sys.modules[module], "__file__", None) != imported.origin:
            raise ValueError("Blender already loaded a dependency from a different location")
        verified.append(str(path))
    sys.path[:0] = verified


def start_addon(path, digest, receipt, proof):
    if len(proof) != PROOF_BYTES:
        raise ValueError("Invalid workspace Blender credential")
    source = read_pinned_source(path, digest)

    class PrivateListener(socket.socket):
        def setsockopt(self, level, option, value):
            # The vendor socket asks for address reuse. Keep the port exclusive on Windows.
            if (level, option) != (socket.SOL_SOCKET, socket.SO_REUSEADDR):
                super().setsockopt(level, option, value)

        def bind(self, _address):
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                self.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            super().bind(("127.0.0.1", 0))

        def listen(self, backlog):
            super().listen(backlog)
            opened.add(self)
            if registered:
                write_receipt(receipt, port=self.getsockname()[1])

        def accept(self):
            peer, address = super().accept()
            try:
                received = bytearray()
                deadline = monotonic() + 1
                while len(received) < PROOF_BYTES:
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        raise TimeoutError()
                    peer.settimeout(remaining)
                    chunk = peer.recv(PROOF_BYTES - len(received))
                    if not chunk:
                        raise TimeoutError()
                    received.extend(chunk)
                if not compare_digest(proof, received):
                    raise TimeoutError()
                peer.sendall(ACCEPTED)
                peer.settimeout(None)
            except OSError:
                peer.close()
                raise TimeoutError() from None  # The pinned add-on handles this as an accept timeout.
            return peer, address

        def close(self):
            opened.discard(self)
            super().close()

    name = "trylo_workspace_blender_addon"
    addon = ModuleType(name)
    addon.__file__ = str(path)
    opened = set()
    registered = False
    sys.modules[name] = addon
    try:
        exec(compile(source, str(path), "exec"), vars(addon))
        # With the exact pinned source, this is the socket namespace for both
        # the registration-time autostart and later restarts from the add-on UI.
        addon.socket = SimpleNamespace(socket=PrivateListener, AF_INET=socket.AF_INET, SOCK_STREAM=socket.SOCK_STREAM,
                                       SOL_SOCKET=socket.SOL_SOCKET, SO_REUSEADDR=socket.SO_REUSEADDR,
                                       SHUT_RDWR=socket.SHUT_RDWR, timeout=socket.timeout)
        addon.register()
        listener, = opened
        write_receipt(receipt, port=listener.getsockname()[1])
        registered = True
    except Exception:
        for listener in tuple(opened):
            listener.close()
        sys.modules.pop(name, None)
        raise


def main():
    values = {key: os.environ.pop(key, "") for key in (TOKEN_ENV, ADDON_ENV, DIGEST_ENV, RECEIPT_ENV, PACKAGE_ROOT_ENV)}
    if not values[RECEIPT_ENV]:
        return
    receipt = Path(values[RECEIPT_ENV])
    if values[PACKAGE_ROOT_ENV]:
        try:
            registry = json.loads(Path(__file__).with_name("registry.json").read_text(encoding="utf-8"))
            activate_dependency_wheels(Path(values[PACKAGE_ROOT_ENV]).resolve(strict=True), registry["blender-mcp"]["privateAddon"])
        except (OSError, ValueError, KeyError, ZipImportError):
            with suppress(OSError):
                write_receipt(receipt, error="package-dependencies")
            return
    try:
        start_addon(Path(values[ADDON_ENV]), values[DIGEST_ENV], receipt, bytes.fromhex(values[TOKEN_ENV]))
    except Exception as error:
        status = "dependency" if isinstance(error, ModuleNotFoundError) else "startup"
        with suppress(OSError):
            write_receipt(receipt, error=status)


if __name__ == "__main__":
    main()
