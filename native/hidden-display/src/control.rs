//! The control channel: JSON-line commands on stdin, framed packets on stdout.
//!
//! Every stdout packet is `u32 BE length | u8 kind | payload`. Kind 1 is a JSON event; kind 2 is
//! a SEMU video packet (the device stream's framing) carrying one H.264 Annex B access unit.

use std::io::{self, Read, Write};

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub const PACKET_EVENT: u8 = 1;
pub const PACKET_VIDEO: u8 = 2;
const SEMU_MAGIC: u32 = 0x5345_4d55;
const SEMU_VERSION: u8 = 1;
const SEMU_FLAG_KEY: u8 = 1;
/// A settle frame: the still screen encoded again above the live rate. Clients read only the key
/// flag; the server keeps this frame's ack out of the bitrate.
const SEMU_FLAG_SETTLE: u8 = 2;
pub const SEMU_HEADER_BYTES: usize = 16;
const MAX_PACKET_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Axis {
    Vertical,
    Horizontal,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AxisSource {
    Wheel,
    Finger,
    Continuous,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    Keyframe,
    Bitrate {
        kbps: u32,
    },
    Pause,
    Resume,
    Resize {
        width: u32,
        height: u32,
    },
    /// Relative motion, for while Blender holds the pointer.
    PointerMotion {
        dx: f64,
        dy: f64,
    },
    /// Absolute position in stream pixels.
    PointerPosition {
        x: f64,
        y: f64,
    },
    /// `button` is a Linux evdev code, e.g. 272 for BTN_LEFT.
    PointerButton {
        button: u32,
        pressed: bool,
    },
    PointerAxis {
        axis: Axis,
        value: f64,
        #[serde(default)]
        discrete: Option<i32>,
        source: AxisSource,
    },
    /// `code` is a Linux evdev key code, e.g. 30 for KEY_A.
    Key {
        code: u32,
        pressed: bool,
    },
    Keymap {
        layout: String,
        #[serde(default)]
        variant: String,
        #[serde(default)]
        model: String,
        #[serde(default)]
        options: String,
    },
    Quit,
    /// Copies the display as it is now into a PNG at `path`, whether or not it streams; answered
    /// by `frameCaptured` or `frameCaptureFailed` naming the same path.
    CaptureFrame {
        path: PathBuf,
    },
    /// Asks the program's main window to close, as a click on its ✕ does, so the program can ask
    /// to save. `closing`, with the same `id`, names the window asked; the next `windows` and
    /// `exited` events tell what the program did.
    Close {
        id: u64,
    },
    /// T3 is stopping while Blender writes its quit copy: capture stops, and the helper lets
    /// Blender finish and exit on its own, ignoring a later quit and T3 going away.
    Detach,
}

impl Command {
    pub fn parse(line: &str) -> Result<Command, String> {
        serde_json::from_str(line).map_err(|error| error.to_string())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureBackend {
    ExtImageCopyCapture,
    WlrScreencopy,
}

/// `Window`: the display while the window matched by `--window-title` fills it, with the windows
/// floating in front of it and never the program's first. `Output`: the whole display, when there
/// is no title or the compositor cannot list its windows.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CaptureTarget {
    Window,
    Output,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChildProcess {
    Labwc,
    Blender,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Ready {
        capture: CaptureBackend,
        /// What the stream shows. With `output`, other windows (an F12 render, Preferences) can
        /// cover the viewport.
        target: CaptureTarget,
        encoder: String,
        width: u32,
        height: u32,
        /// Whether `cursorEnter`/`cursorLeave` will be reported.
        cursor_tracking: bool,
        /// The program's X11 `DISPLAY`, when it was given one.
        x11_display: Option<String>,
    },
    /// The stream's encoder changed from the one `ready` or the last `encoder` named: the
    /// hardware encoder refused a session and it fell back, or it was shown again and the
    /// first choice took it back. `software` is a CPU encoder.
    Encoder {
        encoder: String,
        software: bool,
    },
    /// The hidden display's output mode changed.
    Resized {
        width: u32,
        height: u32,
    },
    /// The captured frames changed size. Advisory: it is written from another thread than the
    /// video, so it may land a packet early or late; the SPS in the stream is authoritative.
    FrameSize {
        width: u32,
        height: u32,
    },
    WindowCaptured {
        title: String,
        app_id: String,
    },
    WindowClosed,
    /// The program's windows, oldest first, sent whenever one appears, closes or changes. `main`
    /// is the one a `close` goes to.
    Windows {
        windows: Vec<ListedWindow>,
    },
    /// Answers the `close` with this `id`: the window it went to, or none when the program has
    /// no main window.
    Closing {
        id: u64,
        window: Option<u32>,
    },
    /// The cursor disappeared from the display: Blender captured the mouse.
    CursorLeave,
    /// The cursor is back, at `x`,`y` in display pixels (where Blender warped it, if it did).
    CursorEnter {
        x: i32,
        y: i32,
    },
    Exited {
        process: ChildProcess,
        code: Option<i32>,
        signal: Option<i32>,
        /// The program's last lines of output, a few and short, never labwc's.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        output: Vec<String>,
    },
    FrameCaptured {
        path: PathBuf,
        width: u32,
        height: u32,
    },
    FrameCaptureFailed {
        path: PathBuf,
        message: String,
    },
    Error {
        message: String,
    },
}

/// One of the program's windows. `id` is the helper's own, new each time a window maps; `parent`
/// is the id of the window that owns it (a dialog's main window).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedWindow {
    pub id: u32,
    pub title: String,
    pub app_id: String,
    pub parent: Option<u32>,
    pub main: bool,
}

pub fn write_packet(out: &mut impl Write, kind: u8, payload: &[&[u8]]) -> io::Result<()> {
    let length: usize = 1 + payload.iter().map(|part| part.len()).sum::<usize>();
    let length = u32::try_from(length).map_err(|_| io::Error::other("packet too large"))?;
    out.write_all(&length.to_be_bytes())?;
    out.write_all(&[kind])?;
    for part in payload {
        out.write_all(part)?;
    }
    out.flush()
}

pub fn write_event(out: &mut impl Write, event: &Event) -> io::Result<()> {
    let json = serde_json::to_vec(event).map_err(io::Error::other)?;
    write_packet(out, PACKET_EVENT, &[&json])
}

pub fn semu_header(key: bool, settle: bool, pts_us: u64) -> [u8; SEMU_HEADER_BYTES] {
    let mut header = [0u8; SEMU_HEADER_BYTES];
    header[0..4].copy_from_slice(&SEMU_MAGIC.to_be_bytes());
    header[4] = SEMU_VERSION;
    header[5] = if key { SEMU_FLAG_KEY } else { 0 } | if settle { SEMU_FLAG_SETTLE } else { 0 };
    header[8..16].copy_from_slice(&pts_us.to_be_bytes());
    header
}

pub fn write_video(
    out: &mut impl Write,
    key: bool,
    settle: bool,
    pts_us: u64,
    access_unit: &[u8],
) -> io::Result<()> {
    write_packet(
        out,
        PACKET_VIDEO,
        &[&semu_header(key, settle, pts_us), access_unit],
    )
}

#[derive(Debug, PartialEq)]
pub enum Packet {
    Event(serde_json::Value),
    Video {
        key: bool,
        settle: bool,
        pts_us: u64,
        access_unit: Vec<u8>,
    },
}

/// Reads one packet; `Ok(None)` at a clean end of stream.
pub fn read_packet(input: &mut impl Read) -> io::Result<Option<Packet>> {
    let mut length = [0u8; 4];
    match input.read_exact(&mut length) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > MAX_PACKET_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "bad packet length",
        ));
    }
    let mut body = vec![0u8; length];
    input.read_exact(&mut body)?;
    let payload = &body[1..];
    match body[0] {
        PACKET_EVENT => serde_json::from_slice(payload)
            .map(|value| Some(Packet::Event(value)))
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        PACKET_VIDEO
            if payload.len() >= SEMU_HEADER_BYTES && payload[0..4] == SEMU_MAGIC.to_be_bytes() =>
        {
            Ok(Some(Packet::Video {
                key: payload[5] & SEMU_FLAG_KEY != 0,
                settle: payload[5] & SEMU_FLAG_SETTLE != 0,
                pts_us: u64::from_be_bytes(payload[8..16].try_into().unwrap()),
                access_unit: payload[SEMU_HEADER_BYTES..].to_vec(),
            }))
        }
        _ => Err(io::Error::new(io::ErrorKind::InvalidData, "unknown packet")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_command() {
        let cases = [
            (r#"{"type":"keyframe"}"#, Command::Keyframe),
            (
                r#"{"type":"bitrate","kbps":4000}"#,
                Command::Bitrate { kbps: 4000 },
            ),
            (r#"{"type":"pause"}"#, Command::Pause),
            (r#"{"type":"detach"}"#, Command::Detach),
            (r#"{"type":"resume"}"#, Command::Resume),
            (
                r#"{"type":"resize","width":1280,"height":720}"#,
                Command::Resize {
                    width: 1280,
                    height: 720,
                },
            ),
            (
                r#"{"type":"pointerMotion","dx":-3.5,"dy":2}"#,
                Command::PointerMotion { dx: -3.5, dy: 2.0 },
            ),
            (
                r#"{"type":"pointerPosition","x":10,"y":20.5}"#,
                Command::PointerPosition { x: 10.0, y: 20.5 },
            ),
            (
                r#"{"type":"pointerButton","button":274,"pressed":true}"#,
                Command::PointerButton {
                    button: 274,
                    pressed: true,
                },
            ),
            (
                r#"{"type":"pointerAxis","axis":"vertical","value":15,"discrete":1,"source":"wheel"}"#,
                Command::PointerAxis {
                    axis: Axis::Vertical,
                    value: 15.0,
                    discrete: Some(1),
                    source: AxisSource::Wheel,
                },
            ),
            (
                r#"{"type":"pointerAxis","axis":"horizontal","value":-2.25,"source":"finger"}"#,
                Command::PointerAxis {
                    axis: Axis::Horizontal,
                    value: -2.25,
                    discrete: None,
                    source: AxisSource::Finger,
                },
            ),
            (
                r#"{"type":"key","code":30,"pressed":false}"#,
                Command::Key {
                    code: 30,
                    pressed: false,
                },
            ),
            (
                r#"{"type":"keymap","layout":"gb"}"#,
                Command::Keymap {
                    layout: "gb".into(),
                    variant: String::new(),
                    model: String::new(),
                    options: String::new(),
                },
            ),
            (r#"{"type":"quit"}"#, Command::Quit),
            (r#"{"type":"close","id":7}"#, Command::Close { id: 7 }),
            (
                r#"{"type":"captureFrame","path":"/state/frame.png"}"#,
                Command::CaptureFrame {
                    path: "/state/frame.png".into(),
                },
            ),
        ];
        for (line, expected) in cases {
            assert_eq!(Command::parse(line), Ok(expected), "{line}");
        }
    }

    #[test]
    fn rejects_malformed_commands() {
        for line in [
            "",
            "keyframe",
            r#"{"type":"teleport"}"#,
            r#"{"type":"resize","width":-1,"height":2}"#,
            r#"{"type":"key","code":30}"#,
            r#"{"type":"bitrate","kbps":1,"extra":true}"#,
            r#"{"type":"captureFrame"}"#,
            r#"{"type":"close"}"#,
        ] {
            assert!(Command::parse(line).is_err(), "{line}");
        }
    }

    #[test]
    fn events_serialize_as_tagged_camel_case() {
        let json = serde_json::to_value(Event::Ready {
            capture: CaptureBackend::ExtImageCopyCapture,
            target: CaptureTarget::Window,
            encoder: "x264enc".into(),
            width: 640,
            height: 480,
            cursor_tracking: true,
            x11_display: Some(":4".into()),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "type": "ready",
                "capture": "extImageCopyCapture",
                "target": "window",
                "encoder": "x264enc",
                "width": 640,
                "height": 480,
                "cursorTracking": true,
                "x11Display": ":4",
            })
        );
        assert_eq!(
            serde_json::to_value(Event::FrameCaptured {
                path: "/s/f.png".into(),
                width: 800,
                height: 600
            })
            .unwrap(),
            serde_json::json!({"type": "frameCaptured", "path": "/s/f.png", "width": 800, "height": 600})
        );
        assert_eq!(
            serde_json::to_value(Event::FrameCaptureFailed {
                path: "/s/f.png".into(),
                message: "no".into()
            })
            .unwrap(),
            serde_json::json!({"type": "frameCaptureFailed", "path": "/s/f.png", "message": "no"})
        );
        assert_eq!(
            serde_json::to_value(Event::WindowCaptured {
                title: "td".into(),
                app_id: "steam_proton".into()
            })
            .unwrap(),
            serde_json::json!({"type": "windowCaptured", "title": "td", "appId": "steam_proton"})
        );
        assert_eq!(
            serde_json::to_value(Event::Windows {
                windows: vec![
                    ListedWindow {
                        id: 1,
                        title: "* box - FreeCAD 26.3.0".into(),
                        app_id: "org.freecad.FreeCAD".into(),
                        parent: None,
                        main: true,
                    },
                    ListedWindow {
                        id: 4,
                        title: "Unsaved Document".into(),
                        app_id: "org.freecad.FreeCAD".into(),
                        parent: Some(1),
                        main: false,
                    },
                ]
            })
            .unwrap(),
            serde_json::json!({"type": "windows", "windows": [
                {"id": 1, "title": "* box - FreeCAD 26.3.0", "appId": "org.freecad.FreeCAD", "parent": null, "main": true},
                {"id": 4, "title": "Unsaved Document", "appId": "org.freecad.FreeCAD", "parent": 1, "main": false},
            ]})
        );
        assert_eq!(
            serde_json::to_value(Event::Closing {
                id: 7,
                window: Some(1)
            })
            .unwrap(),
            serde_json::json!({"type": "closing", "id": 7, "window": 1})
        );
        assert_eq!(
            serde_json::to_value(Event::Closing {
                id: 8,
                window: None
            })
            .unwrap(),
            serde_json::json!({"type": "closing", "id": 8, "window": null})
        );
        assert_eq!(
            serde_json::to_value(Event::Exited {
                process: ChildProcess::Blender,
                code: Some(0),
                signal: None,
                output: Vec::new(),
            })
            .unwrap(),
            serde_json::json!({"type": "exited", "process": "blender", "code": 0, "signal": null})
        );
        assert_eq!(
            serde_json::to_value(Event::Exited {
                process: ChildProcess::Blender,
                code: Some(0),
                signal: None,
                output: vec!["X Error of failed request:  BadWindow".into()],
            })
            .unwrap()["output"],
            serde_json::json!(["X Error of failed request:  BadWindow"])
        );
    }

    #[test]
    fn packets_round_trip() {
        let mut stream = Vec::new();
        write_event(&mut stream, &Event::CursorLeave).unwrap();
        write_video(&mut stream, true, false, 33_000, &[0, 0, 0, 1, 0x65, 0xaa]).unwrap();
        write_video(&mut stream, false, true, 66_000, &[0, 0, 0, 1, 0x41]).unwrap();

        let mut reader = stream.as_slice();
        assert_eq!(
            read_packet(&mut reader).unwrap(),
            Some(Packet::Event(serde_json::json!({"type": "cursorLeave"})))
        );
        assert_eq!(
            read_packet(&mut reader).unwrap(),
            Some(Packet::Video {
                key: true,
                settle: false,
                pts_us: 33_000,
                access_unit: vec![0, 0, 0, 1, 0x65, 0xaa]
            })
        );
        assert_eq!(
            read_packet(&mut reader).unwrap(),
            Some(Packet::Video {
                key: false,
                settle: true,
                pts_us: 66_000,
                access_unit: vec![0, 0, 0, 1, 0x41]
            })
        );
        assert_eq!(read_packet(&mut reader).unwrap(), None);
    }

    #[test]
    fn video_payload_is_a_device_stream_semu_packet() {
        let mut stream = Vec::new();
        write_video(&mut stream, true, true, 0x0102_0304_0506, &[9]).unwrap();
        let semu = &stream[5..];
        assert_eq!(&semu[0..4], b"SEMU");
        assert_eq!(semu[4], 1, "version");
        assert_eq!(semu[5], 0b11, "key and settle flags");
        assert_eq!(
            u64::from_be_bytes(semu[8..16].try_into().unwrap()),
            0x0102_0304_0506
        );
        assert_eq!(&semu[16..], &[9]);
    }
}
