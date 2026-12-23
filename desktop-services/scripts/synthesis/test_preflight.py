"""Preflight must stay read-only and separate core requirements from optional checks.

Real runs use this interpreter, so the suite belongs to the documented venv:
try the module seams for the branches that a healthy host never produces, and
run the command itself for the normal path, the environment-variable branches
and the argv handling.
"""
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

import preflight

SCRIPT = Path(__file__).resolve().parent / "preflight.py"
SCRATCH_ROOT = Path(__file__).resolve().parents[3] / "_workspace" / "tmp" / "wp-08-preflight"
SCRATCH: Path
SCRATCH_ATTEMPTS = 6
SCRATCH_DELAY_S = 0.05


def run_script(*arguments, env=None, cwd=None):
    """Invoke the documented command with a clean TRYLO_SIMULATION_PYTHON."""
    environment = {name: value for name, value in os.environ.items() if name != preflight.VARIABLE}
    environment.update(env or {})
    return subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), *arguments],
                          cwd=str(cwd or SCRIPT.parent), env=environment, capture_output=True,
                          encoding="utf-8", errors="replace", timeout=180)


def fake_venv(directory):
    """A venv-shaped directory: pyvenv.cfg plus a launcher file that looks executable."""
    root = Path(directory)
    (root / "Scripts").mkdir(parents=True, exist_ok=True)
    (root / "pyvenv.cfg").write_text("home = C:\\Python311\n", encoding="utf-8")
    python = root / "Scripts" / "python.exe"
    python.write_bytes(b"MZ")
    return python


def tree_state(directory):
    """Names, sizes and modification times, to prove the probes wrote nothing."""
    return {str(path.relative_to(directory)): (path.stat().st_size, path.stat().st_mtime_ns)
            for path in sorted(Path(directory).rglob("*")) if path.is_file()}


class FakeRun:
    """Answers the version probe and both worker probes; records every argv it receives."""

    def __init__(self, python=(3, 11, 15), mujoco="3.3.7", numpy="2.3.5", errors=None,
                 analysis=None, simulation=None):
        self.calls = []
        self.python = list(python)
        self.mujoco = mujoco
        self.numpy = numpy
        self.errors = dict(errors or {})
        self.analysis = analysis
        self.simulation = simulation

    def __call__(self, command, cwd):
        self.calls.append(list(command))
        argument = command[-1]
        if argument == "--check":
            reply = self.analysis if self.analysis is not None else {
                "value": {"methods": preflight.contract_tools(), "python": self.python}}
        elif argument == "--check-simulation":
            reply = self.simulation if self.simulation is not None else {
                "value": {"methods": list(preflight.SIMULATION_TOOLS)}}
        elif command[-2] == "-c":
            reply = {"python": self.python, "mujoco": self.mujoco, "numpy": self.numpy}
            if self.errors:
                reply["errors"] = self.errors
        else:
            raise AssertionError("unexpected probe: " + " ".join(command))
        return 0, json.dumps(reply).encode("utf-8"), b""


class LauncherCrash:
    """A launcher that dies before Python starts, in place of one probe."""

    def __init__(self, code, probe):
        self.code = code
        self.probe = probe
        self.fallback = FakeRun()

    def __call__(self, command, cwd):
        if command[-1] == self.probe or command[-2] == self.probe:
            return self.code, b"", b""
        return self.fallback(command, cwd)


def verdicts(report):
    return {check["id"]: check for check in report["checks"]}


class RealEnvironmentTests(unittest.TestCase):
    """The recorded check uses the interpreter the host would select."""

    def require_venv(self):
        if preflight.venv_prefix(sys.executable) is None:
            self.fail("run this suite with the simulation venv; see the WP-08 command")

    def test_real_environment_reports_synthesis_support(self):
        self.require_venv()
        result = run_script("--json", env={preflight.VARIABLE: sys.executable})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout)

        self.assertTrue(report["readOnly"])
        self.assertEqual(report["status"], "ready")
        self.assertTrue(report["supported"]["analysis"])
        self.assertTrue(report["supported"]["synthesis"])
        self.assertEqual(report["repair"], [])
        self.assertEqual(report["requirements"], {"core": list(preflight.CORE),
                                                  "optional": list(preflight.OPTIONAL)})
        self.assertEqual({check["id"] for check in report["checks"]},
                         set(preflight.CORE) | set(preflight.OPTIONAL))
        for check in report["checks"]:
            if check["requirement"] == "core":
                self.assertEqual(check["status"], "ok", check)

        expected = preflight.pinned()
        self.assertEqual(report["packages"]["expected"], {name: expected[name] for name in ("mujoco", "numpy")})
        self.assertEqual(report["packages"]["match"], {"mujoco": True, "numpy": True})
        self.assertEqual(report["interpreters"]["host"]["version"], "%d.%d.%d" % tuple(sys.version_info[:3]))
        self.assertEqual(report["interpreters"]["host"]["venv"], True)
        self.assertEqual(report["interpreters"]["host"]["sameAsCurrent"], True)

    def test_probes_do_not_write_into_the_toolchain(self):
        before = tree_state(preflight.DESIGN)
        result = run_script("--json", env={preflight.VARIABLE: sys.executable})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(tree_state(preflight.DESIGN), before)

    def test_missing_variable_blocks_only_synthesis(self):
        result = run_script("--json")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        checks = verdicts(report)

        self.assertEqual(report["status"], "blocked")
        self.assertTrue(report["supported"]["analysis"])
        self.assertFalse(report["supported"]["synthesis"])
        self.assertEqual(checks["host.variable"]["status"], "fail")
        self.assertEqual(checks["host.location"]["status"], "unknown")
        self.assertEqual(checks["worker.simulation"]["status"], "unknown")
        self.assertEqual(len(report["repair"]), 1)
        self.assertIn(preflight.VARIABLE, report["repair"][0])

    def test_empty_variable_counts_as_unset(self):
        result = run_script("--json", env={preflight.VARIABLE: ""})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(verdicts(report)["host.variable"]["status"], "fail")
        self.assertEqual(len(report["repair"]), 1)

    def test_relative_variable_is_refused_without_touching_path(self):
        result = run_script("--json", env={preflight.VARIABLE: "Scripts\\python.exe"})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        report = json.loads(result.stdout)
        checks = verdicts(report)
        self.assertEqual(checks["host.absolute"]["status"], "fail")
        self.assertEqual(checks["host.file"]["status"], "unknown")
        self.assertEqual(len(report["repair"]), 1)
        self.assertIn("绝对路径", report["repair"][0])

    def test_runs_from_a_cwd_with_spaces(self):
        self.require_venv()
        directory = SCRATCH / "cwd with spaces"
        directory.mkdir(parents=True, exist_ok=True)
        result = run_script("--json", env={preflight.VARIABLE: sys.executable}, cwd=directory)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)["status"], "ready")


class BranchTests(unittest.TestCase):
    """Branches a healthy host never reaches, driven through the module seam."""

    def test_bad_engine_version_is_reported_against_the_pin(self):
        python = fake_venv(SCRATCH / "version venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=FakeRun(mujoco="3.3.6", simulation={"error": "simulation_version_mismatch"}))
        checks = verdicts(report)

        self.assertEqual(report["status"], "blocked")
        self.assertFalse(report["supported"]["synthesis"])
        self.assertEqual(checks["packages.mujoco"]["status"], "fail")
        self.assertEqual(checks["packages.mujoco"]["detail"], "3.3.6 != 3.3.7")
        self.assertEqual(report["packages"]["match"], {"mujoco": False, "numpy": True})
        self.assertEqual(checks["worker.simulation"]["detail"], "simulation_version_mismatch")
        self.assertTrue(any("mujoco==3.3.7" in item for item in report["repair"]))

    def test_old_python_fails_the_version_rule(self):
        python = fake_venv(SCRATCH / "old venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=FakeRun(python=(3, 9, 13), simulation={"error": "simulation_venv_required"}))
        checks = verdicts(report)

        self.assertEqual(checks["host.version"]["status"], "fail")
        self.assertEqual(checks["host.version"]["detail"], "3.9.13")
        self.assertFalse(report["supported"]["synthesis"])
        self.assertTrue(any("3.10" in item for item in report["repair"]))

    def test_missing_module_names_the_import_failure(self):
        python = fake_venv(SCRATCH / "missing venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=FakeRun(mujoco=None, errors={"mujoco": "PackageNotFoundError"},
                                                 simulation={"error": "simulation_dependency_missing"}))
        checks = verdicts(report)

        self.assertEqual(checks["packages.mujoco"]["status"], "fail")
        self.assertEqual(checks["packages.mujoco"]["detail"], "missing (PackageNotFoundError)")
        self.assertIsNone(report["packages"]["installed"]["mujoco"])
        self.assertEqual(checks["worker.simulation"]["detail"], "simulation_dependency_missing")
        self.assertTrue(any("requirements-simulation.txt" in item for item in report["repair"]))

    def test_base_tools_survive_a_rejected_simulation_worker(self):
        python = fake_venv(SCRATCH / "analysis only venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=FakeRun(simulation={"error": "simulation_venv_required"}))
        checks = verdicts(report)

        self.assertEqual(report["status"], "blocked")
        self.assertTrue(report["supported"]["analysis"])
        self.assertFalse(report["supported"]["synthesis"])
        self.assertEqual(checks["worker.analysis"]["status"], "ok")
        self.assertEqual(checks["worker.simulation"]["status"], "fail")

    def test_path_with_spaces_is_one_argv_element(self):
        python = fake_venv(SCRATCH / "space venv" / "python env")
        fake = FakeRun()
        report = preflight.preflight(env={preflight.VARIABLE: str(python)}, run=fake)

        self.assertEqual(report["status"], "ready")
        self.assertIn("spaces", verdicts(report)["path.spaces"]["detail"])
        probes = [call for call in fake.calls if call[-2] == "-c"]
        workers = [call for call in fake.calls if call[-1] == "--check-simulation"]
        self.assertEqual([call[0] for call in probes + workers], [str(python)] * 2)
        self.assertEqual(workers[0][1:], ["-I", "-S", "-B", str(preflight.WORKER), "--check-simulation"])

    def test_project_venv_is_refused_outside_development(self):
        project = SCRATCH / "project"
        python = fake_venv(project / "venv")
        environment = {preflight.VARIABLE: str(python)}

        fake = FakeRun()
        refused = verdicts(preflight.preflight(env=environment, root=project, development=False, run=fake))
        self.assertEqual([call[-1] for call in fake.calls], ["--check"])
        allowed = verdicts(preflight.preflight(env=environment, root=project, development=True, run=FakeRun()))

        self.assertEqual(refused["host.location"]["status"], "fail")
        self.assertEqual(refused["host.location"]["detail"], "simulation_project_venv")
        self.assertEqual(allowed["host.location"]["status"], "ok")
        self.assertEqual(allowed["host.location"]["detail"], "development_checkout")

    def test_windows_apps_alias_is_refused(self):
        root = SCRATCH / "alias case"
        (root / "WindowsApps").mkdir(parents=True, exist_ok=True)
        (root / "pyvenv.cfg").write_text("home = C:\\Python311\n", encoding="utf-8")
        alias = root / "WindowsApps" / "python.exe"
        alias.write_bytes(b"MZ")

        fake = FakeRun()
        checks = verdicts(preflight.preflight(env={preflight.VARIABLE: str(alias)}, run=fake))
        self.assertEqual([call[-1] for call in fake.calls], ["--check"])
        self.assertEqual(checks["host.venv"]["status"], "ok")
        self.assertEqual(checks["host.location"]["status"], "fail")
        self.assertEqual(checks["host.location"]["detail"], "windowsapps_alias")

    def test_hung_probe_is_reported_as_timeout(self):
        python = fake_venv(SCRATCH / "timeout venv")

        class Hung(FakeRun):
            def __call__(self, command, cwd):
                if command[-1] == "--check":
                    raise subprocess.TimeoutExpired(command, preflight.PROBE_TIMEOUT_S)
                return super().__call__(command, cwd)

        report = preflight.preflight(env={preflight.VARIABLE: str(python)}, run=Hung())
        self.assertEqual(verdicts(report)["worker.analysis"]["status"], "fail")
        self.assertEqual(verdicts(report)["worker.analysis"]["detail"], "timeout")
        self.assertFalse(report["supported"]["analysis"])
        self.assertFalse(report["supported"]["synthesis"])

    def test_launcher_crash_names_the_status_word_and_asks_for_a_rebuild(self):
        python = fake_venv(SCRATCH / "crash venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=LauncherCrash(-1073741502, "-c"))
        checks = verdicts(report)

        self.assertEqual(checks["host.version"]["status"], "fail")
        self.assertEqual(checks["host.version"]["detail"], "launcher exited 0xC0000142 without output")
        self.assertEqual(checks["packages.mujoco"]["status"], "unknown")
        self.assertFalse(report["supported"]["synthesis"])
        self.assertTrue(any("python -m venv" in item for item in report["repair"]))
        # A launcher that never starts Python cannot prove a package is missing.
        self.assertFalse(any("requirements-simulation.txt 的锁定版本" in item for item in report["repair"]))

    def test_unsigned_status_from_the_worker_probe_is_the_same_crash(self):
        python = fake_venv(SCRATCH / "worker crash venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)},
                                     run=LauncherCrash(3221225794, "--check-simulation"))
        checks = verdicts(report)

        self.assertEqual(checks["worker.simulation"]["status"], "fail")
        self.assertEqual(checks["worker.simulation"]["detail"], "launcher exited 0xC0000142 without output")
        self.assertIn("python -m venv", checks["worker.simulation"]["repair"])


class ScratchCleanupTests(unittest.TestCase):
    """Scratch cleanup keeps its assertion: a refusal by this process stays an error.

    Both cases fake the tree state as well as the delete, because the host this
    suite runs on may refuse deletes for the interpreter that owns the tree.
    """

    def test_transient_refusal_is_retried_until_the_tree_is_gone(self):
        target = SCRATCH / "transient"
        state = {"exists": True}
        attempts = []

        def flaky(path):
            attempts.append(path)
            if len(attempts) < 3:
                raise OSError(145, "directory not empty")
            state["exists"] = False

        with mock.patch.object(shutil, "rmtree", flaky), \
                mock.patch.object(Path, "exists", lambda self: state["exists"]), \
                mock.patch.object(sys.modules[__name__], "SCRATCH_DELAY_S", 0):
            self.assertTrue(remove_scratch(target))
        self.assertEqual(len(attempts), 3)

    def test_host_denied_delete_is_reported_instead_of_raising(self):
        target = SCRATCH / "denied"
        target.mkdir(parents=True, exist_ok=True)
        attempts = []

        with mock.patch.object(shutil, "rmtree", attempts.append), \
                mock.patch.object(os, "unlink", lambda *a, **k: None), \
                mock.patch.object(Path, "exists", lambda self: True), \
                mock.patch.object(sys.modules[__name__], "SCRATCH_DELAY_S", 0), \
                contextlib.redirect_stderr(io.StringIO()) as notice:
            self.assertFalse(remove_scratch(target))
        self.assertIn("host refused", notice.getvalue())
        self.assertEqual(len(attempts), SCRATCH_ATTEMPTS)


class RuleTests(unittest.TestCase):
    """Path rules that decide whether a selected environment is even considered."""

    def test_contains_matches_node_relative_semantics(self):
        base = SCRATCH / "contains"
        self.assertTrue(preflight.contains(base, base))
        self.assertTrue(preflight.contains(base, base / "Scripts" / "python.exe"))
        self.assertFalse(preflight.contains(base, base.parent))
        self.assertFalse(preflight.contains(base, SCRATCH / "elsewhere"))
        if Path("C:/").exists() and base.drive.upper() != "C:":
            # Node returns an absolute relative path across volumes; commonpath raises.
            self.assertFalse(preflight.contains("C:/Windows", base))


class ContractTests(unittest.TestCase):
    """The contract file stays the single source of tool names."""

    def test_contract_declares_every_tool_once(self):
        tools = preflight.contract_tools()
        self.assertEqual(len(tools), 14, tools)
        self.assertEqual(len(tools), len(set(tools)))
        self.assertEqual(set(preflight.SIMULATION_TOOLS) - set(tools), set())

    def test_report_partitions_core_and_optional(self):
        python = fake_venv(SCRATCH / "partition venv")
        report = preflight.preflight(env={preflight.VARIABLE: str(python)}, run=FakeRun())
        identifiers = [check["id"] for check in report["checks"]]

        self.assertEqual(len(identifiers), len(set(identifiers)))
        self.assertEqual(set(identifiers), set(preflight.CORE) | set(preflight.OPTIONAL))
        self.assertEqual(set(preflight.CORE) & set(preflight.OPTIONAL), set())
        self.assertEqual(report["requirements"], {"core": list(preflight.CORE),
                                                  "optional": list(preflight.OPTIONAL)})

    def test_redact_hides_the_home_directory(self):
        home = str(Path.home())
        report = preflight.redact({"path": home + "\\work\\report.json", "items": [home.upper()], "count": 2}, home)
        self.assertEqual(report["path"], "<home>\\work\\report.json")
        self.assertEqual(report["items"], ["<home>"])
        self.assertEqual(report["count"], 2)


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


def remove_scratch(directory):
    """Remove this module's scratch tree without hiding a real handle.

    Windows can keep a just-exited probe's entries alive briefly, and a host
    file sandbox can accept a delete without performing it. Both are retried;
    only a delete this process could perform but did not is raised, because that
    is the handle leak the assertion exists for.
    """
    target = Path(directory)
    last = None
    for attempt in range(SCRATCH_ATTEMPTS):
        if not target.exists():
            return True
        try:
            shutil.rmtree(target)
        except OSError as error:
            last = error
        if attempt < SCRATCH_ATTEMPTS - 1:
            time.sleep(SCRATCH_DELAY_S * 2 ** attempt)
    if not target.exists():
        return True
    if not host_refuses_deletes(target.parent):
        raise last or OSError("scratch directory survived removal: %s" % target)
    print("warning: host refused to delete scratch %s; task closeout owns it" % target, file=sys.stderr)
    return False


def setUpModule():
    global SCRATCH
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
    SCRATCH = Path(tempfile.mkdtemp(dir=SCRATCH_ROOT))


def tearDownModule():
    remove_scratch(SCRATCH)


if __name__ == "__main__":
    unittest.main()
