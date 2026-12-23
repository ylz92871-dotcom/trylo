"""Compare one-to-one joint mappings offline, without reading hardware."""

SIGNALS = ("net", "pin", "channel")
FIELDS = ("joint", *SIGNALS)


def _validate(table, rows):
    if not isinstance(rows, list):
        return [{"code": "expected_list", "table": table}]
    if table == "design" and not rows:
        return [{"code": "empty_design", "table": table}]

    issues = []
    seen = {field: {} for field in FIELDS}
    for index, row in enumerate(rows):
        location = {"table": table, "row": index}
        if not isinstance(row, dict):
            issues.append({"code": "expected_object", **location})
            continue

        if row.keys() != set(FIELDS):
            issues.append({"code": "invalid_fields", **location,
                           "missing": sorted(set(FIELDS) - row.keys()),
                           "extra": sorted(str(k) for k in row.keys() - set(FIELDS))})
            continue

        for field in FIELDS:
            value = row[field]
            if not isinstance(value, str) or not value.strip():
                issues.append({"code": "expected_nonblank_string", **location, "field": field})
                continue

            first = seen[field].setdefault(value, index)
            if first != index:
                issues.append({"code": "duplicate", "table": table, "field": field,
                               "value": value, "rows": [first, index]})
    return issues


def check_wiring(design: list, actual: list) -> dict:
    """Compare supplied tables using exact string IDs. Row indices are zero-based.

    'actual' must already be extracted from the observed wiring or firmware.
    A match establishes consistency only, without checking electrical behavior.
    """
    issues = _validate("design", design) + _validate("actual", actual)
    if issues:
        # Ambiguous keys would silently overwrite earlier observations.
        return {"ok": False, "issues": issues}

    expected = {row["joint"]: row for row in design}
    observed = {row["joint"]: row for row in actual}
    for joint in sorted(expected.keys() - observed.keys()):
        issues.append({"code": "missing_joint", "joint": joint})
    for joint in sorted(observed.keys() - expected.keys()):
        issues.append({"code": "unexpected_joint", "joint": joint})

    for field in SIGNALS:
        owners = {row[field]: row["joint"] for row in design}
        for joint in sorted(expected.keys() & observed.keys()):
            target = expected[joint][field]
            value = observed[joint][field]
            if value == target:
                continue

            issue = {"code": "mismatch", "joint": joint, "field": field,
                     "expected": target, "actual": value}
            other = owners.get(value)
            if other in observed and observed[other][field] == target:
                issue.update(code="swapped", other_joint=other)
            issues.append(issue)

    return {"ok": not issues, "issues": issues}
