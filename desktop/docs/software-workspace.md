# Background software workspace

Status: implementation, 2026-11-10. Native acceptance is recorded separately.

The shared AppShell exposes one software dock in Code and Work. It shows the
actual application beside the conversation, with application/window selection,
freshness, a separate SOLIDWORKS model view, manual takeover, refresh, expansion
and explicit stop. Closing the dock hides it. Stopping requests a normal close
from eligible managed application windows and releases the workspace Job within
the existing stop deadline. Save through the application API before stopping.
Save prompts require user input, and unsaved changes may be lost. No main-desktop
attachment, mouse movement or focus fallback.

On Windows, the picker and `software_status` list executables from App Paths,
CAD COM registrations, and direct shortcuts in the user and shared Start menus.
Matching paths appear once. A shortcut must point to an existing `.exe` and be
defined without command-line arguments. Use an explicit executable path for unlisted
programs and pass any needed arguments through `software_open`. Discovery reads
shortcut metadata. The workspace always launches the executable directly on its
own Win32 desktop.

The standard Windows VS Code installation launches with a workspace-specific
user data and extensions directory plus software rendering. This allows it to
open a specified file alongside an existing VS Code instance. Installations that
use VS Code Portable Mode use the ordinary launch rules. [VS Code command-line
options](https://code.visualstudio.com/docs/configure/command-line)

The Service Host owns conversation scopes, capabilities and control leases. The
existing CLI remains the sole execution and approval authority. The new MCP
surface is classified by the existing router; read-only denies writes, automatic
mode admits the authorized tools, and an explicitly disabled computer capability
does not mount this surface. Existing CAD tool schemas and classifiers remain
unchanged. Their transport places the server on the same hidden desktop. A COM
guard validates the application PID and refuses COM service-manager launches or
attachment to another instance. It does not replay failed/unknown writes.

Native ownership uses a unique Win32 desktop and kill-on-close process job. The
controller starts a worker, assigns the job, then releases its bootstrap. Child
applications and API servers inherit ownership. EOF, explicit stop, isolation
failure or Host exit releases the job. Existing desktop applications are never
terminated. Session loss is visible and requires a new explicit start. This is
window/input placement isolation, not an account/filesystem security sandbox.

Frames are pull-driven, one request at a time, only while the dock is visible.
Window captures prefer lossless PNG for text and line work. Detailed frames use
high-quality JPEG within the Service Host's 2 MiB wire limit. Screenshot and input
pixels share the application's DPI context, including legacy DPI-unaware apps.
The dock fits the whole frame within the available width and height by default.
Choose a fixed zoom level, or use **自由缩放** and its 10%–400% slider. Ctrl or
Command with the wheel zooms around the pointer. Drag with the middle button or
enable **平移画面** and drag with the left button to move the preview. During
takeover, plain wheel input goes to the software and Alt-wheel scrolls the preview.
Clicks and drags map to the original window pixels at the current zoom and scroll
position. A new window or modal opens in fit mode. The last decoded image stays
visible during a resize until the next image is ready. Pointer input uses the
current geometry, and the image clears when its native window disappears. With the
software image focused, Escape goes to the application when delivered by the host.

During user takeover, **随侧窗自适应** updates the managed application window
as the pane is dragged. It converts the viewport dimensions to the application's
DPI context so the application's own controls can reflow. Each resize uses the
latest measured size, with one request in flight. An application may enforce its
own minimum or fixed size, and the image continues to fit the pane. Dialog and
model views fit the area using their captured dimensions.

**软件工作区全屏** uses the main Tauri window's system fullscreen, or element
fullscreen in the browser harness. The picture fits the available screen area
without stretching. The compact overlay exposes the exit action and a toggle
for the rest of the controls. The same application, conversation scope and control lease
continue in fullscreen. Exit restores the prior window presentation, including
an existing host fullscreen state.
Hidden desktops do not render every GPU surface through GDI;
SOLIDWORKS uses its native image export for its model view. Model images are
read-only; click interaction belongs to the software-window view. Posted input
is application-dependent and returns a delivery receipt, not an acceptance claim.
User takeover selects the software-window view so the user can click and type.
It stops admission of new model writes, waits for the active API call to complete,
and then admits scoped user input. The lease stays with the user while their
clicks and keys are sent in order. While waiting, explicit user
input can target an observed owned modal dialog, so a blocked API call can finish;
the native worker rechecks that it is still a dialog before posting input.
The window observer recognizes Win32 dialogs and visible, enabled modal windows
with a disabled owner in the same process, including Qt recovery dialogs.
It does not interrupt/replay the active modeling command. Dialogs remain visible to the
user/model; authentication or security decisions are not automatically accepted.

## Interface direction

The user is following a model-building task while reading its event stream.
The canvas is the focal element; compact chrome keeps the conversation legible.
Domain cues: drawing sheet, viewport, application tab, view orientation, control
handoff and saved document. Palette: existing paper, warm gray, graphite, muted
gold and success green tokens. Signature: a quiet bottom control strip binds the
visible window, freshness and current operator. Avoid a dashboard-card grid,
decorative CAD graphics and fake live/FPS claims. Use the existing shell rail,
spacing, typography, border depth, light/dark tokens and keyboard focus treatment.

Verification covers actual Code/Work callers, disabled/automatic/read-only
classification, scope isolation, takeover during API calls, stop/disconnect,
native fixture input, real installed CAD applications, real image content,
Default-desktop isolation, packaged asset closure and rendered UI states.

## Windows application discovery verification, 2026-11-27

The discovery regression uses real Windows Shell Link files. It covers shared
and per-user menus, path deduplication against the registry, Unicode names,
invalid or missing targets, shortcuts with arguments, and Startup exclusions.
From the repository root, run the regression with the built-in Python:

```powershell
& 'desktop/src-tauri/resources/desktop-services/builtin-tools/computer/python/python.exe' `
  -B 'desktop-services/tests/tooling/software-workspace-discovery.py'
```

The installed list reports launch candidates. Window rendering, startup dialogs,
and posted input remain application-dependent.

Historical local records dated 2026-11-27 cover application discovery, packaged
resources, real application operations, normal close, and the shared Code/Work
side panel with a Win32 test window and Proteus. Those records are retained in
the development workspace and are not distributed with this public source tree.
They do not establish native acceptance of a later installer.

Current release checks and unverified scope are listed in the
[Desktop 2.2.0 release notes](../../docs/release/DESKTOP_2_2_0.md).
