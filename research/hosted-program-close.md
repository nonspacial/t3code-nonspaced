# How can T3 ask any hosted program to close, and tell what happened?

Research for issue #126 (map: #123). Feeds #129 (spike), #131 (control hook) and #130 (profile fields).
Checked on 2026-12-05 against labwc 0.20.3, wlroots 0.20.2, the wlr-protocols foreign-toplevel XML,
Wine 9.0 (`winex11.drv`, `win32u`), Blender 4.5, Qt 6.8, and the helper in `native/hidden-display`
on `nonspaced`. Nothing was launched; every claim below is read from source.

## Answer

**The helper asks the compositor to close the program's main window through
`zwlr_foreign_toplevel_handle_v1.close`.** labwc maps that request to `view_close()`, the same
function its ✕ button and its `Close` action call, so the program gets exactly what a click on ✕
would send: `xdg_toplevel.close` for Wayland programs, and `WM_DELETE_WINDOW` for X11 programs
under XWayland. Wine turns `WM_DELETE_WINDOW` into `WM_SYSCOMMAND/SC_CLOSE`, which the default
window procedure turns into `WM_CLOSE`, which is where a Windows program shows "Save changes?".

**The helper already holds the right tool.** It binds `zwlr_foreign_toplevel_manager_v1` (v1 to v3)
and keeps a list of toplevels with title, fullscreen and minimized. It does this only when started
with `--window-title`, and it ignores `app_id` and `parent`. To report what happened after a close
it needs three small changes: bind the manager for every program, keep `app_id` and `parent`, and
report window changes to T3.

**What happened is read from two signals, the process and the window list:**

| After the close | Process | Windows | T3 reads it as |
|---|---|---|---|
| Program closed | exited, code 0 | none | `closed` |
| Program crashed or was killed | exited, signal or non-zero code | any | `crashed` |
| Save prompt (a separate window) | alive | main window still listed, a new window appeared since the close (usually with `parent` = main) | `prompt` |
| No visible answer | alive | unchanged | `noAnswer`: an in-window prompt, busy, or ignored. The pane shows which |
| Windows gone, still running | alive | none | `finishing` (saving, or hidden to a tray) |

T3 cannot tell an in-window prompt from an ignored close or a busy program without a control hook or
looking at the pixels. That is acceptable under the baseline: the prompt appears in the pane, the
person answers it there, and T3 never kills a program with a window. The state the pane shows
for `noAnswer` should say "waiting on the program", not "ignored".

## The close path, end to end

### labwc honours `zwlr_foreign_toplevel_handle_v1.close`

- labwc creates both `wlr_foreign_toplevel_manager_v1` and `ext_foreign_toplevel_list_v1` at
  startup ([server.c#L792-L797](https://github.com/labwc/labwc/blob/0.20.3/src/server.c#L792-L797)).
  Both are "privileged interfaces", allowed to every client unless `rc.xml` has a
  `<privilegedInterfaces>` block
  ([labwc-config.5.scd#L1614-L1644](https://github.com/labwc/labwc/blob/0.20.3/docs/labwc-config.5.scd#L1614-L1644),
  [rcxml.c#L1588](https://github.com/labwc/labwc/blob/0.20.3/src/config/rcxml.c#L1588)). T3's
  config has none.
- The handle's `request_close` signal calls `view_close(view)`
  ([wlr-foreign.c#L53-L60](https://github.com/labwc/labwc/blob/0.20.3/src/foreign-toplevel/wlr-foreign.c#L53-L60)).
  `view_close` calls the view's `close` implementation
  ([view.c#L502-L508](https://github.com/labwc/labwc/blob/0.20.3/src/view.c#L502-L508)), the same
  one the `Close` action uses
  ([action.c#L1072-L1076](https://github.com/labwc/labwc/blob/0.20.3/src/action.c#L1072-L1076)).
  T3's `rc.xml` binds the ✕ button's left click to that `Close` action
  ([display.rs, `labwc_config`](../native/hidden-display/src/display.rs)). The helper's request is
  therefore the ✕ click, exactly.
- For a Wayland window, `close` is `wlr_xdg_toplevel_send_close`
  ([xdg.c#L676-L679](https://github.com/labwc/labwc/blob/0.20.3/src/xdg.c#L676-L679)); for an
  XWayland window it is `wlr_xwayland_surface_close`
  ([xwayland.c#L603-L606](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L603-L606)).
- The protocol promises nothing about the result: "this gives no guarantees the toplevel will
  actually be destroyed. If and when this happens, the `closed` event will be emitted"
  ([wlr-foreign-toplevel-management-unstable-v1.xml#L179-L188](https://gitlab.freedesktop.org/wlroots/wlr-protocols/-/blob/master/unstable/wlr-foreign-toplevel-management-unstable-v1.xml#L179-L188)).
  The helper must observe the outcome; it gets no reply.

`ext-foreign-toplevel-list` cannot replace it: it is a read-only list (identifier, title, app_id)
with no close request, no parent and no state. labwc offers it, but it adds nothing the wlr
protocol lacks. A labwc keybind with `Close` would also work (the helper already drives labwc
through the F19 refit key), but it closes the *focused* window, so it cannot aim at the main window
while a dialog has focus. The foreign-toplevel request names its window.

### XWayland: `WM_DELETE_WINDOW`, or a kill

`wlr_xwayland_surface_close` sends a `WM_DELETE_WINDOW` client message when the window lists that
atom in `WM_PROTOCOLS`, and otherwise calls **`xcb_kill_client`**
([xwm.c#L2218-L2238](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/xwm.c#L2218-L2238)).
So for an X11 program that does not take part in `WM_DELETE_WINDOW`, the polite close is in fact a
force-kill of its X connection. Wine, GTK, Qt and SDL all set the atom; old Xlib and Motif
programs might not. The foreign-toplevel protocol does not show `WM_PROTOCOLS`, so the helper
cannot check this without its own X connection to the program's XWayland display (see risks).

### Wine: `WM_DELETE_WINDOW` → `SC_CLOSE` → `WM_CLOSE`

- Every Wine top-level X window lists `WM_DELETE_WINDOW` and `_NET_WM_PING` in `WM_PROTOCOLS`, sets
  `WM_CLASS` to the process name for both res_name and res_class, and sets `_NET_WM_PID` to its own
  pid ([window.c#L853-L889](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/dlls/winex11.drv/window.c#L853-L889)).
  labwc uses the WM_CLASS class as the window's `app_id`
  ([xwayland.c#L586-L599](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L586-L599)),
  so a Wine window's `app_id` is e.g. `TouchDesigner.exe`.
- On `WM_DELETE_WINDOW`, Wine pretends to click the window's close button
  ([event.c#L615-L675](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/dlls/winex11.drv/event.c#L615-L675)):
  - It **ignores the request if the window is disabled**. A Windows modal dialog disables its
    owner, so a second close sent to the main window while "Save changes?" is up does nothing.
  - It ignores it if the class has `CS_NOCLOSE` or the system menu's Close item is greyed.
  - Otherwise it activates the window as a click would and posts `WM_SYSCOMMAND, SC_CLOSE`.
  - The Wine **desktop window** gets `SC_CLOSE` directly: under a Wine virtual desktop
    (`explorer /desktop`) a close goes to the whole desktop, not to the program. Profiles must not
    use one.
- `SC_CLOSE` in the default window procedure sends `WM_CLOSE`
  ([defwnd.c#L987-L988](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/dlls/win32u/defwnd.c#L987-L988)),
  the message on which a Windows program asks to save. Whether TouchDesigner's prompt is a separate
  Win32 window or drawn inside its main window is not in any source available here; #129 must look.
- An owned Wine window (a dialog or tool palette) gets `WM_TRANSIENT_FOR` set to its owner's root,
  and `_NET_WM_WINDOW_TYPE_DIALOG` when it is a popup or has a modal frame
  ([window.c#L793-L819](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/dlls/winex11.drv/window.c#L793-L819)).
  labwc turns `WM_TRANSIENT_FOR` into the view's parent
  ([xwayland.c#L184-L188](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L184-L188)) and
  forwards it as the foreign-toplevel `parent` event. Wine does **not** set
  `_NET_WM_STATE_MODAL`, so "modal" is not visible; "has a parent and appeared after the close" is
  the usable sign. A `MessageBox` with no owner window has no parent at all.

### Wayland programs (FreeCAD through Qt, Blender)

- **Qt** delivers `xdg_toplevel.close` as a spontaneous `QCloseEvent`, where FreeCAD's main window
  asks to save. Qt **drops a close event aimed at a window blocked by a modal dialog**
  ([qguiapplication.cpp#L2867-L2882](https://github.com/qt/qtbase/blob/6.8/src/gui/kernel/qguiapplication.cpp#L2867-L2882)),
  so, as with Wine, a repeated close while the prompt is up is harmless. A `QMessageBox` is its own
  `xdg_toplevel` with a parent; labwc forwards that parent to foreign-toplevel clients at map time
  ([view-impl-common.c#L23-L38](https://github.com/labwc/labwc/blob/0.20.3/src/view-impl-common.c#L23-L38)).
- **Blender** shows its quit prompt *inside* its window, not as a new toplevel: closing a main
  window calls `wm_quit_with_optional_confirmation_prompt`, which raises the window and opens
  `wm_confirm_quit`'s popup in it
  ([wm_window.cc#L398-L429](https://projects.blender.org/blender/blender/src/branch/blender-v4.5-release/source/blender/windowmanager/intern/wm_window.cc#L398-L429)).
  Closing a window that has a parent, or when another main window remains, only closes that window
  ([wm_window.cc#L437-L453](https://projects.blender.org/blender/blender/src/branch/blender-v4.5-release/source/blender/windowmanager/intern/wm_window.cc#L437-L453)).
  The helper keeps Blender's first (main) window minimized, so the prompt would never reach the
  stream, and the viewport window T3 streams is a child window whose close would only close the
  viewport. **The Blender profile keeps its add-on quit** (the hook) and must not get the baseline
  close. That is also the general lesson: the baseline needs a profile to name its main window, and
  a profile that hides its main window needs a hook.

## Watching what remains

The helper already binds `zwlr_foreign_toplevel_manager_v1` before the program starts, so it sees
every window from the first
([wayland.rs#L324-L329](../native/hidden-display/src/wayland.rs#L324-L329)), and tracks `Title`,
`State` and `Closed` ([wayland.rs#L1228-L1290](../native/hidden-display/src/wayland.rs#L1228-L1290)).
It skips `AppId` and `Parent` events (`_ => {}`) and binds only when `--window-title` is given.

What labwc lists, and what it leaves out:

- **Listed:** each mapped view that can take focus and is not `skipTaskbar`
  ([view-impl-common.c#L23-L38](https://github.com/labwc/labwc/blob/0.20.3/src/view-impl-common.c#L23-L38)).
  For XWayland that means passive or locally-active input windows, and globally-active ones of type
  normal or dialog
  ([xwayland.c#L107-L165](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L107-L165)).
  Normal windows and dialogs are covered.
- **Not listed:** override-redirect X windows (menus, tooltips, some custom-drawn popups), which
  labwc keeps as unmanaged surfaces; no-input windows; and anything a window rule marks
  `skipTaskbar`. A prompt drawn as an override-redirect window would look like `noAnswer`.
- **`closed` fires on unmap, not only on destroy.** labwc destroys the handle when a view unmaps
  ([view-impl-common.c#L61-L68](https://github.com/labwc/labwc/blob/0.20.3/src/view-impl-common.c#L61-L68)),
  and a remapped window gets a new handle. A program that hides its main window to a tray, or
  hides and reshows it, looks like "closed" while it runs. **Process exit, not an empty window
  list, says the program ended.**
- **`parent` is set once, at map,** and only when the parent already has a handle. A parent change
  later is not forwarded. Good enough for dialogs, which map after their owner.
- **No process id.** Neither foreign-toplevel protocol carries a pid. It does not matter here:
  each hosted program has its own labwc, so every listed window belongs to that program or to
  processes it started.
- **No responsiveness check.** wlroots can ping XWayland and xdg clients
  ([xwm.c#L2797-L2807](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/xwm.c#L2797-L2807)),
  but labwc never calls those functions, and no client protocol exposes them. "Busy" cannot be told
  from "ignored" through the compositor.

The helper should send T3 one event per change, in the style of `windowCaptured`: an id of its
own (a counter, since handles are not stable across remaps), `title`, `appId`, `parent` (that id or
null), and `fullscreen`/`minimized`/`activated`. Window changes are rare, so this is far inside the
wire budgets in `16_performance-regressions`. The `exited` event already carries code and signal.

## Timeouts and fallbacks

Recommended starting values; #129 should confirm them on TouchDesigner and FreeCAD.

1. **Answer window: 3 s after the close.** If the program exited, it is `closed` or `crashed` at
   once. Otherwise classify by the windows: target gone (→ `finishing` or, with others left,
   still open), a window new since the close (→ `prompt`), or nothing (→ `noAnswer`). This only
   picks the pane's words; it ends nothing.
2. **A close the person asked for has no deadline.** The prompt is theirs to answer in the pane.
   Cancelling a prompt leaves the program open, which T3 reads as `gaveUp` once the windows are
   back to how they were and the 3 s window has passed.
3. **A background close (settle, switch-off) is sent once.** It cannot carry a deadline or be
   withdrawn, unlike the add-on's quits (`QuitRequest.deadline`, `cancelQuit`): once sent, a prompt
   stays up until someone answers it. It should not be owed and resent. Wine and Qt both ignore a
   second close while a modal prompt is up, but resending is pointless and an unowned `MessageBox`
   might not block it. The pane shows the waiting prompt when the thread is next opened.
4. **Windowless but running: allow 60 s, then stop it.** The baseline forbids a force-kill only
   while a window remains. A program can write its last save after its windows close (Blender's
   quit copy is the known case), so the grace must be generous. Make it a profile field.
5. **Force-kill stays where it is today:** T3 stopping and a deleted thread, through the existing
   `quit` (`SIGTERM`, 5 s, `SIGKILL`;
   [main.rs `stop`](../native/hidden-display/src/main.rs#L336-L350)).
6. **An exit nobody asked for** with code 0 is the person using the program's own File › Quit in
   the pane: treat it as `closed`. A signal or non-zero code is `crashed`, as Blender's exits are
   today.

## How it maps onto T3's quit record

The helper's `quit` command today means "stop": the session returns, `Children::shutdown` sends
the program `SIGTERM` and then `SIGKILL` after 5 s
([main.rs#L336-L350](../native/hidden-display/src/main.rs#L336-L350),
[main.rs#L525](../native/hidden-display/src/main.rs#L525)). That explains the TouchDesigner spike
ending with no prompt. Keep `quit` and `detach` as they are and add one command, **`close`**, that
sends `close` to the window the profile names as main and returns nothing itself. The answer is
the window events and `exited`.

On the server, the baseline fits the existing `QuitRequest`
(`apps/server/src/hostedBlender/HostedBlender.ts`) without a second model:

- `kind: "close"` is the ✕ close; `"stop"` covers T3 stopping and a deleted thread. `discard`,
  `save` and `ifClean` need a hook and stay hook-only.
- `heard` gains what the helper can report for a program without a hook: `prompt` (with the new
  window's title), `noAnswer`, `finishing`. `accepted`, `saving` and `held` stay hook answers.
- `phase` works as it does: `asking` once sent, `gaveUp` when the program stays open, `stopping`
  only for the stop paths. `owed` does not apply to a hookless close (point 3 above).
- The rule "an answer to a quit no path still waits on changes nothing" holds: window events are
  read against the current request only.

## Open risks / for later tickets

- **#129 (spike):** whether TouchDesigner's save prompt is a separate Win32 window (listed, with a
  parent) or drawn inside its own window (`noAnswer`); the same for FreeCAD's `QMessageBox`; whether
  Wine's helper processes (`explorer.exe`, a crash dialog from `winedbg`) map windows that would
  count as "still open"; whether `wineserver` and Wine's service processes outlive the program and
  need stopping with the display; and real timings for the 3 s and 60 s values. Also check that the
  helper's chosen main window under Wine really is the top-level `HWND` and not a hidden owner
  window.
- **#131 (control hook):** without a hook, T3 cannot know unsaved state, cannot cancel a close it
  sent, and cannot tell an in-window prompt from a busy program. A hook's quit answers should map
  onto the same `heard` tags Blender's add-on uses, so the baseline and hook paths share one
  record. Decide whether agents may answer a prompt that a background close raised: with input
  tools, an agent could click "Don't save".
- **#130 (profile fields):** `mainWindow` (title or app_id pattern; default the first parentless
  window), `display: wayland | x11` (X11 needs labwc's XWayland `DISPLAY` handed over, as the spike
  found), `exitGrace` (default 60 s), `ignoreWindows` (app_ids that never count as remaining, e.g.
  Wine's tray), and "baseline close: no" for a profile like Blender whose main window stays hidden.
- **X11 programs without `WM_DELETE_WINDOW` get killed by a "close".** To guard against it, the
  helper would need an X11 connection to read `WM_PROTOCOLS` before asking. Wine and the toolkits
  set it; the risk is for unusual X11 programs, so it can wait until a profile needs it.
- **Override-redirect prompts are invisible** to the window list; the pane still shows them.
