"""Optional solid/rim audit of controlled MuJoCo poses. No XML or file input."""
from importlib.metadata import version
from math import hypot, isfinite, prod
from xml.etree import ElementTree as ET

from body_inputs import normalize
from body_make import build_xml
from body_model import EDGE_ERROR_MM, SAMPLE_MS
from motion import finite, vector


ENGINE = "manifold3d"
VERSION = "4.0.0"
MAX_SAMPLES = 1024
IDENTITY = ((1, 0, 0), (0, 1, 0), (0, 0, 1))
RIMS = ("rim_x_min", "rim_x_max", "rim_y_min", "rim_y_max")
MOVERS = ("block", "finger_l", "finger_r", "palm")
BODY_FIELDS = {"axes", "span_mm", "opening_mm", "grip_force_n", "pad_friction", "rail_y_mm"}


def _indices(frames):
    count = len(frames)
    if count <= MAX_SAMPLES:
        return range(count)

    # Preserve motion at the sensor cadence when only the final observation
    # makes the run long. The search itself stays inside the sampling budget.
    head = MAX_SAMPLES // 2
    if frames[-1].get("phase") == "observe":
        for index in range(head, MAX_SAMPLES):
            if frames[index].get("phase") == "observe":
                # Keep the first resting pose if it fits, always the last.
                head = min(index + 1, MAX_SAMPLES - 1)
                break

    # For older unlabelled captures or exceptionally long motion, retain
    # the original dense prefix and sample the tail up to the final pose.
    tail = MAX_SAMPLES - head
    return [*range(head), *(head - 1 + i * (count - head) // tail for i in range(1, tail + 1))]


def _rotation(quat):
    if not vector(quat, 4):
        raise ValueError("invalid quaternion")
    norm = hypot(*quat)
    if not isfinite(norm) or abs(norm - 1) > 1e-5:
        raise ValueError("invalid quaternion norm")
    w, x, y, z = (v / norm for v in quat)
    return ((1-2*(y*y+z*z), 2*(x*y-w*z), 2*(x*z+w*y)),
            (2*(x*y+w*z), 1-2*(x*x+z*z), 2*(y*z-w*x)),
            (2*(x*z-w*y), 2*(y*z+w*x), 1-2*(x*x+y*y)))


def _millimetres(geom, field):
    return tuple(float(n) * 1000 for n in geom.attrib[field].split())


def _volume(kernel, solid):
    if solid.status() != kernel.Error.NoError:
        raise ValueError("invalid solid")
    value = solid.volume()
    if not isfinite(value) or value < 0:
        raise ValueError("invalid volume")
    return value


class _Box:
    def __init__(self, kernel, geom):
        if geom.get("type") != "box":
            raise ValueError("unexpected geometry")
        self.name = geom.attrib["name"]
        self.center = _millimetres(geom, "pos")
        self.half = _millimetres(geom, "size")
        size = tuple(2*v for v in self.half)
        self.solid = kernel.Manifold.cube(size, center=True)
        if abs(_volume(kernel, self.solid) - prod(size)) > 1e-6:
            raise ValueError("inconsistent box volume")
        if self.name not in RIMS:
            # Ignore compliant contact in a skin on the moving box. Eroding
            # the four walls separately would leave blind seams at corners.
            inner = tuple(v - 2*EDGE_ERROR_MM for v in size)
            self.core = kernel.Manifold.cube(inner, center=True)


def _geometry(kernel, task, body):
    if set(body) != BODY_FIELDS:
        raise ValueError("unexpected assembly fields")
    task, _, nominal = normalize({"task": task})
    # Tool offsets and axis signs move poses, not local geometry. Use the
    # same compiler and read only our own internally generated box elements.
    root = ET.fromstring(build_xml(task, body, nominal))
    geoms = {g.get("name"): g for g in root.iter("geom")}
    movers = {name: _Box(kernel, geoms[name]) for name in MOVERS}
    return movers, [_Box(kernel, geoms[name]) for name in RIMS]


def _finger_offsets(row, gap, measured):
    # Legacy captures have no individual positions. Never silently replace
    # missing or contradictory observations inside a measured trajectory.
    if ("finger_offsets_mm" in row) != measured:
        raise ValueError("mixed finger evidence")
    if not measured:
        return -gap / 2, gap / 2
    offsets = row["finger_offsets_mm"]
    if not vector(offsets, 2):
        raise ValueError("invalid finger offsets")
    left, right = offsets
    # The raw gap is summed before metres-to-mm conversion. Allow only
    # floating point round-off, independent of the compliant contact skin.
    if abs(right - left - gap) > 1e-9:
        raise ValueError("inconsistent finger gap")
    return left, right


def _poses(movers, row, index, measured):
    tcp, block, gap = row["tcp_mm"], row["block_mm"], row["gap_mm"]
    if (row.get("valid", True) is not True or type(row["t_ms"]) is not int
            or row["t_ms"] != index*SAMPLE_MS or not vector(tcp, 3)
            or not vector(block, 3) or not finite(gap) or gap < 0):
        raise ValueError("incomplete pose")
    left, right = _finger_offsets(row, gap, measured)
    yield movers["block"], block, _rotation(row["quat_wxyz"])
    for name, offset in (("finger_l", left), ("finger_r", right), ("palm", 0)):
        box = movers[name]
        x, y, z = box.center
        yield box, (tcp[0]+x+offset, tcp[1]+y, tcp[2]+z), IDENTITY


def _intersections(kernel, box, center, rotation, walls):
    half = box.half
    if rotation is not IDENTITY:
        half = tuple(sum(abs(a)*b for a, b in zip(row, half)) for row in rotation)
    for wall in walls:
        if any(abs(center[i]-wall.center[i]) >= half[i]+wall.half[i] for i in range(3)):
            continue
        # Boolean in the wall's frame. Absolute travel along the rail must
        # not inflate the kernel's numerical tolerance near a touching edge.
        transform = tuple((*row, p - w) for row, p, w in zip(rotation, center, wall.center))
        # Only the exact Boolean can confirm an oriented corner overlap.
        if _volume(kernel, box.core.transform(transform) ^ wall.solid) > 0:
            overlap = _volume(kernel, box.solid.transform(transform) ^ wall.solid)
            yield overlap, box.name + ":" + wall.name


def audit(task, body, frames):
    """Largest nominal pair overlap surviving the contact tolerance, in mm³."""
    report = dict(engine=ENGINE, status="unavailable", samples=0,
                  peak_mm3=0., at_ms=None, pair=None)
    if not isinstance(frames, list) or not frames:
        return report
    try:
        import manifold3d as kernel
        if version(ENGINE) != VERSION:
            return report
        movers, walls = _geometry(kernel, task, body)
        measured = "finger_offsets_mm" in frames[0]
        peak, time, pair = 0., None, None
        for index in _indices(frames):
            row = frames[index]
            for box, center, rotation in _poses(movers, row, index, measured):
                for overlap, names in _intersections(kernel, box, center, rotation, walls):
                    if overlap > peak:
                        peak, time, pair = overlap, row["t_ms"], names
            report["samples"] += 1
        report.update(finger_source="finger_offsets_mm" if measured else "symmetric_gap",
                      status="interference" if peak else "clear", peak_mm3=peak,
                      at_ms=time, pair=pair)
        return report
    except (ImportError, OSError, RuntimeError, TypeError, ValueError, AttributeError,
            KeyError, OverflowError, ET.ParseError):
        # A missing/incompatible extension or bad pose must not turn into
        # a clearance claim or suppress the independent motion report.
        return report
