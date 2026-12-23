"""Delivery verification must reject missing, tampered and mislabelled claims.

Fixtures are synthetic repositories under a temporary directory. The suite does
not read `_workspace` samples or the real receipts, so it stays independent of
the machine that produced the delivery.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parent / "verify_delivery.py"
SCRATCH_ROOT = Path(__file__).resolve().parents[3] / "_workspace" / "tmp" / "wp-40-verify"
CASES = Path("_workspace") / "artifacts" / "trylo-body-synthesis-20261212" / "cases"
CASE_KEYS = ("pivot", "linear", "polar", "elbow", "short",
             "retry", "blind", "blocked", "exhausted")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    write(path, (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


class Fixture:
    """A minimal repository with a manifest, receipts, sources and evidence."""

    def __init__(self, base):
        self.root = Path(base) / "repo"
        self.receipts = self.root / "_workspace" / "tasks" / "delivery"
        self.manifest_path = self.root / "docs" / "workpackages" / "test" / "manifest.json"
        self.packages = []
        for relative in ("docs/workpackages/2026-12-12-body-synthesis",
                         "desktop/src/components/physical-design",
                         "new trylo cli/dist", "desktop/node_modules",
                         "_workspace/cache/embodiment-mj337/Scripts"):
            (self.root / relative).mkdir(parents=True, exist_ok=True)
        for relative in ("desktop-services/toolchain/physical-design/requirements-simulation.txt",
                         "desktop-services/scripts/package-body-simulation.py",
                         "desktop-services/scripts/verify-body-simulation.mjs",
                         "_workspace/cache/embodiment-mj337/Scripts/python.exe"):
            write(self.root / relative, b"stub\n")

    def add(self, identifier, parents=(), files=None, evidence=None, checks=None,
            status="ready", review=None, allowed=None, title="fixture", parent_files=None):
        files = {"desktop-services/toolchain/physical-design/%s.py" % identifier.lower():
                 b"value = 1\n"} if files is None else files
        evidence = {"checks.txt": b"ok\n"} if evidence is None else evidence
        checks = [{"command": "python -m unittest", "exitCode": 0,
                   "layer": "unit", "observed": "ok"}] if checks is None else checks
        package_dir = self.receipts / identifier
        package_dir.mkdir(parents=True, exist_ok=True)
        file_entries = []
        for relative, data in files.items():
            write(self.root / relative, data)
            file_entries.append({"path": relative, "sha256": digest(data)})
        evidence_entries = []
        for name, data in evidence.items():
            write(package_dir / name, data)
            evidence_entries.append({"path": name, "sha256": digest(data)})
        self.packages.append({
            "id": identifier,
            "title": title,
            "parents": list(parents),
            "files": list(files) if allowed is None else list(allowed),
        })
        receipt = {
            "id": identifier,
            "status": status,
            "parents": list(parents),
            "files": file_entries,
            "interfaces": ["fixture"],
            "checks": checks,
            "evidence": evidence_entries,
            "limitations": [],
            "review": ["fixture"] if review is None else review,
        }
        if parent_files is not None:
            receipt["parentFiles"] = parent_files
        write_json(package_dir / "receipt.json", receipt)
        return package_dir

    def write_manifest(self):
        write_json(self.manifest_path, {"version": "test", "packages": self.packages})

    def receipt(self, identifier):
        return read_json(self.receipts / identifier / "receipt.json")

    def edit_receipt(self, identifier, edit):
        path = self.receipts / identifier / "receipt.json"
        document = read_json(path)
        edit(document)
        write_json(path, document)

    def add_evidence(self, identifier, name, data):
        write(self.receipts / identifier / name, data)
        self.edit_receipt(identifier, lambda document: document["evidence"].append(
            {"path": name, "sha256": digest(data)}))

    def run(self, out=None, *arguments):
        self.write_manifest()
        target = Path(out) if out is not None else self.root / "out"
        command = [sys.executable, "-I", "-B", str(SCRIPT),
                   "--receipts", str(self.receipts), "--out", str(target),
                   "--root", str(self.root), "--manifest", str(self.manifest_path),
                   *arguments]
        completed = subprocess.run(command, capture_output=True, text=True,
                                   encoding="utf-8", errors="replace", timeout=180)
        return completed, target


def summary(out):
    return read_json(out / "summary.json")


def codes(result):
    return {item["code"] for item in result["findings"]}


def make_cases(root):
    """Nine minimal, internally consistent recordings for the case cross-check."""
    directory = Path(root) / CASES
    index = {}
    specs = {
        "pivot": ("pass", "verified", [("a" * 20, "minimum_actuators", "verified", True)]),
        "linear": ("pass", "verified", [("b" * 20, "minimum_actuators", "verified", True)]),
        "polar": ("pass", "verified", [("c" * 20, "minimum_actuators", "no_grasp", False),
                                       ("d" * 20, "increase_grip", "verified", True)]),
        "elbow": ("pass", "verified", [("e" * 20, "minimum_actuators", "verified", True)]),
        "short": ("pass", "verified", [("f" * 20, "minimum_actuators", "verified", True)]),
        "retry": ("pass", "verified", [("1" * 20, "minimum_actuators", "slip", False),
                                       ("2" * 20, "change_chain", "verified", True)]),
        "blind": ("unknown", "missing_observation", []),
        "blocked": ("fail", "unreachable", []),
        "exhausted": ("fail", "exhausted", [("3" * 20, "minimum_actuators", "no_grasp", False)]),
    }
    for key in CASE_KEYS:
        verdict, reason, attempts = specs[key]
        mcp_attempts, traces, index_attempts, selected = [], [], [], None
        for identifier, choice, attempt_reason, passing in attempts:
            frames = [{"t_ms": number * 10} for number in range(2)]
            mcp_attempts.append({
                "id": identifier, "choice": choice, "reason": attempt_reason,
                "verdict": "pass" if passing else "fail",
                "assembly": {"links_mm": [170.0]},
                "metrics": {"samples": len(frames)},
            })
            traces.append({"id": identifier, "axes": [], "frames": frames})
            index_attempts.append({"id": identifier, "choice": choice,
                                   "reason": attempt_reason, "links": [170.0],
                                   "frames": len(frames)})
            if passing:
                selected = identifier
        document = {
            "input": {"task": {"start_mm": [-80, 0], "target_mm": [80, 0]}},
            "mcp": {"scope": "simulation", "task": {}, "attempts": mcp_attempts,
                    "selected_id": selected, "verdict": verdict, "reason": reason},
            "view": {"result": {"verdict": verdict, "reason": reason,
                                "selected_id": selected}, "traces": traces},
        }
        raw = json.dumps(document, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode("utf-8")
        write(directory / (key + ".json"), raw)
        index[key] = {"sha256": digest(raw), "verdict": verdict, "reason": reason,
                      "attempts": index_attempts}
    write_json(directory / "index.json", index)
    return directory


class DeliveryTest(unittest.TestCase):
    def setUp(self):
        SCRATCH_ROOT.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(
            prefix="case-", dir=SCRATCH_ROOT, ignore_cleanup_errors=True)
        self.base = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def two(self):
        fixture = Fixture(self.base)
        fixture.add("WP-01")
        fixture.add("WP-02", ["WP-01"],
                    files={"desktop-services/src/tooling/physical-design/manual.mjs":
                           b"export const manual = 1\n"})
        return fixture

    SHARED = "desktop-services/tooling/physical-design/shared.py"

    def takeover(self, declared=True, parent_sha=None, child_allowed=None,
                 disk=None, parents=("WP-01",)):
        """WP-01 registers the old bytes; WP-02 rewrites the same file.

        `declared` False omits `parentFiles`, a string installs a malformed
        value, and `disk` overwrites the bytes after both receipts exist.
        """
        fixture = Fixture(self.base)
        old = b"value = 1\n"
        new = b"value = 2\n"
        fixture.add("WP-01", files={self.SHARED: old})
        parent_files = None
        if declared is True:
            parent_files = [{"path": self.SHARED,
                             "sha256": parent_sha or digest(old)}]
        elif isinstance(declared, (str, list)):
            parent_files = declared
        fixture.add("WP-02", list(parents), files={self.SHARED: new},
                    allowed=child_allowed, parent_files=parent_files)
        if disk is not None:
            write(fixture.root / self.SHARED, disk)
        return fixture

    def test_complete_delivery_passes(self):
        fixture = self.two()
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        result = summary(out)
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["counts"]["verified"], 2)
        for name in ("summary.json", "report.md", "changes.csv", "reset.json"):
            self.assertTrue((out / name).is_file(), name)
        layers = {row["layer"]: row["files"] for row in result["layers"]}
        self.assertEqual(layers["内核"], 1)
        self.assertEqual(layers["服务"], 1)
        self.assertNotIn(str(fixture.root), (out / "report.md").read_text("utf-8"))

    def test_missing_package_is_incomplete(self):
        fixture = self.two()
        (fixture.receipts / "WP-02").rename(fixture.receipts / "WP-02.hidden")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 2)
        result = summary(out)
        self.assertEqual(result["status"], "incomplete")
        self.assertEqual(result["counts"]["missing"], 1)
        self.assertIn("missing_receipt", codes(result))

    def test_tampered_file_hash_is_failure(self):
        fixture = self.two()
        write(fixture.root / "desktop-services/toolchain/physical-design/wp-01.py", b"value = 2\n")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(summary(out)["status"], "failed")
        self.assertIn("file_hash_mismatch", codes(summary(out)))

    def test_tampered_evidence_hash_is_failure(self):
        fixture = self.two()
        write(fixture.receipts / "WP-01" / "checks.txt", b"changed\n")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("evidence_hash_mismatch", codes(summary(out)))

    def test_file_path_escape_is_rejected(self):
        fixture = self.two()
        outside = self.base / "outside.py"
        write(outside, b"outside\n")
        fixture.edit_receipt("WP-01", lambda document: document["files"].append(
            {"path": "../outside.py", "sha256": digest(b"outside\n")}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("path_escape", codes(summary(out)))
        self.assertTrue(outside.is_file())

    def test_absolute_path_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document["files"].append(
            {"path": "C:/Windows/win.ini", "sha256": digest(b"x")}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("path_escape", codes(summary(out)))

    def test_evidence_path_escape_is_rejected(self):
        fixture = self.two()
        escape = fixture.receipts.parent / "escape.txt"
        write(escape, b"escape\n")
        fixture.edit_receipt("WP-01", lambda document: document["evidence"].append(
            {"path": "../../escape.txt", "sha256": digest(b"escape\n")}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("evidence_escape", codes(summary(out)))

    def test_file_outside_whitelist_is_rejected(self):
        fixture = self.two()
        extra = "desktop-services/toolchain/physical-design/extra.py"
        write(fixture.root / extra, b"extra = 1\n")
        fixture.edit_receipt("WP-01", lambda document: document["files"].append(
            {"path": extra, "sha256": digest(b"extra = 1\n")}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("file_outside_whitelist", codes(summary(out)))

    def test_declared_takeover_chain_is_accepted(self):
        fixture = self.takeover()
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        result = summary(out)
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["counts"]["verified"], 2)
        self.assertNotIn("file_hash_mismatch", codes(result))
        parent = next(item for item in result["packages"] if item["id"] == "WP-01")
        entry = next(item for item in parent["files"] if item["path"] == self.SHARED)
        self.assertTrue(entry["ok"])
        self.assertEqual(entry["superseded_by"], "WP-02")

    def test_takeover_without_parent_files_is_rejected(self):
        fixture = self.takeover(declared=False)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_hash_mismatch", codes(result))
        parent = next(item for item in result["packages"] if item["id"] == "WP-01")
        self.assertFalse(next(item for item in parent["files"]
                              if item["path"] == self.SHARED)["ok"])

    def test_takeover_with_wrong_parent_hash_is_rejected(self):
        fixture = self.takeover(parent_sha="0" * 64)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_hash_mismatch", codes(result))
        self.assertIn("parent_file_unmatched", codes(result))

    def test_takeover_by_unlisted_package_is_rejected(self):
        fixture = self.takeover(child_allowed=[])
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_outside_whitelist", codes(result))
        self.assertIn("file_hash_mismatch", codes(result))

    def test_takeover_with_changed_disk_bytes_is_rejected(self):
        fixture = self.takeover(disk=b"value = 3\n")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_hash_mismatch", codes(result))
        child = next(item for item in result["packages"] if item["id"] == "WP-02")
        self.assertFalse(next(item for item in child["files"]
                              if item["path"] == self.SHARED)["ok"])

    def test_takeover_from_non_ancestor_is_rejected(self):
        fixture = self.takeover(parents=())
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_hash_mismatch", codes(result))
        self.assertIn("parent_file_unmatched", codes(result))

    def test_takeover_without_child_registration_is_rejected(self):
        fixture = Fixture(self.base)
        old, new = b"value = 1\n", b"value = 2\n"
        other = "desktop-services/tooling/physical-design/other.py"
        fixture.add("WP-01", files={self.SHARED: old})
        fixture.add("WP-02", ["WP-01"], files={other: b"other = 1\n"},
                    parent_files=[{"path": self.SHARED, "sha256": digest(old)}])
        write(fixture.root / self.SHARED, new)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("file_hash_mismatch", codes(result))
        self.assertNotIn("parent_file_unmatched", codes(result))

    def test_consumed_parent_file_declaration_is_allowed(self):
        fixture = Fixture(self.base)
        consumed = "desktop-services/tooling/physical-design/campaign.py"
        fixture.add("WP-01", files={consumed: b"value = 1\n"})
        fixture.add("WP-02", ["WP-01"],
                    files={"desktop-services/tooling/physical-design/transfer.py":
                           b"transfer = 1\n"},
                    parent_files=[{"path": consumed, "sha256": digest(b"value = 1\n")}])
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertNotIn("invalid_parent_files", codes(summary(out)))
        self.assertNotIn("parent_file_unmatched", codes(summary(out)))

    def test_malformed_parent_files_is_rejected(self):
        fixture = self.takeover(declared="not-a-list")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("invalid_parent_files", codes(result))
        self.assertIn("file_hash_mismatch", codes(result))

    def test_parent_file_path_escape_is_rejected(self):
        fixture = self.takeover(declared=[{"path": "../outside.py", "sha256": "0" * 64}])
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        result = summary(out)
        self.assertIn("invalid_parent_files", codes(result))
        self.assertIn("file_hash_mismatch", codes(result))

    def test_two_generation_takeover_chain_is_accepted(self):
        fixture = Fixture(self.base)
        first, second, third = b"value = 1\n", b"value = 2\n", b"value = 3\n"
        fixture.add("WP-01", files={self.SHARED: first})
        fixture.add("WP-02", ["WP-01"], files={self.SHARED: second},
                    parent_files=[{"path": self.SHARED, "sha256": digest(first)}])
        fixture.add("WP-03", ["WP-02"], files={self.SHARED: third},
                    parent_files=[{"path": self.SHARED, "sha256": digest(second)}])
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        result = summary(out)
        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["counts"]["verified"], 3)
        self.assertNotIn("file_hash_mismatch", codes(result))

    def test_mock_labelled_native_is_rejected(self):
        fixture = self.two()
        fixture.add_evidence("WP-01", "native-run.json",
                             b'{"native-run": true, "scope": "mock fixture"}\n')
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": "start desktop", "exitCode": 0, "layer": "native",
             "observed": "window opened"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("native_claim_unbacked", codes(summary(out)))

    def test_native_claim_without_transcript_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": "start desktop", "exitCode": 0, "layer": "native",
             "observed": "window opened"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("native_claim_unbacked", codes(summary(out)))

    def test_native_transcript_passes(self):
        fixture = self.two()
        fixture.add_evidence("WP-01", "native-run.json",
                             b'{"native-run": true, "surface": "tauri desktop window"}\n')
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": "start desktop", "exitCode": 0, "layer": "native",
             "observed": "window opened"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertNotIn("native_claim_unbacked", codes(summary(out)))

    def test_ready_with_only_failing_check_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document.update(checks=[
            {"command": "python -m unittest", "exitCode": 1,
             "layer": "unit", "observed": "failed"}]))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("no_passing_check", codes(summary(out)))

    def test_failing_check_without_later_pass_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": "python -m unittest", "exitCode": 1,
             "layer": "unit", "observed": "failed"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("red_without_green", codes(summary(out)))

    def test_expected_red_then_restore_is_allowed(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": "python -m unittest", "exitCode": 1, "layer": "unit",
             "observed": "intentional mutation; restored original bytes"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_blocked_receipt_is_incomplete(self):
        fixture = Fixture(self.base / "single")
        fixture.add("WP-01", status="blocked")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 2)
        result = summary(out)
        self.assertEqual(result["status"], "incomplete")
        self.assertEqual(result["packages"][0]["result"], "blocked")

    def test_ready_child_of_blocked_parent_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document.update(status="blocked"))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("unsupported_ready", codes(summary(out)))

    def test_receipt_commands_are_never_executed(self):
        fixture = self.two()
        sentinel = self.base / "sentinel.txt"
        command = 'powershell -NoProfile -Command "Set-Content -Path %s -Value executed"' % sentinel
        fixture.edit_receipt("WP-01", lambda document: document["checks"].append(
            {"command": command, "exitCode": 0, "layer": "unit", "observed": "not run"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertFalse(sentinel.exists())
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("import subprocess", source)
        self.assertNotIn("os.system", source)

    def test_output_directory_is_not_overwritten(self):
        fixture = self.two()
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0)
        before = (out / "report.md").read_bytes()
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 2)
        self.assertEqual((out / "report.md").read_bytes(), before)

    def test_output_inside_another_package_is_rejected(self):
        fixture = self.two()
        out = fixture.receipts / "WP-01" / "report"
        completed, _ = fixture.run(out)
        self.assertEqual(completed.returncode, 2)

    def test_nine_cases_are_cross_checked(self):
        fixture = self.two()
        make_cases(fixture.root)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        result = summary(out)
        self.assertEqual(result["cases"]["verified"], 9)

    def test_case_hash_mismatch_is_rejected(self):
        fixture = self.two()
        directory = make_cases(fixture.root)
        index = read_json(directory / "index.json")
        index["pivot"]["sha256"] = "0" * 64
        write_json(directory / "index.json", index)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("case_hash_mismatch", codes(summary(out)))

    def test_case_summary_mismatch_is_rejected(self):
        fixture = self.two()
        directory = make_cases(fixture.root)
        document = read_json(directory / "pivot.json")
        document["mcp"]["verdict"] = "fail"
        raw = json.dumps(document, ensure_ascii=False, sort_keys=True,
                         separators=(",", ":")).encode("utf-8")
        write(directory / "pivot.json", raw)
        index = read_json(directory / "index.json")
        index["pivot"]["sha256"] = digest(raw)
        write_json(directory / "index.json", index)
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("case_summary", codes(summary(out)))

    def test_missing_case_file_is_rejected(self):
        fixture = self.two()
        directory = make_cases(fixture.root)
        (directory / "blind.json").rename(directory / "blind.hidden")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("case_missing", codes(summary(out)))

    def test_uppercase_hash_is_accepted_with_warning(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: [
            item.update(sha256=item["sha256"].upper()) for item in document["files"]])
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertIn("uppercase_hashes", codes(summary(out)))

    def test_zero_byte_evidence_is_allowed(self):
        fixture = self.two()
        fixture.add_evidence("WP-01", "empty.log", b"")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_review_object_is_allowed(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document.update(
            review={"体验": "ok", "权限": "ok"}))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_invalid_receipt_json_is_rejected(self):
        fixture = self.two()
        write(fixture.receipts / "WP-01" / "receipt.json", b"{")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("invalid_receipt", codes(summary(out)))

    def test_receipt_id_mismatch_is_rejected(self):
        fixture = self.two()
        fixture.edit_receipt("WP-01", lambda document: document.update(id="WP-99"))
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("id_mismatch", codes(summary(out)))

    def test_missing_evidence_is_rejected(self):
        fixture = self.two()
        (fixture.receipts / "WP-01" / "checks.txt").rename(
            fixture.receipts / "WP-01" / "checks.hidden")
        completed, out = fixture.run()
        self.assertEqual(completed.returncode, 1)
        self.assertIn("missing_evidence", codes(summary(out)))

    def test_identical_inputs_render_identical_reports(self):
        fixture = self.two()
        first, out_one = fixture.run(self.base / "out-a")
        second, out_two = fixture.run(self.base / "out-b")
        self.assertEqual(first.returncode, 0)
        self.assertEqual(second.returncode, 0)
        for name in ("summary.json", "report.md", "changes.csv", "reset.json"):
            self.assertEqual((out_one / name).read_bytes(), (out_two / name).read_bytes(), name)


if __name__ == "__main__":
    unittest.main()
