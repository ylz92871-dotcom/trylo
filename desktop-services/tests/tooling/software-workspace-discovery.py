"""Windows discovery regression using real Shell Link files and the managed Python."""
from pathlib import Path
import os
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import pythoncom
import win32api
import win32con
import win32gui
import win32process
from win32com.shell import shell, shellcon

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "desktop-services" / "toolchain" / "software-workspace"))
import applications
from native import is_dialog


class DiscoveryTests(unittest.TestCase):
    def test_direct_start_menu_entries_are_merged_without_executing_links(self):
        scratch = ROOT / "_workspace" / "tmp" / "software-workspace-discovery"
        scratch.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=scratch) as directory:
            self.check_discovery(Path(directory))

    def check_discovery(self, directory):
        user, common = directory / "user", directory / "common"
        startup, tools = user / "Startup", common / "Engineering"
        for folder in (startup, tools):
            folder.mkdir(parents=True)
        editor, cad, options, at_login = [directory / name for name in (
            "editor.exe", "acad.exe", "options.exe", "login.exe")]
        for executable in (editor, cad, options, at_login):
            executable.touch()

        self.link(user / "工程编辑器.lnk", editor)
        self.link(tools / "Duplicate Editor.lnk", editor)
        self.link(tools / "AutoCAD edition.lnk", cad)
        self.link(tools / "Requires arguments.lnk", options, "--setup")
        self.link(tools / "Missing.lnk", directory / "missing.exe")
        self.link(startup / "Login app.lnk", at_login)
        (tools / "Broken.lnk").write_bytes(b"invalid")
        (tools / "Website.url").touch()

        folders = {shellcon.CSIDL_PROGRAMS: user, shellcon.CSIDL_STARTUP: startup,
                   shellcon.CSIDL_COMMON_PROGRAMS: common, shellcon.CSIDL_COMMON_STARTUP: common / "Startup"}
        with (patch.object(shell, "SHGetFolderPath", side_effect=lambda _, folder, *_args: str(folders[folder])),
              patch.object(applications, "registered_paths", return_value=[str(editor).upper(), str(options)])):
            discovered = applications.discover()
            registered = applications.discover(include_shortcuts=False)
        by_path = {item["path"].lower(): item for item in discovered}
        self.assertEqual(by_path[str(editor).lower()], {"path": str(editor), "name": "工程编辑器", "kind": "application"})
        self.assertEqual(sum(item["path"].lower() == str(editor).lower() for item in discovered), 1)
        self.assertEqual(by_path[str(cad).lower()]["kind"], "autocad")
        self.assertEqual(by_path[str(cad).lower()]["name"], "AutoCAD")
        for rejected in (at_login, directory / "missing.exe"):
            self.assertNotIn(str(rejected).lower(), by_path)
        self.assertEqual(by_path[str(options).lower()]["name"], "options")
        self.assertEqual({item["path"].lower() for item in registered}, {str(editor).lower(), str(options).lower()})

    @staticmethod
    def link(shortcut, executable, arguments=""):
        link = pythoncom.CoCreateInstance(shell.CLSID_ShellLink, None, pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink)
        link.SetPath(str(executable))
        if arguments:
            link.SetArguments(arguments)
        link.QueryInterface(pythoncom.IID_IPersistFile).Save(str(shortcut), 1)


class ApplicationCompatibilityTests(unittest.TestCase):
    def test_vscode_uses_owned_profile_and_preserves_document_arguments(self):
        workspace = ROOT / "_workspace" / "test workspace"
        executable = ROOT / "synthetic-install" / "Code.exe"
        options = ["--goto", "file with spaces.txt:2"]
        with (patch.dict(os.environ, {"VSCODE_PORTABLE": ""}),
              patch.object(win32api, "GetFileVersionInfo", side_effect=[[(1033, 1200)], "Visual Studio Code"] * 2)):
            self.assertEqual(applications.vscode_launch_arguments(executable, options, workspace),
                             ["--user-data-dir", str(workspace / "vscode" / "user-data"),
                              "--extensions-dir", str(workspace / "vscode" / "extensions"),
                              "--disable-gpu", *options])
            with self.assertRaisesRegex(RuntimeError, "user-data-dir"):
                applications.vscode_launch_arguments(executable, ["--user-data-dir=C:/user"], workspace)
        with patch.dict(os.environ, {"VSCODE_PORTABLE": "C:/portable"}):
            self.assertIsNone(applications.vscode_launch_arguments(executable, options, workspace))

    def test_nonstandard_dialog_requires_an_owned_disabled_window_from_the_same_process(self):
        dialog, owner, pid = 101, 102, 103
        with (patch.object(win32gui, "GetWindow", return_value=owner) as get_owner,
              patch.object(win32gui, "IsWindowEnabled", side_effect=lambda hwnd: hwnd == dialog),
              patch.object(win32process, "GetWindowThreadProcessId", return_value=(0, pid))):
            self.assertTrue(is_dialog(dialog, "QtWindow", pid))
            self.assertFalse(is_dialog(dialog, "QtWindow", pid + 1))
            get_owner.assert_called_with(dialog, win32con.GW_OWNER)


if __name__ == "__main__":
    unittest.main()
