"""Deterministic inventory boundaries for the offline body synthesizer.

stock_cases() returns rows shaped as {key, input, expect}. input is a complete
synthesize_body request: task, resources, world. Cases are built from a named
reference case and change exactly one resource, so the two sides of a boundary
differ by one number and nothing else. Keys identify rows only; they are never
paths.

expect declares only outcomes that do not depend on contact dynamics:

  max_links    inventory cap on cut links, min(hinges, floor(bar_mm / 40))
  links        every produced attempt uses this many cut links
  min_link_mm  every produced cut link is at least this long
  stroke_mm    every produced attempt uses this stroke; only where one chain exists
  verdict      overall verdict, for structural failures and one contact counterexample
  reason       overall reason, or the exact invalid_* refusal code
  status       "invalid" when the tool refuses the input before any simulation

A row with status invalid has no result: the runner records status invalid and
an error string equal to reason. Every other row runs the real tool. "links"
and "stroke_mm" describe each attempt, including redesign attempts, because a
recut keeps the cut count and the stroke.

CLI: python stock_cases.py --out <file.jsonl>
"""
import argparse
import copy
import json
from pathlib import Path
from types import MappingProxyType

# Mirrors body_topology.MIN_CUT_MM. Kept local so writing case data never
# imports the simulator; test_stock_cases checks the two values stay equal.
MIN_CUT_MM = 40

GRIP_N = [1, 6, 14]
WORLD = {"offset_mm": [0, 0, 0], "friction_scale": 1.0, "blind": False}
DEFAULT = {"base_mm": [0, -150], "bar_mm": 420, "max_link_mm": 240, "hinges": 3,
           "stroke_mm": 100, "opening_mm": 42, "pad_friction": 1.1,
           "grip_forces_n": GRIP_N}
TASK = {"start_mm": [-80, 0], "target_mm": [80, 0]}
CUT_TASK = {"start_mm": [-40, 0], "target_mm": [40, 0]}

EXPECT_FIELDS = frozenset(("max_links", "links", "min_link_mm", "stroke_mm",
                           "verdict", "reason", "status"))


def _cap(resources):
    """Cut links the inventory can provide before geometry is considered."""
    return min(int(resources["hinges"]), int(resources["bar_mm"] // MIN_CUT_MM))


def _row(key, task, resources, world, facts):
    unknown = set(facts) - EXPECT_FIELDS
    if unknown:
        raise ValueError("unknown expect fields: " + ", ".join(sorted(unknown)))
    if "status" in facts and facts["status"] != "invalid":
        raise ValueError("status is only invalid: " + key)
    if facts.get("status") == "invalid":
        expect = dict(facts)
    else:
        expect = {"max_links": _cap(resources), **facts}
    return {"key": key,
            "input": {"task": copy.deepcopy(task),
                      "resources": copy.deepcopy(resources),
                      "world": copy.deepcopy(world)},
            "expect": expect}


def _build():
    rows, index, reference = [], {}, {}

    def anchor(key, task, resources, facts, *, world=WORLD):
        rows.append(_row(key, task, resources, world, facts))
        index[key] = rows[-1]
        reference[key] = None

    def variant(key, base_key, facts, **changes):
        base = index[base_key]["input"]
        if len(changes) != 1:
            raise ValueError("a variant changes exactly one resource: " + key)
        resources = copy.deepcopy(base["resources"])
        name, value = next(iter(changes.items()))
        if resources[name] == value:
            raise ValueError("a variant must change its resource: " + key)
        resources[name] = value
        rows.append(_row(key, base["task"], resources, base["world"], facts))
        index[key] = rows[-1]
        reference[key] = base_key

    # Inventory size and cut count. Stroke is zero so cut stock is the only
    # way to cover the 170 mm radius; with a slide the planner can trade a
    # longer blank for a shorter cut and hide the stock boundary.
    anchor("defaults", TASK, DEFAULT, {"links": 1})
    variant("stock-full", "defaults", {"links": 1}, stroke_mm=0)
    variant("stock-exact", "stock-full", {"links": 1}, bar_mm=170)
    variant("stock-short", "stock-exact", {"verdict": "fail", "reason": "unreachable"},
            bar_mm=169.9)
    variant("stock-empty", "stock-full", {"verdict": "fail", "reason": "unreachable"},
            bar_mm=0)
    variant("stock-three", "stock-full", {"links": 3}, max_link_mm=62)
    variant("stock-three-exact", "stock-three", {"links": 3}, bar_mm=170)
    variant("stock-three-short", "stock-three-exact",
            {"verdict": "fail", "reason": "unreachable"}, bar_mm=169.9)
    variant("stock-two-hinges", "stock-three",
            {"verdict": "fail", "reason": "unreachable"}, hinges=2)
    # Geometry fits the 170 mm radius, but 1 N per finger cannot hold the cube
    # against the measured friction. Reachability is not a verdict.
    anchor("low-friction-stock", TASK, index["stock-exact"]["input"]["resources"],
           {"links": 1}, world=dict(WORLD, friction_scale=0.22))
    variant("weak-grip", "low-friction-stock", {"verdict": "fail", "reason": "exhausted"},
            grip_forces_n=[1])

    # Zero hinges can only follow local +X. A rail displaced in Y, or a stroke
    # shorter than the target, has no chain at all.
    rail = dict(DEFAULT, base_mm=[-120, 0], hinges=0, stroke_mm=250)
    anchor("rail-straight", TASK, rail, {"links": 0, "stroke_mm": 250})
    variant("rail-offset-y", "rail-straight", {"verdict": "fail", "reason": "unreachable"},
            base_mm=[-120, 6])
    variant("rail-stroke-short", "rail-straight",
            {"verdict": "fail", "reason": "unreachable"}, stroke_mm=199)

    # One 40 mm blank is the shortest legal cut and exactly the whole stock.
    cut = dict(DEFAULT, base_mm=[0, 0], hinges=1, bar_mm=40, max_link_mm=40,
               stroke_mm=0)
    anchor("cut-40", CUT_TASK, cut, {"links": 1, "min_link_mm": 40})
    variant("cut-40-short", "cut-40", {"verdict": "fail", "reason": "unreachable"},
            bar_mm=39.9)
    variant("cut-40-no-hinge", "cut-40", {"verdict": "fail", "reason": "unreachable"},
            hinges=0)
    # Same number on the wrong field: 39.9 mm is a legal amount of stock but
    # not a legal cut length.
    variant("min-cut-below", "cut-40", {"status": "invalid", "reason": "invalid_max_link_mm"},
            max_link_mm=39.9)

    # Legal but useless inventory fails in the domain, not as bad input.
    variant("opening-narrow", "defaults", {"verdict": "fail", "reason": "opening_too_small"},
            opening_mm=20)
    variant("grip-empty", "defaults",
            {"verdict": "fail", "reason": "missing_grip_forces_n"}, grip_forces_n=[])
    variant("grip-zero", "defaults", {"status": "invalid", "reason": "invalid_grip_forces_n"},
            grip_forces_n=[0])
    variant("opening-below-part", "defaults",
            {"status": "invalid", "reason": "invalid_openings_mm"}, opening_mm=19.9)
    variant("bar-negative", "defaults", {"status": "invalid", "reason": "invalid_bar_mm"},
            bar_mm=-1)
    variant("hinges-negative", "defaults", {"status": "invalid", "reason": "invalid_hinges"},
            hinges=-1)
    variant("stroke-negative", "defaults",
            {"status": "invalid", "reason": "invalid_stroke_mm"}, stroke_mm=-1)

    return tuple(rows), reference


_ROWS, _REFERENCE = _build()
REFERENCE = MappingProxyType(_REFERENCE)


def stock_cases():
    """The ordered case list. Each call returns an independent copy."""
    return copy.deepcopy(list(_ROWS))


def to_jsonl(rows=None):
    """Canonical UTF-8 JSONL text, one case per line, no trailing blanks."""
    cases = stock_cases() if rows is None else rows
    return "".join(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n"
                   for row in cases)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path,
                        help="UTF-8 JSONL file to write, one case per line")
    args = parser.parse_args(argv)

    rows = stock_cases()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(to_jsonl(rows), encoding="utf-8", newline="\n")

    invalid = sum(1 for row in rows if row["expect"].get("status") == "invalid")
    print("%d cases: %d run, %d invalid -> %s" % (len(rows), len(rows) - invalid,
                                                  invalid, args.out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
