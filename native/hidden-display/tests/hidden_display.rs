//! Runs the helper on a real headless labwc with the pixman renderer and x264, so no GPU is
//! needed, against the GPU-free test client in `examples/test_client.rs`.

mod support;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::h264;

const TITLE: &str = "t3-test-window";
/// Guards against hangs only; every wait below ends on the event it is waiting for.
const HANG_GUARD: Duration = Duration::from_secs(20);
/// Settle frames go out 150 and 300 ms after the last change.
const QUIET: Duration = Duration::from_millis(700);
/// How long the display must stay silent to count as idle.
const IDLE: Duration = Duration::from_millis(1000);

#[derive(Debug, Clone)]
enum Packet {
    Event(Value),
    Video { key: bool, access_unit: Vec<u8> },
}

fn read_packet(input: &mut impl Read) -> Option<Packet> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length).ok()?;
    let mut body = vec![0u8; u32::from_be_bytes(length) as usize];
    input.read_exact(&mut body).ok()?;
    match body[0] {
        1 => Some(Packet::Event(
            serde_json::from_slice(&body[1..]).expect("event JSON"),
        )),
        2 => {
            let semu = &body[1..];
            assert_eq!(&semu[0..4], b"SEMU");
            Some(Packet::Video {
                key: semu[5] & 1 == 1,
                access_unit: semu[16..].to_vec(),
            })
        }
        kind => panic!("unknown packet kind {kind}"),
    }
}

fn which(program: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|paths| std::env::split_paths(&paths).any(|dir| dir.join(program).is_file()))
}

fn has_x264() -> bool {
    gstreamer::init().is_ok() && gstreamer::ElementFactory::find("x264enc").is_some()
}

fn test_client() -> PathBuf {
    // `cargo test` builds examples into `examples/` beside the binary it tests.
    let helper = PathBuf::from(env!("CARGO_BIN_EXE_t3-hidden-display"));
    helper
        .parent()
        .unwrap()
        .join("examples")
        .join("test_client")
}

struct Helper {
    child: Child,
    stdin: ChildStdin,
    packets: Receiver<Packet>,
    log: Receiver<String>,
    seen: Vec<Packet>,
    mark: usize,
    _state: tempfile::TempDir,
}

/// Blender's rule: the window titled `TITLE` fills the display as it maps, and the program's first
/// window ("main") stays hidden.
const BLENDER_RULE: &[&str] = &["--window-title", TITLE, "--hide-first-window"];

impl Helper {
    fn start(capture: &str) -> Helper {
        Helper::start_with(capture, "x264enc", false)
    }

    /// `gpu` leaves labwc on its GPU renderer, so NVENC captures into DMABufs.
    fn start_with(capture: &str, encoder: &str, gpu: bool) -> Helper {
        Helper::start_with_rule(capture, encoder, gpu, BLENDER_RULE)
    }

    fn start_with_rule(capture: &str, encoder: &str, gpu: bool, rule: &[&str]) -> Helper {
        Helper::start_client(capture, encoder, gpu, rule, &[])
    }

    /// `client_args` follow the test client's title and log path. Shown at once, as a pane on
    /// screen shows it: the helper starts paused until told to resume.
    fn start_client(
        capture: &str,
        encoder: &str,
        gpu: bool,
        rule: &[&str],
        client_args: &[&str],
    ) -> Helper {
        let mut helper = Helper::launch(capture, encoder, gpu, rule, client_args);
        helper.send(json!({"type": "resume"}));
        helper
    }

    fn launch(
        capture: &str,
        encoder: &str,
        gpu: bool,
        rule: &[&str],
        client_args: &[&str],
    ) -> Helper {
        let state = tempfile::tempdir().unwrap();
        // Deeper than a Unix socket path may be, as T3's real state directories can be.
        let state_dir = state.path().join("a-state-directory-nested-deep".repeat(4));
        std::fs::create_dir(&state_dir).unwrap();
        let log_path = state_dir.join("client.log");
        let fifo = std::ffi::CString::new(log_path.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);

        let mut command = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"));
        command
            .args(["--state-dir", state_dir.to_str().unwrap()])
            .args(rule)
            .args([
                "--width",
                "640",
                "--height",
                "480",
                "--encoder",
                encoder,
                "--capture",
                capture,
                "--",
            ])
            .arg(test_client())
            .args([TITLE, log_path.to_str().unwrap()])
            .args(client_args)
            .env("T3CODE_THREAD_ID", "must-not-leak")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if !gpu {
            command.env("WLR_RENDERER", "pixman");
        }
        let mut child = command.spawn().expect("start the helper");
        let stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let (packet_sender, packets) = channel();
        std::thread::spawn(move || {
            while let Some(packet) = read_packet(&mut stdout) {
                if packet_sender.send(packet).is_err() {
                    break;
                }
            }
        });
        let (log_sender, log) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(std::fs::File::open(&log_path).unwrap()).lines() {
                let Ok(line) = line else { break };
                if log_sender.send(line).is_err() {
                    break;
                }
            }
        });
        Helper {
            child,
            stdin,
            packets,
            log,
            seen: Vec::new(),
            mark: 0,
            _state: state,
        }
    }

    fn send(&mut self, command: Value) {
        writeln!(self.stdin, "{command}").unwrap();
        self.stdin.flush().unwrap();
    }

    fn receive(&mut self, timeout: Duration) -> Option<Packet> {
        match self.packets.recv_timeout(timeout) {
            Ok(packet) => {
                if let Packet::Event(event) = &packet {
                    assert_ne!(event["type"], "error", "helper error: {event}");
                }
                self.seen.push(packet.clone());
                Some(packet)
            }
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => panic!("the helper closed its output"),
        }
    }

    /// Starts a new step: later waits only look at packets from here on.
    fn mark(&mut self) {
        self.mark = self.seen.len();
    }

    fn wait(&mut self, what: &str, matches: impl Fn(&Packet) -> bool) -> Packet {
        let index = self.wait_index(what, matches);
        self.seen[index].clone()
    }

    fn wait_index(&mut self, what: &str, matches: impl Fn(&Packet) -> bool) -> usize {
        let deadline = Instant::now() + HANG_GUARD;
        let mut checked = self.mark;
        loop {
            if let Some(offset) = self.seen[checked..].iter().position(&matches) {
                return checked + offset;
            }
            checked = self.seen.len();
            let left = deadline
                .checked_duration_since(Instant::now())
                .unwrap_or_else(|| panic!("never saw {what}"));
            self.receive(left);
        }
    }

    fn event(&mut self, kind: &str) -> Value {
        match self.wait(
            kind,
            |packet| matches!(packet, Packet::Event(event) if event["type"] == kind),
        ) {
            Packet::Event(event) => event,
            Packet::Video { .. } => unreachable!(),
        }
    }

    fn video(&mut self) -> (bool, Vec<u8>) {
        match self.wait("a video packet", |packet| {
            matches!(packet, Packet::Video { .. })
        }) {
            Packet::Video { key, access_unit } => (key, access_unit),
            Packet::Event(_) => unreachable!(),
        }
    }

    /// Waits for frames of this size; later waits look only after it.
    fn frame_size(&mut self, width: u64, height: u64) {
        let index = self.wait_index(&format!("frameSize {width}x{height}"), |packet| {
            matches!(packet, Packet::Event(event) if event["type"] == "frameSize"
                && event["width"] == width && event["height"] == height)
        });
        self.mark = index + 1;
    }

    fn videos_since_mark(&self) -> usize {
        self.seen[self.mark..]
            .iter()
            .filter(|packet| matches!(packet, Packet::Video { .. }))
            .count()
    }

    /// Reads until nothing has arrived for `QUIET`, i.e. motion and its settle frames are over.
    fn quiet(&mut self) {
        let deadline = Instant::now() + HANG_GUARD;
        while self.receive(QUIET).is_some() {
            assert!(Instant::now() < deadline, "the display never went quiet");
        }
    }

    fn assert_idle(&mut self, why: &str) {
        let before = self.seen.len();
        let until = Instant::now() + IDLE;
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            if self.receive(left).is_none() {
                break;
            }
        }
        let frames = self.seen[before..]
            .iter()
            .filter(|packet| matches!(packet, Packet::Video { .. }))
            .count();
        assert_eq!(frames, 0, "{why}");
    }

    fn client_logs(&mut self, expected: &str) {
        self.client_logs_any(&[expected]);
    }

    fn client_logs_any(&mut self, expected: &[&str]) {
        let deadline = Instant::now() + HANG_GUARD;
        loop {
            let left = deadline
                .checked_duration_since(Instant::now())
                .unwrap_or_else(|| panic!("client never logged {expected:?}"));
            match self.log.recv_timeout(left) {
                Ok(line) if expected.contains(&line.as_str()) => return,
                Ok(_) => {}
                Err(_) => panic!("client never logged {expected:?}"),
            }
        }
    }

    fn key(&mut self, code: u32, pressed: bool) {
        self.send(json!({"type": "key", "code": code, "pressed": pressed}));
    }
}

/// Every access unit is 4:2:0 H.264 without B-frames.
fn assert_stream_shape(packets: &[Packet]) {
    let mut sps_seen = 0;
    for packet in packets {
        let Packet::Video { access_unit, .. } = packet else {
            continue;
        };
        for nal in h264::nal_units(access_unit) {
            match h264::nal_type(nal) {
                7 => {
                    sps_seen += 1;
                    assert_eq!(h264::sps_profile_and_chroma(nal).1, 1, "4:2:0 chroma");
                }
                1 | 5 => assert_ne!(h264::slice_type(nal), 1, "no B slices"),
                _ => {}
            }
        }
    }
    assert!(sps_seen > 0);
}

fn skip_without_labwc_and_x264() -> bool {
    let missing = !which("labwc") || !has_x264();
    if missing {
        eprintln!("skipping: needs labwc and GStreamer's x264enc on this machine");
    }
    missing
}

fn exercise(capture: &str) {
    let mut helper = Helper::start(capture);
    let ready = helper.event("ready");
    assert_eq!(ready["encoder"], "x264enc");
    assert_eq!(
        (ready["width"].as_u64(), ready["height"].as_u64()),
        (Some(640), Some(480))
    );
    let ext = ready["capture"] == "extImageCopyCapture";
    if capture == "screencopy" {
        assert_eq!(ready["capture"], "wlrScreencopy");
    }
    assert_eq!(ready["cursorTracking"], json!(ext));
    // Either backend follows the window: the display streams only once it fills it and the
    // client's first window (Blender's main window) is minimized.
    assert_eq!(ready["target"], "window");
    let captured = helper.wait_index(
        "windowCaptured",
        |packet| matches!(packet, Packet::Event(event) if event["type"] == "windowCaptured"),
    );
    let Packet::Event(event) = &helper.seen[captured] else {
        unreachable!()
    };
    assert!(event["title"].as_str().unwrap().contains(TITLE));

    let (key, _) = helper.video();
    let first_video = helper
        .seen
        .iter()
        .position(|packet| matches!(packet, Packet::Video { .. }))
        .unwrap();
    assert!(
        first_video > captured,
        "nothing streams before the window is up"
    );
    assert!(key, "the stream starts with a keyframe");
    // The client maps at 320x240; labwc's window rule then makes it fullscreen.
    helper.frame_size(640, 480);
    helper.quiet();
    helper.assert_idle("no frames while nothing changes");

    // Absolute motion reaches the window, and moving the pointer alone paints nothing.
    helper.send(json!({"type": "pointerPosition", "x": 100, "y": 120}));
    // The pointer may already be over the fullscreen window, so this is an enter or a motion.
    helper.client_logs_any(&["enter 100 120", "motion 100 120"]);
    helper.send(json!({"type": "pointerPosition", "x": 200, "y": 220}));
    helper.client_logs("motion 200 220");
    if ext {
        helper.assert_idle("the cursor is not painted into frames");
    } else {
        // wlroots before 0.18 composites its software cursor into screencopy frames.
        helper.quiet();
    }

    // A grab: the client hides its cursor and locks the pointer, as Blender does.
    helper.mark();
    helper.send(json!({"type": "pointerButton", "button": 272, "pressed": true}));
    helper.client_logs("button 272 1");
    helper.client_logs("locked");
    helper.video();
    if ext {
        helper.event("cursorLeave");
    }
    helper.send(json!({"type": "pointerMotion", "dx": 30, "dy": -10}));
    helper.client_logs("relative 30 -10");
    helper.mark();
    helper.send(json!({"type": "pointerButton", "button": 272, "pressed": false}));
    helper.client_logs("button 272 0");
    if ext {
        let enter = helper.event("cursorEnter");
        assert_eq!(
            (enter["x"].as_i64(), enter["y"].as_i64()),
            (Some(200), Some(220)),
            "where the grab left it"
        );
    }

    helper.send(json!({"type": "pointerAxis", "axis": "vertical", "value": 15, "discrete": 1, "source": "wheel"}));
    helper.client_logs("axis VerticalScroll 15");

    // Keys use the requested layout, with modifiers the helper derives itself.
    helper.send(json!({"type": "keymap", "layout": "gb"}));
    helper.key(43, true);
    helper.client_logs("key 43 1 numbersign");
    helper.key(43, false);
    helper.key(42, true);
    helper.key(30, true);
    helper.client_logs("key 30 1 A");
    helper.key(30, false);
    helper.key(42, false);

    helper.quiet();
    helper.mark();
    helper.send(json!({"type": "keyframe"}));
    assert!(helper.video().0, "a keyframe on request, even while idle");

    helper.send(json!({"type": "bitrate", "kbps": 2000}));
    helper.quiet();
    helper.mark();
    helper.send(json!({"type": "pause"}));
    helper.key(30, true);
    helper.client_logs("key 30 1 a");
    helper.key(30, false);
    helper.assert_idle("nothing is captured while paused");
    assert_eq!(helper.videos_since_mark(), 0);
    helper.send(json!({"type": "resume"}));
    assert!(helper.video().0, "resuming starts with a keyframe");

    helper.quiet();
    helper.mark();
    // 4:2:0 needs even sizes, so an odd request takes effect one pixel smaller.
    helper.send(json!({"type": "resize", "width": 801, "height": 601}));
    let resized = helper.event("resized");
    assert_eq!(
        (resized["width"].as_u64(), resized["height"].as_u64()),
        (Some(800), Some(600))
    );
    helper.client_logs("draw 800x600");
    helper.frame_size(800, 600);
    assert!(
        helper.video().0,
        "the first frame at a new size is a keyframe"
    );

    assert_stream_shape(&helper.seen);

    helper.send(json!({"type": "quit"}));
    let status = helper.child.wait().unwrap();
    assert!(status.success(), "{status}");
}

#[test]
fn streams_a_window_from_headless_labwc() {
    if skip_without_labwc_and_x264() {
        return;
    }
    exercise("auto");
}

#[test]
fn falls_back_to_wlr_screencopy() {
    if skip_without_labwc_and_x264() {
        return;
    }
    exercise("screencopy");
}

#[test]
fn reports_when_the_program_exits_with_its_last_lines() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let state = tempfile::Builder::new()
        .prefix("t3hd")
        .tempdir_in("/tmp")
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"))
        .args([
            "--state-dir",
            state.path().to_str().unwrap(),
            "--encoder",
            "x264enc",
            "--",
        ])
        .args([
            "sh",
            "-c",
            // Why a start failed is in the program's last lines, on stdout or stderr. The two
            // are read apart, so only each stream's own order holds; together they fit the tail.
            "test -z \"$T3CODE_THREAD_ID\" && test \"$TMPDIR\" = \"$0\" && \
             { echo starting; for i in 1 2 3 4 5; do echo \"line $i\" >&2; done; exit 7; }",
        ])
        .arg(state.path().join("tmp"))
        .env("WLR_RENDERER", "pixman")
        .env("T3CODE_THREAD_ID", "must-not-leak")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    // Held open so the helper stops because the program exited, not because input ended.
    let _stdin = child.stdin.take().unwrap();
    let mut stream = child.stdout.take().unwrap();
    let mut events = Vec::new();
    while let Some(packet) = read_packet(&mut stream) {
        if let Packet::Event(event) = packet {
            events.push(event);
        }
    }
    assert!(child.wait().unwrap().success());
    let mut exited = events.last().cloned().expect("an exited event");
    let output: Vec<String> = serde_json::from_value(exited["output"].take()).unwrap();
    assert_eq!(
        exited,
        json!({"type": "exited", "process": "blender", "code": 7, "signal": null, "output": null}),
        "{events:?}"
    );
    let stderr: Vec<&str> = output
        .iter()
        .map(String::as_str)
        .filter(|line| line.starts_with("line "))
        .collect();
    assert_eq!(
        stderr,
        ["line 1", "line 2", "line 3", "line 4", "line 5"],
        "{output:?}"
    );
    assert!(output.iter().any(|line| line == "starting"), "{output:?}");
    assert_eq!(output.len(), 6, "{output:?}");
}

/// The program's exit code under `--session-bus`, where it exits 7 only if its bus is what that
/// mode promises: a bus of its own it can talk to, or the person's own.
fn session_bus_exit(mode: &str, check: &str) -> Option<i64> {
    let state = tempfile::Builder::new()
        .prefix("t3hd")
        .tempdir_in("/tmp")
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"))
        .args(["--state-dir", state.path().to_str().unwrap()])
        .args([
            "--session-bus",
            mode,
            "--encoder",
            "x264enc",
            "--",
            "sh",
            "-c",
            check,
        ])
        .env("WLR_RENDERER", "pixman")
        .env(
            "DBUS_SESSION_BUS_ADDRESS",
            "unix:path=/nonexistent/users-own-bus",
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let _stdin = child.stdin.take().unwrap();
    let mut stream = child.stdout.take().unwrap();
    let mut events = Vec::new();
    while let Some(packet) = read_packet(&mut stream) {
        if let Packet::Event(event) = packet {
            events.push(event);
        }
    }
    let _ = child.wait();
    events
        .iter()
        .rev()
        .find(|event| event["type"] == "exited")
        .and_then(|event| event["code"].as_i64())
}

#[test]
fn a_private_session_bus_is_the_programs_own_for_its_life() {
    if skip_without_labwc_and_x264() || !which("dbus-daemon") || !which("dbus-send") {
        return;
    }
    let private = "test \"$DBUS_SESSION_BUS_ADDRESS\" != unix:path=/nonexistent/users-own-bus \
        && dbus-send --session --print-reply --dest=org.freedesktop.DBus \
           /org/freedesktop/DBus org.freedesktop.DBus.ListNames >/dev/null && exit 7";
    assert_eq!(session_bus_exit("private", private), Some(7));
    let user =
        "test \"$DBUS_SESSION_BUS_ADDRESS\" = unix:path=/nonexistent/users-own-bus && exit 7";
    assert_eq!(session_bus_exit("user", user), Some(7));
}

/// labwc usually has `cap_sys_nice`, which clears a parent-death signal, so it must still go
/// away when the helper is killed outright.
#[test]
fn labwc_exits_when_the_helper_is_killed() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start("auto");
    helper.event("ready");
    let pid = helper.child.id();
    let children = std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children")).unwrap();
    let labwc = children
        .split_whitespace()
        .find(|child| {
            std::fs::read_to_string(format!("/proc/{child}/comm"))
                .is_ok_and(|comm| comm.trim() == "labwc")
        })
        .expect("labwc is a child of the helper")
        .parse::<libc::pid_t>()
        .unwrap();
    let pidfd = unsafe { libc::syscall(libc::SYS_pidfd_open, labwc, 0) } as i32;
    assert!(pidfd >= 0);

    helper.child.kill().unwrap();
    helper.child.wait().unwrap();
    let mut exited = libc::pollfd {
        fd: pidfd,
        events: libc::POLLIN,
        revents: 0,
    };
    let ready = unsafe { libc::poll(&mut exited, 1, HANG_GUARD.as_millis() as i32) };
    unsafe { libc::close(pidfd) };
    assert_eq!(ready, 1, "labwc outlived the helper");
}

/// Resizing reallocates the DMABuf capture buffers; quitting afterwards must still be clean.
#[test]
fn quits_cleanly_after_a_resize_on_nvenc() {
    if skip_without_labwc_and_x264() {
        return;
    }
    if !std::path::Path::new("/dev/dri").exists()
        || gstreamer::ElementFactory::find("nvh264enc").is_none()
    {
        eprintln!("skipping: needs an NVIDIA GPU with nvh264enc");
        return;
    }
    let mut helper = Helper::start_with("auto", "nvh264enc", true);
    helper.event("ready");
    helper.frame_size(640, 480);
    helper.send(json!({"type": "resize", "width": 800, "height": 600}));
    helper.frame_size(800, 600);
    helper.video();
    helper.send(json!({"type": "quit"}));
    let status = helper.child.wait().unwrap();
    assert!(status.success(), "{status}");
}

/// Blender opens other windows (render view, file browser, Preferences) in front of the one the
/// stream follows; they reach the stream, and their changes do, though the window under them is
/// unchanged.
fn stream_windows_in_front(capture: &str) {
    let mut helper = Helper::start(capture);
    helper.event("ready");
    helper.event("windowCaptured");
    helper.frame_size(640, 480);
    helper.quiet();
    helper.mark();
    // F10: the test client opens a window in front, leaving its own unpainted; F11 repaints
    // only the window in front.
    helper.key(68, true);
    helper.key(68, false);
    helper.client_logs("key 68 1 F10");
    helper.quiet();
    helper.mark();
    helper.key(87, true);
    helper.client_logs("repainted");
    helper.video();
    helper.key(87, false);
    helper.send(json!({"type": "quit"}));
    let status = helper.child.wait().unwrap();
    assert!(status.success(), "{status}");
}

#[test]
fn streams_windows_in_front_of_its_window() {
    if skip_without_labwc_and_x264() {
        return;
    }
    stream_windows_in_front("auto");
}

#[test]
fn streams_windows_in_front_of_its_window_on_wlr_screencopy() {
    if skip_without_labwc_and_x264() {
        return;
    }
    stream_windows_in_front("screencopy");
}

/// Blender replaces its windows when it loads a file, and one it restores may map fullscreen
/// already; the stream goes on, filling the display at every size, with no error.
fn survive_a_replaced_window(mut helper: Helper) {
    helper.event("ready");
    helper.frame_size(640, 480);
    helper.video();
    helper.mark();
    // F9: the test client replaces its window, which labwc then takes out of fullscreen.
    helper.key(67, true);
    helper.key(67, false);
    helper.client_logs("replaced");
    helper.event("windowCaptured");
    helper.mark();
    helper.video();
    // Still streaming, and still filling the display as the pane's size changes: a window that
    // maps fullscreen must not be toggled out of it.
    helper.send(json!({"type": "resize", "width": 800, "height": 600}));
    helper.frame_size(800, 600);
    helper.video();
    helper.send(json!({"type": "quit"}));
    let status = helper.child.wait().unwrap();
    assert!(status.success(), "{status}");
}

#[test]
fn streams_on_when_its_window_is_replaced() {
    if skip_without_labwc_and_x264() {
        return;
    }
    survive_a_replaced_window(Helper::start("auto"));
}

#[test]
fn streams_on_when_its_window_is_replaced_on_nvenc() {
    if skip_without_labwc_and_x264() {
        return;
    }
    if !std::path::Path::new("/dev/dri").exists()
        || gstreamer::ElementFactory::find("nvh264enc").is_none()
    {
        eprintln!("skipping: needs an NVIDIA GPU with nvh264enc");
        return;
    }
    survive_a_replaced_window(Helper::start_with("auto", "nvh264enc", true));
}

fn frame_path(helper: &Helper, name: &str) -> PathBuf {
    helper._state.path().join(name)
}

/// Reads a PNG as RGB rows.
fn read_png(path: &std::path::Path) -> (u32, u32, Vec<u8>) {
    let decoder = png::Decoder::new(std::io::BufReader::new(std::fs::File::open(path).unwrap()));
    let mut reader = decoder.read_info().unwrap();
    let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
    let info = reader.next_frame(&mut pixels).unwrap();
    assert_eq!(info.color_type, png::ColorType::Rgb);
    pixels.truncate(info.buffer_size());
    (info.width, info.height, pixels)
}

fn pixel(png: &(u32, u32, Vec<u8>), x: u32, y: u32) -> [u8; 3] {
    let at = ((y * png.0 + x) * 3) as usize;
    png.2[at..at + 3].try_into().unwrap()
}

/// The test client's window under test once fullscreen: it takes its next colour (0x802040) at
/// every new size.
const TEST_WINDOW_RGB: [u8; 3] = [0x80, 0x20, 0x40];
/// ... and at the size after that.
const RESIZED_RGB: [u8; 3] = [0x40, 0x80, 0x20];

impl Helper {
    fn capture_frame(&mut self, name: &str) -> (u32, u32, Vec<u8>) {
        let path = frame_path(self, name);
        // Only an answer to this request, not an earlier one for the same path.
        let mark = std::mem::replace(&mut self.mark, self.seen.len());
        self.send(json!({"type": "captureFrame", "path": path}));
        let event = self.wait(
            "frameCaptured",
            |packet| matches!(packet, Packet::Event(event) if event["path"] == json!(path)),
        );
        self.mark = mark;
        let Packet::Event(event) = event else {
            unreachable!()
        };
        assert_eq!(event["type"], "frameCaptured", "{event}");
        let png = read_png(&path);
        assert_eq!(
            (Some(png.0 as u64), Some(png.1 as u64)),
            (event["width"].as_u64(), event["height"].as_u64())
        );
        png
    }
}

/// Nobody watches a program as it starts: no capture runs and no encoder session is held, so a
/// hardware encoder busy at launch is tried again once a viewer shows the stream.
#[test]
fn starts_paused_with_no_encoder_until_a_viewer_shows_it() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::launch("auto", "auto", false, BLENDER_RULE, &[]);
    let ready = helper.event("ready");
    // It names the first choice it will try, but holds no session and streams nothing.
    assert!(ready["encoder"].is_string());
    helper.mark();
    helper.assert_idle("nothing is captured or encoded before a viewer shows it");
    assert_eq!(helper.videos_since_mark(), 0);
    helper.send(json!({"type": "resume"}));
    assert!(helper.video().0, "shown, it starts on a keyframe");
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

/// `program_screenshot` needs the display as it is when asked, also when no one watches.
#[test]
fn captures_a_single_frame_without_starting_the_stream() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start("auto");
    helper.event("ready");
    helper.frame_size(640, 480);
    helper.send(json!({"type": "pause"}));
    helper.quiet();
    helper.mark();

    let first = helper.capture_frame("first.png");
    assert_eq!((first.0, first.1), (640, 480));
    assert_eq!(pixel(&first, 320, 240), TEST_WINDOW_RGB);
    assert_eq!(pixel(&first, 0, 0), TEST_WINDOW_RGB, "the window fills it");

    // Resized, the window repaints in its next colour, while nothing streams: the next capture is
    // a new frame.
    helper.send(json!({"type": "resize", "width": 800, "height": 600}));
    helper.event("resized");
    helper.client_logs("draw 800x600");
    let second = helper.capture_frame("second.png");
    assert_eq!((second.0, second.1), (800, 600));
    assert_eq!(pixel(&second, 400, 300), RESIZED_RGB);
    assert_eq!(pixel(&second, 799, 599), RESIZED_RGB, "the window fills it");

    // Two asked at once are both answered, each with a frame of its own.
    let third = frame_path(&helper, "third.png");
    let fourth = frame_path(&helper, "fourth.png");
    helper.send(json!({"type": "captureFrame", "path": third}));
    helper.send(json!({"type": "captureFrame", "path": fourth}));
    for path in [&third, &fourth] {
        helper.wait("both answered", |packet| {
            matches!(packet, Packet::Event(event)
                if event["type"] == "frameCaptured" && event["path"] == json!(path))
        });
    }
    // One it can't write says so, naming its path, and the helper goes on.
    let nowhere = frame_path(&helper, "missing/frame.png");
    helper.send(json!({"type": "captureFrame", "path": nowhere}));
    helper.wait("frameCaptureFailed", |packet| {
        matches!(packet, Packet::Event(event)
            if event["type"] == "frameCaptureFailed" && event["path"] == json!(nowhere))
    });

    helper.assert_idle("capturing frames starts no stream");
    assert_eq!(helper.videos_since_mark(), 0);
    helper.send(json!({"type": "resume"}));
    assert!(helper.video().0, "the stream resumes as before");
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

/// Wine's windows hang if labwc fullscreens them as they map; the helper does it once the window
/// is listed. A program's first window is not hidden unless asked, so it may be the one.
#[test]
fn fullscreens_the_window_matched_by_app_id_after_it_appears() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start_with_rule(
        "auto",
        "x264enc",
        false,
        &["--app-id", "t3-test-client", "--fullscreen", "after-appear"],
    );
    let ready = helper.event("ready");
    assert_eq!(ready["target"], "window");
    let rc = std::fs::read_dir(helper._state.path())
        .unwrap()
        .flatten()
        .map(|entry| entry.path().join("labwc/rc.xml"))
        .find(|path| path.exists())
        .unwrap();
    assert!(!std::fs::read_to_string(rc).unwrap().contains("windowRule"));
    let captured = helper.event("windowCaptured");
    assert_eq!(captured["appId"], "t3-test-client");
    assert_eq!(captured["title"], TITLE);
    helper.frame_size(640, 480);
    let frame = helper.capture_frame("filled.png");
    assert_eq!(pixel(&frame, 0, 0), TEST_WINDOW_RGB);
    assert_eq!(pixel(&frame, 639, 479), TEST_WINDOW_RGB);
    helper.send(json!({"type": "resize", "width": 800, "height": 600}));
    helper.client_logs("draw 800x600");
    helper.frame_size(800, 600);
    helper.video();
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

/// Runs `sh -c SCRIPT` as the program, with `env` added, and returns the helper's events once
/// it exits.
fn run_program_in(
    options: &[&str],
    script: &str,
    out: &std::path::Path,
    env: &[(&str, &std::path::Path)],
) -> Vec<Value> {
    let (events, status) = run_program_status(options, script, out, env);
    assert!(status.success(), "{events:?}");
    events
}

fn run_program_status(
    options: &[&str],
    script: &str,
    out: &std::path::Path,
    env: &[(&str, &std::path::Path)],
) -> (Vec<Value>, std::process::ExitStatus) {
    let state = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"))
        .args([
            "--state-dir",
            state.path().to_str().unwrap(),
            "--encoder",
            "x264enc",
        ])
        .args(options)
        .args(["--", "sh", "-c", script])
        .arg(out)
        .env("WLR_RENDERER", "pixman")
        .env("XAUTHORITY", "/home/u/.Xauthority")
        .env("LABWC_UPDATE_ACTIVATION_ENV", "1")
        .env("PULSE_SERVER", "unix:/elsewhere")
        .envs(env.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let _stdin = child.stdin.take().unwrap();
    let mut stream = child.stdout.take().unwrap();
    let mut events = Vec::new();
    while let Some(packet) = read_packet(&mut stream) {
        if let Packet::Event(event) = packet {
            events.push(event);
        }
    }
    let status = child.wait().unwrap();
    (events, status)
}

fn env_file(path: &std::path::Path) -> std::collections::HashMap<String, String> {
    std::fs::read_to_string(path)
        .unwrap()
        .split('\0')
        .filter_map(|line| line.split_once('='))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

#[test]
fn hands_an_x11_program_xwaylands_display_and_the_users_audio() {
    if skip_without_labwc_and_x264() {
        return;
    }
    if !which("Xwayland") {
        eprintln!("skipping: needs Xwayland on this machine");
        return;
    }
    // The user's runtime directory, with a PipeWire and a PulseAudio socket of its own.
    let user = tempfile::tempdir().unwrap();
    let pipewire = user.path().join("pipewire-0");
    let pulse = user.path().join("pulse/native");
    std::fs::create_dir(user.path().join("pulse")).unwrap();
    let _sockets =
        [&pipewire, &pulse].map(|path| std::os::unix::net::UnixListener::bind(path).unwrap());
    let user_env: &[(&str, &std::path::Path)] = &[("XDG_RUNTIME_DIR", user.path())];
    let out = tempfile::tempdir().unwrap();
    let env_path = out.path().join("env");
    // The program sees XWayland's socket, which wlroots binds before any X client connects.
    // ... and no Wayland socket where libwayland looks by default.
    let script = r#"test -S "/tmp/.X11-unix/X${DISPLAY#:}" || exit 9
        ls "$XDG_RUNTIME_DIR" | grep -q wayland && exit 8
        cat /proc/self/environ > "$0""#;
    let events = run_program_in(
        &["--display", "x11", "--audio"],
        script,
        &env_path,
        user_env,
    );
    let ready = events
        .iter()
        .find(|event| event["type"] == "ready")
        .unwrap();
    assert_eq!(
        events.last().unwrap(),
        &json!({"type": "exited", "process": "blender", "code": 0, "signal": null}),
        "{events:?}"
    );
    let env = env_file(&env_path);
    let display = env.get("DISPLAY").expect("DISPLAY");
    assert!(display.starts_with(':'), "{display}");
    assert_eq!(ready["x11Display"], json!(display));
    assert!(!env.contains_key("WAYLAND_DISPLAY"), "X11 only");
    assert_eq!(env["XDG_SESSION_TYPE"], "x11");
    assert!(!env.contains_key("XAUTHORITY"));
    assert_eq!(env["LABWC_UPDATE_ACTIVATION_ENV"], "0");
    assert_eq!(env["PIPEWIRE_REMOTE"], pipewire.to_str().unwrap());
    assert_eq!(env["PULSE_SERVER"], format!("unix:{}", pulse.display()));

    // Blender's way: Wayland only, no audio, though the sockets are there.
    let events = run_program_in(&[], r#"cat /proc/self/environ > "$0""#, &env_path, user_env);
    let ready = events
        .iter()
        .find(|event| event["type"] == "ready")
        .unwrap();
    assert_eq!(ready["x11Display"], Value::Null);
    let env = env_file(&env_path);
    assert!(env.contains_key("WAYLAND_DISPLAY"));
    for key in ["DISPLAY", "PIPEWIRE_REMOTE", "PULSE_SERVER", "XAUTHORITY"] {
        assert!(!env.contains_key(key), "{key}");
    }
}

/// The children of `pid` whose command name is `comm`.
fn child_named(pid: u32, comm: &str) -> Option<u32> {
    std::fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))
        .ok()?
        .split_whitespace()
        .find(|child| {
            std::fs::read_to_string(format!("/proc/{child}/comm"))
                .is_ok_and(|name| name.trim() == comm)
        })?
        .parse()
        .ok()
}

/// The PipeWire audio output streams of process `pid`, from `pw-dump`.
fn pipewire_streams_of(pid: u32) -> Vec<Value> {
    let output = Command::new("pw-dump").output().expect("pw-dump");
    let objects: Vec<Value> = serde_json::from_slice(&output.stdout).unwrap_or_default();
    let props = |object: &Value| object["info"]["props"].clone();
    let clients: Vec<u64> = objects
        .iter()
        .filter(|object| {
            object["type"] == "PipeWire:Interface:Client"
                && props(object)["application.process.id"] == json!(pid)
        })
        .filter_map(|object| object["id"].as_u64())
        .collect();
    objects
        .iter()
        .filter(|object| {
            object["type"] == "PipeWire:Interface:Node"
                && props(object)["media.class"] == "Stream/Output/Audio"
                && props(object)["client.id"]
                    .as_u64()
                    .is_some_and(|client| clients.contains(&client))
        })
        .map(props)
        .collect()
}

/// No corner of the frame is black, as the empty display and ffplay's letterbox are; testsrc2's
/// corners are coloured.
fn filled(frame: &(u32, u32, Vec<u8>)) -> bool {
    let (width, height) = (frame.0, frame.1);
    [
        (2, 2),
        (width - 3, 2),
        (2, height - 3),
        (width - 3, height - 3),
    ]
    .into_iter()
    .all(|(x, y)| pixel(frame, x, y) != [0, 0, 0])
}

/// ffplay paints black until its first video frame: captures again each time the stream says
/// the picture changed, until it is up, copying the last one to `out` either way.
fn capture_filled(helper: &mut Helper, name: &str, out: &std::path::Path) -> (u32, u32, Vec<u8>) {
    let deadline = Instant::now() + HANG_GUARD;
    loop {
        let frame = helper.capture_frame(name);
        std::fs::copy(frame_path(helper, name), out.join(name)).unwrap();
        if filled(&frame) || Instant::now() > deadline {
            return frame;
        }
        helper.mark();
        helper.video();
    }
}

/// A real X11 program: ffplay (SDL2 on XWayland) showing a test pattern and playing a quiet tone.
/// It fills the display, follows a resize and plays through the user's PipeWire. Opt-in, as it
/// plays sound on this machine: `cargo test --test hidden_display -- --ignored x11_program`.
/// Frames and events go to `$T3_SCENARIO_OUT` (default: a folder under the target dir).
#[test]
#[ignore = "plays a quiet tone through the user's PipeWire; needs ffplay and pw-dump"]
fn x11_program_fills_the_display_follows_a_resize_and_plays_through_pipewire() {
    if skip_without_labwc_and_x264() || !which("Xwayland") || !which("ffplay") || !which("pw-dump")
    {
        panic!("needs labwc, x264enc, Xwayland, ffplay and pw-dump");
    }
    let out = std::env::var_os("T3_SCENARIO_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("x11-scenario"));
    std::fs::create_dir_all(&out).unwrap();
    let state = tempfile::tempdir().unwrap();
    let title = "t3-x11-scenario";
    let mut child = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"))
        .args(["--state-dir", state.path().to_str().unwrap()])
        .args(["--window-title", title, "--app-id", "ffplay"])
        .args([
            "--fullscreen",
            "after-appear",
            "--display",
            "x11",
            "--audio",
        ])
        .args([
            "--width",
            "640",
            "--height",
            "480",
            "--encoder",
            "x264enc",
            "--",
        ])
        .args([
            "ffplay",
            "-loglevel",
            "warning",
            "-window_title",
            title,
            "-f",
            "lavfi",
        ])
        .arg("testsrc2=s=320x240:r=30[out0];sine=f=440,volume=0.03[out1]")
        .env("WLR_RENDERER", "pixman")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (sender, packets) = channel();
    std::thread::spawn(move || {
        while let Some(packet) = read_packet(&mut stdout) {
            if sender.send(packet).is_err() {
                break;
            }
        }
    });
    let (_log_sender, log) = channel();
    let mut helper = Helper {
        child,
        stdin,
        packets,
        log,
        seen: Vec::new(),
        mark: 0,
        _state: state,
    };

    let ready = helper.event("ready");
    assert!(
        ready["x11Display"]
            .as_str()
            .is_some_and(|display| display.starts_with(':'))
    );
    let captured = helper.event("windowCaptured");
    assert_eq!(
        (captured["title"].as_str(), captured["appId"].as_str()),
        (Some(title), Some("ffplay"))
    );
    helper.frame_size(640, 480);
    let ffplay = child_named(helper.child.id(), "ffplay").expect("ffplay is the helper's child");

    let first = capture_filled(&mut helper, "frame-640x480.png", &out);
    assert_eq!((first.0, first.1), (640, 480));
    assert!(filled(&first), "the picture fills 640x480");

    helper.send(json!({"type": "resize", "width": 1024, "height": 768}));
    helper.event("resized");
    helper.frame_size(1024, 768);
    let resized = capture_filled(&mut helper, "frame-1024x768.png", &out);
    assert_eq!((resized.0, resized.1), (1024, 768));
    assert!(filled(&resized), "the picture fills 1024x768");

    let deadline = Instant::now() + HANG_GUARD;
    let streams = loop {
        let streams = pipewire_streams_of(ffplay);
        if !streams.is_empty() || Instant::now() > deadline {
            break streams;
        }
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(
        !streams.is_empty(),
        "ffplay has an audio stream on the user's PipeWire"
    );

    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
    let events: Vec<&Value> = helper
        .seen
        .iter()
        .filter_map(|packet| match packet {
            Packet::Event(event) => Some(event),
            Packet::Video { .. } => None,
        })
        .collect();
    let videos = helper.seen.len() - events.len();
    let report = json!({
        "program": "ffplay (SDL2, X11 on XWayland)",
        "ffplayPid": ffplay,
        "events": events,
        "videoPackets": videos,
        "pipewireStreams": streams,
    });
    std::fs::write(
        out.join("report.json"),
        serde_json::to_vec_pretty(&report).unwrap(),
    )
    .unwrap();
    eprintln!("scenario output: {}", out.display());
}

/// FreeCAD gives its prompts the main window's app id; a prompt must float in front, never be
/// made fullscreen, whichever way the main window is.
fn dialogs_with_the_same_app_id_float(fullscreen: &str) {
    let mut helper = Helper::start_with_rule(
        "auto",
        "x264enc",
        false,
        &["--app-id", "t3-test-client", "--fullscreen", fullscreen],
    );
    helper.event("ready");
    helper.event("windowCaptured");
    helper.frame_size(640, 480);
    helper.key(66, true);
    helper.key(66, false);
    helper.client_logs("shown ffffff00");
    helper.video();
    let frame = helper.capture_frame("dialog.png");
    assert_eq!(
        pixel(&frame, 320, 240),
        [0xff, 0xff, 0x00],
        "the dialog is in front"
    );
    assert_eq!(pixel(&frame, 2, 2), TEST_WINDOW_RGB, "and not fullscreen");
    assert_eq!(pixel(&frame, 637, 477), TEST_WINDOW_RGB);
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

#[test]
fn a_dialog_with_the_same_app_id_is_never_fullscreened_on_appear() {
    if skip_without_labwc_and_x264() {
        return;
    }
    dialogs_with_the_same_app_id_float("on-appear");
}

#[test]
fn a_dialog_with_the_same_app_id_is_never_fullscreened_after_appear() {
    if skip_without_labwc_and_x264() {
        return;
    }
    dialogs_with_the_same_app_id_float("after-appear");
}

/// The stream never shows the display until the rule's window fills it (Blender's main window,
/// a splash), and neither does a captured frame.
#[test]
fn captures_no_frame_while_the_stream_would_show_nothing() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start_with_rule(
        "auto",
        "x264enc",
        false,
        &["--window-title", "no-such-window"],
    );
    helper.event("ready");
    helper.client_logs("draw 320x240");
    let path = frame_path(&helper, "hidden.png");
    helper.send(json!({"type": "captureFrame", "path": path}));
    let failed = helper.wait(
        "frameCaptureFailed",
        |packet| matches!(packet, Packet::Event(event) if event["path"] == json!(path)),
    );
    let Packet::Event(failed) = failed else {
        unreachable!()
    };
    assert_eq!(failed["type"], "frameCaptureFailed", "{failed}");
    assert!(!path.exists());
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

/// Audio asked for but no sound server to reach: the program starts, and T3 is told why it is
/// silent.
#[test]
fn reports_audio_it_cannot_reach() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let user = tempfile::tempdir().unwrap();
    let out = user.path().join("env");
    let events = run_program_in(
        &["--audio"],
        r#"cat /proc/self/environ > "$0""#,
        &out,
        &[("XDG_RUNTIME_DIR", user.path())],
    );
    let warning = events
        .iter()
        .find(|event| event["type"] == "error")
        .unwrap_or_else(|| panic!("no warning in {events:?}"));
    assert!(
        warning["message"].as_str().unwrap().contains("audio"),
        "{warning}"
    );
    let env = env_file(&out);
    assert!(!env.contains_key("PIPEWIRE_REMOTE") && !env.contains_key("PULSE_SERVER"));
}

/// labwc records XWayland's `DISPLAY` before XWayland runs; an XWayland that can't start is only
/// found by connecting.
#[test]
fn reports_an_xwayland_that_does_not_start() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let out = tempfile::tempdir().unwrap();
    let env_path = out.path().join("env");
    let broken: &[(&str, &std::path::Path)] =
        &[("WLR_XWAYLAND", std::path::Path::new("/usr/bin/false"))];
    let script = r#"cat /proc/self/environ > "$0""#;

    let (events, status) = run_program_status(&["--display", "x11"], script, &env_path, broken);
    assert!(!status.success());
    let error = events.last().unwrap();
    assert_eq!(error["type"], "error", "{events:?}");
    assert!(error["message"].as_str().unwrap().contains("XWayland"));
    assert!(!env_path.exists(), "the X11 program never ran");
    assert!(events.iter().all(|event| event["type"] != "ready"));

    let (events, status) = run_program_status(&["--display", "both"], script, &env_path, broken);
    assert!(status.success());
    let warning = events.iter().position(|event| event["type"] == "error");
    let ready = events.iter().position(|event| event["type"] == "ready");
    assert!(warning.is_some() && warning < ready, "{events:?}");
    assert_eq!(events[ready.unwrap()]["x11Display"], Value::Null);
    let env = env_file(&env_path);
    assert!(env.contains_key("WAYLAND_DISPLAY") && !env.contains_key("DISPLAY"));
}

/// The windows event naming a window titled `title`, once one does.
fn windows_with(helper: &mut Helper, title: &str) -> Vec<Value> {
    let packet = helper.wait(&format!("a window titled {title}"), |packet| {
        matches!(packet, Packet::Event(event) if event["type"] == "windows"
            && event["windows"].as_array().unwrap().iter().any(|window| window["title"] == title))
    });
    let Packet::Event(event) = packet else {
        unreachable!()
    };
    event["windows"].as_array().unwrap().clone()
}

fn main_of(windows: &[Value]) -> &Value {
    let main: Vec<_> = windows
        .iter()
        .filter(|window| window["main"] == true)
        .collect();
    assert_eq!(main.len(), 1, "one main window: {windows:?}");
    main[0]
}

/// A close asks the window the rule captured, as its ✕ would, and the program exits on its own.
#[test]
fn a_close_asks_the_main_window_and_the_program_exits() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start_with_rule(
        "auto",
        "x264enc",
        false,
        &["--app-id", "t3-test-client", "--fullscreen", "after-appear"],
    );
    helper.event("windowCaptured");
    let windows = windows_with(&mut helper, TITLE);
    let main = main_of(&windows);
    assert_eq!(main["title"], TITLE);
    assert_eq!(main["appId"], "t3-test-client");
    assert_eq!(main["parent"], Value::Null);
    helper.mark();
    helper.send(json!({"type": "close", "id": 1}));
    let closing = helper.event("closing");
    assert_eq!(
        (&closing["id"], &closing["window"]),
        (&json!(1), &main["id"])
    );
    let exited = helper.event("exited");
    assert_eq!(exited["code"], 0, "{exited}");
    assert_eq!(exited["signal"], Value::Null);
}

/// A program that asks to save shows its prompt as a new window owned by the main one, and stays
/// running; a second close, still sent to the main window and never the prompt, ends it.
#[test]
fn a_prompt_after_a_close_is_listed_under_the_main_window() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start_client(
        "auto",
        "x264enc",
        false,
        &["--app-id", "t3-test-client", "--fullscreen", "after-appear"],
        &["prompt"],
    );
    helper.event("windowCaptured");
    let before = windows_with(&mut helper, TITLE);
    let main_id = main_of(&before)["id"].clone();
    helper.mark();
    helper.send(json!({"type": "close", "id": 1}));
    helper.client_logs("asked to save");
    let windows = windows_with(&mut helper, "Save changes?");
    let prompt = windows
        .iter()
        .find(|window| window["title"] == "Save changes?")
        .unwrap();
    assert_eq!(prompt["parent"], main_id, "{windows:?}");
    assert_eq!(prompt["main"], false);
    assert_eq!(
        main_of(&windows)["id"],
        main_id,
        "the main window stays the main one"
    );
    assert!(
        helper.child.try_wait().unwrap().is_none(),
        "it waits for an answer"
    );
    helper.mark();
    helper.send(json!({"type": "close", "id": 1}));
    assert_eq!(helper.event("exited")["code"], 0);
}

/// Without a rule every window is listed too, and the oldest without a parent is the main one.
#[test]
fn lists_windows_without_a_rule() {
    if skip_without_labwc_and_x264() {
        return;
    }
    let mut helper = Helper::start_with_rule("auto", "x264enc", false, &[]);
    helper.event("ready");
    let windows = windows_with(&mut helper, TITLE);
    assert_eq!(main_of(&windows)["title"], "main", "{windows:?}");
    helper.send(json!({"type": "quit"}));
    assert!(helper.child.wait().unwrap().success());
}

/// The main window's title in the latest windows event, and the windows themselves.
fn latest_windows(helper: &Helper) -> Vec<Value> {
    helper
        .seen
        .iter()
        .rev()
        .find_map(|packet| match packet {
            Packet::Event(event) if event["type"] == "windows" => {
                Some(event["windows"].as_array().unwrap().clone())
            }
            _ => None,
        })
        .unwrap_or_default()
}

/// A windows event after the mark that `matches`, waited for.
fn windows_where(
    helper: &mut Helper,
    what: &str,
    matches: impl Fn(&[Value]) -> bool,
) -> Vec<Value> {
    let packet = helper.wait(what, |packet| {
        matches!(packet, Packet::Event(event) if event["type"] == "windows"
            && matches(event["windows"].as_array().unwrap()))
    });
    let Packet::Event(event) = packet else {
        unreachable!()
    };
    event["windows"].as_array().unwrap().clone()
}

fn press(helper: &mut Helper, keys: &[u32]) {
    for &code in keys {
        helper.key(code, true);
    }
    for &code in keys.iter().rev() {
        helper.key(code, false);
    }
}

/// A real program with its own save prompt: KWrite (Qt, native Wayland), closed the way T3 closes
/// a program without a hook. Edited, a close brings up its prompt as a window owned by its main
/// window; a second close changes nothing; Escape cancels it; Ctrl+S saves, which clears the
/// title's unsaved mark and writes the file; then a close ends it cleanly. KWrite's settings go
/// to a scratch folder. Opt-in: `cargo test --test hidden_display -- --ignored real_editor`.
/// Frames, events and timings go to `$T3_SCENARIO_OUT` (default: a folder under the target dir).
#[test]
#[ignore = "launches KWrite"]
fn a_real_editor_asks_to_save_when_closed() {
    if skip_without_labwc_and_x264() || !which("kwrite") {
        panic!("needs labwc, x264enc and kwrite");
    }
    const KEY_ESC: u32 = 1;
    const KEY_CTRL: u32 = 29;
    const KEY_S: u32 = 31;
    const KEY_X: u32 = 45;
    let out = std::env::var_os("T3_SCENARIO_OUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("editor-scenario"));
    std::fs::create_dir_all(&out).unwrap();
    let state = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join("note.txt");
    std::fs::write(&file, "hello\n").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_t3-hidden-display"));
    command
        .args(["--state-dir", state.path().to_str().unwrap()])
        .args(["--window-title", "KWrite", "--fullscreen", "after-appear"])
        .args([
            "--width",
            "1024",
            "--height",
            "640",
            "--encoder",
            "x264enc",
            "--",
        ])
        .arg("kwrite")
        .arg(&file)
        .env("WLR_RENDERER", "pixman")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    for (variable, folder) in [
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_STATE_HOME", "state"),
    ] {
        let path = home.path().join(folder);
        std::fs::create_dir_all(&path).unwrap();
        command.env(variable, path);
    }
    let mut child = command.spawn().unwrap();
    let stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (sender, packets) = channel();
    std::thread::spawn(move || {
        while let Some(packet) = read_packet(&mut stdout) {
            if sender.send(packet).is_err() {
                break;
            }
        }
    });
    let (_log_sender, log) = channel();
    let mut helper = Helper {
        child,
        stdin,
        packets,
        log,
        seen: Vec::new(),
        mark: 0,
        _state: state,
    };
    let started = Instant::now();
    let mut timings = serde_json::Map::new();
    let frame = |helper: &mut Helper, name: &str| {
        helper.capture_frame(name);
        std::fs::copy(frame_path(helper, name), out.join(name)).unwrap();
    };

    helper.event("windowCaptured");
    let opened = windows_where(&mut helper, "KWrite's main window", |windows| {
        windows.iter().any(|window| {
            window["main"] == true && window["title"].as_str().unwrap().contains("note.txt")
        })
    });
    let main = main_of(&opened).clone();
    let clean_title = main["title"].as_str().unwrap().to_string();
    timings.insert("mainWindowMs".into(), json!(started.elapsed().as_millis()));
    helper.frame_size(1024, 640);

    // Edited: the title says so.
    helper.mark();
    press(&mut helper, &[KEY_X]);
    let edited = windows_where(&mut helper, "an unsaved title", |windows| {
        windows
            .iter()
            .any(|window| window["main"] == true && window["title"] != json!(clean_title))
    });
    let unsaved_title = main_of(&edited)["title"].as_str().unwrap().to_string();
    frame(&mut helper, "1-edited.png");

    // Closed as its ✕ would be: its own prompt, owned by the main window.
    helper.mark();
    let asked = Instant::now();
    helper.send(json!({"type": "close", "id": 1}));
    let prompted = windows_where(&mut helper, "the save prompt", |windows| {
        windows.iter().any(|window| window["parent"] == main["id"])
    });
    timings.insert("promptMs".into(), json!(asked.elapsed().as_millis()));
    let prompt = prompted
        .iter()
        .find(|window| window["parent"] == main["id"])
        .unwrap()
        .clone();
    assert_eq!(
        main_of(&prompted)["id"],
        main["id"],
        "the close named the main window"
    );
    frame(&mut helper, "2-prompt.png");

    // Another close while the prompt is up still goes to the main window, which ignores it.
    helper.mark();
    helper.send(json!({"type": "close", "id": 1}));
    assert_eq!(helper.event("closing")["window"], main["id"]);
    assert!(helper.child.try_wait().unwrap().is_none(), "still running");
    assert!(
        latest_windows(&helper)
            .iter()
            .any(|window| window["id"] == prompt["id"]),
        "the prompt is still up"
    );

    // Escape cancels it: the program stays, unsaved.
    helper.mark();
    press(&mut helper, &[KEY_ESC]);
    let cancelled = windows_where(&mut helper, "the prompt gone", |windows| {
        !windows.iter().any(|window| window["id"] == prompt["id"])
    });
    assert_eq!(main_of(&cancelled)["id"], main["id"]);
    assert!(helper.child.try_wait().unwrap().is_none(), "still running");
    frame(&mut helper, "3-cancelled.png");

    // Its save shortcut saves: the title is clean again and the file holds the edit.
    helper.mark();
    let saving = Instant::now();
    press(&mut helper, &[KEY_CTRL, KEY_S]);
    windows_where(&mut helper, "a saved title", |windows| {
        windows
            .iter()
            .any(|window| window["main"] == true && window["title"] == json!(clean_title))
    });
    timings.insert("saveMs".into(), json!(saving.elapsed().as_millis()));
    let saved = std::fs::read_to_string(&file).unwrap();
    assert!(saved.contains('x'), "{saved:?}");

    // Clean, a close ends it on its own.
    helper.mark();
    let closing = Instant::now();
    helper.send(json!({"type": "close", "id": 1}));
    let exited = helper.event("exited");
    timings.insert("cleanExitMs".into(), json!(closing.elapsed().as_millis()));
    assert_eq!(exited["code"], 0, "{exited}");
    assert_eq!(exited["signal"], Value::Null);
    assert!(helper.child.wait().unwrap().success());

    let events: Vec<&Value> = helper
        .seen
        .iter()
        .filter_map(|packet| match packet {
            Packet::Event(event) => Some(event),
            Packet::Video { .. } => None,
        })
        .collect();
    let report = json!({
        "program": "KWrite (Qt, Wayland)",
        "cleanTitle": clean_title,
        "unsavedTitle": unsaved_title,
        "prompt": prompt,
        "timings": timings,
        "events": events,
    });
    std::fs::write(
        out.join("report.json"),
        serde_json::to_vec_pretty(&report).unwrap(),
    )
    .unwrap();
    eprintln!("scenario output: {}", out.display());
}
