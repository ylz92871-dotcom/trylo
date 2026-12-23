"""Run with python -I -B desktop-services/scripts/test_package_body_simulation.py."""
from importlib.util import spec_from_file_location, module_from_spec
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from zipfile import ZipFile
import unittest


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
spec = spec_from_file_location("package_body_simulation", HERE / "package-body-simulation.py")
package = module_from_spec(spec)
spec.loader.exec_module(package)
import verify_body_snapshot as check


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        scratch = ROOT / "_workspace/tmp" / package.JOB / "recovery"
        scratch.mkdir(parents=True, exist_ok=True)
        case = TemporaryDirectory(dir=scratch)
        self.addCleanup(case.cleanup)
        self.root = Path(case.name)
        self.source = self.root / check.CORE
        self.tests = self.root / check.TESTS
        self.source.mkdir(parents=True)
        self.tests.mkdir(parents=True)
        for name in ("worker.py", "body_move.py", "README.md"):
            (self.source / name).write_text("original\n", encoding="utf-8")
        for file in ("requirements-simulation.txt", "requirements-solid.txt"):
            (self.source / file).write_bytes((ROOT / check.CORE / file).read_bytes())
        (self.tests / "test_body_move.py").write_text(
            "import unittest\nclass TestMove(unittest.TestCase):\n    def test_move(self): pass\n",
            encoding="utf-8")
        registry = patch.object(package, "runtime_files", return_value=["worker.py", "body_move.py"])
        registry.start()
        self.addCleanup(registry.stop)

    def test_only_registered_inputs_and_named_tests_are_reproducible(self):
        (self.source / "diagnose.py").write_bytes(b"private")
        (self.tests / "test_notes.py").write_bytes(b"private")
        (self.tests / "test_body_move.log").write_bytes(b"private")
        entries = package.snapshot(self.root)
        self.assertNotIn(b"private", entries.values())
        self.assertIn((check.CORE / "body_move.py").as_posix(), entries)
        self.assertIn((check.TESTS / "test_body_move.py").as_posix(), entries)
        self.assertIn("DEPENDENCIES.md", entries)
        data = package.pack(entries)
        self.assertEqual(data, package.pack(package.snapshot(self.root)))
        folder = self.root / "restored"
        package.restore(data, entries, folder)
        self.assertEqual(check.verify_files(folder), len(entries) - 1)
        (folder / check.CORE / "body_move.py").write_bytes(b"modified")
        with self.assertRaisesRegex(ValueError, "checksum"):
            check.verify_files(folder)

    def test_missing_registration_or_private_source_cannot_be_published(self):
        (self.source / "body_extra.py").write_bytes(b"new file")
        with self.assertRaisesRegex(ValueError, "body_extra.py"):
            package.snapshot(self.root)
        (self.source / "body_extra.py").unlink()
        (self.tests / "test_body_move.py").write_bytes(b"api_key = 'not for publication'")
        with self.assertRaisesRegex(ValueError, "private"):
            package.snapshot(self.root)

    def test_unexpected_or_replaced_members_fail_before_execution(self):
        entries = package.snapshot(self.root)
        for extra in ("../outside.py", "worker.py", "desktop-services/tests/physical-design/private.py"):
            data = package.pack({**entries, extra: b"private"})
            with self.assertRaisesRegex(ValueError, "inventory"):
                package.restore(data, entries, self.root / "restored")
        self.assertFalse((self.root / "outside.py").exists())
        with self.assertRaisesRegex(ValueError, "mismatch"):
            package.restore(package.pack({**entries, "request.json": b"changed"}),
                            entries, self.root / "tamper")
        buf = BytesIO()
        with ZipFile(buf, "w") as archive:
            archive.writestr("request.json", b"{}")
        with self.assertRaisesRegex(ValueError, "inventory"):
            package.restore(buf.getvalue(), entries, self.root / "incomplete")

    def test_a_missing_optional_module_cannot_hide_behind_the_nominal_smoke(self):
        (self.source / "body_move.py").write_text(
            "def improve():\n    from body_resilience import redesign\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "body_resilience"):
            package.snapshot(self.root)

    def test_only_real_test_files_are_inputs(self):
        (self.tests / "test_body_notes.py").write_text("notes = 'private'\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "test_body_notes"):
            package.snapshot(self.root)

    def test_a_changed_dependency_requires_review_of_notices(self):
        (self.source / "requirements-solid.txt").write_bytes(b"unexpected-package==2.0\n")
        with self.assertRaisesRegex(ValueError, "DEPENDENCIES"):
            package.snapshot(self.root)

    def test_an_alias_cannot_smuggle_in_a_different_file(self):
        alias = self.tests / "test_body_alias.py"
        alias.hardlink_to(self.tests / "test_body_move.py")
        with self.assertRaisesRegex(ValueError, "regular file"):
            package.snapshot(self.root)

    def test_existing_delivery_and_outer_checksum_are_preserved(self):
        archive = self.root / "snapshot.zip"
        package.write_once(archive, b"already delivered")
        with self.assertRaises(FileExistsError):
            package.write_once(archive, b"replacement")
        self.assertEqual(archive.read_bytes(), b"already delivered")
        package.write_once(archive.with_suffix(".zip.sha256"), package.checksum(archive, b"other"))
        with self.assertRaisesRegex(ValueError, "checksum"):
            package.read_archive(archive)

    def test_output_directory_stays_in_the_development_workspace(self):
        for path in ("desktop-services/scripts", "_workspace/tasks/frozen", "_workspace/tmp/../../desktop"):
            with self.assertRaises(ValueError):
                package.output_path(ROOT / path)


if __name__ == "__main__":
    unittest.main()
