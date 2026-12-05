# Hidden display: X11 `DISPLAY`, user audio, and the rest of the session

Research for #125 (map #123). Answers how `native/hidden-display` can give X11 programs (Wine
included) a working `DISPLAY` and give hosted programs the user's audio, and lists what else the
isolated environment hides from creative programs.

Versions read: labwc 0.20.3, wlroots 0.20.2, Xwayland 24.1, PipeWire 1.6, WirePlumber 0.5.10,
libpulse 17.0, libdbus 1.16.2, GLib 2.86, Flatpak 1.18.0, gamescope 3.16.17, distrobox 1.8.2.2,
Wine 9.0, Qt 6.8. Nothing was started for this research; every claim below comes from source,
man pages or upstream docs, linked inline.

## Answer in short

- **DISPLAY.** labwc picks the XWayland display number and binds its sockets when it starts, before
  any X client exists, and puts `DISPLAY` in its own environment. Its documented way to hand that to
  another process is the `autostart` script, which runs with `DISPLAY` set. The helper already owns
  labwc's config directory (`-C`), so it should write an `autostart` that writes `$DISPLAY` to a
  file in the private runtime directory, wait for that file next to the Wayland socket, and add
  `DISPLAY` to the program's environment. An empty file means XWayland failed, which the helper can
  report. No cookie is needed: wlroots starts Xwayland without `-auth`.
- **Audio.** The private `XDG_RUNTIME_DIR` is the only thing hiding PipeWire. Both client libraries
  accept an explicit address: `PIPEWIRE_REMOTE` takes an absolute socket path, and `PULSE_SERVER`
  takes `unix:<path>`. The helper should set both to the user's real sockets when the profile has
  audio on, and leave them out when it is off. That covers native PipeWire, PulseAudio (Wine's
  default driver), ALSA through `pipewire-alsa`, and JACK through `pipewire-jack`.
- **Security.** Audio-on makes the program an unrestricted PipeWire client: it can play, record any
  microphone, record other programs' output, and change volumes and routing. Audio-off only stops
  programs that follow the environment; a hosted program runs as the user and can reach the real
  socket by its absolute path. That matches map #123's stance ("A sandbox for hosted programs: out
  of scope"). The switch decides default behaviour. It is not a security boundary.
- **The rest.** `isolated()` removes only `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, `DISPLAY`,
  `XDG_RUNTIME_DIR`, `TMPDIR` and `T3CODE_*`. Everything else passes through, including
  `DBUS_SESSION_BUS_ADDRESS`, `XAUTHORITY`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP` and the
  `XDG_*` folders. So whether a hosted program reaches the user's D-Bus session today depends on
  how T3 was launched. The biggest trap is the session bus: dialogs, portals, notifications and
  single-instance hand-offs can land on the user's desktop instead of in the pane. That needs an
  explicit decision (see the Session D-Bus row in section 3).

## 1. How labwc exposes XWayland

### Lazy start, display number, sockets

- labwc creates XWayland with `wlr_xwayland_create(..., /* lazy */ !rc.xwayland_persistence)`
  during `server_init()`, and then calls `setenv("DISPLAY", server.xwayland->display_name)` in its
  own process
  ([labwc src/xwayland.c `xwayland_server_init`](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L1093)).
  If XWayland cannot be created, labwc runs `unsetenv("DISPLAY")` and carries on without it.
- `<core><xwaylandPersistence>` defaults to `no`, so XWayland is **lazy**: "launch on demand and
  die when it is no longer needed"
  ([labwc-config(5)](https://github.com/labwc/labwc/blob/0.20.3/docs/labwc-config.5.scd)).
- wlroots chooses the display number and binds the sockets at creation, not at first connection.
  `open_display_sockets()` walks `:0` to `:32` and takes the first free `/tmp/.X<n>-lock`
  (`O_CREAT|O_EXCL`, written with the compositor's PID). It binds two listening sockets: the
  abstract `@/tmp/.X11-unix/X<n>` and the file `/tmp/.X11-unix/X<n>`
  ([wlroots xwayland/sockets.c](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/sockets.c#L149)).
  In lazy mode wlroots watches those sockets and runs `Xwayland` on the first connection
  ([server.c `server_start_lazy`](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/server.c)).
  So `DISPLAY` is valid from the moment labwc is up, even though no Xwayland process exists yet.
- Lazy mode passes `-terminate 10`: Xwayland exits 10 s after its last client leaves, and labwc
  keeps the sockets for the next start
  ([xwayland.c](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/xwayland.c#L147)).
  `DISPLAY` stays the same across restarts, but X server state (selections, properties) does not.
- Xwayland is exec'd as `Xwayland :<n> -rootless -core -terminate [10] -listenfd <fd> -listenfd <fd>
  -displayfd <fd> -wm <fd>`. `-displayfd` goes to wlroots, not to anyone outside.
  `$WLR_XWAYLAND` overrides the binary
  ([server.c `exec_xwayland`](https://gitlab.freedesktop.org/wlroots/wlroots/-/blob/0.20.2/xwayland/server.c)).

### Authentication

- wlroots passes no `-auth`. Without an authorization file the X server uses its host-based list,
  which "initially consists of the host on which the server is running"
  ([Xserver(1), access control](https://www.x.org/releases/current/doc/man/man1/Xserver.1.xhtml)).
  Local connections are accepted, so the child needs no `XAUTHORITY`.
- The abstract socket ignores file permissions
  ([unix(7), "Abstract sockets"](https://man7.org/linux/man-pages/man7/unix.7.html)). Any local
  process in the same network namespace, of any user, can connect to the hidden display. Every
  wlroots desktop (sway, labwc as a session) has the same property. Flatpak's docs flag it as the
  reason a shared network namespace exposes the host X server
  ([Flatpak sandbox permissions, footnote 2](https://github.com/flatpak/flatpak-docs/blob/master/docs/sandbox-permissions.rst)).
- X11 has no isolation between clients on one server (Xserver(1): "if a program can connect to a
  display, it has full run of the screen"). Each hosted program gets its own labwc and therefore
  its own Xwayland, so two hosted programs never share an X server.

### Ways an outside process can learn `DISPLAY`

| Option                                                                   | Works?                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`autostart` script** in labwc's config dir writes `$DISPLAY` to a file | Yes, documented           | labwc-config(5): autostart runs "after labwc has read its configuration … Additionally, the environment variables WAYLAND_DISPLAY and (when labwc is built with Xwayland support) DISPLAY will be defined." With `-C`, labwc looks for files only in that directory ([src/common/dir.c](https://github.com/labwc/labwc/blob/0.20.3/src/common/dir.c)), so the user's own `~/.config/labwc/autostart` never runs. This is the spike's method. |
| `-s` / `-S <command>` startup command                                    | Yes                       | Same environment as autostart, but labwc would own the child. The helper needs the child for its pidfd, death signal and stderr routing, so this only fits as a one-line reporter, which is the same as autostart.                                                                                                                                                                                                                           |
| Find `/tmp/.X<n>-lock` whose PID is labwc's                              | Works today               | Internal to wlroots (the X lock-file convention), not a labwc interface. It cannot tell "XWayland failed" from "not yet". Useful only as a cross-check.                                                                                                                                                                                                                                                                                      |
| Read `/proc/<labwc>/environ`                                             | **No**                    | That file shows the environment at `execve`. Later `setenv` calls do not appear in it ([proc_pid_environ(5)](https://man7.org/linux/man-pages/man5/proc_pid_environ.5.html)).                                                                                                                                                                                                                                                                |
| `xinitrc` script                                                         | Only when Xwayland starts | Runs on every (lazy) Xwayland start ([labwc `handle_server_ready`](https://github.com/labwc/labwc/blob/0.20.3/src/xwayland.c#L1079)), so it never runs if no X client connects. Wrong trigger.                                                                                                                                                                                                                                               |
| Inspect `/tmp/.X11-unix`                                                 | Racy                      | Other displays share the directory, and nothing ties a socket to this labwc except the lock file.                                                                                                                                                                                                                                                                                                                                            |

### A trap: labwc's activation-environment update

On startup labwc may run `dbus-update-activation-environment` and `systemctl --user
import-environment` with its `WAYLAND_DISPLAY`, `DISPLAY` and related variables. On exit it sets
them to empty strings in D-Bus and unsets them in systemd. It does this by default only on the DRM
backend, and it can be forced on with `LABWC_UPDATE_ACTIVATION_ENV`
([labwc(1) "SESSION MANAGEMENT"](https://github.com/labwc/labwc/blob/0.20.3/docs/labwc.1.scd),
[src/config/session.c `should_update_activation`](https://github.com/labwc/labwc/blob/0.20.3/src/config/session.c#L193)).
The helper runs labwc headless, so this is off. But `isolated()` passes the parent's environment
through, so a user who exports `LABWC_UPDATE_ACTIVATION_ENV=1` (plausible for someone whose own
desktop is labwc) would have every hidden display push its `DISPLAY` into the user's D-Bus and
systemd activation environment. D-Bus-activated desktop programs would then open on the hidden
display, and each hidden display would blank `DISPLAY` for the desktop when it quits.
**`labwc_env()` should force `LABWC_UPDATE_ACTIVATION_ENV=0`.**

## 2. How a program with a private `XDG_RUNTIME_DIR` reaches audio

### Where the client libraries look

- **libpipewire**. The socket name comes from `PIPEWIRE_REMOTE`, else the `remote.name` property,
  else `pipewire-0`. A name starting with `/` or `@` is used as an absolute or abstract address.
  Otherwise the library tries `$PIPEWIRE_RUNTIME_DIR`, then `$XDG_RUNTIME_DIR`, then
  `$USERPROFILE`, then `/run/pipewire`
  ([module-protocol-native/local-socket.c](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/src/modules/module-protocol-native/local-socket.c#L45);
  [pipewire(1)](https://docs.pipewire.org/page_man_pipewire_1.html) "ENVIRONMENT VARIABLES").
  `pipewire-alsa` and `pipewire-jack` go through libpipewire, so ALSA's default device and JACK
  clients follow the same rules.
- **libpulse** (Wine's `winepulse`, SDL, OpenAL Soft, Chromium and anything else built on
  PulseAudio). `$PULSE_SERVER` takes precedence over `default-server=` in `client.conf`
  ([pulse-client.conf(5)](https://www.freedesktop.org/wiki/Software/PulseAudio/Documentation/User/ClientConf/)).
  Without either, the list is the per-user `$XDG_RUNTIME_DIR/pulse/native`, then the system
  `/run/pulse/native`, then optionally localhost TCP
  ([pulse/context.c `pa_context_connect`](https://gitlab.freedesktop.org/pulseaudio/pulseaudio/-/blob/v17.0/src/pulse/context.c)).
  With PipeWire, `pipewire-pulse` serves `unix:native`, which is `$XDG_RUNTIME_DIR/pulse/native`
  ([pipewire-pulse.conf.in](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/src/daemon/pipewire-pulse.conf.in)).
- **Wine** tries audio drivers in the order `pulse,alsa,oss,coreaudio`
  ([dlls/mmdevapi/main.c](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/dlls/mmdevapi/main.c#L130)),
  so for TouchDesigner the PulseAudio path is the one that matters. The spike's "no audio devices"
  is the PulseAudio lookup finding nothing under the private runtime dir, then ALSA's default
  (PipeWire) failing the same way.

### What other sandboxes do

| Tool                                                | X11                                                                                                                                                                                                                                                                                                                                          | Audio                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Flatpak** (`--socket=x11`, `--socket=pulseaudio`) | Always mounts an empty tmpfs on `/tmp/.X11-unix`. With X11 allowed it bind-mounts only the one `X<n>` socket, keeps `DISPLAY`, and writes an `Xauthority` holding only that display's cookie to `/run/flatpak/Xauthority` ([flatpak-run-x11.c](https://github.com/flatpak/flatpak/blob/1.18.0/common/flatpak-run-x11.c))                     | Bind-mounts the host Pulse socket read-only at `/run/flatpak/pulse/native` and sets `PULSE_SERVER=unix:/run/flatpak/pulse/native` and `PULSE_CLIENTCONFIG` (shm off). It also binds `/dev/snd` ([flatpak-run-pulseaudio.c](https://github.com/flatpak/flatpak/blob/1.18.0/common/flatpak-run-pulseaudio.c)). Flatpak's docs say `--socket=pulseaudio` "includes sound input (mic), sound output/playback, MIDI and ALSA sound devices" ([sandbox-permissions.rst](https://github.com/flatpak/flatpak-docs/blob/master/docs/sandbox-permissions.rst)). Direct PipeWire access is `--filesystem=xdg-run/pipewire-0`, and PipeWire marks Flatpak clients restricted (below). |
| **gamescope**                                       | Starts its own non-lazy Xwayland and sets `DISPLAY`, `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP=gamescope` and `GAMESCOPE_WAYLAND_DISPLAY` for its child. It unsets `WAYLAND_DISPLAY` "to prevent our clients from connecting to the parent compositor" ([src/main.cpp](https://github.com/ValveSoftware/gamescope/blob/3.16.17/src/main.cpp)) | Leaves `XDG_RUNTIME_DIR` alone, so the child reaches the user's PipeWire the normal way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **distrobox**                                       | Mounts host `/tmp` (with the X sockets) into the container                                                                                                                                                                                                                                                                                   | Mounts the whole `/run/user/$UID` "to ensure functionality of the apps" ([distrobox-create](https://github.com/89luca89/distrobox/blob/1.8.2.2/distrobox-create)), which brings audio, D-Bus, Wayland and everything else                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

The pattern: tools whose goal is a separate display (gamescope) change only the display variables
and keep the user's runtime dir. Tools whose goal is a sandbox (Flatpak) pass individual sockets by
explicit path or environment variable. Neither hides audio by default once audio is granted.

### What an audio client can reach

- **PipeWire.** With the stock config, the `access` module runs in legacy mode: a host
  (non-Flatpak) client on `pipewire-0` gets access `"unrestricted"`, meaning "ALL permissions"
  ([module-access.c](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/src/modules/module-access.c),
  [pipewire.conf.in](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/src/daemon/pipewire.conf.in),
  [access control design](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/doc/dox/internals/access.dox)).
  If an admin configures socket-based access, `pipewire-0` maps to `"default"`, which WirePlumber
  also turns into `all`
  ([access-default.lua](https://gitlab.freedesktop.org/pipewire/wireplumber/-/blob/0.5.10/src/scripts/client/access-default.lua)).
  With full permissions on every object, a client can see every node: microphones, cameras, other
  programs' streams, sink monitors (recording what others play) and any active screen-cast
  stream's node. It can also link to them, change volumes and set routing metadata. Screen casts
  themselves are created by the compositor and portal; an audio client cannot start one.
- **Restricted clients** (Flatpak, or a client setting `pipewire.client.access=restricted`) get
  `rx` on everything from WirePlumber. That stops them modifying objects but still lets them see
  and read nodes. **No stock setting gives "playback only".** Hiding the microphone takes custom
  WirePlumber `access.rules` and a restricted socket in the user's own audio config.
- **pipewire-pulse.** By default clients may load and unload Pulse modules
  ([module-protocol-pulse.c](https://gitlab.freedesktop.org/pipewire/pipewire/-/blob/1.6.0/src/modules/module-protocol-pulse.c),
  `pulse.allow-module-loading`). An address entry can carry `client.access = "restricted"`, but
  only in the user's config.
- **Hardware.** `/dev/snd` (ALSA PCM and the MIDI sequencer) is not affected by any of this. A
  program that opens `hw:` devices directly can do so with audio on or off.

## 3. What else the isolated environment hides or leaks

`isolated()` (native/hidden-display/src/display.rs) is a deny-list, so most of the user's session
environment reaches the program. Here is what that means for each thing creative programs expect.

| Thing                                                                                          | Today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **X11 `DISPLAY`**                                                                              | Removed; nothing replaces it                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hand over labwc's display (section 4.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **`XAUTHORITY`**                                                                               | Passes through, pointing at the desktop's cookie file                                                                                                                                                                                                                                                                                                                                                                                                                                | Remove it in `isolated()`. The hidden Xwayland ignores cookies, and a stale path only confuses diagnostics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Audio** (`pipewire-0`, `pulse/native`)                                                       | Hidden by the private runtime dir                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Pass by default, profile switch (section 4.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Session D-Bus**                                                                              | Reachable when T3's own environment has `DBUS_SESSION_BUS_ADDRESS` (usually an absolute `unix:path=/run/user/$UID/bus`). If not, libdbus and GDBus fall back to `$XDG_RUNTIME_DIR/bus`, which is the private dir, so there is no bus ([dbus-sysdeps-unix.c](https://gitlab.freedesktop.org/dbus/dbus/-/blob/dbus-1.16.2/dbus/dbus-sysdeps-unix.c), [gdbusaddress.c](https://gitlab.gnome.org/GNOME/glib/-/blob/2.86.0/gio/gdbusaddress.c)). Behaviour depends on how T3 was started. | Decide explicitly. On the user's bus: (a) single-instance programs (GApplication, KDE's `KDBusService`, browsers' D-Bus remoting) can hand the launch to a copy already open on the desktop and exit, so the pane stays empty; (b) portal file choosers, notifications and OpenURI appear on the host desktop, invisible to a remote user, while the program waits; (c) D-Bus-activated helpers start with the desktop's environment. A **private bus per instance** (the helper runs `dbus-daemon --session --address=unix:path=<private runtime>/bus --nofork` as another child) keeps dialogs inside the program (toolkits fall back to their own file dialogs when no portal answers) and ends single-instance hand-offs. It costs one small process and loses the keyring (Secret Service), portal Settings (dark mode) and dconf writes. Suggested profile field: `sessionBus: "private" \| "user"`. |
| **xdg-desktop-portal**                                                                         | Through the user's bus, if reachable                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Follows the bus choice. Portals belong to the desktop the user sits at, not to the hidden display.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Clipboard**                                                                                  | The hidden labwc has its own Wayland clipboard; XWayland's XWM bridges X11 and Wayland inside it. It is separate from the user's desktop clipboard.                                                                                                                                                                                                                                                                                                                                  | Leave separate for v1. labwc offers `wlr-data-control` and `ext-data-control` ([src/server.c](https://github.com/labwc/labwc/blob/0.20.3/src/server.c)), so the helper could later bridge it to the T3 client's clipboard.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **`XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `DESKTOP_SESSION`**                               | Inherited from the user's desktop (could say `x11` or `KDE`)                                                                                                                                                                                                                                                                                                                                                                                                                         | Set `XDG_SESSION_TYPE=wayland` and `XDG_CURRENT_DESKTOP=labwc:wlroots` (labwc's own default) for the child, as gamescope does. Qt 6 prefers Wayland when `WAYLAND_DISPLAY` is set or the session type is `wayland`, and falls back to xcb when `DISPLAY` is set ([qguiapplication.cpp](https://github.com/qt/qtbase/blob/v6.8.0/src/gui/kernel/qguiapplication.cpp#L1495)). A desktop name like KDE makes Qt load that desktop's platform theme, which then talks to the desktop's services.                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Fonts, cursor theme, locale, GPU variables**                                                 | Pass through (fontconfig reads `/etc/fonts` and `$XDG_CONFIG_HOME`; `XCURSOR_*`, `LANG`, `__GLX_*`/`VK_*` unchanged)                                                                                                                                                                                                                                                                                                                                                                 | Keep.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **`HOME`, `XDG_CONFIG_HOME`/`DATA`/`CACHE`/`STATE`**                                           | Pass through, so settings and licences are shared with the user's desktop copy                                                                                                                                                                                                                                                                                                                                                                                                       | Keep by default (licences, preferences and Wine prefixes are what users expect). Profiles that clash with a desktop copy running at the same time (lock files, settings written on quit) override per profile, as Blender does with `BLENDER_USER_RESOURCES`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Other `$XDG_RUNTIME_DIR` sockets** (`gnupg`, `systemd/private`, `doc` portal FUSE, `at-spi`) | Hidden                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Leave hidden. `SSH_AUTH_SOCK` is an absolute path and still passes through.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Input method** (`GTK_IM_MODULE`, `QT_IM_MODULE`, `XMODIFIERS`)                               | Pass through; the IM daemon lives on the user's bus and desktop                                                                                                                                                                                                                                                                                                                                                                                                                      | Leave for now. If a profile shows IME popups on the desktop, strip these for it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Opening URLs** (`xdg-open`, licence log-ins)                                                 | Depends on the bus and on whether the user's browser is already running                                                                                                                                                                                                                                                                                                                                                                                                              | Behaviour to check in #129 (TouchDesigner's licence flow).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 4. Recommended design for the helper

### 4.1 Handing over `DISPLAY`

1. `Paths::prepare` also writes `autostart` into the T3-owned labwc config dir:

   ```sh
   printf '%s\n' "${DISPLAY-}" > "$XDG_RUNTIME_DIR/x11-display.new" &&
     mv "$XDG_RUNTIME_DIR/x11-display.new" "$XDG_RUNTIME_DIR/x11-display"
   ```

   labwc runs it with its own environment, where `XDG_RUNTIME_DIR` is the private directory. The
   `mv` makes the write atomic.

2. After `wait_for_socket`, the helper waits (same timeout) for `x11-display` and reads it. Empty
   means labwc could not create XWayland: X11 profiles fail with that message, and Wayland profiles
   carry on.
3. The program's environment (today `blender_env`, generalised per profile) adds `DISPLAY=<value>`
   alongside `WAYLAND_DISPLAY`. Xwayland is lazy, so this costs nothing until an X client
   connects. Profiles choose the display through one field (for #130), for example
   `display: "both" | "wayland" | "x11"`:
   - `both` is the default for new profiles and looks like a normal desktop session. Toolkits pick
     Wayland when they can and X11 when they must. Wine uses its X11 driver whenever `DISPLAY` is
     set (Wine 9.0 [ANNOUNCE](https://gitlab.winehq.org/wine/wine/-/blob/wine-9.0/ANNOUNCE.md):
     the Wayland driver needs `DISPLAY` unset).
   - `wayland` keeps today's Blender behaviour.
   - `x11` drops `WAYLAND_DISPLAY`, for programs whose Wayland path misbehaves.
4. `isolated()` also removes `XAUTHORITY`. `labwc_env()` forces `LABWC_UPDATE_ACTIVATION_ENV=0`.
5. Leave `xwaylandPersistence` off. Turn it on only if #129 finds an X11 program that loses state
   when Xwayland restarts after 10 idle seconds (for example, a launcher that exits before the main
   window opens).

### 4.2 Audio on by default, off by profile

From the helper's own `XDG_RUNTIME_DIR` (the user's real one, which the helper already reads to
place `RuntimeDir`), the program gets, when the profile's `audio` is on (default):

```
PIPEWIRE_REMOTE=<real runtime dir>/pipewire-0
PULSE_SERVER=unix:<real runtime dir>/pulse/native
```

- Set each one only if that socket exists. A headless server with no user session simply gets no
  audio, as today.
- Environment variables are the documented interface of both libraries, they are visible in
  `/proc/<pid>/environ` for debugging, and "off" means not setting them. Symlinks in the private
  runtime dir (`pipewire-0` and `pulse/native` pointing at the real sockets) are the fallback if
  #129 finds a program that scrubs those variables but keeps `XDG_RUNTIME_DIR`.
- Prefer `PIPEWIRE_REMOTE` (one named socket) to `PIPEWIRE_RUNTIME_DIR=<real dir>`, which points
  every PipeWire lookup at the real directory. Neither keeps out `pipewire-0-manager`: a client
  that declares manager intent tries `<name>-manager` first (`try_connect_name` in
  local-socket.c), and that socket is unrestricted. Creative programs do not declare it, and a
  same-user program could open it anyway.
- **Off**: set neither. The private runtime dir has no sockets, so libpipewire and libpulse find
  nothing (the spike's result). Programs that open ALSA `hw:` devices directly can still produce
  sound or hold the device, so a profile that must stay silent also uses the program's own switch
  (Blender's `-noaudio`; for Wine, `WINEDLLOVERRIDES=winepulse.drv,winealsa.drv=d`). On a system
  running real PulseAudio rather than PipeWire, libpulse may autospawn a private daemon when it
  finds none; not a concern on the PipeWire systems this effort targets.

### 4.3 Security trade-off, stated plainly

|                                                                                                             | Audio on (default)                | Audio off                                                  |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------- |
| Playback to the user's speakers                                                                             | Yes                               | No (unless the program opens ALSA hardware itself)         |
| Record microphones and other programs' output, see camera and screen-cast nodes, change volumes and routing | Yes: unrestricted PipeWire client | Not through the environment                                |
| Stops a program that wants audio anyway                                                                     | n/a                               | **No.** Same user, so the absolute socket path still works |
| Cost                                                                                                        | None                              | None                                                       |

What this means for #128 (permissions): an agent that can drive a hosted program's input can use
it to record the microphone when audio is on. The per-program **Allow agents** switch already
covers driving the program, and the audio switch is the honest control for "this program should
not be making or hearing sound". Neither is isolation, and the UI copy should not suggest it is. A
real playback-only mode needs the user's PipeWire config changed (restricted socket and
WirePlumber rules). That belongs to a later effort, with the sandbox.

Remote users: audio plays on the machine running the environment. Someone on the phone or a remote
browser hears nothing unless the program's stream is captured and sent over T3's own stream, which
is not part of this effort.

## 5. Open questions for later tickets

- **#129 spike**: confirm on TouchDesigner (Wine) that the `autostart` file gives `:<n>` before the
  helper's timeout, that `PULSE_SERVER` brings audio devices into Wine, and that
  `WINEDLLOVERRIDES` silences it in the off case. Check FreeCAD's file dialog and TouchDesigner's
  licence log-in on a private bus against the user's bus. Watch for the X11 window resize issue
  (spike finding 2), which needs a window rule and is separate from `DISPLAY`.
- **#130 profile fields**: `display` (`both`/`wayland`/`x11`), `audio` (on/off, default on),
  `sessionBus` (`private`/`user`), and a free `env` override for profile-specific variables
  (`WINEPREFIX`, `BLENDER_USER_RESOURCES`, `WINEDLLOVERRIDES`).
- **#128 permissions**: copy for the audio switch and for "Allow agents" must not claim isolation.
  With audio on, a driven program can reach the microphone.
- Not covered here: per-thread memory and GPU budget (map, "Not yet specified"), clipboard bridging
  to the T3 client, and streaming hosted-program audio to remote viewers.
