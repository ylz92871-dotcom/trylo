"""UI Automation for explicit actions on a currently owned window's controls."""
from collections import deque
import os
from pathlib import Path
from uuid import uuid4

import win32gui
import win32process


PATTERNS = {
    "invoke": (10000, "IUIAutomationInvokePattern"),
    "setValue": (10002, "IUIAutomationValuePattern"),
    "toggle": (10015, "IUIAutomationTogglePattern"),
}
# Restrict automatic pattern selection to standard controls. Toolkits may
# expose a password edit without Value; no control values are read or echoed.
CONTROL_PATTERNS = {50000: "invoke", 50002: "toggle", 50004: "setValue"}


class Accessibility:
    def __init__(self):
        self.api = self.types = None
        self.previous = {}

    def connect(self):
        if self.api is None:
            from comtypes import client

            # The portable runtime is read-only. Generate typelib wrappers in memory.
            client.gen_dir = None
            self.types = client.GetModule(str(Path(os.environ["SystemRoot"]) / "System32" / "UIAutomationCore.dll"))
            self.api = client.CreateObject(self.types.CUIAutomation8, interface=self.types.IUIAutomation2)
            self.api.ConnectionTimeout = 1000
            self.api.TransactionTimeout = 1000
        return self.api

    def inspect(self, hwnd, pid, source):
        self.previous.pop(source, None)
        api = self.connect()
        root = api.ElementFromHandle(hwnd)
        if root.CurrentProcessId != pid:
            raise RuntimeError("控件树不属于当前工作区软件")
        walker = api.ControlViewWalker
        pending = deque([(root, None)])
        nodes, actions = [], {}
        omitted_children = False
        # The UIA receipt shares the Host's 2 MiB frame envelope with the image.
        while pending and len(nodes) < 128:
            element, parent = pending.popleft()
            if element.CurrentProcessId != pid or element.CurrentIsOffscreen:
                continue
            control = element.CurrentNativeWindowHandle
            if control and control != hwnd and not win32gui.IsChild(hwnd, control):
                continue
            identifier = "uia:" + uuid4().hex
            control_type = element.CurrentControlType
            action = CONTROL_PATTERNS.get(control_type)
            if action and element.CurrentIsEnabled:
                number, interface = PATTERNS[action]
                pattern = element.GetCurrentPattern(number)
                if pattern:
                    typed = pattern.QueryInterface(getattr(self.types, interface))
                    if action != "setValue" or not typed.CurrentIsReadOnly:
                        actions[identifier] = (hwnd, pid, element, action)
                if identifier not in actions:
                    action = None
            else:
                action = None
            nodes.append({"id": identifier, "parentId": parent, "controlType": control_type,
                          "name": (element.CurrentName or "")[:128], "pattern": action})
            child = walker.GetFirstChildElement(element)
            while child and len(nodes) + len(pending) < 128:
                pending.append((child, identifier))
                child = walker.GetNextSiblingElement(child)
            omitted_children |= bool(child)
        self.previous[source] = actions
        return nodes, omitted_children or bool(pending)

    def execute(self, hwnd, pid, action):
        selected = self.previous.get(action.get("source", "user"), {}).get(action["controlId"])
        if not selected or selected[:2] != (hwnd, pid) or selected[3] != action["pattern"]:
            raise RuntimeError("控件已失效，请重新读取控件树")
        self.previous.clear()  # An action can invalidate either observer's window state.
        _, _, element, method = selected
        control = element.CurrentNativeWindowHandle
        if (win32process.GetWindowThreadProcessId(hwnd)[1] != pid or element.CurrentProcessId != pid
                or element.CurrentIsOffscreen or not element.CurrentIsEnabled
                or (control and control != hwnd and not win32gui.IsChild(hwnd, control))):
            raise RuntimeError("控件已不可用，请重新读取控件树")
        # For virtual controls, verify current ancestry as well as PID.
        api = self.connect()
        root = api.ElementFromHandle(hwnd)
        current = element
        while current and not api.CompareElements(root, current):
            current = api.ControlViewWalker.GetParentElement(current)
        if not current:
            raise RuntimeError("控件已离开当前窗口，请重新读取控件树")
        number, interface = PATTERNS[method]
        pattern = element.GetCurrentPattern(number)
        if not pattern:
            raise RuntimeError("控件不再支持该操作，请重新读取控件树")
        typed = pattern.QueryInterface(getattr(self.types, interface))
        if method == "invoke":
            typed.Invoke()
        elif method == "toggle":
            typed.Toggle()
        elif typed.CurrentIsReadOnly:
            raise RuntimeError("控件为只读，请重新读取控件树")
        else:
            typed.SetValue(action["text"])
