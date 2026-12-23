"""Read-only verification of the NWP-01..NWP-16 universal-embodiment delivery.

`verify_embodiment_delivery.py --receipts <directory> --out <fresh directory>`
parses every NWP receipt named by the manifest, re-hashes each registered
product file, evidence item and predecessor declaration, checks the declared
check layers and exit codes, refuses paths that leave their base, scans the two
embodiment source roots for搬运-only hardcoding, and re-verifies the four
cross-topology benchmark run receipts through the production receipt reader.

What counts as proof
--------------------
A delivery claim is accepted only when the bytes on disk still match the hash
the package registered. A later package may legitimately rewrite a file an
earlier package registered; that takeover is accepted only when the later
package lists the file in its own `files`, the file is whitelisted for both,
the earlier package is a transitive ancestor, and the earlier package declares
exactly the predecessor bytes it saw. A package may also pin the parent
revision it accepted against; when the parent later replaced that revision, the
pin is reported as a superseded snapshot rather than silently accepted.

Severity model
--------------
`integrity` findings mean a claim is false or the input is unsafe (exit 1).
`deviation` findings mean the content is attested but a receipt breaks a
recorded contract rule, such as the fixed check-layer vocabulary (exit 3).
`incomplete` findings mean a package or file is missing (exit 2). The default
run is strict; `--tolerate-metadata` turns `deviation` into a notice, and it
never turns an `integrity` finding green.

The verifier never executes a command found in a receipt, never follows a path
outside the repository or the package directory, and never writes outside
`--out`.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys

SCHEMA = "trylo-embodiment-delivery-1"
SELF_PACKAGE = "NWP-16"
PACKAGE_ID = re.compile(r"^NWP-\d{2}$")
HASH = re.compile(r"^[0-9a-f]{64}$")
WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:")
NATIVE_FILE = re.compile(r"^native[-_.]", re.IGNORECASE)
NATIVE_MARK = re.compile(r"\bnative[- ]run\b", re.IGNORECASE)
MOCK_MARK = re.compile(r"\b(?:mock|fake|stub|jsdom|happy[- ]dom)\b", re.IGNORECASE)
NATIVE_HARNESS = re.compile(r"^\s*harness\s*[:=]\s*(?P<value>.+)$", re.IGNORECASE | re.MULTILINE)

LAYERS = ("unit", "simulation", "service", "cli", "component", "browser", "native")
REQUIRED_KEYS = ("id", "status", "parents", "parentFiles", "files", "interfaces",
                 "checks", "evidence", "limitations", "review")
REVIEW_DIMENSIONS = 9

SCAN_ROOTS = (
    "desktop/src/components/embodiment",
    "desktop-services/toolchain/embodiment",
)
SCAN_SUFFIXES = (".ts", ".tsx", ".css", ".py", ".mjs", ".js")
SCAN_SKIP = re.compile(r"(?:\.test\.|\.spec\.|^test_|_test\.|\.d\.ts$|/fixtures?/|/__fixtures__/)")

# Contract §1.1: no new module may name the historical搬运 task fields.
HARDCODE_TOKENS = (
    "block_mm", "tray_inner_mm", "finger_offsets_mm", "BAR_Z_MM", "links_mm",
    "bar_mm", "bar_0", "bar_1", "bar_2", "wrist_plate", "finger_l", "finger_r",
    "tray_inner", "blockSizeMm", "fingerForceN",
)
HARDCODE_PATTERNS = (
    re.compile(r"\bChainFields\b"), re.compile(r"\bChainSignals\b"),
    re.compile(r"\bBAR_Z\b"), re.compile(r"\barmBar\b"),
)

BENCHMARK_IDS = ("carry", "pole", "quad", "mesh")
BENCHMARK_VIEWS = {
    "carry": {"universal-3d", "telemetry-lab", "iteration-diff"},
    "pole": {"universal-3d", "telemetry-lab"},
    "quad": {"universal-3d", "rendered-media", "telemetry-lab"},
    "mesh": {"cad-model", "universal-3d", "custom-web"},
}
BENCHMARK_PREVIEW_SCHEMA = "trylo-embodiment-preview/1"
RUN_RECEIPT_SCHEMA = "trylo-embodiment-receipt/1"
RUN_SCENE_SCHEMA = "trylo-embodiment-scene/1"

INTEGRITY = "integrity"
DEVIATION = "deviation"
INCOMPLETE = "incomplete"

OUTPUT_FILES = ("summary.json", "report.md", "changes.csv", "reset.json")
REPO_ROOT = Path(__file__).resolve().parents[3]
EMBODIMENT_TOOLCHAIN = REPO_ROOT / "desktop-services" / "toolchain" / "embodiment"
DEFAULT_MANIFEST = (REPO_ROOT / "docs" / "workpackages" / "2026-12-13-universal-embodiment"
                    / "manifest.json")


class InputError(Exception):
    """Input that cannot be verified at all, as opposed to a failed claim."""


def digest_bytes(data):
    return hashlib.sha256(data).hexdigest()


def digest_file(path):
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def reject_constant(value):
    raise ValueError("non-finite number: %s" % value)


def read_json(path):
    text = path.read_bytes().decode("utf-8")
    return json.loads(text, parse_constant=reject_constant)


def safe_relative(value):
    """Return a normalized POSIX relative path or raise ValueError."""
    if not isinstance(value, str):
        raise ValueError("path is not a string")
    text = value.strip()
    if not text or "\x00" in text:
        raise ValueError("empty path")
    normalized = text.replace("\\", "/")
    if normalized.startswith("/"):
        raise ValueError("absolute path")
    if WINDOWS_DRIVE.match(normalized):
        raise ValueError("drive-qualified path")
    parts = []
    for part in normalized.split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            raise ValueError("parent traversal")
        if ":" in part:
            raise ValueError("alternate data stream")
        parts.append(part)
    if not parts:
        raise ValueError("empty path")
    return "/".join(parts)


def finding(code, severity, package=None, path=None, detail=""):
    return {"code": code, "severity": severity, "package": package,
            "path": path, "detail": detail}


def display(path, root):
    """A repository-relative label; never expose an absolute machine path."""
    try:
        return Path(path).resolve().relative_to(root.resolve()).as_posix()
    except (OSError, ValueError):
        return Path(path).name


def product_layer(path):
    text = path.lower()
    if text.startswith("desktop-services/toolchain/embodiment/"):
        return "内核"
    if text.startswith("desktop-services/tests/embodiment/"):
        return "内核"
    if text.startswith("desktop-services/scripts/"):
        return "工装"
    if text.startswith("desktop-services/"):
        return "服务"
    if text.startswith("desktop/src/components/embodiment/"):
        return "组件"
    if text.startswith("desktop/src/tooling/") or text.startswith("desktop/src/services-host/"):
        return "组件"
    if text.startswith("desktop/src/components/"):
        return "组件"
    if text.startswith("desktop/src/"):
        return "真实桌面"
    if text.startswith("new trylo cli/"):
        return "技能"
    if text.startswith("docs/"):
        return "文档"
    return "未分类"


def load_manifest(path):
    try:
        document = read_json(path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        raise InputError("cannot read manifest %s: %s" % (Path(path).name, error))
    if not isinstance(document, dict) or not isinstance(document.get("packages"), list):
        raise InputError("manifest must hold a packages list")
    packages = {}
    for item in document["packages"]:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            raise InputError("manifest package without an id")
        identifier = item["id"]
        if not PACKAGE_ID.fullmatch(identifier):
            raise InputError("invalid manifest package id: %r" % identifier)
        if identifier in packages:
            raise InputError("duplicate manifest package id: %s" % identifier)
        parents = item.get("parents") or []
        if not isinstance(parents, list) or not all(isinstance(value, str) for value in parents):
            raise InputError("invalid parents for %s" % identifier)
        files = []
        for value in item.get("files") or []:
            try:
                files.append(safe_relative(value))
            except ValueError as error:
                raise InputError("invalid file in %s: %s" % (identifier, error))
        packages[identifier] = {
            "id": identifier,
            "title": str(item.get("title") or ""),
            "parents": list(parents),
            "files": files,
        }
    return packages


def package_lineage(manifest):
    """Map each package to its transitive ancestors in the manifest plan."""
    lineage = {}
    for identifier in manifest:
        seen = set()
        stack = list(manifest[identifier]["parents"])
        while stack:
            current = stack.pop()
            if current in seen:
                continue
            seen.add(current)
            entry = manifest.get(current)
            if entry is not None:
                stack.extend(entry["parents"])
        lineage[identifier] = seen
    return lineage


def expected_packages(manifest):
    return [identifier for identifier in manifest if identifier != SELF_PACKAGE]


def locate_under(root, value):
    """Resolve a declared location that may be absolute, refusing escapes.

    The benchmark index is written by the benchmark harness on the machine that
    produced it, so it legitimately carries absolute workspace roots. They are
    accepted only while they still resolve inside the verified repository.
    """
    try:
        return safe_relative(value)
    except ValueError:
        pass
    try:
        candidate = Path(str(value)).resolve()
        return candidate.relative_to(root.resolve()).as_posix()
    except (OSError, ValueError):
        raise ValueError("path is neither repository-relative nor inside the root")


def scan_hardcoding(root):
    """Return `{path, line, token}` rows for task-specific names in shipped code."""
    rows = []
    for relative in SCAN_ROOTS:
        base = root / relative
        if not base.is_dir():
            rows.append({"path": relative, "line": 0, "token": "<missing root>"})
            continue
        for path in sorted(base.rglob("*")):
            if not path.is_file() or path.suffix not in SCAN_SUFFIXES:
                continue
            label = display(path, root)
            if SCAN_SKIP.search(label):
                continue
            try:
                text = path.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            for number, line in enumerate(text.splitlines(), 1):
                for token in HARDCODE_TOKENS:
                    if token in line:
                        rows.append({"path": label, "line": number, "token": token})
                for pattern in HARDCODE_PATTERNS:
                    match = pattern.search(line)
                    if match:
                        rows.append({"path": label, "line": number, "token": match.group(0)})
    return rows


def inspect_package(root, directory, identifier, entry, findings, pending):
    """Verify one receipt. File bytes that no longer match go to `pending`."""
    record = {
        "id": identifier,
        "title": entry["title"],
        "status": "missing",
        "receipt": False,
        "files": [],
        "evidence": [],
        "checks": [],
        "parent_files": {},
        "layers": [],
        "non_zero_checks": [],
    }
    receipt_path = directory / "receipt.json"
    if not receipt_path.is_file():
        findings.append(finding("receipt_missing", INCOMPLETE, identifier, None,
                                "no receipt.json in the package directory"))
        return record
    record["receipt"] = True
    try:
        document = read_json(receipt_path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        findings.append(finding("receipt_unreadable", INCOMPLETE, identifier, None,
                                "receipt.json: %s" % error))
        return record
    if not isinstance(document, dict):
        findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                "receipt must be an object"))
        return record

    for key in REQUIRED_KEYS:
        if key not in document:
            findings.append(finding("receipt_field_missing", DEVIATION, identifier, None,
                                    "missing required field %s" % key))
    if document.get("id") != identifier:
        findings.append(finding("receipt_id_mismatch", INTEGRITY, identifier, None,
                                "receipt id is %r" % (document.get("id"),)))
    status = document.get("status")
    record["status"] = str(status)
    if status != "ready":
        findings.append(finding("receipt_not_ready", INCOMPLETE, identifier, None,
                                "status is %r, expected 'ready'" % (status,)))

    declared_parents = document.get("parents")
    if isinstance(declared_parents, list) and set(declared_parents) != set(entry["parents"]):
        findings.append(finding(
            "receipt_parents_mismatch", DEVIATION, identifier, None,
            "receipt parents %s differ from manifest %s"
            % (sorted(declared_parents), sorted(entry["parents"]))))

    registered = {}
    items = document.get("files")
    if not isinstance(items, list):
        findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                "files must be a list"))
        items = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                    "file entry without a path"))
            continue
        try:
            relative = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("path_unsafe", INTEGRITY, identifier,
                                    str(item["path"]), "file path: %s" % error))
            continue
        claimed = str(item.get("sha256") or "").lower()
        if not HASH.fullmatch(claimed):
            findings.append(finding("hash_format", INTEGRITY, identifier, relative,
                                    "sha256 must be 64 lowercase hex characters"))
            continue
        registered[relative] = claimed
        if relative not in entry["files"]:
            findings.append(finding("file_outside_whitelist", DEVIATION, identifier, relative,
                                    "manifest does not whitelist this file"))
        target = root / relative
        actual = digest_file(target) if target.is_file() else None
        record["files"].append({"path": relative, "sha256": claimed, "actual": actual,
                                "ok": actual == claimed})
        if actual is None:
            findings.append(finding("file_missing", INTEGRITY, identifier, relative,
                                    "registered file is absent from the worktree"))
        elif actual != claimed:
            pending.append({"package": identifier, "path": relative,
                            "claimed": claimed, "actual": actual})
    for relative in entry["files"]:
        if relative not in registered:
            findings.append(finding("file_unregistered", INCOMPLETE, identifier, relative,
                                    "whitelisted file is not registered by the receipt"))

    declared = {}
    parent_items = document.get("parentFiles")
    if parent_items is None:
        parent_items = []
    if not isinstance(parent_items, list):
        findings.append(finding("parent_files_shape", INTEGRITY, identifier, None,
                                "parentFiles must be a list"))
        parent_items = []
    for item in parent_items:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            findings.append(finding("parent_files_shape", INTEGRITY, identifier, None,
                                    "entry without a path"))
            continue
        try:
            relative = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("path_unsafe", INTEGRITY, identifier,
                                    str(item["path"]), "parent path: %s" % error))
            continue
        claimed = str(item.get("sha256") or "").lower()
        if not HASH.fullmatch(claimed):
            findings.append(finding("hash_format", INTEGRITY, identifier, relative,
                                    "parent sha256 must be 64 lowercase hex characters"))
            continue
        if relative in declared:
            findings.append(finding("parent_files_shape", INTEGRITY, identifier, relative,
                                    "declared twice"))
            continue
        declared[relative] = claimed
    record["parent_files"] = declared

    evidence_items = document.get("evidence")
    if not isinstance(evidence_items, list):
        findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                "evidence must be a list"))
        evidence_items = []
    for item in evidence_items:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                    "evidence entry without a path"))
            continue
        try:
            relative = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("path_unsafe", INTEGRITY, identifier,
                                    str(item["path"]), "evidence path: %s" % error))
            continue
        claimed = str(item.get("sha256") or "").lower()
        if not HASH.fullmatch(claimed):
            findings.append(finding("hash_format", INTEGRITY, identifier, relative,
                                    "evidence sha256 must be 64 lowercase hex characters"))
            continue
        target = directory / relative
        try:
            target.resolve().relative_to(directory.resolve())
        except (OSError, ValueError):
            findings.append(finding("path_unsafe", INTEGRITY, identifier, relative,
                                    "evidence escapes the package directory"))
            continue
        actual = digest_file(target) if target.is_file() else None
        record["evidence"].append({"path": relative, "sha256": claimed,
                                   "actual": actual, "ok": actual == claimed})
        if actual is None:
            findings.append(finding("evidence_missing", INCOMPLETE, identifier, relative,
                                    "registered evidence is absent"))
        elif actual != claimed:
            findings.append(finding("evidence_hash_mismatch", INTEGRITY, identifier, relative,
                                    "expected %s, found %s" % (claimed[:12], actual[:12])))

    checks = document.get("checks")
    if not isinstance(checks, list):
        findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                "checks must be a list"))
        checks = []
    for index, item in enumerate(checks):
        if not isinstance(item, dict):
            findings.append(finding("receipt_shape", INTEGRITY, identifier, None,
                                    "check %d is not an object" % index))
            continue
        layer = item.get("layer")
        exit_code = item.get("exitCode")
        if layer not in LAYERS:
            findings.append(finding("invalid_check_layer", DEVIATION, identifier, None,
                                    "check %d layer %r is outside %s"
                                    % (index, layer, " | ".join(LAYERS))))
        else:
            record["layers"].append(layer)
        if not isinstance(exit_code, int):
            findings.append(finding("check_exit_shape", DEVIATION, identifier, None,
                                    "check %d exitCode is %r" % (index, exit_code)))
        elif exit_code != 0:
            record["non_zero_checks"].append({"index": index, "layer": layer,
                                              "exitCode": exit_code,
                                              "command": str(item.get("command") or "")})
            if layer == "native":
                findings.append(finding("native_check_red", INTEGRITY, identifier, None,
                                        "native check %d recorded exit %d" % (index, exit_code)))
        record["checks"].append({"layer": layer, "exitCode": exit_code,
                                 "command": str(item.get("command") or "")})

    review = document.get("review")
    if not isinstance(review, list) or len(review) < REVIEW_DIMENSIONS:
        findings.append(finding("review_incomplete", DEVIATION, identifier, None,
                                "review must carry at least %d dimensions" % REVIEW_DIMENSIONS))

    limitations = document.get("limitations")
    if not isinstance(limitations, list):
        findings.append(finding("receipt_shape", DEVIATION, identifier, None,
                                "limitations must be a list"))

    if not record["layers"]:
        findings.append(finding("check_layers_absent", DEVIATION, identifier, None,
                                "no check declares a valid layer"))
    return record


def resolve_parent_chains(root, records, pending, manifest, lineage, findings):
    """Decide each mismatched registration, then each parent declaration.

    A takeover needs the declared descendant to own the path, to match the bytes
    on disk, to be whitelisted, and to be a descendant of the owner. A parent
    pin the ancestor later replaced is reported as a superseded snapshot.
    """
    claims = {record["id"]: {item["path"]: item["sha256"] for item in record["files"]}
              for record in records.values()}

    for item in pending:
        relative, claimed, actual = item["path"], item["claimed"], item["actual"]
        owner = item["package"]
        matched = None
        for candidate, files in claims.items():
            if candidate == owner or files.get(relative) != actual:
                continue
            entry = manifest.get(candidate)
            if entry is None or relative not in entry["files"]:
                continue
            if owner not in lineage.get(candidate, ()):
                continue
            if records[candidate]["parent_files"].get(relative) != claimed:
                continue
            matched = candidate
            break
        if matched is not None:
            findings.append(finding("file_takeover", "notice", owner, relative,
                                    "%s rewrote the bytes registered by %s"
                                    % (matched, owner)))
            continue
        findings.append(finding("file_hash_mismatch", INTEGRITY, owner, relative,
                                "expected %s, found %s" % (claimed[:12], actual[:12])))

    attested = {}
    for identifier, record in records.items():
        own = {item["path"]: item["sha256"] for item in record["files"]}
        for path, claimed in record["parent_files"].items():
            on_disk = digest_file(root / path) if (root / path).is_file() else None
            if on_disk == claimed:
                continue
            if own.get(path) == on_disk and on_disk is not None:
                # This package's own registration replaced the pinned bytes; the
                # pin is the pre-edit baseline, which no receipt can attest.
                findings.append(finding("parent_takeover_baseline", "notice", identifier, path,
                                        "pinned %s, replaced by this package's %s"
                                        % (claimed[:12], on_disk[:12])))
                continue
            owners = [name for name, files in claims.items()
                      if files.get(path) == claimed and name != identifier]
            if owners:
                continue
            rewritten = [name for name, files in claims.items() if name != identifier
                         and files.get(path) and name in lineage.get(identifier, ())]
            current_owner = next((name for name in rewritten if claims[name][path] == on_disk),
                                 None)
            if current_owner is not None:
                attested.setdefault(identifier, []).append(
                    {"path": path, "pinned": claimed, "now": claims[current_owner][path],
                     "owner": current_owner})
                findings.append(finding(
                    "parent_snapshot_superseded", DEVIATION, identifier, path,
                    "pinned %s but %s now delivers %s"
                    % (claimed[:12], current_owner, claims[current_owner][path][:12])))
                continue
            findings.append(finding("parent_file_unmatched", INTEGRITY, identifier, path,
                                    "no ancestor or owner attests %s" % claimed[:12]))
    return attested


def verify_benchmarks(root, receipts_dir, findings):
    """Re-read the four cross-topology benchmark deliverables from disk.

    The benchmark receipts are the only place where a simulated claim is made
    against a real engine, so they are verified through the production receipt
    reader rather than by trusting `benchmarks.json`.
    """
    package = receipts_dir / "NWP-15"
    index_path = package / "ui-fixtures.json"
    result = {"index": False, "benchmarks": {}, "runs": 0, "problems": 0}
    if not index_path.is_file():
        findings.append(finding("benchmark_index_missing", INCOMPLETE, "NWP-15", None,
                                "ui-fixtures.json is absent; benchmark layout is unknown"))
        return result
    try:
        index = read_json(index_path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        findings.append(finding("benchmark_index_unreadable", INCOMPLETE, "NWP-15", None,
                                "ui-fixtures.json: %s" % error))
        return result
    entries = index.get("benchmarks") if isinstance(index, dict) else None
    if not isinstance(entries, list):
        findings.append(finding("benchmark_index_unreadable", INCOMPLETE, "NWP-15", None,
                                "benchmarks must be a list"))
        return result
    result["index"] = True

    reader = receipt_reader()
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("benchmark") not in BENCHMARK_IDS:
            continue
        name = entry["benchmark"]
        seen.add(name)
        row = {"preview": False, "views": [], "runs": [], "verdict": None}
        result["benchmarks"][name] = row
        workspace = str(entry.get("workspaceRoot") or "")
        try:
            relative_root = locate_under(root, workspace)
        except ValueError:
            findings.append(finding("path_unsafe", INTEGRITY, "NWP-15",
                                    str(entry.get("manifestPath")), "benchmark root: %s" % workspace))
            continue
        base = root / relative_root
        if not base.is_dir():
            findings.append(finding("benchmark_root_missing", INCOMPLETE, "NWP-15", relative_root,
                                    "workspace root is absent"))
            continue
        try:
            # The index stores the preview path relative to its workspace root.
            manifest_path = safe_relative(entry.get("manifestPath"))
            preview_file = (base / manifest_path).resolve()
            preview_file.relative_to(base.resolve())
        except (ValueError, OSError) as error:
            findings.append(finding("path_unsafe", INTEGRITY, "NWP-15",
                                    str(entry.get("manifestPath")), "preview: %s" % error))
            continue
        preview_file = base / manifest_path
        if not preview_file.is_file():
            findings.append(finding("benchmark_preview_missing", INCOMPLETE, "NWP-15",
                                    relative_root + "/" + manifest_path, "preview is absent"))
        else:
            try:
                preview = read_json(preview_file)
            except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
                findings.append(finding("benchmark_preview_unreadable", INTEGRITY, "NWP-15",
                                        manifest_path, "preview: %s" % error))
                preview = None
            if isinstance(preview, dict):
                result["benchmarks"][name]["preview"] = True
                digest = digest_file(preview_file)
                claimed = str(entry.get("previewSha256") or "").lower()
                if HASH.fullmatch(claimed) and claimed != digest:
                    findings.append(finding("benchmark_preview_hash", INTEGRITY, "NWP-15",
                                            manifest_path,
                                            "expected %s, found %s"
                                            % (claimed[:12], digest[:12])))
                if preview.get("schema") != BENCHMARK_PREVIEW_SCHEMA:
                    findings.append(finding("benchmark_preview_schema", INTEGRITY, "NWP-15",
                                            manifest_path, "unexpected preview schema"))
                views = preview.get("views") if isinstance(preview.get("views"), list) else []
                kinds = [view.get("kind") for view in views if isinstance(view, dict)]
                result["benchmarks"][name]["views"] = kinds
                missing = BENCHMARK_VIEWS[name] - set(kinds)
                if missing:
                    findings.append(finding("benchmark_views_missing", INTEGRITY, "NWP-15",
                                            manifest_path,
                                            "missing view kinds: %s" % ", ".join(sorted(missing))))
                badge = preview.get("truthBadge") if isinstance(preview.get("truthBadge"), dict) else {}
                result["benchmarks"][name]["verdict"] = badge.get("verdict")
                if badge.get("verdict") != "pass":
                    findings.append(finding("benchmark_verdict", INTEGRITY, "NWP-15",
                                            manifest_path, "truthBadge verdict is %r"
                                            % (badge.get("verdict"),)))
                receipt_paths = badge.get("receiptPaths") if isinstance(badge.get("receiptPaths"), list) else []
                if not receipt_paths:
                    findings.append(finding("benchmark_receipts_absent", INTEGRITY, "NWP-15",
                                            manifest_path, "truthBadge lists no receipt"))
                for value in receipt_paths:
                    try:
                        run_relative = safe_relative(value)
                    except ValueError as error:
                        findings.append(finding("path_unsafe", INTEGRITY, "NWP-15",
                                                str(value), "receipt path: %s" % error))
                        continue
                    run_dir = (base / run_relative).parent
                    validate_run(reader, run_dir, base, relative_root, name, result, findings)
        for run_dir in sorted((base / ".trylo" / "out" / "embodiment" / "runs").glob("*/")):
            if run_dir.is_dir() and (run_dir / "receipt.json").is_file():
                if run_dir.name not in result["benchmarks"][name]["runs"]:
                    validate_run(reader, run_dir, base, relative_root, name, result, findings)

    for name in BENCHMARK_IDS:
        if name not in seen:
            findings.append(finding("benchmark_missing", INCOMPLETE, "NWP-15", None,
                                    "benchmark %s is not in ui-fixtures.json" % name))
    return result


def receipt_reader():
    """Import the production run-receipt reader; it is stdlib-only."""
    path = str(EMBODIMENT_TOOLCHAIN)
    if path not in sys.path:
        sys.path.insert(0, path)
    try:
        import receipt  # noqa: PLC0415 - loaded on demand from the toolchain root
    except ImportError as error:
        raise InputError("cannot import the run receipt reader: %s" % error)
    return receipt


def validate_run(reader, run_dir, base, base_label, name, result, findings):
    """Re-verify one simulated run and its scene, then compare to the index."""
    run_id = run_dir.name
    label = "%s/.trylo/out/embodiment/runs/%s" % (base_label, run_id)
    if run_id in result["benchmarks"][name]["runs"]:
        return
    result["benchmarks"][name]["runs"].append(run_id)
    result["runs"] += 1
    try:
        run_dir.resolve().relative_to(base.resolve())
    except (OSError, ValueError):
        findings.append(finding("path_unsafe", INTEGRITY, "NWP-15", label,
                                "run directory escapes the benchmark workspace"))
        return
    try:
        inspection = reader.inspect_run_receipt(run_dir)
    except Exception as error:  # noqa: BLE001 - a broken reader must be reported, not raised
        findings.append(finding("benchmark_run_unreadable", INTEGRITY, "NWP-15", label,
                                "%s: %s" % (error.__class__.__name__, error)))
        return
    if not inspection.ok:
        result["problems"] += len(inspection.problems)
        for problem in inspection.problems:
            findings.append(finding("benchmark_run_invalid", INTEGRITY, "NWP-15",
                                    label + "/" + str(problem.path),
                                    "%s: %s" % (problem.code, problem.detail)))
        return
    body = inspection.receipt or {}
    if body.get("schema") != RUN_RECEIPT_SCHEMA:
        findings.append(finding("benchmark_run_schema", INTEGRITY, "NWP-15", label,
                                "unexpected run receipt schema"))
    if body.get("truthLevel") != "simulated":
        findings.append(finding("benchmark_run_truth", INTEGRITY, "NWP-15", label,
                                "truthLevel is %r" % (body.get("truthLevel"),)))
    engine = body.get("engine") if isinstance(body.get("engine"), dict) else {}
    if engine.get("name") != "mujoco":
        findings.append(finding("benchmark_engine", INTEGRITY, "NWP-15", label,
                                "engine is %r" % (engine.get("name"),)))
    if engine.get("version") != "3.3.7":
        findings.append(finding("benchmark_engine", INTEGRITY, "NWP-15", label,
                                "engine version is %r" % (engine.get("version"),)))
    execution = body.get("execution") if isinstance(body.get("execution"), dict) else {}
    if execution.get("status") != "completed":
        findings.append(finding("benchmark_run_status", INTEGRITY, "NWP-15", label,
                                "execution status is %r" % (execution.get("status"),)))
    scene_file = run_dir / "scene.v1.json"
    if scene_file.is_file():
        try:
            scene = read_json(scene_file)
        except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
            findings.append(finding("benchmark_scene_unreadable", INTEGRITY, "NWP-15",
                                    label + "/scene.v1.json", str(error)))
            scene = None
        if isinstance(scene, dict) and scene.get("schema") != RUN_SCENE_SCHEMA:
            findings.append(finding("benchmark_scene_schema", INTEGRITY, "NWP-15",
                                    label + "/scene.v1.json", "unexpected scene schema"))


def verify_native(receipts_dir, records, findings):
    """A native claim needs a real transcript, not a fixture wearing the label.

    Any package naming a `native` check must ship a transcript that names the
    harness it drove. A transcript whose harness is jsdom, happy-dom or a mock is
    a component test in disguise and is refused here rather than counted as a
    desktop acceptance.
    """
    record = {"declared": 0, "transcript": None}
    claimants = []
    for identifier in sorted(records):
        native = [check for check in records[identifier]["checks"]
                  if check["layer"] == "native"]
        if native:
            claimants.append(identifier)
            record["declared"] += len(native)
    # NWP-16 verifies the batch it belongs to, so it is never a scan target and
    # its own claim has to be read straight from its receipt.
    self_native = self_package_native_checks(receipts_dir / SELF_PACKAGE)
    record["declared"] += len(self_native)
    for identifier in claimants:
        if find_native_transcript(receipts_dir / identifier) is None:
            findings.append(finding("native_claim_unbacked", INTEGRITY, identifier, None,
                                    "native layer is not backed by a transcript that names "
                                    "a non-mock harness"))
    if self_native:
        record["transcript"] = find_native_transcript(receipts_dir / SELF_PACKAGE)
        if record["transcript"] is None:
            findings.append(finding("native_claim_unbacked", INTEGRITY, SELF_PACKAGE, None,
                                    "native layer is not backed by a transcript that names "
                                    "a non-mock harness"))
    elif (receipts_dir / SELF_PACKAGE / "receipt.json").is_file():
        findings.append(finding("native_absent", DEVIATION, SELF_PACKAGE, None,
                                "no native check is declared for the desktop acceptance"))
    return record


def self_package_native_checks(directory):
    """Read the verification package's declared native checks, if it has any."""
    path = directory / "receipt.json"
    if not path.is_file():
        return []
    try:
        document = read_json(path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError):
        return []
    checks = document.get("checks") if isinstance(document.get("checks"), list) else []
    return [check for check in checks
            if isinstance(check, dict) and check.get("layer") == "native"]


def find_native_transcript(directory):
    """Return the first transcript in `directory` that proves a real harness."""
    if not directory.is_dir():
        return None
    for path in sorted(directory.rglob("*")):
        if not path.is_file() or not NATIVE_FILE.match(path.name):
            continue
        try:
            content = path.read_bytes()[:524288].decode("utf-8", "replace")
        except OSError:
            continue
        if not NATIVE_MARK.search(content):
            continue
        harness = NATIVE_HARNESS.search(content)
        if harness is None or MOCK_MARK.search(harness.group("value")):
            continue
        return str(path.relative_to(directory))
    return None


def verify_self_package(root, receipts, manifest, findings):
    """Hash what the verification package itself delivers.

    The batch loop skips NWP-16 so a receipt never has to hash its own outputs,
    but skipping it entirely would let the final sign-off assert files and
    evidence nobody checks. The three delivered paths and the transcripts are
    stable, so they are hashed here with the same rules as every other package.
    """
    directory = receipts / SELF_PACKAGE
    path = directory / "receipt.json"
    record = {"files": 0, "evidence": 0}
    if not path.is_file():
        findings.append(finding("self_receipt_absent", "notice", SELF_PACKAGE, None,
                                "no sign-off receipt, so the batch itself is unchecked"))
        return record
    try:
        document = read_json(path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        findings.append(finding("receipt_unreadable", INCOMPLETE, SELF_PACKAGE, None,
                                "receipt.json: %s" % error))
        return record
    if not isinstance(document, dict):
        findings.append(finding("receipt_shape", INTEGRITY, SELF_PACKAGE, None,
                                "receipt must be an object"))
        return record
    whitelist = set(manifest.get(SELF_PACKAGE, {}).get("files") or [])

    files = document.get("files") if isinstance(document.get("files"), list) else []
    for item in files:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            findings.append(finding("receipt_shape", INTEGRITY, SELF_PACKAGE, None,
                                    "file entry without a path"))
            continue
        try:
            relative = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("path_unsafe", INTEGRITY, SELF_PACKAGE,
                                    str(item["path"]), "file path: %s" % error))
            continue
        claimed = str(item.get("sha256") or "").lower()
        if not HASH.fullmatch(claimed):
            findings.append(finding("hash_format", INTEGRITY, SELF_PACKAGE, relative,
                                    "sha256 must be 64 lowercase hex characters"))
            continue
        record["files"] += 1
        if whitelist and relative not in whitelist:
            findings.append(finding("file_outside_whitelist", DEVIATION, SELF_PACKAGE,
                                    relative, "manifest does not whitelist this file"))
        target = root / relative
        actual = digest_file(target) if target.is_file() else None
        if actual is None:
            findings.append(finding("file_missing", INTEGRITY, SELF_PACKAGE, relative,
                                    "registered file is absent from the worktree"))
        elif actual != claimed:
            findings.append(finding("file_hash_mismatch", INTEGRITY, SELF_PACKAGE, relative,
                                    "expected %s, found %s" % (claimed[:12], actual[:12])))

    evidence = document.get("evidence") if isinstance(document.get("evidence"), list) else []
    for item in evidence:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            findings.append(finding("receipt_shape", INTEGRITY, SELF_PACKAGE, None,
                                    "evidence entry without a path"))
            continue
        try:
            relative = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("path_unsafe", INTEGRITY, SELF_PACKAGE,
                                    str(item["path"]), "evidence path: %s" % error))
            continue
        claimed = str(item.get("sha256") or "").lower()
        if not HASH.fullmatch(claimed):
            findings.append(finding("hash_format", INTEGRITY, SELF_PACKAGE, relative,
                                    "evidence sha256 must be 64 lowercase hex characters"))
            continue
        target = directory / relative
        try:
            target.resolve().relative_to(directory.resolve())
        except (OSError, ValueError):
            findings.append(finding("path_unsafe", INTEGRITY, SELF_PACKAGE, relative,
                                    "evidence escapes the package directory"))
            continue
        record["evidence"] += 1
        actual = digest_file(target) if target.is_file() else None
        if actual is None:
            findings.append(finding("evidence_missing", INCOMPLETE, SELF_PACKAGE, relative,
                                    "registered evidence is absent"))
        elif actual != claimed:
            findings.append(finding("evidence_hash_mismatch", INTEGRITY, SELF_PACKAGE,
                                    relative, "expected %s, found %s"
                                    % (claimed[:12], actual[:12])))
    return record


def git_tracking(root, paths):
    """Return the set of repository-relative paths git already tracks."""
    if not paths:
        return set()
    try:
        result = subprocess.run(
            ["git", "ls-files", "--", *sorted(paths)],
            cwd=str(root), capture_output=True, text=True, timeout=120, check=False,
            encoding="utf-8", errors="replace")
    except (OSError, subprocess.SubprocessError):
        return set()
    if result.returncode != 0:
        return set()
    return {line.strip().replace("\\", "/") for line in result.stdout.splitlines() if line.strip()}


def build_report(records, findings, root, receipts_dir, manifest_path, scan_rows, benchmarks,
                 native, tolerated, self_record):
    delivered = []
    for identifier in sorted(records):
        for item in records[identifier]["files"]:
            delivered.append({"package": identifier, "path": item["path"],
                              "sha256": item["sha256"],
                              "layer": product_layer(item["path"]),
                              "ok": item["ok"]})
    tracked = git_tracking(root, {row["path"] for row in delivered})
    for row in delivered:
        row["tracked"] = row["path"] in tracked
    report = {
        "schema": SCHEMA,
        "verified_at": None,
        "root": display(root, root) or ".",
        "manifest": display(manifest_path, root),
        "receipts": display(receipts_dir, root),
        "tolerated_metadata": tolerated,
        "self_check": dict(self_record or {}),
        "packages": [{"id": identifier,
                      "status": records[identifier]["status"],
                      "files": len(records[identifier]["files"]),
                      "evidence": len(records[identifier]["evidence"]),
                      "checks": len(records[identifier]["checks"]),
                      "layers": records[identifier]["layers"],
                      "parent_files": len(records[identifier]["parent_files"]),
                      "non_zero_checks": records[identifier]["non_zero_checks"]}
                     for identifier in sorted(records)],
        "files": delivered,
        "scan": scan_rows,
        "benchmarks": benchmarks,
        "native": native,
        "findings": findings,
        "counts": {
            "packages": len(records),
            "files": len(delivered),
            "evidence": sum(len(record["evidence"]) for record in records.values()),
        },
    }
    counts = {INTEGRITY: 0, DEVIATION: 0, INCOMPLETE: 0, "notice": 0}
    for item in findings:
        counts[item["severity"]] = counts.get(item["severity"], 0) + 1
    report["counts"].update(counts)
    return report


def build_reset(report):
    """A layered inventory so any package can be reverted without guesswork."""
    rows = []
    for row in report["files"]:
        rows.append({
            "package": row["package"],
            "layer": row["layer"],
            "path": row["path"],
            "sha256": row["sha256"],
            "tracked": row["tracked"],
            "reset": ("git restore -- " if row["tracked"] else "delete ") + row["path"],
        })
    layers = {}
    for row in rows:
        bucket = layers.setdefault(row["layer"], {"files": 0, "packages": set()})
        bucket["files"] += 1
        bucket["packages"].add(row["package"])
    return {
        "schema": SCHEMA + "-reset",
        "note": "每行是一条可独立执行的复位动作；tracked=true 的文件用 git restore 回到索引版本，"
                "未跟踪文件直接删除。包目录本身不属于产品工程，按任务目录整包保留或删除。",
        "layers": [{"layer": name, "files": value["files"],
                    "packages": sorted(value["packages"])}
                   for name, value in sorted(layers.items())],
        "files": rows,
    }


def render_changes(report):
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(["package", "layer", "path", "sha256", "tracked", "reset"])
    for row in report["files"]:
        writer.writerow([row["package"], row["layer"], row["path"], row["sha256"],
                         "yes" if row["tracked"] else "no",
                         ("git restore -- " if row["tracked"] else "delete ") + row["path"]])
    return buffer.getvalue()


def render_report(report):
    counts = report["counts"]
    lines = ["# NWP 通用具身闭环整批核验报告", ""]
    lines.append("- 核验根：`%s`" % report["root"])
    lines.append("- 清单：`%s`" % report["manifest"])
    lines.append("- 回执：`%s`" % report["receipts"])
    lines.append("- 包 / 文件 / 证据：%d / %d / %d"
                 % (counts["packages"], counts["files"], counts["evidence"]))
    lines.append("- 本包自检：%d 文件 / %d 证据（NWP-16 自身登记项同样逐个复算哈希）"
                 % (report["self_check"].get("files", 0), report["self_check"].get("evidence", 0)))
    lines.append("- 发现：integrity %d、deviation %d、incomplete %d、notice %d"
                 % (counts[INTEGRITY], counts[DEVIATION], counts[INCOMPLETE],
                    counts.get("notice", 0)))
    lines.append("")
    lines.append("## 包状态")
    lines.append("")
    lines.append("| 包 | 状态 | 文件 | 证据 | checks | 层级 | 父哈希 |")
    lines.append("| --- | --- | --- | --- | --- | --- | --- |")
    for row in report["packages"]:
        lines.append("| %s | %s | %d | %d | %d | %s | %d |"
                     % (row["id"], row["status"], row["files"], row["evidence"],
                        row["checks"], ", ".join(row["layers"]) or "-",
                        row["parent_files"]))
    lines.append("")
    lines.append("## 零硬编码扫描")
    lines.append("")
    if report["scan"]:
        lines.append("| 文件 | 行 | 命中 |")
        lines.append("| --- | --- | --- |")
        for row in report["scan"]:
            lines.append("| %s | %d | `%s` |" % (row["path"], row["line"], row["token"]))
    else:
        lines.append("两个受检根目录的出厂源码未命中任何搬运专用字段。")
    lines.append("")
    lines.append("## 四类基准")
    lines.append("")
    lines.append("| 基准 | 预览 | 视图 | 运行 | verdict |")
    lines.append("| --- | --- | --- | --- | --- |")
    for name in BENCHMARK_IDS:
        row = report["benchmarks"]["benchmarks"].get(name)
        if row is None:
            lines.append("| %s | 缺失 | - | - | - |" % name)
            continue
        lines.append("| %s | %s | %s | %s | %s |"
                     % (name, "有" if row["preview"] else "缺",
                        ", ".join(row["views"]) or "-",
                        ", ".join(row["runs"]) or "-", row["verdict"] or "-"))
    lines.append("")
    lines.append("## 原生证据")
    lines.append("")
    lines.append("- 声明 native check：%d" % report["native"]["declared"])
    lines.append("- native-run 记录：%s" % (report["native"]["transcript"] or "缺失"))
    lines.append("")
    lines.append("## 发现明细")
    lines.append("")
    if not report["findings"]:
        lines.append("无。")
    else:
        lines.append("| 严重度 | 代码 | 包 | 路径 | 说明 |")
        lines.append("| --- | --- | --- | --- | --- |")
        for item in report["findings"]:
            lines.append("| %s | %s | %s | %s | %s |"
                         % (item["severity"], item["code"], item["package"] or "-",
                            item["path"] or "-", item["detail"]))
    lines.append("")
    return "\n".join(lines)


def summarize(report):
    counts = report["counts"]
    integrity = [item for item in report["findings"] if item["severity"] == INTEGRITY]
    incomplete = [item for item in report["findings"] if item["severity"] == INCOMPLETE]
    deviation = [item for item in report["findings"] if item["severity"] == DEVIATION]
    if incomplete:
        verdict, code = "incomplete", 2
    elif integrity:
        verdict, code = "failed", 1
    elif deviation and not report["tolerated_metadata"]:
        verdict, code = "deviation", 3
    else:
        verdict, code = "verified", 0
    return {"schema": report["schema"], "verdict": verdict, "exit": code,
            "packages": counts["packages"], "files": counts["files"],
            "evidence": counts["evidence"],
            "integrity": len(integrity), "incomplete": len(incomplete),
            "deviation": len(deviation),
            "notice": counts.get("notice", 0),
            "native": report["native"], "benchmarks": {
                name: {"runs": len(row["runs"]), "preview": row["preview"]}
                for name, row in report["benchmarks"]["benchmarks"].items()},
            "scan": len(report["scan"])}


def prepare_out(out, receipts):
    """Accept a fresh directory, or one holding only this verifier's own outputs.

    The acceptance command writes `--out` inside the receipts tree on purpose,
    so an earlier run's four outputs are overwritten in place; anything else in
    the directory means we would be writing into someone else's data.
    """
    out = Path(out).resolve()
    receipts = Path(receipts).resolve()
    if out == receipts or out in (receipts / name for name in sorted(p.name for p in receipts.iterdir()
                                                                   if p.is_dir())):
        raise InputError("--out must not replace the receipts root or a package directory")
    if out.exists():
        foreign = sorted(path.name for path in out.iterdir() if path.name not in OUTPUT_FILES)
        if foreign:
            raise InputError("--out holds entries this verifier does not own: %s"
                             % ", ".join(foreign[:5]))
    out.mkdir(parents=True, exist_ok=True)
    return out


def write_outputs(target, outputs):
    for name in OUTPUT_FILES:
        payload = outputs[name]
        data = payload if isinstance(payload, bytes) else payload.encode("utf-8")
        (target / name).write_bytes(data)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Read-only verification of the NWP embodiment delivery.")
    parser.add_argument("--receipts", required=True,
                        help="directory holding the NWP-XX package folders")
    parser.add_argument("--manifest", default=str(DEFAULT_MANIFEST),
                        help="work-package manifest (default: the NWP manifest)")
    parser.add_argument("--root", default=str(REPO_ROOT),
                        help="repository root the receipts are relative to")
    parser.add_argument("--out", required=True, help="fresh directory for the report")
    parser.add_argument("--tolerate-metadata", action="store_true",
                        help="downgrade receipt-metadata deviations to notices; "
                             "integrity findings stay fatal")
    arguments = parser.parse_args(argv)

    root = Path(arguments.root).resolve()
    receipts = Path(arguments.receipts).resolve()
    manifest_path = Path(arguments.manifest).resolve()
    if not receipts.is_dir():
        raise InputError("receipts directory is absent: %s" % receipts)

    manifest = load_manifest(manifest_path)
    lineage = package_lineage(manifest)
    findings = []
    pending = []
    records = {}
    for identifier in expected_packages(manifest):
        records[identifier] = inspect_package(
            root, receipts / identifier, identifier, manifest[identifier], findings, pending)

    resolve_parent_chains(root, records, pending, manifest, lineage, findings)
    self_record = verify_self_package(root, receipts, manifest, findings)
    scan_rows = scan_hardcoding(root)
    for row in scan_rows:
        findings.append(finding("hardcoded_task_field", INTEGRITY, None, row["path"],
                                "line %d names %s" % (row["line"], row["token"])))
    benchmarks = (verify_benchmarks(root, receipts, findings)
                  if "NWP-15" in records else {"index": False, "benchmarks": {}, "runs": 0,
                                               "problems": 0, "declared": False})
    native = verify_native(receipts, records, findings)

    report = build_report(records, findings, root, receipts, manifest_path, scan_rows,
                          benchmarks, native, arguments.tolerate_metadata, self_record)
    summary = summarize(report)
    out = prepare_out(arguments.out, receipts)
    write_outputs(out, {
        "summary.json": json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
        "report.md": render_report(report),
        "changes.csv": render_changes(report),
        "reset.json": json.dumps(build_reset(report), ensure_ascii=False, indent=2) + "\n",
    })

    print("verified %d packages, %d files, %d evidence items"
          % (summary["packages"], summary["files"], summary["evidence"]))
    print("self-check %d files, %d evidence items"
          % (self_record["files"], self_record["evidence"]))
    print("integrity %d / deviation %d / incomplete %d / notice %d"
          % (summary["integrity"], summary["deviation"], summary["incomplete"],
             summary["notice"]))
    for item in findings:
        if item["severity"] == "notice":
            continue
        print("  [%s] %s %s %s: %s" % (item["severity"], item["code"],
                                       item["package"] or "-", item["path"] or "-",
                                       item["detail"]))
    print("VERDICT %s (exit %d) -> %s" % (summary["verdict"], summary["exit"], out))
    return summary["exit"]


if __name__ == "__main__":
    try:
        sys.exit(main())
    except InputError as error:
        print("INPUT ERROR: %s" % error, file=sys.stderr)
        sys.exit(2)