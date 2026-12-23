"""Planar serial synthesis from raw stock. No simulator state or machine catalogue."""
from math import atan2, dist, hypot, pi, remainder, sin, sqrt

from body_choice import _duration, _force, _jaw_times, _load, _opening
from body_inputs import _fields, _number, _point, normalize
from body_make import FINGER_MM, JAW, Z_TRAVEL_MM

# One cut needs room for the two end bearings. The tool includes its own
# level wrist and lift. The hinge inventory counts only cut-link pivots.
MIN_CUT_MM = 40
DEFAULT = dict(base_mm=[0, -150], bar_mm=420, max_link_mm=240, hinges=3, stroke_mm=100,
               opening_mm=42, pad_friction=1.1, grip_forces_n=[1., 6., 14.])


def inputs(task, resources, world):
    parts = _fields({} if resources is None else resources, DEFAULT)
    _point(parts["base_mm"], 2, 1000, "base_mm")
    _number(parts["bar_mm"], 0, 600, "bar_mm")
    _number(parts["max_link_mm"], MIN_CUT_MM, 600, "max_link_mm")
    _number(parts["stroke_mm"], 0, 600, "stroke_mm")
    if type(parts["hinges"]) is not int or parts["hinges"] < 0:
        raise ValueError("invalid_hinges")
    environment = {} if world is None else world
    if not isinstance(environment, dict) or environment.keys() - {"blind", "friction_scale", "offset_mm"}:
        raise ValueError("invalid_chain_world")
    stock = dict(openings_mm=[parts["opening_mm"]], pad_frictions=[parts["pad_friction"]],
                 grip_forces_n=parts["grip_forces_n"])
    task, stock, environment = normalize(dict(task=task, stock=stock, world=environment))
    parts.update(grip_forces_n=stock["grip_forces_n"], pad_friction=stock["pad_frictions"][0])
    return task, parts, environment


def _arc(count, length, radius):
    """Equal-turn polygon. Its chord decreases from n*L to zero over one turn."""
    if count < 2 or radius >= count * length:
        return 0.
    lo, hi = 0., 2*pi/count
    while hi-lo > 1e-12:
        step = (hi+lo)/2
        if length * sin(count*step/2) / sin(step/2) > radius:
            lo = step
        else:
            hi = step
    return (hi+lo)/2


def _unequal_turns(links, radius, heading):
    """Work backwards from the tip, keeping every shorter prefix reachable."""
    total = sum(links)
    if radius >= total-1e-10:
        return [heading] + [0.]*(len(links)-1)
    if radius < 2*max(links)-total-1e-9:
        raise ValueError("unreachable")
    bend = _arc(len(links), total/len(links), radius)
    absolute = [0.]*len(links)
    for i in range(len(links)-1, 0, -1):
        last = links[i]
        prefix = links[:i]
        reach = sum(prefix)
        # Intersect the prefix annulus with the triangle at this joint.
        lo = max(2*max(prefix)-reach, abs(radius-last))
        hi = min(reach, radius+last)
        if lo > hi+1e-9:
            raise ValueError("unreachable")
        # Follow the equal-bend solution where possible to distribute curvature.
        preferred = reach*sin(i*bend/2)/(i*sin(bend/2))
        chord = max(lo, min(hi, preferred))
        if radius < 1e-10:
            absolute[i] = heading+pi
        else:
            # Local x follows the target ray. A factored cosine rule keeps
            # nearly folded chains well conditioned when radius is tiny.
            x = (radius + (chord-last)*(chord+last)/radius)/2
            y = sqrt(max(0., (chord-x)*(chord+x)))
            absolute[i] = heading+atan2(y, radius-x)
            heading -= atan2(y, x)
        radius = chord
    absolute[0] = heading
    joints = [remainder(b-a, 2*pi) for a, b in zip(absolute, absolute[1:])]
    return [remainder(heading, 2*pi), *joints]


def _pose(body, point):
    x, y = point
    links = body["links_mm"]
    if not links:
        return [x/1000]
    n = len(links)
    radius = hypot(x, y)
    if min(links) == max(links):
        bend = _arc(n, links[0], radius)
        turns = [atan2(y, x) - (n-1)*bend/2] + [bend]*(n-1)
    else:
        turns = _unequal_turns(links, radius, atan2(y, x))
    # Only extend a straight chain. Counter-rotate the tool in world space.
    slide = [max(0., radius-sum(links))/1000] if body["stroke_mm"] else []
    return [*turns, *slide, -sum(turns)]


def _chains(points, parts):
    """Search by horizontal actuator count, then prefer fewer cut parts."""
    base = parts["base_mm"]
    travel = parts["stroke_mm"]
    if travel and all(abs(y) < 1e-9 and 0 <= x <= travel for x, y in points):
        yield dict(base_mm=base, links_mm=[], stroke_mm=travel)
    near, far = sorted(hypot(*p) for p in points)
    available = min(parts["hinges"], int(parts["bar_mm"] // MIN_CUT_MM))
    for n in range(1, available+1):
        for stroke in ([0., travel] if travel else [0.]):
            # A single pivot can only sweep one circle unless the slide is used.
            length = max(MIN_CUT_MM, (far-stroke)/n)
            if n == 1 and length > near+1e-9:
                continue
            if length > parts["max_link_mm"] or length*n > parts["bar_mm"]+1e-9:
                continue
            yield dict(base_mm=base, links_mm=[length]*n, stroke_mm=stroke)


def plan_inputs(task, parts, calibration):
    dx, dy, dz = calibration["offset_mm"]
    bx, by = parts["base_mm"]
    points = [(x-dx-bx, y-dy-by) for x, y in (task["start_mm"], task["target_mm"])]
    u = calibration["uncertainty_mm"]
    size = task["size_mm"]
    low = size/2-dz
    high = max(size + FINGER_MM[2]/2, size/2+task["rim_mm"]) + FINGER_MM[2]+u-dz
    gap = _opening(task, parts, u, 0)
    return points, low, high, gap


def stock_search(task, parts, calibration):
    points, low, high, gap = plan_inputs(task, parts, calibration)
    if isinstance(gap, str):
        return gap, []
    if low < 0 or high > Z_TRAVEL_MM:
        return "vertical_clearance", []
    options = []
    for chain in _chains(points, parts):
        for force in parts["grip_forces_n"]:
            body = dict(chain, grip_force_n=force, pad_friction=parts["pad_friction"],
                        opening_mm=parts["opening_mm"])
            if 2 * body["pad_friction"] * _force(task["size_mm"], body) >= _load(task):
                options.append(body)
    if not options:
        return ("unreachable" if not any(_chains(points, parts)) else "insufficient_grip"), []
    return None, [(body, commands(task, body, points, low, high, gap)) for body in options]


def commands(task, body, points, low, high, gap):
    # Resolve the equivalent 2π wrap of the base and wrist as a pair.
    start, target = [_pose(body, p) for p in points]
    if body["links_mm"]:
        angle = start[0]+remainder(target[0]-start[0], 2*pi)
        target[-1] += target[0]-angle
        target[0] = angle
    size = task["size_mm"]
    closed = max(0., size-2000*_force(size, body)/JAW[0])
    prepare, grip = _jaw_times(body, gap, closed, 0)

    def duration(a, b):
        # Upper bound on endpoint travel for simultaneous joint interpolation.
        arm = sum(body["links_mm"]) + body["stroke_mm"]
        path = 0.
        for i, length in enumerate(body["links_mm"]):
            path += abs(a[i]-b[i])*arm
            arm -= length
        if body["stroke_mm"]:
            j = len(body["links_mm"])
            path += abs(a[j]-b[j])*1000
        return _duration(path)

    segments = []

    def move(phase, ms, q, z, opening):
        segments.append(dict(phase=phase, duration_ms=ms,
                             ctrl=[*q, z/1000, opening/2000, opening/2000]))

    vertical = _duration(high-low)
    move("approach", max(prepare, duration([0.]*len(start), start), _duration(abs(140-high))), start, high, gap)
    move("settle", 250, start, high, gap)
    move("descend", vertical, start, low, gap)
    move("close", grip, start, low, closed)
    move("lift", vertical, start, high, closed)
    move("transfer", max(duration(start, target), _duration(dist(*points))), target, high, closed)
    move("lower", vertical, target, low, closed)
    move("release", grip, target, low, gap)
    move("retract", vertical, target, high, gap)
    move("observe", ((task["hold_ms"]+209)//10)*10, target, high, gap)
    return segments
