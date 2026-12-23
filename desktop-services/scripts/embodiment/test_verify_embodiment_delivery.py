"""NWP-16 acceptance: adversarial coverage of `verify_embodiment_delivery`.

Every test builds a small repository-shaped fixture, runs the verifier through
its real `main()`, and then breaks exactly one fact. The expected verdict and
exit code are asserted, so a verifier that stops noticing a mutation fails here
before it can sign a batch.

The benchmark cases reuse one real `carry-pass` run produced by NWP-15 (scene,
replay index, replay frames, MJCF, controller and its sealed receipt), copied
into the fixture root. That keeps the "one byte changed" cases pointed at real
engine output instead of a hand-written receipt the reader was never asked to
accept.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
REPO_ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(SCRIPTS))

import verify_embodiment_delivery as verify  # noqa: E402

SCRATCH = REPO_ROOT / "_workspace" / "tmp" / "NWP-16" / "unittest"
SCRATCH_PARENT = SCRATCH.parent
RUN_ROOT = None
SOURCE_RUN = (REPO_ROOT / "_workspace" / "tasks" / "trylo-universal-embodiment-20261213"
              / "NWP-15" / "benchmarks" / "carry" / "workspace"
              / ".trylo" / "out" / "embodiment" / "runs" / "carry-pass")
PANEL = "desktop/src/components/embodiment/panel.ts"
KERNEL = "desktop-services/toolchain/embodiment/kernel.py"
SCENE = ".trylo/out/embodiment/runs/carry-pass/scene.v1.json"
RUN_RECEIPT = ".trylo/out/embodiment/runs/carry-pass/receipt.json"
PREVIEW = ".trylo/out/embodiment/previews/preview.json"


def setUpModule():
    """Each run gets its own scratch tree.

    Reusing one directory made the suite depend on Windows being able to delete
    the previous run's files while an antivirus scan still held them; a fresh
    tree per run removes that coupling entirely.
    """
    global RUN_ROOT
    SCRATCH_PARENT.mkdir(parents=True, exist_ok=True)
    for stale in SCRATCH_PARENT.glob("nwp16-verify-*"):
        remove_tree(stale, attempts=2, strict=False)
    RUN_ROOT = Path(tempfile.mkdtemp(prefix="nwp16-verify-", dir=str(SCRATCH_PARENT)))


def tearDownModule():
    remove_tree(RUN_ROOT, attempts=4, strict=False)


def remove_tree(path, attempts=4, strict=True):
    """Retire a path by renaming it, then try to free the bytes.

    On Windows an antivirus or indexer can hold a read handle on a freshly
    written file. ``unlink`` then succeeds but leaves the entry "delete
    pending": the verifier still resolves the name and the test silently
    checks the wrong state, while ``rmtree`` reports WinError 145. A rename
    needs only DELETE access and retires the name atomically, so every later
    lookup sees the file as gone whatever the other process is doing.
    """
    if path is None:
        return
    path = Path(path)
    if not path.exists():
        return
    grave = path.with_name("%s.retired-%d-%d" % (path.name, os.getpid(), int(time.time() * 1000)))
    for attempt in range(attempts):
        try:
            os.replace(str(path), str(grave))
            break
        except OSError:
            if attempt == attempts - 1:
                if strict:
                    raise
                return
            time.sleep(0.2 * (attempt + 1))
    shutil.rmtree(grave, ignore_errors=True)
    with contextlib.suppress(OSError):
        grave.unlink()


def digest(path):
    return verify.digest_file(Path(path))


def write(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def write_json(path, body):
    return write(path, json.dumps(body, ensure_ascii=False, indent=2) + "\n")


def make_receipt(identifier, parents, files, parent_files=None, layer="unit",
                 status="ready", extra_checks=None):
    checks = [{"command": "python -m unittest", "exitCode": 0,
               "observed": "ok", "layer": layer}]
    checks.extend(extra_checks or [])
    return {
        "id": identifier,
        "title": identifier,
        "status": status,
        "parents": list(parents),
        "parentFiles": list(parent_files or []),
        "files": list(files),
        "interfaces": ["fixture"],
        "checks": checks,
        "evidence": [],
        "limitations": [],
        "review": ["experience", "permission", "readability", "maintainability",
                   "architecture", "correctness", "safety", "supply", "evidence"],
    }


class Fixture:
    """One throwaway repository plus the helpers the tests mutate."""

    def __init__(self, name, packages=2, benchmark=False):
        self.root = RUN_ROOT / name
        self.root.mkdir(parents=True)
        self.receipts = self.root / "receipts"
        self.manifest = self.root / "docs" / "manifest.json"
        self.panels = {name: None}
        # The scan roots must exist so a clean fixture has nothing to report.
        for relative in verify.SCAN_ROOTS:
            (self.root / relative).mkdir(parents=True, exist_ok=True)
        self.packages = {}
        for index in range(1, packages + 1):
            self.add_package("NWP-%02d" % index)
        if benchmark:
            self.add_benchmark()

    # -- construction -----------------------------------------------------
    def add_package(self, identifier, files=None, parents=None, parent_files=None,
                    layer="unit", status="ready", evidence=None):
        files = files if files is not None else [
            {"path": PANEL if identifier.endswith("01") else
                     "desktop/src/components/embodiment/part-%s.ts" % identifier[-2:],
             "sha256": None},
        ]
        parents = parents if parents is not None else (
            [] if identifier.endswith("01") else ["NWP-01"])
        registered = []
        for item in files:
            path = self.root / item["path"]
            if item["sha256"] is None:
                if not path.exists():
                    write(path, "// %s\n" % identifier)
                item = {"path": item["path"], "sha256": digest(path)}
            registered.append(item)
        document = make_receipt(identifier, parents, registered, parent_files, layer, status)
        document["evidence"] = list(evidence or [])
        write_json(self.receipts / identifier / "receipt.json", document)
        self.packages[identifier] = {"files": registered, "parents": list(parents)}
        self._write_manifest()
        return document

    def update_package(self, identifier, **changes):
        path = self.receipts / identifier / "receipt.json"
        document = json.loads(path.read_text(encoding="utf-8"))
        for key, value in changes.items():
            if callable(value):
                value(document)
            else:
                document[key] = value
        write_json(path, document)
        return document

    def add_evidence(self, identifier, relative, text="log\n"):
        target = write(self.receipts / identifier / relative, text)
        document = json.loads((self.receipts / identifier / "receipt.json")
                              .read_text(encoding="utf-8"))
        document["evidence"].append({"path": relative, "sha256": digest(target)})
        write_json(self.receipts / identifier / "receipt.json", document)
        return target

    def _write_manifest(self):
        packages = []
        for identifier in sorted(self.packages):
            packages.append({"id": identifier, "title": identifier,
                             "parents": self.packages[identifier]["parents"],
                             "files": [item["path"] for item in self.packages[identifier]["files"]]})
        write_json(self.manifest, {"version": "fixture", "packages": packages})

    def add_benchmark(self):
        if not SOURCE_RUN.is_dir():
            raise AssertionError("the NWP-15 carry run is required as fixture material: %s"
                                 % SOURCE_RUN)
        entries = []
        self.workspaces = {}
        for name in verify.BENCHMARK_IDS:
            workspace = self.root / "_workspace" / "bench" / name / "workspace"
            runs = workspace / ".trylo" / "out" / "embodiment" / "runs"
            runs.mkdir(parents=True, exist_ok=True)
            shutil.copytree(SOURCE_RUN, runs / "carry-pass")
            write_json(workspace / PREVIEW, {
                "schema": verify.BENCHMARK_PREVIEW_SCHEMA,
                "previewId": "fixture-" + name,
                "title": name,
                "layout": "single",
                "primaryViewId": "stage",
                "truthBadge": {"hasSimulatedEvidence": True, "hasCustomArtifacts": False,
                               "verdict": "pass",
                               "receiptPaths": [".trylo/out/embodiment/runs/carry-pass/receipt.json"]},
                "views": [{"kind": "universal-3d", "id": "stage", "title": "stage",
                           "runId": "carry-pass"},
                          {"kind": "telemetry-lab", "id": "lab", "title": "lab",
                           "runId": "carry-pass", "charts": []},
                          {"kind": "iteration-diff", "id": "diff", "title": "diff",
                           "runIds": ["carry-pass"], "summaryRows": []},
                          {"kind": "rendered-media", "id": "frames", "title": "frames",
                           "runId": "carry-pass", "items": []},
                          {"kind": "cad-model", "id": "cad", "title": "cad",
                           "runId": "carry-pass", "meshes": []},
                          {"kind": "custom-web", "id": "web", "title": "web",
                           "runId": "carry-pass", "url": "about:blank"}],
            })
            self.workspace = workspace
            self.workspaces[name] = workspace
            entries.append({
                "benchmark": name,
                "workspaceRoot": str(workspace),
                "manifestPath": PREVIEW,
                "previewId": "fixture-" + name,
                "previewSha256": digest(workspace / PREVIEW),
                "primaryRunId": "carry-pass",
                "truthBadge": {"hasSimulatedEvidence": True, "hasCustomArtifacts": False,
                               "verdict": "pass",
                               "receiptPaths": [".trylo/out/embodiment/runs/carry-pass/receipt.json"]},
            })
        index = self.receipts / "NWP-15" / "ui-fixtures.json"
        write_json(index, {"schema": "trylo-embodiment-ui-fixtures/1", "benchmarks": entries})
        self.add_package("NWP-15", files=[{"path": index.relative_to(self.root).as_posix(),
                                           "sha256": None}], parents=["NWP-01"])
        return self.workspace

    # -- running ----------------------------------------------------------
    def run(self, tolerate=False, out="out"):
        target = self.root / out
        remove_tree(target, strict=False)
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer), contextlib.redirect_stderr(buffer):
            code = verify.main(["--receipts", str(self.receipts),
                                "--manifest", str(self.manifest),
                                "--root", str(self.root),
                                "--out", str(target)]
                               + (["--tolerate-metadata"] if tolerate else []))
        summary = json.loads((target / "summary.json").read_text(encoding="utf-8"))
        report = (target / "report.md").read_text(encoding="utf-8")
        return code, summary, buffer.getvalue() + "\n" + report


class CleanFixture(unittest.TestCase):
    def test_two_ready_packages_verify(self):
        fixture = Fixture("clean")
        code, summary, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertEqual(summary["verdict"], "verified")
        self.assertEqual(summary["files"], 2)
        self.assertEqual(summary["integrity"], 0)
        self.assertTrue((fixture.root / "out" / "report.md").is_file())
        self.assertTrue((fixture.root / "out" / "changes.csv").is_file())
        self.assertTrue((fixture.root / "out" / "reset.json").is_file())

    def test_reset_inventory_lists_one_action_per_file(self):
        fixture = Fixture("reset")
        code, _, output = fixture.run()
        self.assertEqual(code, 0, output)
        reset = json.loads((fixture.root / "out" / "reset.json").read_text(encoding="utf-8"))
        self.assertEqual(len(reset["files"]), 2)
        for row in reset["files"]:
            self.assertTrue(row["reset"].startswith(("git restore -- ", "delete ")))
        self.assertTrue(reset["layers"])

    def test_rerun_overwrites_its_own_outputs(self):
        fixture = Fixture("rerun")
        self.assertEqual(fixture.run()[0], 0)
        code, summary, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertEqual(summary["verdict"], "verified")


class FileIntegrity(unittest.TestCase):
    def test_one_changed_byte_fails_the_delivery(self):
        fixture = Fixture("byte-flip")
        target = fixture.root / PANEL
        text = target.read_text(encoding="utf-8")
        write(target, text.replace("//", "// ", 1))
        code, summary, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertEqual(summary["verdict"], "failed")
        self.assertIn("file_hash_mismatch", output)

    def test_removed_file_is_half_delivered(self):
        fixture = Fixture("removed")
        remove_tree(fixture.root / fixture.packages["NWP-01"]["files"][0]["path"])
        code, summary, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("file_missing", output)

    def test_evidence_edited_after_the_receipt(self):
        fixture = Fixture("evidence-edit")
        log = fixture.add_evidence("NWP-01", "evidence/unit.log", "pass\n")
        write(log, "pass\nbut also a forbidden line\n")
        code, summary, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("evidence_hash_mismatch", output)

    def test_evidence_escape_is_refused(self):
        fixture = Fixture("evidence-escape")
        outside = write(fixture.root / "outside.log", "x\n")
        fixture.update_package("NWP-01", evidence=[
            {"path": "../../outside.log", "sha256": digest(outside)}])
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("path_unsafe", output)

    def test_unregistered_whitelisted_file(self):
        fixture = Fixture("unregistered")
        write(fixture.root / "desktop/src/components/embodiment/extra.ts", "// extra\n")
        fixture.packages["NWP-01"]["files"].append(
            {"path": "desktop/src/components/embodiment/extra.ts", "sha256": "0" * 64})
        fixture._write_manifest()
        code, _, output = fixture.run()
        self.assertEqual(code, 2, output)
        self.assertIn("file_unregistered", output)

    def test_file_outside_the_whitelist(self):
        fixture = Fixture("outside-whitelist")
        stray = write(fixture.root / "desktop/src/components/embodiment/stray.ts", "// stray\n")
        document = json.loads((fixture.receipts / "NWP-01" / "receipt.json")
                              .read_text(encoding="utf-8"))
        document["files"].append({"path": "desktop/src/components/embodiment/stray.ts",
                                  "sha256": digest(stray)})
        write_json(fixture.receipts / "NWP-01" / "receipt.json", document)
        code, summary, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertIn("file_outside_whitelist", output)


class ContractVocabulary(unittest.TestCase):
    def _with_bad_layer(self, fixture):
        fixture.update_package("NWP-01", checks=[
            {"command": "unit", "exitCode": 0, "observed": "ok", "layer": "unit"},
            {"command": "probe", "exitCode": 0, "observed": "ok", "layer": "contract"}])

    def test_invalid_layer_is_a_deviation_not_a_pass(self):
        fixture = Fixture("layer")
        self._with_bad_layer(fixture)
        code, summary, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertEqual(summary["deviation"], 1)
        self.assertIn("invalid_check_layer", output)

    def test_tolerated_metadata_still_reports_the_deviation(self):
        fixture = Fixture("layer-tolerant")
        self._with_bad_layer(fixture)
        code, summary, output = fixture.run(tolerate=True)
        self.assertEqual(code, 0, output)
        self.assertEqual(summary["deviation"], 1)
        self.assertIn("invalid_check_layer", output)

    def test_a_layerless_check_set_is_also_a_deviation(self):
        fixture = Fixture("layer-absent")
        fixture.update_package("NWP-01", checks=[
            {"command": "probe", "exitCode": 0, "observed": "ok", "layer": "contract"}])
        code, _, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertIn("check_layers_absent", output)

    def test_tolerance_never_hides_an_integrity_failure(self):
        fixture = Fixture("tolerant-integrity")
        write(fixture.root / PANEL, "// changed\n")
        code, summary, output = fixture.run(tolerate=True)
        self.assertEqual(code, 1, output)
        self.assertIn("file_hash_mismatch", output)

    def test_review_must_cover_nine_dimensions(self):
        fixture = Fixture("review")
        fixture.update_package("NWP-01", review=["only one"])
        code, _, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertIn("review_incomplete", output)

    def test_blocked_receipt_is_incomplete(self):
        fixture = Fixture("blocked")
        fixture.update_package("NWP-01", status="blocked")
        code, _, output = fixture.run()
        self.assertEqual(code, 2, output)
        self.assertIn("receipt_not_ready", output)

    def test_missing_package_is_incomplete(self):
        fixture = Fixture("missing")
        remove_tree(fixture.receipts / "NWP-02")
        code, _, output = fixture.run()
        self.assertEqual(code, 2, output)
        self.assertIn("receipt_missing", output)


class ParentChains(unittest.TestCase):
    def test_takeover_with_declared_baseline_is_accepted(self):
        fixture = Fixture("takeover")
        before = digest(fixture.root / PANEL)
        write(fixture.root / PANEL, "// NWP-02 rewrote this\n")
        fixture.packages["NWP-02"]["files"] = [{"path": PANEL,
                                                "sha256": digest(fixture.root / PANEL)}]
        fixture.add_package("NWP-02", files=fixture.packages["NWP-02"]["files"],
                            parents=["NWP-01"],
                            parent_files=[{"path": PANEL, "sha256": before}])
        code, summary, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertIn("parent_takeover_baseline", output)

    def test_unattested_pin_for_an_undelivered_path_is_rejected(self):
        fixture = Fixture("parent-unattested")
        fixture.add_package("NWP-02", parents=["NWP-01"],
                            parent_files=[{"path": "desktop-services/toolchain/embodiment/ghost.py",
                                           "sha256": "a" * 64}])
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("parent_file_unmatched", output)

    def test_superseded_parent_pin_is_a_deviation(self):
        fixture = Fixture("parent-superseded")
        pinned = digest(fixture.root / PANEL)
        fixture.add_package("NWP-02", parents=["NWP-01"],
                            parent_files=[{"path": PANEL, "sha256": pinned}])
        # NWP-01 polishes the file after NWP-02 accepted against it.
        write(fixture.root / PANEL, "// NWP-01 final polish\n")
        fixture.add_package("NWP-01", files=[{"path": PANEL,
                                              "sha256": digest(fixture.root / PANEL)}])
        code, summary, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertIn("parent_snapshot_superseded", output)

    def test_parent_outside_the_lineage_does_not_excuse_a_mismatch(self):
        fixture = Fixture("parent-stranger")
        pinned = digest(fixture.root / PANEL)
        fixture.add_package("NWP-02", parents=[],  # not an ancestor of NWP-01
                            parent_files=[{"path": PANEL, "sha256": pinned}])
        write(fixture.root / PANEL, "// changed elsewhere\n")
        fixture.add_package("NWP-01", files=[{"path": PANEL,
                                              "sha256": digest(fixture.root / PANEL)}])
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("parent_file_unmatched", output)


class HardcodeScan(unittest.TestCase):
    def test_task_specific_field_in_shipped_source_is_caught(self):
        fixture = Fixture("hardcode")
        write(fixture.root / PANEL, "export const barHeight = block_mm * 2\n")
        fixture.add_package("NWP-01", files=[{"path": PANEL,
                                              "sha256": digest(fixture.root / PANEL)}])
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("hardcoded_task_field", output)

    def test_the_same_token_inside_a_test_file_is_ignored(self):
        fixture = Fixture("hardcode-test")
        write(fixture.root / "desktop/src/components/embodiment/panel.test.ts",
              "expect(source).not.toContain('block_mm')\n")
        code, _, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertNotIn("hardcoded_task_field", output)

    def test_missing_scan_root_is_reported(self):
        fixture = Fixture("hardcode-root")
        remove_tree(fixture.root / verify.SCAN_ROOTS[1])
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("hardcoded_task_field", output)


class BenchmarkGate(unittest.TestCase):
    def test_real_benchmark_run_verifies(self):
        fixture = Fixture("bench-clean", benchmark=True)
        code, summary, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertEqual(summary["benchmarks"]["carry"]["runs"], 1)

    def test_run_receipt_edit_is_caught(self):
        fixture = Fixture("bench-receipt", benchmark=True)
        path = fixture.workspaces["carry"] / RUN_RECEIPT
        body = json.loads(path.read_text(encoding="utf-8"))
        body["execution"]["stepsExecuted"] += 1
        write_json(path, body)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("benchmark_run_invalid", output)

    def test_scene_byte_flip_is_caught(self):
        fixture = Fixture("bench-scene", benchmark=True)
        path = fixture.workspaces["carry"] / SCENE
        body = json.loads(path.read_text(encoding="utf-8"))
        body["world"]["timestepS"] = 0.004
        write_json(path, body)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("benchmark_run_invalid", output)

    def test_replay_frame_flip_is_caught(self):
        fixture = Fixture("bench-replay", benchmark=True)
        path = fixture.workspaces["carry"] / ".trylo/out/embodiment/runs/carry-pass/replay.v1.bin"
        data = bytearray(path.read_bytes())
        data[-1] ^= 0xFF
        path.write_bytes(bytes(data))
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("benchmark_run_invalid", output)

    def test_preview_must_declare_the_required_views(self):
        fixture = Fixture("bench-views", benchmark=True)
        path = fixture.workspaces["carry"] / PREVIEW
        body = json.loads(path.read_text(encoding="utf-8"))
        body["views"] = [view for view in body["views"] if view["kind"] != "iteration-diff"]
        write_json(path, body)
        index = json.loads((fixture.receipts / "NWP-15" / "ui-fixtures.json")
                           .read_text(encoding="utf-8"))
        index["benchmarks"][0]["previewSha256"] = digest(path)
        write_json(fixture.receipts / "NWP-15" / "ui-fixtures.json", index)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("benchmark_views_missing", output)

    def test_preview_hash_pin_is_enforced(self):
        fixture = Fixture("bench-preview-hash", benchmark=True)
        path = fixture.workspaces["carry"] / PREVIEW
        body = json.loads(path.read_text(encoding="utf-8"))
        body["title"] = "renamed"
        write_json(path, body)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("benchmark_preview_hash", output)

    def test_absolute_root_outside_the_repository_is_refused(self):
        fixture = Fixture("bench-escape", benchmark=True)
        index = json.loads((fixture.receipts / "NWP-15" / "ui-fixtures.json")
                           .read_text(encoding="utf-8"))
        index["benchmarks"][0]["workspaceRoot"] = "C:\\Windows"
        write_json(fixture.receipts / "NWP-15" / "ui-fixtures.json", index)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("path_unsafe", output)


class NativeGate(unittest.TestCase):
    def _declare(self, fixture, identifier="NWP-01", layer="native", exit_code=0):
        fixture.update_package(identifier, checks=[
            {"command": "native run", "exitCode": exit_code, "observed": "window",
             "layer": layer}])

    def test_native_check_without_transcript_is_rejected(self):
        fixture = Fixture("native-missing")
        self._declare(fixture)
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("native_claim_unbacked", output)

    def test_mock_harness_transcript_is_rejected(self):
        fixture = Fixture("native-mock")
        self._declare(fixture)
        fixture.add_evidence("NWP-01", "evidence/native-run.log",
                             "native-run start\nharness: jsdom\n")
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("native_claim_unbacked", output)

    def test_real_harness_transcript_is_accepted(self):
        fixture = Fixture("native-real")
        self._declare(fixture)
        fixture.add_evidence("NWP-01", "evidence/native-run.log",
                             "native-run start\nharness: tauri-webview2 1280x800\n"
                             "window: Trylo\n")
        code, _, output = fixture.run()
        self.assertEqual(code, 0, output)

    def test_silence_about_native_is_a_deviation(self):
        fixture = Fixture("native-absent", packages=1)
        fixture.add_package("NWP-16", files=[{"path": PANEL, "sha256": None}],
                            parents=["NWP-01"])
        code, summary, output = fixture.run()
        self.assertEqual(code, 3, output)
        self.assertIn("native_absent", output)


class SelfCheck(unittest.TestCase):
    """The sign-off package must survive the same hashing it demands of others."""

    def _self(self, fixture):
        fixture.add_package("NWP-16", files=[{"path": PANEL, "sha256": None}],
                            parents=["NWP-01"])
        fixture.update_package("NWP-16", checks=[
            {"command": "native run", "exitCode": 0, "observed": "window",
             "layer": "native"}])
        fixture.add_evidence("NWP-16", "evidence/native-run.log",
                             "native-run start\nharness: tauri 2 webview2\n")
        fixture.add_evidence("NWP-16", "evidence/gate.log", "15/15 ready\n")

    def test_clean_self_package_passes(self):
        fixture = Fixture("self-clean")
        self._self(fixture)
        code, _, output = fixture.run()
        self.assertEqual(code, 0, output)

    def test_self_file_edited_after_the_receipt(self):
        fixture = Fixture("self-file")
        self._self(fixture)
        write(fixture.root / PANEL, "// edited after the receipt\n")
        code, _, output = fixture.run()
        self.assertEqual(code, 1, output)
        self.assertIn("file_hash_mismatch NWP-16", output)

    def test_self_evidence_removed(self):
        fixture = Fixture("self-evidence")
        self._self(fixture)
        remove_tree(fixture.receipts / "NWP-16" / "evidence/gate.log")
        code, _, output = fixture.run()
        self.assertEqual(code, 2, output)
        self.assertIn("evidence_missing NWP-16", output)

    def test_absent_self_package_is_only_a_notice(self):
        fixture = Fixture("self-absent")
        code, summary, output = fixture.run()
        self.assertEqual(code, 0, output)
        self.assertEqual(summary["notice"], 1)


class OutputSafety(unittest.TestCase):
    def test_out_inside_a_package_directory_is_refused(self):
        fixture = Fixture("out-inside")
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(verify.InputError):
                verify.main(["--receipts", str(fixture.receipts),
                             "--manifest", str(fixture.manifest),
                             "--root", str(fixture.root),
                             "--out", str(fixture.receipts / "NWP-01")])

    def test_out_with_foreign_files_is_refused(self):
        fixture = Fixture("out-foreign")
        target = fixture.root / "out"
        write(target / "notes.txt", "keep me\n")
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(verify.InputError):
                verify.main(["--receipts", str(fixture.receipts),
                             "--manifest", str(fixture.manifest),
                             "--root", str(fixture.root),
                             "--out", str(target)])


if __name__ == "__main__":
    unittest.main()