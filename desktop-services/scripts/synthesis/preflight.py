"""Read-only preflight for the offline body simulation and synthesis environment.

    python -I -B desktop-services/scripts/synthesis/preflight.py --json

The report answers four questions for a work package: which interpreter runs
this command, which interpreter the host will select for simulation, whether
MuJoCo and NumPy match the pinned list, and whether synthesize_body can run at
all. The rules mirror desktop-services/src/tooling/physical-design/runtime.mjs:
an absolute dedicated virtual environment, CPython 3.10+, the worker method
contract and the exact engine pins.

Only reads happen here. Nothing is installed, no environment variable or PATH
is written, and no user configuration is scanned. Exit codes: 0 ready,
1 blocked, 2 usage. `--redact` replaces the home directory so the report can be
attached to a work package without private environment content.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve()
REPO = HERE.parents[3]
DESIGN = REPO / "desktop-services" / "toolchain" / "physical-design"
CONTRACT = REPO / "desktop-services" / "src" / "tooling" / "physical-design" / "contract.mjs"
WORKER = DESIGN / "worker.py"
REQUIREMENTS = DESIGN / "requirements-simulation.txt"

VARIABLE = "TRYLO_SIMULATION_PYTHON"
SIMULATION_TOOLS = ("simulate_body", "study_bodies", "synthesize_body")
MINIMUM_PYTHON = (3, 10)
# A probe runs one interpreter; a hung launcher must not hang the self-check.
PROBE_TIMEOUT_S = 30.0
# NTSTATUS values use the top two bits; a process killed that way exits without
# running Python, so no package report and no stderr can exist.
CRASH_STATUS = 0xC0000000

TOOL_DECLARATION = re.compile(r"\btool\('([a-z_][a-z0-9_]*)'")
PIN = re.compile(r"\b(mujoco|numpy)==([0-9][\w.+]*)")
# A throwaway probe in the selected interpreter. Reading metadata instead of
# importing the engine keeps a broken native install reportable as a version.
PROBE = ("import json, sys\n"
         "from importlib import metadata\n"
         "report = {'python': list(sys.version_info[:3]), 'executable': sys.executable}\n"
         "for name in ('mujoco', 'numpy'):\n"
         "    try:\n"
         "        report[name] = metadata.version(name)\n"
         "    except Exception as error:\n"
         "        report[name] = None\n"
         "        report.setdefault('errors', {})[name] = type(error).__name__\n"
         "print(json.dumps(report))\n")

HOST_CHAIN = ("host.variable", "host.absolute", "host.file", "host.executable", "host.venv", "host.location")
# runtime.mjs runs the simulation probe after these structural checks only, so a
# version mismatch is reported by the worker itself instead of being skipped.
GATE = ("contract.tools", "current.version", "worker.analysis", *HOST_CHAIN)
CORE = ("contract.tools", "current.version", "worker.analysis", *HOST_CHAIN, "host.version",
        "packages.pins", "packages.mujoco", "packages.numpy", "worker.simulation")
OPTIONAL = ("current.venv", "current.selected", "path.spaces")

REPAIR = {
    "contract.tools": "核对 contract.mjs 的 tool(...) 声明，预检读不出工具名时不能判定契约",
    "current.version": "改用 CPython 3.10+ 运行预检与 worker",
    "worker.analysis": "核对 worker.py 能否启动并暴露契约规定的全部工具",
    "host.variable": "把 %s 设为独立虚拟环境的绝对 python.exe，见 toolchain/physical-design/README.md" % VARIABLE,
    "host.absolute": "使用绝对路径；宿主拒绝相对路径和 PATH 搜索",
    "host.file": "指向存在的 python.exe，不要指向目录、快捷方式或失效链接",
    "host.executable": "修复该解释器的执行权限；不要为此修改 PATH",
    "host.venv": "用 uv venv 建独立环境，并在解释器上一级目录保留 pyvenv.cfg",
    "host.location": "改选仓库外的独立虚拟环境；WindowsApps 别名不能作为仿真解释器",
    "host.version": "安装 CPython 3.10+（参考环境为 3.11 x64）",
    "packages.pins": "核对 requirements-simulation.txt 是否仍锁定 mujoco 与 numpy",
    "packages.mujoco": "在该环境安装 requirements-simulation.txt 的锁定版本 mujoco==3.3.7",
    "packages.numpy": "在该环境安装 requirements-simulation.txt 的锁定版本 numpy==2.3.5",
    "worker.simulation": "在该环境安装 requirements-simulation.txt 后运行 worker.py --check-simulation",
}

# A launcher that dies before Python starts cannot report a missing package.
# Rebuilding the environment is the only repair; widening the search is not.
LAUNCHER_REPAIR = ("该解释器启动即退出且没有输出，是 venv 启动器/可执行文件初始化失败（如 0xC0000142 STATUS_DLL_INIT_FAILED），"
                   "不是缺包：用标准 CPython 执行 python -m venv 重建该隔离环境并重新安装 requirements-simulation.txt，"
                   "不要改 PATH，也不要改用系统全局 Python")


def contains(directory, target):
    """Node path.relative containment: the directory itself counts as inside.

    Different Windows volumes return an absolute relative path in Node and a
    ValueError here; both mean "not contained".
    """
    try:
        base = os.path.normcase(os.path.realpath(str(directory)))
        path = os.path.normcase(os.path.realpath(str(target)))
        return os.path.commonpath((base, path)) == base
    except ValueError:
        return False


def venv_prefix(executable):
    """Environment root of a launcher, or None when the marker file is absent."""
    prefix = os.path.realpath(os.path.join(os.path.dirname(str(executable)), os.pardir))
    return Path(prefix) if os.path.isfile(os.path.join(prefix, "pyvenv.cfg")) else None


def windows_apps_alias(executable):
    """The Microsoft Store alias lives in a WindowsApps directory, like runtime.mjs."""
    return os.path.basename(os.path.dirname(str(executable))).lower() == "windowsapps"


def contract_tools(path=CONTRACT):
    """Tool names declared in the single contract module; None when unreadable."""
    try:
        names = TOOL_DECLARATION.findall(path.read_text(encoding="utf-8"))
    except OSError:
        return None
    return names or None


def pinned(path=REQUIREMENTS):
    """Pinned engine versions from the dependency lock."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    found = {}
    for line in text.splitlines():
        match = PIN.match(line.strip())
        if match:
            found[match.group(1)] = match.group(2)
    return found


def host_facts(selected, root, development):
    """Everything runtime.mjs evaluates before accepting TRYLO_SIMULATION_PYTHON."""
    facts = {"variable": VARIABLE, "declared": bool(selected), "path": selected,
             "absolute": False, "file": False, "executable": False, "venv": False,
             "prefix": None, "windowsApps": False, "projectVenv": False, "projectFile": False,
             "development": bool(development)}
    if not facts["declared"]:
        return facts
    facts["absolute"] = os.path.isabs(str(selected))
    if not facts["absolute"]:
        return facts
    facts["windowsApps"] = windows_apps_alias(selected)
    real = os.path.realpath(str(selected))
    facts["file"] = os.path.isfile(real)
    facts["executable"] = os.access(real, os.X_OK)
    prefix = venv_prefix(selected)
    facts["prefix"] = None if prefix is None else str(prefix)
    facts["venv"] = prefix is not None
    facts["projectVenv"] = prefix is not None and contains(root, prefix)
    facts["projectFile"] = contains(root, real)
    return facts


def location_state(facts):
    """Verdict name for the environment's placement."""
    if facts["windowsApps"]:
        return "windowsapps_alias"
    if facts["development"]:
        return "development_checkout" if (facts["projectVenv"] or facts["projectFile"]) else "outside_project"
    if facts["projectVenv"] or facts["projectFile"]:
        return "simulation_project_venv"
    return "outside_project"


def host_checks(facts):
    """Structural verdicts in the order runtime.mjs applies them."""
    verdicts = []

    def skip(identifiers, cause):
        verdicts.extend((item, "unknown", "skipped: " + cause) for item in identifiers)

    if not facts["declared"]:
        verdicts.append(("host.variable", "fail", "not set"))
        skip(HOST_CHAIN[1:], "host.variable")
        return verdicts
    verdicts.append(("host.variable", "ok", "declared"))
    if not facts["absolute"]:
        verdicts.append(("host.absolute", "fail", "relative path"))
        skip(HOST_CHAIN[2:], "host.absolute")
        return verdicts
    verdicts.append(("host.absolute", "ok", "absolute path"))
    if not facts["file"]:
        verdicts.append(("host.file", "fail", "missing or not a regular file"))
        skip(HOST_CHAIN[3:], "host.file")
        return verdicts
    verdicts.append(("host.file", "ok", "regular file"))
    if not facts["executable"]:
        verdicts.append(("host.executable", "fail", "not executable"))
        skip(HOST_CHAIN[4:], "host.executable")
        return verdicts
    verdicts.append(("host.executable", "ok", "executable"))
    if not facts["venv"]:
        verdicts.append(("host.venv", "fail", "pyvenv.cfg missing"))
        skip(HOST_CHAIN[5:], "host.venv")
        return verdicts
    verdicts.append(("host.venv", "ok", facts["prefix"]))
    state = location_state(facts)
    refused = state in ("simulation_project_venv", "windowsapps_alias")
    verdicts.append(("host.location", "fail" if refused else "ok", state))
    return verdicts


def _run(command, cwd):
    """Argv only: an interpreter path with spaces needs no quoting and no shell."""
    completed = subprocess.run(command, cwd=str(cwd), stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=PROBE_TIMEOUT_S)
    return completed.returncode, completed.stdout, completed.stderr


def exit_status(code):
    """Spell any exit code as the Windows status word, and say whether it crashed.

    Python keeps the value as returned by the operating system, so the same
    crash arrives as -1073741502 through one launcher and 3221225794 through
    another; masking makes both report 0xC0000142.
    """
    value = code & 0xFFFFFFFF
    return "0x%08X" % value, value >= CRASH_STATUS


def _call(run, command, cwd):
    """One probe, classified so the report never guesses from an exit code alone."""
    try:
        code, output, stderr = run(command, cwd)
    except subprocess.TimeoutExpired:
        return {"state": "timeout"}
    except OSError as error:
        return {"state": "unlaunchable", "detail": type(error).__name__}
    if code != 0:
        status, crashed = exit_status(code)
        return {"state": "failed", "status": status, "crashed": crashed,
                "silent": not (output or b"").strip() and not (stderr or b"").strip(),
                "detail": "exit " + status}
    try:
        payload = json.loads((output or b"").decode("utf-8", "replace").strip())
    except ValueError:
        return {"state": "invalid"}
    return {"state": "ok", "payload": payload}


def probe_failure(outcome):
    """Detail and the repair a probe failure deserves.

    A silent NTSTATUS exit is a launcher defect, not a missing package, so it
    must not send the reader to the dependency list.
    """
    if outcome.get("crashed") and outcome.get("silent"):
        return ("launcher exited %s without output" % outcome["status"]), LAUNCHER_REPAIR
    return outcome.get("detail", outcome["state"]), None


def engine_facts(run, python):
    """Versions the selected interpreter reports, without importing the engine here."""
    outcome = _call(run, [python, "-I", "-B", "-c", PROBE], DESIGN)
    if outcome["state"] != "ok":
        return outcome
    payload = outcome["payload"]
    version = payload.get("python") if isinstance(payload, dict) else None
    if not (isinstance(version, list) and len(version) >= 3 and all(type(item) is int for item in version[:3])):
        return {"state": "invalid"}
    versions = {name: payload.get(name) for name in ("mujoco", "numpy")}
    if not all(value is None or isinstance(value, str) for value in versions.values()):
        return {"state": "invalid"}
    errors = payload.get("errors")
    if errors is not None and not isinstance(errors, dict):
        return {"state": "invalid"}
    return {"state": "ok", "python": version,
            "versions": versions,
            "errors": {name: detail for name, detail in (errors or {}).items() if isinstance(detail, str)}}


def worker_facts(run, python, argument):
    """Run the real worker probe of runtime.mjs and keep its own error vocabulary."""
    outcome = _call(run, [python, "-I", "-S", "-B", str(WORKER), argument], DESIGN)
    if outcome["state"] != "ok":
        return outcome
    payload = outcome["payload"]
    if isinstance(payload, dict) and isinstance(payload.get("error"), str):
        return {"state": "error", "error": payload["error"]}
    value = payload.get("value") if isinstance(payload, dict) else None
    if not isinstance(value, dict):
        return {"state": "invalid"}
    return {"state": "ok", "value": value}


def _append(checks, identifier, status, detail, repair=None):
    """Only a real failure carries repair text; a skipped check repeats its cause, not a new task."""
    checks.append({"id": identifier,
                   "requirement": "core" if identifier in CORE else "optional",
                   "status": status,
                   "detail": detail,
                   "repair": (repair or REPAIR.get(identifier)) if status == "fail" else None})


def preflight(env=None, root=None, development=None, run=None):
    """Build the structured report. Every argument is a seam for a test, never a product switch."""
    env = dict(os.environ if env is None else env)
    root = Path(REPO if root is None else root)
    run = _run if run is None else run
    development = contains(root, HERE) if development is None else bool(development)

    checks = []
    current_version = "%d.%d.%d" % sys.version_info[:3]
    tools = contract_tools()
    _append(checks, "contract.tools", "ok" if tools and set(SIMULATION_TOOLS) <= set(tools) else "fail",
            "%d tools" % len(tools) if tools else "unreadable " + CONTRACT.name)

    rule = sys.version_info[0] == MINIMUM_PYTHON[0] and sys.version_info[1] >= MINIMUM_PYTHON[1]
    _append(checks, "current.version", "ok" if rule else "fail", current_version)

    analysis = worker_facts(run, sys.executable, "--check") if tools else {"state": "invalid"}
    if tools is None:
        _append(checks, "worker.analysis", "unknown", "skipped: contract.tools")
    elif analysis["state"] == "ok":
        methods = analysis["value"].get("methods")
        methods = methods if isinstance(methods, list) else []
        agree = len(methods) == len(tools) and set(tools) <= set(methods)
        _append(checks, "worker.analysis", "ok" if agree else "fail",
                "%d methods" % len(methods) if agree else "worker reported %d, contract %d" % (len(methods), len(tools)))
    elif analysis["state"] == "error":
        _append(checks, "worker.analysis", "fail", analysis["error"])
    else:
        _append(checks, "worker.analysis", "fail", probe_failure(analysis)[0])

    selected = str(env.get(VARIABLE) or "")
    facts = host_facts(selected, root, development)
    for identifier, status, detail in host_checks(facts):
        _append(checks, identifier, status, detail)

    # Even the metadata probe launches the selected interpreter. Apply the
    # host's placement and environment checks before either probe can run.
    blocked = next((c["id"] for c in checks if c["id"] in HOST_CHAIN and c["status"] == "fail"), None)
    engine = None if blocked else engine_facts(run, selected)
    expected = pinned()
    _append(checks, "packages.pins", "ok" if {"mujoco", "numpy"} <= set(expected) else "fail",
            ", ".join("%s==%s" % item for item in sorted(expected.items())) or "no engine pins")

    if engine is None:
        _append(checks, "host.version", "unknown", "skipped: " + blocked)
        for name in ("mujoco", "numpy"):
            _append(checks, "packages." + name, "unknown", "skipped: " + blocked)
    elif engine["state"] != "ok":
        detail, repair = probe_failure(engine)
        _append(checks, "host.version", "fail", detail, repair)
        for name in ("mujoco", "numpy"):
            _append(checks, "packages." + name, "unknown", "skipped: host.version")
    else:
        version = engine["python"]
        version_ok = version[0] == MINIMUM_PYTHON[0] and version[1] >= MINIMUM_PYTHON[1]
        _append(checks, "host.version", "ok" if version_ok else "fail", "%d.%d.%d" % tuple(version[:3]))
        for name in ("mujoco", "numpy"):
            installed = engine["versions"].get(name)
            if name not in expected:
                _append(checks, "packages." + name, "unknown", "skipped: packages.pins")
            elif installed is None:
                reason = engine["errors"].get(name, "missing")
                _append(checks, "packages." + name, "fail", "missing (%s)" % reason)
            else:
                _append(checks, "packages." + name, "ok" if installed == expected[name] else "fail",
                        installed if installed == expected[name] else "%s != %s" % (installed, expected[name]))

    gated = all(check["status"] == "ok" for check in checks if check["id"] in GATE)
    if not gated:
        cause = next(check["id"] for check in checks if check["id"] in GATE and check["status"] != "ok")
        _append(checks, "worker.simulation", "unknown", "skipped: " + cause)
    else:
        outcome = worker_facts(run, str(selected), "--check-simulation")
        if outcome["state"] == "ok":
            methods = outcome["value"].get("methods") or []
            missing = [name for name in SIMULATION_TOOLS if name not in methods]
            _append(checks, "worker.simulation", "ok" if not missing else "fail",
                    "%d simulation methods" % len(methods) if not missing else "missing " + ", ".join(missing))
        elif outcome["state"] == "error":
            _append(checks, "worker.simulation", "fail", outcome["error"])
        else:
            detail, repair = probe_failure(outcome)
            _append(checks, "worker.simulation", "fail", detail, repair)

    reporting = {check["id"]: check for check in checks if check["requirement"] == "core"}
    analysis_ok = all(reporting[item]["status"] == "ok"
                      for item in ("contract.tools", "current.version", "worker.analysis"))
    synthesis_ok = all(check["status"] == "ok" for check in reporting.values())

    current_prefix = venv_prefix(sys.executable)
    _append(checks, "current.venv", "info", str(current_prefix) if current_prefix else "not a virtual environment")
    same = os.path.normcase(os.path.realpath(sys.executable)) == os.path.normcase(os.path.realpath(selected)) \
        if selected else False
    _append(checks, "current.selected", "info", "same" if same else "different")
    _append(checks, "path.spaces", "info", "path has spaces; passed as one argv element"
            if " " in str(selected) else "path has no spaces")

    repair = []
    for check in checks:
        if check["requirement"] == "core" and check["status"] == "fail" and check["repair"] not in repair:
            repair.append(check["repair"])

    return {
        "schema": "trylo-body-preflight/1",
        "readOnly": True,
        "status": "ready" if synthesis_ok else "blocked",
        "supported": {"analysis": analysis_ok, "synthesis": synthesis_ok},
        "interpreters": {
            "current": {"executable": sys.executable, "version": current_version,
                        "venv": current_prefix is not None,
                        "projectVenv": current_prefix is not None and contains(root, current_prefix)},
            "host": dict(facts, version="%d.%d.%d" % tuple(engine["python"][:3])
                         if engine and engine["state"] == "ok" else None,
                         sameAsCurrent=same),
        },
        "packages": {"expected": {name: expected[name] for name in ("mujoco", "numpy") if name in expected},
                     "installed": {name: engine["versions"].get(name)
                                   for name in ("mujoco", "numpy")} if engine and engine["state"] == "ok" else {},
                     "match": {name: engine["versions"].get(name) == expected.get(name)
                               for name in ("mujoco", "numpy")} if engine and engine["state"] == "ok" else {}},
        "python": {"minimum": "%d.%d" % MINIMUM_PYTHON},
        "checks": checks,
        "requirements": {"core": list(CORE), "optional": list(OPTIONAL)},
        "repair": repair,
    }


def redact(value, home):
    """Replace the user's home directory so a report can be attached without private paths."""
    if isinstance(value, str):
        return re.sub(re.escape(home), "<home>", value, flags=re.IGNORECASE) if home else value
    if isinstance(value, dict):
        return {key: redact(item, home) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item, home) for item in value]
    return value


def summary(report):
    """Short human view: the four answers, then only the checks that are not ok."""
    interpreters = report["interpreters"]
    expected = report["packages"]["expected"]
    installed = report["packages"]["installed"]
    lines = ["status      " + report["status"],
             "current     %s  %s" % (interpreters["current"]["version"], interpreters["current"]["executable"]),
             "host        %s  %s" % (interpreters["host"]["version"] or "?",
                                     interpreters["host"]["path"] or "(not set)"),
             "mujoco      %s / %s" % (installed.get("mujoco") or "-", expected.get("mujoco") or "?"),
             "numpy       %s / %s" % (installed.get("numpy") or "-", expected.get("numpy") or "?"),
             "analysis    " + ("ok" if report["supported"]["analysis"] else "unavailable"),
             "synthesis   " + ("ok" if report["supported"]["synthesis"] else "unavailable")]
    for check in report["checks"]:
        if check["requirement"] == "core" and check["status"] != "ok":
            lines.append("  %-7s %-19s %s" % (check["status"], check["id"], check["detail"]))
    if report["repair"]:
        lines.append("repair:")
        lines.extend("  " + item for item in report["repair"])
    return "\n".join(lines)


def _print(text):
    try:
        print(text, flush=True)
    except UnicodeEncodeError:
        print(text.encode("ascii", "backslashreplace").decode("ascii"), flush=True)


def _print_json(report):
    """UTF-8 bytes, so a redirected report stays valid whatever the console code page is."""
    text = json.dumps(report, ensure_ascii=False, allow_nan=False, indent=2, sort_keys=True) + "\n"
    stream = getattr(sys.stdout, "buffer", None)
    if stream is None:
        _print(text.rstrip("\n"))
        return
    stream.write(text.encode("utf-8"))
    stream.flush()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read-only check of the offline body simulation environment.")
    parser.add_argument("--json", action="store_true", help="print the structured report")
    parser.add_argument("--redact", action="store_true", help="replace the home directory with <home>")
    options = parser.parse_args(argv)

    report = preflight()
    if options.redact:
        report = redact(report, str(Path.home()))
    if options.json:
        _print_json(report)
    else:
        _print(summary(report))
    return 0 if report["status"] == "ready" else 1


if __name__ == "__main__":
    sys.exit(main())
