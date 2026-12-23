"""NWP-01 acceptance: arbitrary MJCF compilation, path guard and scene.v1 export."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
import zlib
from pathlib import Path

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
EMBODIMENT_DIR = Path(__file__).resolve().parents[2] / "toolchain" / "embodiment"
sys.path.insert(0, str(EMBODIMENT_DIR))

import path_guard  # noqa: E402
import world_compiler  # noqa: E402


SCRATCH_ROOT = REPO_ROOT / "_workspace" / "tmp" / "NWP-01" / "unittest"
REPARSE_POINT = 0x400


def setUpModule():
    SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)


def tearDownModule():
    _remove_tree(SCRATCH_ROOT)


def _remove_tree(path):
    """Remove a test tree without following junctions or symlinks."""
    path = Path(path)
    if not path.exists():
        return
    for attempt in range(8):
        _remove_links(path)
        try:
            shutil.rmtree(path)
            return
        except OSError:
            _clear_read_only(path)
            time.sleep(0.05 * (attempt + 1))
    shutil.rmtree(path, ignore_errors=True)


def _clear_read_only(path):
    for root, _, files in os.walk(path):
        for name in files:
            try:
                os.chmod(os.path.join(root, name), stat.S_IWRITE)
            except OSError:
                pass


def _remove_links(path):
    try:
        entries = list(os.scandir(path))
    except OSError:
        return
    for entry in entries:
        is_link = entry.is_symlink()
        is_reparse = False
        try:
            attributes = entry.stat(follow_symlinks=False).st_file_attributes
            is_reparse = bool(attributes & REPARSE_POINT)
        except (AttributeError, OSError):
            pass
        if is_link or is_reparse:
            _remove_link(entry.path, entry.is_dir(follow_symlinks=False))
        elif entry.is_dir(follow_symlinks=False):
            _remove_links(entry.path)


def _remove_link(path, is_directory):
    if os.name == "nt" and is_directory:
        result = subprocess.run(["cmd", "/c", "rmdir", path], capture_output=True, text=True)
        if result.returncode == 0:
            return
    try:
        os.rmdir(path) if is_directory else os.unlink(path)
    except OSError:
        try:
            os.unlink(path)
        except OSError:
            pass


def _write(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _write_stl(path, low, high):
    low = list(low)
    high = list(high)
    vertices = [[x, y, z] for x in (low[0], high[0])
                for y in (low[1], high[1]) for z in (low[2], high[2])]
    faces = [(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1),
             (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4), (1, 5, 7), (1, 7, 3)]
    blob = bytearray(b"trylo cam plate".ljust(80, b"\0"))
    blob += struct.pack("<I", len(faces))
    for first, second, third in faces:
        edge_a = [vertices[second][i] - vertices[first][i] for i in range(3)]
        edge_b = [vertices[third][i] - vertices[first][i] for i in range(3)]
        normal = [
            edge_a[1] * edge_b[2] - edge_a[2] * edge_b[1],
            edge_a[2] * edge_b[0] - edge_a[0] * edge_b[2],
            edge_a[0] * edge_b[1] - edge_a[1] * edge_b[0],
        ]
        length = sum(value * value for value in normal) ** 0.5
        normal = [value / length for value in normal]
        blob += struct.pack("<3f", *normal)
        for index in (first, second, third):
            blob += struct.pack("<3f", *vertices[index])
        blob += struct.pack("<H", 0)
    Path(path).write_bytes(bytes(blob))


def _write_png(path, rows, columns, rgb=False):
    channels = 3 if rgb else 1
    raw = bytearray()
    for row in range(rows):
        raw.append(0)
        for column in range(columns):
            for channel in range(channels):
                raw.append((row * 31 + column * 17 + channel * 53) % 256)

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    header = struct.pack(">IIBBBBB", columns, rows, 8, 2 if rgb else 0, 0, 0, 0)
    Path(path).write_bytes(
        b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(bytes(raw))) + chunk(b"IEND", b"")
    )


def _cart_pole_xml():
    return textwrap.dedent("""\
        <mujoco model="cart_pole">
          <compiler angle="radian"/>
          <option timestep="0.002" gravity="0 0 -9.81"/>
          <worldbody>
            <geom name="floor" type="plane" size="4 4 0.1" rgba="0.72 0.74 0.78 1"/>
            <body name="cart" pos="0 0 0.12">
              <joint name="rail" type="slide" axis="1 0 0" range="-1.5 1.5" limited="true" damping="0.05"/>
              <geom name="cart_body" type="box" size="0.12 0.08 0.06" mass="1.2" rgba="0.17 0.45 0.82 1"/>
              <body name="pole" pos="0 0 0.06">
                <joint name="pivot" type="hinge" axis="0 1 0" range="-1.2 1.2" limited="true" damping="0.02"/>
                <geom name="pole_rod" type="capsule" fromto="0 0 0 0 0 0.6" size="0.015" mass="0.18" rgba="0.9 0.35 0.12 1"/>
                <geom name="pole_tip" type="sphere" pos="0 0 0.6" size="0.03" mass="0.05" rgba="0.95 0.75 0.15 1"/>
              </body>
            </body>
            <camera name="side_view" pos="2.2 -3.2 1.5" xyaxes="1 0 0 0 0.4 1" fovy="42"/>
          </worldbody>
          <actuator>
            <motor name="rail_drive" joint="rail" ctrlrange="-20 20" ctrllimited="true"/>
            <motor name="pivot_drive" joint="pivot" ctrlrange="-3 3" ctrllimited="true"/>
          </actuator>
          <sensor>
            <jointpos name="rail_position" joint="rail"/>
            <jointvel name="pole_rate" joint="pivot"/>
          </sensor>
        </mujoco>
        """)


def _quadruped_xml():
    legs = [("fl", 0.18, 0.10), ("fr", 0.18, -0.10), ("rl", -0.18, 0.10), ("rr", -0.18, -0.10)]
    bodies = []
    actuators = []
    sensors = []
    for name, x, y in legs:
        bodies.append(textwrap.dedent(f"""\
            <body name="{name}_hip" pos="{x} {y} -0.12">
              <joint name="{name}_hip_joint" type="hinge" axis="0 1 0" range="-1.1 1.1" limited="true"/>
              <geom name="{name}_hip_geom" type="cylinder" fromto="0 0 0 0 0 -0.02" size="0.035" mass="0.2"/>
              <body name="{name}_shin" pos="0 0 -0.02">
                <joint name="{name}_knee_joint" type="hinge" axis="0 1 0" range="-1.8 0.2" limited="true"/>
                <geom name="{name}_shin_geom" type="capsule" fromto="0 0 0 0 0 -0.22" size="0.022" mass="0.25"/>
                <geom name="{name}_foot" type="sphere" pos="0 0 -0.22" size="0.03" mass="0.05" friction="1.4 0.02 0.002"/>
                <site name="{name}_foot_site" pos="0 0 -0.22" size="0.012"/>
              </body>
            </body>"""))
        actuators.append(
            f'<position name="{name}_hip_act" joint="{name}_hip_joint" kp="18" '
            f'ctrlrange="-1.1 1.1" ctrllimited="true" forcerange="-8 8" forcelimited="true"/>'
        )
        actuators.append(
            f'<position name="{name}_knee_act" joint="{name}_knee_joint" kp="22" '
            f'ctrlrange="-1.8 0.2" ctrllimited="true" forcerange="-8 8" forcelimited="true"/>'
        )
        sensors.append(f'<touch name="{name}_touch" site="{name}_foot_site"/>')

    return textwrap.dedent(f"""\
        <mujoco model="quadruped">
          <option timestep="0.001" gravity="0 0 -9.81"/>
          <worldbody>
            <geom name="ground" type="plane" size="6 6 0.1" friction="1 0.01 0.001"/>
            <body name="torso" pos="0 0 0.40">
              <freejoint name="root"/>
              <geom name="torso_shell" type="ellipsoid" size="0.24 0.12 0.08" mass="3.2"/>
              {''.join(bodies)}
            </body>
            <camera name="chase" mode="track" target="torso" pos="1.4 -1.8 0.9" xyaxes="1 0 0 0 0.45 1" fovy="50"/>
            <camera name="overview" pos="2.5 -2.5 1.8" xyaxes="1 0 0 0 0.5 1"/>
          </worldbody>
          <actuator>{''.join(actuators)}</actuator>
          <sensor>
            {''.join(sensors)}
            <framepos name="torso_position" objtype="body" objname="torso"/>
          </sensor>
        </mujoco>
        """)


def _finger_world_xml():
    return textwrap.dedent("""\
        <mujoco model="tendon_finger">
          <compiler angle="radian" meshdir="assets" texturedir="assets" assetdir="assets"/>
          <option timestep="0.001" gravity="0 0 -9.81"/>
          <asset>
            <mesh name="cam_plate" file="cam_plate.stl" scale="0.6 0.6 0.6"/>
            <mesh name="wedge" file="wedge.obj" scale="0.35 0.35 0.35"/>
            <hfield name="terrain" file="terrain.png" size="1.8 1.8 0.30 0.04"/>
            <texture name="grid" type="2d" file="grid.png"/>
            <material name="grid_mat" texture="grid" rgba="0.8 0.9 1 1"/>
          </asset>
          <worldbody>
            <geom name="terrain_geom" type="hfield" hfield="terrain" pos="0 0 0" rgba="0.45 0.55 0.35 1"/>
            <body name="base" pos="0 0 1.0">
              <geom name="base_plate" type="box" size="0.16 0.05 0.02" mass="0.8" material="grid_mat"/>
              <geom name="cam_visual" type="mesh" mesh="cam_plate" pos="0.02 0 0.07" mass="0.15"
                    material="grid_mat" contype="0" conaffinity="0" group="1"/>
              <body name="proximal" pos="0.06 0 0.09">
                <joint name="mcp" type="hinge" axis="0 1 0" range="-0.2 1.4" limited="true" damping="0.01"/>
                <geom name="proximal_link" type="capsule" fromto="0 0 0 0 0 0.16" size="0.018" mass="0.12"/>
                <site name="proximal_anchor" pos="0 0 0.14" size="0.008"/>
                <body name="distal" pos="0 0 0.16">
                  <joint name="pip" type="hinge" axis="0 1 0" range="-0.1 1.6" limited="true" damping="0.01"/>
                  <geom name="distal_link" type="capsule" fromto="0 0 0 0 0 0.13" size="0.015" mass="0.08"/>
                  <geom name="wedge_tip" type="mesh" mesh="wedge" pos="0 0 0.14" mass="0.03"/>
                  <site name="distal_anchor" pos="0 0 0.12" size="0.008"/>
                </body>
              </body>
              <include file="parts/extra_finger.xml"/>
            </body>
            <camera name="tool" mode="track" target="distal" pos="0.5 -0.55 1.25" xyaxes="1 0 0 0 0.6 1" fovy="45"/>
          </worldbody>
          <tendon>
            <fixed name="cable">
              <joint joint="mcp" coef="1"/>
              <joint joint="pip" coef="1"/>
            </fixed>
          </tendon>
          <actuator>
            <motor name="cable_motor" tendon="cable" ctrlrange="-4 4" ctrllimited="true" forcerange="-6 6" forcelimited="true"/>
            <position name="mcp_hold" joint="mcp" kp="3" ctrlrange="-0.2 1.4" ctrllimited="true"/>
          </actuator>
          <sensor>
            <tendonpos name="cable_length" tendon="cable"/>
            <jointpos name="mcp_angle" joint="mcp"/>
          </sensor>
        </mujoco>
        """)


def _sunk_sphere_xml():
    return textwrap.dedent("""\
        <mujoco model="penetration_probe">
          <worldbody>
            <geom name="floor" type="plane" size="2 2 0.1"/>
            <body name="sunk" pos="0 0 0.06">
              <freejoint name="sunk_free"/>
              <geom name="sunk_ball" type="sphere" size="0.1" mass="0.5"/>
            </body>
          </worldbody>
        </mujoco>
        """)


def _build_fixtures(root: Path):
    (root / "assets").mkdir(parents=True)
    (root / "parts").mkdir(parents=True)
    _write_stl(root / "assets" / "cam_plate.stl", (0, 0, 0), (1, 0.6, 0.18))
    _write(root / "assets" / "wedge.obj", textwrap.dedent("""\
        o wedge
        v 0 0 0
        v 1 0 0
        v 0 1 0
        v 0 0 1
        f 1 2 3
        f 1 2 4
        f 2 3 4
        f 3 1 4
        """))
    _write_png(root / "assets" / "terrain.png", 5, 5)
    _write_png(root / "assets" / "grid.png", 8, 8, rgb=True)
    _write(root / "parts" / "extra_finger.xml", textwrap.dedent("""\
        <mujocoinclude>
          <body name="thumb" pos="-0.06 0 0.09">
            <joint name="thumb_joint" type="hinge" axis="0 1 0" range="-0.6 0.6" limited="true"/>
            <geom name="thumb_link" type="capsule" fromto="0 0 0 0 0 0.10" size="0.014" mass="0.06"/>
            <site name="thumb_anchor" pos="0 0 0.09" size="0.007"/>
          </body>
        </mujocoinclude>
        """))
    _write(root / "cart_pole.xml", _cart_pole_xml())
    _write(root / "quadruped.xml", _quadruped_xml())
    _write(root / "finger_world.xml", _finger_world_xml())
    _write(root / "sunk_sphere.xml", _sunk_sphere_xml())


def _parse_mesh(blob, record):
    vertex_count = record["vertexCount"]
    triangle_count = record["triangleCount"]
    offset = record["byteOffset"]
    vertices = np.frombuffer(blob, dtype="<f4", count=vertex_count * 3,
                             offset=offset).reshape(vertex_count, 3)
    normals = np.frombuffer(blob, dtype="<f4", count=vertex_count * 3,
                            offset=offset + 12 * vertex_count).reshape(vertex_count, 3)
    faces = np.frombuffer(blob, dtype="<u4", count=triangle_count * 3,
                          offset=offset + 24 * vertex_count).reshape(triangle_count, 3)
    return vertices, normals, faces


class PathGuardTests(unittest.TestCase):
    def setUp(self):
        self.workspace = Path(tempfile.mkdtemp(prefix="guard-", dir=str(SCRATCH_ROOT)))
        (self.workspace / "assets").mkdir()
        _write_stl(self.workspace / "assets" / "box.stl", (0, 0, 0), (1, 1, 1))

    def tearDown(self):
        _remove_tree(self.workspace)

    def _guard(self, xml, name="model.xml", **kwargs):
        _write(self.workspace / name, xml)
        return path_guard.guard_mjcf(workspace_dir=str(self.workspace), mjcf_path=name, **kwargs)

    def assert_error(self, result, code):
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["error"]["code"], code, result["error"])

    def test_accepts_nested_assets_and_include(self):
        (self.workspace / "assets" / "sub").mkdir()
        _write_stl(self.workspace / "assets" / "sub" / "box.stl", (0, 0, 0), (1, 1, 1))
        (self.workspace / "parts").mkdir()
        _write(self.workspace / "parts" / "limb.xml", textwrap.dedent("""\
            <mujocoinclude>
              <body name="limb">
                <joint name="limb_joint" type="hinge" axis="0 1 0"/>
                <geom name="limb_geom" type="sphere" size="0.05"/>
              </body>
            </mujocoinclude>
            """))
        result = self._guard(textwrap.dedent("""\
            <mujoco model="valid">
              <compiler meshdir="assets" assetdir="assets"/>
              <asset><mesh name="box" file="sub/box.stl"/></asset>
              <worldbody>
                <geom type="mesh" mesh="box"/>
                <include file="parts/limb.xml"/>
              </worldbody>
            </mujoco>
            """))
        self.assertTrue(result["ok"], result)
        self.assertEqual([asset["path"] for asset in result["assets"]], ["assets/sub/box.stl"])
        self.assertEqual([item["path"] for item in result["includes"]], ["parts/limb.xml"])
        self.assertNotIn("meshdir", result["xml"])
        self.assertNotIn("<include", result["xml"])
        self.assertIn('name="limb"', result["xml"])

    def test_accepts_declared_asset_dir(self):
        shared = self.workspace / "shared"
        shared.mkdir()
        _write_stl(shared / "box.stl", (0, 0, 0), (1, 1, 1))
        result = self._guard(textwrap.dedent("""\
            <mujoco model="asset_dir">
              <asset><mesh name="box" file="box.stl"/></asset>
              <worldbody><geom type="mesh" mesh="box"/></worldbody>
            </mujoco>
            """), asset_dirs=["shared"])
        self.assertTrue(result["ok"], result)
        self.assertEqual([asset["path"] for asset in result["assets"]], ["shared/box.stl"])

    def test_expands_nested_include(self):
        (self.workspace / "parts").mkdir()
        _write(self.workspace / "parts" / "inner.xml", textwrap.dedent("""\
            <mujocoinclude>
              <body name="inner"><geom name="inner_geom" type="sphere" size="0.04"/></body>
            </mujocoinclude>
            """))
        _write(self.workspace / "parts" / "outer.xml", textwrap.dedent("""\
            <mujocoinclude><include file="inner.xml"/></mujocoinclude>
            """))
        result = self._guard(textwrap.dedent("""\
            <mujoco model="nested">
              <worldbody><include file="parts/outer.xml"/></worldbody>
            </mujoco>
            """))
        self.assertTrue(result["ok"], result)
        self.assertIn('name="inner"', result["xml"])
        self.assertEqual([item["path"] for item in result["includes"]],
                         ["parts/outer.xml", "parts/inner.xml"])

    def test_rejects_plugin_attribute(self):
        self.assert_error(
            self._guard('<mujoco model="x"><worldbody><geom name="g" size="0.1" '
                        'plugin="evil.engine"/></worldbody></mujoco>'),
            "plugin_not_allowed",
        )

    def test_rejects_parent_traversal(self):
        result = self._guard(
            '<mujoco model="x"><asset><mesh name="m" file="../../evil.stl"/></asset>'
            '<worldbody/></mujoco>'
        )
        self.assert_error(result, "path_parent_traversal")

    def test_rejects_traversal_in_every_file_attribute(self):
        cases = [
            ('<mujoco model="x"><asset><texture name="t" type="2d" '
             'file="../../evil.png"/></asset><worldbody/></mujoco>'),
            ('<mujoco model="x"><asset><hfield name="h" file="../../evil.png" '
             'size="1 1 1 0"/></asset><worldbody/></mujoco>'),
            ('<mujoco model="x"><asset><skin name="s" file="../../evil.bin"/>'
             '</asset><worldbody/></mujoco>'),
        ]
        for xml in cases:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), "path_parent_traversal")

    def test_rejects_absolute_asset_paths(self):
        cases = [
            ('<mujoco model="x"><asset><texture name="t" type="2d" '
             'file="C:/Windows/evil.png"/></asset><worldbody/></mujoco>', "path_drive"),
            ('<mujoco model="x"><asset><hfield name="h" file="/etc/evil.png" '
             'size="1 1 1 0"/></asset><worldbody/></mujoco>', "path_absolute"),
            ('<mujoco model="x"><asset><skin name="s" file="\\\\server\\share\\evil.bin"/>'
             '</asset><worldbody/></mujoco>', "path_unc"),
        ]
        for xml, code in cases:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), code)

    def test_rejects_compiler_directory_escape(self):
        cases = [
            ('<mujoco model="x"><compiler meshdir="../assets"/><worldbody/>'
             '</mujoco>', "path_parent_traversal"),
            ('<mujoco model="x"><compiler texturedir="C:/textures"/><worldbody/>'
             '</mujoco>', "path_drive"),
            ('<mujoco model="x"><compiler assetdir="/assets"/><worldbody/>'
             '</mujoco>', "path_absolute"),
        ]
        for xml, code in cases:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), code)

    def test_rejects_external_model_assets_and_deformables(self):
        cases = [
            ('<mujoco model="x"><asset><model name="sub" file="sub.xml"/></asset>'
             '<worldbody/></mujoco>', "model_asset_unsupported"),
            ('<mujoco model="x"><worldbody><flexcomp name="f" type="mesh" '
             'file="../../evil.msh"/></worldbody></mujoco>',
             "deformable_unsupported"),
            ('<mujoco model="x"><deformable><flex name="f"><flexvert/></flex>'
             '</deformable><worldbody/></mujoco>', "deformable_unsupported"),
        ]
        for xml, code in cases:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), code)

    def test_rejects_include_symlink_escape(self):
        outside = Path(tempfile.mkdtemp(prefix="outside-include-", dir=str(SCRATCH_ROOT)))
        try:
            _write(outside / "evil.xml", "<mujocoinclude><body name='evil'/></mujocoinclude>")
            link = self.workspace / "parts" / "jump"
            link.parent.mkdir(parents=True, exist_ok=True)
            if os.name == "nt":
                created = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                    capture_output=True, text=True,
                )
            else:
                os.symlink(outside, link, target_is_directory=True)
                created = type("Result", (), {"returncode": 0})()
            if created.returncode != 0:
                self.skipTest("the host cannot create a directory link")

            result = self._guard(
                '<mujoco model="x"><include file="parts/jump/evil.xml"/>'
                '<worldbody/></mujoco>'
            )
            self.assert_error(result, "path_symlink_escape")
        finally:
            _remove_tree(outside)

    def test_rejects_include_traversal(self):
        result = self._guard(
            '<mujoco model="x"><include file="parts/../../evil.xml"/><worldbody/></mujoco>'
        )
        self.assert_error(result, "path_parent_traversal")

    def test_rejects_drive_absolute_and_unc(self):
        for raw, code in [
            ("C:/Windows/win.ini", "path_drive"),
            ("C:relative.stl", "path_drive"),
            ("/etc/passwd", "path_absolute"),
            ("\\\\server\\share\\part.stl", "path_unc"),
        ]:
            with self.subTest(raw=raw):
                result = self._guard(
                    f'<mujoco model="x"><asset><mesh name="m" file="{raw}"/></asset>'
                    '<worldbody/></mujoco>'
                )
                self.assert_error(result, code)

    @unittest.skipUnless(os.name == "nt", "NTFS alternate streams are Windows-specific")
    def test_rejects_ads_and_reserved_device_names(self):
        for raw, code in [
            ("assets/box.stl:stream", "path_ads"),
            ("assets/CON.stl", "path_reserved_name"),
            ("assets/LPT1", "path_reserved_name"),
        ]:
            with self.subTest(raw=raw):
                result = self._guard(
                    f'<mujoco model="x"><asset><mesh name="m" file="{raw}"/></asset>'
                    '<worldbody/></mujoco>'
                )
                self.assert_error(result, code)

    def test_rejects_symlink_or_junction_escape(self):
        outside = Path(tempfile.mkdtemp(prefix="outside-", dir=str(SCRATCH_ROOT)))
        try:
            _write_stl(outside / "evil.stl", (0, 0, 0), (1, 1, 1))
            link = self.workspace / "assets" / "jump"
            if os.name == "nt":
                created = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(link), str(outside)],
                    capture_output=True, text=True,
                )
            else:
                os.symlink(outside, link, target_is_directory=True)
                created = type("Result", (), {"returncode": 0})()
            if created.returncode != 0:
                self.skipTest("the host cannot create a directory link")

            result = self._guard(textwrap.dedent("""\
                <mujoco model="x">
                  <compiler meshdir="assets"/>
                  <asset><mesh name="m" file="jump/evil.stl"/></asset>
                  <worldbody/>
                </mujoco>
                """))
            self.assert_error(result, "path_symlink_escape")
        finally:
            _remove_tree(outside)

    def test_rejects_external_plugin(self):
        for xml in [
            '<mujoco model="x"><extension><plugin plugin="mujoco.elasticity.cable"/>'
            '</extension><worldbody/></mujoco>',
            '<mujoco model="x"><worldbody><plugin plugin="custom.engine"/></worldbody></mujoco>',
        ]:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), "plugin_not_allowed")

    def test_rejects_invalid_xml_and_doctype(self):
        self.assert_error(self._guard('<mujoco model="x"><worldbody>'), "xml_invalid")
        self.assert_error(
            self._guard('<!DOCTYPE mujoco SYSTEM "evil.dtd"><mujoco model="x"><worldbody/>'
                        '</mujoco>'),
            "xml_forbidden_doctype",
        )

    def test_rejects_nan_and_numeric_overflow(self):
        for size in ("nan 1 1", "1e999 1 1"):
            with self.subTest(size=size):
                self.assert_error(
                    self._guard(f'<mujoco model="x"><worldbody><geom size="{size}"/>'
                                '</worldbody></mujoco>'),
                    "non_finite_number",
                )
        for direction in ("nan 0 -1", "0 1e999 -1"):
            with self.subTest(direction=direction):
                self.assert_error(
                    self._guard(f'<mujoco model="x"><worldbody><light name="l" '
                                f'dir="{direction}"/></worldbody></mujoco>'),
                    "non_finite_number",
                )
        cases = (
            '<mujoco model="x"><visual><rgba camera="nan 1 1 1"/></visual></mujoco>',
            '<mujoco model="x"><visual><scale camera="1e999"/></visual></mujoco>',
            '<mujoco model="x"><default><joint ref="nan"/></default></mujoco>',
        )
        for xml in cases:
            with self.subTest(xml=xml):
                self.assert_error(self._guard(xml), "non_finite_number")

    def test_accepts_nan_like_object_names(self):
        result = self._guard(
            '<mujoco model="names"><worldbody><body name="nan">'
            '<geom name="inf" type="sphere" size="0.1"/></body></worldbody></mujoco>'
        )
        self.assertTrue(result["ok"], result)

    def test_rejects_include_cycle_and_wrong_root(self):
        _write(self.workspace / "a.xml", '<mujocoinclude><include file="b.xml"/></mujocoinclude>')
        _write(self.workspace / "b.xml", '<mujocoinclude><include file="a.xml"/></mujocoinclude>')
        self.assert_error(
            self._guard('<mujoco model="x"><include file="a.xml"/><worldbody/></mujoco>'),
            "include_cycle",
        )
        _write(self.workspace / "bad.xml", '<mujoco model="bad"><worldbody/></mujoco>')
        self.assert_error(
            self._guard('<mujoco model="x"><include file="bad.xml"/><worldbody/></mujoco>'),
            "include_root_invalid",
        )

    def test_rejects_missing_asset_and_model_attach(self):
        self.assert_error(
            self._guard('<mujoco model="x"><asset><mesh name="m" file="assets/nope.stl"/>'
                        '</asset><worldbody/></mujoco>'),
            "asset_missing",
        )
        self.assert_error(
            self._guard('<mujoco model="x"><worldbody><attach model="other.xml"/>'
                        '</worldbody></mujoco>'),
            "model_attach_unsupported",
        )

    def test_rejects_input_conflict_and_absolute_model_path(self):
        _write(self.workspace / "model.xml", '<mujoco model="x"><worldbody/></mujoco>')
        self.assert_error(
            path_guard.guard_mjcf(
                workspace_dir=str(self.workspace), mjcf_path="model.xml",
                mjcf_xml='<mujoco model="x"><worldbody/></mujoco>',
            ),
            "input_conflict",
        )
        self.assert_error(
            path_guard.guard_mjcf(
                workspace_dir=str(self.workspace),
                mjcf_path=str(self.workspace / "model.xml"),
            ),
            "path_drive" if os.name == "nt" else "path_absolute",
        )

    def test_strippath_does_not_bypass_traversal(self):
        result = self._guard(
            '<mujoco model="x"><compiler strippath="true"/>'
            '<asset><mesh name="m" file="../../evil.stl"/></asset><worldbody/></mujoco>'
        )
        self.assert_error(result, "path_parent_traversal")


class WorldCompilerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixtures = Path(tempfile.mkdtemp(prefix="fixtures-", dir=str(SCRATCH_ROOT)))
        _build_fixtures(cls.fixtures)

    @classmethod
    def tearDownClass(cls):
        _remove_tree(cls.fixtures)

    def compile(self, name, **kwargs):
        return world_compiler.compile_world(
            workspace_dir=str(self.fixtures), mjcf_path=name, **kwargs
        )

    def assert_error(self, result, code):
        self.assertFalse(result["ok"], result)
        self.assertEqual(result["error"]["code"], code, result["error"])

    def test_cart_pole_scene_and_report(self):
        result = self.compile("cart_pole.xml")
        self.assertTrue(result["ok"], result)
        scene = result["scene"]
        report = result["report"]

        self.assertEqual(scene["schema"], "trylo-embodiment-scene/1")
        self.assertEqual(scene["worldId"], result["worldId"])
        self.assertEqual(scene["mjcfSha256"], result["mjcfSha256"])
        self.assertRegex(result["worldId"], r"^[0-9a-f]{20}$")
        self.assertEqual(Path(result["scenePath"]).parent, Path(result["worldDir"]))
        self.assertEqual(Path(result["worldDir"]).parent,
                         self.fixtures / ".trylo" / "out" / "embodiment" / "worlds")

        self.assertEqual([body["name"] for body in scene["bodies"]], ["world", "cart", "pole"])
        self.assertEqual([body["parentId"] for body in scene["bodies"]], [-1, 0, 1])
        self.assertTrue(scene["bodies"][0]["isStatic"])
        self.assertFalse(scene["bodies"][2]["isStatic"])

        self.assertEqual({geom["type"] for geom in scene["geoms"]},
                         {"plane", "box", "capsule", "sphere"})
        self.assertEqual([joint["type"] for joint in scene["joints"]], ["slide", "hinge"])
        self.assertEqual([joint["qposAdr"] for joint in scene["joints"]], [0, 1])
        self.assertEqual(scene["joints"][0]["range"], [-1.5, 1.5])
        self.assertEqual(scene["joints"][0]["axis"], [1.0, 0.0, 0.0])

        self.assertEqual([actuator["name"] for actuator in scene["actuators"]],
                         ["rail_drive", "pivot_drive"])
        self.assertEqual(scene["actuators"][0]["jointName"], "rail")
        self.assertEqual(scene["actuators"][0]["ctrlRange"], [-20.0, 20.0])
        self.assertEqual([sensor["type"] for sensor in scene["sensors"]],
                         ["jointpos", "jointvel"])
        self.assertEqual([sensor["dim"] for sensor in scene["sensors"]], [1, 1])
        self.assertEqual(scene["cameras"][0]["name"], "side_view")
        self.assertEqual(scene["cameras"][0]["fovyDeg"], 42.0)
        self.assertEqual(scene["tendons"], [])
        self.assertEqual(scene["meshes"], {})

        self.assertAlmostEqual(report["total_mass_kg"], 1.43, places=9)
        self.assertEqual(report["initial_penetrations"], [])
        self.assertEqual(report["counts"]["joints"], 2)
        self.assertEqual(report["counts"]["actuators"], 2)
        bounds = scene["world"]["boundsMeters"]
        self.assertAlmostEqual(bounds["min"][0], -0.12, places=6)
        self.assertAlmostEqual(bounds["max"][0], 0.12, places=6)
        self.assertAlmostEqual(bounds["min"][2], 0.06, places=6)
        self.assertAlmostEqual(bounds["max"][2], 0.81, places=6)

    def test_quadruped_scene_and_report(self):
        result = self.compile("quadruped.xml")
        self.assertTrue(result["ok"], result)
        scene = result["scene"]
        report = result["report"]

        self.assertEqual(len(scene["bodies"]), 10)
        self.assertEqual(len(scene["joints"]), 9)
        self.assertEqual(scene["joints"][0]["type"], "free")
        self.assertEqual(scene["joints"][0]["qposDim"], 7)
        self.assertEqual(sum(1 for joint in scene["joints"] if joint["type"] == "hinge"), 8)
        self.assertEqual(scene["joints"][1]["type"], "hinge")
        self.assertEqual(scene["joints"][1]["qposAdr"], 7)
        self.assertEqual(len(scene["actuators"]), 8)
        self.assertTrue(all(actuator.get("jointName") for actuator in scene["actuators"]))
        self.assertEqual([sensor["type"] for sensor in scene["sensors"]],
                         ["touch", "touch", "touch", "touch", "framepos"])
        self.assertEqual(scene["sensors"][-1]["dim"], 3)
        self.assertEqual({camera["mode"] for camera in scene["cameras"]}, {"track", "fixed"})
        self.assertEqual({geom["type"] for geom in scene["geoms"]},
                         {"plane", "ellipsoid", "cylinder", "capsule", "sphere"})
        self.assertAlmostEqual(report["total_mass_kg"], 5.2, places=9)
        self.assertEqual(report["initial_penetrations"], [])

        bounds = scene["world"]["boundsMeters"]
        self.assertAlmostEqual(bounds["min"][0], -0.24, places=6)
        self.assertAlmostEqual(bounds["max"][0], 0.24, places=6)
        self.assertAlmostEqual(bounds["min"][2], 0.01, places=6)
        self.assertAlmostEqual(bounds["max"][2], 0.48, places=6)

    def test_tendon_mesh_scene_and_report(self):
        result = self.compile("finger_world.xml")
        self.assertTrue(result["ok"], result)
        scene = result["scene"]
        report = result["report"]

        self.assertEqual([body["name"] for body in scene["bodies"]],
                         ["world", "base", "proximal", "distal", "thumb"])
        base = next(body for body in scene["bodies"] if body["name"] == "base")
        self.assertTrue(base["isStatic"])
        self.assertIn("cam_plate", scene["meshes"])
        self.assertIn("wedge", scene["meshes"])
        self.assertEqual(len(scene["tendons"]), 1)
        self.assertEqual(scene["tendons"][0]["name"], "cable")
        self.assertGreater(scene["tendons"][0]["widthM"], 0)
        self.assertEqual([asset["role"] for asset in report["assets"]],
                         ["mesh", "mesh", "hfield", "texture"])
        self.assertEqual([item["path"] for item in report["includes"]],
                         ["parts/extra_finger.xml"])
        self.assertEqual(report["actuators"][0]["trn_type"], "tendon")
        self.assertEqual(report["actuators"][0]["target_name"], "cable")
        self.assertNotIn("jointName", scene["actuators"][0])
        self.assertEqual(scene["actuators"][0]["forceRange"], [-6.0, 6.0])
        self.assertEqual([sensor["type"] for sensor in scene["sensors"]],
                         ["tendonpos", "jointpos"])
        self.assertEqual(scene["cameras"][0]["mode"], "track")

        hfield_geom = next(geom for geom in scene["geoms"] if geom["type"] == "hfield")
        self.assertEqual(hfield_geom["size"], [1.8, 1.8, 0.3])
        visual = next(geom for geom in scene["geoms"] if geom["name"] == "cam_visual")
        self.assertEqual(visual["role"], "visual")
        self.assertEqual(visual["meshRef"], "cam_plate")
        wedge = next(geom for geom in scene["geoms"] if geom["name"] == "wedge_tip")
        self.assertEqual(wedge["meshRef"], "wedge")
        self.assertEqual(report["initial_penetrations"], [])

        mesh_refs = {geom["meshRef"] for geom in scene["geoms"] if geom["type"] == "mesh"}
        self.assertEqual(mesh_refs, {"cam_plate", "wedge"})
        self.assertTrue(mesh_refs <= set(scene["meshes"]))

        bounds = scene["world"]["boundsMeters"]
        self.assertAlmostEqual(bounds["min"][0], -1.8, places=6)
        self.assertAlmostEqual(bounds["max"][0], 1.8, places=6)
        self.assertGreater(bounds["max"][2], 1.5)

    def test_all_eight_geom_types_are_exported(self):
        union = set()
        for name in ("cart_pole.xml", "quadruped.xml", "finger_world.xml"):
            result = self.compile(name)
            self.assertTrue(result["ok"], result)
            union.update(geom["type"] for geom in result["scene"]["geoms"])
        self.assertEqual(
            union,
            {"plane", "box", "sphere", "capsule", "cylinder", "ellipsoid", "mesh", "hfield"},
        )

    def test_initial_penetration_report(self):
        result = self.compile("sunk_sphere.xml")
        self.assertTrue(result["ok"], result)
        contacts = result["report"]["initial_penetrations"]
        self.assertEqual(len(contacts), 1, contacts)
        contact = contacts[0]
        self.assertGreater(contact["depth_m"], 0.03)
        self.assertEqual({contact["geom1_name"], contact["geom2_name"]}, {"floor", "sunk_ball"})
        self.assertEqual(len(contact["pos"]), 3)
        self.assertEqual(len(contact["normal"]), 3)
        warnings = result["report"]["physics_warnings"]
        self.assertTrue(any(item["code"] == "initial_penetration" for item in warnings), warnings)

    def test_overrides_and_content_addressing(self):
        base = self.compile("quadruped.xml")
        self.assertTrue(base["ok"], base)
        scaled = self.compile(
            "quadruped.xml",
            overrides={
                "gravity": [0, 0, -3.7],
                "timestep_s": 0.0005,
                "body_mass_scale": {"torso": 2.0},
                "geom_friction_scale": {"fl_foot": 0.5},
            },
        )
        self.assertTrue(scaled["ok"], scaled)
        self.assertNotEqual(base["worldId"], scaled["worldId"])
        self.assertEqual(scaled["scene"]["world"]["gravity"], [0.0, 0.0, -3.7])
        self.assertEqual(scaled["scene"]["world"]["timestepS"], 0.0005)
        torso = next(body for body in scaled["scene"]["bodies"] if body["name"] == "torso")
        self.assertEqual(torso["massKg"], 6.4)
        self.assertAlmostEqual(scaled["report"]["total_mass_kg"], 8.4, places=9)
        foot = next(geom for geom in scaled["report"]["geoms"] if geom["name"] == "fl_foot")
        self.assertEqual(foot["friction"], [0.7, 0.01, 0.001])
        self.assertEqual(scaled["report"]["overrides"]["body_mass_scale"], {"torso": 2.0})

        self.assert_error(self.compile("quadruped.xml", overrides={"unknown": 1}),
                          "override_unknown_key")
        self.assert_error(self.compile("quadruped.xml", overrides={"timestep_s": 0}),
                          "override_invalid")
        self.assert_error(self.compile("quadruped.xml", overrides={"body_mass_scale": {"nope": 2}}),
                          "override_target_unknown")
        self.assert_error(self.compile("quadruped.xml", overrides={"geom_friction_scale": {"nope": 2}}),
                          "override_target_unknown")

    def test_deterministic_scene_and_mesh_bytes(self):
        first = self.compile("finger_world.xml")
        second = self.compile("finger_world.xml")
        self.assertTrue(first["ok"] and second["ok"], second)
        self.assertEqual(first["worldId"], second["worldId"])
        self.assertEqual(first["sceneSha256"], second["sceneSha256"])
        self.assertEqual(first["meshesSha256"], second["meshesSha256"])
        self.assertEqual(first["scene"], second["scene"])

    def test_scene_matches_frozen_contract_keys(self):
        result = self.compile("finger_world.xml")
        self.assertTrue(result["ok"], result)
        scene = result["scene"]
        self.assertEqual(
            set(scene),
            {"schema", "worldId", "mjcfSha256", "units", "world", "bodies", "geoms",
             "meshes", "joints", "actuators", "sensors", "tendons", "cameras"},
        )
        self.assertEqual(set(scene["world"]), {"gravity", "timestepS", "boundsMeters"})
        body_keys = {"id", "name", "parentId", "massKg", "isStatic"}
        for body in scene["bodies"]:
            self.assertEqual(set(body), body_keys)
        geom_keys = {"id", "name", "bodyId", "type", "size", "localPos",
                     "localQuatWxyz", "rgba", "role", "group"}
        for geom in scene["geoms"]:
            self.assertTrue(geom_keys <= set(geom))
            self.assertTrue(set(geom) <= geom_keys | {"meshRef"})
        joint_keys = {"id", "name", "bodyId", "type", "axis", "qposAdr", "qposDim"}
        for joint in scene["joints"]:
            self.assertTrue(joint_keys <= set(joint))
            self.assertTrue(set(joint) <= joint_keys | {"range"})
        actuator_keys = {"id", "name"}
        for actuator in scene["actuators"]:
            self.assertTrue(actuator_keys <= set(actuator))
            self.assertTrue(set(actuator) <= actuator_keys | {"jointName", "ctrlRange", "forceRange"})
        for mesh in scene["meshes"].values():
            self.assertEqual(set(mesh), {"vertexCount", "triangleCount", "binaryBuffer",
                                         "byteOffset", "byteLength"})

    def test_inline_mjcf_with_declared_asset_dir(self):
        result = world_compiler.compile_world(
            workspace_dir=str(self.fixtures),
            mjcf_xml=textwrap.dedent("""\
                <mujoco model="inline_mesh">
                  <compiler meshdir="assets"/>
                  <asset><mesh name="cam_plate" file="cam_plate.stl"/></asset>
                  <worldbody><geom name="plate" type="mesh" mesh="cam_plate"/></worldbody>
                </mujoco>
                """),
            asset_dirs=["assets"],
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual([asset["path"] for asset in result["report"]["assets"]],
                         ["assets/cam_plate.stl"])
        self.assertIn("cam_plate", result["scene"]["meshes"])
        self.assertEqual(result["scene"]["geoms"][0]["meshRef"], "cam_plate")

    def test_hfield_uses_meshdir_without_assetdir(self):
        workspace = Path(tempfile.mkdtemp(prefix="meshdir-", dir=str(SCRATCH_ROOT)))
        try:
            (workspace / "assets").mkdir()
            shutil.copyfile(self.fixtures / "assets" / "terrain.png",
                            workspace / "assets" / "terrain.png")
            _write(workspace / "terrain.xml", textwrap.dedent("""\
                <mujoco model="terrain_only">
                  <compiler meshdir="assets"/>
                  <asset><hfield name="terrain" file="terrain.png"
                     size="1.8 1.8 0.30 0.04"/></asset>
                  <worldbody>
                    <geom name="terrain_geom" type="hfield" hfield="terrain"/>
                  </worldbody>
                </mujoco>
                """))
            result = world_compiler.compile_world(
                workspace_dir=str(workspace), mjcf_path="terrain.xml"
            )
            self.assertTrue(result["ok"], result)
            self.assertEqual([asset["path"] for asset in result["report"]["assets"]],
                             ["assets/terrain.png"])
            self.assertEqual(result["scene"]["geoms"][0]["type"], "hfield")
        finally:
            _remove_tree(workspace)

    def test_external_model_asset_and_deformable_are_rejected_before_engine(self):
        root = Path(tempfile.mkdtemp(prefix="external-model-", dir=str(SCRATCH_ROOT)))
        workspace = root / "workspace"
        outside = root / "outside"
        workspace.mkdir()
        outside.mkdir()
        _write(outside / "sub.xml", '<mujoco model="sub"><worldbody/></mujoco>')
        cases = [
            ('<mujoco model="x"><asset><model name="sub" file="../outside/sub.xml"/>'
             '</asset><worldbody/></mujoco>', "model_asset_unsupported"),
            ('<mujoco model="x"><worldbody><flexcomp name="f" type="mesh" '
             'file="../outside/sub.xml"/></worldbody></mujoco>',
             "deformable_unsupported"),
        ]
        try:
            for xml, code in cases:
                with self.subTest(code=code):
                    result = world_compiler.compile_world(
                        workspace_dir=str(workspace), mjcf_xml=xml
                    )
                    self.assert_error(result, code)
                    self.assertFalse((workspace / ".trylo").exists())
        finally:
            _remove_tree(root)

    def test_unknown_override_key_type_is_structured(self):
        result = self.compile("cart_pole.xml", overrides={1: 2})
        self.assert_error(result, "override_invalid")
        self.assertIn("keys", result["error"]["detail"])

    def test_output_write_failure_is_structured(self):
        original = world_compiler._atomic_write

        def fail(path, data):
            raise OSError(13, "denied by test")

        world_compiler._atomic_write = fail
        try:
            result = self.compile("cart_pole.xml")
        finally:
            world_compiler._atomic_write = original
        self.assert_error(result, "output_write_failed")

    def test_failed_scene_write_leaves_no_scene_file(self):
        workspace = Path(tempfile.mkdtemp(prefix="write-order-", dir=str(SCRATCH_ROOT)))
        shutil.copyfile(self.fixtures / "cart_pole.xml", workspace / "cart_pole.xml")
        original = world_compiler._atomic_write

        def fail_scene(path, data):
            if str(path).endswith("scene.v1.json"):
                raise OSError(13, "scene denied by test")
            original(path, data)

        world_compiler._atomic_write = fail_scene
        try:
            result = world_compiler.compile_world(
                workspace_dir=str(workspace), mjcf_path="cart_pole.xml"
            )
        finally:
            world_compiler._atomic_write = original
            try:
                self.assert_error(result, "output_write_failed")
                self.assertEqual(list((workspace / ".trylo").rglob("scene.v1.json")), [])
            finally:
                _remove_tree(workspace)

    def test_plugin_is_rejected_before_engine(self):
        workspace = Path(tempfile.mkdtemp(prefix="plugin-", dir=str(SCRATCH_ROOT)))
        try:
            _write(workspace / "plugin.xml", textwrap.dedent("""\
                <mujoco model="plugin">
                  <extension><plugin plugin="custom.engine"/></extension>
                  <worldbody/>
                </mujoco>
                """))
            result = world_compiler.compile_world(
                workspace_dir=str(workspace), mjcf_path="plugin.xml"
            )
            self.assert_error(result, "plugin_not_allowed")
            self.assertFalse((workspace / ".trylo").exists())
        finally:
            _remove_tree(workspace)

    def test_compile_rejects_adversarial_inputs_before_engine(self):
        cases = [
            ('<mujoco model="x"><asset><mesh name="m" file="../evil.stl"/>'
             '</asset><worldbody/></mujoco>', "path_parent_traversal"),
            ('<mujoco model="x"><worldbody><geom size="nan 1 1"/>'
             '</worldbody></mujoco>', "non_finite_number"),
            ('<mujoco model="x"><worldbody>', "xml_invalid"),
            ('<mujoco model="x"><extension><plugin plugin="custom.engine"/>'
             '</extension><worldbody/></mujoco>', "plugin_not_allowed"),
        ]
        for xml, code in cases:
            workspace = Path(tempfile.mkdtemp(prefix="compile-guard-", dir=str(SCRATCH_ROOT)))
            try:
                result = world_compiler.compile_world(
                    workspace_dir=str(workspace), mjcf_xml=xml,
                )
                self.assert_error(result, code)
                self.assertFalse((workspace / ".trylo").exists())
            finally:
                _remove_tree(workspace)

    def test_physics_warnings_for_static_and_unactuated_worlds(self):
        static = world_compiler.compile_world(
            workspace_dir=str(self.fixtures),
            mjcf_xml='<mujoco model="static"><worldbody>'
                     '<geom name="ball" type="sphere" size="0.1"/>'
                     '</worldbody></mujoco>',
        )
        self.assertTrue(static["ok"], static)
        self.assertIn("static_world", {item["code"] for item in static["report"]["physics_warnings"]})

        unactuated = world_compiler.compile_world(
            workspace_dir=str(self.fixtures),
            mjcf_xml='<mujoco model="unactuated"><worldbody>'
                     '<body name="free_body" pos="0 0 1"><freejoint/>'
                     '<geom name="ball" type="sphere" size="0.1" mass="0.5"/>'
                     '</body></worldbody></mujoco>',
        )
        self.assertTrue(unactuated["ok"], unactuated)
        self.assertIn("unactuated_model",
                      {item["code"] for item in unactuated["report"]["physics_warnings"]})

    def test_mesh_binary_layout(self):
        result = self.compile("finger_world.xml")
        self.assertTrue(result["ok"], result)
        blob = Path(result["meshPath"]).read_bytes()
        ranges = []
        for key, record in result["scene"]["meshes"].items():
            with self.subTest(mesh=key):
                vertices, normals, faces = _parse_mesh(blob, record)
                self.assertEqual(record["binaryBuffer"], "meshes.v1.bin")
                self.assertEqual(vertices.shape, (record["vertexCount"], 3))
                self.assertEqual(faces.shape, (record["triangleCount"], 3))
                self.assertEqual(record["byteOffset"] % 4, 0)
                self.assertEqual(record["byteLength"],
                                 24 * record["vertexCount"] + 12 * record["triangleCount"])
                self.assertTrue(np.isfinite(vertices).all())
                self.assertTrue(np.isfinite(normals).all())
                self.assertGreaterEqual(int(faces.min()), 0)
                self.assertLess(int(faces.max()), record["vertexCount"])
                self.assertTrue(np.allclose(np.linalg.norm(normals, axis=1), 1.0, atol=1e-3))
                ranges.append((record["byteOffset"], record["byteOffset"] + record["byteLength"]))
        ordered = sorted(ranges)
        for previous, following in zip(ordered, ordered[1:]):
            self.assertLessEqual(previous[1], following[0])
        if ordered:
            self.assertGreaterEqual(len(blob), ordered[-1][1])

    def test_compile_failure_is_structured(self):
        workspace = Path(tempfile.mkdtemp(prefix="failure-", dir=str(SCRATCH_ROOT)))
        try:
            _write(workspace / "bad_mesh.xml", textwrap.dedent("""\
                <mujoco model="bad_mesh">
                  <worldbody><geom name="g" type="mesh" mesh="missing"/></worldbody>
                </mujoco>
                """))
            result = world_compiler.compile_world(
                workspace_dir=str(workspace), mjcf_path="bad_mesh.xml"
            )
            self.assert_error(result, "mjcf_compile_failed")
            self.assertIn("reason", result["error"]["detail"])
            self.assertFalse((workspace / ".trylo").exists())
        finally:
            _remove_tree(workspace)

    def test_engine_unavailable_is_structured(self):
        original = world_compiler._load_engine

        def unavailable():
            raise world_compiler.WorldError("engine_unavailable", "runtime missing")

        world_compiler._load_engine = unavailable
        try:
            result = self.compile("cart_pole.xml")
        finally:
            world_compiler._load_engine = original
        self.assert_error(result, "engine_unavailable")

    def test_world_id_changes_with_asset_content(self):
        other = Path(tempfile.mkdtemp(prefix="asset-change-", dir=str(SCRATCH_ROOT)))
        try:
            shutil.copytree(self.fixtures, other, dirs_exist_ok=True,
                            ignore=shutil.ignore_patterns(".trylo"))
            _write_stl(other / "assets" / "cam_plate.stl", (0, 0, 0), (1.2, 0.6, 0.18))
            first = world_compiler.compile_world(
                workspace_dir=str(self.fixtures), mjcf_path="finger_world.xml"
            )
            second = world_compiler.compile_world(
                workspace_dir=str(other), mjcf_path="finger_world.xml"
            )
            self.assertTrue(first["ok"] and second["ok"], second)
            self.assertEqual(first["mjcfSha256"], second["mjcfSha256"])
            self.assertNotEqual(first["worldId"], second["worldId"])
        finally:
            _remove_tree(other)

    def test_zero_hardcoded_task_fields(self):
        forbidden = (
            "block_mm", "tray_inner_mm", "finger_offsets_mm", "BAR_Z_MM",
            "links_mm", "bar_0", "finger_l", "finger_r", "start_mm", "target_mm",
        )
        for name in ("path_guard.py", "world_compiler.py"):
            source = (EMBODIMENT_DIR / name).read_text(encoding="utf-8")
            for token in forbidden:
                with self.subTest(file=name, token=token):
                    self.assertNotIn(token, source)

    def test_scene_file_is_valid_json_without_nan(self):
        result = self.compile("quadruped.xml")
        self.assertTrue(result["ok"], result)
        raw = Path(result["scenePath"]).read_text(encoding="utf-8")
        self.assertNotIn("NaN", raw)
        self.assertNotIn("Infinity", raw)
        loaded = json.loads(raw)
        self.assertEqual(loaded, result["scene"])
        self.assertEqual(hashlib.sha256(Path(result["scenePath"]).read_bytes()).hexdigest(),
                         result["sceneSha256"])
        self.assertEqual(hashlib.sha256(Path(result["meshPath"]).read_bytes()).hexdigest(),
                         result["meshesSha256"])


if __name__ == "__main__":
    unittest.main()
