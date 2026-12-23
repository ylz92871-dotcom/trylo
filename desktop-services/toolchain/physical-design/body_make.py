"""Compile a Cartesian gripper and a free cube to self-contained MuJoCo XML."""
from xml.etree import ElementTree as ET

from body_spec import GRAVITY
from motion import finite, vector

STEP_S = .001
FINGER_MM = (6, 16, 20)
WALL_MM = 4
Z_TRAVEL_MM = 180
PALM_BOTTOM_MM = 45
MASS_G = {"x": 200, "y": 160, "z": 200, "palm": 90, "left": 30, "right": 30}

# Slider gains in N/m and N s/m. Force limits in N, per actuator.
SLIDE = (24000, 180, 65)
JAW = (10000, 24)


def _number(value, field):
    if not finite(value):
        raise ValueError(f"invalid {field}")
    return value


def _positive(value, field):
    if _number(value, field) <= 0:
        raise ValueError(f"nonpositive {field}")
    return value


def _vector(values, length, field):
    if not vector(values, length):
        raise ValueError(f"invalid {field}")
    return values


def _vec(*values):
    return " ".join(str(v) for v in values)


def _metres(*values):
    return _vec(*(v / 1000 for v in values))


def _mass(name):
    return str(MASS_G[name] / 1000)


def _damping(name):
    # The force-limited servo loses its velocity term in saturation. A passive
    # guide damper still resists common-mode finger drift during acceleration.
    return 8 if name in ("left", "right") else 4


def _axes(body):
    topology = body["axes"]
    if topology not in ("xz", "xyz"):
        raise ValueError("invalid axes")
    rail = _number(body["rail_y_mm"], "rail_y_mm")
    if topology == "xyz" and rail != 0:
        raise ValueError("xyz requires zero rail_y_mm")
    half = _positive(body["span_mm"], "span_mm") / 2
    jaw = _positive(body["opening_mm"], "opening_mm") / 2
    force = _positive(body["grip_force_n"], "grip_force_n")
    _positive(body["pad_friction"], "pad_friction")
    axes = {"x": ((1, 0, 0), (-half, half), SLIDE)}
    if topology == "xyz":
        axes["y"] = ((0, 1, 0), (-half, half), SLIDE)
    axes.update(tool_axes(jaw, force))
    return axes


def tool_axes(jaw, force):
    axes = {"z": ((0, 0, 1), (0, Z_TRAVEL_MM), SLIDE)}
    for name, sign in (("left", -1), ("right", 1)):
        axes[name] = ((sign, 0, 0), (0, jaw), (*JAW, force))
    return axes


def describe(body: dict) -> dict:
    """Nominal assembly. Parent references are joint names, starting at world."""
    axes = _axes(body)
    joints = []
    parent = "world"
    for name, (direction, limits, (kp, kv, limit)) in axes.items():
        joints.append(dict(name=name, parent=parent, axis=list(direction),
                           range_mm=list(limits), force_limit_n=limit,
                           kp_n_per_m=kp, kv_ns_per_m=kv, damping_ns_per_m=_damping(name)))
        if name in ("x", "y", "z"):
            parent = name
    masses = {name: MASS_G[name] for name in (*axes, "palm")}
    return dict(axes=body["axes"], rail_y_mm=body["rail_y_mm"], joints=joints,
                span_mm=body["span_mm"], palm_bottom_mm=PALM_BOTTOM_MM,
                moving_mass_g=sum(masses.values()), component_mass_g=masses,
                modules=dict(horizontal_slides=1 + int("y" in axes), vertical_slides=1,
                             palm=1, finger_slides=2, pads=2),
                finger_mm=list(FINGER_MM), opening_mm=body["opening_mm"],
                pad_friction=body["pad_friction"], grip_force_n=body["grip_force_n"],
                units=dict(length="mm", force="N", mass="g", actuator_position="m", time="s"),
                assumptions=["rigid Cartesian slides with gravity compensation",
                             "ideal linear guides, no separate rods in the jaw aperture",
                             "TCP at the gripper datum, centered for symmetric fingers",
                             "independent symmetric jaw commands, per-finger force limits",
                             "Coulomb friction, free cube, no attachment"])


def _box(parent, name, position, size, color, **properties):
    """Box dimensions arrive as full widths in mm. MuJoCo uses half-widths in m."""
    return ET.SubElement(parent, "geom", name=name, type="box", pos=_metres(*position),
                         size=_metres(*(v / 2 for v in size)), rgba=color, **properties)


def _scene(worldbody, task, span):
    sx, sy = _vector(task["start_mm"], 2, "start_mm")
    tx, ty = _vector(task["target_mm"], 2, "target_mm")
    side = _positive(task["size_mm"], "size_mm")
    mass = _positive(task["mass_g"], "mass_g")
    inner = _positive(task["tray_inner_mm"], "tray_inner_mm")
    height = _positive(task["rim_mm"], "rim_mm")
    extent = max(span, abs(sx), abs(sy), abs(tx), abs(ty)) + inner + side
    _box(worldbody, "table", (0, 0, -10), (2*extent, 2*extent, 20), ".61 .58 .51 1")
    wall = WALL_MM
    for axis, label in enumerate(("x", "y")):
        for sign, suffix in ((-1, "min"), (1, "max")):
            center = [tx, ty, height / 2]
            center[axis] += sign * (inner + wall) / 2
            size = (wall, inner + 2*wall, height) if axis == 0 else (inner, wall, height)
            _box(worldbody, f"rim_{label}_{suffix}", center, size, ".23 .45 .35 1")
    block = ET.SubElement(worldbody, "body", name="block", pos=_metres(sx, sy, side/2))
    ET.SubElement(block, "freejoint", name="block")
    _box(block, "block", (0, 0, 0), (side,)*3, ".05 .32 .95 1", mass=str(mass/1000))


def _home(name, limits):
    if name == "z":
        return 140
    return limits[1] if name in ("left", "right") else 0


def _slider(parent, actuators, name, spec, position=(0, 0, 0)):
    direction, limits, (kp, kv, limit) = spec
    home = _home(name, limits)
    origin = [p + home * a for p, a in zip(position, direction)]
    part = ET.SubElement(parent, "body", name="carriage" if name == "z" else name,
                         pos=_metres(*origin), gravcomp="1")
    travel = _metres(*limits)
    ET.SubElement(part, "joint", name=name, type="slide", axis=_vec(*direction),
                  ref=_metres(home), limited="true", range=travel, damping=str(_damping(name)))
    ET.SubElement(actuators, "position", name=name, joint=name, kp=str(kp), kv=str(kv),
                  ctrllimited="true", ctrlrange=travel, forcelimited="true",
                  forcerange=_vec(-limit, limit))
    return part


def _mechanism(worldbody, actuators, body, axes, offset, friction):
    rail = (0, body["rail_y_mm"], 0)
    parent = _slider(worldbody, actuators, "x", axes["x"], rail)
    _box(parent, "x_slide", (0, 0, 395), (36, 28, 12), ".4 .46 .49 1", mass=_mass("x"))
    if "y" in axes:
        parent = _slider(parent, actuators, "y", axes["y"])
        _box(parent, "y_slide", (0, 0, 375), (28, 28, 12), ".4 .46 .49 1", mass=_mass("y"))
    mount_tool(parent, actuators, body, axes, offset, friction)


def mount_tool(parent, actuators, body, axes, offset, friction):
    carriage = _slider(parent, actuators, "z", axes["z"])
    _box(carriage, "lift", (0, 0, 118), (16, 16, 120), ".5 .56 .59 1", mass=_mass("z"))
    # Encoders observe the carriage. Only the physical tool frame is displaced.
    tool = ET.SubElement(carriage, "body", name="tool", pos=_metres(*offset), gravcomp="1")
    _box(tool, "palm", (0, 0, PALM_BOTTOM_MM + 6), (body["opening_mm"] + 24, 20, 12),
         ".22 .28 .32 1", mass=_mass("palm"))
    ET.SubElement(tool, "site", name="tcp", size=".001")
    # Higher priority selects the pad coefficient even below the cube's friction.
    for name, label, sign in (("left", "finger_l", -1), ("right", "finger_r", 1)):
        finger = _slider(tool, actuators, name, axes[name])
        _box(finger, label, (sign*FINGER_MM[0]/2, 0, 0), FINGER_MM, ".16 .18 .19 1",
             mass=_mass(name), priority="1", friction=_vec(friction, .0005, .00001))


def make_scene(task, span, name):
    root = ET.Element("mujoco", model=name)
    ET.SubElement(root, "option", timestep=str(STEP_S), gravity=_vec(0, 0, -GRAVITY),
                  integrator="implicitfast", cone="elliptic", impratio="20")
    defaults = ET.SubElement(root, "default")
    ET.SubElement(defaults, "geom", condim="4", solref=".004 1",
                  solimp=".98 .995 .001", friction=".6 .0005 .00001")
    worldbody = ET.SubElement(root, "worldbody")
    actuators = ET.SubElement(root, "actuator")
    _scene(worldbody, task, span)
    return root, worldbody, actuators


def build_xml(task: dict, body: dict, world: dict) -> str:
    """The default pose clears the table. The start key also initializes controls."""
    axes = _axes(body)
    offset = _vector(world["offset_mm"], 3, "offset_mm")
    for name in ("x", "y"):
        if name in axes and world.get("reverse_" + name):
            direction, limits, gains = axes[name]
            axes[name] = (tuple(-v for v in direction), limits, gains)
    friction = body["pad_friction"] * _positive(world["friction_scale"], "friction_scale")
    root, worldbody, actuators = make_scene(task, body["span_mm"], "cartesian_pick_place")
    _mechanism(worldbody, actuators, body, axes, offset, friction)
    home = [_home(name, spec[1]) for name, spec in axes.items()]
    ET.SubElement(ET.SubElement(root, "keyframe"), "key", name="start", ctrl=_metres(*home))
    return ET.tostring(root, encoding="unicode")
