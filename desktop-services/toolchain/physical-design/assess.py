"""Independent offline computations on inline records, never device commands."""
from collections import defaultdict
from math import ceil, dist, fsum, isclose

from delay import estimate, forecast
from design import screen_arm
from dynamics import trajectory_loads
from motion import Timeline, forward, ordered, vector

LANES = ("mechanical", "electronics", "simulation", "ros", "perception", "learning")


def review_study(study_id, body_id, results):
    """Collate submitted verdicts, not independent attestations of the evidence."""
    lanes = {}
    for report in results:
        lane = report["lane"]
        if lane in lanes or lane not in LANES:
            raise ValueError("duplicate or unknown lane")
        if (report["study_id"], report["body_id"]) != (study_id, body_id):
            raise ValueError("study_id or body_id mismatch")
        if report["status"] not in ("pass", "partial", "fail", "blocked"):
            raise ValueError("invalid status")
        lanes[lane] = {k: report[k] for k in ("status", "evidence_kind", "issues", "next_experiment")}
    missing = [name for name in LANES if name not in lanes]
    status = next((s for s in ("fail", "blocked", "partial")
                   if any(r["status"] == s for r in lanes.values())), "partial" if missing else "pass")
    return dict(study_id=study_id, body_id=body_id, status=status, lanes=lanes, missing=missing,
                scope="Reported checks only. No artifact, manufacturing or hardware approval.")


def evaluate_design(upper_mm, forearm_mm, payload_g, targets_mm, segment_s, limits_nm):
    if not vector(limits_nm, 2) or min(limits_nm) <= 0 or segment_s <= 0 or len(targets_mm) < 2:
        raise ValueError("need two positive torque limits, positive duration and at least two targets")
    reach = screen_arm(upper_mm, forearm_mm, payload_g, targets_mm)
    result = dict(status="fail", reach=reach, motion=None,
                  scope="Sampled ideal rigid-body screen only. No collision or hardware validation.")
    if reach["rejected"]:
        return result
    motion = trajectory_loads(upper_mm, forearm_mm, payload_g, reach["poses_deg"], segment_s)
    margins = [limit - peak for limit, peak in zip(limits_nm, motion["peak_nm"])]
    failed = [name for name, margin in zip(motion["order"], margins) if margin < 0]
    result.update(status="fail" if failed else "pass", motion=motion,
                  margin_nm=margins, over_limit=failed)
    return result


def stats(residuals, unit, *, linear=False):
    values = sorted(map(abs, residuals))
    n = len(values)
    p95 = None
    if n:
        # Match the perception lane's interpolated percentile and learning's nearest rank.
        index = .95*(n-1) if linear else ceil(.95*n)-1
        lo = int(index)
        p95 = values[lo] + (index-lo)*(values[ceil(index)] - values[lo])
    return {"count": n, f"mae_{unit}": fsum(values) / n if n else None,
            f"p95_{unit}": p95, "p95_method": "linear" if linear else "nearest_rank"}


def audit_tip(joint_names, lengths_mm, samples, observations, max_gap_ms):
    if (not joint_names or len(set(joint_names)) != len(joint_names)
            or not vector(lengths_mm, len(joint_names)) or min(lengths_mm) <= 0):
        raise ValueError("need a positive length for each distinct joint")
    timeline = Timeline(samples, joint_names, max_gap_ms)
    residuals, issues = [], list(timeline.issues)
    for obs in observations:
        time = obs["t_ms"]
        aligned = timeline.at(time)
        if not obs["valid"] or "issue" in aligned:
            issues.append(dict(t_ms=time, code="invalid_observation" if not obs["valid"] else aligned["issue"]))
            continue
        if not vector(obs.get("xz_mm"), 2):
            raise ValueError("valid observations require calibrated xz_mm")
        point = forward(lengths_mm, aligned["feedback_rad"])
        residuals.append(dist(obs["xz_mm"], point))
    status = "blocked" if not residuals else "partial" if issues else "pass"
    return dict(status=status, issues=issues, vision_fk=stats(residuals, "mm", linear=True),
                scope="Alignment coverage, not positioning acceptance. XZ observations must already be calibrated.")


def split_trials(trials, joint, dt_ms, history):
    groups = defaultdict(list)
    ids = set()
    for trial in trials:
        tid, split, rows = trial["trial_id"], trial["split"], trial["samples"]
        if tid in ids or split not in ("train", "validation", "test"):
            raise ValueError("trial IDs must be unique with declared splits")
        ids.add(tid)
        groups[split].append(rows)
    if len(groups["train"]) < 2 or not groups["validation"] or not groups["test"]:
        raise ValueError("need two training trials and separate validation and test trials")

    def trace(rows):
        if len(rows) <= history:
            raise ValueError("trial shorter than history plus one target")
        ref, y = [], []
        for index, row in enumerate(rows):
            if index and not isclose(row["t_ms"] - rows[index-1]["t_ms"], dt_ms, abs_tol=1e-9):
                raise ValueError("sampling gap inside trial")
            r, f = (ordered(row, field, [joint]) for field in ("reference", "feedback"))
            if r is None or f is None:
                raise ValueError("missing joint, reference or feedback")
            ref.append(r[0])
            y.append(f[0])
        return ref, y

    return {split: [trace(rows) for rows in group] for split, group in groups.items()}


def fit_joint_delay(joint, dt_ms, trials, history_steps=8):
    if dt_ms <= 0 or type(history_steps) is not int or history_steps < 2:
        raise ValueError("need positive dt_ms and at least two history steps")
    groups = split_trials(trials, joint, dt_ms, history_steps)
    model = estimate(groups["train"], dt_ms, history_steps)

    def score(traces):
        errors = defaultdict(list)
        for ref, y in traces:
            for k in range(history_steps, len(y)):
                for name, value in forecast(model, ref, y, k, dt_ms).items():
                    errors[name].append(value - y[k])
        return {name: stats(values, "rad") for name, values in errors.items()}

    valid = score(groups["validation"])
    baseline = min(("hold", "velocity", "ar2"), key=lambda m: (valid[m]["mae_rad"], valid[m]["p95_rad"], m))

    def improves(scores):
        return all(scores["calibrated"][metric] < scores[baseline][metric] for metric in ("mae_rad", "p95_rad"))

    selected = "calibrated" if improves(valid) else baseline
    test = score(groups["test"])
    return dict(joint=joint, parameters=model["calibrated"], baseline=baseline, selected=selected,
                validation=valid, test=test, recommendation="independent_retest"
                if selected == "calibrated" and improves(test) else "keep_baseline")
