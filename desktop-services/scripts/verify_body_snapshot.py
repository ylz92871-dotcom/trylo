"""Standalone verification for an extracted Trylo simulation core. No repository imports."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import stat
import subprocess
import sys
import unittest


CORE = Path("desktop-services/toolchain/physical-design")
TESTS = Path("desktop-services/tests/physical-design")
INPUTS = ("README.md", "requirements-simulation.txt", "requirements-solid.txt")
SUPPORT = ("RECOVER.md", "DEPENDENCIES.md", "verify_body_snapshot.py", "request.json")
MODULE = re.compile(r"[a-z][a-z0-9_]*\.py")
TEST = re.compile(r"test_body[a-z0-9_]*\.py")


def require(value, message):
    if not value:
        raise ValueError(message)


def digest(data):
    return sha256(data).hexdigest()


def regular_file(root, name):
    """Read one allowlisted relative name without following links or reparse points."""
    require(Path(name).parts, "expected a relative path")
    file = root
    for part in Path(name).parts:
        require(part not in ("", ".", "..") and re.fullmatch(r"[a-zA-Z0-9_.-]+", part),
                f"invalid component in {name}")
        file = file / part
        info = file.lstat()
        require(not stat.S_ISLNK(info.st_mode)
                and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                f"redirected input: {name}")
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f"expected a regular file: {name}")
    return file.read_bytes()


def allowed(name):
    path = Path(name)
    if path.as_posix() != name:
        return False
    if path.parent == CORE:
        return path.name in INPUTS or MODULE.fullmatch(path.name)
    if path.parent == TESTS:
        return TEST.fullmatch(path.name)
    return name in SUPPORT


def verify_files(root):
    listed = set()
    for line in regular_file(root, "SHA256SUMS").decode("ascii").splitlines():
        expected, name = line.split("  ", 1)
        require(allowed(name) and name not in listed, f"invalid manifest entry: {name}")
        require(digest(regular_file(root, name)) == expected, f"checksum mismatch: {name}")
        listed.add(name)
    required = {*SUPPORT, *((CORE / f).as_posix() for f in (*INPUTS, "worker.py"))}
    require(required <= listed, "missing recovery inputs")
    for directory in (CORE, TESTS):
        actual = {p.relative_to(root).as_posix() for p in (root / directory).glob("*.py")}
        expected = {name for name in listed if Path(name).parent == directory and name.endswith(".py")}
        require(actual and actual == expected,
                f"incomplete Python inventory in {directory}")
    return len(listed)


def worker(root, message):
    command = [sys.executable, "-I", "-S", "-B", str(CORE / "worker.py")]
    run = subprocess.run(command, cwd=root, input=json.dumps(message).encode(),
                         stdout=subprocess.PIPE, check=True)
    data = json.loads(run.stdout)
    require("value" in data, f"worker failed: {data.get('error')}")
    return data["value"]


def smoke(root):
    request = json.loads((root / "request.json").read_bytes())
    result = worker(root, request)
    attempts = result["attempts"]
    require(result["verdict"] == "pass" and len(attempts) >= 2, "no observed recovery")
    first, last = attempts[0], attempts[-1]
    require(first["verdict"] == "fail" and last["verdict"] == "pass" and first["body"] != last["body"],
            "no verified change of assembly")
    require(last["metrics"]["peak_bottom_mm"] > result["task"]["rim_mm"]
            and last["metrics"]["hold_ms"] >= result["task"]["hold_ms"], "missing lift or dwell")
    model = result["last_model"]
    require(model["attempt_id"] == last["id"] and model["xml"] and model["plan"], "missing model binding")
    blind = worker(root, dict(name="simulate_body", input=dict(task=request["input"]["task"],
                                                              world={"blind": True})))
    require(blind["verdict"] == "unknown" and not blind["attempts"], "blind control failed")
    return dict(attempts=[dict(id=a["id"], verdict=a["verdict"], reason=a["reason"],
                               grip_force_n=a["body"]["grip_force_n"]) for a in attempts],
                model_sha256=digest(model["xml"].encode()), peak_bottom_mm=last["metrics"]["peak_bottom_mm"],
                hold_ms=last["metrics"]["hold_ms"], blind=blind["verdict"])


def run_tests(root):
    suite = unittest.defaultTestLoader.discover(str(root / TESTS), pattern="test_body*.py")
    result = unittest.TextTestRunner(verbosity=0).run(suite)
    require(result.wasSuccessful() and result.testsRun > len(result.skipped), "restored tests failed or empty")
    return dict(run=result.testsRun, skipped=[test.id() for test, _ in result.skipped])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group()
    options.add_argument("--integrity-only", action="store_true", help="Only validate the SHA-256 manifest")
    options.add_argument("--tests", action="store_true", help="Additionally run this snapshot's body tests")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    summary = dict(verified_files=verify_files(root))
    if not args.integrity_only:
        summary["smoke"] = smoke(root)
    if args.tests:
        summary["tests"] = run_tests(root)
    print(json.dumps(summary, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
