"""Installed application discovery; launch targets are never shell commands."""
import os
from pathlib import Path
import winreg

import pythoncom
import pywintypes
import win32api
from win32com.shell import shell, shellcon

SHELL_LINK_RAW_PATH = 4  # IShellLink::GetPath SLGP_RAWPATH
CAD_APPLICATIONS = {"sldworks": ("solidworks", "SOLIDWORKS"), "acad": ("autocad", "AutoCAD")}


def describe_application(path, name=None):
    kind, label = CAD_APPLICATIONS.get(path.stem.lower(), ("application", name or path.stem))
    return {"path": str(path), "name": label, "kind": kind}


def vscode_launch_arguments(path, arguments, workspace_directory):
    if path.name.lower() != "code.exe" or (path.parent / "data").is_dir() or os.environ.get("VSCODE_PORTABLE"):
        return None
    try:
        translations = win32api.GetFileVersionInfo(str(path), r"\VarFileInfo\Translation")
        products = [win32api.GetFileVersionInfo(str(path),
                    rf"\StringFileInfo\{language:04x}{codepage:04x}\ProductName") for language, codepage in translations]
    except pywintypes.error:
        return None  # Use the ordinary launcher for unidentified executables.
    if "Visual Studio Code" not in products:
        return None

    for argument in arguments:
        if argument == "--":
            break
        if argument.split("=", 1)[0] in ("--user-data-dir", "--extensions-dir"):
            raise RuntimeError("VS Code 使用工作区独立配置，请移除自定义 user-data-dir 或 extensions-dir 启动参数后重试。")
    profile = workspace_directory / "vscode"
    return ["--user-data-dir", str(profile / "user-data"), "--extensions-dir", str(profile / "extensions"),
            "--disable-gpu", *arguments]


def registered_paths():
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                with winreg.OpenKey(hive, r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths", 0, winreg.KEY_READ | view) as key:
                    for index in range(winreg.QueryInfoKey(key)[0]):
                        try:
                            with winreg.OpenKey(key, winreg.EnumKey(key, index)) as child:
                                yield winreg.QueryValue(child, None)
                        except OSError:
                            continue
            except OSError:
                continue
    for progid in ("SldWorks.Application", "AutoCAD.Application"):
        try:
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, progid + r"\CLSID") as key:
                clsid = winreg.QueryValue(key, None)
            with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, "CLSID\\" + clsid + r"\LocalServer32") as key:
                command = winreg.QueryValue(key, None)
                end = command.lower().find(".exe")
                if end >= 0:
                    yield command[:end + 4]
        except OSError:
            continue


def shell_folder(folder):
    try:
        return Path(shell.SHGetFolderPath(0, folder, None, 0))
    except pythoncom.com_error:
        return None  # This Windows profile may not supply the folder.


def start_menu_programs():
    for programs_id, startup_id in ((shellcon.CSIDL_PROGRAMS, shellcon.CSIDL_STARTUP),
                                    (shellcon.CSIDL_COMMON_PROGRAMS, shellcon.CSIDL_COMMON_STARTUP)):
        programs = shell_folder(programs_id)
        if programs is None:
            continue
        startup = shell_folder(startup_id)
        for directory, folders, files in os.walk(programs):
            folders[:] = sorted(folder for folder in folders if Path(directory, folder) != startup)
            for file in sorted(files):
                shortcut = Path(directory, file)
                if shortcut.suffix.lower() != ".lnk":
                    continue
                try:
                    link = pythoncom.CoCreateInstance(shell.CLSID_ShellLink, None, pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink)
                    link.QueryInterface(pythoncom.IID_IPersistFile).Load(str(shortcut))
                    # Only advertise launch targets representable by the existing path-only picker.
                    if not link.GetArguments().strip():
                        yield link.GetPath(SHELL_LINK_RAW_PATH)[0], shortcut.stem
                except pythoncom.com_error:
                    continue  # An unreadable link must not hide other applications.


def discover(*, include_shortcuts=True):
    found = {}

    def add(value, name=None):
        path = Path(os.path.expandvars(str(value).strip().strip('"')))
        if not path.is_absolute() or path.suffix.lower() != ".exe":
            return
        key = os.path.normcase(str(path))
        if key not in found and path.is_file():
            found[key] = describe_application(path, name)

    if include_shortcuts:
        for value, name in start_menu_programs():
            add(value, name)
    for value in registered_paths():
        add(value)
    return sorted(found.values(), key=lambda app: (app["kind"] == "application", app["name"].casefold()))
