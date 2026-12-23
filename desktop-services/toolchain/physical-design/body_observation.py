"""Privileged simulation boundary. Downstream estimators receive sensor fields only."""
from body_execute import simulate, simulate_with_drive
from body_make import build_xml
from body_model import ERROR_MM, calibrate


def _measured(point):
    return [round(value, 1) for value in point]


def observe(row, blind):
    sample = dict(t_ms=row["t_ms"], phase=row["phase"], valid=not blind)
    if not blind:
        for field in ("tcp_mm", "block_mm", "half_extent_mm"):
            sample[field] = _measured(row[field])
        sample.update(gap_mm=round(row["gap_mm"], 1), touch=row["touch"],
                      finger_n=[round(n, 3) for n in row["finger_n"]])
    return sample


def _response(probes):
    """Infer signed unit responses by exciting one drive at a time."""
    signs = {}
    for start, end in zip(probes, probes[1:]):
        command = [b-a for a, b in zip(start["setpoint_mm"], end["setpoint_mm"])]
        delta = [b-a for a, b in zip(start["observed_mm"], end["observed_mm"])]
        active = [i for i, travel in enumerate(command) if travel]
        if len(active) != 1:
            raise ValueError("ambiguous_drive_excitation")
        i = active[0]
        if any(abs(abs(d)-abs(c)) > 2*ERROR_MM for d, c in zip(delta, command)):
            raise ValueError("unidentified_drive_response")
        signs["xyz"[i]] = 1 if delta[i] * command[i] > 0 else -1
    return signs


def to_drives(plan, calibration):
    signs = calibration["axis_sign"]
    return [dict(row, tcp_mm=[value * signs.get(name, 1)
                             for name, value in zip("xyz", row["tcp_mm"])]) for row in plan]


class Bench:
    """Each trial starts with a fresh world and the same mounting and surface conditions."""

    def __init__(self, task, world):
        self.task, self._world = task, world

    def assemble(self, body):
        return build_xml(self.task, body, self._world)

    def probe(self, xml, body):
        # Move above all supported rims with open fingers. Include stationary dwell
        # so settling lag cannot be confused with a constant tool displacement.
        y = body["rail_y_mm"]
        points = [[0, y, 140], [18, y, 140], [18, y, 128]]
        if body["axes"] == "xyz":
            points.append([18, 12, 128])
        moves = []
        for point in points[1:]:
            for duration in (400, 150):
                moves.append(dict(tcp_mm=point, gap_mm=body["opening_mm"],
                                  phase="probe", duration_ms=duration))
        frames = simulate(xml, moves)
        probes = []
        interval = (len(frames)-1) // (len(points)-1)
        for setpoint, row in zip(points, frames[::interval], strict=True):
            sample = observe(row, self._world["blind"])
            if not sample["valid"]:
                raise ValueError("missing_observation")
            probes.append(dict(setpoint_mm=setpoint, command_mm=_measured(row["encoder_mm"]),
                               observed_mm=sample["tcp_mm"]))
        estimate = calibrate(probes)
        estimate["axis_sign"] = _response(probes)
        estimate["offset_mm"] = [round(x, 6) for x in estimate["offset_mm"]]
        estimate["uncertainty_mm"] = round(estimate["uncertainty_mm"], 6)
        return estimate, probes

    def execute(self, xml, plan):
        frames, drive = simulate_with_drive(xml, plan)
        return frames, [observe(row, self._world["blind"]) for row in frames], drive
