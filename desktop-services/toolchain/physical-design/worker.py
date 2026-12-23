"""One JSON computation per process. No paths, plugins, ROS discovery or device IO."""
import json
from pathlib import Path
import sys

# Launched with -I -S. Ordinary analysis imports only siblings and stdlib.
sys.path.append(str(Path(__file__).resolve().parent))

from assess import audit_tip, evaluate_design, fit_joint_delay, review_study
from design import screen_arm
from dynamics import trajectory_loads
from identify import identify
from model_xml import arm_mjcf
from qos import inspect_graph
from tracking import audit_tracking
from wiring import check_wiring

METHODS = {f.__name__: f for f in (evaluate_design, screen_arm, trajectory_loads, arm_mjcf,
                                    check_wiring, audit_tracking, audit_tip, fit_joint_delay,
                                    identify, review_study)}
METHODS["audit_ros_qos"] = inspect_graph
SIMULATION = ("simulate_body", "study_bodies", "synthesize_body")


def simulation_methods():
    # Use the host-selected virtual environment without processing .pth files,
    # user site packages, PYTHONPATH or the current project's Python modules.
    import site
    prefix = Path(sys.executable).parent.parent
    if not (prefix / "pyvenv.cfg").is_file():
        raise ValueError("simulation_venv_required")
    sys.path.extend(p for p in site.getsitepackages([str(prefix)]) if Path(p).name == "site-packages")
    try:
        import mujoco
        import numpy
        if (mujoco.__version__, numpy.__version__) != ("3.3.7", "2.3.5"):
            raise ValueError("simulation_version_mismatch")
        import body_loop
        from body_synthesis import synthesize_body
    except (ImportError, OSError) as exc:
        raise ValueError("simulation_dependency_missing") from exc
    return {method.__name__: method for method in (body_loop.simulate_body, body_loop.study_bodies, synthesize_body)}


def execute(message):
    name = message["name"]
    methods = simulation_methods() if name in SIMULATION else METHODS
    if name == "simulate_body" and message.get("capture") is True:
        from body_loop import simulate_for_view
        return simulate_for_view(message["input"], verify=message.get("verify", False),
                                 optimize=message.get("optimize", False))
    if name == "synthesize_body" and message.get("capture") is True:
        from body_synthesis import synthesize_for_view
        return synthesize_for_view(message["input"])
    result = methods[name](**message["input"])
    return {"xml": result} if name == "arm_mjcf" else result


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--check"]:
            result = dict(methods=[*METHODS, *SIMULATION], python=list(sys.version_info[:3]))
        elif sys.argv[1:] == ["--check-simulation"]:
            result = dict(methods=list(simulation_methods()))
        else:
            result = execute(json.load(sys.stdin.buffer))
        print(json.dumps(dict(value=result), allow_nan=False))
    except (ValueError, TypeError, KeyError, IndexError, ArithmeticError, RecursionError) as exc:
        print(json.dumps(dict(error=str(exc) or "invalid_design_data")))
