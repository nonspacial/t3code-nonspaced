//! One Wayland connection to the hidden display that does capture, cursor tracking, virtual
//! pointer and keyboard input, and output resizing.

use std::io::Write;
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use wayland_client::globals::{GlobalList, GlobalListContents};
use wayland_client::protocol::{
    wl_buffer, wl_output, wl_pointer, wl_registry, wl_seat, wl_shm, wl_shm_pool,
};
use wayland_client::{
    Connection, Dispatch, QueueHandle, WEnum, delegate_noop, event_created_child,
};
use wayland_protocols::ext::image_capture_source::v1::client::{
    ext_image_capture_source_v1 as source,
    ext_output_image_capture_source_manager_v1 as output_sources,
};
use wayland_protocols::ext::image_copy_capture::v1::client::{
    ext_image_copy_capture_cursor_session_v1 as cursor_session,
    ext_image_copy_capture_frame_v1 as capture_frame,
    ext_image_copy_capture_manager_v1 as capture_manager,
    ext_image_copy_capture_session_v1 as capture_session,
};
use wayland_protocols::wp::linux_dmabuf::zv1::client::{
    zwp_linux_buffer_params_v1 as dmabuf_params, zwp_linux_dmabuf_v1 as dmabuf,
};
use wayland_protocols_misc::zwp_virtual_keyboard_v1::client::{
    zwp_virtual_keyboard_manager_v1 as keyboard_manager,
    zwp_virtual_keyboard_v1 as virtual_keyboard,
};
use wayland_protocols_wlr::foreign_toplevel::v1::client::{
    zwlr_foreign_toplevel_handle_v1 as wlr_toplevel,
    zwlr_foreign_toplevel_manager_v1 as wlr_toplevel_manager,
};
use wayland_protocols_wlr::output_management::v1::client::{
    zwlr_output_configuration_head_v1 as configuration_head,
    zwlr_output_configuration_v1 as configuration, zwlr_output_head_v1 as output_head,
    zwlr_output_manager_v1 as output_manager, zwlr_output_mode_v1 as output_mode,
};
use wayland_protocols_wlr::screencopy::v1::client::{
    zwlr_screencopy_frame_v1 as screencopy_frame, zwlr_screencopy_manager_v1 as screencopy_manager,
};
use wayland_protocols_wlr::virtual_pointer::v1::client::{
    zwlr_virtual_pointer_manager_v1 as pointer_manager, zwlr_virtual_pointer_v1 as virtual_pointer,
};

use crate::control::{
    Axis, AxisSource, CaptureBackend, CaptureTarget, Command, Event, ListedWindow,
};
use crate::display::{WindowFacts, WindowRule, main_window};
use crate::encoder::{Encoder, Frame, SETTLE_DELAY, SETTLE_FRAMES, Settle};
use crate::gbm;
use crate::keyboard::Keyboard;
use crate::snapshot::{EventSink, FrameWriter, Pixels};

const DRM_FORMAT_XRGB8888: u32 = 0x3432_5258;
const DRM_FORMAT_MOD_INVALID: u64 = 0x00ff_ffff_ffff_ffff;
const NOTHING_TO_SHOW: &str =
    "the display shows nothing yet: the stream waits for the window rule's window to fill it";
/// Enough for GStreamer to hold three (queued in `appsrc`, encoding, kept for settle frames)
/// while the compositor fills a fourth; `capture_next` skips any it still holds.
const CAPTURE_BUFFERS: usize = 4;
const CAPTURE_RETRY: Duration = Duration::from_millis(4);
const XKB_V1: u32 = 1;

/// The first buffer at or after `start`, round-robin, that GStreamer is not still reading.
fn next_free(start: usize, count: usize, busy: impl Fn(usize) -> bool) -> Option<usize> {
    (0..count)
        .map(|offset| (start + offset) % count)
        .find(|index| !busy(*index))
}

/// GStreamer's name for a `wl_shm` format, by byte order in memory.
pub fn shm_gst_format(format: u32) -> Option<&'static str> {
    use wl_shm::Format;
    let format = Format::try_from(format).ok()?;
    Some(match format {
        Format::Xrgb8888 => "BGRx",
        Format::Argb8888 => "BGRA",
        Format::Xbgr8888 => "RGBx",
        Format::Abgr8888 => "RGBA",
        Format::Bgr888 => "RGB",
        Format::Rgb888 => "BGR",
        _ => return None,
    })
}

/// A screencopy buffer offer: format, width, height, stride.
type Offer = (u32, u32, u32, u32);

/// The offer to take, given one more: the first GStreamer can read, or XRGB8888 when offered.
fn better_offer(current: Option<Offer>, offer: Offer) -> Option<Offer> {
    let usable = shm_gst_format(offer.0).is_some();
    if usable && (current.is_none() || offer.0 == wl_shm::Format::Xrgb8888 as u32) {
        Some(offer)
    } else {
        current
    }
}

/// The display size to use for a requested one: 4:2:0 encoders need even dimensions, so odd
/// ones round down. `None` when the request is unusable.
pub fn even_size(width: u32, height: u32) -> Option<(u32, u32)> {
    let valid = |n: u32| (2..=8192).contains(&n);
    (valid(width) && valid(height)).then_some((width & !1, height & !1))
}

fn bytes_per_pixel(format: u32) -> u32 {
    if matches!(shm_gst_format(format), Some("RGB" | "BGR")) {
        3
    } else {
        4
    }
}

fn memfd(name: &std::ffi::CStr, size: usize) -> std::io::Result<OwnedFd> {
    let fd = unsafe { libc::memfd_create(name.as_ptr(), libc::MFD_CLOEXEC) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    std::fs::File::from(fd.try_clone()?).set_len(size as u64)?;
    Ok(fd)
}

enum Memory {
    Shm {
        map: memmap2::MmapMut,
        format: u32,
        _fd: OwnedFd,
    },
    DmaBuf {
        plane: gbm::Plane,
        _bo: gbm::Bo,
        busy: Arc<AtomicBool>,
    },
}

struct Buffer {
    wl: wl_buffer::WlBuffer,
    memory: Memory,
    width: u32,
    height: u32,
    stride: u32,
}

impl Drop for Buffer {
    fn drop(&mut self) {
        self.wl.destroy();
    }
}

impl Buffer {
    fn busy(&self) -> bool {
        matches!(&self.memory, Memory::DmaBuf { busy, .. } if busy.load(Ordering::Acquire))
    }

    fn matches(&self, width: u32, height: u32, stride: u32, format: u32) -> bool {
        (self.width, self.height, self.stride) == (width, height, stride)
            && matches!(self.memory, Memory::Shm { format: current, .. } if current == format)
    }

    fn same_pixels(&self, other: &Buffer) -> bool {
        match (&self.memory, &other.memory) {
            (
                Memory::Shm {
                    map: a, format: fa, ..
                },
                Memory::Shm {
                    map: b, format: fb, ..
                },
            ) => {
                fa == fb
                    && (self.width, self.height, self.stride)
                        == (other.width, other.height, other.stride)
                    && a[..] == b[..]
            }
            _ => false,
        }
    }

    fn frame(&self) -> Frame<'_> {
        match &self.memory {
            Memory::Shm { map, format, .. } => Frame::System {
                data: map,
                format: shm_gst_format(*format).unwrap_or("BGRx"),
                width: self.width,
                height: self.height,
                stride: self.stride,
            },
            Memory::DmaBuf { plane, busy, .. } => Frame::DmaBuf {
                fd: &plane.fd,
                busy,
                size: plane.size,
                offset: plane.offset,
                stride: plane.stride,
                modifier: plane.modifier,
                width: self.width,
                height: self.height,
            },
        }
    }
}

#[derive(Default)]
struct Constraints {
    width: u32,
    height: u32,
    shm_formats: Vec<u32>,
    dmabuf_device: Option<u64>,
    dmabuf_modifiers: Vec<u64>,
}

enum Target {
    Output,
    /// The output, while this window (the viewport) fills it; see `State::streamable`.
    Viewport(wlr_toplevel::ZwlrForeignToplevelHandleV1),
}

struct ExtCapture {
    session: capture_session::ExtImageCopyCaptureSessionV1,
    pending: Constraints,
    constraints: Option<Constraints>,
    /// Bumped on every `done`; a frame that fails for its constraints only retries once newer
    /// constraints have arrived.
    generation: u32,
    stale: bool,
    buffers: Vec<Buffer>,
    next: usize,
    in_flight: Option<(capture_frame::ExtImageCopyCaptureFrameV1, usize, u32)>,
}

impl Drop for ExtCapture {
    fn drop(&mut self) {
        if let Some((frame, ..)) = self.in_flight.take() {
            frame.destroy();
        }
        self.session.destroy();
    }
}

struct Screencopy {
    frame: screencopy_frame::ZwlrScreencopyFrameV1,
    offer: Option<(u32, u32, u32, u32)>,
    full: bool,
}

struct ExtGlobals {
    manager: capture_manager::ExtImageCopyCaptureManagerV1,
    output_sources: output_sources::ExtOutputImageCaptureSourceManagerV1,
}

pub struct State {
    pub events: Vec<Event>,
    pub encoder: Encoder,
    pub settle: Settle,
    shm: wl_shm::WlShm,
    output: wl_output::WlOutput,
    output_size: (u32, u32),
    pending_output_size: (u32, u32),
    display_size: Option<std::path::PathBuf>,
    pointer: virtual_pointer::ZwlrVirtualPointerV1,
    keyboard: virtual_keyboard::ZwpVirtualKeyboardV1,
    xkb: Keyboard,
    output_manager: Option<output_manager::ZwlrOutputManagerV1>,
    output_serial: u32,
    heads: Vec<output_head::ZwlrOutputHeadV1>,
    ext: Option<ExtGlobals>,
    screencopy_manager: Option<screencopy_manager::ZwlrScreencopyManagerV1>,
    dmabuf: Option<dmabuf::ZwpLinuxDmabufV1>,
    gbm: Option<gbm::Device>,
    /// The program's windows, through wlr-foreign-toplevel-management, which can set them
    /// fullscreen or minimized.
    managed: Vec<ManagedToplevel>,
    rule: Option<WindowRule>,
    /// The program's first window has been listed.
    first_seen: bool,
    /// The id the next listed window gets.
    next_window_id: u32,
    /// The window list T3 last heard.
    reported: Vec<ListedWindow>,
    target: Option<Target>,
    ext_capture: Option<ExtCapture>,
    screencopy: Option<Screencopy>,
    /// Two buffers: the next copy lands in `screencopy_target`, the other holds the last frame
    /// sent. Older wlroots reports damage for pointer moves the copy never shows, so the
    /// fallback drops copies identical to the last frame sent.
    screencopy_buffers: [Option<Buffer>; 2],
    screencopy_target: usize,
    _cursor: Option<(
        cursor_session::ExtImageCopyCaptureCursorSessionV1,
        capture_session::ExtImageCopyCaptureSessionV1,
    )>,
    cursor_position: (i32, i32),
    cursor_entered: bool,
    paused: bool,
    capture_waiting: bool,
    /// The single-frame capture in flight, then those asked for meanwhile, each copied after it
    /// was asked for.
    snapshot: Option<Snapshot>,
    snapshots_waiting: std::collections::VecDeque<std::path::PathBuf>,
    frames: FrameWriter,
    t0: Instant,
}

pub struct Options {
    /// Rewritten with the output's size each time it changes, for a Wine desktop's program.
    pub display_size: Option<std::path::PathBuf>,
    pub rule: Option<WindowRule>,
    pub force_screencopy: bool,
    /// Where frames written off this thread report.
    pub events: EventSink,
}

/// One wlr-screencopy copy of the output, apart from the stream, written to `path` as a PNG.
struct Snapshot {
    frame: screencopy_frame::ZwlrScreencopyFrameV1,
    path: std::path::PathBuf,
    offer: Option<Offer>,
    buffer: Option<(wl_buffer::WlBuffer, memmap2::MmapMut)>,
    y_invert: bool,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        self.frame.destroy();
        if let Some((buffer, _)) = self.buffer.take() {
            buffer.destroy();
        }
    }
}

impl State {
    pub fn new(
        globals: &GlobalList,
        qh: &QueueHandle<State>,
        encoder: Encoder,
        options: Options,
    ) -> Result<State, String> {
        fn bind_error(name: &'static str) -> impl Fn(wayland_client::globals::BindError) -> String {
            move |error| format!("{name}: {error}")
        }
        let seat: wl_seat::WlSeat = globals.bind(qh, 1..=7, ()).map_err(bind_error("wl_seat"))?;
        let output: wl_output::WlOutput = globals
            .bind(qh, 1..=4, ())
            .map_err(bind_error("wl_output"))?;
        let shm: wl_shm::WlShm = globals.bind(qh, 1..=1, ()).map_err(bind_error("wl_shm"))?;
        let pointers: pointer_manager::ZwlrVirtualPointerManagerV1 = globals
            .bind(qh, 2..=2, ())
            .map_err(bind_error("zwlr_virtual_pointer_manager_v1"))?;
        let pointer =
            pointers.create_virtual_pointer_with_output(Some(&seat), Some(&output), qh, ());
        let keyboards: keyboard_manager::ZwpVirtualKeyboardManagerV1 = globals
            .bind(qh, 1..=1, ())
            .map_err(bind_error("zwp_virtual_keyboard_manager_v1"))?;
        let keyboard = keyboards.create_virtual_keyboard(&seat, qh, ());

        let ext = (!options.force_screencopy)
            .then(|| {
                Some(ExtGlobals {
                    manager: globals.bind(qh, 1..=1, ()).ok()?,
                    output_sources: globals.bind(qh, 1..=1, ()).ok()?,
                })
            })
            .flatten();
        let screencopy_manager = globals.bind(qh, 3..=3, ()).ok();
        if ext.is_none() && screencopy_manager.is_none() {
            return Err(
                "the compositor offers neither ext-image-copy-capture nor wlr-screencopy".into(),
            );
        }
        // Bound before the program starts, so the first window it lists is the program's first:
        // Blender's main window. Every program's windows are listed, rule or not, so T3 can ask
        // one to close and tell what happened.
        let toplevels_wanted = globals
            .bind::<wlr_toplevel_manager::ZwlrForeignToplevelManagerV1, _, _>(qh, 1..=3, ())
            .is_ok();

        let cursor = ext.as_ref().map(|ext| {
            let source = ext.output_sources.create_source(&output, qh, ());
            let seat_pointer = seat.get_pointer(qh, ());
            let cursor = ext
                .manager
                .create_pointer_cursor_session(&source, &seat_pointer, qh, ());
            // wlroots only reports enter/leave once the cursor's capture session exists.
            let session = cursor.get_capture_session(qh, CaptureKind::Cursor);
            (cursor, session)
        });

        let xkb = Keyboard::new("us", "", "", "")?;
        let mut state = State {
            events: Vec::new(),
            encoder,
            settle: Settle::new(SETTLE_DELAY, SETTLE_FRAMES),
            shm,
            output,
            output_size: (0, 0),
            pending_output_size: (0, 0),
            pointer,
            keyboard,
            xkb,
            output_manager: globals.bind(qh, 1..=4, ()).ok(),
            output_serial: 0,
            heads: Vec::new(),
            ext,
            screencopy_manager,
            dmabuf: globals.bind(qh, 3..=4, ()).ok(),
            gbm: None,
            managed: Vec::new(),
            rule: if toplevels_wanted { options.rule } else { None },
            first_seen: false,
            next_window_id: 1,
            reported: Vec::new(),
            target: None,
            ext_capture: None,
            screencopy: None,
            screencopy_buffers: [None, None],
            screencopy_target: 0,
            _cursor: cursor,
            cursor_position: (0, 0),
            cursor_entered: false,
            // Until a viewer shows the stream: no capture, and no encoder session held.
            paused: true,
            capture_waiting: false,
            snapshot: None,
            snapshots_waiting: std::collections::VecDeque::new(),
            frames: FrameWriter::new(options.events),
            display_size: options.display_size,
            t0: Instant::now(),
        };
        state.send_keymap()?;
        if state.rule.is_none() {
            state.target = Some(Target::Output);
        }
        Ok(state)
    }

    pub fn capture_backend(&self) -> CaptureBackend {
        if self.ext.is_some() {
            CaptureBackend::ExtImageCopyCapture
        } else {
            CaptureBackend::WlrScreencopy
        }
    }

    /// The window rule survives only when the compositor can list and manage its windows,
    /// whichever capture backend it offers.
    pub fn capture_target(&self) -> CaptureTarget {
        if self.rule.is_some() {
            CaptureTarget::Window
        } else {
            CaptureTarget::Output
        }
    }

    pub fn cursor_tracking(&self) -> bool {
        self._cursor.is_some()
    }

    pub fn output_size(&self) -> (u32, u32) {
        self.output_size
    }

    /// Starts capturing once the target is known; call after the first roundtrip.
    pub fn start(&mut self, qh: &QueueHandle<State>) {
        self.restart_capture(qh);
    }

    fn time(&self) -> u32 {
        self.t0.elapsed().as_millis() as u32
    }

    fn send_keymap(&mut self) -> Result<(), String> {
        let mut text = self.xkb.keymap_text().as_bytes().to_vec();
        text.push(0);
        let fd = memfd(c"t3-keymap", text.len()).map_err(|error| error.to_string())?;
        std::fs::File::from(fd.try_clone().map_err(|error| error.to_string())?)
            .write_all(&text)
            .map_err(|error| error.to_string())?;
        self.keyboard.keymap(XKB_V1, fd.as_fd(), text.len() as u32);
        Ok(())
    }

    pub fn handle(&mut self, command: Command, qh: &QueueHandle<State>) {
        let time = self.time();
        match command {
            Command::Keyframe => {
                self.encoder.request_keyframe();
                if !self.paused {
                    self.encoder.repeat_last();
                }
            }
            Command::Bitrate { kbps } => self.encoder.set_bitrate(kbps),
            Command::Pause => {
                self.paused = true;
                // Nobody is watching: no hardware session is held for this program.
                self.encoder.release();
                self.settle.cancel();
                self.ext_capture = None;
                if let Some(copy) = self.screencopy.take() {
                    copy.frame.destroy();
                }
            }
            Command::Resume => {
                if self.paused {
                    self.paused = false;
                    // A new pipeline's first frame is a keyframe.
                    self.restart_capture(qh);
                }
            }
            Command::Resize { width, height } => self.resize(width, height, qh),
            Command::PointerMotion { dx, dy } => {
                self.pointer.motion(time, dx, dy);
                self.pointer.frame();
            }
            Command::PointerPosition { x, y } => {
                let (width, height) = self.output_size;
                if width > 0 && height > 0 {
                    let x = x.clamp(0.0, (width - 1) as f64) as u32;
                    let y = y.clamp(0.0, (height - 1) as f64) as u32;
                    self.pointer.motion_absolute(time, x, y, width, height);
                    self.pointer.frame();
                }
            }
            Command::PointerButton { button, pressed } => {
                let state = if pressed {
                    wl_pointer::ButtonState::Pressed
                } else {
                    wl_pointer::ButtonState::Released
                };
                self.pointer.button(time, button, state);
                self.pointer.frame();
            }
            Command::PointerAxis {
                axis,
                value,
                discrete,
                source,
            } => {
                let axis = match axis {
                    Axis::Vertical => wl_pointer::Axis::VerticalScroll,
                    Axis::Horizontal => wl_pointer::Axis::HorizontalScroll,
                };
                self.pointer.axis_source(match source {
                    AxisSource::Wheel => wl_pointer::AxisSource::Wheel,
                    AxisSource::Finger => wl_pointer::AxisSource::Finger,
                    AxisSource::Continuous => wl_pointer::AxisSource::Continuous,
                });
                match discrete {
                    Some(steps) => self.pointer.axis_discrete(time, axis, value, steps),
                    None if value == 0.0 => self.pointer.axis_stop(time, axis),
                    None => self.pointer.axis(time, axis, value),
                }
                self.pointer.frame();
            }
            Command::Key { code, pressed } => {
                self.keyboard.key(time, code, u32::from(pressed));
                if let Some(modifiers) = self.xkb.key(code, pressed) {
                    self.keyboard.modifiers(
                        modifiers.depressed,
                        modifiers.latched,
                        modifiers.locked,
                        modifiers.group,
                    );
                }
            }
            Command::Keymap {
                layout,
                variant,
                model,
                options,
            } => match Keyboard::new(&layout, &variant, &model, &options) {
                Ok(xkb) => {
                    self.xkb = xkb;
                    if let Err(message) = self.send_keymap() {
                        self.events.push(Event::Error { message });
                    }
                }
                Err(message) => self.events.push(Event::Error { message }),
            },
            Command::CaptureFrame { path } => {
                self.snapshots_waiting.push_back(path);
                self.next_snapshot(qh);
            }
            Command::Close { id } => self.close_main(id),
            Command::Quit | Command::Detach => {}
        }
    }

    /// Starts the next single-frame capture unless one is in flight. It copies the output as it
    /// is now, damaged or not, and never touches the stream; but only what the stream would show,
    /// which with a window rule is nothing until its window fills the display.
    fn next_snapshot(&mut self, qh: &QueueHandle<State>) {
        if self.snapshot.is_some() {
            return;
        }
        if !self.streamable() {
            return self.cancel_snapshots(NOTHING_TO_SHOW);
        }
        let Some(path) = self.snapshots_waiting.pop_front() else {
            return;
        };
        let Some(manager) = self.screencopy_manager.as_ref() else {
            self.events.push(Event::FrameCaptureFailed {
                path,
                message: "the compositor does not offer wlr-screencopy".into(),
            });
            return self.next_snapshot(qh);
        };
        let frame = manager.capture_output(0, &self.output, qh, ());
        self.snapshot = Some(Snapshot {
            frame,
            path,
            offer: None,
            buffer: None,
            y_invert: false,
        });
    }

    fn fail_snapshot(&mut self, message: &str, qh: &QueueHandle<State>) {
        if let Some(snapshot) = self.snapshot.take() {
            self.events.push(Event::FrameCaptureFailed {
                path: snapshot.path.clone(),
                message: message.into(),
            });
        }
        self.next_snapshot(qh);
    }

    /// Answers the capture in flight and every one waiting: the stream stopped showing anything.
    fn cancel_snapshots(&mut self, message: &str) {
        let in_flight = self.snapshot.take().map(|snapshot| snapshot.path.clone());
        for path in in_flight
            .into_iter()
            .chain(self.snapshots_waiting.drain(..))
        {
            self.events.push(Event::FrameCaptureFailed {
                path,
                message: message.into(),
            });
        }
    }

    pub fn resize(&mut self, width: u32, height: u32, qh: &QueueHandle<State>) {
        let (Some(manager), Some(head)) = (self.output_manager.as_ref(), self.heads.first()) else {
            self.events.push(Event::Error {
                message: "the compositor cannot resize its output".into(),
            });
            return;
        };
        let Some((width, height)) = even_size(width, height) else {
            self.events.push(Event::Error {
                message: format!("invalid size {width}x{height}"),
            });
            return;
        };
        let config = manager.create_configuration(self.output_serial, qh, ());
        let head = config.enable_head(head, qh, ());
        head.set_custom_mode(width as i32, height as i32, 0);
        config.apply();
    }

    /// Reports a cursor `enter` once the batch it arrived in, which may move it, is dispatched.
    pub fn flush_cursor(&mut self) {
        if std::mem::take(&mut self.cursor_entered) {
            let (x, y) = self.cursor_position;
            self.events.push(Event::CursorEnter { x, y });
        }
    }

    /// Sends a settle frame when one is due.
    pub fn tick(&mut self, now: Instant, qh: &QueueHandle<State>) {
        if !self.paused && self.encoder.needs_tick() {
            self.encoder.recover();
        }
        if self.encoder.take_capture_stale() && !self.paused {
            self.restart_stream(qh);
        }
        self.say_encoder();
        if !self.paused && self.settle.poll(now) {
            self.encoder.settle();
        }
        if std::mem::take(&mut self.capture_waiting) {
            self.capture_next(qh);
        }
    }

    /// How soon the loop must call `tick` again.
    pub fn next_tick(&self, now: Instant) -> Option<Duration> {
        let settle = self
            .settle
            .deadline()
            .map(|deadline| deadline.saturating_duration_since(now));
        let retry = (self.capture_waiting || (!self.paused && self.encoder.needs_tick()))
            .then_some(CAPTURE_RETRY);
        settle.into_iter().chain(retry).min()
    }

    fn restart_capture(&mut self, qh: &QueueHandle<State>) {
        if self.paused || !self.streamable() {
            return;
        }
        if let Some(ext) = self.ext.as_ref() {
            let source = ext.output_sources.create_source(&self.output, qh, ());
            // No paint_cursors: with it the cursor session reports leave and never comes back.
            let session = ext.manager.create_session(
                &source,
                capture_manager::Options::empty(),
                qh,
                CaptureKind::Main,
            );
            source.destroy();
            self.ext_capture = Some(ExtCapture {
                session,
                pending: Constraints::default(),
                constraints: None,
                generation: 0,
                stale: true,
                buffers: Vec::new(),
                next: 0,
                in_flight: None,
            });
        } else {
            self.request_screencopy(true, qh);
        }
    }

    fn request_screencopy(&mut self, full: bool, qh: &QueueHandle<State>) {
        if self.paused || self.screencopy.is_some() || !self.streamable() {
            return;
        }
        let Some(manager) = self.screencopy_manager.as_ref() else {
            return;
        };
        let frame = manager.capture_output(0, &self.output, qh, ());
        self.screencopy = Some(Screencopy {
            frame,
            offer: None,
            full,
        });
    }

    fn allocate(&mut self, constraints: &Constraints, qh: &QueueHandle<State>) -> Vec<Buffer> {
        let dmabuf = if self.encoder.kind.wants_dmabuf() {
            self.allocate_dmabuf(constraints, qh)
        } else {
            None
        };
        dmabuf.unwrap_or_else(|| {
            let preferred = [
                wl_shm::Format::Xrgb8888,
                wl_shm::Format::Xbgr8888,
                wl_shm::Format::Argb8888,
                wl_shm::Format::Abgr8888,
            ]
            .into_iter()
            .map(|format| format as u32)
            .find(|format| constraints.shm_formats.contains(format))
            .or_else(|| {
                constraints
                    .shm_formats
                    .iter()
                    .copied()
                    .find(|format| shm_gst_format(*format).is_some())
            });
            let Some(format) = preferred else {
                return Vec::new();
            };
            let stride = constraints.width * bytes_per_pixel(format);
            (0..CAPTURE_BUFFERS)
                .filter_map(|_| {
                    self.shm_buffer(constraints.width, constraints.height, stride, format, qh)
                })
                .collect()
        })
    }

    fn allocate_dmabuf(
        &mut self,
        constraints: &Constraints,
        qh: &QueueHandle<State>,
    ) -> Option<Vec<Buffer>> {
        let dmabuf = self.dmabuf.as_ref()?;
        if self.gbm.is_none() {
            self.gbm = gbm::Device::open(constraints.dmabuf_device?);
        }
        let device = self.gbm.as_ref()?;
        let mut buffers = Vec::new();
        for _ in 0..CAPTURE_BUFFERS {
            let (bo, plane) = device.allocate(
                constraints.width,
                constraints.height,
                DRM_FORMAT_XRGB8888,
                &constraints.dmabuf_modifiers,
            )?;
            let params = dmabuf.create_params(qh, ());
            params.add(
                plane.fd.as_fd(),
                0,
                plane.offset,
                plane.stride,
                (plane.modifier >> 32) as u32,
                plane.modifier as u32,
            );
            let wl = params.create_immed(
                constraints.width as i32,
                constraints.height as i32,
                DRM_FORMAT_XRGB8888,
                dmabuf_params::Flags::empty(),
                qh,
                (),
            );
            params.destroy();
            let stride = plane.stride;
            buffers.push(Buffer {
                wl,
                memory: Memory::DmaBuf {
                    plane,
                    _bo: bo,
                    busy: Arc::new(AtomicBool::new(false)),
                },
                width: constraints.width,
                height: constraints.height,
                stride,
            });
        }
        Some(buffers)
    }

    fn shm_buffer(
        &self,
        width: u32,
        height: u32,
        stride: u32,
        format: u32,
        qh: &QueueHandle<State>,
    ) -> Option<Buffer> {
        let (wl, map, fd) = self.shm_memory(width, height, stride, format, qh)?;
        Some(Buffer {
            wl,
            memory: Memory::Shm {
                map,
                format,
                _fd: fd,
            },
            width,
            height,
            stride,
        })
    }

    fn shm_memory(
        &self,
        width: u32,
        height: u32,
        stride: u32,
        format: u32,
        qh: &QueueHandle<State>,
    ) -> Option<(wl_buffer::WlBuffer, memmap2::MmapMut, OwnedFd)> {
        let size = (stride * height) as usize;
        let fd = memfd(c"t3-capture", size).ok()?;
        let map = unsafe { memmap2::MmapMut::map_mut(&std::fs::File::from(fd.try_clone().ok()?)) }
            .ok()?;
        let pool = self.shm.create_pool(fd.as_fd(), size as i32, qh, ());
        let wl = pool.create_buffer(
            0,
            width as i32,
            height as i32,
            stride as i32,
            wl_shm::Format::try_from(format).ok()?,
            qh,
            (),
        );
        pool.destroy();
        Some((wl, map, fd))
    }

    fn capture_next(&mut self, qh: &QueueHandle<State>) {
        if self.paused {
            return;
        }
        let Some(capture) = self.ext_capture.as_mut() else {
            return;
        };
        if capture.in_flight.is_some() {
            return;
        }
        if capture.stale || capture.buffers.is_empty() {
            let Some(constraints) = capture.constraints.take() else {
                return;
            };
            capture.buffers.clear();
            let buffers = self.allocate(&constraints, qh);
            let capture = self.ext_capture.as_mut().unwrap();
            capture.constraints = Some(constraints);
            capture.buffers = buffers;
            capture.next = 0;
            capture.stale = false;
            if capture.buffers.is_empty() {
                self.events.push(Event::Error {
                    message: "no usable capture buffer format".into(),
                });
                return;
            }
        }
        let capture = self.ext_capture.as_mut().unwrap();
        let Some(index) = next_free(capture.next, capture.buffers.len(), |index| {
            capture.buffers[index].busy()
        }) else {
            // Every buffer is still in GStreamer's hands; `tick` tries again shortly.
            self.capture_waiting = true;
            return;
        };
        self.capture_waiting = false;
        capture.next = (index + 1) % capture.buffers.len();
        let buffer = &capture.buffers[index];
        let frame = capture.session.create_frame(qh, CaptureKind::Main);
        frame.attach_buffer(&buffer.wl);
        frame.damage_buffer(0, 0, buffer.width as i32, buffer.height as i32);
        frame.capture();
        capture.in_flight = Some((frame, index, capture.generation));
    }

    fn encode(&mut self, frame: Frame) {
        let size = match frame {
            Frame::System { width, height, .. } | Frame::DmaBuf { width, height, .. } => {
                (width, height)
            }
        };
        if self.encoder.push(&frame) {
            self.events.push(Event::FrameSize {
                width: size.0,
                height: size.1,
            });
        }
        self.settle.on_frame(Instant::now());
    }

    /// Says when the encoder changed from the one last said.
    fn say_encoder(&mut self) {
        let Some(kind) = self.encoder.take_changed() else {
            return;
        };
        self.events.push(Event::Encoder {
            encoder: kind.element().into(),
            software: kind.software(),
        });
    }

    /// Capture starts again, with buffers the current encoder takes; its first frame is new.
    fn restart_stream(&mut self, qh: &QueueHandle<State>) {
        self.ext_capture = None;
        if let Some(copy) = self.screencopy.take() {
            copy.frame.destroy();
        }
        self.restart_capture(qh);
    }

    /// The whole output is streamed, so other windows show where they float. With a window rule,
    /// only while its window fills the output, and with `hide_first_window` only while the
    /// program's first window (Blender's main window, with its menu bar) is minimized: it never
    /// reaches a frame, even for an instant.
    fn streamable(&self) -> bool {
        match &self.target {
            Some(Target::Output) => true,
            Some(Target::Viewport(handle)) => {
                let viewport = self
                    .managed
                    .iter()
                    .find(|managed| &managed.handle == handle);
                let hide_first = self
                    .rule
                    .as_ref()
                    .is_some_and(|rule| rule.hide_first_window);
                viewport.is_some_and(|viewport| viewport.fullscreen)
                    && (!hide_first
                        || self
                            .managed
                            .iter()
                            .all(|managed| !managed.first || managed.minimized))
            }
            None => false,
        }
    }

    /// Starts or stops capture as `streamable` changes, on either backend. Single frames stop too,
    /// even while the stream is paused.
    fn sync_capture(&mut self, qh: &QueueHandle<State>) {
        if !self.streamable() {
            self.cancel_snapshots(NOTHING_TO_SHOW);
        }
        let capturing = self.ext_capture.is_some() || self.screencopy.is_some();
        if self.streamable() && !capturing {
            self.restart_capture(qh);
        } else if !self.streamable() && capturing {
            self.stop_capture();
        }
    }

    fn stop_capture(&mut self) {
        self.cancel_snapshots(NOTHING_TO_SHOW);
        self.ext_capture = None;
        if let Some(copy) = self.screencopy.take() {
            copy.frame.destroy();
        }
        self.settle.cancel();
    }

    fn match_toplevel(&mut self) {
        if self.target.is_some() {
            return;
        }
        let Some(rule) = self.rule.as_ref() else {
            return;
        };
        let Some(viewport) = self
            .managed
            .iter()
            .find(|managed| rule.matches(&managed.facts()))
        else {
            return;
        };
        self.events.push(Event::WindowCaptured {
            title: viewport.title.clone(),
            app_id: viewport.app_id.clone(),
        });
        self.target = Some(Target::Viewport(viewport.handle.clone()));
    }

    /// The window a close goes to; see `main_window`.
    fn main_id(&self) -> Option<u32> {
        let captured = match &self.target {
            Some(Target::Viewport(handle)) => self
                .managed
                .iter()
                .find(|managed| &managed.handle == handle)
                .map(|managed| managed.id),
            _ => None,
        };
        main_window(
            self.managed
                .iter()
                .map(|managed| (managed.id, managed.facts())),
            self.rule.as_ref(),
            captured,
        )
    }

    fn close_main(&mut self, id: u64) {
        let main = self
            .main_id()
            .and_then(|id| self.managed.iter().find(|managed| managed.id == id));
        if let Some(managed) = main {
            managed.handle.close();
        }
        self.events.push(Event::Closing {
            id,
            window: main.map(|managed| managed.id),
        });
    }

    /// Tells T3 the window list once it differs from what T3 last heard.
    fn report_windows(&mut self) {
        let main = self.main_id();
        let windows: Vec<ListedWindow> = self
            .managed
            .iter()
            .map(|managed| ListedWindow {
                id: managed.id,
                title: managed.title.clone(),
                app_id: managed.app_id.clone(),
                parent: managed.parent,
                main: Some(managed.id) == main,
            })
            .collect();
        if windows != self.reported {
            self.reported = windows.clone();
            self.events.push(Event::Windows { windows });
        }
    }

    fn viewport_closed(&mut self) {
        self.target = None;
        self.events.push(Event::WindowClosed);
        self.match_toplevel();
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CaptureKind {
    Main,
    Cursor,
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for State {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<wl_output::WlOutput, ()> for State {
    fn event(
        state: &mut Self,
        _: &wl_output::WlOutput,
        event: wl_output::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            wl_output::Event::Mode {
                flags: WEnum::Value(flags),
                width,
                height,
                ..
            } if flags.contains(wl_output::Mode::Current) => {
                state.pending_output_size = (width as u32, height as u32);
            }
            wl_output::Event::Done if state.pending_output_size != state.output_size => {
                let first = state.output_size == (0, 0);
                state.output_size = state.pending_output_size;
                if let Some(path) = &state.display_size {
                    let (width, height) = state.output_size;
                    if let Err(error) = crate::display::write_display_size(path, width, height) {
                        state.events.push(Event::Error {
                            message: format!("could not write the display size: {error}"),
                        });
                    }
                }
                if !first {
                    let (width, height) = state.output_size;
                    state.events.push(Event::Resized { width, height });
                    // labwc keeps a floating window's size as the output shrinks.
                    let time = state.time();
                    state.keyboard.key(time, crate::display::REFIT_KEY, 1);
                    state.keyboard.key(time, crate::display::REFIT_KEY, 0);
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<capture_session::ExtImageCopyCaptureSessionV1, CaptureKind> for State {
    fn event(
        state: &mut Self,
        session: &capture_session::ExtImageCopyCaptureSessionV1,
        event: capture_session::Event,
        kind: &CaptureKind,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if *kind != CaptureKind::Main {
            return;
        }
        let Some(capture) = state
            .ext_capture
            .as_mut()
            .filter(|capture| &capture.session == session)
        else {
            return;
        };
        match event {
            capture_session::Event::BufferSize { width, height } => {
                capture.pending.width = width;
                capture.pending.height = height;
            }
            capture_session::Event::ShmFormat {
                format: WEnum::Value(format),
            } => capture.pending.shm_formats.push(format as u32),
            capture_session::Event::DmabufDevice { device } => {
                capture.pending.dmabuf_device = device
                    .get(..8)
                    .map(|bytes| u64::from_ne_bytes(bytes.try_into().unwrap()));
            }
            capture_session::Event::DmabufFormat { format, modifiers }
                if format == DRM_FORMAT_XRGB8888 =>
            {
                capture.pending.dmabuf_modifiers = modifiers
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .map(|chunk| u64::from_ne_bytes(*chunk))
                    .filter(|modifier| *modifier != DRM_FORMAT_MOD_INVALID)
                    .collect();
            }
            capture_session::Event::Done => {
                capture.constraints = Some(std::mem::take(&mut capture.pending));
                capture.generation += 1;
                capture.stale = true;
                state.capture_next(qh);
            }
            capture_session::Event::Stopped => {
                state.ext_capture = None;
                state.settle.cancel();
            }
            _ => {}
        }
    }
}

impl Dispatch<capture_frame::ExtImageCopyCaptureFrameV1, CaptureKind> for State {
    fn event(
        state: &mut Self,
        frame: &capture_frame::ExtImageCopyCaptureFrameV1,
        event: capture_frame::Event,
        _: &CaptureKind,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let Some(capture) = state.ext_capture.as_mut() else {
            return;
        };
        let Some((index, generation)) = capture
            .in_flight
            .as_ref()
            .filter(|(current, ..)| current == frame)
            .map(|(_, index, generation)| (*index, *generation))
        else {
            return;
        };
        match event {
            capture_frame::Event::Ready => {
                capture.in_flight = None;
                frame.destroy();
                let capture = state.ext_capture.take().unwrap();
                state.encode(capture.buffers[index].frame());
                state.ext_capture = Some(capture);
                state.capture_next(qh);
            }
            capture_frame::Event::Failed { reason } => {
                capture.in_flight = None;
                frame.destroy();
                match reason {
                    // New constraints (e.g. after a resize) come with their own `done`.
                    WEnum::Value(capture_frame::FailureReason::BufferConstraints)
                        if capture.generation == generation =>
                    {
                        capture.stale = true
                    }
                    WEnum::Value(capture_frame::FailureReason::Stopped) => {}
                    _ => state.capture_next(qh),
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<cursor_session::ExtImageCopyCaptureCursorSessionV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &cursor_session::ExtImageCopyCaptureCursorSessionV1,
        event: cursor_session::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            cursor_session::Event::Leave => state.events.push(Event::CursorLeave),
            cursor_session::Event::Enter => state.cursor_entered = true,
            // Only sent when it changes, possibly just after `enter`; see `flush_cursor`.
            cursor_session::Event::Position { x, y } => state.cursor_position = (x, y),
            _ => {}
        }
    }
}

impl Dispatch<screencopy_frame::ZwlrScreencopyFrameV1, ()> for State {
    fn event(
        state: &mut Self,
        frame: &screencopy_frame::ZwlrScreencopyFrameV1,
        event: screencopy_frame::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if state
            .snapshot
            .as_ref()
            .is_some_and(|snapshot| &snapshot.frame == frame)
        {
            return state.snapshot_event(event, qh);
        }
        let Some(copy) = state
            .screencopy
            .as_mut()
            .filter(|copy| &copy.frame == frame)
        else {
            return;
        };
        match event {
            screencopy_frame::Event::Buffer {
                format: WEnum::Value(format),
                width,
                height,
                stride,
            } => {
                copy.offer = better_offer(copy.offer, (format as u32, width, height, stride));
            }
            screencopy_frame::Event::BufferDone => {
                let Some((format, width, height, stride)) = copy.offer else {
                    state.events.push(Event::Error {
                        message: "no usable screencopy format".into(),
                    });
                    return;
                };
                let full = copy.full;
                let target = state.screencopy_target;
                let reusable = state.screencopy_buffers[target]
                    .as_ref()
                    .is_some_and(|buffer| buffer.matches(width, height, stride, format));
                if !reusable {
                    state.screencopy_buffers[target] =
                        state.shm_buffer(width, height, stride, format, qh);
                }
                let Some(buffer) = state.screencopy_buffers[target].as_ref() else {
                    return;
                };
                if full {
                    frame.copy(&buffer.wl)
                } else {
                    frame.copy_with_damage(&buffer.wl)
                }
            }
            screencopy_frame::Event::Ready { .. } => {
                let full = copy.full;
                state.screencopy = None;
                frame.destroy();
                let target = state.screencopy_target;
                let [first, second] = &state.screencopy_buffers;
                let (copied, previous) = if target == 0 {
                    (first, second)
                } else {
                    (second, first)
                };
                let unchanged = !full
                    && copied
                        .as_ref()
                        .zip(previous.as_ref())
                        .is_some_and(|(copied, previous)| copied.same_pixels(previous));
                if !unchanged && let Some(buffer) = state.screencopy_buffers[target].take() {
                    state.encode(buffer.frame());
                    state.screencopy_buffers[target] = Some(buffer);
                    state.screencopy_target = 1 - target;
                }
                state.request_screencopy(false, qh);
            }
            screencopy_frame::Event::Failed => {
                state.screencopy = None;
                frame.destroy();
                state.request_screencopy(true, qh);
            }
            _ => {}
        }
    }
}

impl Dispatch<output_manager::ZwlrOutputManagerV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &output_manager::ZwlrOutputManagerV1,
        event: output_manager::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            output_manager::Event::Head { head } => state.heads.push(head),
            output_manager::Event::Done { serial } => state.output_serial = serial,
            _ => {}
        }
    }
    event_created_child!(State, output_manager::ZwlrOutputManagerV1, [output_manager::EVT_HEAD_OPCODE => (output_head::ZwlrOutputHeadV1, ())]);
}

impl Dispatch<output_head::ZwlrOutputHeadV1, ()> for State {
    fn event(
        state: &mut Self,
        head: &output_head::ZwlrOutputHeadV1,
        event: output_head::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let output_head::Event::Finished = event {
            state.heads.retain(|current| current != head);
        }
    }
    event_created_child!(State, output_head::ZwlrOutputHeadV1, [output_head::EVT_MODE_OPCODE => (output_mode::ZwlrOutputModeV1, ())]);
}

impl Dispatch<configuration::ZwlrOutputConfigurationV1, ()> for State {
    fn event(
        state: &mut Self,
        config: &configuration::ZwlrOutputConfigurationV1,
        event: configuration::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            configuration::Event::Failed => state.events.push(Event::Error {
                message: "the compositor refused the resize".into(),
            }),
            configuration::Event::Cancelled => state.events.push(Event::Error {
                message: "the resize was cancelled; try again".into(),
            }),
            _ => {}
        }
        config.destroy();
    }
}

struct ManagedToplevel {
    handle: wlr_toplevel::ZwlrForeignToplevelHandleV1,
    title: String,
    app_id: String,
    /// The helper's id for this window, new each time one maps.
    id: u32,
    /// The window that owns this one, a dialog's (X11: `WM_TRANSIENT_FOR`), by its id.
    parent: Option<u32>,
    fullscreen: bool,
    minimized: bool,
    /// The program's first window.
    first: bool,
}

impl ManagedToplevel {
    fn facts(&self) -> WindowFacts<'_> {
        WindowFacts {
            title: &self.title,
            app_id: &self.app_id,
            first: self.first,
            parent: self.parent.is_some(),
        }
    }
}

impl State {
    fn snapshot_event(&mut self, event: screencopy_frame::Event, qh: &QueueHandle<State>) {
        let snapshot = self.snapshot.as_mut().unwrap();
        match event {
            screencopy_frame::Event::Buffer {
                format: WEnum::Value(format),
                width,
                height,
                stride,
            } => {
                snapshot.offer =
                    better_offer(snapshot.offer, (format as u32, width, height, stride))
            }
            screencopy_frame::Event::Flags {
                flags: WEnum::Value(flags),
            } => snapshot.y_invert = flags.contains(screencopy_frame::Flags::YInvert),
            screencopy_frame::Event::BufferDone => {
                let Some((format, width, height, stride)) = snapshot.offer else {
                    return self.fail_snapshot("no usable screencopy format", qh);
                };
                let Some((wl, map, _)) = self.shm_memory(width, height, stride, format, qh) else {
                    return self.fail_snapshot("could not allocate a buffer", qh);
                };
                let snapshot = self.snapshot.as_mut().unwrap();
                snapshot.frame.copy(&wl);
                snapshot.buffer = Some((wl, map));
            }
            screencopy_frame::Event::Ready { .. } => {
                let mut snapshot = self.snapshot.take().unwrap();
                if let Some((wl, data)) = snapshot.buffer.take() {
                    wl.destroy();
                    let (format, width, height, stride) = snapshot.offer.unwrap();
                    let pixels = Pixels {
                        data,
                        format,
                        width,
                        height,
                        stride,
                        y_invert: snapshot.y_invert,
                    };
                    self.frames.write(snapshot.path.clone(), pixels);
                }
                drop(snapshot);
                self.next_snapshot(qh);
            }
            screencopy_frame::Event::Failed => {
                self.fail_snapshot("the compositor could not copy the display", qh)
            }
            _ => {}
        }
    }
}

impl Dispatch<wlr_toplevel_manager::ZwlrForeignToplevelManagerV1, ()> for State {
    fn event(
        state: &mut Self,
        _: &wlr_toplevel_manager::ZwlrForeignToplevelManagerV1,
        event: wlr_toplevel_manager::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wlr_toplevel_manager::Event::Toplevel { toplevel } = event {
            let first = !state.first_seen;
            state.first_seen = true;
            let id = state.next_window_id;
            state.next_window_id += 1;
            state.managed.push(ManagedToplevel {
                handle: toplevel,
                title: String::new(),
                app_id: String::new(),
                id,
                parent: None,
                fullscreen: false,
                minimized: false,
                first,
            });
        }
    }
    event_created_child!(State, wlr_toplevel_manager::ZwlrForeignToplevelManagerV1, [wlr_toplevel_manager::EVT_TOPLEVEL_OPCODE => (wlr_toplevel::ZwlrForeignToplevelHandleV1, ())]);
}

impl Dispatch<wlr_toplevel::ZwlrForeignToplevelHandleV1, ()> for State {
    fn event(
        state: &mut Self,
        handle: &wlr_toplevel::ZwlrForeignToplevelHandleV1,
        event: wlr_toplevel::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let Some(index) = state
            .managed
            .iter()
            .position(|managed| &managed.handle == handle)
        else {
            return;
        };
        match event {
            wlr_toplevel::Event::Title { title } => state.managed[index].title = title,
            wlr_toplevel::Event::AppId { app_id } => state.managed[index].app_id = app_id,
            wlr_toplevel::Event::Parent { parent } => {
                // labwc names a parent only once it is listed itself.
                state.managed[index].parent = parent.and_then(|parent| {
                    state
                        .managed
                        .iter()
                        .find(|managed| managed.handle == parent)
                        .map(|managed| managed.id)
                })
            }
            wlr_toplevel::Event::State { state: states } => {
                let has = |wanted: wlr_toplevel::State| {
                    states
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .any(|chunk| u32::from_ne_bytes(*chunk) == wanted as u32)
                };
                state.managed[index].fullscreen = has(wlr_toplevel::State::Fullscreen);
                state.managed[index].minimized = has(wlr_toplevel::State::Minimized);
                // Stopped here, not at `Done`: a frame copied meanwhile could show the main
                // window.
                if !state.streamable() {
                    state.stop_capture();
                }
            }
            wlr_toplevel::Event::Done => {
                let managed = &state.managed[index];
                let Some(rule) = state.rule.as_ref() else {
                    return state.report_windows();
                };
                // Blender's main window stays minimized however it is brought back.
                if rule.hide_first_window && managed.first && !managed.minimized {
                    managed.handle.set_minimized();
                }
                // Every window the capture would match fills the display, whatever state it
                // mapped in: labwc's rule only toggles fullscreen as a window maps, and with
                // `AfterAppear` there is no such rule.
                let wanted = rule.matches(&managed.facts());
                if wanted && !managed.fullscreen {
                    managed.handle.set_fullscreen(None);
                }
                state.match_toplevel();
                state.sync_capture(qh);
                state.report_windows();
            }
            wlr_toplevel::Event::Closed => {
                let closed = state.managed.remove(index).handle;
                if matches!(&state.target, Some(Target::Viewport(current)) if current == &closed) {
                    state.viewport_closed();
                }
                closed.destroy();
                state.sync_capture(qh);
                state.report_windows();
            }
            _ => {}
        }
    }
}

delegate_noop!(State: ignore wl_shm::WlShm);
delegate_noop!(State: ignore wl_shm_pool::WlShmPool);
delegate_noop!(State: ignore wl_buffer::WlBuffer);
delegate_noop!(State: ignore wl_seat::WlSeat);
delegate_noop!(State: ignore wl_pointer::WlPointer);
delegate_noop!(State: ignore pointer_manager::ZwlrVirtualPointerManagerV1);
delegate_noop!(State: ignore virtual_pointer::ZwlrVirtualPointerV1);
delegate_noop!(State: ignore keyboard_manager::ZwpVirtualKeyboardManagerV1);
delegate_noop!(State: ignore virtual_keyboard::ZwpVirtualKeyboardV1);
delegate_noop!(State: ignore output_sources::ExtOutputImageCaptureSourceManagerV1);
delegate_noop!(State: ignore source::ExtImageCaptureSourceV1);
delegate_noop!(State: ignore capture_manager::ExtImageCopyCaptureManagerV1);
delegate_noop!(State: ignore screencopy_manager::ZwlrScreencopyManagerV1);
delegate_noop!(State: ignore dmabuf::ZwpLinuxDmabufV1);
delegate_noop!(State: ignore dmabuf_params::ZwpLinuxBufferParamsV1);
delegate_noop!(State: ignore output_mode::ZwlrOutputModeV1);
delegate_noop!(State: ignore configuration_head::ZwlrOutputConfigurationHeadV1);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_skips_buffers_gstreamer_still_holds() {
        let busy = [true, false, true, false];
        assert_eq!(next_free(0, 4, |index| busy[index]), Some(1));
        assert_eq!(next_free(2, 4, |index| busy[index]), Some(3));
        assert_eq!(next_free(3, 4, |index| busy[index]), Some(3));
        assert_eq!(next_free(0, 4, |_| true), None, "all busy: wait");
        assert_eq!(next_free(0, 0, |_| false), None);
    }

    #[test]
    fn screencopy_takes_the_first_readable_offer_or_xrgb8888() {
        let xrgb = wl_shm::Format::Xrgb8888 as u32;
        let abgr = wl_shm::Format::Abgr8888 as u32;
        let nv12 = wl_shm::Format::Nv12 as u32;
        assert_eq!(better_offer(None, (nv12, 1, 1, 1)), None);
        let first = better_offer(None, (abgr, 2, 2, 8));
        assert_eq!(first, Some((abgr, 2, 2, 8)));
        assert_eq!(
            better_offer(first, (wl_shm::Format::Argb8888 as u32, 2, 2, 8)),
            first
        );
        assert_eq!(better_offer(first, (xrgb, 2, 2, 8)), Some((xrgb, 2, 2, 8)));
    }

    #[test]
    fn rounds_display_sizes_down_to_even() {
        assert_eq!(even_size(801, 601), Some((800, 600)));
        assert_eq!(even_size(1280, 720), Some((1280, 720)));
        assert_eq!(even_size(3, 2), Some((2, 2)));
        assert_eq!(even_size(1, 600), None);
        assert_eq!(even_size(8193, 600), None);
    }

    #[test]
    fn maps_shm_formats_to_gstreamer_byte_order() {
        assert_eq!(
            shm_gst_format(wl_shm::Format::Xrgb8888 as u32),
            Some("BGRx")
        );
        assert_eq!(
            shm_gst_format(wl_shm::Format::Xbgr8888 as u32),
            Some("RGBx")
        );
        assert_eq!(shm_gst_format(wl_shm::Format::Bgr888 as u32), Some("RGB"));
        assert_eq!(shm_gst_format(wl_shm::Format::Nv12 as u32), None);
        assert_eq!(bytes_per_pixel(wl_shm::Format::Bgr888 as u32), 3);
        assert_eq!(bytes_per_pixel(wl_shm::Format::Xbgr8888 as u32), 4);
    }
}
