"""Acceptance tests for the four NWP-15 cross-topology benchmarks.

These tests execute the real MuJoCo 3.3.7 engine through the production
toolchain. They never build a synthetic replay: every assertion below reads
artifacts produced by ``benchmarks.run_all`` in a fresh temporary workspace.

Run with:
  python -I -B -m unittest discover -s desktop-services/scripts/embodiment \
    -p "test_benchmarks.py" -v
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
TOOLCHAIN = REPO / "desktop-services" / "toolchain" / "embodiment"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(TOOLCHAIN) not in sys.path:
    sys.path.insert(0, str(TOOLCHAIN))

import benchmarks as bench  # noqa: E402
from manifest import load_manifest, verify_receipt  # noqa: E402

EXPECTED_ENGINE = "3.3.7"


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _run_dir(workspace: Path, run_id: str) -> Path:
    return workspace / bench.RUNS_ROOT / run_id


def _preview(workspace: Path, relative: str) -> dict:
    path = workspace / relative
    if not path.is_file():
        raise AssertionError("preview manifest missing: %s" % path)
    return load_manifest(path)


class RealEngineBenchmarkAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        try:
            import mujoco
            import numpy
        except ImportError as error:  # pragma: no cover - host contract
            raise AssertionError("MuJoCo toolchain is unavailable: %s" % error) from error
        if mujoco.__version__ != EXPECTED_ENGINE:
            raise AssertionError("expected MuJoCo %s, found %s" % (EXPECTED_ENGINE, mujoco.__version__))
        if sys.version_info < (3, 11):
            raise AssertionError("Python 3.11+ is required for the toolchain")
        cls.engine = {"mujoco": mujoco.__version__, "numpy": numpy.__version__}
        cls._owned = os.environ.get("TRYLO_NWP15_BENCHMARK_ROOT") is None
        if cls._owned:
            temp_root = REPO / "_workspace" / "tmp"
            temp_root.mkdir(parents=True, exist_ok=True)
            cls._temp = tempfile.TemporaryDirectory(prefix="nwp15-unittest-", dir=str(temp_root))
            cls.root = Path(cls._temp.name)
            cls.report = bench.run_all(cls.root)
        else:
            cls.root = Path(os.environ["TRYLO_NWP15_BENCHMARK_ROOT"]).resolve()
            cls.report = _read_json(cls.root / "benchmarks.json")

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "_owned", False):
            cls._temp.cleanup()

    # --- shared checks -----------------------------------------------------

    def test_engine_is_the_pinned_real_mujoco(self) -> None:
        self.assertEqual(self.engine["mujoco"], EXPECTED_ENGINE)
        self.assertTrue(self.engine["numpy"])

    def test_four_benchmarks_run_and_all_self_checks_hold(self) -> None:
        self.assertEqual(set(self.report["benchmarks"]), set(bench.BENCHMARK_IDS))
        self.assertEqual(self.report["checks"], {key: True for key in self.report["checks"]})
        self.assertEqual(len(self.report["checks"]), 5)
        self.assertEqual(len(list((self.root).glob("*/workspace/.trylo/out/embodiment/runs/*/receipt.json"))), 6)

    def test_every_receipt_verifies_and_declares_real_engine(self) -> None:
        for benchmark in self.report["benchmarks"].values():
            workspace = Path(benchmark["workspace"])
            for run_id in benchmark["runs"]:
                verified = verify_receipt(workspace, run_id)
                self.assertEqual(verified["runId"], run_id)
                self.assertEqual(verified["status"], "completed")
                receipt = _read_json(_run_dir(workspace, run_id) / "receipt.json")
                self.assertEqual(receipt["truthLevel"], "simulated")
                self.assertEqual(receipt["engine"]["name"], "mujoco")
                self.assertEqual(receipt["engine"]["version"], EXPECTED_ENGINE)

    # --- benchmark 1 -------------------------------------------------------

    def test_carry_revision_localizes_one_newton_loss(self) -> None:
        carry = self.report["benchmarks"]["carry"]
        fail = carry["runs"]["carry-fail"]
        passed = carry["runs"]["carry-pass"]
        self.assertEqual(fail["verdict"], "fail")
        self.assertEqual(passed["verdict"], "pass")
        self.assertEqual(fail["gripForceN"], 0.5)
        self.assertEqual(passed["gripForceN"], 4.0)
        grasp = next(row for row in fail["assertions"] if row["id"] == "grasp_hold")
        self.assertEqual(grasp["verdict"], "fail")
        self.assertEqual(grasp["actualValue"]["min_observed_n"], 0.0)
        self.assertAlmostEqual(grasp["firstViolationS"], 1.382, delta=0.01)
        placed = next(row for row in fail["assertions"] if row["id"] == "placed")
        self.assertEqual(placed["verdict"], "fail")
        pass_grasp = next(row for row in passed["assertions"] if row["id"] == "grasp_hold")
        self.assertEqual(pass_grasp["verdict"], "pass")
        self.assertGreater(pass_grasp["actualValue"]["min_observed_n"], 2.0)

    def test_carry_manifest_has_generic_views_ghost_and_iteration(self) -> None:
        carry = self.report["benchmarks"]["carry"]
        preview = carry["preview"]
        manifest = _preview(Path(carry["workspace"]), preview["manifestPath"])
        three = next(view for view in manifest["views"] if view["kind"] == "universal-3d")
        self.assertEqual(three["runId"], "carry-pass")
        self.assertEqual(three["compareRunId"], "carry-fail")
        self.assertIn("contacts", three["overlays"])
        telemetry = next(view for view in manifest["views"] if view["kind"] == "telemetry-lab")
        self.assertEqual(telemetry["compareRunId"], "carry-fail")
        lineage = next(view for view in manifest["views"] if view["kind"] == "iteration-diff")
        self.assertEqual(lineage["runIds"], ["carry-fail", "carry-pass"])
        self.assertEqual([row["verdict"] for row in lineage["summaryRows"]], ["fail", "pass"])
        self.assertEqual(manifest["truthBadge"]["hasSimulatedEvidence"], True)
        self.assertEqual(manifest["truthBadge"]["hasCustomArtifacts"], False)

    # --- benchmark 2 -------------------------------------------------------

    def test_pole_impact_falls_then_pd_recovers_for_three_seconds(self) -> None:
        pole = self.report["benchmarks"]["pole"]
        weak = pole["runs"]["pole-weak"]
        tuned = pole["runs"]["pole-tuned"]
        self.assertEqual(weak["verdict"], "fail")
        self.assertEqual(tuned["verdict"], "pass")
        weak_pose = next(row for row in weak["assertions"] if row["id"] == "upright_after_impact")
        self.assertEqual(weak_pose["verdict"], "fail")
        self.assertGreater(weak_pose["firstViolationS"], 2.5)
        self.assertGreater(weak_pose["actualValue"]["euler_error_rad"], 0.4)
        tuned_pose = next(row for row in tuned["assertions"] if row["id"] == "upright_after_impact")
        self.assertEqual(tuned_pose["verdict"], "pass")
        self.assertLess(tuned_pose["actualValue"]["euler_error_rad"], 0.08)
        manifest = _preview(Path(pole["workspace"]), pole["preview"]["manifestPath"])
        lab = next(view for view in manifest["views"] if view["kind"] == "telemetry-lab")
        phase = next(chart for chart in lab["charts"] if chart["type"] == "phase-plane")
        self.assertEqual(phase["xChannel"], "joint.pole_hinge.qvel")
        self.assertEqual(phase["series"][0]["channel"], "joint.pole_hinge.qpos")
        self.assertIn("冲击时刻", [bookmark["label"] for bookmark in manifest["bookmarks"]])
        self.assertEqual(manifest["views"][0]["camera"], {"mode": "named", "name": "side"})

    # --- benchmark 3 -------------------------------------------------------

    def _quad_contacts(self, workspace: Path) -> tuple[dict, dict, dict]:
        run_dir = _run_dir(workspace, "quad-gait")
        meta = _read_json(run_dir / "replay.v1.json")
        scene = _read_json(run_dir / "scene.v1.json")
        geom_names = {geom["id"]: geom["name"] for geom in scene["geoms"]}
        return meta, scene, geom_names

    def test_quad_trot_crosses_obstacle_without_torso_contact(self) -> None:
        quad = self.report["benchmarks"]["quad"]
        run = quad["runs"]["quad-gait"]
        self.assertEqual(run["verdict"], "pass")
        crossed = next(row for row in run["assertions"] if row["id"] == "crossed_obstacle")
        self.assertEqual(crossed["verdict"], "pass")
        self.assertLess(crossed["actualValue"]["position_error_m"], 0.35)
        grounded = next(row for row in run["assertions"] if row["id"] == "torso_never_grounded")
        self.assertEqual(grounded["verdict"], "pass")
        meta, scene, geom_names = self._quad_contacts(Path(quad["workspace"]))
        counts = {}
        patterns = {}
        obstacle_frames = 0
        torso_frames = 0
        for row in meta.get("contactFrames") or []:
            names = set()
            for contact in row["contacts"]:
                names.add(geom_names.get(contact["geomA"]))
                names.add(geom_names.get(contact["geomB"]))
            feet = tuple(sorted(name for name in names if name and name.endswith("_foot")))
            if feet:
                patterns[feet] = patterns.get(feet, 0) + 1
                for foot in feet:
                    counts[foot] = counts.get(foot, 0) + 1
            if "obstacle_geom" in names:
                obstacle_frames += 1
            if names & {"torso_geom", "neck"}:
                torso_frames += 1
        self.assertEqual(set(counts), {"fl_foot", "fr_foot", "rl_foot", "rr_foot"})
        self.assertGreater(patterns.get(("fl_foot", "rr_foot"), 0), 20)
        self.assertGreater(patterns.get(("fr_foot", "rl_foot"), 0), 20)
        self.assertEqual(torso_frames, 0)
        self.assertGreater(obstacle_frames, 50)

    def test_quad_renders_real_offscreen_media_and_follow_camera(self) -> None:
        quad = self.report["benchmarks"]["quad"]
        manifest = _preview(Path(quad["workspace"]), quad["preview"]["manifestPath"])
        three = next(view for view in manifest["views"] if view["kind"] == "universal-3d")
        self.assertEqual(three["camera"], {"mode": "follow", "followBody": "torso"})
        rendered = [view for view in manifest["views"] if view["kind"] == "rendered-media"]
        self.assertGreaterEqual(len(rendered), 2)
        for view in rendered:
            self.assertTrue(view["items"], "every rendered-media view needs real items")
            for item in view["items"]:
                path = Path(quad["workspace"]) / item["path"]
                self.assertTrue(path.is_file(), path)
                self.assertGreater(path.stat().st_size, 0)
        self.assertIn(quad["mediaKind"], ("video", "filmstrip"))
        if quad["mediaKind"] == "video":
            self.assertTrue(quad["videoReport"]["videos"][0]["path"].endswith(".mp4"))
            self.assertGreater(quad["videoReport"]["videos"][0]["bytes"], 1000)

    # --- benchmark 4 -------------------------------------------------------

    def test_mesh_stl_compiles_drives_follower_and_reports_contact(self) -> None:
        mesh = self.report["benchmarks"]["mesh"]
        run = mesh["runs"]["mesh-cam"]
        self.assertEqual(run["verdict"], "pass")
        lifted = next(row for row in run["assertions"] if row["id"] == "lifted")
        self.assertEqual(lifted["verdict"], "pass")
        self.assertLess(lifted["actualValue"]["position_error_m"], 0.01)
        stl = Path(mesh["workspace"]) / mesh["stl"]["path"]
        self.assertTrue(stl.is_file())
        self.assertGreater(stl.stat().st_size, 5000)
        self.assertEqual(mesh["stl"]["triangles"], 256)
        self.assertEqual(mesh["stl"]["profileMajorMm"], 76.0)
        self.assertGreater(mesh["contactEvidence"]["camFollowerContactFrames"], 200)
        self.assertGreater(mesh["contactEvidence"]["longestContactIntervalS"], 0.5)
        self.assertGreater(mesh["contactEvidence"]["maxFollowerLiftM"], 0.012)

    def test_mesh_cad_and_custom_web_share_the_same_run_and_truth_stays_split(self) -> None:
        mesh = self.report["benchmarks"]["mesh"]
        workspace = Path(mesh["workspace"])
        manifest = _preview(workspace, mesh["preview"]["manifestPath"])
        kinds = {view["kind"] for view in manifest["views"]}
        self.assertTrue({"universal-3d", "cad-model", "custom-web"} <= kinds)
        cad = next(view for view in manifest["views"] if view["kind"] == "cad-model")
        self.assertTrue((workspace / cad["path"]).is_file())
        web = next(view for view in manifest["views"] if view["kind"] == "custom-web")
        self.assertEqual(web["boundRunIds"], ["mesh-cam"])
        page = (workspace / web["entryHtmlPath"]).read_text(encoding="utf-8")
        self.assertIn("非物理引擎实测", page)
        self.assertIn("cam_lobe.stl", page)
        self.assertEqual(manifest["truthBadge"]["hasCustomArtifacts"], True)
        self.assertEqual(manifest["truthBadge"]["hasSimulatedEvidence"], True)
        self.assertEqual(manifest["truthBadge"]["verdict"], "pass")
        self.assertEqual(len(manifest["truthBadge"]["receiptPaths"]), 1)

    # --- manifest integrity -----------------------------------------------------

    def test_manifest_pins_its_own_bytes_and_rejects_a_forged_verdict(self) -> None:
        for benchmark in self.report["benchmarks"].values():
            workspace = Path(benchmark["workspace"])
            manifest_path = workspace / benchmark["preview"]["manifestPath"]
            digest = __import__("hashlib").sha256(manifest_path.read_bytes()).hexdigest()
            self.assertEqual(digest, benchmark["preview"]["manifestSha256"])
            manifest = _preview(workspace, benchmark["preview"]["manifestPath"])
            self.assertEqual(len(manifest["truthBadge"]["receiptPaths"]), len(benchmark["runs"]))
            with self.assertRaises(Exception):
                bench.publish_preview(
                    workspace,
                    dict(manifest, truthBadge=dict(manifest["truthBadge"], verdict="fail")),
                    write=False,
                )


if __name__ == "__main__":
    unittest.main(verbosity=2)
