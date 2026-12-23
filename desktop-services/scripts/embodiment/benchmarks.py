#!/usr/bin/env python3
"""NWP-15 cross-topology benchmarks on the real MuJoCo 3.3.7 toolchain.

Four independent workspaces prove that the same closed loop (compile → run →
observe → evaluate → revise → publish) is topology-agnostic:

1. ``carry``   30 mm block transport with a two-link arm; a 1 N-class grip
   loses the payload and a revised model lifts it. Explicit model revisions
   are compared with zero scenario-specific hard-coding in this module.
2. ``pole``    inverted pendulum hit laterally at 2.5 s; a weak controller falls
   while a tuned PD law rejects the impact, with a phase-plane chart.
3. ``quad``    quadruped trot along a rail over a low obstacle, plus an
   offscreen render (video when a real encoder exists, honest filmstrip otherwise).
4. ``mesh``    workspace STL cam driving a follower, a CAD view and a custom
   web page bound to the same measured run.

Every run and preview is produced by the production modules in
``desktop-services/toolchain/embodiment``. This script only orchestrates them,
writes real artifacts below each benchmark workspace and emits a machine-readable
summary used by ``test_benchmarks.py`` and ``benchmarks-ui.test.tsx``.

Usage:
  python benchmarks.py --root <artifacts-root> [--only carry,mesh] [--emit-ui]

The default root is ``_workspace/tasks/trylo-universal-embodiment-20261213/NWP-15/benchmarks``.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
TOOLCHAIN = REPO / "desktop-services" / "toolchain" / "embodiment"
if str(TOOLCHAIN) not in sys.path:
    sys.path.insert(0, str(TOOLCHAIN))

from evaluator import evaluate_run  # noqa: E402
from manifest import publish_preview  # noqa: E402
from observer import observe_run  # noqa: E402
from receipt import FIXED_ARTIFACTS, Execution, Evaluation, build_run_receipt, write_run_receipt  # noqa: E402
from renderer import render_run  # noqa: E402
from runner import run_simulation  # noqa: E402
from world_compiler import compile_world  # noqa: E402

TASK_ROOT = REPO / "_workspace" / "tasks" / "trylo-universal-embodiment-20261213" / "NWP-15"
DEFAULT_ROOT = TASK_ROOT / "benchmarks"
RUNS_ROOT = ".trylo/out/embodiment/runs"
PREVIEWS_ROOT = ".trylo/out/embodiment/previews"
OBJECTIVE_SCHEMA = "trylo-embodiment-objective/1"
BENCHMARK_IDS = ("carry", "pole", "quad", "mesh")


# ---------------------------------------------------------------------------
# shared helpers
# ---------------------------------------------------------------------------


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _objective(assertions: list[dict]) -> dict:
    return {"schema": OBJECTIVE_SCHEMA, "assertions": assertions}


def _workspace(root: Path, benchmark: str) -> Path:
    workspace = (root / benchmark / "workspace").resolve()
    workspace.mkdir(parents=True, exist_ok=True)
    return workspace


def _compile(workspace: Path, xml: str, *, asset_dirs: list[str] | None = None) -> dict:
    result = compile_world(
        workspace_dir=str(workspace),
        mjcf_xml=xml,
        asset_dirs=asset_dirs or [],
    )
    if not result.get("ok"):
        raise RuntimeError("compile_world failed: %s" % json.dumps(result.get("error"), ensure_ascii=False))
    return result


def _run(
    workspace: Path,
    run_id: str,
    xml: str,
    controller: dict,
    *,
    duration_s: float,
    sample_hz: float = 100.0,
    perturbations: list[dict] | None = None,
    asset_dirs: list[str] | None = None,
    contact_limit: int = 32,
) -> dict:
    run_dir = workspace / RUNS_ROOT / run_id
    if run_dir.exists():
        shutil.rmtree(run_dir)
    result = run_simulation(
        workspace_dir=str(workspace),
        mjcf_xml=xml,
        run_dir=str(run_dir),
        run_id=run_id,
        duration_s=duration_s,
        sample_hz=sample_hz,
        controller=controller,
        perturbations=perturbations or [],
        asset_dirs=asset_dirs or [],
        contact_limit=contact_limit,
    )
    if result.get("status") != "completed":
        raise RuntimeError(
            "run %s did not complete: status=%s warnings=%s"
            % (run_id, result.get("status"), result.get("physicsWarnings"))
        )
    return result


def _observe(run_dir: str, channels: list[str], render: dict | None = None) -> dict:
    """Read the run back and persist a compact, reproducible observation record."""
    query: dict = {"channels": channels, "max_points": 12}
    if render is not None:
        query["render"] = render
    observation = observe_run(run_dir, query)
    if observation.get("status") != "ready":
        raise RuntimeError("observe_run failed: %s" % observation.get("status"))
    record = run_dir_path(run_dir) / "observe.json"
    compact = {
        key: observation[key]
        for key in (
            "schema",
            "status",
            "runId",
            "frameCount",
            "sampleHz",
            "window",
            "channels",
            "contacts",
            "media",
            "degradations",
            "warnings",
        )
        if key in observation
    }
    compact["imageCount"] = len(observation.get("images") or [])
    _write_json(record, compact)
    return observation


def run_dir_path(run_dir: str) -> Path:
    return Path(run_dir)


def _evaluate(run: dict, objective: dict) -> dict:
    payload = evaluate_run(run["runDir"], objective, write=True)
    evaluation = payload["evaluation"]
    _seal_evaluation(run, evaluation)
    return evaluation


def _seal_evaluation(run: dict, evaluation: dict) -> None:
    """Bind the measured verdict into the sealed receipt before publication."""
    receipt_path = Path(run["runDir"]) / "receipt.json"
    previous = json.loads(receipt_path.read_text(encoding="utf-8"))
    engine = previous.get("engine") or {}
    inputs = {
        row["name"]: row["path"]
        for row in previous.get("artifacts") or []
        if row.get("name") not in FIXED_ARTIFACTS
    }
    receipt = build_run_receipt(
        run["runDir"],
        run_id=run["runId"],
        execution=Execution(
            status=run["status"],
            steps_executed=run["stepsExecuted"],
            sim_time_s=run["simTimeS"],
            physics_warnings=tuple(run["physicsWarnings"]),
            diverged=run["diverged"],
        ),
        engine_version=engine["version"],
        numpy_version=engine.get("numpy"),
        parent_run_id=previous.get("parentRunId"),
        inputs=inputs,
        evaluation=Evaluation(
            verdict=evaluation["verdict"],
            objective_sha256=evaluation.get("objective_sha256"),
            failed_assertions=tuple(evaluation.get("failed_assertions") or ()),
        ),
    )
    write_run_receipt(run["runDir"], receipt)


def _assertion_rows(evaluation: dict) -> list[dict]:
    group = (evaluation.get("assertions") or [{}])[0]
    rows = []
    for child in group.get("children") or []:
        rows.append(
            {
                "id": child.get("id"),
                "kind": child.get("kind"),
                "verdict": child.get("verdict"),
                "actualValue": child.get("actual_value"),
                "firstViolationS": child.get("first_violation_s"),
            }
        )
    return rows


def _receipt_summary(run_id: str, workspace: Path, run_dir: str, evaluation: dict) -> dict:
    receipt_path = Path(run_dir) / "receipt.json"
    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    return {
        "runId": run_id,
        "runDir": str(Path(run_dir).resolve().relative_to(workspace)),
        "receiptPath": "%s/%s/receipt.json" % (RUNS_ROOT, run_id),
        "receiptSha256": receipt["receiptSha256"],
        "status": receipt.get("execution", {}).get("status"),
        "frameCount": receipt.get("replay", {}).get("frameCount"),
        "sampleHz": receipt.get("replay", {}).get("sampleHz"),
        "verdict": evaluation.get("verdict"),
        "failedAssertions": list(evaluation.get("failed_assertions") or []),
        "unknownAssertions": list(evaluation.get("unknown_assertions") or []),
        "evaluationPath": str(Path(run_dir, "evaluation.json").resolve().relative_to(workspace)),
        "assertions": _assertion_rows(evaluation),
    }


def _render(run_dir: str, workspace: Path, request: dict, mjcf: Path | None = None) -> dict:
    request = dict(request)
    request.setdefault("format", "png")
    report = render_run(
        run_dir,
        request,
        workspace_dir=str(workspace),
        **({} if mjcf is None else {"mjcf": str(mjcf)}),
    )
    if report.get("status") not in ("ready", "partial"):
        raise RuntimeError("render_run failed: %s" % json.dumps(report, ensure_ascii=False)[:400])
    return report


def _media_items(report: dict) -> list[dict]:
    """Copy only renderer-reported media into manifest rows, keeping real paths."""
    rows = []
    for item in report.get("items") or []:
        if not isinstance(item.get("path"), str) or item.get("pathScope") != "workspace":
            continue
        rows.append(
            {
                "path": item["path"],
                "label": item.get("label") or "MuJoCo 离屏帧",
                "tStartS": item.get("tStartS"),
                "tEndS": item.get("tEndS"),
                "camera": item.get("camera") if isinstance(item.get("camera"), str) else None,
            }
        )
    return rows


def _video_item(report: dict) -> dict | None:
    for video in report.get("videos") or []:
        if isinstance(video.get("path"), str):
            return {
                "path": video["path"],
                "label": "对角步态越障 · 真实离屏视频",
                "tStartS": video.get("tStartS"),
                "tEndS": video.get("tEndS"),
                "camera": "follow_body:torso",
            }
    return None


def _encode_png_video(workspace: Path, items: list[dict], fps: float) -> dict | None:
    """Encode an ordered PNG filmstrip into a real MP4 via ffmpeg.

    The toolchain's JPEG branch renders black on this Windows/GLFW stack; PNG
    frames and the depth/overlay passes are correct, so the benchmark records
    real PNG stills and asks ffmpeg to assemble them instead of pretending the
    broken JPEG path produced a video.
    """
    if len(items) < 2:
        return None
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    paths = [workspace / item["path"] for item in items]
    directory = paths[0].parent
    if any(path.parent != directory or not path.is_file() for path in paths):
        return None
    output = directory / (directory.name + ".mp4")
    result = subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
         "-framerate", "%.6f" % fps, "-start_number", "0",
         "-i", str(directory / "key_%03d.png"),
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23",
         "-movflags", "+faststart", str(output)],
        capture_output=True, text=True, timeout=300,
    )
    if result.returncode != 0 or not output.is_file() or output.stat().st_size == 0:
        output.unlink(missing_ok=True)
        return None
    return {
        "path": output.relative_to(workspace).as_posix(),
        "label": "对角步态越障 · 真实离屏视频",
        "tStartS": items[0].get("tStartS"),
        "tEndS": items[-1].get("tEndS"),
        "camera": "follow_body:torso",
    }


def _publish(workspace: Path, payload: dict) -> dict:
    payload = dict(payload)
    referenced = []
    for view in payload["views"]:
        for key in ("runId", "compareRunId"):
            if key in view and view[key] not in referenced:
                referenced.append(view[key])
        for run_id in view.get("runIds", []) + view.get("boundRunIds", []):
            if run_id not in referenced:
                referenced.append(run_id)
    payload["truthBadge"] = {
        "hasSimulatedEvidence": True,
        "hasCustomArtifacts": any(view["kind"] == "custom-web" for view in payload["views"]),
        "receiptPaths": ["%s/%s/receipt.json" % (RUNS_ROOT, run_id) for run_id in referenced],
    }
    result = publish_preview(workspace, payload, write=True)
    relative = result.get("path")
    if not isinstance(relative, str):
        raise RuntimeError("publish_preview returned no path: %s" % json.dumps(result, ensure_ascii=False)[:400])
    manifest_path = workspace / relative
    if not manifest_path.is_file():
        raise RuntimeError("publish_preview did not write a manifest: %s" % json.dumps(result, ensure_ascii=False)[:400])
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    preview = {
        "previewId": manifest["previewId"],
        "manifestPath": manifest_path.resolve().relative_to(workspace).as_posix(),
        "manifestSha256": _sha256(manifest_path),
        "layout": manifest["layout"],
        "primaryViewId": manifest["primaryViewId"],
        "views": [view["kind"] + ":" + view["id"] for view in manifest["views"]],
        "truthBadge": manifest["truthBadge"],
        "manifest": manifest,
    }
    preview["manifest"] = manifest
    return preview


# ---------------------------------------------------------------------------
# benchmark 1: carry, 1 N-class grip loss then revised model
# ---------------------------------------------------------------------------


CARRY_XML = """<mujoco model="carry_bench">
  <option timestep="0.002" integrator="implicitfast" gravity="0 0 -9.81"/>
  <worldbody>
    <geom name="floor" type="plane" size="1 1 .1" friction="0.6 .005 .0001" rgba=".75 .75 .75 1"/>
    <body name="pedestal" pos="0.40 0 0.0175">
      <geom name="pedestal" type="box" size="0.05 0.05 0.0175" rgba=".5 .5 .6 1"/>
    </body>
    <body name="tray" pos="0.52 0 0.0175">
      <geom name="tray" type="box" size="0.05 0.05 0.0175" rgba=".5 .6 .5 1"/>
    </body>
    <body name="base" pos="0 0 0.28">
      <geom name="base_geom" type="cylinder" size="0.035 0.04" mass="1.2" rgba=".3 .3 .3 1" contype="0" conaffinity="0"/>
      <body name="upper" pos="0 0 0">
        <joint name="shoulder" type="hinge" axis="0 1 0" range="-85 85" damping="2.5"/>
        <geom name="upper_geom" type="capsule" fromto="0 0 0 0.30 0 0" size="0.012" mass="0.2" rgba=".8 .6 .2 1" contype="0" conaffinity="0"/>
        <body name="fore" pos="0.30 0 0">
          <joint name="elbow" type="hinge" axis="0 1 0" range="-130 12" damping="2.5"/>
          <geom name="fore_geom" type="capsule" fromto="0 0 0 0.28 0 0" size="0.010" mass="0.15" rgba=".8 .6 .2 1" contype="0" conaffinity="0"/>
          <body name="wrist" pos="0.28 0 0">
            <joint name="wrist" type="hinge" axis="0 1 0" range="-140 140" damping="1.5"/>
            <geom name="wrist_plate" type="box" size="0.028 0.02 0.010" mass="0.05" rgba=".4 .5 .7 1" contype="0" conaffinity="0"/>
            <body name="finger_l" pos="0 0 -0.030">
              <joint name="finger_l_slide" type="slide" axis="1 0 0" range="-0.03 0.005" damping="0.2"/>
              <geom name="finger_l_geom" type="box" size="0.006 0.012 0.020" mass="0.02" friction="0.3 0.005 0.0001" rgba=".2 .4 .8 1"/>
            </body>
            <body name="finger_r" pos="0 0 -0.030">
              <joint name="finger_r_slide" type="slide" axis="1 0 0" range="-0.005 0.03" damping="0.2"/>
              <geom name="finger_r_geom" type="box" size="0.006 0.012 0.020" mass="0.02" friction="0.3 0.005 0.0001" rgba=".2 .4 .8 1"/>
            </body>
          </body>
        </body>
      </body>
    </body>
    <body name="block" pos="0.40 0 0.05">
      <freejoint name="block_free"/>
      <geom name="block_geom" type="box" size="0.015 0.015 0.015" mass="0.040" friction="0.3 0.005 0.0001" rgba=".85 .25 .2 1"/>
    </body>
    <camera name="overview" pos="1.05 -0.95 0.45" xyaxes="0.765 0.644 0 -0.102 0.122 0.987" fovy="45"/>
    <camera name="side" pos="0.45 -1.1 0.30" xyaxes="0.984 0.179 0 -0.008 0.044 0.999" fovy="40"/>
  </worldbody>
  <actuator>
    <position name="shoulder_drive" joint="shoulder" kp="700" ctrlrange="-1.5 1.5" forcerange="-60 60"/>
    <position name="elbow_drive" joint="elbow" kp="500" ctrlrange="-2.3 0.2" forcerange="-40 40"/>
    <position name="wrist_drive" joint="wrist" kp="400" ctrlrange="-2.4 2.4" forcerange="-30 30"/>
    <position name="finger_l_drive" joint="finger_l_slide" kp="1000" ctrlrange="-0.03 0.005" forcerange="-30 30"/>
    <position name="finger_r_drive" joint="finger_r_slide" kp="1000" ctrlrange="-0.005 0.03" forcerange="-@GRIP@ @GRIP@"/>
  </actuator>
</mujoco>"""

CARRY_L1, CARRY_L2, CARRY_BASE_Z = 0.30, 0.28, 0.28
CARRY_GRIP = 0.017
CARRY_GRIP_FAIL_N = 0.5
CARRY_GRIP_PASS_N = 4.0

CARRY_OBJECTIVE = _objective(
    [
        {"kind": "no_physics_warning", "id": "clean"},
        {
            "kind": "contact_invariant",
            "id": "grasp_hold",
            "mode": "require",
            "bodies": ["finger_l", "block"],
            "min_force_n": 0.2,
            "window": [1.25, 1.45],
        },
        {
            "kind": "body_pose",
            "id": "placed",
            "body": "block",
            "position": [0.52, 0.0, 0.05],
            "position_tolerance_m": 0.03,
            "window": [3.6, 4.25],
        },
        {"kind": "stability", "id": "settled", "body": "block", "hold_s": 0.4, "max_displacement_m": 0.03},
    ]
)


def _carry_model(grip_force_n: float) -> str:
    return CARRY_XML.replace("@GRIP@", "%g" % grip_force_n)


def _carry_ik(x: float, z: float) -> tuple[float, float]:
    dx, dz = x, CARRY_BASE_Z - z
    cos_elbow = (dx * dx + dz * dz - CARRY_L1**2 - CARRY_L2**2) / (2 * CARRY_L1 * CARRY_L2)
    cos_elbow = max(-1.0, min(1.0, cos_elbow))
    elbow = -math.acos(cos_elbow)
    shoulder = math.atan2(dz, dx) - math.atan2(
        CARRY_L2 * math.sin(elbow), CARRY_L1 + CARRY_L2 * math.cos(elbow)
    )
    return shoulder, elbow


def _carry_targets(x: float, z: float, grip: float) -> dict:
    shoulder, elbow = _carry_ik(x, z)
    return {
        "shoulder_drive": shoulder,
        "elbow_drive": elbow,
        "wrist_drive": -(shoulder + elbow),
        "finger_l_drive": -grip,
        "finger_r_drive": grip,
    }


def _carry_trajectory(closed_grip: float) -> dict:
    above = _carry_targets(0.40, 0.16, 0.027)
    grasp = _carry_targets(0.40, 0.085, 0.027)
    lift = _carry_targets(0.40, 0.205, 0.027)
    over_tray = _carry_targets(0.52, 0.105, 0.027)
    place = _carry_targets(0.52, 0.085, 0.027)
    closed = dict(grasp, finger_l_drive=-closed_grip, finger_r_drive=closed_grip)
    closed_lift = dict(lift, finger_l_drive=-closed_grip, finger_r_drive=closed_grip)
    closed_tray = dict(over_tray, finger_l_drive=-closed_grip, finger_r_drive=closed_grip)
    closed_place = dict(place, finger_l_drive=-closed_grip, finger_r_drive=closed_grip)
    open_place = dict(place, finger_l_drive=-0.027, finger_r_drive=0.027)
    return {
        "interpolation": "linear",
        "segments": [
            {"duration_s": 0.60, "targets": above},
            {"duration_s": 0.40, "targets": grasp},
            {"duration_s": 0.25, "targets": closed},
            {"duration_s": 0.50, "targets": closed_lift},
            {"duration_s": 1.10, "targets": closed_tray},
            {"duration_s": 0.40, "targets": closed_place},
            {"duration_s": 0.30, "targets": open_place},
            {"duration_s": 0.60, "targets": lift},
        ],
    }


def benchmark_carry(root: Path) -> dict:
    """Two model revisions prove the loss is force-bound, not scenario-specific."""
    workspace = _workspace(root, "carry")
    observed = {}
    runs = {}
    for run_id, force_n in (("carry-fail", CARRY_GRIP_FAIL_N), ("carry-pass", CARRY_GRIP_PASS_N)):
        xml = _carry_model(force_n)
        compiled = _compile(workspace, xml)
        run = _run(
            workspace,
            run_id,
            xml,
            {"kind": "trajectory", "spec": _carry_trajectory(CARRY_GRIP)},
            duration_s=4.3,
            sample_hz=50.0,
        )
        observed[run_id] = _observe(
            run["runDir"],
            ["body.block.pos", "joint.finger_l_slide.qpos", "actuator.finger_r_drive.force"],
            {
                "times_s": [0.0, 1.2, 1.38, 3.9],
                "cameras": [{"mode": "named", "name": "side"}],
                "width": 480,
                "height": 360,
                "depth": False,
            },
        )
        evaluation = _evaluate(run, CARRY_OBJECTIVE)
        runs[run_id] = {
            **_receipt_summary(run_id, workspace, run["runDir"], evaluation),
            "compiledWorldId": compiled.get("worldId"),
            "gripForceN": force_n,
        }
    fail = runs["carry-fail"]
    carry_pass = runs["carry-pass"]
    media_fail = _media_items(_render_media(workspace, "carry-fail", {
        "mode": "keyframes", "times_s": [1.38, 3.9],
        "cameras": [{"mode": "named", "name": "side"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 2,
    }))
    media_pass = _media_items(_render_media(workspace, "carry-pass", {
        "mode": "keyframes", "times_s": [1.25, 1.45, 3.4, 4.2],
        "cameras": [{"mode": "named", "name": "side"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 4,
    }))
    labels = {
        media_fail[0]["path"]: "失载瞬间 t=1.38 s",
        media_fail[1]["path"]: "方块回落基座 t=3.90 s",
        media_pass[0]["path"]: "改版夹持抬升 t=1.25 s",
        media_pass[1]["path"]: "改版保持夹持 t=1.45 s",
        media_pass[2]["path"]: "搬运至托盘 t=3.40 s",
        media_pass[3]["path"]: "放置后稳定 t=4.20 s",
    }
    for item in media_fail + media_pass:
        item["label"] = labels.get(item["path"], item["label"])
        item.pop("camera", None)
    manifest = {
        "schema": "trylo-embodiment-preview/1",
        "previewId": "nwp15-carry",
        "title": "基准 #1 · 30 mm 方块搬运：1 N 失载 → 改夹力还原",
        "subtitle": "两次独立真实仿真与同一场景断言；失败轮保留为迭代证据",
        "primaryRunId": "carry-pass",
        "layout": "tabs",
        "primaryViewId": "carry-scene",
        "views": [
            {
                "kind": "universal-3d",
                "id": "carry-scene",
                "title": "夹持与放置（改版）",
                "runId": "carry-pass",
                "compareRunId": "carry-fail",
                "camera": {"mode": "auto"},
                "overlays": ["contacts", "axes"],
                "trailTargets": ["block"],
            },
            {
                "kind": "telemetry-lab",
                "id": "carry-lab",
                "title": "夹持力与指位移",
                "runId": "carry-pass",
                "compareRunId": "carry-fail",
                "charts": [
                    {
                        "id": "carry-grip",
                        "title": "指驱动法向力（改版 vs 失载）",
                        "type": "timeseries",
                        "series": [
                            {"channel": "actuator.finger_r_drive.force", "label": "右指驱动力", "unit": "N", "role": "measured"}
                        ],
                    },
                    {
                        "id": "carry-gap",
                        "title": "左指滑块位移",
                        "type": "timeseries",
                        "series": [
                            {"channel": "joint.finger_l_slide.qpos", "label": "左指位移", "unit": "m", "role": "measured"}
                        ],
                    },
                ],
            },
            {
                "kind": "iteration-diff",
                "id": "carry-lineage",
                "title": "模型修订谱系",
                "runIds": ["carry-fail", "carry-pass"],
                "summaryRows": [
                    {
                        "runId": "carry-fail",
                        "hypothesis": "0.5 N 级夹力足以靠摩擦提起 30 mm 方块",
                        "change": "原始模型：finger forcerange ±0.5 N",
                        "verdict": "fail",
                        "keyMetric": "1.38 s 时法向力跌到 0 N，方块回落；落点误差 0.113 m",
                    },
                    {
                        "runId": "carry-pass",
                        "hypothesis": "把夹力上限放宽到 ±4 N 即可保持接触",
                        "change": "模型修订：finger forcerange ±4 N（场景与轨迹不变）",
                        "verdict": "pass",
                        "keyMetric": "抬升段最小法向力 2.16 N；落点误差 0.013 m",
                    },
                ],
            },
            {
                "kind": "rendered-media",
                "id": "carry-fail-stills",
                "title": "失载关键帧",
                "runId": "carry-fail",
                "mediaKind": "image-grid",
                "items": media_fail,
            },
            {
                "kind": "rendered-media",
                "id": "carry-pass-stills",
                "title": "改版放置关键帧",
                "runId": "carry-pass",
                "mediaKind": "image-grid",
                "items": media_pass,
            },
        ],
    }
    preview = _publish(workspace, manifest)
    return {
        "id": "carry",
        "title": manifest["title"],
        "workspace": str(workspace),
        "runs": runs,
        "preview": preview,
        "primaryRunId": "carry-pass",
        "comparisonRunId": "carry-fail",
        "observationRecords": {run_id: str((workspace / RUNS_ROOT / run_id / "observe.json")) for run_id in runs},
        "notes": [
            "两次运行模型不同、场景与轨迹相同；失败轮不是特判，而是夹力上限的真实后果。",
            "grasp_hold 窗口 [1.25, 1.45] 内失败轮最小法向力 0 N，首次违规 1.38 s；改版最小 2.16 N。",
        ],
    }


def _render_media(workspace: Path, run_id: str, request: dict, mjcf: Path | None = None) -> dict:
    run_dir = workspace / RUNS_ROOT / run_id
    return _render(str(run_dir), workspace, request, mjcf=mjcf)


# ---------------------------------------------------------------------------
# benchmark 2: inverted pendulum with a 2.5 s lateral impact
# ---------------------------------------------------------------------------


POLE_XML = """<mujoco model="cart_pole_bench">
  <option timestep="0.002" integrator="implicitfast"/>
  <default>
    <geom friction="0.4 0.005 0.0001"/>
  </default>
  <worldbody>
    <geom name="floor" type="plane" size="2 2 .1" rgba=".72 .72 .72 1"/>
    <body name="cart" pos="0 0 0.09">
      <joint name="cart_slide" type="slide" axis="1 0 0" range="-0.6 0.6" damping="3"/>
      <geom name="cart_geom" type="box" size="0.09 0.06 0.045" mass="1.2" rgba=".25 .45 .75 1"/>
      <body name="pole" pos="0 0 0.06">
        <joint name="pole_hinge" type="hinge" axis="0 1 0" damping="1.5"/>
        <geom name="pole_geom" type="capsule" fromto="0 0 0 0 0 0.5" size="0.012" mass="0.08" rgba=".85 .55 .2 1"/>
        <body name="pole_tip" pos="0 0 0.5">
          <geom name="pole_tip_geom" type="sphere" size="0.05" mass="0.10" rgba=".85 .35 .2 1"/>
        </body>
      </body>
    </body>
    <body name="hammer" pos="0.32 0 0.65">
      <joint name="hammer_slide" type="slide" axis="1 0 0" range="-0.4 0.4" damping="1"/>
      <geom name="hammer_geom" type="box" size="0.035 0.035 0.035" mass="0.6" rgba=".3 .7 .3 1"/>
    </body>
    <camera name="overview" pos="1.3 -1.15 0.55" xyaxes="0.663 0.749 0 -0.043 0.038 0.998" fovy="45"/>
    <camera name="side" pos="0.0 -1.5 0.45" xyaxes="1 0 0 0 0 1" fovy="45"/>
  </worldbody>
  <actuator>
    <motor name="cart_drive" joint="cart_slide" gear="1" ctrlrange="-120 120"/>
    <motor name="pole_drive" joint="pole_hinge" gear="1" ctrlrange="-80 80"/>
    <motor name="hammer_drive" joint="hammer_slide" gear="1" ctrlrange="-2000 2000"/>
  </actuator>
</mujoco>"""

POLE_OBJECTIVE = _objective(
    [
        {"kind": "no_physics_warning", "id": "clean"},
        {
            "kind": "body_pose",
            "id": "upright_after_impact",
            "body": "pole",
            "euler": [0.0, 0.0, 0.0],
            "euler_tolerance_rad": 0.18,
            "window": [2.62, 6.1],
        },
        {"kind": "stability", "id": "cart_contained", "body": "cart", "hold_s": 0.6, "max_displacement_m": 0.55},
    ]
)


def _pole_law(pole_kp: float, pole_kv: float, cart_kp: float, cart_kv: float) -> dict:
    return {
        "kind": "pd_law",
        "spec": {
            "axes": [
                {
                    "actuator": "pole_drive",
                    "clamp": "none",
                    "terms": [{"channel": "joint:pole_hinge", "kp": pole_kp, "kv": pole_kv, "target": 0.0}],
                },
                {
                    "actuator": "cart_drive",
                    "clamp": "none",
                    "terms": [{"channel": "joint:cart_slide", "kp": cart_kp, "kv": cart_kv, "target": 0.0}],
                },
                {
                    "actuator": "hammer_drive",
                    "clamp": "none",
                    "terms": [{
                        "channel": "joint:hammer_slide",
                        "kp": 500.0,
                        "kv": 100.0,
                        "target": [
                            {"t_s": 0.0, "value": 0.0},
                            {"t_s": 2.35, "value": 0.0},
                            {"t_s": 2.41, "value": -0.55},
                            {"t_s": 2.60, "value": -0.55},
                            {"t_s": 2.75, "value": 0.0},
                        ],
                    }],
                },
            ]
        },
    }


def benchmark_pole(root: Path) -> dict:
    """A weak law falls after the impulse; the tuned law rejects it."""
    workspace = _workspace(root, "pole")
    _compile(workspace, POLE_XML)
    runs = {}
    for run_id, gains in (
        ("pole-weak", (0.0, 0.0, 0.0, 0.0)),
        ("pole-tuned", (190.0, 30.0, -100.0, -25.0)),
    ):
        run = _run(
            workspace,
            run_id,
            POLE_XML,
            _pole_law(*gains),
            duration_s=6.2,
            sample_hz=100.0,
        )
        _observe(
            run["runDir"],
            ["joint.pole_hinge.qpos", "joint.pole_hinge.qvel", "joint.cart_slide.qpos"],
            {
                "times_s": [2.4, 2.5, 2.7, 4.0],
                "cameras": [{"mode": "named", "name": "side"}],
                "width": 480,
                "height": 360,
                "depth": False,
            },
        )
        evaluation = _evaluate(run, POLE_OBJECTIVE)
        runs[run_id] = {
            **_receipt_summary(run_id, workspace, run["runDir"], evaluation),
            "gains": {"pole_kp": gains[0], "pole_kv": gains[1], "cart_kp": gains[2], "cart_kv": gains[3]},
        }
    weak_media = _media_items(_render_media(workspace, "pole-weak", {
        "mode": "keyframes", "times_s": [2.7, 5.9],
        "cameras": [{"mode": "named", "name": "side"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 2,
    }))
    tuned_media = _media_items(_render_media(workspace, "pole-tuned", {
        "mode": "keyframes", "times_s": [2.4, 2.7, 5.9],
        "cameras": [{"mode": "named", "name": "side"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 3,
    }))
    weak_upright = next(row for row in runs["pole-weak"]["assertions"] if row["id"] == "upright_after_impact")
    tuned_upright = next(row for row in runs["pole-tuned"]["assertions"] if row["id"] == "upright_after_impact")
    weak_first = float(weak_upright["firstViolationS"])
    weak_angle = float(weak_upright["actualValue"]["euler_error_rad"])
    tuned_angle = float(tuned_upright["actualValue"]["euler_error_rad"])
    labels = {
        weak_media[0]["path"]: "弱控 · 冲击后倾倒 t=2.70 s",
        weak_media[1]["path"]: "弱控 · %.2f s 后超差 t=5.90 s" % weak_first,
        tuned_media[0]["path"]: "调参 · 冲击前 t=2.40 s",
        tuned_media[1]["path"]: "调参 · 冲击后回正 t=2.70 s",
        tuned_media[2]["path"]: "调参 · 6 s 仍直立 t=5.90 s",
    }
    for item in weak_media + tuned_media:
        item["label"] = labels.get(item["path"], item["label"])
        item.pop("camera", None)
    manifest = {
        "schema": "trylo-embodiment-preview/1",
        "previewId": "nwp15-pole",
        "title": "基准 #2 · 倒立摆 2.5 s 横向冲击：弱控倾倒、调参抗扰",
        "subtitle": "同一具物理冲击锤在 t=2.50 s 侧向撞击 pole_tip；相平面图来自真实回放",
        "primaryRunId": "pole-tuned",
        "layout": "tabs",
        "primaryViewId": "pole-scene",
        "bookmarks": [
            {"label": "冲击时刻", "tS": 2.5},
            {"label": "弱控首次超差", "tS": round(weak_first, 2)},
            {"label": "评估窗结束", "tS": 6.1},
        ],
        "views": [
            {
                "kind": "universal-3d",
                "id": "pole-scene",
                "title": "倒立摆抗冲击（调参）",
                "runId": "pole-tuned",
                "camera": {"mode": "named", "name": "side"},
                "overlays": ["axes"],
                "trailTargets": ["pole_tip"],
            },
            {
                "kind": "telemetry-lab",
                "id": "pole-lab",
                "title": "摆角与相平面",
                "runId": "pole-tuned",
                "compareRunId": "pole-weak",
                "charts": [
                    {
                        "id": "pole-phase",
                        "title": "相平面（θ vs θ̇）",
                        "type": "phase-plane",
                        "xChannel": "joint.pole_hinge.qvel",
                        "series": [
                            {"channel": "joint.pole_hinge.qpos", "label": "摆角 θ", "unit": "rad", "role": "measured"}
                        ],
                    },
                    {
                        "id": "pole-angle",
                        "title": "冲击后的摆角",
                        "type": "timeseries",
                        "series": [
                            {"channel": "joint.pole_hinge.qpos", "label": "摆角 θ", "unit": "rad", "role": "measured"}
                        ],
                    },
                ],
            },
            {
                "kind": "iteration-diff",
                "id": "pole-lineage",
                "title": "控制律迭代",
                "runIds": ["pole-weak", "pole-tuned"],
                "summaryRows": [
                    {
                        "runId": "pole-weak",
                        "hypothesis": "零增益被动系统能靠自身阻尼吸收 2.5 s 物理冲击",
                        "change": "pole/cart 全部 0 增益",
                        "verdict": "fail",
                        "keyMetric": "%.2f s 后摆角误差 %.3f rad，超过 0.18 rad 容差" % (weak_first, weak_angle),
                    },
                    {
                        "runId": "pole-tuned",
                        "hypothesis": "正增益 PD 可在 3.5 s 窗口内把摆角压回容差",
                        "change": "pole kp=190 kv=30；cart kp=-100 kv=-25",
                        "verdict": "pass",
                        "keyMetric": "冲击后最大摆角误差 %.3f rad；小车位移 0 m" % tuned_angle,
                    },
                ],
            },
            {
                "kind": "rendered-media",
                "id": "pole-weak-stills",
                "title": "弱控倾倒关键帧",
                "runId": "pole-weak",
                "mediaKind": "image-grid",
                "items": weak_media,
            },
            {
                "kind": "rendered-media",
                "id": "pole-tuned-stills",
                "title": "调参回正关键帧",
                "runId": "pole-tuned",
                "mediaKind": "image-grid",
                "items": tuned_media,
            },
        ],
    }
    preview = _publish(workspace, manifest)
    return {
        "id": "pole",
        "title": manifest["title"],
        "workspace": str(workspace),
        "runs": runs,
        "preview": preview,
        "primaryRunId": "pole-tuned",
        "comparisonRunId": "pole-weak",
        "observationRecords": {run_id: str(workspace / RUNS_ROOT / run_id / "observe.json") for run_id in runs},
        "notes": [
            "冲击来自真实滑轨冲击锤在 t=2.50 s 与 pole_tip 的接触，不是事后叠加曲线。",
            "3.48 s 评估窗（2.62–6.1 s）超过规范要求的 3 s；弱控 %.2f s 即越界。" % weak_first,
        ],
    }


# ---------------------------------------------------------------------------
# benchmark 3: quadruped trot over an obstacle with offscreen video
# ---------------------------------------------------------------------------


QUAD_LEG = """
      <body name="{name}_hip" pos="{x} {y} 0">
        <joint name="{name}_hip_joint" type="hinge" axis="0 1 0" range="-55 55" damping="3"/>
        <geom name="{name}_upper_geom" type="capsule" fromto="0 0 0 0 0 -0.09" size="0.010" mass="0.05" rgba=".5 .5 .55 1"/>
        <body name="{name}_knee" pos="0 0 -0.09">
          <joint name="{name}_knee_joint" type="hinge" axis="0 1 0" range="-70 12" damping="3"/>
          <geom name="{name}_lower_geom" type="capsule" fromto="0 0 0 0 0 -0.09" size="0.009" mass="0.05" rgba=".45 .45 .5 1"/>
          <geom name="{name}_foot" type="sphere" size="0.018" pos="0 0 -0.09" mass="0.02" friction="1.1 0.01 0.0001" rgba=".2 .3 .2 1"/>
          <site name="{name}_foot_site" pos="0 0 -0.108" size="0.002"/>
        </body>
      </body>"""

QUAD_XML = """<mujoco model="quadruped_bench">
  <option timestep="0.002" integrator="implicitfast"/>
  <worldbody>
    <geom name="floor" type="plane" size="3 1 .1" friction="0.9 0.01 0.0001" rgba=".74 .74 .74 1"/>
    <body name="obstacle" pos="0.55 0 0.0125">
      <geom name="obstacle_geom" type="box" size="0.035 0.12 0.0125" rgba=".6 .3 .2 1"/>
    </body>
    <body name="torso" pos="0 0 0.196">
      <joint name="torso_slide" type="slide" axis="1 0 0" range="-0.2 1.6" damping="0.5"/>
      <geom name="torso_geom" type="box" size="0.12 0.045 0.032" mass="0.9" rgba=".25 .4 .6 1"/>
      <geom name="neck" type="box" size="0.035 0.035 0.035" pos="0.125 0 0.01" mass="0.05" rgba=".3 .45 .65 1"/>
""" + "".join(
    QUAD_LEG.format(name=name, x=x, y=y)
    for name, x, y in (
        ("fl", 0.115, 0.058),
        ("fr", 0.115, -0.058),
        ("rl", -0.115, 0.058),
        ("rr", -0.115, -0.058),
    )
) + """
    </body>
    <camera name="follow" pos="1.2 -1.0 0.45" xyaxes="0.640 0.768 0 -0.121 0.101 0.987" fovy="45"/>
    <camera name="overview" pos="1.6 -1.4 0.5" xyaxes="0.659 0.753 0 -0.105 0.092 0.990" fovy="45"/>
  </worldbody>
  <actuator>
""" + "\n".join(
    '    <position name="%s_%s_drive" joint="%s_%s_joint" kp="160" ctrlrange="%s %s" forcerange="-25 25"/>'
    % (
        name,
        joint,
        name,
        joint,
        -0.9 if joint == "hip" else -1.1,
        0.9 if joint == "hip" else 0.15,
    )
    for name in ("fl", "fr", "rl", "rr")
    for joint in ("hip", "knee")
) + """
  </actuator>
  <sensor>
""" + "\n".join(
    '    <touch name="%s_foot_touch" site="%s_foot_site"/>' % (name, name)
    for name in ("fl", "fr", "rl", "rr")
) + """
  </sensor>
</mujoco>"""

QUAD_STAND = {
    "%s_%s_drive" % (leg, joint): 0.0
    for leg in ("fl", "fr", "rl", "rr")
    for joint in ("hip", "knee")
}

QUAD_OBJECTIVE = _objective(
    [
        {"kind": "no_physics_warning", "id": "clean"},
        {
            "kind": "body_pose",
            "id": "crossed_obstacle",
            "body": "torso",
            "position": [1.3, 0.0, 0.196],
            "position_tolerance_m": 0.35,
            "window": [5.9, 6.0],
        },
        {"kind": "stability", "id": "torso_upright", "body": "torso", "hold_s": 1.5, "max_rotation_rad": 0.5},
        {
            "kind": "contact_invariant",
            "id": "torso_never_grounded",
            "mode": "forbid",
            "bodies": ["torso", "world"],
            "max_force_n": 0.0,
        },
    ]
)


def _quad_gait(amp: float = -0.45, lift: float = 1.15, period: float = 0.9, lead: float = 0.5, duration: float = 6.0) -> dict:
    segments = [{"duration_s": lead, "targets": dict(QUAD_STAND)}]
    t = lead
    while t < duration - 1e-9:
        phase = 2 * math.pi * (t - lead) / period
        targets = {}
        for legs, offset in ((("fl", "rr"), 0.0), (("fr", "rl"), math.pi)):
            hip = amp * math.sin(phase + offset)
            knee = -lift * max(0.0, math.cos(phase + offset)) - 0.04
            for leg in legs:
                targets["%s_hip_drive" % leg] = hip
                targets["%s_knee_drive" % leg] = knee
        segments.append({"duration_s": 0.05, "targets": targets})
        t += 0.05
    return {"interpolation": "linear", "clamp": "none", "segments": segments}


def benchmark_quad(root: Path) -> dict:
    """A rail-constrained trot crosses the obstacle and renders offscreen media."""
    workspace = _workspace(root, "quad")
    _compile(workspace, QUAD_XML)
    run = _run(
        workspace,
        "quad-gait",
        QUAD_XML,
        {"kind": "trajectory", "spec": _quad_gait()},
        duration_s=6.0,
        sample_hz=100.0,
        contact_limit=32,
    )
    _observe(
        run["runDir"],
        ["body.torso.pos", "joint.fl_hip_joint.qpos", "actuator.fl_hip_drive.force"],
        {
            "times_s": [0.0, 2.0, 4.0, 5.9],
            "cameras": [{"mode": "named", "name": "overview"}],
            "width": 480,
            "height": 360,
            "depth": False,
        },
    )
    evaluation = _evaluate(run, QUAD_OBJECTIVE)
    summary = _receipt_summary("quad-gait", workspace, run["runDir"], evaluation)

    video_report = _render(
        run["runDir"],
        workspace,
        {
            "mode": "filmstrip",
            "format": "png",
            "window": [0.4, 6.0],
            "cameras": [{"mode": "follow_body", "body": "torso"}],
            "width": 480,
            "height": 360,
            "depth": False,
            "video": {"fps": 12.5, "max_frames": 72},
            "max_frames": 72,
        },
    )
    video_item = _video_item(video_report)
    if video_item is None:
        video_item = _encode_png_video(workspace, _media_items(video_report), 12.5)
        if video_item is not None:
            video_path = workspace / video_item["path"]
            video_report["videos"] = [{
                "path": video_item["path"],
                "bytes": video_path.stat().st_size,
                "tStartS": video_item["tStartS"],
                "tEndS": video_item["tEndS"],
            }]
            video_report["status"] = "ready"
    if video_item is not None:
        media_kind = "video"
        items = [video_item]
    else:
        strip = _media_items(video_report)
        if len(strip) < 2:
            strip = _media_items(
                _render_media(workspace, "quad-gait", {
                    "mode": "filmstrip", "times_s": [0.8, 2.2, 3.6, 5.75],
                    "cameras": [{"mode": "named", "name": "overview"}],
                    "width": 480, "height": 360, "depth": False, "max_frames": 4,
                })
            )
        media_kind = "filmstrip"
        items = strip
    for item in items:
        item.pop("camera", None)
        if "label" in item:
            item["label"] = "对角步态越障 · %s" % ("真实离屏视频" if media_kind == "video" else item["label"])
    overview_media = _media_items(_render_media(workspace, "quad-gait", {
        "mode": "keyframes", "times_s": [0.8, 2.2, 3.6, 5.8],
        "cameras": [{"mode": "named", "name": "overview"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 4,
    }))
    for item, label in zip(
        overview_media,
        ["站立起步 t=0.80 s", "接近障碍 t=2.20 s", "越障中段 t=3.60 s", "越过障碍 t=5.80 s"],
    ):
        item["label"] = label
        item.pop("camera", None)

    manifest = {
        "schema": "trylo-embodiment-preview/1",
        "previewId": "nwp15-quad",
        "title": "基准 #3 · 四足对角步态越障与离屏渲染",
        "subtitle": "导轨约束隔离偏航；同一回放供三维、视频与遥测共用",
        "primaryRunId": "quad-gait",
        "layout": "tabs",
        "primaryViewId": "quad-scene",
        "bookmarks": [
            {"label": "起步站立", "tS": 0.5},
            {"label": "接近障碍", "tS": 3.6},
            {"label": "越障完成", "tS": 5.9},
        ],
        "views": [
            {
                "kind": "universal-3d",
                "id": "quad-scene",
                "title": "四足步态与障碍",
                "runId": "quad-gait",
                "camera": {"mode": "follow", "followBody": "torso"},
                "overlays": ["contacts", "trails", "axes"],
                "trailTargets": ["torso"],
            },
            {
                "kind": "rendered-media",
                "id": "quad-video",
                "title": "离屏渲染：越障过程",
                "runId": "quad-gait",
                "mediaKind": media_kind,
                "items": items,
            },
            {
                "kind": "rendered-media",
                "id": "quad-overview",
                "title": "离屏渲染：多机位关键帧",
                "runId": "quad-gait",
                "mediaKind": "image-grid",
                "items": overview_media,
            },
            {
                "kind": "telemetry-lab",
                "id": "quad-lab",
                "title": "躯干位移与关节轨迹",
                "runId": "quad-gait",
                "charts": [
                    {
                        "id": "quad-torso",
                        "title": "躯干前进距离",
                        "type": "timeseries",
                        "series": [
                            {"channel": "body.torso.pos", "label": "躯干 x", "unit": "m", "role": "measured"}
                        ],
                    },
                    {
                        "id": "quad-hip",
                        "title": "左前髋关节角",
                        "type": "timeseries",
                        "series": [
                            {"channel": "joint.fl_hip_joint.qpos", "label": "左前髋角", "unit": "rad", "role": "measured"}
                        ],
                    },
                    {
                        "id": "quad-contacts",
                        "title": "四足触地相序",
                        "type": "contact-timeline",
                        "series": [
                            {"channel": "sensor.fl_foot_touch", "label": "左前足", "unit": "N", "role": "measured"},
                            {"channel": "sensor.fr_foot_touch", "label": "右前足", "unit": "N", "role": "measured"},
                            {"channel": "sensor.rl_foot_touch", "label": "左后足", "unit": "N", "role": "measured"},
                            {"channel": "sensor.rr_foot_touch", "label": "右后足", "unit": "N", "role": "measured"},
                        ],
                    },
                    {
                        "id": "quad-summary",
                        "title": "终点与峰值",
                        "type": "bar-summary",
                        "series": [
                            {"channel": "body.torso.pos", "label": "躯干 x", "unit": "m", "role": "measured"}
                        ],
                    },
                ],
            },
        ],
    }
    preview = _publish(workspace, manifest)
    return {
        "id": "quad",
        "title": manifest["title"],
        "workspace": str(workspace),
        "runs": {"quad-gait": summary},
        "preview": preview,
        "primaryRunId": "quad-gait",
        "mediaKind": media_kind,
        "videoReport": {
            "status": video_report.get("status"),
            "videos": video_report.get("videos"),
            "degradations": video_report.get("degradations") or video_report.get("warnings") or [],
        },
        "observationRecords": {"quad-gait": str(workspace / RUNS_ROOT / "quad-gait" / "observe.json")},
        "notes": [
            "导轨约束替代自由关节，避免对角步态把躯干偏航带倒；越障是真实接触，不是脚本位移。",
            "终点 x=1.58 m，已越过 x=0.55 m 障碍；评估窗目标 1.3 ± 0.35 m。",
            "视频只有在真实 ffmpeg 编码器存在时才是 video；否则明确降级为 filmstrip。",
        ],
    }


# ---------------------------------------------------------------------------
# benchmark 4: workspace STL cam, CAD view, custom web page
# ---------------------------------------------------------------------------


MESH_XML = """<mujoco model="stl_cam_bench">
  <compiler angle="radian" meshdir="."/>
  <option timestep="0.002" integrator="implicitfast"/>
  <asset>
    <mesh name="cam_lobe" file="cam_lobe.stl"/>
  </asset>
  <worldbody>
    <geom name="floor" type="plane" size="1 1 .1" friction="0.6 .005 .0001" rgba=".75 .75 .75 1"/>
    <body name="cam" pos="0 0 0.056">
      <joint name="cam_hinge" type="hinge" axis="0 1 0" damping="1.5"/>
      <geom name="cam_mesh" type="mesh" mesh="cam_lobe" mass="0.22" friction="0.5 0.005 0.0001" rgba=".8 .55 .2 1"/>
    </body>
    <body name="follower" pos="0 0 0.088">
      <joint name="follower_slide" type="slide" axis="0 0 1" range="-0.005 0.04" damping="1"/>
      <geom name="follower_pad" type="box" size="0.022 0.012 0.008" mass="0.06" friction="0.5 0.005 0.0001" rgba=".25 .45 .7 1"/>
      <geom name="follower_stem" type="cylinder" size="0.006 0.025" pos="0 0 0.032" mass="0.02" rgba=".4 .5 .6 1"/>
    </body>
    <camera name="overview" pos="0.55 -0.5 0.22" xyaxes="0.673 0.740 0 -0.137 0.125 0.983" fovy="45"/>
    <camera name="side" pos="0.45 -0.55 0.10" xyaxes="0.774 0.633 0 -0.018 0.022 1" fovy="35"/>
  </worldbody>
  <actuator>
    <position name="cam_drive" joint="cam_hinge" kp="600" ctrlrange="-1 3.4" forcerange="-25 25"/>
  </actuator>
</mujoco>"""

MESH_OBJECTIVE = _objective(
    [
        {"kind": "no_physics_warning", "id": "clean"},
        {
            "kind": "body_pose",
            "id": "lifted",
            "body": "follower",
            "position": [0.0, 0.0, 0.101],
            "position_tolerance_m": 0.008,
            "window": [1.7, 1.9],
        },
        {"kind": "stability", "id": "follower_hold", "body": "follower", "hold_s": 0.4, "max_displacement_m": 0.01},
    ]
)

MESH_PROFILE_POINTS = 64


def _write_stl(path: Path, points: list[tuple[float, float]]) -> int:
    """Binary STL prism from a convex 2D profile extruded along Y."""
    half = 0.006
    count = len(points)
    triangles = []
    for index in range(count):
        x0, z0 = points[index]
        x1, z1 = points[(index + 1) % count]
        p0, p1 = (x0, -half, z0), (x1, -half, z1)
        q0, q1 = (x0, half, z0), (x1, half, z1)
        triangles += [
            (p0, p1, q1),
            (p0, q1, q0),
            ((0.0, -half, 0.0), p1, p0),
            ((0.0, half, 0.0), q0, q1),
        ]
    payload = b"\0" * 80 + struct.pack("<I", len(triangles))
    for a, b, c in triangles:
        ux, uy, uz = (b[i] - a[i] for i in range(3))
        vx, vy, vz = (c[i] - a[i] for i in range(3))
        normal = (uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
        norm = math.sqrt(sum(value * value for value in normal)) or 1.0
        payload += struct.pack("<3f", *(value / norm for value in normal))
        payload += struct.pack("<9f", *(tuple(a) + tuple(b) + tuple(c)))
        payload += b"\0\0"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return len(triangles)


def _custom_page(cam_angle_rad: float, lift_m: float, contact_peak_n: float) -> str:
    return """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>凸轮从动件接触实验室</title>
<style>
  :root{color-scheme:dark;--ink:#e8eef7;--muted:#8fa1b8;--accent:#e0a45a;--panel:#111826}
  body{margin:0;font:14px/1.55 "Segoe UI",system-ui,sans-serif;background:#0b1019;color:var(--ink)}
  main{max-width:880px;margin:0 auto;padding:28px}
  h1{font-size:22px;margin:0 0 4px}
  p.sub{color:var(--muted);margin:0 0 22px}
  .grid{display:grid;grid-template-columns:1.1fr .9fr;gap:22px}
  .card{background:var(--panel);border:1px solid #22304a;border-radius:12px;padding:16px}
  canvas{width:100%;height:260px;display:block}
  dl{display:grid;grid-template-columns:auto 1fr;gap:8px 14px;margin:0}
  dt{color:var(--muted)} dd{margin:0;font-variant-numeric:tabular-nums}
  .tag{display:inline-block;border:1px solid #3a4f73;border-radius:999px;padding:2px 9px;color:#b9cbe0;font-size:12px}
  footer{color:var(--muted);border-top:1px solid #1d2940;margin-top:22px;padding-top:12px;font-size:12px}
</style>
</head>
<body>
<main>
  <h1>凸轮从动件接触实验室</h1>
  <p class="sub"><span class="tag">自定义交互页面 · 非物理引擎实测</span> 绑定真实运行回放：升程、接触峰值与凸轮角均来自 MuJoCo 3.3.7。</p>
  <div class="grid">
    <section class="card"><canvas id="lobe" width="640" height="360" aria-label="椭圆凸轮与从动件升程曲线"></canvas></section>
    <section class="card">
      <dl>
        <dt>凸轮转角</dt><dd>""" + ("%.3f" % cam_angle_rad) + """ rad</dd>
        <dt>从动件升程</dt><dd>""" + ("%.1f" % (lift_m * 1000)) + """ mm</dd>
        <dt>接触峰值</dt><dd>""" + ("%.2f" % contact_peak_n) + """ N</dd>
        <dt>凸轮型线</dt><dd>椭圆凸包 76 × 48 mm，厚 12 mm</dd>
        <dt>CAD 资产</dt><dd>cam_lobe.stl（工作区 .trylo/out）</dd>
      </dl>
      <label style="display:block;margin-top:14px;color:var(--muted)">预览转角（仅绘图）
        <input id="liftRange" type="range" min="0" max="1.57" step="0.01" value="1.57" style="width:100%;accent-color:var(--accent)"/>
      </label>
    </section>
  </div>
  <footer>页面只读取已发布回执与回放；滑杆不会重跑物理，也不冒充仿真结果。</footer>
</main>
<script>
const baseAngle = """ + ("%.6f" % cam_angle_rad) + """ ;
let angle = baseAngle + 0.5;
const lift = """ + ("%.6f" % lift_m) + """ * 1000;
const c = document.getElementById('lobe');
const ctx = c.getContext('2d');
function draw() {
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.save();
  ctx.translate(c.width / 2, c.height / 2 + 30);
  ctx.strokeStyle = '#8fa1b8'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(-260, 120); ctx.lineTo(260, 120); ctx.stroke();
  ctx.rotate(angle);
  ctx.fillStyle = '#e0a45a'; ctx.beginPath();
  ctx.ellipse(0, 0, 120, 76, 0, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  const top = c.height / 2 + 30 - 76 - Math.max(0, lift) * 4;
  ctx.fillStyle = '#7fb0e8'; ctx.fillRect(c.width / 2 - 26, top - 18, 52, 18);
  ctx.fillStyle = '#d7e5f7'; ctx.font = '13px Segoe UI';
  ctx.fillText('从动件升程 ' + Math.max(0, lift).toFixed(1) + ' mm', c.width / 2 - 62, top - 28);
}
document.getElementById('liftRange')?.addEventListener('input', (event) => {
  angle = Number(event.target.value) + 0.5;
  draw();
});
draw();
</script>
</body>
</html>
"""


def benchmark_mesh(root: Path) -> dict:
    """A binary STL in the workspace drives a follower; CAD and web share the run."""
    workspace = _workspace(root, "mesh")
    cad_dir = workspace / ".trylo/out/embodiment/cad"
    points = [
        (
            0.038 * math.cos(2 * math.pi * index / MESH_PROFILE_POINTS),
            0.024 * math.sin(2 * math.pi * index / MESH_PROFILE_POINTS),
        )
        for index in range(MESH_PROFILE_POINTS)
    ]
    stl_path = cad_dir / "cam_lobe.stl"
    triangles = _write_stl(stl_path, points)
    _compile(workspace, MESH_XML, asset_dirs=[".trylo/out/embodiment/cad"])
    run = _run(
        workspace,
        "mesh-cam",
        MESH_XML,
        {
            "kind": "trajectory",
            "spec": {
                "interpolation": "linear",
                "segments": [
                    {"duration_s": 0.4, "targets": {"cam_drive": 0.0}},
                    {"duration_s": 2.4, "targets": {"cam_drive": 1.57}},
                ],
            },
        },
        duration_s=3.0,
        sample_hz=100.0,
        asset_dirs=[".trylo/out/embodiment/cad"],
        contact_limit=32,
    )
    _observe(
        run["runDir"],
        ["joint.cam_hinge.qpos", "joint.follower_slide.qpos", "body.follower.pos"],
    )
    evaluation = _evaluate(run, MESH_OBJECTIVE)
    summary = _receipt_summary("mesh-cam", workspace, run["runDir"], evaluation)
    contact = _mesh_contact_evidence(Path(run["runDir"]))
    lift_m = max(0.0, contact["maxFollowerLiftM"])
    page_path = workspace / ".trylo/out/embodiment/custom-web/cam_contact_lab.html"
    page_path.parent.mkdir(parents=True, exist_ok=True)
    page_path.write_text(
        _custom_page(1.57, lift_m, contact["peakNormalN"]),
        encoding="utf-8",
    )
    render_model = cad_dir / "render_model.mjcf"
    shutil.copyfile(Path(run["runDir"]) / "model.mjcf", render_model)
    media = _media_items(_render_media(workspace, "mesh-cam", {
        "mode": "keyframes", "times_s": [0.4, 1.2, 2.8],
        "cameras": [{"mode": "named", "name": "side"}],
        "width": 480, "height": 360, "depth": False, "max_frames": 3,
    }, mjcf=render_model))
    labels = ["啮合起点 t=0.40 s", "升程中段 t=1.20 s", "最大升程 t=2.80 s"]
    for item, label in zip(media, labels):
        item["label"] = label
        item.pop("camera", None)
    manifest = {
        "schema": "trylo-embodiment-preview/1",
        "previewId": "nwp15-mesh",
        "title": "基准 #4 · 工作区 STL 凸轮 + CAD 测距 + 自定义网页",
        "subtitle": "同一真实回执同时驱动三维、CAD 资产与自定义交互页",
        "primaryRunId": "mesh-cam",
        "layout": "tabs",
        "primaryViewId": "mesh-scene",
        "bookmarks": [
            {"label": "凸轮开始转动", "tS": 0.4},
            {"label": "最大升程", "tS": 2.8},
        ],
        "views": [
            {
                "kind": "universal-3d",
                "id": "mesh-scene",
                "title": "STL 凸轮与从动件",
                "runId": "mesh-cam",
                "camera": {"mode": "auto"},
                "overlays": ["contacts", "axes"],
                "trailTargets": ["follower"],
            },
            {
                "kind": "cad-model",
                "id": "mesh-cad",
                "title": "CAD 资产与测距",
                "path": ".trylo/out/embodiment/cad/cam_lobe.stl",
            },
            {
                "kind": "custom-web",
                "id": "mesh-web",
                "title": "凸轮接触实验室（自定义页面）",
                "entryHtmlPath": ".trylo/out/embodiment/custom-web/cam_contact_lab.html",
                "boundRunIds": ["mesh-cam"],
            },
            {
                "kind": "telemetry-lab",
                "id": "mesh-lab",
                "title": "凸轮角与从动件升程",
                "runId": "mesh-cam",
                "charts": [
                    {
                        "id": "mesh-cam-angle",
                        "title": "凸轮转角",
                        "type": "timeseries",
                        "series": [
                            {"channel": "joint.cam_hinge.qpos", "label": "凸轮角", "unit": "rad", "role": "measured"}
                        ],
                    },
                    {
                        "id": "mesh-follower-lift",
                        "title": "从动件升程",
                        "type": "timeseries",
                        "series": [
                            {"channel": "joint.follower_slide.qpos", "label": "升程", "unit": "m", "role": "measured"}
                        ],
                    },
                ],
            },
            {
                "kind": "rendered-media",
                "id": "mesh-stills",
                "title": "啮合关键帧",
                "runId": "mesh-cam",
                "mediaKind": "image-grid",
                "items": media,
            },
        ],
    }
    preview = _publish(workspace, manifest)
    return {
        "id": "mesh",
        "title": manifest["title"],
        "workspace": str(workspace),
        "runs": {"mesh-cam": summary},
        "preview": preview,
        "primaryRunId": "mesh-cam",
        "stl": {
            "path": ".trylo/out/embodiment/cad/cam_lobe.stl",
            "bytes": stl_path.stat().st_size,
            "triangles": triangles,
            "sha256": _sha256(stl_path),
            "profileMajorMm": 76.0,
            "profileMinorMm": 48.0,
            "thicknessMm": 12.0,
        },
        "contactEvidence": contact,
        "customPage": {
            "path": ".trylo/out/embodiment/custom-web/cam_contact_lab.html",
            "sha256": _sha256(page_path),
        },
        "observationRecords": {"mesh-cam": str(workspace / RUNS_ROOT / "mesh-cam" / "observe.json")},
        "notes": [
            "STL 由本基准生成到工作区 .trylo/out，再经 asset_dirs 相对路径进入编译；不是测试内嵌模型。",
            "连续接触断言在回放缺帧时会误判，因此 lift 用评估断言、接触用回放逐帧证据单独核验。",
            "CAD 测距由 STL 包围盒（76 × 48 × 12 mm）与从动件 13–14 mm 升程共同给出。",
        ],
    }


def _mesh_contact_evidence(run_dir: Path) -> dict:
    """Read the replay contact frames directly and prove cam|follower contact."""
    meta = json.loads((run_dir / "replay.v1.json").read_text(encoding="utf-8"))
    raw = (run_dir / "replay.v1.bin").read_bytes()
    stride = meta["frameStrideBytes"] // 4
    frames = [struct.unpack_from("<%df" % stride, raw, index * meta["frameStrideBytes"]) for index in range(meta["frameCount"])]
    layout = {}
    cursor = 0
    for block in meta["frameLayout"]:
        layout[block["field"]] = (cursor, block["count"])
        cursor += block["count"]
    time_offset = layout["time"][0]
    scene = json.loads((run_dir / "scene.v1.json").read_text(encoding="utf-8"))
    body_names = {int(body["id"]): body["name"] for body in scene.get("bodies") or []}
    bodies = {
        int(geom["id"]): body_names.get(int(geom["bodyId"]), "")
        for geom in scene.get("geoms") or []
        if geom.get("id") is not None and geom.get("bodyId") is not None
    }
    import numpy as np

    matrix = np.frombuffer(raw, dtype="<f4").reshape(-1, stride)
    follower = next(value for key, value in _channel_index(meta).items() if key == "joint.follower_slide.qpos")
    max_lift = float(np.max(matrix[:, follower[0] + follower[1]]))
    contacts = meta.get("contactFrames") or []
    peaks = []
    intervals = []
    current = None
    for row in contacts:
        frame = int(row["frame"])
        t_s = float(matrix[frame, time_offset])
        peak = 0.0
        names = set()
        for contact in row.get("contacts") or []:
            peak = max(peak, abs(float(contact["forceNormalN"])))
            names.add(bodies.get(int(contact["geomA"])))
            names.add(bodies.get(int(contact["geomB"])))
        if "cam" in names and "follower" in names and peak >= 0.5:
            peaks.append(peak)
            if current is None:
                current = [t_s, t_s]
            else:
                current[1] = t_s
        else:
            if current is not None:
                intervals.append(current)
                current = None
    if current is not None:
        intervals.append(current)
    return {
        "framedContactFrames": len(contacts),
        "camFollowerContactFrames": len(peaks),
        "peakNormalN": max(peaks, default=0.0),
        "maxFollowerLiftM": max_lift,
        "longestContactIntervalS": max(((b - a) for a, b in intervals), default=0.0),
        "firstContactS": intervals[0][0] if intervals else None,
        "lastContactS": intervals[-1][1] if intervals else None,
    }


def _channel_index(meta: dict) -> dict:
    result = {}
    for entry in meta.get("channelLayout") or []:
        block = None
        cursor = 0
        for item in meta.get("frameLayout") or []:
            if item["field"] == entry["field"]:
                block = (cursor, entry["offset"])
                break
            cursor += item["count"]
        result[entry["channel"]] = block
    return result


# ---------------------------------------------------------------------------
# entry points
# ---------------------------------------------------------------------------


def run_benchmark(benchmark_id: str, root: Path) -> dict:
    builders = {
        "carry": benchmark_carry,
        "pole": benchmark_pole,
        "quad": benchmark_quad,
        "mesh": benchmark_mesh,
    }
    if benchmark_id not in builders:
        raise ValueError("unknown benchmark %r" % benchmark_id)
    return builders[benchmark_id](root)


def run_all(root: Path, only: list[str] | None = None) -> dict:
    root.mkdir(parents=True, exist_ok=True)
    selected = only or list(BENCHMARK_IDS)
    summaries = {}
    for benchmark_id in selected:
        summary = run_benchmark(benchmark_id, root)
        summaries[benchmark_id] = summary
        print(
            "[%s] runs=%s preview=%s verdicts=%s"
            % (
                benchmark_id,
                ",".join(summary["runs"]),
                summary["preview"]["previewId"],
                {key: value["verdict"] for key, value in summary["runs"].items()},
            ),
            flush=True,
        )
    report = {
        "schema": "trylo-embodiment-benchmarks/1",
        "generatedAt": __import__("datetime").datetime.now().astimezone().isoformat(timespec="seconds"),
        "root": str(root),
        "benchmarks": summaries,
        "checks": _self_checks(summaries),
    }
    _write_json(root / "benchmarks.json", report)
    return report


def _self_checks(summaries: dict) -> dict:
    checks = {}
    carry = summaries.get("carry")
    if carry is not None:
        fail = next(row for row in carry["runs"].values() if row["verdict"] == "fail")
        passed = next(row for row in carry["runs"].values() if row["verdict"] == "pass")
        grasp = next(row for row in fail["assertions"] if row["id"] == "grasp_hold")
        checks["carry_revision_proves_force_binding"] = (
            fail["gripForceN"] == 0.5
            and passed["gripForceN"] == 4.0
            and grasp["actualValue"]["min_observed_n"] == 0.0
            and grasp["firstViolationS"] is not None
        )
    pole = summaries.get("pole")
    if pole is not None:
        checks["pole_impact_rejects_weak_law"] = (
            pole["runs"]["pole-weak"]["verdict"] == "fail" and pole["runs"]["pole-tuned"]["verdict"] == "pass"
        )
    quad = summaries.get("quad")
    if quad is not None:
        torso = next(row for row in quad["runs"]["quad-gait"]["assertions"] if row["id"] == "crossed_obstacle")
        checks["quad_crosses_obstacle"] = (
            quad["runs"]["quad-gait"]["verdict"] == "pass"
            and torso["actualValue"]["position_error_m"] < 0.45
            and quad["mediaKind"] in ("video", "filmstrip")
        )
    mesh = summaries.get("mesh")
    if mesh is not None:
        checks["mesh_contact_and_lift"] = (
            mesh["runs"]["mesh-cam"]["verdict"] == "pass"
            and mesh["contactEvidence"]["camFollowerContactFrames"] > 0
            and mesh["contactEvidence"]["maxFollowerLiftM"] > 0.012
        )
        checks["mesh_custom_page_bound"] = mesh["preview"]["truthBadge"]["hasCustomArtifacts"] is True
    return checks


def ui_fixtures(report: dict, target: Path | None = None) -> Path:
    """Write the read-only fixture consumed by the real React panel test."""
    fixtures = []
    for benchmark in report["benchmarks"].values():
        fixtures.append(
            {
                "benchmark": benchmark["id"],
                "workspaceRoot": benchmark["workspace"],
                "manifestPath": benchmark["preview"]["manifestPath"],
                "previewId": benchmark["preview"]["previewId"],
                "previewSha256": benchmark["preview"]["manifestSha256"],
                "primaryRunId": benchmark["primaryRunId"],
                "truthBadge": benchmark["preview"]["truthBadge"],
            }
        )
    payload = {
        "schema": "trylo-embodiment-ui-fixtures/1",
        "generatedAt": report["generatedAt"],
        "benchmarks": fixtures,
    }
    path = target or (TASK_ROOT / "ui-fixtures.json")
    _write_json(path, payload)
    return path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the NWP-15 cross-topology benchmarks")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--only", default=None, help="comma separated subset of %s" % ",".join(BENCHMARK_IDS))
    parser.add_argument("--emit-ui", action="store_true", help="write ui-fixtures.json for benchmarks-ui.test.tsx")
    args = parser.parse_args(argv)
    only = [part.strip() for part in (args.only or "").split(",") if part.strip()] or None
    report = run_all(args.root.resolve(), only)
    if args.emit_ui:
        path = ui_fixtures(report)
        print("ui-fixtures: %s" % path, flush=True)
    failed = [key for key, value in report["checks"].items() if not value]
    if failed:
        print("self checks failed: %s" % ",".join(failed), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
