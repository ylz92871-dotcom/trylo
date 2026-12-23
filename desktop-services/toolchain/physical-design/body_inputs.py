"""Domain of the tabletop simulator. Units are mm, ms, g and N."""
from math import isfinite

TASK = dict(size_mm=30, mass_g=65, tray_inner_mm=90, rim_mm=12, hold_ms=400)
WORLD = dict(offset_mm=[0, 0, 0], friction_scale=1., blind=False, reverse_x=False, reverse_y=False)
STOCK = dict(axes=["xz", "xyz"], spans_mm=[220, 320], openings_mm=[42, 60],
             grip_forces_n=[1., 6., 14.], pad_frictions=[.35, 1.1])
PARTS = dict(spans_mm=(50, 600), openings_mm=(20, 100),
             grip_forces_n=(.1, 30), pad_frictions=(.05, 2))


def _number(value, low, high, name):
    if type(value) not in (int, float) or not low <= value <= high or not isfinite(value):
        raise ValueError("invalid_" + name)


def _fields(values, defaults, additional=()):
    if not isinstance(values, dict) or values.keys() - defaults.keys() - set(additional):
        raise ValueError("invalid_simulation_fields")
    return {**defaults, **values}


def _point(value, count, radius, name):
    if not isinstance(value, list) or len(value) != count:
        raise ValueError("invalid_" + name)
    for item in value:
        _number(item, -radius, radius, name)


def normalize(request):
    if not isinstance(request, dict) or request.keys() - {"task", "stock", "world"}:
        raise ValueError("invalid_episode")
    task = _fields(request.get("task"), TASK, ("start_mm", "target_mm"))
    for key in ("start_mm", "target_mm"):
        _point(task.get(key), 2, 1000, key)
    for key, (low, high) in dict(size_mm=(24, 40), mass_g=(20, 200),
                                tray_inner_mm=(20, 400), rim_mm=(1, 80)).items():
        _number(task[key], low, high, key)
    if type(task["hold_ms"]) is not int or task["hold_ms"] <= 0:
        raise ValueError("invalid_hold_ms")
    world = _fields(request.get("world", {}), WORLD)
    _point(world["offset_mm"], 3, 8, "offset_mm")
    _number(world["friction_scale"], .01, 2, "friction_scale")
    for flag in ("blind", "reverse_x", "reverse_y"):
        if type(world[flag]) is not bool:
            raise ValueError("invalid_" + flag)
    stock = _fields(request.get("stock", {}), STOCK)
    for key, values in stock.items():
        if not isinstance(values, list):
            raise ValueError("invalid_" + key)
        for value in values:
            if key != "axes":
                _number(value, *PARTS[key], key)
            elif value not in ("xz", "xyz"):
                raise ValueError("invalid_axes")
        # JSON from the desktop uses 1 for 1.0. Canonical units must yield
        # the same assembly XML and trial identity as the built-in catalogue.
        if key in ("grip_forces_n", "pad_frictions"):
            values = [float(v) for v in values]
        elif key != "axes":
            values = [int(v) if v == int(v) else v for v in values]
        stock[key] = sorted(set(values))
    return task, stock, world
