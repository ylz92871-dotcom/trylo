"""NWP-04: offscreen multi-camera rendering and numeric/visual observation.

Two topologies are recorded for real and rendered through `mj.Renderer`: a
free sphere falling onto a plane (no joints, no actuators, no sensors) and a
serial arm whose tip is hit by a falling ball (hinge joint, motor, sensor).
Nothing is mocked: every JPEG asserted here came out of a GL context.

Pixel content is checked by decoding the lossless PNG sibling ourselves and,
when an ffmpeg binary exists, by decoding the JPEG with an independent decoder
and comparing it against that PNG. A host without ffmpeg still proves JPEG
structure (SOI/EOI, SOF dimensions) and proves pixels through the PNG render.
"""
import base64
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

import mujoco
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "toolchain" / "embodiment"))
import observer
import path_guard
import receipt as receipts
import renderer
import replay_recorder
import world_compiler

ARM_BALL = """
<mujoco model="nwp04_arm_ball">
  <option timestep="0.002" gravity="0 0 -9.81" integrator="implicitfast"/>
  <visual><global offwidth="640" offheight="480" fovy="45"/></visual>
  <worldbody>
    <light pos="0 0 3" dir="0 0 -1" diffuse="0.8 0.8 0.8"/>
    <geom name="floor" type="plane" size="2 2 0.05" rgba="0.55 0.55 0.6 1"/>
    <camera name="side" pos="2.2 -2.2 1.4" xyaxes="1 1 0 -0.55 0.55 1" fovy="45"/>
    <camera name="top" pos="0 0 2.8" xyaxes="1 0 0 0 1 0" fovy="40"/>
    <body name="arm" pos="0 0 0.45">
      <joint name="shoulder" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.2"/>
      <geom name="link" type="capsule" fromto="0 0 0 0.45 0 0" size="0.045" rgba="0.9 0.45 0.1 1"/>
      <body name="tip" pos="0.45 0 0">
        <geom name="tipball" type="sphere" size="0.07" rgba="0.2 0.55 0.9 1"/>
      </body>
    </body>
    <body name="ball" pos="0.05 0 1.25">
      <freejoint name="ballfree"/>
      <geom name="ballgeom" type="sphere" size="0.11" rgba="0.85 0.2 0.2 1" mass="1.5"/>
    </body>
  </worldbody>
  <actuator><motor name="shoulder_motor" joint="shoulder" gear="1" ctrlrange="-1 1"/></actuator>
  <sensor><jointpos name="shoulder_pos" joint="shoulder"/></sensor>
</mujoco>
"""

SPHERE_PLANE = """
<mujoco model="nwp04_sphere_plane">
  <option timestep="0.002" gravity="0 0 -9.81" integrator="implicitfast"/>
  <visual><global offwidth="640" offheight="480" fovy="45"/></visual>
  <worldbody>
    <light pos="1 1 3" dir="-0.2 -0.2 -1" diffuse="0.9 0.9 0.9"/>
    <geom name="ground" type="plane" size="3 3 0.05" rgba="0.4 0.6 0.45 1"/>
    <camera name="front" pos="1.6 -1.8 1.1" xyaxes="1 1 0 -0.4 0.4 1" fovy="45"/>
    <body name="orb" pos="0 0 1.0">
      <freejoint name="orbfree"/>
      <geom name="orbgeom" type="sphere" size="0.12" rgba="0.9 0.7 0.15 1" mass="1.0"/>
    </body>
  </worldbody>
</mujoco>
"""


def _decode_png(payload):
    """Minimal truecolour 8-bit PNG reader; only what `encode_png` emits."""
    if payload[:8] != b"\x89PNG\r\n\x1a\n":
        raise AssertionError("not a PNG")
    position = 8
    width = height = None
    chunks = []
    while position < len(payload):
        length = int.from_bytes(payload[position:position + 4], "big")
        kind = payload[position + 4:position + 8]
        body = payload[position + 8:position + 8 + length]
        position += 12 + length
        if kind == b"IHDR":
            width, height, depth, colour = int.from_bytes(body[0:4], "big"), \
                int.from_bytes(body[4:8], "big"), body[8], body[9]
            if depth != 8 or colour != 2:
                raise AssertionError("unexpected PNG format")
        elif kind == b"IDAT":
            chunks.append(body)
        elif kind == b"IEND":
            break
    raw = zlib.decompress(b"".join(chunks))
    rows = np.frombuffer(raw, dtype=np.uint8).reshape(height, width * 3 + 1)
    if np.any(rows[:, 0] != 0):
        raise AssertionError("expected filter 0 rows")
    return rows[:, 1:].reshape(height, width, 3)


def _decode_png16(payload):
    """Minimal 16-bit greyscale PNG reader; only what `encode_png_depth` emits."""
    if payload[:8] != b"\x89PNG\r\n\x1a\n":
        raise AssertionError("not a PNG")
    position = 8
    width = height = None
    chunks = []
    while position < len(payload):
        length = int.from_bytes(payload[position:position + 4], "big")
        kind = payload[position + 4:position + 8]
        body = payload[position + 8:position + 8 + length]
        position += 12 + length
        if kind == b"IHDR":
            width, height, depth, colour = int.from_bytes(body[0:4], "big"), \
                int.from_bytes(body[4:8], "big"), body[8], body[9]
            if depth != 16 or colour != 0:
                raise AssertionError("unexpected PNG format")
        elif kind == b"IDAT":
            chunks.append(body)
        elif kind == b"IEND":
            break
    raw = zlib.decompress(b"".join(chunks))
    rows = np.frombuffer(raw, dtype=np.uint8).reshape(height, 1 + width * 2)
    if np.any(rows[:, 0] != 0):
        raise AssertionError("expected filter 0 rows")
    pairs = rows[:, 1:].reshape(height, width, 2).astype(np.uint16)
    return pairs[..., 0] * 256 + pairs[..., 1]


def _jpeg_rgb(path, width, height):
    exe = shutil.which("ffmpeg")
    if not exe:
        return None
    result = subprocess.run([exe, "-hide_banner", "-loglevel", "error", "-i", str(path),
                             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True)
    if result.returncode != 0:
        raise AssertionError("ffmpeg could not decode %s: %s" % (path, result.stderr[:200]))
    return np.frombuffer(result.stdout, dtype=np.uint8).reshape(height, width, 3)


def _psnr(first, second):
    mse = float(np.mean((first.astype(np.float64) - second.astype(np.float64)) ** 2))
    return 99.0 if mse == 0 else 10.0 * math.log10(255.0 ** 2 / mse)


def _build_run(root, name, mjcf, *, steps=400, stride=5, sample_hz=100.0, control=None):
    workspace = Path(root) / name
    workspace.mkdir(parents=True, exist_ok=True)
    compiled = world_compiler.compile_world(workspace_dir=str(workspace), mjcf_xml=mjcf)
    if compiled.get("ok") is False:
        raise AssertionError("compile failed: %s" % compiled.get("error"))
    guard = path_guard.guard_mjcf(workspace_dir=str(workspace), mjcf_xml=mjcf)["xml"]
    run_id = "run_" + name
    run_dir = workspace / ".trylo" / "out" / "embodiment" / "runs" / run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "scene.v1.json").write_bytes(Path(compiled["scenePath"]).read_bytes())
    (run_dir / "model.mjcf").write_text(guard, encoding="utf-8")
    (run_dir / "controller.json").write_text(json.dumps({"kind": "passive"}) + "\n", encoding="utf-8")

    model = mujoco.MjModel.from_xml_path(str(run_dir / "model.mjcf"))
    data = mujoco.MjData(model)
    with replay_recorder.ReplayRecorder(compiled["scene"], model, run_id=run_id,
                                        scene_sha256=compiled["sceneSha256"],
                                        directory=run_dir, sample_hz=sample_hz) as recorder:
        mujoco.mj_forward(model, data)
        recorder.capture(data)
        executed = 0
        for step in range(steps):
            if control is not None:
                control(model, data, step)
            mujoco.mj_step(model, data)
            executed = step + 1
            if step % stride == 0:
                recorder.capture(data)
        artifacts = recorder.finalize()
    receipt = receipts.build_run_receipt(
        run_dir, run_id=run_id,
        execution=receipts.Execution(status="completed", steps_executed=executed,
                                     sim_time_s=float(data.time), physics_warnings=(),
                                     diverged=False),
        engine_version=mujoco.__version__, numpy_version=np.__version__)
    receipts.write_run_receipt(run_dir, receipt)
    receipts.verify_run_receipt(run_dir)
    return run_dir, workspace, artifacts


class RendererTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = Path(tempfile.mkdtemp(prefix="nwp04-"))
        cls.arm_dir, cls.arm_ws, cls.arm_artifacts = _build_run(
            cls.root, "arm", ARM_BALL, steps=400,
            control=lambda model, data, step: data.ctrl.__setitem__(0, 0.7 * math.sin(step / 100.0)))
        cls.orb_dir, cls.orb_ws, cls.orb_artifacts = _build_run(cls.root, "orb", SPHERE_PLANE, steps=300)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    # -- helpers -----------------------------------------------------------

    def _render(self, run_dir, workspace, renderer_factory=None, **request):
        request.setdefault("width", 200)
        request.setdefault("height", 150)
        return renderer.render_run(run_dir, request, workspace_dir=workspace,
                                   renderer_factory=renderer_factory)

    def _file(self, run_dir, workspace, item):
        bundle = renderer.load_run(run_dir, workspace_dir=workspace)
        return renderer.item_path(bundle, item)

    # -- rendering ---------------------------------------------------------

    def test_state_restore_matches_replay(self):
        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        model = renderer.model_of(bundle)
        middle = renderer.frame_times(bundle)[len(renderer.frame_times(bundle)) // 2]
        state = renderer.restore_state(bundle, time_s=float(middle), model=model)
        self.assertLess(state.position_error_m, 1e-4)
        self.assertAlmostEqual(state.time_s, float(middle), places=4)
        channel = next(entry for entry in bundle.meta["channelLayout"]
                       if entry["channel"] == "joint.shoulder.qpos")
        values = renderer.channel_values(bundle, channel["field"], channel["offset"],
                                        channel["dim"], state.frame_index, state.frame_index + 1)
        self.assertAlmostEqual(float(state.data.qpos[0]), float(values[0, 0]), places=5)

    def test_two_topologies_render_valid_jpeg_and_distinct_cameras(self):
        for run_dir, workspace, cameras in (
                (self.arm_dir, self.arm_ws, ["side", "auto_overview"]),
                (self.orb_dir, self.orb_ws, ["front", "auto_overview"])):
            with self.subTest(run=run_dir.name):
                report = self._render(run_dir, workspace, times_s=[0.2, 0.8],
                                      cameras=cameras, depth=True, format="jpeg")
                self.assertEqual(report["status"], "ready")
                self.assertEqual(len(report["items"]), 4)
                filmstrip = Path(report["mediaDir"]) / "filmstrip.json"
                self.assertTrue(filmstrip.is_file())
                payload = json.loads(filmstrip.read_text(encoding="utf-8"))
                self.assertEqual(payload["schema"], renderer.FILMSTRIP_SCHEMA)
                self.assertEqual(len(payload["items"]), 4)

                pixels = {}
                for item in report["items"]:
                    jpeg = self._file(run_dir, workspace, item)
                    data = jpeg.read_bytes()
                    self.assertEqual(data[:2], b"\xff\xd8")
                    self.assertEqual(data[-2:], b"\xff\xd9")
                    bounds = renderer.jpeg_bounds(data)
                    self.assertEqual((bounds["width"], bounds["height"]), (200, 150))
                    self.assertGreater(item["bytes"], 1000)
                    self.assertIsNotNone(item["depthMeters"])
                    self.assertGreater(item["depthMeters"]["maxM"], item["depthMeters"]["minM"])
                    png_item = dict(item, path=str(Path(item["path"]).with_suffix(".overlay.png")))
                    reference = _decode_png(self._file(run_dir, workspace, png_item).read_bytes())
                    self.assertGreater(float(reference.std()), 4.0, "render is flat")
                    self.assertGreater(len(np.unique(reference.reshape(-1, 3), axis=0)), 30)
                    decoded = _jpeg_rgb(jpeg, 200, 150)
                    if decoded is not None:
                        self.assertGreater(float(decoded.std()), 4.0)
                        self.assertGreater(_psnr(decoded, reference), 24.0)
                    pixels[(item["cameraMode"], round(item["tStartS"], 3))] = reference
                times = sorted({time for _, time in pixels})
                same_time = [pixels[key] for key in pixels if key[1] == times[-1]]
                self.assertGreaterEqual(len(same_time), 2, "two cameras at one instant")
                left, right = same_time[0], same_time[1]
                self.assertGreater(float(np.mean(np.abs(left.astype(np.int16)
                                                        - right.astype(np.int16)))), 8.0,
                                   "two cameras produced (nearly) the same picture")

    def test_camera_modes_and_contact_focus_fallback(self):
        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        times = renderer.frame_times(bundle)
        contact_frame = int(bundle.meta["contactFrames"][0]["frame"])
        contact_time = float(times[contact_frame])
        report = self._render(self.arm_dir, self.arm_ws, times_s=[0.0, contact_time + 0.2],
                              cameras=["side", "auto_overview", "follow_body:tip", "contact_focus"],
                              width=160, height=120)
        modes = {camera["mode"] for camera in report["cameras"]}
        self.assertIn("follow_body", modes)
        self.assertIn("auto_overview", modes)
        fallback = [row for row in report["degradations"]
                    if row["code"] == "camera_fallback:no_contact"]
        self.assertTrue(fallback, "contact_focus without a contact must say so")
        contact_camera = next(camera for camera in report["cameras"]
                              if camera["label"] == "contact_focus")
        self.assertEqual(contact_camera["resolved"]["mode"], "auto_overview")
        self.assertGreater(len({item["sha256"] for item in report["items"]}), 3)

    def test_injected_gl_failure_keeps_numbers_and_reports_unavailable(self):
        def broken(model, height, width):
            raise renderer.RenderUnavailable("render_unavailable", "injected GL failure",
                                             component="gl_context")

        report = self._render(self.arm_dir, self.arm_ws, cameras=["side"],
                              renderer_factory=broken)
        self.assertEqual(report["status"], "unavailable")
        self.assertEqual(report["code"], "render_unavailable")
        self.assertEqual(report["items"], [])
        self.assertIn("injected GL failure", report["detail"])

        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        values = renderer.channel_values(bundle, "dynamicBodyPos", 0, 3)
        self.assertEqual(values.shape, (bundle.frame_count, 3))

        observed = observer.observe_run(self.arm_dir, {
            "channels": ["body.ball.pos"], "contacts": {"bodies": ["ball"]},
            "render": {"cameras": ["side"], "width": 128, "height": 96}},
            workspace_dir=self.arm_ws, renderer_factory=broken)
        self.assertEqual(observed["status"], "ready")
        self.assertEqual(observed["render"]["status"], "unavailable")
        self.assertEqual(observed["render"]["code"], "render_unavailable")
        self.assertEqual(observed["images"], [])
        self.assertTrue(observed["channels"][0]["points"])

    def test_partial_frames_stay_reported_when_gl_dies_mid_render(self):
        mujoco = renderer._engine()

        class FlakyContext:
            """Real context that dies on its second colour render."""

            def __init__(self, model, height, width):
                self.inner = mujoco.Renderer(model, height=height, width=width)
                self.calls = 0

            def __getattr__(self, name):
                return getattr(self.inner, name)

            def render(self):
                self.calls += 1
                if self.calls >= 2:
                    raise renderer.RenderUnavailable(
                        "render_unavailable", "context lost on frame 2",
                        component="gl_context")
                return self.inner.render()

        times = renderer.frame_times(renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws))
        report = self._render(self.arm_dir, self.arm_ws, cameras=["side"],
                              times_s=[float(times[0]), float(times[10])],
                              depth=False, overlay="none", renderer_factory=FlakyContext)
        self.assertEqual(report["status"], "unavailable")
        self.assertEqual(report["code"], "render_unavailable")
        self.assertEqual(len(report["items"]), 1,
                         "frames already written must stay reported, not vanish")
        written = self._file(self.arm_dir, self.arm_ws, report["items"][0])
        self.assertTrue(written.is_file())

    def test_real_broken_gl_subprocess_still_observes(self):
        script = (
            "import json, sys\n"
            "sys.path.insert(0, r'%s')\n"
            "import observer\n"
            "r = observer.observe_run(r'%s', {'channels': ['body.ball.pos'],"
            " 'render': {'cameras': ['side'], 'width': 96, 'height': 64}},"
            " workspace_dir=r'%s')\n"
            "print(json.dumps({'status': r['status'], 'points': len(r['channels'][0]['points']),"
            " 'render': r['render']['status'], 'code': r['render']['code'],"
            " 'images': len(r['images']), 'degraded': [d['code'] for d in r['degradations']]}))\n"
        ) % (str(Path(__file__).resolve().parents[2] / "toolchain" / "embodiment"),
             str(self.arm_dir), str(self.arm_ws))
        environment = dict(os.environ, MUJOCO_GL="osmesa")
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script],
                                capture_output=True, env=environment, text=True)
        self.assertEqual(result.returncode, 0, result.stderr[-400:])
        payload = json.loads(result.stdout.strip().splitlines()[-1])
        self.assertEqual(payload["status"], "ready")
        self.assertGreater(payload["points"], 20)
        self.assertEqual(payload["render"], "unavailable")
        self.assertEqual(payload["code"], "render_unavailable")
        self.assertEqual(payload["images"], 0)
        self.assertIn("render_unavailable", payload["degraded"])

    def test_filmstrip_is_delivered_when_video_encoder_is_missing(self):
        report = self._render(self.arm_dir, self.arm_ws, mode="video", cameras=["side"],
                              width=128, height=96, video={"fps": 12, "max_frames": 10})
        self.assertEqual(report["status"], "ready")
        self.assertGreaterEqual(len(report["videos"]), 1)
        video = report["videos"][0]
        if video["status"] == "ready":
            path = self._file(self.arm_dir, self.arm_ws, video)
            self.assertTrue(path.is_file())
            self.assertGreater(path.stat().st_size, 1000)
        else:
            self.assertEqual(video["code"], "video_encoder_unavailable")
            self.assertGreaterEqual(len(report["items"]), 1)
        self.assertTrue((Path(report["mediaDir"]) / "filmstrip.json").is_file())

    # -- observation -------------------------------------------------------

    def test_channel_slice_statistics_match_the_binary(self):
        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        channel = next(entry for entry in bundle.meta["channelLayout"]
                       if entry["channel"] == "body.ball.pos")
        observed = observer.observe_run(self.arm_dir, {
            "channels": ["body.ball.pos"], "window": [0.3, 0.6], "max_points": 16},
            workspace_dir=self.arm_ws)
        series = observed["channels"][0]
        low = renderer.frame_index_for_time(bundle, 0.3)[0]
        high = renderer.frame_index_for_time(bundle, 0.6)[0]
        raw = renderer.channel_values(bundle, channel["field"], channel["offset"],
                                      channel["dim"], low, high + 1)
        self.assertAlmostEqual(series["min"], float(raw.min()), places=5)
        self.assertAlmostEqual(series["max"], float(raw.max()), places=5)
        self.assertAlmostEqual(series["mean"], float(raw.mean()), places=5)
        self.assertEqual(series["window"]["frames"], high - low + 1)
        self.assertLessEqual(series["kept"], 18)
        self.assertIn("slopeAnomaly", series)
        self.assertEqual(observed["window"]["clamped"], False)
        # A window past the end is clamped, and says so.
        clamped = observer.observe_run(self.arm_dir, {
            "channels": ["body.ball.pos"], "window": [0.0, 99.0]}, workspace_dir=self.arm_ws)
        self.assertTrue(clamped["window"]["clamped"])
        self.assertAlmostEqual(clamped["window"]["tEndS"],
                               float(renderer.frame_times(bundle)[-1]), places=4)

    def test_contact_events_within_one_sample_period(self):
        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        times = renderer.frame_times(bundle)
        observed = observer.observe_run(self.arm_dir, {"contacts": {"bodies": ["ball"]}},
                                        workspace_dir=self.arm_ws)
        contacts = observed["contacts"]
        self.assertGreater(len(contacts["pairs"]), 0)
        period = 1.0 / bundle.sample_hz
        self.assertAlmostEqual(contacts["resolutionS"], period)
        for pair in contacts["pairs"]:
            matching = [entry for entry in bundle.meta["contactFrames"]
                        if _pair_names(bundle, entry, pair["pair"])]
            self.assertTrue(matching, pair["pair"])
            first = int(matching[0]["frame"])
            self.assertLessEqual(abs(pair["firstContactS"] - float(times[first])), period)
            expected_peak = max(abs(float(contact["forceNormalN"]))
                                for entry in matching for contact in entry["contacts"])
            self.assertLessEqual(abs(pair["peakForceN"] - expected_peak), 1e-4)
            expected_peak_frame = max(
                ((abs(float(contact["forceNormalN"])), int(entry["frame"]))
                 for entry in matching for contact in entry["contacts"]))[1]
            self.assertLessEqual(abs(pair["peakTimeS"] - float(times[expected_peak_frame])), period)
            self.assertGreaterEqual(pair["framesInContact"], 1)
            for segment in pair["segments"]:
                self.assertLessEqual(segment["startS"], segment["endS"])
        for body in contacts["bodies"]:
            self.assertGreaterEqual(body["peakForceN"], 0.0)
            self.assertLessEqual(abs(body["firstContactS"] - float(times[0])), 99.0)
        self.assertGreater(contacts["eventsTotal"], 0)

    def test_inline_jpeg_is_bounded_and_carries_file_identity(self):
        observed = observer.observe_run(self.arm_dir, {
            "render": {"times_s": [0.3], "cameras": ["side"], "width": 160, "height": 120},
            "inline_images": 2, "inline_max_bytes": 32 * 1024}, workspace_dir=self.arm_ws)
        self.assertEqual(observed["render"]["status"], "ready")
        self.assertGreaterEqual(len(observed["media"]), 1)
        for image in observed["images"]:
            payload = base64.b64decode(image["data"])
            self.assertEqual(image["type"], "image")
            self.assertEqual(image["mimeType"], "image/jpeg")
            self.assertEqual(payload[:2], b"\xff\xd8")
            self.assertEqual(payload[-2:], b"\xff\xd9")
            self.assertLessEqual(len(payload), 32 * 1024)
            item = next(entry for entry in observed["media"] if entry["path"] == image["path"])
            digest = hashlib.sha256(payload).hexdigest()
            self.assertEqual(digest, item["sha256"])
            self.assertEqual(digest, image["sha256"])
        self.assertEqual(len({image["sha256"] for image in observed["images"]}),
                         len(observed["images"]))

    def test_observer_rejects_unknown_channel(self):
        with self.assertRaises(observer.ObserveError) as caught:
            observer.observe_run(self.arm_dir, {"channels": ["body.nothing.pos"]},
                                 workspace_dir=self.arm_ws)
        self.assertEqual(caught.exception.code, "channel_unknown")

    # -- encoders and request guards ---------------------------------------

    def test_encoders_are_structural_and_lossless_png(self):
        rng = np.random.default_rng(17)
        image = rng.integers(0, 255, (74, 98, 3), dtype=np.uint8)
        image[:20] = image[:20] * 0 + np.array([30, 60, 200], dtype=np.uint8)
        jpeg = renderer.encode_jpeg(image, quality=90)
        self.assertEqual(jpeg[:2], b"\xff\xd8")
        self.assertEqual(jpeg[-2:], b"\xff\xd9")
        self.assertEqual(renderer.jpeg_bounds(jpeg), {"width": 98, "height": 74})
        png = renderer.encode_png(image)
        self.assertTrue(np.array_equal(_decode_png(png), image))
        with self.assertRaises(renderer.EncodeError):
            renderer.encode_png(image[:, :, :2])
        payload, quality, exceeded = renderer.encode_image(image, "jpeg", 82, 16 * 1024)
        self.assertTrue(len(payload) <= 16 * 1024 or exceeded,
                        "over-budget output must be declared, not silently returned")
        self.assertLessEqual(quality, 82)

    def test_depth_summary_matches_the_encoded_png_range(self):
        depth = np.asarray([[0.5, 100.0, np.nan, 65.0]], dtype=np.float64)
        summary = renderer.depth_summary(depth)
        self.assertEqual(summary["maxM"], renderer.DEPTH_CAP_M)
        self.assertEqual(summary["capM"], renderer.DEPTH_CAP_M)
        self.assertAlmostEqual(summary["clippedFraction"], 1.0 / 3.0)
        png = renderer.encode_png_depth(depth)
        pixels = _decode_png16(png)
        self.assertEqual(pixels.shape, (1, 4))
        self.assertEqual(int(pixels.max()), int(round(renderer.DEPTH_CAP_M * 1000)))

    def test_request_guards_reject_with_typed_codes(self):
        cases = [
            ({"width": 32}, "request_width"),
            ({"overlay": "sparkles"}, "request_overlay"),
            ({"mode": "cinema"}, "request_mode"),
            ({"bogus": 1}, "request_key"),
            ({"max_frames": 0}, "request_max_frames"),
            ({"failure_window": "yes"}, "request_failure_window"),
            ({"video": {"fps": 24, "bogus": 1}}, "request_video_key"),
        ]
        for request, code in cases:
            with self.assertRaises(renderer.RenderError) as caught:
                renderer.normalize_request(request)
            self.assertEqual(caught.exception.code, code)
        bundle = renderer.load_run(self.arm_dir, workspace_dir=self.arm_ws)
        model = renderer.model_of(bundle)
        state = renderer.restore_state(bundle, frame_index=0, model=model)
        with self.assertRaises(renderer.CameraError) as caught:
            renderer.resolve_camera(bundle, state, renderer.parse_camera_specs(["ghost"])[0],
                                    model=model)
        self.assertEqual(caught.exception.code, "camera_unknown")


def _body_label(bundle, body_id):
    bodies = {int(row["id"]): row["name"] for row in bundle.scene.get("bodies") or []}
    return bodies.get(int(body_id)) or ("body:%d" % int(body_id))


def _pair_names(bundle, entry, pair):
    geoms = {int(row["id"]): int(row["bodyId"]) for row in bundle.scene.get("geoms") or []}
    for contact in entry["contacts"]:
        names = sorted({_body_label(bundle, geoms.get(int(contact[key])))
                        for key in ("geomA", "geomB")})
        if names == sorted(pair):
            return True
    return False


if __name__ == "__main__":
    unittest.main()
