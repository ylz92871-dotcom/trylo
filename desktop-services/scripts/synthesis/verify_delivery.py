"""Read-only verification of the body-synthesis work-package delivery.

`verify_delivery.py --receipts <directory> --out <fresh directory>` parses the
WP-01..WP-39 receipts, hashes every registered source file and evidence item,
checks declared check layers and exit codes, cross-checks the nine recorded
cases when they are present, and writes a reset inventory.

A later package may legitimately rewrite a file an earlier package registered.
Such a takeover is accepted only when the later package declares the exact
predecessor bytes in `parentFiles`, its own registration of that file matches
the bytes on disk, the file is whitelisted for both packages, and the earlier
package is an ancestor in the manifest. Anything less keeps the original
`file_hash_mismatch` failure.

The verifier never executes a command found in a receipt, never follows a path
outside the repository or the package directory, and never writes outside
`--out`. Exit codes: 0 complete, 1 integrity failure, 2 incomplete or unusable
input.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import sys


SCHEMA = "trylo-body-delivery-1"
SELF_PACKAGE = "WP-40"
PACKAGE_ID = re.compile(r"^WP-\d{2}$")
HASH = re.compile(r"^[0-9A-Fa-f]{64}$")
WINDOWS_DRIVE = re.compile(r"^[A-Za-z]:")
NATIVE_FILE = re.compile(r"^native[-_.]", re.IGNORECASE)
NATIVE_MARK = re.compile(r"\bnative[- ]run\b", re.IGNORECASE)
MOCK_MARK = re.compile(r"\b(?:mock|fake|stub|fixture|jsdom|happy[- ]dom)\b", re.IGNORECASE)
EXPECTED_RED = re.compile(
    r"(intentional|expected|按预期|预期失败|故意|红测|红灯|变异|mutation|restor|恢复)",
    re.IGNORECASE)

LAYERS = ("unit", "simulation", "service", "cli", "component", "browser", "native")
PRODUCT_LAYERS = ("内核", "服务", "实际 CLI", "组件", "真实桌面")
REQUIRED_KEYS = ("id", "status", "parents", "files", "interfaces", "checks",
                 "evidence", "limitations", "review")
REQUIRED_CASES = ("pivot", "linear", "polar", "elbow", "short",
                  "retry", "blind", "blocked", "exhausted")
CASE_HEAD = ("input", "mcp", "view")
OUTPUT_FILES = ("summary.json", "report.md", "changes.csv", "reset.json")

STATUS_LABELS = {"verified": "通过", "blocked": "阻塞", "failed": "失败", "missing": "缺失"}
SEVERITY_LABELS = {"fail": "失败", "incomplete": "缺项", "warning": "提示"}


class DeliveryError(Exception):
    """Input that cannot be verified at all, as opposed to a failed claim."""


def digest_bytes(data):
    return hashlib.sha256(data).hexdigest()


def digest_file(path):
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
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


def resolve_inside(base, relative, findings, code, package, label):
    """Resolve a relative path under base, rejecting escapes and links outside."""
    try:
        normalized = safe_relative(relative)
    except ValueError as error:
        findings.append(finding(code, "fail", package, str(relative), "%s: %s" % (label, error)))
        return None
    target = base / normalized
    try:
        target.resolve(strict=False).relative_to(base.resolve())
    except (OSError, ValueError):
        findings.append(finding(code, "fail", package, normalized, "%s escapes its base" % label))
        return None
    return normalized, target


def finding(code, severity, package=None, path=None, detail=""):
    return {"code": code, "severity": severity, "package": package,
            "path": path, "detail": detail}


def error_text(error):
    if isinstance(error, OSError):
        return error.__class__.__name__ + (": " + error.strerror if error.strerror else "")
    return error.__class__.__name__ + ": " + str(error)


def display(path, root):
    """A repository-relative label; never expose an absolute machine path."""
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except (OSError, ValueError):
        return path.name


def product_layer(path):
    text = path.lower()
    if text.startswith("desktop-services/toolchain/physical-design/"):
        return "内核"
    if text.startswith("desktop-services/tests/physical-design/"):
        return "内核"
    if text.startswith("desktop-services/"):
        return "服务"
    if text.startswith("new trylo cli/"):
        return "实际 CLI"
    if text.startswith("desktop/src-tauri/") or text.startswith("desktop/src/styles/"):
        return "真实桌面"
    if text == "desktop/src/index.css":
        return "真实桌面"
    if text.startswith("desktop/src/"):
        return "组件"
    if text.startswith("desktop/"):
        return "真实桌面"
    return "未分类"


def load_manifest(path):
    try:
        document = read_json(path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        raise DeliveryError("cannot read manifest %s: %s" % (path.name, error_text(error)))
    if not isinstance(document, dict) or not isinstance(document.get("packages"), list):
        raise DeliveryError("manifest must hold a packages list")
    packages = {}
    for item in document["packages"]:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            raise DeliveryError("manifest package without an id")
        identifier = item["id"]
        if not PACKAGE_ID.fullmatch(identifier):
            raise DeliveryError("invalid manifest package id: %r" % identifier)
        if identifier in packages:
            raise DeliveryError("duplicate manifest package id: %s" % identifier)
        parents = item.get("parents") or []
        if not isinstance(parents, list) or not all(isinstance(value, str) for value in parents):
            raise DeliveryError("invalid parents for %s" % identifier)
        files = []
        for value in item.get("files") or []:
            try:
                files.append(safe_relative(value))
            except ValueError as error:
                raise DeliveryError("invalid file in %s: %s" % (identifier, error))
        packages[identifier] = {
            "id": identifier,
            "title": str(item.get("title") or ""),
            "parents": list(parents),
            "files": files,
        }
    return packages


def expected_packages(manifest):
    if manifest is None:
        return ["WP-%02d" % number for number in range(1, 40)]
    return [identifier for identifier in manifest if identifier != SELF_PACKAGE]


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


def read_parent_files(document, identifier, record, findings):
    """Validate the optional predecessor-byte declarations of one receipt.

    `parentFiles` is a `[{path, sha256}]` list naming the bytes this package
    built on. Entries may point at files the package consumed but did not
    rewrite; only a file the package registers can carry a takeover. Shape
    errors and escapes are failures; they never excuse an upstream mismatch.
    """
    declared = {}
    items = document.get("parentFiles")
    if items is None:
        record["parent_files"] = declared
        return declared
    if not isinstance(items, list):
        findings.append(finding("invalid_parent_files", "fail", identifier, None,
                                "parentFiles must be a list"))
        record["parent_files"] = declared
        return declared
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) \
                or not isinstance(item.get("sha256"), str) \
                or not HASH.fullmatch(item["sha256"]):
            findings.append(finding("invalid_parent_files", "fail", identifier, None,
                                    "expected {path, sha256}"))
            continue
        if item["sha256"] != item["sha256"].lower():
            record["uppercase_hashes"] += 1
        claimed = item["sha256"].lower()
        try:
            path = safe_relative(item["path"])
        except ValueError as error:
            findings.append(finding("invalid_parent_files", "fail", identifier,
                                    str(item["path"]), "parent path: %s" % error))
            continue
        if path in declared:
            findings.append(finding("invalid_parent_files", "fail", identifier, path,
                                    "parent file declared twice"))
            continue
        declared[path] = claimed
    record["parent_files"] = declared
    return declared


def takeover_package(identifier, path, claimed, packages, manifest, lineage):
    """Return the descendant package whose registration replaced these bytes.

    The chain is only accepted with all five facts present: the earlier package
    is a transitive ancestor, the descendant whitelists and registers the file,
    that registration matches the bytes on disk, and `parentFiles` pins exactly
    the earlier claimed hash. The verifier never infers a takeover.
    """
    if manifest is None or identifier not in manifest:
        return None
    for candidate in sorted(packages):
        if candidate == identifier:
            continue
        entry = manifest.get(candidate)
        if entry is None or path not in entry["files"]:
            continue
        if identifier not in lineage.get(candidate, ()):
            continue
        record = packages[candidate]
        if record["result"] == "missing":
            continue
        registered = {item["path"]: item for item in record["files"]}
        target = registered.get(path)
        if target is None or not target["ok"]:
            continue
        if record.get("parent_files", {}).get(path) != claimed:
            continue
        return candidate
    return None


def verify_parent_declarations(packages, manifest, lineage, package_findings):
    """Reject `parentFiles` entries that no ancestor registration can justify."""
    if manifest is None:
        return
    for identifier in sorted(packages):
        record = packages[identifier]
        declared = record.get("parent_files") or {}
        if not declared:
            continue
        known = {}
        for ancestor in lineage.get(identifier, ()):
            ancestor_record = packages.get(ancestor)
            if ancestor_record is None:
                continue
            for item in ancestor_record["files"]:
                known.setdefault(item["path"], set()).add(item["sha256"])
        for path, claimed in sorted(declared.items()):
            if claimed in known.get(path, set()):
                continue
            package_findings[identifier].append(finding(
                "parent_file_unmatched", "fail", identifier, path,
                "no ancestor registered %s at %s" % (path, claimed[:12])))


def verify_native(package, directory, evidence, findings):
    """A native claim needs a real transcript, not a fixture wearing the label."""
    if not any(check.get("layer") == "native" for check in package["checks"]):
        return
    for item in evidence:
        name = Path(item["path"]).name
        if not NATIVE_FILE.match(name):
            continue
        target = directory / item["path"]
        if not item["ok"] or not target.is_file():
            continue
        try:
            content = target.read_bytes()[:262144].decode("utf-8", "replace")
        except OSError:
            continue
        if NATIVE_MARK.search(content) and not MOCK_MARK.search(content):
            return
    findings.append(finding(
        "native_claim_unbacked", "fail", package["id"], None,
        "native layer is not backed by a native-run transcript without mock markers"))


def inspect_package(root, directory, identifier, manifest_entry, pending):
    """Verify one receipt and return its record plus findings.

    A file whose bytes no longer match the claim is not failed here: it is
    queued in `pending` so the caller can first look for a declared downstream
    takeover. Every other claim is decided immediately.
    """
    record = {
        "id": identifier,
        "title": (manifest_entry or {}).get("title") or "",
        "status": None,
        "result": "failed",
        "parents": [],
        "files": [],
        "evidence": [],
        "checks": [],
        "limitations": [],
        "interfaces": [],
        "uppercase_hashes": 0,
        "parent_files": {},
    }
    findings = []
    receipt_path = directory / "receipt.json"
    try:
        document = read_json(receipt_path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        findings.append(finding("invalid_receipt", "fail", identifier, "receipt.json",
                                error_text(error)))
        record["findings"] = [item["code"] for item in findings]
        return record, findings
    if not isinstance(document, dict):
        findings.append(finding("invalid_receipt", "fail", identifier, "receipt.json",
                                "receipt is not a JSON object"))
        record["findings"] = [item["code"] for item in findings]
        return record, findings

    for key in REQUIRED_KEYS:
        if key not in document:
            findings.append(finding("missing_field", "fail", identifier, None, key))

    declared = document.get("id")
    if declared != identifier:
        findings.append(finding("id_mismatch", "fail", identifier, None,
                                "receipt declares %r" % declared))
    status = document.get("status")
    if status not in ("ready", "blocked"):
        findings.append(finding("invalid_status", "fail", identifier, None, repr(status)))
        status = None
    record["status"] = status

    parents = document.get("parents")
    if not isinstance(parents, list) or not all(isinstance(value, str) for value in parents):
        findings.append(finding("invalid_parents", "fail", identifier, None,
                                "parents must be a string list"))
        parents = []
    record["parents"] = parents
    if manifest_entry is not None and set(parents) != set(manifest_entry["parents"]):
        findings.append(finding(
            "parents_mismatch", "fail", identifier, None,
            "declared %s, manifest %s" % (sorted(parents), sorted(manifest_entry["parents"]))))

    for name in ("interfaces", "limitations", "review"):
        value = document.get(name)
        if not isinstance(value, (list, dict, str)):
            findings.append(finding("invalid_field", "fail", identifier, None, name))
    record["interfaces"] = document.get("interfaces") if isinstance(document.get("interfaces"), list) else []
    record["limitations"] = document.get("limitations") if isinstance(document.get("limitations"), list) else []

    allowed = set(manifest_entry["files"]) if manifest_entry else None
    files = document.get("files")
    if not isinstance(files, list):
        findings.append(finding("invalid_files", "fail", identifier, None, "files must be a list"))
        files = []
    seen = set()
    for item in files:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) \
                or not isinstance(item.get("sha256"), str) or not HASH.fullmatch(item["sha256"]):
            findings.append(finding("invalid_file_entry", "fail", identifier, None,
                                    "expected {path, sha256}"))
            continue
        if item["sha256"] != item["sha256"].lower():
            record["uppercase_hashes"] += 1
        claimed = item["sha256"].lower()
        resolved = resolve_inside(root, item["path"], findings,
                                  "path_escape", identifier, "file path")
        if resolved is None:
            continue
        path, target = resolved
        if path in seen:
            findings.append(finding("duplicate_file_entry", "fail", identifier, path,
                                    "registered twice"))
            continue
        seen.add(path)
        entry = {"path": path, "sha256": claimed, "observed": None,
                 "ok": False, "layer": product_layer(path)}
        if allowed is not None and path not in allowed:
            findings.append(finding("file_outside_whitelist", "fail", identifier, path,
                                    "not in the package manifest"))
        if not target.is_file():
            findings.append(finding("missing_file", "fail", identifier, path, "not on disk"))
        else:
            entry["observed"] = digest_file(target)
            entry["ok"] = entry["observed"] == claimed
            if not entry["ok"]:
                pending.append({"package": identifier, "path": path, "claimed": claimed,
                                "observed": entry["observed"], "entry": entry})
        record["files"].append(entry)

    read_parent_files(document, identifier, record, findings)

    evidence = document.get("evidence")
    if not isinstance(evidence, list):
        findings.append(finding("invalid_evidence", "fail", identifier, None,
                                "evidence must be a list"))
        evidence = []
    seen = set()
    for item in evidence:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) \
                or not isinstance(item.get("sha256"), str) or not HASH.fullmatch(item["sha256"]):
            findings.append(finding("invalid_evidence_entry", "fail", identifier, None,
                                    "expected {path, sha256}"))
            continue
        if item["sha256"] != item["sha256"].lower():
            record["uppercase_hashes"] += 1
        claimed = item["sha256"].lower()
        resolved = resolve_inside(directory, item["path"], findings,
                                  "evidence_escape", identifier, "evidence path")
        if resolved is None:
            continue
        path, target = resolved
        if path in seen:
            findings.append(finding("duplicate_evidence_entry", "fail", identifier, path,
                                    "registered twice"))
            continue
        seen.add(path)
        entry = {"path": path, "sha256": claimed, "observed": None, "ok": False}
        if not target.is_file():
            findings.append(finding("missing_evidence", "fail", identifier, path, "not on disk"))
        else:
            entry["observed"] = digest_file(target)
            entry["ok"] = entry["observed"] == claimed
            if not entry["ok"]:
                findings.append(finding("evidence_hash_mismatch", "fail", identifier, path,
                                        "claimed %s, observed %s"
                                        % (claimed[:12], entry["observed"][:12])))
        record["evidence"].append(entry)

    checks = document.get("checks")
    if not isinstance(checks, list):
        findings.append(finding("invalid_checks", "fail", identifier, None,
                                "checks must be a list"))
        checks = []
    for item in checks:
        if not isinstance(item, dict):
            findings.append(finding("invalid_check", "fail", identifier, None,
                                    "check is not an object"))
            continue
        command = item.get("command")
        layer = item.get("layer")
        observed = item.get("observed")
        code = item.get("exitCode")
        if not isinstance(command, str) or not command.strip():
            findings.append(finding("invalid_check", "fail", identifier, None, "empty command"))
            continue
        if not isinstance(observed, str) or not observed.strip():
            findings.append(finding("invalid_check", "fail", identifier, None,
                                    "empty observation"))
        if layer not in LAYERS:
            findings.append(finding("invalid_layer", "fail", identifier, None, repr(layer)))
        if isinstance(code, bool) or not isinstance(code, int) or not 0 <= code <= 255:
            findings.append(finding("invalid_exit_code", "fail", identifier, None, repr(code)))
            code = None
        record["checks"].append({"command": command, "exitCode": code,
                                 "layer": layer, "observed": observed})
    if status == "ready":
        if not record["checks"]:
            findings.append(finding("no_checks", "fail", identifier, None,
                                    "ready receipt has no checks"))
        zero = [check for check in record["checks"] if check["exitCode"] == 0]
        if not zero:
            findings.append(finding("no_passing_check", "fail", identifier, None,
                                    "ready receipt has no zero-exit check"))
        for index, check in enumerate(record["checks"]):
            if check["exitCode"] not in (None, 0) \
                    and not EXPECTED_RED.search(check["observed"] or "") \
                    and not any(later["exitCode"] == 0 for later in record["checks"][index + 1:]):
                findings.append(finding(
                    "red_without_green", "fail", identifier, None,
                    "exit %s at check %d is neither expected-red nor followed by a passing rerun"
                    % (check["exitCode"], index + 1)))
        if not record["evidence"]:
            findings.append(finding("no_evidence", "fail", identifier, None,
                                    "ready receipt has no evidence"))
        if not record["files"]:
            findings.append(finding("no_files", "fail", identifier, None,
                                    "ready receipt registers no file"))

    verify_native(record, directory, record["evidence"], findings)
    return record, findings


def finalize_package(record, findings):
    """Derive the result and finding codes once every claim is decided."""
    status = record["status"]
    failed = any(item["severity"] == "fail" for item in findings)
    if status == "ready":
        record["result"] = "failed" if failed else "verified"
    elif status == "blocked":
        record["result"] = "failed" if failed else "blocked"
    else:
        record["result"] = "failed"
    record["findings"] = [item["code"] for item in findings]


def missing_package(identifier, manifest_entry):
    record = {
        "id": identifier,
        "title": (manifest_entry or {}).get("title") or "",
        "status": None,
        "result": "missing",
        "parents": (manifest_entry or {}).get("parents") or [],
        "files": [],
        "evidence": [],
        "checks": [],
        "limitations": [],
        "interfaces": [],
        "uppercase_hashes": 0,
        "parent_files": {},
        "findings": ["missing_receipt"],
    }
    return record, [finding("missing_receipt", "incomplete", identifier, None,
                            "no receipt.json")]


def resolve_takeovers(pending, packages, manifest, lineage):
    """Accept only takeovers pinned by `parentFiles`; return the rest unchanged.

    A chain may span more than one generation, so the queue is re-read until no
    further claim resolves. Resolution only ever clears a mismatch it can fully
    prove; a partially declared or stale chain keeps its failure.
    """
    unresolved = list(pending)
    while unresolved:
        remaining = []
        for item in unresolved:
            candidate = takeover_package(item["package"], item["path"], item["claimed"],
                                         packages, manifest, lineage)
            if candidate is None:
                remaining.append(item)
                continue
            item["entry"]["ok"] = True
            item["entry"]["superseded_by"] = candidate
        if len(remaining) == len(unresolved):
            break
        unresolved = remaining
    return unresolved


def collect(receipts, root, manifest):
    ids = expected_packages(manifest)
    packages = {}
    package_findings = {}
    pending = []
    for identifier in ids:
        directory = receipts / identifier
        entry = manifest.get(identifier) if manifest else None
        if not directory.is_dir() or not (directory / "receipt.json").is_file():
            record, extra = missing_package(identifier, entry)
            packages[identifier] = record
            package_findings[identifier] = extra
            continue
        try:
            directory.resolve(strict=True).relative_to(receipts.resolve())
        except (OSError, ValueError):
            record, extra = missing_package(identifier, entry)
            packages[identifier] = record
            extra.append(finding("package_escape", "fail", identifier, None,
                                 "package directory resolves outside receipts"))
            package_findings[identifier] = extra
            continue
        record, extra = inspect_package(root, directory, identifier, entry, pending)
        packages[identifier] = record
        package_findings[identifier] = extra

    lineage = package_lineage(manifest) if manifest is not None else {}
    for item in resolve_takeovers(pending, packages, manifest, lineage):
        package_findings[item["package"]].append(finding(
            "file_hash_mismatch", "fail", item["package"], item["path"],
            "claimed %s, observed %s" % (item["claimed"][:12], item["observed"][:12])))
    verify_parent_declarations(packages, manifest, lineage, package_findings)

    for identifier, record in packages.items():
        if record["result"] != "missing":
            finalize_package(record, package_findings.get(identifier, []))
    findings = [item for identifier in ids for item in package_findings.get(identifier, [])]

    known = set(ids)
    for child in sorted(receipts.iterdir()):
        if not child.is_dir() or not PACKAGE_ID.fullmatch(child.name):
            continue
        if child.name in known or child.name == SELF_PACKAGE:
            continue
        findings.append(finding("unexpected_receipt", "warning", child.name, None,
                                "not part of the declared package set"))

    for record in packages.values():
        if record["status"] != "ready":
            continue
        for parent in record["parents"]:
            parent_record = packages.get(parent)
            if parent_record is None:
                findings.append(finding("unknown_parent", "fail", record["id"], None, parent))
            elif parent_record["result"] in ("missing", "blocked"):
                findings.append(finding(
                    "unsupported_ready", "fail", record["id"], None,
                    "parent %s is %s" % (parent, parent_record["result"])))
            elif parent_record["result"] == "failed":
                findings.append(finding(
                    "parent_unverified", "incomplete", record["id"], None,
                    "parent %s has integrity findings" % parent))
    return packages, findings


def close_number(left, right):
    return isinstance(left, (int, float)) and not isinstance(left, bool) \
        and isinstance(right, (int, float)) and not isinstance(right, bool) \
        and abs(left - right) <= 1e-6


def verify_cases(directory):
    """Cross-check the nine recorded cases against index.json and each other."""
    result = {"present": directory.is_dir(), "checked": False, "records": [],
              "verified": 0, "problems": []}
    if not directory.is_dir():
        return result
    index_path = directory / "index.json"
    try:
        index = read_json(index_path)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
        result["problems"].append(finding("cases_index", "fail", None, "cases/index.json",
                                          error_text(error)))
        return result
    if not isinstance(index, dict):
        result["problems"].append(finding("cases_index", "fail", None, "cases/index.json",
                                          "index is not an object"))
        return result
    result["checked"] = True
    for key in REQUIRED_CASES:
        if key not in index:
            result["problems"].append(finding("case_missing", "fail", None,
                                              "cases/%s.json" % key, "missing from index"))
            continue
        entry = index[key]
        record = {"key": key, "sha256": None, "verdict": None, "reason": None,
                  "attempts": 0, "frames": 0, "ok": False}
        result["records"].append(record)
        path = directory / (key + ".json")
        if not isinstance(entry, dict) or not isinstance(entry.get("sha256"), str) \
                or not HASH.fullmatch(entry["sha256"]):
            result["problems"].append(finding("case_index_entry", "fail", None,
                                              "cases/%s.json" % key, "invalid sha256"))
            continue
        record["sha256"] = entry["sha256"].lower()
        record["verdict"] = entry.get("verdict")
        record["reason"] = entry.get("reason")
        if not path.is_file():
            result["problems"].append(finding("case_missing", "fail", None,
                                              "cases/%s.json" % key, "file not on disk"))
            continue
        try:
            raw = path.read_bytes()
            document = json.loads(raw.decode("utf-8"), parse_constant=reject_constant)
        except (OSError, UnicodeDecodeError, ValueError, RecursionError) as error:
            result["problems"].append(finding("case_invalid", "fail", None,
                                              "cases/%s.json" % key, error_text(error)))
            continue
        observed = digest_bytes(raw)
        if observed != entry["sha256"].lower():
            result["problems"].append(finding(
                "case_hash_mismatch", "fail", None, "cases/%s.json" % key,
                "index %s, observed %s" % (entry["sha256"][:12].lower(), observed[:12])))
            continue
        if not isinstance(document, dict) or not all(isinstance(document.get(name), dict)
                                                     for name in CASE_HEAD):
            result["problems"].append(finding("case_shape", "fail", None,
                                              "cases/%s.json" % key,
                                              "expected input, mcp and view objects"))
            continue
        mcp = document["mcp"]
        view = document["view"]
        attempts = mcp.get("attempts")
        traces = view.get("traces")
        index_attempts = entry.get("attempts")
        if not isinstance(attempts, list) or not isinstance(traces, list) \
                or not isinstance(index_attempts, list):
            result["problems"].append(finding("case_shape", "fail", None,
                                              "cases/%s.json" % key,
                                              "attempts and traces must be lists"))
            continue
        if len(attempts) != len(index_attempts) or len(traces) != len(attempts):
            result["problems"].append(finding(
                "case_attempt_count", "fail", None, "cases/%s.json" % key,
                "index %d, mcp %d, traces %d" % (len(index_attempts), len(attempts), len(traces))))
            continue
        if mcp.get("verdict") != entry.get("verdict") or mcp.get("reason") != entry.get("reason"):
            result["problems"].append(finding(
                "case_summary", "fail", None, "cases/%s.json" % key,
                "mcp %r/%r, index %r/%r" % (mcp.get("verdict"), mcp.get("reason"),
                                            entry.get("verdict"), entry.get("reason"))))
            continue
        selected = mcp.get("selected_id")
        if selected is not None and selected not in [item.get("id") for item in attempts]:
            result["problems"].append(finding("case_selection", "fail", None,
                                              "cases/%s.json" % key,
                                              "selected_id is not an attempt"))
            continue
        if mcp.get("verdict") != "pass" and selected is not None:
            result["problems"].append(finding("case_selection", "fail", None,
                                              "cases/%s.json" % key,
                                              "non-passing result selects a model"))
            continue
        summary = view.get("result")
        if not isinstance(summary, dict) \
                or summary.get("verdict") != mcp.get("verdict") \
                or summary.get("reason") != mcp.get("reason") \
                or summary.get("selected_id") != selected:
            result["problems"].append(finding("case_view", "fail", None,
                                              "cases/%s.json" % key,
                                              "view result disagrees with mcp"))
            continue
        record["attempts"] = len(attempts)
        record["frames"] = sum(int(item.get("metrics", {}).get("samples") or 0)
                               for item in attempts if isinstance(item, dict))
        ok = True
        for number, item in enumerate(attempts):
            expected = index_attempts[number]
            trace = traces[number]
            if not isinstance(item, dict) or not isinstance(expected, dict) \
                    or not isinstance(trace, dict):
                ok = False
                break
            if item.get("id") != expected.get("id") \
                    or item.get("choice") != expected.get("choice") \
                    or item.get("reason") != expected.get("reason") \
                    or trace.get("id") != item.get("id") \
                    or len(trace.get("frames") or []) != int(expected.get("frames") or 0) \
                    or int(item.get("metrics", {}).get("samples") or 0) \
                    != int(expected.get("frames") or 0):
                ok = False
                break
            links = item.get("assembly", {}).get("links_mm") or []
            expected_links = expected.get("links") or []
            if len(links) != len(expected_links) \
                    or not all(close_number(left, right)
                               for left, right in zip(links, expected_links)):
                ok = False
                break
        if not ok:
            result["problems"].append(finding("case_attempt", "fail", None,
                                              "cases/%s.json" % key,
                                              "attempt, trace or link disagrees with index"))
            continue
        record["ok"] = True
        result["verified"] += 1
    for key in index:
        if key not in REQUIRED_CASES:
            result["problems"].append(finding("case_unexpected", "warning", None,
                                              "cases/%s.json" % key,
                                              "not part of the nine recorded cases"))
    return result


def reset_inputs(root, receipt_dir):
    candidates = (
        ("docs/workpackages/2026-12-12-body-synthesis", "directory", "合同、40 份派工与任务图"),
        ("_workspace/artifacts/trylo-body-synthesis-20261212/cases", "directory", "九案输入、模型结果与轨迹"),
        ("desktop-services/toolchain/physical-design", "directory", "内核基线，本批未登记改动"),
        ("desktop-services/src/tooling/physical-design", "directory", "服务适配基线"),
        ("desktop/src/components/physical-design", "directory", "组件基线"),
        ("desktop-services/toolchain/physical-design/requirements-simulation.txt", "file", "锁定仿真依赖"),
        ("desktop-services/scripts/package-body-simulation.py", "file", "离线恢复入口"),
        ("desktop-services/scripts/verify-body-simulation.mjs", "file", "双模式 CLI 复验入口"),
        ("new trylo cli/dist", "directory", "CLI 构建产物，复验需要"),
        ("desktop/node_modules", "directory", "桌面组件测试依赖"),
        ("_workspace/cache/embodiment-mj337/Scripts/python.exe", "file", "隔离仿真解释器"),
    )
    rows = []
    for relative, kind, note in candidates:
        path = root / relative
        present = path.is_dir() if kind == "directory" else path.is_file()
        rows.append({"path": relative, "kind": kind, "present": present, "note": note})
    rows.append({"path": display(receipt_dir, root), "kind": "directory",
                 "present": receipt_dir.is_dir(), "note": "39 份回执与证据"})
    return rows


def build_report(receipts, root, manifest):
    packages, findings = collect(receipts, root, manifest)
    layer_rows = []
    for layer in PRODUCT_LAYERS:
        members = sorted(identifier for identifier, record in packages.items()
                         if any(item["layer"] == layer for item in record["files"]))
        files = {item["path"] for record in packages.values()
                 for item in record["files"] if item["layer"] == layer}
        size = 0
        for path in files:
            target = root / path
            if target.is_file():
                size += target.stat().st_size
        layer_rows.append({"layer": layer, "packages": members,
                           "files": len(files), "bytes": size})
    unclassified = sorted({item["path"] for record in packages.values()
                           for item in record["files"] if item["layer"] == "未分类"})
    if unclassified:
        findings.append(finding("unclassified_files", "warning", None, None,
                                "%d files outside the five reset layers" % len(unclassified)))
    uppercase = [(identifier, record["uppercase_hashes"]) for identifier, record in packages.items()
                 if record["uppercase_hashes"]]
    if uppercase:
        findings.append(finding(
            "uppercase_hashes", "warning", None, None,
            "%d hashes in %d receipts use upper-case hex; compared case-insensitively"
            % (sum(count for _, count in uppercase), len(uppercase))))

    checks_by_layer = {layer: {"layer": layer, "checks": 0, "packages": [],
                               "passing": 0, "failing": 0}
                       for layer in LAYERS}
    for identifier, record in packages.items():
        for check in record["checks"]:
            row = checks_by_layer.get(check["layer"])
            if row is None:
                continue
            row["checks"] += 1
            row["passing" if check["exitCode"] == 0 else "failing"] += 1
            if identifier not in row["packages"]:
                row["packages"].append(identifier)

    changes = {}
    for identifier, record in packages.items():
        for item in record["files"]:
            key = item["path"]
            row = changes.setdefault(key, {"path": key, "sha256": item["observed"],
                                           "layer": item["layer"], "packages": [],
                                           "ok": item["ok"]})
            if identifier not in row["packages"]:
                row["packages"].append(identifier)
            if not row["sha256"] or not item["ok"]:
                row["sha256"] = item["observed"]
            row["ok"] = row["ok"] and item["ok"]
    change_rows = [changes[key] for key in sorted(changes)]
    for row in change_rows:
        row["packages"].sort()

    cases_dir = root / "_workspace/artifacts/trylo-body-synthesis-20261212/cases"
    cases = verify_cases(cases_dir)
    findings.extend(cases["problems"])

    reset = {"layers": {}, "missing": []}
    for layer in PRODUCT_LAYERS:
        reset["layers"][layer] = [
            {"path": row["path"], "sha256": row["sha256"], "packages": row["packages"]}
            for row in change_rows if row["layer"] == layer
        ]
    for row in change_rows:
        if row["layer"] == "未分类":
            reset["layers"].setdefault("未分类", []).append(
                {"path": row["path"], "sha256": row["sha256"], "packages": row["packages"]})
    for identifier, record in sorted(packages.items()):
        for item in record["files"]:
            if not item["ok"]:
                reset["missing"].append({"path": item["path"], "package": identifier,
                                         "reason": "hash" if item["observed"] else "absent"})
    reset["inputs"] = reset_inputs(root, receipts)
    for item in reset["inputs"]:
        if not item["present"]:
            findings.append(finding("reset_input_missing", "warning", None, item["path"],
                                    item["note"]))

    counts = {
        "expected": len(packages),
        "present": sum(1 for record in packages.values() if record["result"] != "missing"),
        "verified": sum(1 for record in packages.values() if record["result"] == "verified"),
        "blocked": sum(1 for record in packages.values() if record["result"] == "blocked"),
        "failed": sum(1 for record in packages.values() if record["result"] == "failed"),
        "missing": sum(1 for record in packages.values() if record["result"] == "missing"),
        "files": len(change_rows),
        "evidence": sum(len(record["evidence"]) for record in packages.values()),
        "checks": sum(len(record["checks"]) for record in packages.values()),
        "nonzeroChecks": sum(1 for record in packages.values() for check in record["checks"]
                             if check["exitCode"] not in (0, None)),
    }
    failed_findings = [item for item in findings if item["severity"] == "fail"]
    incomplete_findings = [item for item in findings if item["severity"] == "incomplete"]
    if failed_findings:
        status = "failed"
    elif counts["missing"] or counts["blocked"] or incomplete_findings:
        status = "incomplete"
    else:
        status = "verified"
    if status == "verified" and not cases["checked"]:
        findings.append(finding("cases_not_checked", "warning", None, None,
                                "no recorded case directory was available"))
    order = {"fail": 0, "incomplete": 1, "warning": 2}
    findings.sort(key=lambda item: (order.get(item["severity"], 3), item["package"] or "",
                                    item["path"] or "", item["code"]))
    return {
        "schema": SCHEMA,
        "scope": "receipt integrity, hashes, layers and recorded samples; no command replay",
        "status": status,
        "counts": counts,
        "packages": [packages[key] for key in sorted(packages)],
        "layers": layer_rows,
        "checkLayers": [checks_by_layer[key] for key in LAYERS],
        "changes": change_rows,
        "cases": cases,
        "findings": findings,
        "reset": reset,
        "unclassified": unclassified,
    }


def csv_cell(value):
    text = "" if value is None else str(value)
    if text[:1] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text
    return text


def render_changes(report):
    stream = io.StringIO()
    writer = csv.writer(stream, lineterminator="\n")
    writer.writerow(["layer", "path", "sha256", "packages", "state"])
    for row in report["changes"]:
        writer.writerow([csv_cell(row["layer"]), csv_cell(row["path"]),
                         csv_cell(row["sha256"] or ""),
                         csv_cell(" ".join(row["packages"])),
                         "ok" if row["ok"] else "unverified"])
    return ("\ufeff" + stream.getvalue()).encode("utf-8")


def render_reset(report):
    return (json.dumps({"schema": SCHEMA, "layers": report["reset"]["layers"],
                        "inputs": report["reset"]["inputs"],
                        "missing": report["reset"]["missing"]},
                       ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False)
            + "\n").encode("utf-8")


def summarize(report):
    counts = report["counts"]
    return ("%d/%d 回执，%d 通过，%d 阻塞，%d 失败，%d 缺失" % (
        counts["present"], counts["expected"], counts["verified"], counts["blocked"],
        counts["failed"], counts["missing"]))


def render_report(report):
    lines = ["# 身体合成整批交付核验", ""]
    lines.append("结论：**%s**（%s）。" % (
        {"verified": "通过", "failed": "不通过", "incomplete": "未完成"}[report["status"]],
        summarize(report)))
    lines.append("")
    lines.append("口径：只读解析回执，核对登记文件与证据的 SHA-256、检查层级和退出码、"
                 "路径边界及九案记录；不执行回执中的命令，不重放各包测试，不把结构完整当成产品验收。")
    lines.append("")
    counts = report["counts"]
    lines.append("## 合计")
    lines.append("")
    lines.append("| 项 | 数量 |")
    lines.append("| --- | ---: |")
    for label, key in (("应有回执", "expected"), ("实际回执", "present"),
                       ("通过", "verified"), ("阻塞", "blocked"),
                       ("失败", "failed"), ("缺失", "missing"),
                       ("变动文件", "files"), ("证据文件", "evidence"),
                       ("检查记录", "checks"), ("非零退出检查", "nonzeroChecks")):
        lines.append("| %s | %s |" % (label, counts[key]))
    lines.append("")

    lines.append("## 复位文件分层")
    lines.append("")
    lines.append("| 产品层 | 文件 | 字节 | 回执 |")
    lines.append("| --- | ---: | ---: | --- |")
    for row in report["layers"]:
        lines.append("| %s | %d | %d | %s |" % (
            row["layer"], row["files"], row["bytes"],
            " ".join(row["packages"]) if row["packages"] else "—"))
    lines.append("")
    lines.append("内核与本批 CLI 没有登记改动文件；这两层按仓库基线复位，见下方复位输入。")
    lines.append("")

    lines.append("## 检查层级")
    lines.append("")
    lines.append("| 层级 | 检查 | 零退出 | 非零 | 回执 |")
    lines.append("| --- | ---: | ---: | ---: | --- |")
    for row in report["checkLayers"]:
        lines.append("| %s | %d | %d | %d | %s |" % (
            row["layer"], row["checks"], row["passing"], row["failing"],
            " ".join(row["packages"]) if row["packages"] else "—"))
    lines.append("")

    lines.append("## 回执")
    lines.append("")
    lines.append("| 包 | 状态 | 结果 | 文件 | 证据 | 检查 | 问题 |")
    lines.append("| --- | --- | --- | ---: | ---: | ---: | --- |")
    for record in report["packages"]:
        codes = sorted(set(record["findings"]))
        lines.append("| %s | %s | %s | %d | %d | %d | %s |" % (
            record["id"], record["status"] or "—",
            STATUS_LABELS[record["result"]], len(record["files"]),
            len(record["evidence"]), len(record["checks"]),
            ", ".join(codes) if codes else "—"))
    lines.append("")

    lines.append("## 真实九案")
    lines.append("")
    if not report["cases"]["present"]:
        lines.append("未找到记录样本目录，本次没有核对九案。")
    else:
        lines.append("| 案例 | 总判定 | 尝试 | 帧 | 散列 | 结果 |")
        lines.append("| --- | --- | ---: | ---: | --- | --- |")
        for row in report["cases"]["records"]:
            lines.append("| %s | %s / %s | %d | %d | `%s` | %s |" % (
                row["key"], row["verdict"], row["reason"], row["attempts"], row["frames"],
                (row["sha256"] or "")[:12], "通过" if row["ok"] else "失败"))
    lines.append("")

    lines.append("## 复位清单")
    lines.append("")
    lines.append("按当前字节登记；复位前先核对 SHA-256。完整机器可读清单见 `reset.json`，"
                 "变动表见 `changes.csv`。")
    lines.append("")
    for layer in tuple(PRODUCT_LAYERS) + (("未分类",) if report["unclassified"] else ()):
        entries = report["reset"]["layers"].get(layer, [])
        lines.append("### %s（%d 个文件）" % (layer, len(entries)))
        lines.append("")
        if not entries:
            lines.append("- 无")
        for item in entries:
            lines.append("- `%s` — `%s`（%s）" % (
                item["path"], (item["sha256"] or "缺失")[:12], " ".join(item["packages"])))
        lines.append("")

    lines.append("### 复位输入")
    lines.append("")
    for item in report["reset"]["inputs"]:
        lines.append("- `%s` — %s%s" % (item["path"], item["note"],
                                        "" if item["present"] else "（缺失）"))
    lines.append("")

    lines.append("## 缺项与问题")
    lines.append("")
    grouped = {key: [] for key in ("fail", "incomplete", "warning")}
    for item in report["findings"]:
        grouped[item["severity"]].append(item)
    for severity in ("fail", "incomplete", "warning"):
        items = grouped[severity]
        lines.append("### %s（%d）" % (SEVERITY_LABELS[severity], len(items)))
        lines.append("")
        if not items:
            lines.append("- 无")
        for item in items:
            where = item["package"] or "批次"
            if item["path"]:
                where += " / " + item["path"]
            lines.append("- `%s` %s：%s" % (item["code"], where, item["detail"] or "—"))
        lines.append("")

    lines.append("## 边界")
    lines.append("")
    lines.append("- 本报告只证明回执、散列、层级和记录样本自洽；产品行为需按 HANDOFF 的命令重跑。")
    lines.append("- 所有数据来自本地仿真；没有实物、设备安全、发布或长期学习收益结论。")
    lines.append("- `browser` 证据不是原生桌面；`native` 声明必须有 `native-run` 证据且不含 mock 标记。")
    lines.append("")
    return "\n".join(lines).encode("utf-8")


def render_outputs(report):
    summary = (json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True, allow_nan=False)
               + "\n").encode("utf-8")
    return {"summary.json": summary, "report.md": render_report(report),
            "changes.csv": render_changes(report), "reset.json": render_reset(report)}


def prepare_out(out, receipts):
    target = out.resolve()
    if target == receipts.resolve():
        raise DeliveryError("output directory must not be the receipts directory itself")
    try:
        relative = target.relative_to(receipts.resolve())
    except ValueError:
        pass
    else:
        if relative.parts and PACKAGE_ID.fullmatch(relative.parts[0]) \
                and relative.parts[0] != SELF_PACKAGE:
            raise DeliveryError("output must not be written inside another package directory")
    if target.exists() and not target.is_dir():
        raise DeliveryError("output path is not a directory")
    for name in OUTPUT_FILES:
        if (target / name).exists():
            raise DeliveryError("output directory already holds %s; choose a fresh directory" % name)
    target.mkdir(parents=True, exist_ok=True)
    return target


def write_outputs(target, outputs):
    for name in OUTPUT_FILES:
        path = target / name
        with path.open("xb") as handle:
            handle.write(outputs[name])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipts", required=True, type=Path,
                        help="directory holding WP-XX/receipt.json")
    parser.add_argument("--out", required=True, type=Path,
                        help="fresh directory for summary.json, report.md, changes.csv, reset.json")
    parser.add_argument("--root", type=Path,
                        help="repository root (default: four levels above this script)")
    parser.add_argument("--manifest", type=Path,
                        help="package manifest (default: docs/workpackages/2026-12-12-body-synthesis/manifest.json)")
    args = parser.parse_args(argv)

    root = (args.root or Path(__file__).resolve().parents[3]).resolve()
    receipts = args.receipts.resolve()
    if not receipts.is_dir():
        print("verify_delivery: no receipts directory: %s" % args.receipts, file=sys.stderr)
        return 2
    manifest_path = args.manifest
    if manifest_path is None:
        default = root / "docs/workpackages/2026-12-12-body-synthesis/manifest.json"
        manifest_path = default if default.is_file() else None
    try:
        manifest = load_manifest(manifest_path) if manifest_path is not None else None
        target = prepare_out(args.out, receipts)
        report = build_report(receipts, root, manifest)
        outputs = render_outputs(report)
        write_outputs(target, outputs)
    except DeliveryError as error:
        print("verify_delivery: %s" % error, file=sys.stderr)
        return 2
    except OSError as error:
        print("verify_delivery: %s" % error_text(error), file=sys.stderr)
        return 2

    counts = report["counts"]
    print("delivery %s: expected %d, present %d, verified %d, blocked %d, "
          "failed %d, missing %d; %d findings (%d failed)" % (
              report["status"], counts["expected"], counts["present"],
              counts["verified"], counts["blocked"], counts["failed"],
              counts["missing"], len(report["findings"]),
              sum(1 for item in report["findings"] if item["severity"] == "fail")))
    if report["status"] == "failed":
        return 1
    if report["status"] == "incomplete":
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
