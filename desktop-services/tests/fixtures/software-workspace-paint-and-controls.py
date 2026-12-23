"""Exercise a capture stall and actionable controls inside the workspace job."""
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import sys
import time
import traceback


root = Path(sys.argv[1])


def report_failure(kind, error, frames):
    (root / "fixture-error.txt").write_text("".join(traceback.format_exception(kind, error, frames)), encoding="utf-8")


sys.excepthook = report_failure

import win32api
import win32con
import win32gui
import win32service

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-1))  # Legacy logical pixels on a scaled desktop.
user32.GetDpiForWindow.argtypes = [wintypes.HWND]
user32.GetDpiForWindow.restype = wintypes.UINT
user32.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
user32.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p


class Accel(ctypes.Structure):
    _fields_ = [("flags", wintypes.BYTE), ("key", wintypes.WORD), ("command", wintypes.WORD)]


user32.CreateAcceleratorTableW.argtypes = [ctypes.POINTER(Accel), ctypes.c_int]
user32.CreateAcceleratorTableW.restype = wintypes.HANDLE
user32.TranslateAcceleratorW.argtypes = [wintypes.HWND, wintypes.HANDLE, ctypes.POINTER(wintypes.MSG)]
user32.TranslateAcceleratorW.restype = ctypes.c_int
user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
user32.DispatchMessageW.restype = ctypes.c_ssize_t

desktop = win32service.GetThreadDesktop(win32api.GetCurrentThreadId())
name = win32service.GetUserObjectInformation(desktop, win32service.UOI_NAME)
if not name.startswith("TryloSoftware_"):
    raise RuntimeError("The fixture can run only on a Trylo hidden desktop")

instance = win32api.GetModuleHandle(None)
start = root / "paint-started"
release = root / "paint-release"
finished = root / "paint-finished"
receipt = root / "control-state.json"
pointer_receipts = {}
shortcut_keys = {ord("S"): 201, ord("Z"): 202, ord("C"): 203, win32con.VK_F6: 204}
observed_commands = {201, 202, 203, 204, 205, 206, 207, 208, 209}
observed_keys = shortcut_keys.keys() | {ord("U"), ord("D"), ord("M"), win32con.VK_F9}
shortcut_receipts = root / "shortcut-state.json"
shortcut_events = []
invocations = 0
previous = None


def shortcut_event(event):
    shortcut_events.append({**event, "controlDown": win32api.GetKeyState(win32con.VK_CONTROL) < 0})
    shortcut_receipts.with_suffix(".tmp").write_text(json.dumps(shortcut_events), encoding="utf-8")
    shortcut_receipts.with_suffix(".tmp").replace(shortcut_receipts)


def controls_handler(hwnd, message, wparam, lparam):
    global invocations
    if message == win32con.WM_COMMAND and (wparam & 0xffff) == 101:
        invocations += 1
        return 0
    if message == win32con.WM_COMMAND and (wparam & 0xffff) in observed_commands:
        shortcut_event({"command": wparam & 0xffff, "notification": (wparam >> 16) & 0xffff})
        return 0
    if message == win32con.WM_MBUTTONDOWN:
        pointer_receipts[hwnd].write_text(json.dumps({"client": [lparam & 0xffff, (lparam >> 16) & 0xffff],
                                                     "modifiers": wparam}), encoding="utf-8")
        return 0
    if message == win32con.WM_DESTROY and hwnd == controls:
        win32gui.PostQuitMessage(0)
        return 0
    return win32gui.DefWindowProc(hwnd, message, wparam, lparam)


def paint_handler(hwnd, message, wparam, lparam):
    if message in (win32con.WM_PRINT, win32con.WM_PRINTCLIENT):
        start.touch()
        # A fixture failsafe bounds teardown even when the test process is killed.
        deadline = time.monotonic() + 12
        while not release.exists() and time.monotonic() < deadline:
            time.sleep(0.025)
        finished.touch()
        return 0
    return win32gui.DefWindowProc(hwnd, message, wparam, lparam)


def make_window(class_name, title, handler, style, background, left=10):
    klass = win32gui.WNDCLASS()
    klass.hInstance = instance
    klass.lpszClassName = class_name
    klass.lpfnWndProc = handler
    klass.hbrBackground = background
    win32gui.RegisterClass(klass)
    hwnd = win32gui.CreateWindowEx(win32con.WS_EX_NOACTIVATE, class_name, title, style,
                                    left, 10, 360, 230, 0, 0, instance, None)
    return hwnd


controls = make_window("TryloControlsFixture", "Trylo controls fixture", controls_handler,
                       win32con.WS_OVERLAPPEDWINDOW, win32con.COLOR_WINDOW + 1)
menu = win32gui.CreateMenu()
file_menu = win32gui.CreatePopupMenu()
edit_menu = win32gui.CreatePopupMenu()
clipboard_menu = win32gui.CreatePopupMenu()
for submenu, command, label, flags in (
    (file_menu, 201, "Save\tCtrl+S", win32con.MF_STRING),
    (file_menu, 205, "Another action\tCtrl+Shift+F9", win32con.MF_STRING),
    (file_menu, 206, "Disabled action\tCtrl+U", win32con.MF_GRAYED),
    (file_menu, 207, "Duplicate one\tCtrl+D", win32con.MF_STRING),
    (edit_menu, 202, "Undo\tCtrl+Z", win32con.MF_STRING),
    (edit_menu, 208, "Duplicate two\tCtrl+D", win32con.MF_STRING),
    (edit_menu, 209, "Ctrl+M in the label alone", win32con.MF_STRING),
    (clipboard_menu, 203, "Copy\tCtrl+C", win32con.MF_STRING),
):
    win32gui.AppendMenu(submenu, flags, command, label)
win32gui.AppendMenu(edit_menu, win32con.MF_POPUP, clipboard_menu, "Clipboard")
win32gui.AppendMenu(menu, win32con.MF_POPUP, file_menu, "File")
win32gui.AppendMenu(menu, win32con.MF_POPUP, edit_menu, "Edit")
win32gui.SetMenu(controls, menu)

win32gui.CreateWindow("BUTTON", "Count invocation", win32con.WS_VISIBLE | win32con.WS_CHILD,
                      22, 20, 220, 38, controls, 101, instance, None)
edit = win32gui.CreateWindow("EDIT", "", win32con.WS_VISIBLE | win32con.WS_CHILD | win32con.WS_BORDER,
                             22, 70, 260, 32, controls, 102, instance, None)
checkbox = win32gui.CreateWindow("BUTTON", "Toggle option", win32con.WS_VISIBLE | win32con.WS_CHILD | win32con.BS_AUTOCHECKBOX,
                                 22, 114, 200, 38, controls, 103, instance, None)
stall = make_window("TryloPaintFixture", "Trylo paint fixture", paint_handler, win32con.WS_POPUP,
                    win32gui.GetStockObject(win32con.BLACK_BRUSH))
win32gui.ShowWindow(controls, win32con.SW_SHOWNOACTIVATE)
win32gui.ShowWindow(stall, win32con.SW_SHOWNOACTIVATE)
def describe_pointer_target(hwnd, label, client):
    screen = win32gui.ClientToScreen(hwnd, client)
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    pointer_receipts[hwnd] = root / f"{label}-pointer-state.json"
    (root / f"{label}-pointer-target.json").write_text(json.dumps({
        "client": client, "x": screen[0] - left, "y": screen[1] - top,
        "width": right - left, "height": bottom - top, "dpi": user32.GetDpiForWindow(hwnd),
        "monitors": win32api.GetSystemMetrics(win32con.SM_CMONITORS),
    }), encoding="utf-8")


describe_pointer_target(controls, "legacy", (305, 157))
edit_left, edit_top, edit_right, edit_bottom = win32gui.GetWindowRect(edit)
controls_left, controls_top, _, _ = win32gui.GetWindowRect(controls)
(root / "edit-pointer-target.json").write_text(json.dumps({
    "x": (edit_left + edit_right) // 2 - controls_left, "y": (edit_top + edit_bottom) // 2 - controls_top,
}), encoding="utf-8")
previous_dpi = user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
if not previous_dpi:
    raise ctypes.WinError(ctypes.get_last_error())
try:
    aware = make_window("TryloAwareFixture", "Trylo per-monitor DPI fixture", controls_handler,
                        win32con.WS_OVERLAPPEDWINDOW, win32con.COLOR_WINDOW + 1, left=600)
    win32gui.CreateWindow("STATIC", "Per-monitor DPI", win32con.WS_VISIBLE | win32con.WS_CHILD,
                          22, 20, 220, 38, aware, 104, instance, None)
    win32gui.ShowWindow(aware, win32con.SW_SHOWNOACTIVATE)
    describe_pointer_target(aware, "aware", (305, 115))
finally:
    user32.SetThreadDpiAwarenessContext(previous_dpi)

bindings = (Accel * len(shortcut_keys))(*[
    Accel(0x01 if key == win32con.VK_F6 else 0x09, key, command) for key, command in shortcut_keys.items()
])
accelerators = user32.CreateAcceleratorTableW(bindings, len(bindings))
if not accelerators:
    raise ctypes.WinError(ctypes.get_last_error())


def pump_messages():
    message = wintypes.MSG()
    while user32.PeekMessageW(ctypes.byref(message), None, 0, 0, win32con.PM_REMOVE):
        if message.message == win32con.WM_QUIT:
            return False
        if message.hWnd in (controls, edit) and message.message == win32con.WM_KEYDOWN and message.wParam in observed_keys:
            shortcut_event({"key": message.wParam, **({"target": "edit"} if message.hWnd == edit else {})})
        if message.hWnd == controls:
            if user32.TranslateAcceleratorW(controls, accelerators, ctypes.byref(message)):
                continue
        user32.TranslateMessage(ctypes.byref(message))
        user32.DispatchMessageW(ctypes.byref(message))
    return True


while pump_messages():
    state = {"invocations": invocations, "text": win32gui.GetWindowText(edit),
             "checked": win32gui.SendMessage(checkbox, win32con.BM_GETCHECK, 0, 0) == win32con.BST_CHECKED}
    if state != previous:
        receipt.write_text(json.dumps(state), encoding="utf-8")
        previous = state
    time.sleep(0.025)
