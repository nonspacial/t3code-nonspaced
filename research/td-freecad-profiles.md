# What do TouchDesigner and FreeCAD need in a shipped profile?

Research for issue #127 (map #123). Feeds #129 (spike), #130 (profile fields) and #132 (registered MCP).

Checked on 2026-12-05 against TouchDesigner 2025.32460 under the local TouchDesigner-Linux install (launcher v1.8.0, Soda Wine 9.0-1, DXVK 2.7.1), TouchDesigner-Linux upstream v1.9.1, and FreeCAD 26.3 (Arch `extra/freecad 26.3-1`, Flathub `org.freecad.FreeCAD` at tag 26.3, the 26.3 AppImage). Nothing was launched or installed. Claims marked **(spike)** come from the 2026-12-04 TouchDesigner spike frames recorded on map #123; claims marked **(unverified)** need #129.

## Answer

Both programs fit the baseline: open a file from the command line, close on a window close request with their own save prompt, and leave crash recovery files T3 can find. Neither needs a control hook to ship. Each has one trap that changes what the profile must say.

- **TouchDesigner renames the file on every save.** With its default save preference, File > Save writes `name.N+1.toe` and moves the old file into a `Backup/` folder beside it. A working copy is a moving target, so copy-back has to pick the newest numbered sibling (or a hook has to save with an explicit path). It also has no timed autosave; recovery is only `CrashAutoSave.<name>.toe` written as it crashes.
- **FreeCAD shares one recovery cache and one single-instance socket per user.** Recovery snapshots and their lock files live in the user cache folder, and every FreeCAD that starts offers to recover any crashed document it finds there. A hosted crash would surface in the person's desktop FreeCAD and the reverse. Setting `FREECAD_USER_TEMP` to a folder T3 owns per thread fixes both, and keeps the person's preferences and add-ons.

Neither program's popular MCP server takes its port from an environment variable. twozero runs one hub on a fixed port that every TouchDesigner joins, and freecad-mcp hard-codes port 9875 on the MCP side. A registered MCP that must reach exactly one instance needs either argument templating in the profile (8beeeaaat's TouchDesigner MCP takes `--port=`) or a small patch.

## 1. TouchDesigner

### Install routes and detection

TouchDesigner officially runs on Windows and macOS only ([Install TouchDesigner](https://docs.derivative.ca/Install_TouchDesigner)). On Linux the working route is [TouchDesigner-Linux](https://github.com/ismail-bahloul/TouchDesigner-Linux) (MIT, v1.9.1 on 2026-12-04), which installs a pinned Wine runner, a prefix and launcher scripts:

- **Any distro:** `curl -sSL https://raw.githubusercontent.com/ismail-bahloul/TouchDesigner-Linux/main/install.sh | bash`. Arch also has the AUR package `touchdesigner-linux`. A `--container` mode installs into a Distrobox, and `--runner proton11` is an experimental Proton runner (README).
- **What it installs:** Soda Wine 9.0-1 into `runner/`, DXVK 2.7.1, winetricks `corefonts d3dx11_43 vcrun2022`, and TouchDesigner from `https://download.derivative.ca/TouchDesigner.<build>.exe` into `prefix/` (`td_lib/wine.py`, `td_lib/touchdesigner.py`). Default base folder is `~/.local/share/touchdesigner-linux/`; commands are `~/.local/bin/touchdesigner` and `~/.local/bin/td-install`. The `.desktop` files register MIME types `application/x-touchdesigner-toe` and `application/x-touchdesigner-tox` (`td_lib/desktop.py`).
- **`td-install` flags** (`td_lib/cli.py`): `--install` (default), `--update`, `--uninstall`, `--diagnose`, `-n/--non-interactive`, `-H/--headless` (skips GUI steps), `-v/--td-version <build>`, `-i/--installer <exe>`, `--no-dxvk`, `--dry-run`, `--patch-toe FILE`, `--pip ...`, `--codemeter ...`, `--container`. Upstream README adds `--dpi`.
- **Requirements:** NVIDIA strongly recommended; the launcher forces `WAYLAND_DISPLAY=""` so Wine uses XWayland/X11 (compatibility doc). Known not to work under Wine: Engine COMP, WebRender TOP, CodeMeter dongles; NVIDIA CUDA TOPs and Video Stream In/Out only on the Proton runner.

The local install is a relocated bundle: a wrapper sets `TD_BASE_DIR`, `WINEPREFIX`, `WINE`, `WINESERVER`, `LD_LIBRARY_PATH` and `TOUCHDESIGNER_EXE_OVERRIDE` (pinning build 2025.32460) and then execs the upstream launcher. It refuses to start if the prefix, runner or exe is missing.

**Detection without launching:** `touchdesigner --list` prints the tool version and every `TouchDesigner.exe` found under `$TD_BASE_DIR/prefix/drive_c` with its build, then exits (launcher lines 32-52). A profile can also check `command -v touchdesigner` and the file `$TD_BASE_DIR/prefix/drive_c/**/TouchDesigner.exe`. The "Install with agent" button should run the upstream one-liner with `-n` and say that a first launch shows the licence screen.

### Launching and opening a file

- **TouchDesigner.exe itself** takes the project path as its first argument; Derivative documents no other launch flags (forum thread "Touch Designer from cmd line or terminal?", and the C++ plugin page puts the `.toe` in "Command Arguments"). No flag skips the splash; hiding it is a preference only Commercial and Pro may use ([Preferences](https://docs.derivative.ca/Dialogs:Preferences_Dialog)).
- **The Linux launcher** (`touchdesigner [options] [project.toe]`): `--no-patch`, `--verbose`, `--exe <path>`, `-h`, `-v`, `--list`; env `TD_DPI` (upstream v1.9). It turns the path (or `file://` URL) into `z:\...` and execs `wine64 TouchDesigner.exe <path>`. It also sets `__GL_YIELD=USLEEP`, `KMP_AFFINITY=disabled`, the NVIDIA PRIME variables when `nvidia-smi -L` works, and starts CodeMeter if installed.
- **The font patch rewrites `.toe` files.** Without `--no-patch`, the launcher expands each opened `.toe` with `toeexpand.exe`, injects a `wine_ui_fixes` component, collapses it again, and keeps a `.bak` in `$TD_BASE_DIR/backups` (launcher lines 182-301). It also uses `mktemp -d /tmp/...` with a hard-coded `/tmp`. For T3 this means a working copy differs from its master before the person edits anything, and copy-back would carry the injected component into the master. The spike ran with `--no-patch` and the UI text rendered **(spike)**, because the project template in the prefix had been patched earlier; a never-patched project may show broken fonts.
- **Environment variables TouchDesigner reads** ([Variables](https://derivative.ca/UserGuide/Variables)): `TOUCH_NO_UPDATE_CHECK=1` (start without the update check; worth setting for hosted runs), `TOUCH_TEXT_CONSOLE`, `TOUCH_QUICK_CRASH` (skip the CrashAutoSave and `.dmp` on a crash), `TOUCH_DISABLE_CRASH_HANDLERS`, `TOUCH_EDITOR`, `TEMP`. Any OS variable is readable in TouchDesigner Python with `var('NAME')`; Wine passes Unix environment variables into the Windows process, so `T3_*` variables reach TouchDesigner's Python **(unverified)**.
- **No per-instance config folder.** Preferences live in the prefix at `AppData/Local/Derivative/TouchDesigner099/pref.txt`, and the licence activation (`ins*.dat`) lives in the prefix too (upstream README). Every hosted instance must share the person's prefix: a fresh prefix would need a new licence key, and Non-Commercial keys are one-time use. Changing a preference for a hosted instance changes it for the desktop TouchDesigner as well.

### Windows

- **X11 class.** Wine 9.0 sets `WM_CLASS` to the lowercased exe name for both fields, so every TouchDesigner window is `touchdesigner.exe` / `touchdesigner.exe` ([`winex11.drv/window.c`](https://github.com/wine-mirror/wine/blob/wine-9.0/dlls/winex11.drv/window.c), `x11drv_main.c`). It also sets `_NET_WM_PID` to the Wine process.
- **Main window title** is `TouchDesigner <build>: <Windows path of the .toe>`, for example `TouchDesigner 2025.32460: C:/users/<wine user>/Desktop/NewProject.1.toe` **(spike)**. The build number has been in the title since 2019.15840 ([099 release notes](https://docs.derivative.ca/Release_Notes/099)). Files opened through the launcher show as `Z:/...`.
- **Other windows** share the class: the splash, the licence Key Manager on first run, the "Prompt to Save on Exit" dialog, floating dialogs such as OP Create and the Textport **(spike: OP Create appeared as its own window)**, and Perform or Window COMP output windows. Main-window rule: class `touchdesigner.exe` and title starting `TouchDesigner ` and containing `: `. Everything else is a child the pane should show over the main window.
- The spike found TouchDesigner kept its size when the display resized without a window rule. The main window needs the same maximise/fill rule Blender gets.

### Project format

- `.toe` is one binary file holding the whole network; `.tox` is one component ([File Types](https://docs.derivative.ca/File_Types)). Media are not embedded: operators load files by path, usually relative to the `.toe` folder, and components can load from external `.tox` files via `externaltox` with paths relative to the project or the `.tox` ([Engine COMP common parameters](https://docs.derivative.ca/Engine_COMP)). "Create Project Folder" makes a folder with media subfolders ([First Things to Know](https://docs.derivative.ca/First_Things_to_Know_about_TouchDesigner)). So a real project is a `.toe` plus a folder of references.
- **Saves rename the file.** "Increment Filename when Saving" adds a number that goes up on every Save (not Save As); "On and Copy to Backup Folder" moves the older numbered files into `Backup/` beside the project ([Preferences](https://docs.derivative.ca/Dialogs:Preferences_Dialog), [Troubleshooting](https://docs.derivative.ca/Troubleshooting_in_TouchDesigner)). No page states the factory default, but the official tutorial and staff answers describe the Backup behaviour without changing preferences, and the spike's untouched project was `NewProject.1.toe`. "Create Link Filename when Saving" also writes an unnumbered copy of the latest save.
- From Python, `project.save(path)` writes exactly `path`; without a path it increments ([Project Class](https://docs.derivative.ca/Project_Class)).

What that means for T3: a `file` working copy must sit in the original's folder so relative media paths still resolve, and Save will leave `copy.N.toe` files and a `Backup/` folder there. Copy-back should take the highest-numbered `.toe` that shares the copy's stem. The exact name TouchDesigner writes after opening an unnumbered file is **(unverified)**.

### Autosave and crash recovery

- No timed autosave preference exists ([Preferences](https://docs.derivative.ca/Dialogs:Preferences_Dialog)).
- On almost all crashes TouchDesigner writes `CrashAutoSave.<project>.toe` before exiting. Opening it starts a safe mode with most operators disabled; saving it under a name without the prefix returns it to normal ([Troubleshooting](https://docs.derivative.ca/Troubleshooting_in_TouchDesigner)). The docs do not say where it goes; forum reports and the `.dmp` rule ("saved in your project directory") point to the project folder **(unverified)**. Users report zero-byte CrashAutoSave files, so `Backup/` is the fallback.
- T3's recovery for TouchDesigner is therefore: after an unclean exit, look for `CrashAutoSave.*.toe` beside the working copy, offer it, and say that it opens in safe mode.

### Quit

The window close request is the right path. With "Prompt to Save on Exit" on, closing offers Save & Quit, Discard & Quit, or Cancel ([Preferences](https://docs.derivative.ca/Dialogs:Preferences_Dialog)). Wine maps `WM_DELETE_WINDOW` to `WM_CLOSE`. The spike's quit killed the process instead, so no prompt showed. From inside, `project.quit(force=False)` asks the same question. Whether the prompt is on by default is **(unverified)**.

### Audio

TouchDesigner only opens audio devices through Audio Device In/Out CHOPs (and movie audio); its only audio preference is warning sounds ([Audio Device Out CHOP](https://docs.derivative.ca/Audio_Device_Out_CHOP)). Under Wine 9.0 the driver list defaults to `pulse,alsa,oss,coreaudio`, and setting `HKCU\Software\Wine\Drivers\Audio` to an empty string means no driver ([`mmdevapi/main.c`](https://github.com/wine-mirror/wine/blob/wine-9.0/dlls/mmdevapi/main.c)). That key is per prefix, so it would mute the desktop TouchDesigner too; a per-process `WINEDLLOVERRIDES="winepulse.drv=d"` should mute only the hosted one **(unverified)**. The spike showed that hiding the PipeWire socket also leaves Wine with no devices. Audio should default on for TouchDesigner, since it is an audiovisual tool.

### Scripting and MCP servers

TouchDesigner has a full embedded Python 3.11 API, but no documented way to run a script at launch without putting it in the project (a startup `.toe` set in preferences is global). Existing MCP servers:

| Server | How it works | Port and instances | Fit for a registered MCP |
|---|---|---|---|
| [twozero](https://github.com/twozero-team/twozero-td-mcp) (twozero.ai) | Plugin `twozero.tox` installed into TouchDesigner (2025.32280+); MCP runs inside TD over HTTP at `http://localhost:40404/mcp` | Port from the plugin setting "MCP default port". All open TouchDesigners register with one hub; the agent lists them and asks which to use. Loopback only ([docs](https://twozero.ai/docs/mcp)) | Poor. One hub on a fixed port means every thread's agent sees every TouchDesigner. No env var. No licence in the repo; some features need PRO. The local install already shows TWOZERO and MCP in its toolbar **(spike)** |
| [8beeeaaat/touchdesigner-mcp](https://github.com/8beeeaaat/touchdesigner-mcp) | `mcp_webserver_base.tox` imported into the project runs a WebServer DAT; npm `touchdesigner-mcp-server` bridges stdio (or streamable HTTP) to it | `--host=`/`--port=` arguments, default `http://127.0.0.1:9981` (`src/cli.ts`); HTTP mode `--mcp-http-port`. One instance per port | Good on the MCP side: `npx -y touchdesigner-mcp-server --port=<instance port>`. The TD side must be imported into the `.toe` (which changes the project) and its WebServer DAT port set to the instance port, for example by expression `var('T3_HOSTED_PORT')`. MIT, active |
| johnsabath/touchdesigner-mcp | General control server | Not checked in depth | No licence |
| r-spring/touchdesigner-mcp-server | Documentation search only, no running TD | n/a | Useful beside any of the above; MIT |

### Licence limits

From [Licensing](https://derivative.ca/UserGuide/Licensing) and [TouchDesigner Products](https://derivative.ca/UserGuide/TouchDesigner_Products):

- Non-Commercial is free, for unpaid work only, caps images at 1280x1280, cannot hide the splash, and leaves out some operators (Shared Memory, some hardware and Nvidia export features). Its keys are one-time use and not transferable; each account gets 10, and reinstalling uses one up.
- Educational ($300), Commercial ($600) and Pro ($2200) remove the cap; a key works on one computer at a time and can be moved. Pro adds Sync In/Out, private `.toe` files and more.
- Several instances on one machine: no page sets a limit. A Derivative staff member wrote that "you definitely should be able to use any number of copies of TD on the same machine at the same time, all getting a commercial license" ([forum, 2024-01-05](https://forum.derivative.ca/t/annoying-trouble-with-cloud-licensing/415863)); in that thread cloud licences were the exception that needed a fix.
- What T3 must respect: never create a new prefix per instance, and expect the licence screen in the pane on a first launch.

## 2. FreeCAD

### Install routes and detection

- **Arch:** `pacman -S freecad` (extra, 26.3-1). Installs `/usr/bin/freecad`, `FreeCAD`, `freecadcmd`, `FreeCADCmd`, `org.freecad.FreeCAD.desktop` (`Exec=FreeCAD - --single-instance %F`, `StartupWMClass=FreeCAD`) and the MIME type `application/x-extension-fcstd` ([package files](https://archlinux.org/packages/extra/x86_64/freecad/)). Installed on this machine.
- **Flatpak:** `flatpak install flathub org.freecad.FreeCAD` (KDE 6.11 runtime, FreeCAD tag 26.3). The manifest forces `QT_QPA_PLATFORM=xcb`, exposes only the X11 socket, gives `--filesystem=host`, and sets `TMPDIR=/var/tmp` ([manifest](https://github.com/flathub/org.freecad.FreeCAD/blob/master/org.freecad.FreeCAD.yaml)). Launch with `flatpak run org.freecad.FreeCAD`. Detect with `flatpak info org.freecad.FreeCAD`.
- **AppImage:** `FreeCAD_26.3-Linux-x86_64.AppImage` from [GitHub releases](https://github.com/FreeCAD/FreeCAD/releases/tag/26.3), plus weekly builds. Its `AppRun` ignores `QT_QPA_PLATFORM` and uses `FREECAD_QT_QPA_PLATFORM` (default `xcb`) ([AppRun](https://github.com/FreeCAD/FreeCAD/blob/26.3/package/bundle/linux/AppDir/AppRun)). There is no standard install place, so the profile needs the path field.
- **Other distros** package `freecad` at their own pace; Flatpak and AppImage are the upstream-current routes everywhere **(unverified per distro)**.
- Detection order: `command -v FreeCAD` (or `freecad`), then `flatpak info org.freecad.FreeCAD`, then a user-given AppImage path. `FreeCAD --version` prints the version.

### Launching and opening a file

Options from `parseProgramOptions` in [`src/App/Application.cpp`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/App/Application.cpp) at 26.3:

- Positional files: `.FCStd`, `.FCBak` and `.std` open as documents; `.FCMacro`, `.FCScript` and `.py` run as scripts, in command-line order. So `FreeCAD hook.py model.FCStd` can run a T3 script at start without an add-on.
- Generic: `-v/--version`, `--verbose`, `-h`, `-c/--console`, `--response-file`, `--dump-config`, `--get-config`, `--set-config`, `--keep-deprecated-paths`.
- Configuration: `-l/--write-log`, `--log-file <path>`, `-u/--user-cfg <file>`, `-s/--system-cfg <file>`, `-t/-r` tests, `-M/--module-path`, `-E/--macro-path`, `-P/--python-path`, `--disable-addon`, `--single-instance`, `--safe-mode`, `--pass`.
- Hidden: `--hidden` (no main window) and Qt's X11 options (`-display`, `-geometry`, `-name`, `-title`).
- **Do not pass `--single-instance`.** The desktop file does. With it, a second FreeCAD that finds a running one hands it the file names over a `QLocalServer` named `FreeCAD` in `QDir::tempPath()` and exits (`onlySingleInstance` in `src/Gui/Application.cpp`, `GuiApplication.cpp`, Qt `qlocalserver_unix.cpp`). Without the flag each instance runs on its own, but they still race for that socket name unless `TMPDIR` differs.
- **User folders.** Defaults are XDG and versioned since 1.1: `$XDG_CONFIG_HOME/FreeCAD/v<major>-<minor>/` (user.cfg), `$XDG_DATA_HOME/FreeCAD/v<major>-<minor>/` (add-ons, macros), cache `$XDG_CACHE_HOME/FreeCAD/v<major>-<minor>/Cache/` (`ApplicationDirectories.cpp`). Environment overrides, each used only if the folder already exists: `FREECAD_USER_HOME` (config, and data and temp if those are unset), `FREECAD_USER_DATA`, `FREECAD_USER_TEMP` (both the cache and the temp folder, used as given with no subfolders) (`getCustomPaths`).
- No splash flag; the splash follows the `ShowSplasher` preference and is skipped in verbose mode or with `--hidden`.

### Windows

- **Wayland (native Arch build under labwc):** Qt registers the desktop file name `org.freecad.FreeCAD` as the app id when that desktop file is installed (`MainGui.cpp`). **X11 (Flatpak, AppImage, or `QT_QPA_PLATFORM=xcb`):** `WM_CLASS` instance is argv0's basename and class is the application name, `FreeCAD` ([`qxcbintegration.cpp`](https://github.com/qt/qtbase/blob/6.10/src/plugins/platforms/xcb/qxcbintegration.cpp)).
- **Main window title** (`MainWindow::setWindowTitle`): `FreeCAD 26.3.0` with no document, `<document label>[*] - FreeCAD 26.3.0` with one (Qt shows `*` in place of `[*]` when the document is modified, set from `document->isModified()`), and ` (Safe Mode)` appended in safe mode. The version part can be turned off with `ShowVersionInTitle`. **The `*` gives T3 an unsaved-changes signal without a hook**, which answers part of map #123's "master for programs without a hook" question for FreeCAD.
- **Other windows:** the splash, the Document Recovery dialog at start, the "Unsaved Document" save prompt (always on top), task dialogs and file dialogs. Main-window rule: class `FreeCAD` (or app id `org.freecad.FreeCAD`) and title starting `FreeCAD ` or containing ` - FreeCAD `.

### Project format

`.FCStd` is a zip (Document.xml, GuiDocument.xml, shape files) and usually self-contained; imported STEP and the like are copied in. Assemblies and App::Link objects can reference other `.FCStd` files, stored relative to the document folder (`PropertyLinks.cpp`). A working copy beside the original keeps those links pointing at the originals, so editing a linked part edits the original file; the pane should say so when a document has external links.

Every save also writes a backup beside the file: `CreateBackupFiles` on, `CountBackupFiles` 1, `UseFCBakExtension` on, giving `name.<YYYYMMDD-HHMMSS>.FCBak` ([`Document.cpp`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/App/Document.cpp), [`DlgSettingsDocument.ui`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/Gui/PreferencePages/DlgSettingsDocument.ui)). T3 should treat a working copy's `.FCBak` files as part of the copy when it holds or removes it.

### Autosave and crash recovery

- Defaults: `RecoveryEnabled` on, `AutoSaveEnabled` on, `AutoSaveTimeout` 15 minutes (`DlgSettingsDocument.ui`; `AutoSaver.cpp` uses 900000 ms).
- The autosaver writes `fc_recovery_file.fcstd` and `fc_recovery_file.xml` into each document's transient folder `<cache>/FreeCAD_Doc_<doc id>_<app id>/`, and each running FreeCAD holds `<cache>/FreeCAD_<app id>.lock` ([`AutoSaver.cpp`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/Gui/AutoSaver.cpp), [`DocumentRecovery.cpp`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/Gui/DocumentRecovery.cpp)).
- At start, FreeCAD tries to lock every other `FreeCAD_*.lock` in the cache; any it can lock belonged to a crashed instance, and it shows the Document Recovery dialog for that instance's documents (`DocumentRecoveryFinder::checkForPreviousCrashes`).
- So T3 must give each thread's FreeCAD its own `FREECAD_USER_TEMP` (and `TMPDIR`), kept for the thread rather than one launch. Then a relaunch after a crash finds its own recovery and shows FreeCAD's dialog in the pane, and the person's desktop FreeCAD never sees it.

### Quit

A close request runs `MainWindow::closeEvent`, which asks `Application::tryClose`; for each modified document FreeCAD shows "Save all changes to document '<name>' before closing?" (`MainWindow::confirmSave`). The baseline close works as it does for Blender.

### Audio

FreeCAD plays no audio. The profile sets audio off; nothing changes for the program.

### Scripting and MCP servers

FreeCAD has a full Python API (`FreeCAD`, `FreeCADGui`), macros, and a headless `freecadcmd`. Existing MCP servers:

| Server | How it works | Port and instances | Fit for a registered MCP |
|---|---|---|---|
| [neka-nat/freecad-mcp](https://github.com/neka-nat/freecad-mcp) | Add-on workbench `FreeCADMCP` runs an XML-RPC server inside FreeCAD; `uvx freecad-mcp` is the MCP (stdio, or `--transport streamable-http`) | Add-on: `start_rpc_server(port=9875)`, auto-start saved in `<UserAppData>/freecad_mcp_settings.json`. MCP: `--host` only, port fixed at 9875 (`server.py`). Env: `FREECAD_MCP_TOKEN`, `FREECAD_MCP_LISTEN_TOKEN`, `FREECAD_MCP_RESTRICTED`, `FREECAD_MCP_ALLOW_SCREEN_CAPTURE`, `FREECAD_MCP_ALLOW_INSECURE_REMOTE` ([configuration](https://github.com/neka-nat/freecad-mcp/blob/main/docs/configuration.md)) | Close. Two hosted FreeCADs collide on 9875, and the MCP cannot be pointed at another port. A startup script (`FreeCAD t3-start.py file.FCStd`) could call `start_rpc_server(port=<instance port>)`, but the MCP side needs a port option upstream or a fork. MIT, ~3.6k stars, active |
| bonninr/freecad_mcp | Add-on plus socket server | Fixed port | Stale since March 2025; MIT |
| contextform/freecad-mcp, jango-blockchained/mcp-freecad | Other community servers | Not checked in depth | No licence and MIT respectively |

### Licence

LGPL (Arch lists `LGPL-2.0-only`). No limit on instances.

## Open risks

- **TouchDesigner increment-on-save.** Copy-back must follow the newest numbered `.toe`, and `Backup/` plus numbered files land in the person's project folder. Spike the exact names (#129); field shape in #130.
- **TouchDesigner font patch.** Pass `--no-patch` for working copies, or accept that the copy changes before any edit and that copy-back carries `wine_ui_fixes` into the master. Spike a never-patched project with `--no-patch` (#129).
- **Shared Wine prefix.** All hosted TouchDesigners share the person's prefix, wineserver, preferences and licence. Whether Wine's per-prefix `explorer.exe` desktop process misbehaves when two processes use different `DISPLAY`s is untested (#129).
- **Muting one Wine process** with `WINEDLLOVERRIDES` instead of the shared registry key is untested (#129).
- **CrashAutoSave location** is undocumented (#129 crash test).
- **Registered MCP needs arguments, not only env.** 8beeeaaat's server takes `--port=`; freecad-mcp takes nothing. #130/#132 should let a registered MCP command template the instance port and folder into its arguments, and say plainly that twozero's hub is not covered by Allow agents.
- **FreeCAD on Wayland vs X11.** The Arch build would run as a native Wayland client in labwc while Flatpak and AppImage run through XWayland. The window rule must match either app id or `WM_CLASS` (#129).

## Draft profile values

| Field | TouchDesigner | FreeCAD |
|---|---|---|
| id / name | `touchdesigner` / TouchDesigner | `freecad` / FreeCAD |
| Find | `command -v touchdesigner`; confirm with `touchdesigner --list` (exit 0, lists a build) | `command -v FreeCAD` or `freecad`; else `flatpak info org.freecad.FreeCAD`; else the path field (AppImage) |
| Install (this OS) | `curl -sSL https://raw.githubusercontent.com/ismail-bahloul/TouchDesigner-Linux/main/install.sh \| bash` (Arch: `paru -S touchdesigner-linux`); first launch asks for a licence key | `sudo pacman -S freecad`; or `flatpak install flathub org.freecad.FreeCAD`; or download the AppImage |
| Launch | `touchdesigner --no-patch <file>` | `FreeCAD <file>` (never `--single-instance`); Flatpak `flatpak run org.freecad.FreeCAD <file>`; AppImage `<path> <file>` |
| Environment | `DISPLAY` = the hidden display's XWayland; `TOUCH_NO_UPDATE_CHECK=1`; instance vars passed through for `var()` | `FREECAD_USER_TEMP` and `TMPDIR` = a per-thread folder inside the instance folder; AppImage: `FREECAD_QT_QPA_PLATFORM` if Wayland is wanted |
| Display | X11 via XWayland (Wine X11 driver only) | Native Wayland (Arch) or X11 (Flatpak, AppImage) |
| Window match | `WM_CLASS` `touchdesigner.exe`; main title `^TouchDesigner \S+: ` | app id `org.freecad.FreeCAD` or `WM_CLASS` `FreeCAD`; main title `^FreeCAD ` or ` - FreeCAD ` |
| Window rule | Maximise main window to the display, follow resize; dialogs float above | Same |
| Unsaved signal without hook | None in title | `*` after the document label in the title |
| Project kind | `file` (`.toe`); working copy beside the original | `file` (`.FCStd`); working copy beside the original |
| Opens | `.toe` (`.tox` imports into a running project) | `.FCStd`, `.FCBak` |
| Files a save adds | `<stem>.N.toe`, `Backup/` | `<stem>.<timestamp>.FCBak` |
| Copy-back source | Newest `<copy stem>.N.toe` | The working copy |
| Recovery | No timed autosave; `CrashAutoSave.<name>.toe` after a crash (opens in safe mode) | Autosave every 15 min to the private cache; FreeCAD's own recovery dialog on relaunch with the same `FREECAD_USER_TEMP` |
| Quit | Window close request; TD's "Prompt to Save on Exit" dialog | Window close request; "Unsaved Document" dialog |
| Audio | On (default) | Off (no audio) |
| Control hook | None in this effort (later: `project.save(path)`, `project.quit()` via a T3 `.tox`) | None (the baseline proof profile) |
| Registered MCP | Optional: `npx -y touchdesigner-mcp-server --port=<instance port>`, with `mcp_webserver_base.tox` in the project and its port set from `var('T3_HOSTED_PORT')`. twozero not registered | Optional, after a port option exists: `uvx freecad-mcp` plus a start script `FreeCAD t3-start.py <file>` that starts the add-on's RPC server on the instance port |
| Several instances | Allowed by licence; all share one prefix and licence | No limit; isolation by `FREECAD_USER_TEMP`/`TMPDIR` |
| Known limits | Non-Commercial 1280x1280 and splash; under Wine no Engine COMP, WebRender, CodeMeter | None found |

## Sources

- TouchDesigner: [Licensing](https://derivative.ca/UserGuide/Licensing), [TouchDesigner Products](https://derivative.ca/UserGuide/TouchDesigner_Products), [Variables](https://derivative.ca/UserGuide/Variables), [Preferences Dialog](https://docs.derivative.ca/Dialogs:Preferences_Dialog), [Troubleshooting](https://docs.derivative.ca/Troubleshooting_in_TouchDesigner), [Project Class](https://docs.derivative.ca/Project_Class), [File Types](https://docs.derivative.ca/File_Types), [Engine COMP](https://docs.derivative.ca/Engine_COMP), [Audio Device Out CHOP](https://docs.derivative.ca/Audio_Device_Out_CHOP), [Install TouchDesigner](https://docs.derivative.ca/Install_TouchDesigner), [forum: copies on one machine](https://forum.derivative.ca/t/annoying-trouble-with-cloud-licensing/415863), [forum: command line](https://forum.derivative.ca/t/touch-designer-from-cmd-line-or-terminal/11656).
- TouchDesigner-Linux: [repo and README](https://github.com/ismail-bahloul/TouchDesigner-Linux), `docs/compatibility.md`, `td_lib/cli.py`, `td_lib/wine.py`, `td_lib/desktop.py`, `td_lib/launcher.py`; the local install's launcher and wrapper (read only).
- Wine 9.0: [`dlls/winex11.drv/window.c`](https://github.com/wine-mirror/wine/blob/wine-9.0/dlls/winex11.drv/window.c), [`x11drv_main.c`](https://github.com/wine-mirror/wine/blob/wine-9.0/dlls/winex11.drv/x11drv_main.c), [`dlls/mmdevapi/main.c`](https://github.com/wine-mirror/wine/blob/wine-9.0/dlls/mmdevapi/main.c).
- TouchDesigner MCP: [twozero docs](https://twozero.ai/docs/mcp), [twozero-td-mcp](https://github.com/twozero-team/twozero-td-mcp), [8beeeaaat/touchdesigner-mcp](https://github.com/8beeeaaat/touchdesigner-mcp) (`docs/installation.md`, `src/cli.ts`).
- FreeCAD 26.3 source: [`src/App/Application.cpp`](https://github.com/FreeCAD/FreeCAD/blob/26.3/src/App/Application.cpp), `src/App/ApplicationDirectories.cpp`, `src/App/Document.cpp`, `src/App/PropertyLinks.cpp`, `src/Gui/Application.cpp`, `src/Gui/GuiApplication.cpp`, `src/Gui/MainWindow.cpp`, `src/Gui/MDIView.cpp`, `src/Gui/AutoSaver.cpp`, `src/Gui/DocumentRecovery.cpp`, `src/Gui/PreferencePages/DlgSettingsDocument.ui`, `src/Main/MainGui.cpp`, `package/bundle/linux/AppDir/AppRun`; [releases](https://github.com/FreeCAD/FreeCAD/releases).
- FreeCAD packaging: [Arch package](https://archlinux.org/packages/extra/x86_64/freecad/), [Flathub manifest](https://github.com/flathub/org.freecad.FreeCAD).
- Qt 6.10: [`qxcbintegration.cpp`](https://github.com/qt/qtbase/blob/6.10/src/plugins/platforms/xcb/qxcbintegration.cpp), [`qlocalserver_unix.cpp`](https://github.com/qt/qtbase/blob/6.10/src/network/socket/qlocalserver_unix.cpp).
- FreeCAD MCP: [neka-nat/freecad-mcp](https://github.com/neka-nat/freecad-mcp) (`docs/configuration.md`, `addon/FreeCADMCP/rpc_server/rpc_server.py`, `settings.py`, `src/freecad_mcp/server.py`).
