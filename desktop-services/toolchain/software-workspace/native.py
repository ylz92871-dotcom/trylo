"""Window capture and input in the calling thread's desktop and target DPI context.

No desktop switching, global input, screen capture sessions or focus activation.
"""
import base64
import ctypes
from ctypes import wintypes
import io
import threading
import time
from concurrent.futures import Future
from contextlib import contextmanager

from PIL import Image
import win32api
import win32con
import win32gui
import win32gui_struct
import win32process
import pywintypes

USER = ctypes.WinDLL("user32", use_last_error=True)
GDI = ctypes.WinDLL("gdi32", use_last_error=True)
USER.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
USER.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
USER.GetWindowDpiAwarenessContext.argtypes = [wintypes.HWND]
USER.GetWindowDpiAwarenessContext.restype = ctypes.c_void_p
USER.SetThreadDpiAwarenessContext.argtypes = [ctypes.c_void_p]
USER.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
for name, args, result in [
    ("MapVirtualKeyExW", [wintypes.UINT, wintypes.UINT, ctypes.c_void_p], wintypes.UINT),
    ("LogicalToPhysicalPointForPerMonitorDPI", [wintypes.HWND, ctypes.POINTER(wintypes.POINT)], wintypes.BOOL),
    ("PhysicalToLogicalPointForPerMonitorDPI", [wintypes.HWND, ctypes.POINTER(wintypes.POINT)], wintypes.BOOL),
    ("SendMessageTimeoutW", [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
                             wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)], ctypes.c_ssize_t),
    ("GetThreadDesktop", [wintypes.DWORD], wintypes.HANDLE),
    ("SetThreadDesktop", [wintypes.HANDLE], wintypes.BOOL),
    ("CreateDesktopW", [wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p], wintypes.HANDLE),
    ("CloseDesktop", [wintypes.HANDLE], wintypes.BOOL),
    ("GetWindowDC", [wintypes.HWND], wintypes.HDC),
    ("GetDpiForWindow", [wintypes.HWND], wintypes.UINT),
    ("ReleaseDC", [wintypes.HWND, wintypes.HDC], ctypes.c_int),
    ("PrintWindow", [wintypes.HWND, wintypes.HDC, wintypes.UINT], wintypes.BOOL),
]:
    function = getattr(USER, name)
    function.argtypes, function.restype = args, result
for name, args, result in [
    ("CreateCompatibleDC", [wintypes.HDC], wintypes.HDC),
    ("CreateDIBSection", [wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
                          ctypes.POINTER(ctypes.c_void_p), wintypes.HANDLE, wintypes.DWORD], wintypes.HANDLE),
    ("BitBlt", [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wintypes.HDC, ctypes.c_int, ctypes.c_int, wintypes.DWORD], wintypes.BOOL),
    ("SelectObject", [wintypes.HDC, wintypes.HANDLE], wintypes.HANDLE),
    ("DeleteObject", [wintypes.HANDLE], wintypes.BOOL),
    ("DeleteDC", [wintypes.HDC], wintypes.BOOL),
]:
    function = getattr(GDI, name)
    function.argtypes, function.restype = args, result


class BitmapHeader(ctypes.Structure):
    _fields_ = [(name, kind) for name, kind in [
        ("size", wintypes.DWORD), ("width", wintypes.LONG), ("height", wintypes.LONG),
        ("planes", wintypes.WORD), ("bits", wintypes.WORD), ("compression", wintypes.DWORD),
        ("imageSize", wintypes.DWORD), ("xppm", wintypes.LONG), ("yppm", wintypes.LONG),
        ("colorsUsed", wintypes.DWORD), ("colorsImportant", wintypes.DWORD)]]


@contextmanager
def window_coordinates(hwnd):
    # Match legacy applications' logical-pixel paint and message coordinates.
    previous = USER.SetThreadDpiAwarenessContext(USER.GetWindowDpiAwarenessContext(hwnd))
    if not previous:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        yield
    finally:
        USER.SetThreadDpiAwarenessContext(previous)


def is_dialog(hwnd, class_name, pid):
    if class_name == "#32770":
        return True
    owner = win32gui.GetWindow(hwnd, win32con.GW_OWNER)
    # Toolkits such as Qt use their normal window class for modal dialogs.
    return bool(owner and win32gui.IsWindowEnabled(hwnd) and not win32gui.IsWindowEnabled(owner)
                and win32process.GetWindowThreadProcessId(owner)[1] == pid)


def windows(pids):
    result = []

    def collect(hwnd, _):
        pid = win32process.GetWindowThreadProcessId(hwnd)[1]
        if pid in pids and win32gui.IsWindowVisible(hwnd):
            with window_coordinates(hwnd):
                rect = win32gui.GetWindowRect(hwnd)
            if rect[2] > rect[0] and rect[3] > rect[1]:
                controls = []
                class_name = win32gui.GetClassName(hwnd)
                dialog = is_dialog(hwnd, class_name, pid)
                if dialog:
                    with window_coordinates(hwnd):
                        win32gui.EnumChildWindows(hwnd, lambda child, _: controls.append({"id": str(child), "text": win32gui.GetWindowText(child), "className": win32gui.GetClassName(child), "rect": win32gui.GetWindowRect(child)}) or True, None)
                result.append({"id": str(hwnd), "title": win32gui.GetWindowText(hwnd), "controls": controls,
                               "className": class_name, "rect": rect, "dialog": dialog})
        return True

    # Empty desktops return FALSE without setting an error. pywin32 otherwise
    # surfaces an unrelated stale thread error left by process enumeration.
    win32api.SetLastError(0)
    try:
        win32gui.EnumWindows(collect, None)
    except pywintypes.error as error:
        if error.winerror:
            raise
    return result


class WindowCapture:
    """Keep one potentially blocked paint outside the workspace command thread."""

    def __init__(self, print_timeout=0.75):
        self.desktop = USER.GetThreadDesktop(win32api.GetCurrentThreadId())
        if not self.desktop:
            raise ctypes.WinError(ctypes.get_last_error())
        self.print_timeout = print_timeout
        self.pending_print = None

    def render(self, hwnd, pid, method):
        if win32process.GetWindowThreadProcessId(hwnd)[1] != pid:
            raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
        with window_coordinates(hwnd):
            return capture_window(hwnd, method)

    def print_window(self, hwnd, pid):
        if self.pending_print is not None and not self.pending_print.done():
            return None
        result = Future()
        self.pending_print = result

        def paint():
            try:
                # This assigns only the new thread to the owner's desktop.
                # All its GDI objects stay alive until PrintWindow returns.
                if not USER.SetThreadDesktop(self.desktop):
                    raise ctypes.WinError(ctypes.get_last_error())
                result.set_result(self.render(hwnd, pid, "PrintWindow"))
            except Exception as error:
                result.set_exception(error)

        threading.Thread(target=paint, name="software-window-paint", daemon=True).start()
        try:
            return result.result(timeout=self.print_timeout)
        except TimeoutError:
            return None

    def capture(self, hwnd, pid):
        degraded, last_error = None, None
        for method in ("PrintWindow", "WM_PRINT", "BitBlt"):
            try:
                image = self.print_window(hwnd, pid) if method == "PrintWindow" else self.render(hwnd, pid, method)
            except (OSError, RuntimeError, pywintypes.error) as error:
                last_error = error
                continue  # Another capture path may still be able to render this window.
            if image is None:
                continue
            reason = blank_reason(image)
            if reason is None:
                return image, {"captureMethod": method, "captureDegraded": False}
            if degraded is None:
                degraded = image, {"captureMethod": method, "captureDegraded": True, "captureReason": reason}
        if degraded is not None:
            return degraded
        raise RuntimeError("该软件没有提供窗口画面，请使用软件原生视图") from last_error


def window_dpi(hwnd):
    return USER.GetDpiForWindow(hwnd) or 96


def blank_reason(image):
    extrema = image.getextrema()
    if any(low != high for low, high in extrema):
        return None
    color = tuple(low for low, _ in extrema)
    if color == (0, 0, 0):
        return "black"
    if color == (255, 255, 255):
        return "white"
    return "solid-color"


def capture_window(hwnd, method):
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0:
        raise RuntimeError("软件窗口尚未准备好")
    dc = USER.GetWindowDC(hwnd)
    if not dc:
        raise ctypes.WinError(ctypes.get_last_error())
    memory = bitmap = original = None
    try:
        memory = GDI.CreateCompatibleDC(dc)
        pixels = ctypes.c_void_p()
        size = width * height * 4
        header = BitmapHeader(ctypes.sizeof(BitmapHeader), width, -height, 1, 32, 0, size, 0, 0, 0, 0)
        bitmap = GDI.CreateDIBSection(dc, ctypes.byref(header), 0, ctypes.byref(pixels), None, 0)
        if not memory or not bitmap:
            raise ctypes.WinError(ctypes.get_last_error())
        original = GDI.SelectObject(memory, bitmap)
        if not original:
            raise ctypes.WinError(ctypes.get_last_error())

        # Each attempt gets its own DC and bitmap. A delayed paint never
        # shares pixel memory with a later fallback on the command thread.
        if method == "PrintWindow":
            rendered = USER.PrintWindow(hwnd, memory, 2)
        elif method == "WM_PRINT":
            rendered = USER.SendMessageTimeoutW(hwnd, win32con.WM_PRINT, memory, 0x1E, 0x23, 350, None)
        else:
            rendered = GDI.BitBlt(memory, 0, 0, width, height, dc, 0, 0, win32con.SRCCOPY)
        if not rendered:
            return None
        GDI.GdiFlush()
        return Image.frombytes("RGB", (width, height), ctypes.string_at(pixels, size), "raw", "BGRX")
    finally:
        if original:
            GDI.SelectObject(memory, original)
        if bitmap:
            GDI.DeleteObject(bitmap)
        if memory:
            GDI.DeleteDC(memory)
        USER.ReleaseDC(hwnd, dc)


def frame(image, **metadata):
    # The Service Host has a 2 MiB wire-frame limit. Preserve physical geometry.
    limit = 1200000
    image = image.convert("RGB")
    if metadata.get("mode") == "window":
        output = io.BytesIO()
        image.save(output, "PNG", compress_level=3)
        if output.tell() <= limit:
            return encoded_frame(image, output, "image/png", metadata)
    for quality in (96, 92, 85, 75, 60, 40):
        output = io.BytesIO()
        image.save(output, "JPEG", quality=quality, subsampling=0)
        if output.tell() <= limit:
            return encoded_frame(image, output, "image/jpeg", metadata)
    raise RuntimeError("窗口画面超过传输容量，请缩小软件窗口后重试")


def encoded_frame(image, output, mime_type, metadata):
    return {"data": base64.b64encode(output.getbuffer()).decode("ascii"), "mimeType": mime_type,
            "width": image.width, "height": image.height, "timestamp": int(time.time() * 1000), **metadata}


def physical_screen(hwnd, x, y):
    point = wintypes.POINT(x, y)
    if not USER.LogicalToPhysicalPointForPerMonitorDPI(hwnd, ctypes.byref(point)):
        raise ctypes.WinError(ctypes.get_last_error())
    return point.x, point.y


def pointer_geometry(hwnd):
    with window_coordinates(hwnd):
        rect = win32gui.GetWindowRect(hwnd)
        left, top, right, bottom = rect
        return rect, (physical_screen(hwnd, left, top), physical_screen(hwnd, right - 1, bottom - 1))


def screen_point(hwnd, x, y):
    with window_coordinates(hwnd):
        left, top, _, _ = win32gui.GetWindowRect(hwnd)
        return physical_screen(hwnd, left + x, top + y)


def logical_screen(target, physical):
    point = wintypes.POINT(*physical)
    if not USER.PhysicalToLogicalPointForPerMonitorDPI(target, ctypes.byref(point)):
        raise ctypes.WinError(ctypes.get_last_error())
    return point.x, point.y


def target_at(hwnd, physical, pid):
    """Walk only owned child windows, converting into each recipient's DPI space."""
    target = hwnd
    while True:
        with window_coordinates(target):
            point = win32gui.ScreenToClient(target, logical_screen(target, physical))
            child = win32gui.ChildWindowFromPointEx(target, point, 0x0001 | 0x0002 | 0x0004)
        if not child or child == target or win32process.GetWindowThreadProcessId(child)[1] != pid:
            return target, point
        target = child


def pack_point(point):
    return (point[0] & 0xFFFF) | ((point[1] & 0xFFFF) << 16)


BUTTONS = {
    "left": (win32con.WM_LBUTTONDOWN, win32con.WM_LBUTTONDBLCLK, win32con.WM_LBUTTONUP, win32con.MK_LBUTTON),
    "middle": (win32con.WM_MBUTTONDOWN, win32con.WM_MBUTTONDBLCLK, win32con.WM_MBUTTONUP, win32con.MK_MBUTTON),
    "right": (win32con.WM_RBUTTONDOWN, win32con.WM_RBUTTONDBLCLK, win32con.WM_RBUTTONUP, win32con.MK_RBUTTON),
}
MODIFIER_FLAGS = {"Ctrl": win32con.MK_CONTROL, "Shift": win32con.MK_SHIFT, "Alt": 0}


def pointer(hwnd, action, pid):
    physical = screen_point(hwnd, int(action["x"]), int(action["y"]))
    target, point = target_at(hwnd, physical, pid)
    # USER32 virtualizes packed mouse coordinates between DPI contexts.
    # The resolved point is already in the recipient's context.
    with window_coordinates(target):
        packed = pack_point(point)
        modifiers = action.get("modifiers", [])
        flags = sum(MODIFIER_FLAGS[name] for name in modifiers)
        kind = action["kind"]
        # Mouse messages carry Ctrl/Shift in wParam. Alt has no MK flag.
        if "Alt" in modifiers:
            post_key(target, "Alt", True, alt=True)
        try:
            if kind == "wheel":
                wheel = pack_point((flags, int(action["delta"])))
                win32gui.PostMessage(target, win32con.WM_MOUSEWHEEL, wheel, pack_point(logical_screen(target, physical)))
            elif kind == "hover":
                win32gui.PostMessage(target, win32con.WM_MOUSEMOVE, flags, packed)
            else:
                down, double, up, button = BUTTONS[action.get("button", "left")]
                win32gui.PostMessage(target, down, flags | button, packed)
                try:
                    for x, y in action.get("path", []):
                        position = screen_point(hwnd, int(x), int(y))
                        packed = pack_point(win32gui.ScreenToClient(target, logical_screen(target, position)))
                        win32gui.PostMessage(target, win32con.WM_MOUSEMOVE, flags | button, packed)
                finally:
                    win32gui.PostMessage(target, up, flags, packed)
                if kind == "doubleClick":
                    win32gui.PostMessage(target, double, flags | button, packed)
                    win32gui.PostMessage(target, up, flags, packed)
        finally:
            if "Alt" in modifiers:
                post_key(target, "Alt", False, alt=True)
    return target


KEYS = {
    "Enter": 13, "Escape": 27, "Tab": 9, "Backspace": 8, "Delete": 46, "Insert": 45,
    "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34, "ArrowLeft": 37, "ArrowUp": 38,
    "ArrowRight": 39, "ArrowDown": 40, "Space": 32, "Ctrl": 17, "Shift": 16, "Alt": 18,
    "CapsLock": 20, "NumLock": 144, "ScrollLock": 145, "Pause": 19, "PrintScreen": 44,
    "ContextMenu": 93, "Minus": 189, "Equal": 187, "BracketLeft": 219, "BracketRight": 221,
    "Backslash": 220, "Semicolon": 186, "Quote": 222, "Backquote": 192, "Comma": 188,
    "Period": 190, "Slash": 191, "NumpadAdd": 107, "NumpadSubtract": 109, "NumpadMultiply": 106,
    "NumpadDivide": 111, "NumpadDecimal": 110, "NumpadEnter": 13,
    **{chr(key): key for key in (*range(48, 58), *range(65, 91))},
    **{f"F{key}": 111 + key for key in range(1, 25)},
    **{f"Numpad{key}": 96 + key for key in range(10)},
}
EXTENDED_KEYS = {"Delete", "Insert", "Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowUp",
                 "ArrowRight", "ArrowDown", "NumpadDivide", "NumpadEnter", "NumLock", "ContextMenu", "PrintScreen"}
KEY_MODIFIERS = {"ctrl", "shift", "alt"}
MENU_LABEL_CHARS = 512


def shortcut_signature(keys):
    parts = [key.strip().casefold() for key in keys]
    modifiers, key = parts[:-1], parts[-1]
    if key in KEY_MODIFIERS or not set(modifiers) <= KEY_MODIFIERS or len(set(modifiers)) != len(modifiers):
        return None
    return frozenset(modifiers), key


def find_menu_shortcut(menu, shortcut):
    """Read only public Win32 labels and enabled state from the attached menu tree."""
    pending = [(menu, True)]
    seen = set()
    match = None
    remaining = 512
    mask = (win32con.MIIM_STRING | win32con.MIIM_FTYPE | win32con.MIIM_STATE
            | win32con.MIIM_ID | win32con.MIIM_SUBMENU)
    while pending:
        current, enabled = pending.pop()
        if current in seen:
            return None
        seen.add(current)
        count = win32gui.GetMenuItemCount(current)
        if not 0 <= count <= remaining:
            return None
        remaining -= count
        style = win32gui_struct.EmptyMENUINFO(win32con.MIM_STYLE)
        win32gui.GetMenuInfo(current, style)
        if win32gui_struct.UnpackMENUINFO(style).dwStyle & win32con.MNS_NOTIFYBYPOS:
            enabled = False
        for index in range(count):
            item_data, _text_buffer = win32gui_struct.EmptyMENUITEMINFO(mask, text_buf_size=MENU_LABEL_CHARS)
            win32gui.GetMenuItemInfo(current, index, True, item_data)
            item = win32gui_struct.UnpackMENUITEMINFO(item_data)
            item_enabled = enabled and not item.fState & win32con.MFS_GRAYED
            if item.hSubMenu:
                pending.append((item.hSubMenu, item_enabled))
                continue
            if item.fType & (win32con.MFT_OWNERDRAW | win32con.MFT_SEPARATOR):
                continue
            # A tab separates the displayed shortcut from the item's name.
            if len(item.text.encode("utf-16-le", "surrogatepass")) >= (MENU_LABEL_CHARS - 1) * 2:
                return None
            label, tab, keys = item.text.partition("\t")
            if not label or not tab or shortcut_signature(keys.split("+")) != shortcut:
                continue
            if match is not None or not item_enabled or not 0 < item.wID <= 0xFFFF:
                return None
            match = item.wID
    return match


def post_menu_shortcut(hwnd, chord, pid):
    shortcut = shortcut_signature(chord)
    if shortcut is None:
        return False
    identity = win32process.GetWindowThreadProcessId(hwnd)
    if identity[1] != pid:
        raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
    if not win32gui.IsWindowEnabled(hwnd) or win32gui.IsIconic(hwnd):
        return False
    try:
        menu = win32gui.GetMenu(hwnd)
        command = find_menu_shortcut(menu, shortcut) if menu else None
    except pywintypes.error:
        return False  # The menu can change while its application is running.
    if command is None:
        return False
    if win32process.GetWindowThreadProcessId(hwnd) != identity:
        raise RuntimeError("窗口已经关闭或不属于当前工作区，请刷新画面")
    if win32gui.GetMenu(hwnd) != menu or not win32gui.IsWindowEnabled(hwnd) or win32gui.IsIconic(hwnd):
        return False
    # Use the same scoped command as a menu selection. Posted key messages
    # cannot set the receiver's GetKeyState for accelerator translation.
    win32gui.PostMessage(hwnd, win32con.WM_COMMAND, command, 0)
    return True


def post_key(hwnd, name, down, alt=False):
    key = KEYS[name]
    layout = win32api.GetKeyboardLayout(win32process.GetWindowThreadProcessId(hwnd)[0])
    scan = USER.MapVirtualKeyExW(key, 0, ctypes.c_void_p(layout))
    packed = 1 | (scan << 16) | (int(name in EXTENDED_KEYS) << 24) | (int(alt and name != "Alt" or alt and not down) << 29)
    if not down:
        packed |= 0xC0000000
    messages = (win32con.WM_SYSKEYDOWN, win32con.WM_SYSKEYUP) if alt or name == "Alt" else (win32con.WM_KEYDOWN, win32con.WM_KEYUP)
    win32gui.PostMessage(hwnd, messages[0 if down else 1], key, packed)


def keyboard(hwnd, target, action, pid):
    if action["kind"] == "text":
        encoded = action["text"].encode("utf-16-le")
        for index in range(0, len(encoded), 2):
            win32gui.PostMessage(target, win32con.WM_CHAR, int.from_bytes(encoded[index:index + 2], "little"), 1)
        return "window-message"
    chord = action["key"].split("+")
    if chord == ["Alt", "F4"]:
        # A system command can close the scoped top-level window without global key state.
        win32gui.PostMessage(hwnd, win32con.WM_SYSCOMMAND, win32con.SC_CLOSE, 0)
        return "window-message"
    if target == hwnd and len(chord) > 1 and post_menu_shortcut(hwnd, chord, pid):
        return "window-menu-command"
    pressed = []
    try:
        for name in chord:
            post_key(target, name, True, alt="Alt" in pressed)
            pressed.append(name)
    finally:
        for name in reversed(pressed):
            post_key(target, name, False, alt="Alt" in pressed)
            pressed.pop()
    return "window-message"
