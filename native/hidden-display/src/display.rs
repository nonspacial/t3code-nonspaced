//! The hidden display: private directories, a T3-owned labwc config, and the two children.

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const SOCKET_TIMEOUT: Duration = Duration::from_secs(10);
/// Where labwc's `autostart` records its XWayland `DISPLAY`, in the private runtime directory.
const X11_DISPLAY_FILE: &str = "x11-display";
/// labwc runs `autostart` with its own environment, where `DISPLAY` is XWayland's (lazy: it starts
/// on the first X client) or unset when XWayland failed. Renamed into place so a reader never sees
/// half a line.
const LABWC_AUTOSTART: &str = r#"printf '%s\n' "${DISPLAY-}" > "$XDG_RUNTIME_DIR/x11-display.part"
mv -f "$XDG_RUNTIME_DIR/x11-display.part" "$XDG_RUNTIME_DIR/x11-display"
"#;
/// F19 (evdev; its keysym is F19 under xkb's evdev rules, unlike F20 to F24), bound in labwc's
/// config to fit the floating windows inside the output.
pub const REFIT_KEY: u32 = 189;

/// Everything a hidden display owns: the runtime directory (see `RuntimeDir`) and the rest
/// under one state directory.
#[derive(Debug, Clone, PartialEq)]
pub struct Paths {
    pub runtime: PathBuf,
    pub tmp: PathBuf,
    pub labwc_config: PathBuf,
    pub user_resources: PathBuf,
    /// The display's size as `<width>x<height>`, for a program in a Wine desktop of its own.
    pub display_size: PathBuf,
}

/// Where a program in a Wine desktop of its own reads the display's size. Wine sizes its desktop
/// to its X window, but also resets it to its stored display mode whenever the display changes
/// size, and which lands last varies; T3's `t3-wine-fit.exe` sets the mode from this file.
pub const DISPLAY_SIZE_ENV: &str = "T3_DISPLAY_SIZE_FILE";

pub fn display_size_path(state: &Path) -> PathBuf {
    state.join("display-size")
}

/// Replaces the size file whole, so a reader never sees half of it.
pub fn write_display_size(path: &Path, width: u32, height: u32) -> io::Result<()> {
    let partial = path.with_extension("partial");
    fs::write(&partial, format!("{width}x{height}"))?;
    fs::rename(partial, path)
}

/// Unix socket paths are capped at 108 bytes, and T3's state directories can be longer, so the
/// private runtime directory that holds labwc's socket lives under a short parent instead:
/// `$XDG_RUNTIME_DIR` when that is short, else `/tmp`. Removed when dropped.
pub struct RuntimeDir(PathBuf);

const MAX_RUNTIME_PARENT: usize = 64;

impl RuntimeDir {
    pub fn create(xdg_runtime_dir: Option<&std::ffi::OsStr>) -> io::Result<RuntimeDir> {
        let parent = xdg_runtime_dir
            .map(Path::new)
            .filter(|dir| dir.is_absolute() && dir.as_os_str().len() <= MAX_RUNTIME_PARENT)
            .unwrap_or(Path::new("/tmp"));
        let template = std::ffi::CString::new(
            parent
                .join("t3-hidden-display-XXXXXX")
                .into_os_string()
                .into_encoded_bytes(),
        )
        .map_err(io::Error::other)?;
        let mut template = template.into_bytes_with_nul();
        // mkdtemp creates the directory 0700.
        if unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null() {
            return Err(io::Error::last_os_error());
        }
        template.pop();
        Ok(RuntimeDir(PathBuf::from(
            <OsString as std::os::unix::ffi::OsStringExt>::from_vec(template),
        )))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for RuntimeDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Paths {
    pub fn new(state: &Path, runtime: &Path, user_resources: Option<&Path>) -> Paths {
        Paths {
            runtime: runtime.to_path_buf(),
            tmp: state.join("tmp"),
            labwc_config: state.join("labwc"),
            user_resources: user_resources
                .map(Path::to_path_buf)
                .unwrap_or_else(|| state.join("blender-user")),
            display_size: display_size_path(state),
        }
    }

    /// Creates the directories (private to this user) and writes labwc's `rc.xml`,
    /// `themerc-override` and `autostart`.
    /// An X11-only program's runtime directory: inside the private one, but without labwc's
    /// socket, which libwayland would otherwise find as `wayland-0` with `WAYLAND_DISPLAY` unset.
    pub fn x11_only_runtime(&self) -> PathBuf {
        self.runtime.join("x11-only")
    }

    pub fn prepare(&self, rule: Option<&WindowRule>) -> io::Result<()> {
        for directory in [
            &self.runtime,
            &self.x11_only_runtime(),
            &self.tmp,
            &self.labwc_config,
            &self.user_resources,
        ] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(directory)?;
        }
        fs::write(self.labwc_config.join("rc.xml"), labwc_config(rule))?;
        fs::write(self.labwc_config.join("autostart"), LABWC_AUTOSTART)?;
        fs::write(
            self.labwc_config.join("themerc-override"),
            LABWC_THEME_OVERRIDE,
        )
    }
}

/// A floating window's close button, 26 px square in labwc's default theme, is hard to hit in a
/// narrow pane or by touch. This widens its hit box and the title bar with it; the glyph stays
/// labwc's own bitmap.
pub const LABWC_THEME_OVERRIDE: &str = "window.button.width: 40\nwindow.button.height: 40\n";

/// When the window the stream follows is made fullscreen. `OnAppear` is labwc's rule as the
/// window maps; Wine's windows can hang on that, so `AfterAppear` leaves it to the helper once the
/// window is listed. The helper also does it for `OnAppear`, for a window mapped before the rule.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Fullscreen {
    OnAppear,
    AfterAppear,
}

/// Which window the stream follows and fills the display with. A title matches if the window's
/// contains it, an app id if equal (X11: `WM_CLASS`). With `hide_first_window` (Blender) the
/// program's first window never matches and stays minimized; without it, a window with a parent
/// (a dialog) never matches. A Wine program run in a named Wine desktop of its own shows only that
/// desktop's window, `<name> - Wine desktop`, which `wine_desktop` matches beside the rule.
#[derive(Debug, Clone, PartialEq)]
pub struct WindowRule {
    pub title: Option<String>,
    pub app_id: Option<String>,
    pub fullscreen: Fullscreen,
    pub hide_first_window: bool,
    pub wine_desktop: Option<String>,
}

/// The title Wine gives a named desktop's window; Wine 10 and later capitalise "Desktop".
fn wine_desktop_title(name: &str) -> String {
    format!("{name} - Wine desktop")
}

/// What the rule needs to know about a window.
pub struct WindowFacts<'a> {
    pub title: &'a str,
    pub app_id: &'a str,
    pub first: bool,
    pub parent: bool,
}

impl WindowRule {
    pub fn matches(&self, window: &WindowFacts) -> bool {
        if !window.parent
            && self
                .wine_desktop
                .as_deref()
                .is_some_and(|name| window.title.eq_ignore_ascii_case(&wine_desktop_title(name)))
        {
            return true;
        }
        if self.title.is_none() && self.app_id.is_none() {
            return false;
        }
        let eligible = if self.hide_first_window {
            !window.first
        } else {
            !window.parent
        };
        // Case-insensitive, as labwc's on-appear rule matches, so the two never disagree.
        eligible
            && self
                .title
                .as_deref()
                .is_none_or(|title| window.title.to_lowercase().contains(&title.to_lowercase()))
            && self
                .app_id
                .as_deref()
                .is_none_or(|app_id| window.app_id.to_lowercase() == app_id.to_lowercase())
    }
}

/// The window a close request goes to, as a click on its ✕ would: Blender's first window, the
/// window the rule captured, or without a rule the oldest window without a parent. Never a
/// dialog: a close sent to a save prompt answers it. `windows` are oldest first.
pub fn main_window<'a>(
    windows: impl IntoIterator<Item = (u32, WindowFacts<'a>)>,
    rule: Option<&WindowRule>,
    captured: Option<u32>,
) -> Option<u32> {
    let windows: Vec<_> = windows.into_iter().collect();
    if rule.is_some_and(|rule| rule.hide_first_window) {
        return windows
            .iter()
            .find(|(_, window)| window.first && !window.parent)
            .map(|(id, _)| *id);
    }
    // With a rule only the window it matched is the main one; the oldest is a guess without one.
    if rule.is_some() {
        return captured.filter(|id| {
            windows
                .iter()
                .any(|(listed, window)| listed == id && !window.parent)
        });
    }
    windows
        .iter()
        .find(|(_, window)| !window.parent)
        .map(|(id, _)| *id)
}

/// Which display servers the program is told about. `Wayland` alone is Blender's; `X11` drops
/// `WAYLAND_DISPLAY` so toolkits that try Wayland first take XWayland.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum DisplayMode {
    Wayland,
    X11,
    Both,
}

impl DisplayMode {
    pub fn wants_x11(self) -> bool {
        self != DisplayMode::Wayland
    }
}

/// The captured window is made fullscreen so stream pixels are output pixels. Blender's other
/// windows (render view, file browser, Preferences) float centred in front of it with a close
/// button; `REFIT_KEY`, which the helper presses after resizing the output, fits them inside it
/// again. That one keybind also stops labwc loading its defaults (Alt+F4, Alt+Tab...), which would
/// steal Blender's keys. Its own mousebinds replace labwc's defaults: a click focuses, and raises
/// any window but the undecorated viewport, which would otherwise cover them all.
pub fn labwc_config(rule: Option<&WindowRule>) -> String {
    let fullscreen = |matching: String| {
        format!(
            "\n    <windowRule{matching} serverDecoration=\"no\">\n      \
             <action name=\"ToggleFullscreen\"/>\n    </windowRule>"
        )
    };
    let window_rule = rule
        .filter(|rule| rule.fullscreen == Fullscreen::OnAppear)
        .map(|rule| {
            let title = rule
                .title
                .as_deref()
                .map(|title| format!(" title=\"*{}*\"", xml_escape(&glob_literal(title))))
                .unwrap_or_default();
            let app_id = rule
                .app_id
                .as_deref()
                .map(|app_id| format!(" identifier=\"{}\"", xml_escape(&glob_literal(app_id))))
                .unwrap_or_default();
            // labwc's "normal" leaves out what `WindowRule::matches` does: a Wayland window with
            // a parent (or a fixed size, which the helper still fills once it is listed), and an
            // X11 dialog by its window type.
            let kind = if rule.hide_first_window {
                ""
            } else {
                " type=\"normal\""
            };
            let by_rule = (rule.title.is_some() || rule.app_id.is_some())
                .then(|| fullscreen(format!("{app_id}{title}{kind}")));
            let desktop = rule.wine_desktop.as_deref().map(|name| {
                let title = xml_escape(&glob_literal(&wine_desktop_title(name)));
                fullscreen(format!(" title=\"{title}\" type=\"normal\""))
            });
            format!(
                "\n  <windowRules>{}{}\n  </windowRules>",
                by_rule.unwrap_or_default(),
                desktop.unwrap_or_default()
            )
        })
        .unwrap_or_default();
    let focus = |button: &str| {
        format!(
            "\n      <mousebind button=\"{button}\" action=\"Press\"><action name=\"Focus\"/>\
             <action name=\"If\"><query decoration=\"none\"/><else><action name=\"Raise\"/>\
             </else></action></mousebind>"
        )
    };
    let client: String = ["Left", "Middle", "Right"].map(focus).concat();
    format!(
        "<?xml version=\"1.0\"?>\n<labwc_config>\n  <core><decoration>server</decoration></core>\n  \
         <placement><policy>center</policy></placement>\n  \
         <theme><maximizedDecoration>none</maximizedDecoration>\
         <titlebar><layout>:close</layout></titlebar></theme>\n  <keyboard>\n    \
         <keybind key=\"F19\"><action name=\"ForEach\"><query decoration=\"full\"/><then>\
         <action name=\"FitToOutput\"/><action name=\"AutoPlace\" policy=\"center\"/></then>\
         </action></keybind>\n  </keyboard>\n  \
         <mouse>\n    <context name=\"Client\">{client}\n    </context>\n    \
         <context name=\"Border\">\n      <mousebind button=\"Left\" action=\"Press\">\
         <action name=\"Focus\"/><action name=\"Raise\"/></mousebind>\n      \
         <mousebind button=\"Left\" action=\"Drag\"><action name=\"Resize\"/></mousebind>\n    \
         </context>\n    <context name=\"TitleBar\">\n      \
         <mousebind button=\"Left\" action=\"Press\"><action name=\"Focus\"/>\
         <action name=\"Raise\"/></mousebind>\n    </context>\n    <context name=\"Title\">\n      \
         <mousebind button=\"Left\" action=\"Drag\"><action name=\"Move\"/></mousebind>\n    \
         </context>\n    <context name=\"Close\">\n      \
         <mousebind button=\"Left\" action=\"Click\"><action name=\"Close\"/></mousebind>\n    \
         </context>\n  </mouse>{window_rule}\n</labwc_config>\n"
    )
}

/// labwc matches rules with fnmatch(3): this pattern matches `text` alone.
fn glob_literal(text: &str) -> String {
    let mut pattern = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(character, '\\' | '*' | '?' | '[' | ']') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern
}

fn xml_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

type Env = Vec<(OsString, OsString)>;

/// Nothing from T3's own environment (thread ids, tokens) reaches the hidden display, and nothing
/// may point it at the user's desktop session or audio (audio is added back by `program_env`).
/// labwc may push its `DISPLAY` into the user's D-Bus and systemd activation environment, and
/// blank it there on exit, if the user's own environment asks it to; that is always turned off.
fn isolated(parent: impl IntoIterator<Item = (OsString, OsString)>) -> Env {
    let mut env: Env = parent
        .into_iter()
        .filter(|(key, _)| {
            let key = key.to_string_lossy();
            !key.starts_with("T3CODE_")
                && !matches!(
                    key.as_ref(),
                    "WAYLAND_DISPLAY"
                        | "WAYLAND_SOCKET"
                        | "DISPLAY"
                        | "XAUTHORITY"
                        | "XDG_RUNTIME_DIR"
                        | "TMPDIR"
                        | "LABWC_UPDATE_ACTIVATION_ENV"
                        | "PIPEWIRE_REMOTE"
                        | "PIPEWIRE_RUNTIME_DIR"
                        | "PULSE_SERVER"
                        | "PULSE_RUNTIME_PATH"
                        | DISPLAY_SIZE_ENV
                )
        })
        .collect();
    env.push(("LABWC_UPDATE_ACTIVATION_ENV".into(), "0".into()));
    env
}

/// The user's PipeWire and PulseAudio sockets in their runtime directory, as the variables that
/// point a client at them; each only if it exists.
pub fn user_audio(user_runtime: Option<&Path>) -> Env {
    use std::os::unix::fs::FileTypeExt;
    let Some(runtime) = user_runtime.filter(|dir| dir.is_absolute()) else {
        return Vec::new();
    };
    let is_socket =
        |path: &Path| fs::metadata(path).is_ok_and(|metadata| metadata.file_type().is_socket());
    let mut env = Env::new();
    let pipewire = runtime.join("pipewire-0");
    if is_socket(&pipewire) {
        env.push(("PIPEWIRE_REMOTE".into(), pipewire.into_os_string()));
    }
    let pulse = runtime.join("pulse/native");
    if is_socket(&pulse) {
        let mut server = OsString::from("unix:");
        server.push(pulse);
        env.push(("PULSE_SERVER".into(), server));
    }
    env
}

fn with(mut env: Env, pairs: &[(&str, &Path)]) -> Env {
    for (key, value) in pairs {
        env.push((key.into(), value.as_os_str().to_owned()));
    }
    env
}

pub fn labwc_env(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    paths: &Paths,
    has_gpu: bool,
) -> Env {
    let mut env = with(
        isolated(parent),
        &[("XDG_RUNTIME_DIR", &paths.runtime), ("TMPDIR", &paths.tmp)],
    );
    env.retain(|(key, _)| !key.to_string_lossy().starts_with("WLR_BACKENDS"));
    for (key, value) in [
        ("WLR_BACKENDS", "headless"),
        ("WLR_HEADLESS_OUTPUTS", "1"),
        ("WLR_LIBINPUT_NO_DEVICES", "1"),
    ] {
        env.push((key.into(), value.into()));
    }
    let renderer_chosen = env.iter().any(|(key, _)| key == "WLR_RENDERER");
    if !has_gpu && !renderer_chosen {
        env.push(("WLR_RENDERER".into(), "pixman".into()));
    }
    env
}

/// The private session bus's environment: isolated as labwc's is, in the private runtime dir.
pub fn bus_env(parent: impl IntoIterator<Item = (OsString, OsString)>, paths: &Paths) -> Env {
    let mut env = with(
        isolated(parent),
        &[("XDG_RUNTIME_DIR", &paths.runtime), ("TMPDIR", &paths.tmp)],
    );
    env.retain(|(key, _)| key != "DBUS_SESSION_BUS_ADDRESS");
    env
}

/// How the program reaches the display and audio.
pub struct ProgramDisplay<'a> {
    /// labwc's Wayland socket, or `None` to keep the program on X11.
    pub wayland: Option<&'a Path>,
    /// XWayland's `DISPLAY`. No `XAUTHORITY`: wlroots starts XWayland without one.
    pub x11: Option<&'a str>,
    /// `user_audio`'s variables, empty with audio off.
    pub audio: Env,
    /// Blender's settings copy, as `BLENDER_USER_RESOURCES`; `None` for every other program.
    pub user_resources: Option<&'a Path>,
    /// The address of the program's own session bus (`start_private_bus`); `None` keeps the
    /// person's, as their environment names it.
    pub session_bus: Option<&'a OsStr>,
    /// Runs in a Wine desktop of its own, told the display's size in `DISPLAY_SIZE_ENV`.
    pub wine_desktop: bool,
}

/// labwc drops `TMPDIR` from programs it starts, so the program is started by the helper instead,
/// with its private `TMPDIR` (never the desktop Blender's `quit.blend`) set explicitly.
pub fn program_env(
    parent: impl IntoIterator<Item = (OsString, OsString)>,
    paths: &Paths,
    display: ProgramDisplay,
) -> Env {
    let runtime = match display.wayland {
        Some(_) => paths.runtime.clone(),
        None => paths.x11_only_runtime(),
    };
    let mut env = with(
        isolated(parent),
        &[("XDG_RUNTIME_DIR", &runtime), ("TMPDIR", &paths.tmp)],
    );
    if let Some(resources) = display.user_resources {
        env.push((
            "BLENDER_USER_RESOURCES".into(),
            resources.as_os_str().to_owned(),
        ));
    }
    match display.wayland {
        Some(socket) => env.push(("WAYLAND_DISPLAY".into(), socket.as_os_str().to_owned())),
        // Toolkits choose Wayland for a Wayland session even without a socket to find.
        None => {
            env.retain(|(key, _)| key != "XDG_SESSION_TYPE");
            env.push(("XDG_SESSION_TYPE".into(), "x11".into()));
        }
    }
    if let Some(x11) = display.x11 {
        env.push(("DISPLAY".into(), x11.into()));
    }
    env.extend(display.audio);
    if let Some(address) = display.session_bus {
        env.retain(|(key, _)| key != "DBUS_SESSION_BUS_ADDRESS");
        env.push(("DBUS_SESSION_BUS_ADDRESS".into(), address.to_owned()));
    }
    if display.wine_desktop {
        env.push((
            DISPLAY_SIZE_ENV.into(),
            paths.display_size.as_os_str().to_owned(),
        ));
    }
    env
}

/// A session bus of the program's own: a `dbus-daemon` listening in `dir`, which dies with the
/// helper. Its address once it listens, or why there is none, so a program that asked for its own
/// bus never falls back to the person's.
pub fn start_private_bus(
    dbus_daemon: &OsStr,
    dir: &Path,
    env: Env,
) -> io::Result<(Child, OsString)> {
    let mut address = OsString::from("--address=unix:dir=");
    address.push(dir);
    let mut command = Command::new(dbus_daemon);
    command
        .args([
            "--session",
            "--nofork",
            "--nopidfile",
            "--nosyslog",
            "--print-address",
        ])
        .arg(address)
        .env_clear()
        .envs(env)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(io::stderr());
    unsafe {
        command.pre_exec(|| {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut daemon = command.spawn().map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("the program asks for a private session bus, and dbus-daemon could not start: {error}"),
        )
    })?;
    let mut line = String::new();
    let read = daemon
        .stdout
        .take()
        .map(|stdout| io::BufReader::new(stdout).read_line(&mut line));
    let address = line.trim();
    if matches!(read, Some(Ok(_))) && !address.is_empty() {
        return Ok((daemon, address.into()));
    }
    let _ = daemon.kill();
    let _ = daemon.wait();
    Err(io::Error::other(
        "the program asks for a private session bus, and dbus-daemon gave no address",
    ))
}

pub fn has_render_node() -> bool {
    fs::read_dir("/dev/dri")
        .map(|entries| {
            entries
                .flatten()
                .any(|entry| entry.file_name().to_string_lossy().starts_with("renderD"))
        })
        .unwrap_or(false)
}

/// Starts labwc and a watchdog that stops it if the helper dies without doing so.
/// `PR_SET_PDEATHSIG` cannot: labwc usually carries `cap_sys_nice`, and executing it clears
/// the death signal.
pub fn spawn_labwc(labwc: &OsString, paths: &Paths, env: Env, cwd: &Path) -> io::Result<Child> {
    let args = ["-C".into(), paths.labwc_config.clone().into_os_string()];
    let mut child = spawn(labwc, &args, env, cwd)?;
    // No death signal for the watchdog: it has to outlive the helper.
    let watchdog = std::env::current_exe().and_then(|helper| {
        Command::new(helper)
            .args([
                "watch".to_string(),
                std::process::id().to_string(),
                child.id().to_string(),
            ])
            .arg(&paths.runtime)
            .stdin(Stdio::null())
            .stdout(io::stderr())
            .stderr(io::stderr())
            .spawn()
    });
    if let Err(error) = watchdog {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

/// The watchdog: once `helper` exits, stops labwc (a no-op if it already exited) and removes
/// the runtime directory, which a killed helper cannot.
pub fn watch(helper: libc::pid_t, labwc: libc::pid_t, runtime: &Path) {
    let Some(labwc) = pidfd(labwc) else { return };
    if let Some(helper) = pidfd(helper) {
        wait_exit(&helper);
    }
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            labwc.as_raw_fd(),
            libc::SIGTERM,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    wait_exit(&labwc);
    let _ = fs::remove_dir_all(runtime);
}

fn wait_exit(pidfd: &OwnedFd) {
    let mut exited = libc::pollfd {
        fd: pidfd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    while unsafe { libc::poll(&mut exited, 1, -1) } < 0 {}
}

pub fn pidfd(pid: libc::pid_t) -> Option<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    (fd >= 0).then(|| unsafe { OwnedFd::from_raw_fd(fd as i32) })
}

/// The program's last lines of output, which its exit reports: why a start failed is usually
/// there. Kept apart from labwc's and XWayland's, which share the helper's stderr.
#[derive(Clone, Default)]
pub struct OutputTail {
    lines: Arc<Mutex<VecDeque<String>>>,
    /// How many of its readers still run; each one ends at its pipe's end.
    reading: Arc<(Mutex<usize>, Condvar)>,
}

const TAIL_LINES: usize = 6;
const TAIL_LINE_CHARS: usize = 240;

/// Lines that never say why a program failed but bury the ones that do: Wine's `fixme`
/// channel (`011c:fixme:…`) and Mesa's warnings about the GPU, which every Wine process prints.
fn is_noise(text: &str) -> bool {
    let wine_fixme = text.split_once(':').is_some_and(|(thread, rest)| {
        thread.len() == 4
            && thread.chars().all(|c| c.is_ascii_hexdigit())
            && rest.starts_with("fixme:")
    });
    wine_fixme || text.starts_with("MESA") || text.starts_with("pci id for fd")
}

impl OutputTail {
    fn push(&self, line: &[u8]) {
        let text = String::from_utf8_lossy(line);
        let text = text.trim();
        if text.is_empty() || is_noise(text) {
            return;
        }
        let mut lines = self.lines.lock().unwrap();
        lines.push_back(text.chars().take(TAIL_LINE_CHARS).collect());
        while lines.len() > TAIL_LINES {
            lines.pop_front();
        }
    }

    pub fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().iter().cloned().collect()
    }

    /// Its last lines once its readers have read to the end of their pipes, or `within` has
    /// passed: a process the program left behind (a wineserver) can hold a pipe open for good.
    pub fn drained(&self, within: Duration) -> Vec<String> {
        let (reading, done) = &*self.reading;
        let _ = done.wait_timeout_while(reading.lock().unwrap(), within, |left| *left > 0);
        self.lines()
    }

    /// Copies `from` to the helper's stderr as it comes, keeping its last lines.
    fn follow(&self, from: impl Read + Send + 'static) {
        let tail = self.clone();
        *self.reading.0.lock().unwrap() += 1;
        std::thread::spawn(move || {
            let mut stderr = io::stderr();
            for line in io::BufReader::new(from).split(b'\n').map_while(Result::ok) {
                let _ = stderr.write_all(&line);
                let _ = stderr.write_all(b"\n");
                tail.push(&line);
            }
            let (reading, done) = &*tail.reading;
            *reading.lock().unwrap() -= 1;
            done.notify_all();
        });
    }
}

/// The program, as `spawn` starts a child, with its output followed into `tail`.
pub fn spawn_program(
    program: &OsString,
    args: &[OsString],
    env: Env,
    cwd: &Path,
    tail: &OutputTail,
) -> io::Result<Child> {
    let mut child = spawn_with(program, args, env, cwd, Stdio::piped, Stdio::piped)?;
    if let Some(stdout) = child.stdout.take() {
        tail.follow(stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        tail.follow(stderr);
    }
    Ok(child)
}

/// Spawns a child that dies with the helper. Its output goes to the helper's stderr, because
/// stdout carries the binary packet stream.
pub fn spawn(program: &OsString, args: &[OsString], env: Env, cwd: &Path) -> io::Result<Child> {
    spawn_with(
        program,
        args,
        env,
        cwd,
        || io::stderr().into(),
        || io::stderr().into(),
    )
}

fn spawn_with(
    program: &OsString,
    args: &[OsString],
    env: Env,
    cwd: &Path,
    stdout: impl FnOnce() -> Stdio,
    stderr: impl FnOnce() -> Stdio,
) -> io::Result<Child> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(stdout())
        .stderr(stderr());
    unsafe {
        command.pre_exec(|| {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command.spawn()
}

/// Waits for labwc to create its Wayland socket in the private runtime directory.
pub fn wait_for_socket(runtime: &Path, labwc: &mut Child) -> io::Result<PathBuf> {
    wait_for(labwc, "create a Wayland socket", || find_socket(runtime))
}

/// Waits for labwc's `autostart` to record XWayland's `DISPLAY`: `Some` with it, `None` when
/// XWayland failed and labwc runs without it.
pub fn wait_for_x11_display(runtime: &Path, labwc: &mut Child) -> io::Result<Option<String>> {
    wait_for(labwc, "report its X11 display", || {
        read_x11_display(runtime)
    })
}

/// Polls `ready` until it has an answer, labwc exits or `SOCKET_TIMEOUT` passes: labwc reports
/// neither its socket nor its display any other way.
fn wait_for<T>(
    labwc: &mut Child,
    what: &str,
    mut ready: impl FnMut() -> Option<T>,
) -> io::Result<T> {
    let started = Instant::now();
    loop {
        if let Some(answer) = ready() {
            return Ok(answer);
        }
        if let Some(status) = labwc.try_wait()? {
            return Err(io::Error::other(format!(
                "labwc exited before it was ready: {status}"
            )));
        }
        if started.elapsed() > SOCKET_TIMEOUT {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("labwc did not {what}"),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// How long XWayland may take to answer its first client.
pub const XWAYLAND_TIMEOUT: Duration = Duration::from_secs(5);

/// labwc's XWayland is lazy: `DISPLAY` is recorded before it runs, and the first client is what
/// starts it. Whether it started is only known by connecting and completing X11's setup.
pub fn x11_answers(display: &str) -> bool {
    x11_socket(display).is_some_and(|socket| x11_handshake(&socket, XWAYLAND_TIMEOUT))
}

/// The local socket for `:N` or `:N.S`.
fn x11_socket(display: &str) -> Option<PathBuf> {
    let number = display.strip_prefix(':')?.split('.').next()?;
    number.parse::<u32>().ok()?;
    Some(PathBuf::from(format!("/tmp/.X11-unix/X{number}")))
}

/// Sends X11's connection setup (little-endian, protocol 11.0, no authorization) and waits up to
/// `timeout` for the server's answer: true only for "success".
fn x11_handshake(socket: &Path, timeout: Duration) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::os::unix::net::UnixStream::connect(socket) else {
        return false;
    };
    let setup = [b'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    let mut status = [0u8; 1];
    stream.set_read_timeout(Some(timeout)).is_ok()
        && stream.set_write_timeout(Some(timeout)).is_ok()
        && stream.write_all(&setup).is_ok()
        && stream.read_exact(&mut status).is_ok()
        && status[0] == 1
}

/// `None` until `autostart` has run; then `Some(None)` if `DISPLAY` was empty.
fn read_x11_display(runtime: &Path) -> Option<Option<String>> {
    let text = fs::read_to_string(runtime.join(X11_DISPLAY_FILE)).ok()?;
    let display = text.trim();
    Some((!display.is_empty()).then(|| display.to_string()))
}

fn find_socket(runtime: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::FileTypeExt;
    fs::read_dir(runtime).ok()?.flatten().find_map(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_socket = entry.file_type().is_ok_and(|kind| kind.is_socket());
        (name.starts_with("wayland-") && is_socket).then(|| entry.path())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn parent() -> Env {
        [
            ("PATH", "/usr/bin"),
            ("HOME", "/home/u"),
            ("TMPDIR", "/tmp"),
            ("T3CODE_THREAD_ID", "thread-1"),
            ("T3CODE_AUTH_TOKEN", "secret"),
            ("WAYLAND_DISPLAY", "wayland-1"),
            ("WAYLAND_SOCKET", "5"),
            ("DISPLAY", ":0"),
            ("XDG_RUNTIME_DIR", "/run/user/1000"),
            ("XDG_SESSION_TYPE", "wayland"),
        ]
        .into_iter()
        .map(|(key, value)| (key.into(), value.into()))
        .collect()
    }

    fn get<'a>(env: &'a Env, key: &str) -> Vec<&'a str> {
        env.iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v.to_str().unwrap())
            .collect()
    }

    fn paths() -> Paths {
        Paths::new(Path::new("/state"), Path::new("/state/run"), None)
    }

    #[test]
    fn everything_but_the_runtime_lives_under_the_state_directory() {
        assert_eq!(
            paths(),
            Paths {
                runtime: "/state/run".into(),
                tmp: "/state/tmp".into(),
                labwc_config: "/state/labwc".into(),
                user_resources: "/state/blender-user".into(),
                display_size: "/state/display-size".into(),
            }
        );
        assert_eq!(
            Paths::new(
                Path::new("/state"),
                Path::new("/run"),
                Some(Path::new("/copy"))
            )
            .user_resources,
            PathBuf::from("/copy")
        );
    }

    #[test]
    fn the_runtime_directory_keeps_the_wayland_socket_path_short() {
        let long = format!("/run/user/1000/{}", "deep/".repeat(20));
        for xdg in [None, Some(long.as_str()), Some("relative"), Some("/tmp")] {
            let runtime = RuntimeDir::create(xdg.map(std::ffi::OsStr::new)).unwrap();
            let socket = runtime.path().join("wayland-0");
            assert!(socket.as_os_str().len() < 108, "{}", socket.display());
            let mode = fs::metadata(runtime.path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
            let kept = runtime.path().to_path_buf();
            drop(runtime);
            assert!(!kept.exists(), "removed when dropped");
        }
    }

    fn wayland(socket: &Path) -> ProgramDisplay<'_> {
        ProgramDisplay {
            wayland: Some(socket),
            x11: None,
            audio: Vec::new(),
            user_resources: None,
            session_bus: None,
            wine_desktop: false,
        }
    }

    #[test]
    fn blender_gets_its_private_tmpdir_and_config_and_never_t3_variables() {
        let env = program_env(
            parent(),
            &paths(),
            ProgramDisplay {
                user_resources: Some(Path::new("/state/blender-user")),
                ..wayland(Path::new("/state/run/wayland-0"))
            },
        );
        assert_eq!(get(&env, "TMPDIR"), ["/state/tmp"]);
        assert_eq!(get(&env, "BLENDER_USER_RESOURCES"), ["/state/blender-user"]);
        assert_eq!(get(&env, "XDG_RUNTIME_DIR"), ["/state/run"]);
        assert_eq!(get(&env, "WAYLAND_DISPLAY"), ["/state/run/wayland-0"]);
        assert!(get(&env, "T3CODE_THREAD_ID").is_empty());
        assert!(get(&env, "T3CODE_AUTH_TOKEN").is_empty());
        assert!(get(&env, "DISPLAY").is_empty());
        assert!(get(&env, "WAYLAND_SOCKET").is_empty());
        assert_eq!(get(&env, "PATH"), ["/usr/bin"]);
    }

    #[test]
    fn only_a_wine_desktops_program_is_told_where_the_display_size_is() {
        let mut parent = parent();
        parent.push((DISPLAY_SIZE_ENV.into(), "/elsewhere".into()));
        let display = || wayland(Path::new("/state/run/wayland-0"));
        let plain = program_env(parent.clone(), &paths(), display());
        assert!(get(&plain, DISPLAY_SIZE_ENV).is_empty());
        let wine = program_env(
            parent,
            &paths(),
            ProgramDisplay {
                wine_desktop: true,
                ..display()
            },
        );
        assert_eq!(get(&wine, DISPLAY_SIZE_ENV), ["/state/display-size"]);
    }

    #[test]
    fn another_program_never_gets_blenders_settings_folder() {
        let env = program_env(
            parent(),
            &paths(),
            wayland(Path::new("/state/run/wayland-0")),
        );
        assert!(get(&env, "BLENDER_USER_RESOURCES").is_empty());
        assert_eq!(get(&env, "TMPDIR"), ["/state/tmp"]);
    }

    #[test]
    fn an_x11_program_gets_xwaylands_display_and_no_xauthority() {
        let socket = Path::new("/state/run/wayland-0");
        let x11 = program_env(
            parent(),
            &paths(),
            ProgramDisplay {
                wayland: None,
                x11: Some(":4"),
                audio: Vec::new(),
                user_resources: None,
                session_bus: None,
                wine_desktop: false,
            },
        );
        assert_eq!(get(&x11, "DISPLAY"), [":4"]);
        assert!(get(&x11, "WAYLAND_DISPLAY").is_empty(), "X11 only");
        assert!(get(&x11, "XAUTHORITY").is_empty());
        // Without WAYLAND_DISPLAY, libwayland still tries `wayland-0` in the runtime directory,
        // and toolkits pick Wayland for a Wayland session: neither may find labwc.
        assert_eq!(get(&x11, "XDG_RUNTIME_DIR"), ["/state/run/x11-only"]);
        assert_eq!(get(&x11, "XDG_SESSION_TYPE"), ["x11"]);
        let both = program_env(
            parent(),
            &paths(),
            ProgramDisplay {
                wayland: Some(socket),
                x11: Some(":4"),
                audio: Vec::new(),
                user_resources: None,
                session_bus: None,
                wine_desktop: false,
            },
        );
        assert_eq!(get(&both, "DISPLAY"), [":4"]);
        assert_eq!(get(&both, "XDG_RUNTIME_DIR"), ["/state/run"]);
        assert_eq!(get(&both, "WAYLAND_DISPLAY"), ["/state/run/wayland-0"]);
        let wayland_only = program_env(parent(), &paths(), wayland(socket));
        assert!(get(&wayland_only, "DISPLAY").is_empty());
        assert!(!DisplayMode::Wayland.wants_x11());
        assert!(DisplayMode::X11.wants_x11() && DisplayMode::Both.wants_x11());
    }

    #[test]
    fn labwc_never_updates_the_users_activation_environment() {
        let mut parent = parent();
        parent.push(("LABWC_UPDATE_ACTIVATION_ENV".into(), "1".into()));
        let labwc = labwc_env(parent.clone(), &paths(), true);
        assert_eq!(get(&labwc, "LABWC_UPDATE_ACTIVATION_ENV"), ["0"]);
        assert!(get(&labwc, "XAUTHORITY").is_empty());
        let program = program_env(parent, &paths(), wayland(Path::new("/s/wayland-0")));
        assert_eq!(get(&program, "LABWC_UPDATE_ACTIVATION_ENV"), ["0"]);
    }

    #[test]
    fn a_profiles_variables_reach_the_program_but_never_replace_the_helpers() {
        let mut parent = parent();
        parent.extend([
            ("FAKE_HOME".into(), "/opt/fake".into()),
            ("TMPDIR".into(), "/home/user/tmp".into()),
            ("WAYLAND_DISPLAY".into(), "wayland-1".into()),
        ]);
        let program = program_env(parent, &paths(), wayland(Path::new("/s/wayland-0")));
        assert_eq!(get(&program, "FAKE_HOME"), ["/opt/fake"]);
        assert_eq!(get(&program, "TMPDIR"), [paths().tmp.to_str().unwrap()]);
        assert_eq!(get(&program, "WAYLAND_DISPLAY"), ["/s/wayland-0"]);
    }

    #[test]
    fn a_private_session_bus_replaces_the_users_and_user_keeps_it() {
        let mut parent = parent();
        parent.push((
            "DBUS_SESSION_BUS_ADDRESS".into(),
            "unix:path=/run/user/1000/bus".into(),
        ));
        let socket = Path::new("/state/run/wayland-0");
        let user = program_env(parent.clone(), &paths(), wayland(socket));
        assert_eq!(
            get(&user, "DBUS_SESSION_BUS_ADDRESS"),
            ["unix:path=/run/user/1000/bus"]
        );
        let private = program_env(
            parent,
            &paths(),
            ProgramDisplay {
                session_bus: Some(std::ffi::OsStr::new("unix:path=/state/run/bus")),
                ..wayland(socket)
            },
        );
        assert_eq!(
            get(&private, "DBUS_SESSION_BUS_ADDRESS"),
            ["unix:path=/state/run/bus"]
        );
    }

    #[test]
    fn a_private_bus_is_a_daemon_of_its_own_or_a_clear_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let env = isolated(std::env::vars_os());
        let missing =
            start_private_bus("/nonexistent/dbus-daemon".as_ref(), dir.path(), env.clone())
                .map(|_| ())
                .unwrap_err();
        assert!(missing.to_string().contains("dbus-daemon"), "{missing}");
        let installed = std::env::var_os("PATH").is_some_and(|paths| {
            std::env::split_paths(&paths).any(|dir| dir.join("dbus-daemon").is_file())
        });
        if !installed {
            return;
        }
        let (mut daemon, address) =
            start_private_bus("dbus-daemon".as_ref(), dir.path(), env).unwrap();
        let address = address.to_string_lossy().into_owned();
        assert!(
            address.starts_with(&format!("unix:path={}/", dir.path().display())),
            "{address}"
        );
        let listed = Command::new("dbus-send")
            .args([
                &format!("--bus={address}"),
                "--print-reply",
                "--dest=org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus.ListNames",
            ])
            .output();
        let _ = daemon.kill();
        let _ = daemon.wait();
        if let Ok(listed) = listed {
            assert!(listed.status.success(), "{listed:?}");
        }
    }

    fn listen(path: &Path) -> std::os::unix::net::UnixListener {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::os::unix::net::UnixListener::bind(path).unwrap()
    }

    #[test]
    fn audio_points_at_the_users_sockets_only_when_they_exist() {
        let user = tempfile::tempdir().unwrap();
        assert!(user_audio(Some(user.path())).is_empty(), "no sockets yet");
        let _pipewire = listen(&user.path().join("pipewire-0"));
        let only_pipewire = user_audio(Some(user.path()));
        assert_eq!(
            get(&only_pipewire, "PIPEWIRE_REMOTE"),
            [user.path().join("pipewire-0").to_str().unwrap()]
        );
        assert!(get(&only_pipewire, "PULSE_SERVER").is_empty());
        let _pulse = listen(&user.path().join("pulse/native"));
        // A plain file is not a server.
        fs::write(user.path().join("pipewire-0-manager"), "").unwrap();
        let both = user_audio(Some(user.path()));
        let pulse = format!("unix:{}", user.path().join("pulse/native").display());
        assert_eq!(get(&both, "PULSE_SERVER"), [pulse.as_str()]);
        assert!(user_audio(None).is_empty());
        assert!(user_audio(Some(Path::new("relative"))).is_empty());

        let program = program_env(
            parent(),
            &paths(),
            ProgramDisplay {
                wayland: Some(Path::new("/s/wayland-0")),
                x11: None,
                audio: both,
                user_resources: None,
                session_bus: None,
                wine_desktop: false,
            },
        );
        assert_eq!(get(&program, "PULSE_SERVER"), [pulse.as_str()]);
        assert_eq!(get(&program, "PIPEWIRE_REMOTE").len(), 1);
    }

    #[test]
    fn audio_off_leaves_no_way_to_the_users_sound_server_in_the_environment() {
        let mut parent = parent();
        for (key, value) in [
            ("PIPEWIRE_REMOTE", "/run/user/1000/pipewire-0"),
            ("PIPEWIRE_RUNTIME_DIR", "/run/user/1000"),
            ("PULSE_SERVER", "unix:/run/user/1000/pulse/native"),
            ("PULSE_RUNTIME_PATH", "/run/user/1000/pulse"),
        ] {
            parent.push((key.into(), value.into()));
        }
        let env = program_env(parent, &paths(), wayland(Path::new("/s/wayland-0")));
        for key in [
            "PIPEWIRE_REMOTE",
            "PIPEWIRE_RUNTIME_DIR",
            "PULSE_SERVER",
            "PULSE_RUNTIME_PATH",
        ] {
            assert!(get(&env, key).is_empty(), "{key}");
        }
        assert_eq!(get(&env, "XDG_RUNTIME_DIR"), ["/state/run"]);
    }

    /// An X server at `socket` that reads the setup request and answers with `reply`, or never.
    fn x_server(socket: &Path, reply: Option<u8>) {
        let listener = std::os::unix::net::UnixListener::bind(socket).unwrap();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut client, _) = listener.accept().unwrap();
            let mut request = [0u8; 12];
            client.read_exact(&mut request).unwrap();
            assert_eq!(request, [b'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            match reply {
                Some(status) => client.write_all(&[status, 0, 11, 0, 0, 0, 0, 0]).unwrap(),
                None => std::thread::sleep(Duration::from_secs(2)),
            }
        });
    }

    #[test]
    fn xwayland_counts_as_started_only_once_it_answers_a_client() {
        let dir = tempfile::tempdir().unwrap();
        let wait = Duration::from_millis(300);
        let answers = dir.path().join("X1");
        x_server(&answers, Some(1));
        assert!(x11_handshake(&answers, wait));
        let refuses = dir.path().join("X2");
        x_server(&refuses, Some(0));
        assert!(!x11_handshake(&refuses, wait));
        let silent = dir.path().join("X3");
        x_server(&silent, None);
        let started = Instant::now();
        assert!(!x11_handshake(&silent, wait));
        assert!(started.elapsed() < Duration::from_secs(1), "bounded");
        assert!(!x11_handshake(&dir.path().join("X4"), wait), "no socket");
        assert_eq!(x11_socket(":4"), Some(PathBuf::from("/tmp/.X11-unix/X4")));
        assert_eq!(
            x11_socket(":12.0"),
            Some(PathBuf::from("/tmp/.X11-unix/X12"))
        );
        assert_eq!(x11_socket("host:1"), None);
    }

    #[test]
    fn labwcs_autostart_records_its_x11_display_or_that_xwayland_failed() {
        let state = tempfile::tempdir().unwrap();
        let paths = Paths::new(state.path(), &state.path().join("run"), None);
        paths.prepare(None).unwrap();
        let script = paths.labwc_config.join("autostart");
        assert_eq!(read_x11_display(&paths.runtime), None, "not yet run");
        let run = |display: Option<&str>| {
            let mut command = Command::new("sh");
            command
                .arg(&script)
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("XDG_RUNTIME_DIR", &paths.runtime);
            if let Some(display) = display {
                command.env("DISPLAY", display);
            }
            assert!(command.status().unwrap().success());
        };
        run(Some(":4"));
        assert_eq!(read_x11_display(&paths.runtime), Some(Some(":4".into())));
        run(None);
        assert_eq!(
            read_x11_display(&paths.runtime),
            Some(None),
            "XWayland failed"
        );
        assert!(!paths.runtime.join("x11-display.part").exists());
    }

    #[test]
    fn labwc_runs_headless_and_never_on_the_desktop_session() {
        let env = labwc_env(parent(), &paths(), true);
        assert_eq!(get(&env, "WLR_BACKENDS"), ["headless"]);
        assert_eq!(get(&env, "XDG_RUNTIME_DIR"), ["/state/run"]);
        assert!(get(&env, "WAYLAND_DISPLAY").is_empty());
        assert!(get(&env, "DISPLAY").is_empty());
        assert!(get(&env, "T3CODE_THREAD_ID").is_empty());
        assert!(
            get(&env, "WLR_RENDERER").is_empty(),
            "the GPU renderer by default"
        );
        assert_eq!(
            get(&labwc_env(parent(), &paths(), false), "WLR_RENDERER"),
            ["pixman"]
        );
    }

    fn rule(title: Option<&str>, app_id: Option<&str>, fullscreen: Fullscreen) -> WindowRule {
        WindowRule {
            title: title.map(Into::into),
            app_id: app_id.map(Into::into),
            fullscreen,
            hide_first_window: false,
            wine_desktop: None,
        }
    }

    fn blender_rule(title: &str) -> WindowRule {
        WindowRule {
            hide_first_window: true,
            ..rule(Some(title), None, Fullscreen::OnAppear)
        }
    }

    #[test]
    fn labwc_config_clears_default_keybinds_and_fullscreens_the_captured_window() {
        let config = labwc_config(Some(&blender_rule("3D \"Viewport\" & <more>")));
        assert_eq!(
            config.matches("<keybind ").count(),
            1,
            "the refit key alone"
        );
        assert!(
            config.contains(
                r#"<keybind key="F19"><action name="ForEach"><query decoration="full"/>"#
            )
        );
        assert!(
            config.contains(
                r#"<action name="FitToOutput"/><action name="AutoPlace" policy="center"/>"#
            )
        );
        assert!(config.contains("<maximizedDecoration>none</maximizedDecoration>"));
        assert!(
            config.contains(r#"<windowRule title="*3D &quot;Viewport&quot; &amp; &lt;more&gt;*""#)
        );
        assert!(config.contains(r#"<action name="ToggleFullscreen"/>"#));
        assert!(!labwc_config(None).contains("windowRule"));
    }

    #[test]
    fn labwc_fullscreens_on_appear_by_title_and_app_id_and_never_after_appear() {
        let both = labwc_config(Some(&rule(
            Some("TouchDesigner 2025"),
            Some("steam_proton"),
            Fullscreen::OnAppear,
        )));
        assert!(both.contains(
            r#"<windowRule identifier="steam_proton" title="*TouchDesigner 2025*" type="normal" serverDecoration="no">"#
        ));
        let app_id = labwc_config(Some(&rule(
            None,
            Some("org.freecad.FreeCAD"),
            Fullscreen::OnAppear,
        )));
        assert!(app_id.contains(
            r#"<windowRule identifier="org.freecad.FreeCAD" type="normal" serverDecoration="no">"#
        ));
        let after = labwc_config(Some(&rule(
            Some("TouchDesigner"),
            Some("steam_proton"),
            Fullscreen::AfterAppear,
        )));
        assert!(
            !after.contains("windowRule"),
            "the helper does it once the window is listed"
        );
        assert!(!after.contains("ToggleFullscreen"));
    }

    #[test]
    fn keeps_the_programs_last_lines_without_wine_or_mesa_noise() {
        let tail = OutputTail::default();
        for line in [
            "starting",
            "011c:fixme:oleacc:find_class_data unhandled window class",
            "MESA-EGL: warning: egl: failed to create dri2 screen",
            "pci id for fd 37: 10de:2684, driver (null)",
            "X Error of failed request:  BadWindow (invalid Window parameter)",
            "  Major opcode of failed request:  10 (X_UnmapWindow)",
            "",
        ] {
            tail.push(line.as_bytes());
        }
        assert_eq!(
            tail.lines(),
            [
                "starting",
                "X Error of failed request:  BadWindow (invalid Window parameter)",
                "Major opcode of failed request:  10 (X_UnmapWindow)",
            ]
        );
        for index in 0..20 {
            tail.push(format!("line {index} {}", "x".repeat(400)).as_bytes());
        }
        let lines = tail.lines();
        assert_eq!(lines.len(), TAIL_LINES);
        assert!(lines[TAIL_LINES - 1].starts_with("line 19 "));
        assert!(
            lines
                .iter()
                .all(|line| line.chars().count() <= TAIL_LINE_CHARS)
        );
    }

    #[test]
    fn a_wine_desktop_matches_beside_the_rule_and_alone_matches_nothing_else() {
        let desktop = |title: Option<&str>| WindowRule {
            wine_desktop: Some("t3-1a2b".into()),
            ..rule(title, Some("steam_proton"), Fullscreen::OnAppear)
        };
        let touchdesigner = desktop(Some(".toe"));
        // Wine 9 names it "Wine desktop", Wine 10 and later "Wine Desktop"; its app id is Wine's.
        for title in ["t3-1a2b - Wine desktop", "t3-1a2b - Wine Desktop"] {
            assert!(
                touchdesigner.matches(&facts(title, "explorer.exe", true, false)),
                "{title}"
            );
        }
        assert!(!touchdesigner.matches(&facts("t3-1a2b - Wine desktop", "", false, true)));
        assert!(!touchdesigner.matches(&facts(
            "t3-9z - Wine desktop",
            "steam_proton",
            true,
            false
        )));
        // A launcher that ran its program outside the desktop still shows windows the rule names.
        assert!(touchdesigner.matches(&facts(
            "TouchDesigner: z:/a.toe",
            "steam_proton",
            true,
            false
        )));
        let alone = WindowRule {
            app_id: None,
            ..desktop(None)
        };
        assert!(!alone.matches(&facts("Notepad", "notepad.exe", true, false)));
        assert!(alone.matches(&facts(
            "t3-1a2b - Wine desktop",
            "explorer.exe",
            true,
            false
        )));
        let config = labwc_config(Some(&alone));
        assert!(config.contains(
            r#"<windowRule title="t3-1a2b - Wine desktop" type="normal" serverDecoration="no">"#
        ));
        assert_eq!(
            config.matches("<windowRule ").count(),
            1,
            "no rule that takes every window"
        );
        assert_eq!(
            labwc_config(Some(&touchdesigner))
                .matches("<windowRule ")
                .count(),
            2
        );
    }

    fn facts<'a>(title: &'a str, app_id: &'a str, first: bool, parent: bool) -> WindowFacts<'a> {
        WindowFacts {
            title,
            app_id,
            first,
            parent,
        }
    }

    #[test]
    fn labwc_reads_the_rule_as_literal_text_whatever_it_contains() {
        // labwc matches with fnmatch: `[Draft]` would be a character class, `*` and `?` wildcards.
        let config = labwc_config(Some(&rule(
            Some(r"Project [Draft] *?\"),
            Some("app*"),
            Fullscreen::OnAppear,
        )));
        assert!(
            config.contains(r#"identifier="app\*" title="*Project \[Draft\] \*\?\\*""#),
            "{config}"
        );
    }

    fn listed<'a>(windows: &'a [(u32, &'a str, bool, bool)]) -> Vec<(u32, WindowFacts<'a>)> {
        windows
            .iter()
            .map(|&(id, title, first, parent)| (id, facts(title, "app", first, parent)))
            .collect()
    }

    #[test]
    fn a_close_goes_to_the_main_window_and_never_to_a_dialog() {
        // A prompt is up over the main window: the close still names the main window, since a
        // close sent to the prompt would answer it.
        let windows = [
            (2, "doc - App", false, false),
            (5, "Save changes?", false, true),
        ];
        assert_eq!(main_window(listed(&windows), None, None), Some(2));
        // With a rule, the window it captured, though an older parentless window (a palette)
        // was listed first.
        let windows = [(1, "Tools", true, false), (3, "doc - App", false, false)];
        let by_title = rule(Some(" - App"), None, Fullscreen::AfterAppear);
        assert_eq!(
            main_window(listed(&windows), Some(&by_title), Some(3)),
            Some(3)
        );
        // Nothing matches the rule yet (a splash, a palette): nothing is asked to close.
        assert_eq!(main_window(listed(&windows), Some(&by_title), None), None);
        // Without a rule, the oldest window without a parent.
        assert_eq!(main_window(listed(&windows), None, None), Some(1));
        // Blender: its first window is the main one, never the viewport the stream shows.
        let blender = rule(Some("3D Viewport"), None, Fullscreen::OnAppear);
        let blender = WindowRule {
            hide_first_window: true,
            ..blender
        };
        let windows = [
            (1, "Blender", true, false),
            (2, "3D Viewport", false, false),
        ];
        assert_eq!(
            main_window(listed(&windows), Some(&blender), Some(2)),
            Some(1)
        );
        // Only dialogs, or nothing: no window to close.
        assert_eq!(
            main_window(listed(&[(7, "Error", false, true)]), None, None),
            None
        );
        assert_eq!(main_window(listed(&[]), None, None), None);
    }

    #[test]
    fn the_window_rule_ignores_case_as_labwc_does() {
        let by_title = rule(Some("project [draft]"), None, Fullscreen::OnAppear);
        assert!(by_title.matches(&facts("Project [Draft] - App", "", false, false)));
        let by_app = rule(None, Some("Steam_Proton"), Fullscreen::OnAppear);
        assert!(by_app.matches(&facts("x", "steam_proton", false, false)));
        assert!(!by_app.matches(&facts("x", "steam_proton2", false, false)));
    }

    #[test]
    fn the_window_rule_matches_by_title_and_app_id() {
        let by_title = rule(Some(" - FreeCAD "), None, Fullscreen::OnAppear);
        assert!(by_title.matches(&facts(
            " spike - FreeCAD 26.3.0",
            "org.freecad.FreeCAD",
            true,
            false
        )));
        assert!(
            !by_title.matches(&facts("FreeCAD", "org.freecad.FreeCAD", false, false)),
            "the splash"
        );
        let by_app = rule(None, Some("org.freecad.FreeCAD"), Fullscreen::AfterAppear);
        assert!(by_app.matches(&facts("anything", "org.freecad.FreeCAD", false, false)));
        assert!(
            !by_app.matches(&facts("anything", "org.freecad", false, false)),
            "equal, not contained"
        );
        let both = rule(
            Some("TouchDesigner 2025"),
            Some("steam_proton"),
            Fullscreen::AfterAppear,
        );
        assert!(both.matches(&facts(
            "TouchDesigner 2025.32460: z:/a.toe",
            "steam_proton",
            false,
            false
        )));
        assert!(!both.matches(&facts(
            "TouchDesigner 2025.32460: z:/a.toe",
            "wine",
            false,
            false
        )));
        assert!(!both.matches(&facts("TouchDesigner", "steam_proton", false, false)));
        // TouchDesigner's shipped rule: only its main window's title names a project.
        let touchdesigner = rule(Some(".toe"), None, Fullscreen::AfterAppear);
        assert!(touchdesigner.matches(&facts(
            "TouchDesigner 2025.32460: z:/work/set.toe*",
            "steam_proton",
            false,
            false
        )));
        for other in [
            "TouchDesigner",
            "C:\\Program Files\\TouchDesigner 2025.32460\\bin\\TouchDesigner.exe",
        ] {
            assert!(
                !touchdesigner.matches(&facts(other, "steam_proton", true, false)),
                "{other}"
            );
        }
    }

    #[test]
    fn dialogs_never_match_unless_the_first_window_is_hidden_instead() {
        let generic = rule(Some("FreeCAD"), None, Fullscreen::OnAppear);
        assert!(
            !generic.matches(&facts("Unsaved Document - FreeCAD", "", false, true)),
            "a dialog"
        );
        assert!(
            generic.matches(&facts("FreeCAD", "", true, false)),
            "the first window may be the one"
        );
        let blender = blender_rule("3D Viewport");
        assert!(
            !blender.matches(&facts("3D Viewport", "", true, false)),
            "Blender's main window"
        );
        assert!(blender.matches(&facts("3D Viewport", "", false, true)));
    }

    #[test]
    fn labwc_config_floats_other_windows_centred_with_a_close_button_and_keeps_them_in_front() {
        let config = labwc_config(Some(&blender_rule("3D Viewport")));
        assert!(config.contains("<placement><policy>center</policy></placement>"));
        assert!(config.contains("<titlebar><layout>:close</layout></titlebar>"));
        assert!(
            !config.contains("<default"),
            "labwc's own mousebinds raise on any click"
        );
        // A click in a window focuses it; the undecorated viewport is never raised over the rest.
        let client = &config[config.find(r#"<context name="Client">"#).unwrap()..];
        let client = &client[..client.find("</context>").unwrap()];
        assert_eq!(client.matches(r#"<action name="Focus"/>"#).count(), 3);
        assert_eq!(
            client
                .matches(r#"<action name="If"><query decoration="none"/><else><action name="Raise"/></else></action>"#)
                .count(),
            3
        );
        assert!(config.contains(r#"<context name="Close">"#));
    }
}
