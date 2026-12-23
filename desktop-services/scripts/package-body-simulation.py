"""Build or verify a reproducible simulation core from the active service tool inventory.

Run with the simulation venv, e.g. python -I -B desktop-services/scripts/package-body-simulation.py build --tests.
The separate verify_body_snapshot.py also works after restoration without Node or a repository.
"""
import argparse
import ast
from datetime import date
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

from verify_body_snapshot import CORE, TESTS, INPUTS, MODULE, TEST, digest, regular_file, require


JOB = "trylo-body-sim-" + date.today().strftime("%Y%m%d")
BASENAME = "trylo-simulation-core"
REQUEST = dict(name="simulate_body", input=dict(
    task=dict(start_mm=[-80, 0], target_mm=[80, 0]),
    world=dict(offset_mm=[4, -3, 2], friction_scale=.22), output="model"))
PRIVATE = re.compile(r"\b[a-z]:[\\/]|/(?:home|users)/|\.trylo[\\/]|-----BEGIN [A-Z ]*PRIVATE KEY|"
                     r"""\b(?:password|api_key|access_token|client_secret)['"]?\s*[:=]""", re.I)

# A restore replay leaves one scratch tree behind. Windows can keep its entries
# for a moment after the child exits, so removal retries briefly before the
# remaining obstacle is classified.
SCRATCH_ATTEMPTS = 6
SCRATCH_DELAY_S = 0.05


def encode(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode()


def runtime_files(root):
    # Follow the product allowlist, not all Python files lying beside the worker.
    code = ("import { DESIGN_RUNTIME_FILES } from './desktop-services/src/tooling/physical-design/runtime.mjs';"
            "process.stdout.write(JSON.stringify(DESIGN_RUNTIME_FILES));")
    data = subprocess.check_output(["node", "--input-type=module", "-e", code], cwd=root)
    return json.loads(data)


def check_imports(entries):
    # Some capabilities are imported only when a request asks for verification
    # or redesign. A successful nominal move alone would not exercise them.
    modules = {Path(name).stem for name in entries if name.endswith(".py")}
    helpers, imported_tests = set(), set()
    for path, source in entries.items():
        if not path.endswith(".py"):
            continue
        tree = ast.parse(source, filename=path)
        if Path(path).parent == TESTS and not any(
            isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and (node.name.startswith("test_") or node.name == "load_tests") for node in ast.walk(tree)
        ):
            helpers.add(Path(path).stem)
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                imported = [node.module or ""]
            elif isinstance(node, ast.Import):
                imported = [item.name for item in node.names]
            else:
                continue
            for name in imported:
                if name.startswith(("body_", "test_body")):
                    require(name in modules, f"missing Python dependency {name} in {path}")
                if name.startswith("test_body") and name != Path(path).stem:
                    imported_tests.add(name)
    require(helpers <= imported_tests, f"unreferenced test files: {sorted(helpers - imported_tests)}")


def check_dependency_notes(entries):
    notices = entries["DEPENDENCIES.md"].decode()
    documented = set(re.findall(r"https://pypi\.org/project/([\w.-]+)/([\w.-]+)/", notices))
    pinned = set()
    for lock in ("requirements-simulation.txt", "requirements-solid.txt"):
        for line in entries[(CORE / lock).as_posix()].decode().splitlines():
            line = line.partition("#")[0].strip()
            if not line:
                continue
            dependency = re.fullmatch(r"([\w.-]+)==([\w.-]+)(?:\s+--hash=sha256:[a-f0-9]{64})*", line)
            require(dependency, f"expected pinned packages in {lock}")
            pinned.add(dependency.groups())
    require(pinned == documented, "review DEPENDENCIES.md against the current package pins")


def snapshot(root):
    runtime = runtime_files(root)
    require(isinstance(runtime, list) and all(MODULE.fullmatch(name) for name in runtime)
            and len(set(runtime)) == len(runtime) and "worker.py" in runtime, "invalid service Python inventory")
    extra = sorted(p.name for p in (root / CORE).glob("body_*.py") if p.name not in runtime)
    require(not extra, f"review unregistered body modules in DESIGN_RUNTIME_FILES: {extra}")
    tests = sorted(p.name for p in (root / TESTS).glob("test_body*.py"))
    require(tests and all(TEST.fullmatch(name) for name in tests), "missing or unexpected body test name")

    entries = {}
    for folder, names in ((CORE, [*runtime, *INPUTS]), (TESTS, tests)):
        for name in names:
            path = (folder / name).as_posix()
            entries[path] = regular_file(root, path)
    for doc in ("RECOVER.md", "DEPENDENCIES.md"):
        entries[doc] = regular_file(HERE, "body-recovery/" + doc)
    entries["verify_body_snapshot.py"] = regular_file(HERE, "verify_body_snapshot.py")
    entries["request.json"] = encode(REQUEST)
    for name, content in entries.items():
        text = content.decode("utf-8")
        require("\x00" not in text and not PRIVATE.search(text), f"review possible private content in {name}")
    check_imports(entries)
    check_dependency_notes(entries)
    entries["SHA256SUMS"] = "".join(f"{digest(entries[p])}  {p}\n" for p in sorted(entries)).encode()
    return entries


def pack(entries):
    stream = BytesIO()
    with ZipFile(stream, "w") as archive:
        for name, data in sorted(entries.items()):
            # Fixed timestamp, mode and ordering keep packaging independent of checkout metadata.
            item = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            archive.writestr(item, data, compress_type=ZIP_DEFLATED)
    return stream.getvalue()


def restore(data, entries, folder):
    with ZipFile(BytesIO(data)) as archive:
        require(archive.namelist() == sorted(entries), "archive inventory mismatch")
        # Validate the complete inventory against the trusted checkout before
        # writing anything. Archive paths and archive permissions are never used.
        for item in archive.infolist():
            source = entries[item.filename]
            require(item.orig_filename == item.filename and item.external_attr >> 16 == 0o100644
                    and item.file_size == len(source) and archive.read(item) == source,
                    f"archive member mismatch: {item.filename}")
        for name in sorted(entries):
            destination = folder / name
            destination.parent.mkdir(exist_ok=True, parents=True)
            with destination.open("xb") as file:
                file.write(archive.read(name))


def output_path(path):
    target = Path(os.path.abspath(path))
    require(target.resolve() == target, "redirected output directory")
    require(any((ROOT / "_workspace" / kind) in target.parents for kind in ("artifacts", "tmp")),
            "choose a task directory under _workspace/artifacts or _workspace/tmp")
    return target


def verify(data, entries, tests):
    """Restore, replay and remove one scratch tree; cleanup state is reported."""
    scratch = output_path(ROOT / "_workspace/tmp" / JOB / "recovery")
    scratch.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(dir=scratch, prefix="restore-"))
    try:
        checked = replay(data, entries, folder, tests)
    finally:
        cleanup = remove_scratch(folder)
    return checked, cleanup


def replay(data, entries, folder, tests):
    restore(data, entries, folder)
    command = [sys.executable, "-I", "-B", "verify_body_snapshot.py"]
    if tests:
        command.append("--tests")
    env = dict(os.environ, TMP=str(folder), TEMP=str(folder), TMPDIR=str(folder))
    return json.loads(run_replay(command, folder, env))


def run_replay(command, folder, env):
    """Run the extracted snapshot and let go of the child before cleanup starts.

    Windows keeps a finished child's handles until the last one closes, and an
    unreleased stdout/stderr pipe is one of them. The process and both streams
    are closed here instead of after the tree is removed.
    """
    with subprocess.Popen(command, cwd=str(folder), env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        output, error = child.communicate()
    if child.returncode != 0:
        raise subprocess.CalledProcessError(child.returncode, command, output, error)
    return output


def failure_name(error):
    """Short, stable spelling of a failed delete for the report."""
    code = getattr(error, "winerror", None)
    return "%s WinError %s" % (type(error).__name__, code) if code else type(error).__name__


def clear_read_only(function, name, failure):
    """A read-only attribute is the one delete refusal a second attempt can fix."""
    error = failure[1]
    if not isinstance(error, PermissionError):
        raise error
    os.chmod(name, 0o700)
    function(name)


def host_refuses_deletes(directory):
    """Tell a refused delete apart from a handle that is still open.

    The canary is written next to the abandoned tree. When unlinking the
    canary's own file also reports success without removing it, the operating
    system is holding deletes back for this process, so no retry can succeed.
    """
    canary = Path(directory) / ".cleanup-canary"
    try:
        canary.write_bytes(b"trylo")
        os.unlink(canary)
    except OSError:
        return False
    return canary.exists()


def remove_scratch(folder):
    """Remove the replay tree and report whether the host really removed it.

    A verified recovery is not a failed command because its disposable copy
    could not be deleted, but a tree that outlives a delete the host does
    perform means an unreleased handle and stays an error.
    """
    target = Path(folder)
    last = None
    for attempt in range(SCRATCH_ATTEMPTS):
        if not target.exists():
            return {"removed": True, "attempts": attempt}
        try:
            shutil.rmtree(target, onerror=clear_read_only)
        except OSError as error:
            last = error
        if attempt < SCRATCH_ATTEMPTS - 1:
            time.sleep(SCRATCH_DELAY_S * 2 ** attempt)
    if not target.exists():
        return {"removed": True, "attempts": SCRATCH_ATTEMPTS}
    last = last or OSError("scratch directory survived removal: %s" % target)
    if not host_refuses_deletes(target.parent):
        raise last
    return {"removed": False, "attempts": SCRATCH_ATTEMPTS, "path": str(target),
            "error": failure_name(last), "deniedBy": "host_file_delete"}


def checksum(path, data):
    return f"{digest(data)}  {path.name}\n".encode()


def read_archive(path):
    data = path.read_bytes()
    require(path.with_suffix(".zip.sha256").read_bytes() == checksum(path, data), "archive checksum mismatch")
    return data


def write_once(path, data):
    try:
        with path.open("xb") as file:
            file.write(data)
    except FileExistsError:
        if path.is_symlink() or not path.is_file() or path.read_bytes() != data:
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    build = actions.add_parser("build", help="Create a new content-addressed archive after an isolated replay")
    build.add_argument("--output-dir", type=Path, default=ROOT / "_workspace/artifacts" / JOB / "recovery")
    check = actions.add_parser("verify", help="Check archive, sidecar and byte equality to the current checkout")
    check.add_argument("archive", type=Path)
    for action in (build, check):
        action.add_argument("--tests", action="store_true", help="Run the extracted test_body*.py suite too")
    options = parser.parse_args()

    entries = snapshot(ROOT)
    if options.action == "build":
        data = pack(entries)
        path = output_path(options.output_dir) / f"{BASENAME}-{digest(data)[:12]}.zip"
    else:
        path = options.archive
        data = read_archive(path)
    checked, cleanup = verify(data, entries, options.tests)
    report = dict(archive=path.name, sha256=digest(data), bytes=len(data),
                  manifest_sha256=digest(entries["SHA256SUMS"]), verification=checked,
                  scratch=cleanup)
    if not cleanup["removed"]:
        print("warning: replay scratch survived cleanup at %s (%s)" % (cleanup["path"], cleanup["deniedBy"]),
              file=sys.stderr)
    if options.action == "build":
        require(snapshot(ROOT) == entries, "inputs changed during verification; rerun when sources are ready")
        path.parent.mkdir(exist_ok=True, parents=True)
        write_once(path, data)
        write_once(path.with_suffix(".zip.sha256"), checksum(path, data))
        write_once(path.with_suffix(".json" if options.tests else ".smoke.json"), encode(report))
        require(read_archive(path) == data, "snapshot write failed")
    print(json.dumps(dict(report, path=str(path)), indent=2))


if __name__ == "__main__":
    main()
