//! t3-hidden-display: runs a program (Blender, or any Wayland or X11 program) on a private headless
//! labwc, streams the window that fills it and those floating in front as H.264, and forwards
//! input. Driven over stdin/stdout; see `control.rs`.

mod control;
mod display;
mod encoder;
mod gbm;
mod keyboard;
mod snapshot;
mod wayland;

use std::ffi::OsString;
use std::io::{self, BufRead, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, ExitCode};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use gstreamer as gst;
use wayland_client::Connection;
use wayland_client::globals::registry_queue_init;

use control::{ChildProcess, Command, Event};
use display::{DisplayMode, Fullscreen, WindowRule};
use encoder::{ENCODER_ORDER, Encoder, EncoderKind, SharedOutput};

const USAGE: &str = "usage:
  t3-hidden-display --state-dir DIR [options] -- COMMAND [ARGS...]
      --state-dir DIR        private runtime, tmp and labwc config live here
      --user-resources DIR   Blender's BLENDER_USER_RESOURCES, set only when given
      --window-title TEXT    stream the display while the first window whose title
                             contains TEXT fills it (default: the whole display)
      --app-id ID            ... whose app id (X11: WM_CLASS) is ID; with --window-title,
                             both must match
      --fullscreen WHEN      on-appear (labwc's rule, as the window maps) or after-appear
                             (once it is listed; Wine needs it) (default on-appear)
      --wine-desktop NAME    ... or the window of the Wine desktop named NAME, which a Wine
                             program started in a desktop of its own shows alone
      --hide-first-window    keep the program's first window minimized and out of the
                             stream; otherwise windows with a parent never match
      --display KIND         wayland, x11 or both: which display the program is given
                             (default wayland)
      --env NAME=VALUE       set NAME for the program only (repeatable); never one the
                             helper sets itself, such as DISPLAY or TMPDIR
      --session-bus KIND     user (the person's own, the default) or private: a
                             dbus-daemon of the program's own for its lifetime
      --audio                point the program at the user's PipeWire and PulseAudio
      --user-runtime DIR     where --audio looks for those sockets (default the
                             helper's own XDG_RUNTIME_DIR)
      --width PX --height PX initial display size (default 1280x720)
      --encoder NAME         auto, nvh264enc, vah264enc, x264enc or openh264enc (default auto)
      --bitrate KBPS         initial bitrate (default 8000)
      --capture KIND         auto or screencopy (forces the wlr-screencopy fallback)
      --labwc PATH           the labwc binary (default labwc)
  t3-hidden-display probe    prints the encoder the probe picks
  t3-hidden-display demux [--h264 FILE]
                             reads the packet stream on stdin and prints it as JSON lines";

const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the exit report waits for the program's last lines, which a process it left behind
/// holding its pipe would otherwise keep from arriving at all.
const OUTPUT_DRAIN: Duration = Duration::from_millis(500);

/// Which session bus the program is given: the person's own, or one only it uses.
#[derive(Debug, PartialEq, Clone, Copy)]
enum SessionBus {
    User,
    Private,
}

#[derive(Debug, PartialEq)]
struct RunArgs {
    state_dir: PathBuf,
    user_resources: Option<PathBuf>,
    rule: Option<WindowRule>,
    display: DisplayMode,
    audio: bool,
    /// The person's runtime directory, where their sound server is, when `XDG_RUNTIME_DIR` is
    /// the private parent T3 gives the helper instead.
    user_runtime: Option<PathBuf>,
    width: u32,
    height: u32,
    encoder: Option<EncoderKind>,
    bitrate: u32,
    force_screencopy: bool,
    labwc: OsString,
    /// A profile's own variables, for the program alone.
    env: Vec<(OsString, OsString)>,
    session_bus: SessionBus,
    command: Vec<OsString>,
}

#[derive(Debug, PartialEq)]
enum Cli {
    Run(RunArgs),
    Probe,
    /// The labwc watchdog; see `display::spawn_labwc`.
    Watch {
        helper: libc::pid_t,
        labwc: libc::pid_t,
        runtime: PathBuf,
    },
    Demux {
        h264: Option<PathBuf>,
    },
}

/// A plain variable name, as T3 checks a profile's: never one holding `=` or starting with a digit.
fn is_variable_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first == '_' || first.is_ascii_alphabetic())
        && chars.all(|rest| rest == '_' || rest.is_ascii_alphanumeric())
}

fn parse_args(args: Vec<OsString>) -> Result<Cli, String> {
    let mut args = args.into_iter();
    let mut first = args.next();
    match first.as_ref().and_then(|arg| arg.to_str()) {
        Some("probe") => return Ok(Cli::Probe),
        Some("watch") => {
            let mut pid = || args.next().and_then(|pid| pid.to_str()?.parse().ok());
            return match (pid(), pid(), args.next()) {
                (Some(helper), Some(labwc), Some(runtime)) => Ok(Cli::Watch {
                    helper,
                    labwc,
                    runtime: runtime.into(),
                }),
                _ => Err("watch takes the helper's and labwc's pids and the runtime dir".into()),
            };
        }
        Some("demux") => {
            let rest: Vec<OsString> = args.collect();
            return match rest.as_slice() {
                [] => Ok(Cli::Demux { h264: None }),
                [flag, file] if flag == "--h264" => Ok(Cli::Demux {
                    h264: Some(file.into()),
                }),
                _ => Err("demux takes only --h264 FILE".into()),
            };
        }
        _ => {}
    }
    let mut window_title = None;
    let mut app_id = None;
    let mut wine_desktop = None;
    let mut fullscreen = None;
    let mut hide_first_window = false;
    let mut run = RunArgs {
        state_dir: PathBuf::new(),
        user_resources: None,
        rule: None,
        display: DisplayMode::Wayland,
        audio: false,
        user_runtime: None,
        width: 1280,
        height: 720,
        encoder: None,
        bitrate: 8000,
        force_screencopy: false,
        labwc: "labwc".into(),
        env: Vec::new(),
        session_bus: SessionBus::User,
        command: Vec::new(),
    };
    while let Some(arg) = first.take().or_else(|| args.next()) {
        if arg == "--" {
            run.command = args.by_ref().collect();
            break;
        }
        let flag = arg.to_str().ok_or("arguments must be UTF-8")?.to_string();
        let mut value = || args.next().ok_or_else(|| format!("{flag} needs a value"));
        let number = |value: OsString| -> Result<u32, String> {
            value
                .to_str()
                .and_then(|value| value.parse().ok())
                .ok_or_else(|| format!("{flag} needs a number"))
        };
        match flag.as_str() {
            "--state-dir" => run.state_dir = value()?.into(),
            "--user-resources" => run.user_resources = Some(value()?.into()),
            "--window-title" => window_title = Some(value()?.to_string_lossy().into_owned()),
            "--app-id" => app_id = Some(value()?.to_string_lossy().into_owned()),
            "--wine-desktop" => wine_desktop = Some(value()?.to_string_lossy().into_owned()),
            "--hide-first-window" => hide_first_window = true,
            "--audio" => run.audio = true,
            "--user-runtime" => run.user_runtime = Some(value()?.into()),
            "--env" => {
                let pair = value()?;
                let (name, value) = pair
                    .to_str()
                    .and_then(|pair| pair.split_once('='))
                    .filter(|(name, _)| is_variable_name(name))
                    .ok_or("--env takes NAME=VALUE, NAME letters, digits and _")?;
                run.env.push((name.into(), value.into()));
            }
            "--fullscreen" => {
                fullscreen = Some(match value()?.to_str() {
                    Some("on-appear") => Fullscreen::OnAppear,
                    Some("after-appear") => Fullscreen::AfterAppear,
                    _ => return Err("--fullscreen is on-appear or after-appear".into()),
                })
            }
            "--session-bus" => {
                run.session_bus = match value()?.to_str() {
                    Some("user") => SessionBus::User,
                    Some("private") => SessionBus::Private,
                    _ => return Err("--session-bus is user or private".into()),
                }
            }
            "--display" => {
                run.display = match value()?.to_str() {
                    Some("wayland") => DisplayMode::Wayland,
                    Some("x11") => DisplayMode::X11,
                    Some("both") => DisplayMode::Both,
                    _ => return Err("--display is wayland, x11 or both".into()),
                }
            }
            "--width" => run.width = number(value()?)?,
            "--height" => run.height = number(value()?)?,
            "--bitrate" => run.bitrate = number(value()?)?,
            "--labwc" => run.labwc = value()?,
            "--encoder" => {
                let name = value()?.to_string_lossy().into_owned();
                run.encoder = match name.as_str() {
                    "auto" => None,
                    _ => Some(
                        EncoderKind::from_name(&name)
                            .ok_or_else(|| format!("unknown encoder {name}"))?,
                    ),
                }
            }
            "--capture" => {
                run.force_screencopy = match value()?.to_str() {
                    Some("auto") => false,
                    Some("screencopy") => true,
                    _ => return Err("--capture is auto or screencopy".into()),
                }
            }
            _ => return Err(format!("unknown option {flag}")),
        }
    }
    if window_title.is_some() || app_id.is_some() || wine_desktop.is_some() {
        run.rule = Some(WindowRule {
            title: window_title,
            app_id,
            fullscreen: fullscreen.unwrap_or(Fullscreen::OnAppear),
            hide_first_window,
            wine_desktop,
        });
    } else if fullscreen.is_some() || hide_first_window {
        return Err(
            "--fullscreen and --hide-first-window need --window-title, --app-id or --wine-desktop"
                .into(),
        );
    }
    if run.state_dir.as_os_str().is_empty() {
        return Err("--state-dir is required".into());
    }
    if run.command.is_empty() {
        return Err("a command to run is required after --".into());
    }
    if run.width == 0 || run.height == 0 {
        return Err("the display size must be positive".into());
    }
    Ok(Cli::Run(run))
}

fn main() -> ExitCode {
    let cli = match parse_args(std::env::args_os().skip(1).collect()) {
        Ok(cli) => cli,
        Err(message) => {
            eprintln!("{message}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match cli {
        Cli::Demux { h264 } => demux(h264),
        Cli::Watch {
            helper,
            labwc,
            runtime,
        } => {
            display::watch(helper, labwc, &runtime);
            ExitCode::SUCCESS
        }
        Cli::Probe => {
            init_gstreamer();
            match pick_encoder(None) {
                Some(kind) => {
                    println!("{}", serde_json::json!({ "encoder": kind.element() }));
                    ExitCode::SUCCESS
                }
                None => {
                    println!("{}", serde_json::json!({ "encoder": null }));
                    ExitCode::FAILURE
                }
            }
        }
        Cli::Run(args) => run(args),
    }
}

/// GStreamer's GL must never open a Wayland or X connection of its own: the helper's only
/// display connection is the one to the hidden labwc.
fn init_gstreamer() {
    unsafe {
        std::env::remove_var("WAYLAND_DISPLAY");
        std::env::remove_var("WAYLAND_SOCKET");
        std::env::remove_var("DISPLAY");
        std::env::set_var("GST_GL_WINDOW", "surfaceless");
        std::env::set_var("GST_GL_PLATFORM", "egl");
    }
    gst::init().expect("GStreamer failed to initialise");
}

fn pick_encoder(forced: Option<EncoderKind>) -> Option<EncoderKind> {
    match forced {
        Some(kind) => encoder::probe(kind).then_some(kind),
        None => encoder::pick_encoder(&ENCODER_ORDER, encoder::probe),
    }
}

struct Emitter {
    output: SharedOutput,
    closed: Arc<AtomicBool>,
}

impl Emitter {
    fn emit(&self, event: &Event) {
        let mut output = self.output.lock().unwrap();
        if control::write_event(&mut *output, event).is_err() {
            self.closed.store(true, Ordering::Relaxed);
        }
    }
}

fn run(args: RunArgs) -> ExitCode {
    let parent_env: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    // The parent of the private runtime directory, and where the person's sound server is unless
    // `--user-runtime` says otherwise.
    let user_runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    init_gstreamer();
    let emitter = Emitter {
        output: Arc::new(Mutex::new(Box::new(io::stdout()))),
        closed: Arc::new(AtomicBool::new(false)),
    };
    let fail = |message: String| {
        emitter.emit(&Event::Error { message });
        ExitCode::FAILURE
    };

    // Nothing is opened yet: the stream takes an encoder once a viewer shows it, fastest first,
    // so a hardware encoder busy now is tried again then. A forced one has nothing after it.
    let kinds = encoder::installed(match &args.encoder {
        Some(kind) => std::slice::from_ref(kind),
        None => &ENCODER_ORDER,
    });
    if kinds.is_empty() {
        return fail(match args.encoder {
            Some(kind) => format!("{} is not installed", kind.element()),
            None => {
                "no H.264 encoder installed (nvh264enc, vah264enc, x264enc or openh264enc)".into()
            }
        });
    }

    let runtime =
        match display::RuntimeDir::create(user_runtime.as_deref().map(|dir| dir.as_os_str())) {
            Ok(runtime) => runtime,
            Err(error) => return fail(format!("could not create a runtime directory: {error}")),
        };
    let paths = display::Paths::new(
        &args.state_dir,
        runtime.path(),
        args.user_resources.as_deref(),
    );
    if let Err(error) = paths.prepare(args.rule.as_ref()) {
        return fail(format!(
            "could not prepare {}: {error}",
            args.state_dir.display()
        ));
    }
    let labwc_env = display::labwc_env(parent_env.clone(), &paths, display::has_render_node());
    let labwc = match display::spawn_labwc(&args.labwc, &paths, labwc_env, &args.state_dir) {
        Ok(child) => child,
        Err(error) => return fail(format!("could not start labwc: {error}")),
    };
    let mut children = Children {
        labwc: pidfd(&labwc).ok(),
        blender: None,
        labwc_process: labwc,
        blender_process: None,
        bus_process: None,
    };
    if children.labwc.is_none() {
        let error = io::Error::last_os_error();
        children.shutdown();
        return fail(format!("pidfd_open: {error}"));
    }

    let socket = match display::wait_for_socket(&paths.runtime, &mut children.labwc_process) {
        Ok(socket) => socket,
        Err(error) => {
            children.shutdown();
            return fail(error.to_string());
        }
    };
    let x11 = if args.display.wants_x11() {
        let recorded = display::wait_for_x11_display(&paths.runtime, &mut children.labwc_process)
            .map(|x11| x11.filter(|x11| display::x11_answers(x11)));
        match recorded {
            Ok(Some(x11)) => Some(x11),
            Ok(None) if args.display == DisplayMode::X11 => {
                children.shutdown();
                return fail("XWayland did not start, so the X11 program has no display".into());
            }
            Ok(None) => {
                emitter.emit(&Event::Error {
                    message: "XWayland did not start; the program has Wayland only".into(),
                });
                None
            }
            Err(error) => {
                children.shutdown();
                return fail(error.to_string());
            }
        }
    } else {
        None
    };
    let audio = if args.audio {
        display::user_audio(args.user_runtime.as_deref().or(user_runtime.as_deref()))
    } else {
        Vec::new()
    };
    if args.audio && audio.is_empty() {
        emitter.emit(&Event::Error {
            message: "audio is on, but neither PipeWire's nor PulseAudio's socket is in the \
                      user's runtime directory; the program has no sound"
                .into(),
        });
    }
    // Its own bus or none: never the person's in its place.
    let session_bus = match args.session_bus {
        SessionBus::User => None,
        SessionBus::Private => match display::start_private_bus(
            "dbus-daemon".as_ref(),
            &paths.runtime,
            display::bus_env(parent_env.clone(), &paths),
        ) {
            Ok((daemon, address)) => {
                children.bus_process = Some(daemon);
                Some(address)
            }
            Err(error) => {
                children.shutdown();
                return fail(error.to_string());
            }
        },
    };
    let program_display = display::ProgramDisplay {
        wayland: (args.display != DisplayMode::X11).then_some(socket.as_path()),
        x11: x11.as_deref(),
        audio,
        // Only a Blender launch names its settings copy; another program never gets Blender's.
        user_resources: args
            .user_resources
            .is_some()
            .then_some(paths.user_resources.as_path()),
        session_bus: session_bus.as_deref(),
        wine_desktop: wine_desktop_of(&args),
    };
    // A profile's variables pass the same isolation as the user's; T3's own are set after them.
    let program_env = display::program_env(
        parent_env.into_iter().chain(args.env.iter().cloned()),
        &paths,
        program_display,
    );
    let result = session(
        args,
        kinds,
        &socket,
        program_env,
        x11.clone(),
        &emitter,
        &mut children,
    );
    children.shutdown();
    match result {
        Ok(code) => code,
        Err(message) => fail(message),
    }
}

struct Children {
    labwc_process: Child,
    blender_process: Option<Child>,
    /// The program's private session bus, stopped after the program.
    bus_process: Option<Child>,
    labwc: Option<OwnedFd>,
    blender: Option<OwnedFd>,
}

fn pidfd(child: &Child) -> io::Result<OwnedFd> {
    display::pidfd(child.id() as libc::pid_t).ok_or_else(io::Error::last_os_error)
}

impl Children {
    fn shutdown(&mut self) {
        if let Some(mut blender) = self.blender_process.take() {
            stop(&mut blender);
        }
        if let Some(mut bus) = self.bus_process.take() {
            stop(&mut bus);
        }
        stop(&mut self.labwc_process);
    }
}

fn stop(child: &mut Child) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    let deadline = Instant::now() + SHUTDOWN_GRACE;
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn exited(process: ChildProcess, child: &mut Child, output: Vec<String>) -> Event {
    use std::os::unix::process::ExitStatusExt;
    let status = child.wait().ok();
    Event::Exited {
        process,
        code: status.and_then(|status| status.code()),
        signal: status.and_then(|status| status.signal()),
        output,
    }
}

/// A program in a Wine desktop of its own, which reads the display's size from a file.
fn wine_desktop_of(args: &RunArgs) -> bool {
    args.rule
        .as_ref()
        .is_some_and(|rule| rule.wine_desktop.is_some())
}

fn session(
    args: RunArgs,
    kinds: Vec<EncoderKind>,
    socket: &std::path::Path,
    program_env: Vec<(OsString, OsString)>,
    x11_display: Option<String>,
    emitter: &Emitter,
    children: &mut Children,
) -> Result<ExitCode, String> {
    let stream = UnixStream::connect(socket)
        .map_err(|error| format!("could not connect to labwc: {error}"))?;
    let connection = Connection::from_socket(stream).map_err(|error| error.to_string())?;
    let (globals, mut queue) =
        registry_queue_init::<wayland::State>(&connection).map_err(|error| error.to_string())?;
    let qh = queue.handle();

    let error_output = Emitter {
        output: emitter.output.clone(),
        closed: emitter.closed.clone(),
    };
    let encoder = Encoder::new(
        &kinds,
        args.bitrate,
        emitter.output.clone(),
        emitter.closed.clone(),
        move |message| error_output.emit(&Event::Error { message }),
    )?;
    let frame_events = Emitter {
        output: emitter.output.clone(),
        closed: emitter.closed.clone(),
    };
    let options = wayland::Options {
        display_size: wine_desktop_of(&args).then(|| display::display_size_path(&args.state_dir)),
        rule: args.rule.clone(),
        force_screencopy: args.force_screencopy,
        events: Arc::new(move |event| frame_events.emit(&event)),
    };
    let mut state = wayland::State::new(&globals, &qh, encoder, options)?;
    queue
        .roundtrip(&mut state)
        .map_err(|error| error.to_string())?;

    let size = wayland::even_size(args.width, args.height).ok_or("invalid display size")?;
    state.resize(size.0, size.1, &qh);
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while state.output_size() != size {
        let left = deadline
            .checked_duration_since(Instant::now())
            .ok_or("labwc did not apply the display size")?;
        connection.flush().map_err(|error| error.to_string())?;
        if let Some(guard) = queue.prepare_read() {
            let mut readable = poll_fd(guard.connection_fd().as_raw_fd());
            if unsafe { libc::poll(&mut readable, 1, left.as_millis() as i32) } > 0 {
                match guard.read() {
                    Ok(_) => {}
                    Err(wayland_client::backend::WaylandError::Io(error))
                        if error.kind() == io::ErrorKind::WouldBlock => {}
                    Err(error) => return Err(format!("lost the hidden display: {error}")),
                }
            }
        }
        queue
            .dispatch_pending(&mut state)
            .map_err(|error| error.to_string())?;
        if let Some(Event::Error { message }) = state
            .events
            .iter()
            .find(|event| matches!(event, Event::Error { .. }))
        {
            return Err(message.clone());
        }
    }
    state.events.clear();

    let program = &args.command[0];
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let output = display::OutputTail::default();
    let blender =
        display::spawn_program(program, &args.command[1..], program_env, &cwd, &output)
            .map_err(|error| format!("could not start {}: {error}", program.to_string_lossy()))?;
    children.blender = Some(pidfd(&blender).map_err(|error| error.to_string())?);
    children.blender_process = Some(blender);

    let (width, height) = state.output_size();
    emitter.emit(&Event::Ready {
        capture: state.capture_backend(),
        target: state.capture_target(),
        encoder: state.encoder.kind.element().into(),
        width,
        height,
        cursor_tracking: state.cursor_tracking(),
        x11_display,
    });
    state.start(&qh);

    let (commands, wake) = read_commands().map_err(|error| error.to_string())?;
    // Detached, the helper outlives T3: Blender (which dies with it) finishes its quit copy.
    let mut detached = false;
    let mut input_open = true;
    loop {
        for event in state.events.drain(..) {
            emitter.emit(&event);
        }
        if emitter.closed.load(Ordering::Relaxed) && !detached {
            return Ok(ExitCode::SUCCESS);
        }
        connection.flush().map_err(|error| error.to_string())?;
        queue
            .dispatch_pending(&mut state)
            .map_err(|error| error.to_string())?;
        connection.flush().map_err(|error| error.to_string())?;

        let timeout = state
            .next_tick(Instant::now())
            .map(|left| left.as_millis().min(i32::MAX as u128) as i32);
        let guard = queue.prepare_read();
        let wayland_fd = guard
            .as_ref()
            .map(|guard| guard.connection_fd().as_raw_fd())
            .unwrap_or(-1);
        let mut fds = [
            poll_fd(wayland_fd),
            poll_fd(if input_open { wake.as_raw_fd() } else { -1 }),
            poll_fd(children.labwc.as_ref().map_or(-1, |fd| fd.as_raw_fd())),
            poll_fd(children.blender.as_ref().map_or(-1, |fd| fd.as_raw_fd())),
        ];
        let ready = unsafe {
            libc::poll(
                fds.as_mut_ptr(),
                fds.len() as libc::nfds_t,
                timeout.unwrap_or(-1),
            )
        };
        if ready < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return Err(io::Error::last_os_error().to_string());
        }
        if let Some(guard) = guard
            && fds[0].revents != 0
        {
            match guard.read() {
                Ok(_) => {}
                Err(wayland_client::backend::WaylandError::Io(error))
                    if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => {
                    if children.labwc_process.try_wait().ok().flatten().is_none() {
                        return Err(format!("lost the hidden display: {error}"));
                    }
                }
            }
        }
        queue
            .dispatch_pending(&mut state)
            .map_err(|error| error.to_string())?;
        state.flush_cursor();

        if fds[1].revents != 0 {
            drain(&wake);
        }
        while let Ok(line) = commands.try_recv() {
            let Some(line) = line else {
                if detached {
                    input_open = false;
                    break;
                }
                return Ok(ExitCode::SUCCESS);
            };
            if line.trim().is_empty() {
                continue;
            }
            match Command::parse(&line) {
                Ok(Command::Quit) if detached => {}
                Ok(Command::Quit) => return Ok(ExitCode::SUCCESS),
                Ok(Command::Detach) => {
                    detached = true;
                    state.handle(Command::Pause, &qh);
                }
                Ok(command) => state.handle(command, &qh),
                Err(message) => state.events.push(Event::Error {
                    message: format!("bad command: {message}"),
                }),
            }
        }
        state.tick(Instant::now(), &qh);

        if fds[3].revents != 0 {
            children.blender = None;
            let program = children.blender_process.as_mut().unwrap();
            let _ = program.wait();
            let event = exited(ChildProcess::Blender, program, output.drained(OUTPUT_DRAIN));
            children.blender_process = None;
            flush_events(&mut state, emitter);
            emitter.emit(&event);
            return Ok(ExitCode::SUCCESS);
        }
        if fds[2].revents != 0 {
            children.labwc = None;
            let event = exited(ChildProcess::Labwc, &mut children.labwc_process, Vec::new());
            flush_events(&mut state, emitter);
            emitter.emit(&event);
            return Ok(ExitCode::FAILURE);
        }
    }
}

fn flush_events(state: &mut wayland::State, emitter: &Emitter) {
    for event in state.events.drain(..) {
        emitter.emit(&event);
    }
}

fn poll_fd(fd: RawFd) -> libc::pollfd {
    libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    }
}

/// Lines from stdin on a thread, with a pipe that wakes the poll loop. `None` is end of input.
fn read_commands() -> io::Result<(mpsc::Receiver<Option<String>>, OwnedFd)> {
    let mut pipe = [0; 2];
    if unsafe { libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC | libc::O_NONBLOCK) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let (read, write) = unsafe { (OwnedFd::from_raw_fd(pipe[0]), OwnedFd::from_raw_fd(pipe[1])) };
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let wake = || unsafe { libc::write(write.as_raw_fd(), b"x".as_ptr().cast(), 1) };
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if sender.send(Some(line)).is_err() {
                return;
            }
            wake();
        }
        let _ = sender.send(None);
        wake();
    });
    Ok((receiver, read))
}

fn drain(fd: &OwnedFd) {
    let mut buffer = [0u8; 256];
    while unsafe { libc::read(fd.as_raw_fd(), buffer.as_mut_ptr().cast(), buffer.len()) } > 0 {}
}

fn demux(h264: Option<PathBuf>) -> ExitCode {
    let mut file = match h264.map(std::fs::File::create).transpose() {
        Ok(file) => file,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::FAILURE;
        }
    };
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    loop {
        match control::read_packet(&mut input) {
            Ok(None) => return ExitCode::SUCCESS,
            Ok(Some(control::Packet::Event(event))) => {
                let _ = writeln!(out, "{event}");
            }
            Ok(Some(control::Packet::Video {
                key,
                settle,
                pts_us,
                access_unit,
            })) => {
                if let Some(file) = file.as_mut() {
                    let _ = file.write_all(&access_unit);
                }
                let line = serde_json::json!({"type": "video", "key": key, "settle": settle, "ptsUs": pts_us, "bytes": access_unit.len()});
                let _ = writeln!(out, "{line}");
            }
            Err(error) => {
                eprintln!("{error}");
                return ExitCode::FAILURE;
            }
        }
        let _ = out.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_a_run() {
        let cli = parse_args(args(&[
            "--state-dir",
            "/s",
            "--window-title",
            "3D Viewport",
            "--hide-first-window",
            "--width",
            "800",
            "--height",
            "600",
            "--encoder",
            "x264enc",
            "--bitrate",
            "4000",
            "--capture",
            "screencopy",
            "--",
            "blender",
            "--factory-startup",
            "--",
            "--extra",
        ]))
        .unwrap();
        assert_eq!(
            cli,
            Cli::Run(RunArgs {
                state_dir: "/s".into(),
                user_resources: None,
                rule: Some(WindowRule {
                    title: Some("3D Viewport".into()),
                    app_id: None,
                    fullscreen: Fullscreen::OnAppear,
                    hide_first_window: true,
                    wine_desktop: None,
                }),
                display: DisplayMode::Wayland,
                audio: false,
                user_runtime: None,
                width: 800,
                height: 600,
                encoder: Some(EncoderKind::X264),
                bitrate: 4000,
                force_screencopy: true,
                labwc: "labwc".into(),
                env: Vec::new(),
                session_bus: SessionBus::User,
                command: args(&["blender", "--factory-startup", "--", "--extra"]),
            })
        );
    }

    #[test]
    fn defaults_to_auto_encoder_and_720p() {
        let Cli::Run(run) = parse_args(args(&["--state-dir", "/s", "--", "blender"])).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            (run.width, run.height, run.encoder, run.force_screencopy),
            (1280, 720, None, false)
        );
        assert_eq!(
            (run.rule, run.display, run.audio),
            (None, DisplayMode::Wayland, false),
            "the whole display, Wayland only, no audio"
        );
    }

    #[test]
    fn parses_an_x11_program_with_audio_and_its_window_rule() {
        let Cli::Run(run) = parse_args(args(&[
            "--state-dir",
            "/s",
            "--app-id",
            "steam_proton",
            "--window-title",
            "TouchDesigner 2025",
            "--fullscreen",
            "after-appear",
            "--display",
            "x11",
            "--audio",
            "--user-runtime",
            "/run/user/1000",
            "--",
            "touchdesigner",
        ]))
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            run.rule,
            Some(WindowRule {
                title: Some("TouchDesigner 2025".into()),
                app_id: Some("steam_proton".into()),
                fullscreen: Fullscreen::AfterAppear,
                hide_first_window: false,
                wine_desktop: None,
            })
        );
        assert_eq!((run.display, run.audio), (DisplayMode::X11, true));
        assert_eq!(run.user_runtime, Some(PathBuf::from("/run/user/1000")));
        let Cli::Run(app_id_only) =
            parse_args(args(&["--state-dir", "/s", "--app-id", "x", "--", "p"])).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            app_id_only.rule.map(|rule| (rule.title, rule.fullscreen)),
            Some((None, Fullscreen::OnAppear))
        );
        let Cli::Run(desktop) = parse_args(args(&[
            "--state-dir",
            "/s",
            "--wine-desktop",
            "t3-1a2b",
            "--fullscreen",
            "after-appear",
            "--",
            "wine",
        ]))
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            desktop
                .rule
                .map(|rule| (rule.title, rule.wine_desktop, rule.fullscreen)),
            Some((None, Some("t3-1a2b".into()), Fullscreen::AfterAppear))
        );
        for display in ["wayland", "both"] {
            assert!(
                parse_args(args(&[
                    "--state-dir",
                    "/s",
                    "--display",
                    display,
                    "--",
                    "p"
                ]))
                .is_ok()
            );
        }
    }

    #[test]
    fn parses_a_profiles_variables_for_the_program() {
        let Cli::Run(run) = parse_args(args(&[
            "--state-dir",
            "/s",
            "--env",
            "FAKE_HOME=/opt/fake=1",
            "--env",
            "EMPTY=",
            "--",
            "p",
        ]))
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            run.env,
            vec![
                ("FAKE_HOME".into(), "/opt/fake=1".into()),
                ("EMPTY".into(), "".into())
            ]
        );
        for bad in [
            "NOVALUE",
            "=x",
            "1ABC=x",
            "A-B=x",
            "A B=x",
            "\u{e9}T\u{e9}=x",
        ] {
            assert!(parse_args(args(&["--state-dir", "/s", "--env", bad, "--", "p"])).is_err());
        }
    }

    #[test]
    fn parses_which_session_bus_the_program_gets() {
        let bus = |rest: &[&str]| match parse_args(args(
            &[&["--state-dir", "/s"][..], rest, &["--", "p"][..]].concat(),
        )) {
            Ok(Cli::Run(run)) => Ok(run.session_bus),
            Ok(_) => panic!(),
            Err(error) => Err(error),
        };
        assert_eq!(bus(&[]), Ok(SessionBus::User));
        assert_eq!(bus(&["--session-bus", "user"]), Ok(SessionBus::User));
        assert_eq!(bus(&["--session-bus", "private"]), Ok(SessionBus::Private));
        assert!(bus(&["--session-bus", "system"]).is_err());
    }

    #[test]
    fn parses_subcommands() {
        assert_eq!(parse_args(args(&["probe"])), Ok(Cli::Probe));
        assert_eq!(
            parse_args(args(&["watch", "42", "43", "/run/t3"])),
            Ok(Cli::Watch {
                helper: 42,
                labwc: 43,
                runtime: "/run/t3".into()
            })
        );
        assert!(parse_args(args(&["watch", "42"])).is_err());
        assert_eq!(parse_args(args(&["demux"])), Ok(Cli::Demux { h264: None }));
        assert_eq!(
            parse_args(args(&["demux", "--h264", "out.h264"])),
            Ok(Cli::Demux {
                h264: Some("out.h264".into())
            })
        );
    }

    #[test]
    fn rejects_bad_arguments() {
        for bad in [
            vec![],
            vec!["--", "blender"],
            vec!["--state-dir", "/s"],
            vec!["--state-dir", "/s", "--width", "wide", "--", "blender"],
            vec!["--state-dir", "/s", "--width", "0", "--", "blender"],
            vec!["--state-dir", "/s", "--encoder", "ffmpeg", "--", "blender"],
            vec!["--state-dir", "/s", "--bogus", "--", "blender"],
            vec!["--state-dir", "/s", "--display", "x12", "--", "p"],
            vec![
                "--state-dir",
                "/s",
                "--window-title",
                "t",
                "--fullscreen",
                "now",
                "--",
                "p",
            ],
            vec!["--state-dir", "/s", "--hide-first-window", "--", "p"],
            vec!["--state-dir", "/s", "--fullscreen", "on-appear", "--", "p"],
            vec!["--state-dir"],
        ] {
            assert!(parse_args(args(&bad)).is_err(), "{bad:?}");
        }
    }
}
