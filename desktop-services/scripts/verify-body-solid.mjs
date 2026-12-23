// Offline acceptance. Requires the same explicit venv as Desktop, including
// requirements-solid.txt. Run with node desktop-services/scripts/verify-body-solid.mjs.
// Only the fixed probe below runs in the worker. No downloads or project input.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = String.raw`
import json
import sys
from importlib.metadata import version
from math import sqrt
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET

# The caller sets cwd to the source toolchain, never a conversation folder.
sys.path.insert(0, str(Path.cwd()))
import worker

def summarize(attempt, trace):
    frames = trace["frames"]
    left_right = [f["finger_offsets_mm"] for f in frames]
    mismatch = max(abs(right-left-f["gap_mm"]) for (left, right), f in zip(left_right, frames))
    return dict(id=attempt["id"], trace_id=trace["id"], reason=attempt["reason"],
                body=attempt["body"], gap_error=mismatch,
                max_offset_mm=max(abs(left+right)/2 for left, right in left_right),
                samples=attempt["metrics"]["samples"], count=len(frames),
                start=frames[0]["block_mm"], end=frames[-1]["block_mm"],
                height=max(f["block_mm"][2] for f in frames), solid=trace["solid"])

def transfer(scale):
    trial = worker.execute(dict(name="simulate_body", capture=True, input=dict(
        task=dict(start_mm=[-80, 0], target_mm=[80, 0]),
        world=dict(offset_mm=[4, -3, 2], friction_scale=scale))))
    attempts, traces = trial["result"]["attempts"], trial["traces"]
    if not traces:
        raise SystemExit(f"No simulation trajectory: {trial['result']['reason']}")
    if any(t["solid"]["status"] == "unavailable" for t in traces):
        raise SystemExit("Solid kernel unavailable. Check the selected venv against requirements-solid.txt.")
    return dict(verdict=trial["result"]["verdict"],
                transfer=[summarize(a, t) for a, t in zip(attempts, traces, strict=True)])

# worker.execute resolves the pinned simulation packages without processing .pth files.
baseline = transfer(.22)
from body_execute import simulate
from body_inputs import normalize
from body_make import build_xml
from body_solid import audit

def eccentric():
    task, _, world = normalize({"task": dict(start_mm=[5, 0], target_mm=[74, 0], mass_g=200)})
    body = dict(axes="xz", span_mm=220, opening_mm=42, grip_force_n=.25,
                pad_friction=1.1, rail_y_mm=0)
    moves = [(600, 30, 42), (400, 30, 24), (100, 30, 24), (50, 10, 24), (80, 10, 24)]
    plan = [dict(phase="probe", tcp_mm=[0, 0, z], gap_mm=gap, duration_ms=ms) for ms, z, gap in moves]
    frames = simulate(build_xml(task, body, world), plan)
    legacy = [{k: v for k, v in f.items() if k != "finger_offsets_mm"} for f in frames]
    return dict(contact=frames[110], strike=frames[114], count=len(frames),
                measured=audit(task, body, frames), legacy=audit(task, body, legacy))

def tilted(body, depth, drop=False):
    scene = dict(start_mm=[56-depth, 0], target_mm=[80, 0], rim_mm=22)
    task, _, world = normalize({"task": scene})
    root = ET.fromstring(build_xml(task, body, world))
    block = root.find(".//body[@name='block']")
    # Seed the free body only. The production observer must read the rotated
    # pose and the dynamics must advance it without editing any captured frame.
    height = 75.1595 if drop else 24
    block.set("pos", f"{task['start_mm'][0] / 1000} 0 {height / 1000}")
    block.set("quat", f"{3/sqrt(10)} 0 {1/sqrt(10)} 0")
    plan = [dict(phase="probe", tcp_mm=[0, body["rail_y_mm"], 140],
                 gap_mm=body["opening_mm"], duration_ms=120 if drop else 20)]
    frames = simulate(ET.tostring(root, encoding="unicode"), plan)
    first = frames[0]
    report = dict(depth=depth, center=first["block_mm"], half=first["half_extent_mm"],
                  quat=first["quat_wxyz"], times=[f["t_ms"] for f in frames],
                  final=frames[-1]["block_mm"], initial=audit(task, body, frames[:1]),
                  sequence=audit(task, body, frames))
    if drop:
        report["impact"] = frames[10]["block_mm"]
        report["impact_quat"] = frames[10]["quat_wxyz"]
        report["final_quat"] = frames[-1]["quat_wxyz"]
        with patch.dict(sys.modules, {"manifold3d": None}):
            report["missing"] = audit(task, body, frames)
    return report

chosen = baseline["transfer"][-1]["body"]
print(json.dumps(dict(mujoco=version("mujoco"), manifold3d=version("manifold3d"),
                      baseline=baseline, stress=transfer(.044), eccentric=eccentric(),
                      tilted=[tilted(chosen, d) for d in (0, .41, .43, 2)],
                      drop=tilted(chosen, 2, drop=True)),
                 allow_nan=False))
`;

function runFixture() {
  const python = process.env.TRYLO_SIMULATION_PYTHON;
  if (!python || !isAbsolute(python)) throw new Error('Set TRYLO_SIMULATION_PYTHON to the absolute venv interpreter.');
  const cwd = fileURLToPath(new URL('../toolchain/physical-design/', import.meta.url));
  const child = spawnSync(python, ['-I', '-S', '-B', '-'], {
    cwd, input: fixture, encoding: 'utf8', windowsHide: true,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(child.stderr.trim() || 'Isolated simulation worker did not finish.');
  return JSON.parse(child.stdout);
}

// Millimetre-scale binary64 inputs. Pose round-off is several orders below
// 1 nm. Use the kernel's independent box-volume sanity tolerance for volume.
function near(actual, expected, epsilon, label) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
    `${label}: expected ${expected} ± ${epsilon}, got ${actual}`);
}

function checkSolid(report, samples, status, volume = 0, time = 0, pair = 'block:rim_x_min') {
  assert.equal(report.engine, 'manifold3d');
  assert.equal(report.status, status);
  assert.equal(report.samples, samples);
  if (status !== 'unavailable') assert.equal(report.finger_source, 'finger_offsets_mm');
  assert.equal(report.pair, volume ? pair : null);
  assert.equal(report.at_ms, volume ? time : null);
  near(report.peak_mm3, volume, 1e-6, 'peak_mm3');
}

function checkTransfer(result, reasons) {
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.transfer.map(t => t.reason), reasons);
  for (const t of result.transfer) {
    assert.equal(t.trace_id, t.id);
    assert.ok(t.count > 1 && t.count === t.samples);
    checkSolid(t.solid, t.count, 'clear');
    near(t.gap_error, 0, 1e-9, 'right offset - left offset - gap');
    assert.ok(t.max_offset_mm > 1e-9, 'detected synthetic symmetric pads');
    near(t.start[0], -80, 1e-9, 'transfer start X');
  }
  const placed = result.transfer.at(-1);
  for (const miss of result.transfer.slice(0, -1)) {
    assert.ok(miss.end[0] < 35, 'failed attempt did not stay outside the tray');
  }
  assert.ok(placed.height - 15 > 12, 'block did not lift clear of the rim');
  assert.ok(Math.abs(placed.end[0] - 80) + 15 < 45 && Math.abs(placed.end[1]) + 15 < 45);
  return result.transfer.map(t => ({
    id: t.id, reason: t.reason, samples: t.count, status: t.solid.status,
    grip_force_n: t.body.grip_force_n, max_offset_mm: t.max_offset_mm,
  }));
}

function checkEccentric({ contact, strike, count, measured, legacy }) {
  assert.equal(contact.t_ms, 1100);
  assert.equal(contact.finger_n[0], 0);
  assert.ok(contact.finger_n[1] > 0);
  assert.equal(strike.t_ms, 1140);
  // X span of wall [25, 29], Z span [0, 12]. Right pad has full 16 mm Y overlap.
  const [x, , z] = strike.tcp_mm;
  const face = x + strike.finger_offsets_mm[1];
  const dx = Math.min(29, face + 6) - Math.max(25, face);
  const dz = Math.min(12, z + 10) - Math.max(0, z - 10);
  assert.ok(dx > 0.30 && dz > 0.30 && x + strike.gap_mm / 2 + 6 < 25);
  checkSolid(measured, count, 'interference', dx * 16 * dz, strike.t_ms, 'finger_r:rim_x_min');
  assert.equal(legacy.finger_source, 'symmetric_gap');
  assert.equal(legacy.status, 'clear');
  return { ...measured, legacy_status: legacy.status, offsets_mm: strike.finger_offsets_mm };
}

// Pitch about +Y has cos=4/5, sin=3/5. In XZ, the left vertex lies at
// z=21 mm. A prism of depth d intersects the wall. Its upper slope is c/s,
// so the 22 mm rim clips a second triangle once d exceeds 1 mm * s/c.
function checkPitch(row) {
  const { depth, center, quat, half, initial, sequence } = row;
  const c = 4 / 5;
  const s = 3 / 5;
  near(2 * quat[0] * quat[2], s, 1e-12, 'pitch sine');
  near(1 - 2 * quat[2] ** 2, c, 1e-12, 'pitch cosine');
  near(Math.hypot(quat[1], quat[3]), 0, 1e-12, 'off-axis quaternion');
  for (const [i, expected] of [21, 15, 21].entries()) near(half[i], expected, 1e-9, 'half extent');
  near(35 - (center[0] - half[0]), depth, 1e-9, 'wall penetration');
  near(center[2] + 15 * (s - c), 21, 1e-9, 'vertex height');
  assert.deepEqual(row.times, [0, 10, 20]);
  assert.ok(row.final[2] < center[2], 'the free body did not move');

  const clipped = Math.max(0, depth - s / c);
  const nominal = 30 * (depth ** 2 / (2 * s * c) - (c / s) * clipped ** 2 / 2);
  // A 0.30 mm skin on each local face projects to 0.42 mm along X.
  // Once the core overlaps, the report must give the full nominal volume.
  const intersects = depth > 0.30 * (c + s);
  const status = intersects ? 'interference' : 'clear';
  checkSolid(initial, 1, status, intersects ? nominal : 0);
  checkSolid(sequence, 3, status, intersects ? nominal : 0);
  return { depth_mm: depth, status, peak_mm3: sequence.peak_mm3, at_ms: sequence.at_ms };
}

function checkDrop(row) {
  checkSolid(row.initial, 1, 'clear');
  assert.deepEqual(row.times, Array.from({ length: 13 }, (_, i) => i * 10));
  // At x=35 the downward face is 3 + 2*(3/4) mm beneath the center.
  // Start 0.1 mm above contact after 99 semi-implicit 1 ms gravity ticks.
  const contactZ = 22 + 3 + 2 * (3 / 4);
  const fall = ticks => 0.00981 * ticks * (ticks + 1) / 2;
  const start = contactZ + 0.1 + fall(99);
  const impact = start - fall(100);
  near(row.center[2], start, 1e-9, 'drop height');
  near(row.impact[0], 54, 1e-9, 'impact X');
  near(row.impact[2], impact, 1e-9, 'impact Z');
  near(2 * row.impact_quat[0] * row.impact_quat[2], 0.6, 1e-12, 'impact pitch sine');
  assert.ok(row.final[0] > row.impact[0] && row.final_quat[2] > row.impact_quat[2],
    'expected translation and rotation after contact');

  // A right triangular prism, not the entire bounding box.
  const height = contactZ - impact;
  const volume = 30 * height * (height * 4 / 3) / 2;
  checkSolid(row.sequence, 13, 'interference', volume, 100);
  checkSolid(row.missing, 0, 'unavailable');
}

function verify() {
  const result = runFixture();
  const transfer = checkTransfer(result.baseline, ['no_grasp', 'verified']);
  const stress = checkTransfer(result.stress, ['no_grasp', 'no_grasp', 'verified']);
  assert.deepEqual(result.baseline.transfer[1].body, result.stress.transfer[1].body);
  const eccentric = checkEccentric(result.eccentric);
  assert.deepEqual(result.tilted.map(row => row.depth), [0, 0.41, 0.43, 2]);
  const tilted = result.tilted.map(checkPitch);
  checkDrop(result.drop);
  console.log(JSON.stringify({
    mujoco: result.mujoco, manifold3d: result.manifold3d,
    transfer, stress, eccentric,
    tilted,
    drop: {
      ...result.drop.sequence, impact_z_mm: result.drop.impact[2],
      pitch_deg: 2 * Math.atan2(result.drop.impact_quat[2], result.drop.impact_quat[0]) * 180 / Math.PI,
    },
    missing_kernel_probe: result.drop.missing.status,
  }, null, 2));
}

try {
  verify();
} catch (error) {
  console.error('Solid acceptance failed:', error.message);
  process.exitCode = 1;
}
