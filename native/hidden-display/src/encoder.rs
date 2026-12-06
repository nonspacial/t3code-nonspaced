//! H.264 encoding with GStreamer: the encoder order, the startup probe, and the live pipeline.

use std::io::Write;
use std::os::fd::OwnedFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gstreamer as gst;
use gstreamer::glib;
use gstreamer::prelude::*;
use gstreamer_allocators as gst_alloc;
use gstreamer_allocators::prelude::*;
use gstreamer_app as gst_app;
use gstreamer_video as gst_video;

use crate::control;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncoderKind {
    Nvidia,
    VaApi,
    X264,
    OpenH264,
}

/// Fastest first: NVENC, then VA-API, then the two software encoders.
pub const ENCODER_ORDER: [EncoderKind; 4] = [
    EncoderKind::Nvidia,
    EncoderKind::VaApi,
    EncoderKind::X264,
    EncoderKind::OpenH264,
];

/// Frames arrive only on change, but a variable frame rate (0/1) makes x264 hold every frame
/// back until the next one arrives, hiding the last change of a burst. A nominal rate avoids it.
const NOMINAL_FPS: u32 = 60;
/// The probe encodes one second of video at the probe's 30 fps, as setup's test encode.
const PROBE_FRAMES: u32 = 30;
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

impl EncoderKind {
    pub fn element(self) -> &'static str {
        match self {
            EncoderKind::Nvidia => "nvh264enc",
            EncoderKind::VaApi => "vah264enc",
            EncoderKind::X264 => "x264enc",
            EncoderKind::OpenH264 => "openh264enc",
        }
    }

    pub fn from_name(name: &str) -> Option<EncoderKind> {
        let alias = match name {
            "nv" | "nvidia" => "nvh264enc",
            "va" | "vaapi" => "vah264enc",
            "x264" => "x264enc",
            "openh264" => "openh264enc",
            other => other,
        };
        ENCODER_ORDER
            .into_iter()
            .find(|kind| kind.element() == alias)
    }

    /// Encodes on the CPU: what the pane and status call software encode.
    pub fn software(self) -> bool {
        matches!(self, EncoderKind::X264 | EncoderKind::OpenH264)
    }

    /// Only NVENC takes captured DMABufs directly (through `glupload`).
    pub fn wants_dmabuf(self) -> bool {
        self == EncoderKind::Nvidia
    }

    fn bitrate_value(self, kbps: u32) -> u32 {
        match self {
            EncoderKind::OpenH264 => kbps.saturating_mul(1000),
            _ => kbps,
        }
    }

    /// Low latency, no B-frames, an endless GOP (keyframes come on request).
    fn encoder_description(self, kbps: u32) -> String {
        let bitrate = self.bitrate_value(kbps);
        match self {
            EncoderKind::Nvidia => format!(
                "nvh264enc name=enc preset=p4 tune=ultra-low-latency zerolatency=true bframes=0 \
                 gop-size=-1 rc-mode=cbr bitrate={bitrate}"
            ),
            EncoderKind::VaApi => format!(
                // 1024 is vah264enc's longest GOP.
                "vah264enc name=enc b-frames=0 key-int-max=1024 rate-control=cbr target-usage=6 \
                 bitrate={bitrate}"
            ),
            EncoderKind::X264 => format!(
                "x264enc name=enc tune=zerolatency speed-preset=superfast bframes=0 \
                 key-int-max=2147483647 sliced-threads=true bitrate={bitrate}"
            ),
            EncoderKind::OpenH264 => format!(
                "openh264enc name=enc usage-type=screen rate-control=bitrate gop-size=4294967295 \
                 bitrate={bitrate}"
            ),
        }
    }

    /// 4:2:0 input is what keeps every encoder off the 4:4:4 profiles.
    fn raw_upload(self) -> &'static str {
        match self {
            EncoderKind::Nvidia | EncoderKind::VaApi => "videoconvert ! video/x-raw,format=NV12",
            EncoderKind::X264 | EncoderKind::OpenH264 => "videoconvert ! video/x-raw,format=I420",
        }
    }

    fn output_caps(self) -> &'static str {
        match self {
            EncoderKind::OpenH264 => {
                "video/x-h264,stream-format=byte-stream,alignment=au,profile=constrained-baseline"
            }
            _ => "video/x-h264,stream-format=byte-stream,alignment=au,profile=high",
        }
    }

    /// The pipeline between `appsrc` and `appsink`. NVENC gets `glupload`, which imports
    /// captured DMABufs without a CPU copy (and uploads shared memory when that is all there is).
    /// There is deliberately no queue or `glcolorconvert` in front of it: together they took
    /// encode latency from 7.6 ms to 71 ms in the spike. `appsrc` holds at most one frame,
    /// replacing it with a newer one, which also bounds how many capture buffers GStreamer can
    /// hold at once (see `CAPTURE_BUFFERS`).
    pub fn pipeline_description(self, kbps: u32) -> String {
        format!(
            "appsrc name=src is-live=true format=time do-timestamp=false max-buffers=1 \
             leaky-type=downstream ! {} ! {} ! {} ! h264parse config-interval=-1 ! \
             appsink name=sink sync=false",
            self.upload(),
            self.encoder_description(kbps),
            self.output_caps(),
        )
    }

    fn upload(self) -> &'static str {
        if self.wants_dmabuf() {
            "glupload"
        } else {
            self.raw_upload()
        }
    }

    fn probe_description(self) -> String {
        format!(
            "videotestsrc num-buffers={PROBE_FRAMES} ! \
             video/x-raw,format=BGRx,width=320,height=240,framerate=30/1 ! {} ! {} ! {} ! fakesink",
            self.upload(),
            self.encoder_description(2000),
            self.output_caps(),
        )
    }
}

/// Returns the first encoder in `order` that `works`.
pub fn pick_encoder(
    order: &[EncoderKind],
    mut works: impl FnMut(EncoderKind) -> bool,
) -> Option<EncoderKind> {
    order.iter().copied().find(|kind| works(*kind))
}

/// The encoders of `order` GStreamer has, fastest first. None is opened here: a hardware
/// encoder busy at launch may be free once a viewer shows the stream.
pub fn installed(order: &[EncoderKind]) -> Vec<EncoderKind> {
    order
        .iter()
        .copied()
        .filter(|kind| gst::ElementFactory::find(kind.element()).is_some())
        .collect()
}

/// Encodes a second of test video with `kind`; true when it all reaches the sink.
pub fn probe(kind: EncoderKind) -> bool {
    if gst::ElementFactory::find(kind.element()).is_none() {
        return false;
    }
    let Ok(pipeline) = gst::parse::launch(&kind.probe_description()) else {
        return false;
    };
    let Some(bus) = pipeline.bus() else {
        return false;
    };
    if pipeline.set_state(gst::State::Playing).is_err() {
        let _ = pipeline.set_state(gst::State::Null);
        return false;
    }
    let message = bus.timed_pop_filtered(
        gst::ClockTime::from_mseconds(PROBE_TIMEOUT.as_millis() as u64),
        &[gst::MessageType::Eos, gst::MessageType::Error],
    );
    let _ = pipeline.set_state(gst::State::Null);
    matches!(
        message.as_ref().map(|message| message.view()),
        Some(gst::MessageView::Eos(_))
    )
}

/// One captured frame, in the memory the capture filled.
pub enum Frame<'a> {
    System {
        data: &'a [u8],
        format: &'static str,
        width: u32,
        height: u32,
        stride: u32,
    },
    DmaBuf {
        fd: &'a OwnedFd,
        /// Set while GStreamer holds this capture buffer; see `clear_when_freed`.
        busy: &'a Arc<AtomicBool>,
        size: usize,
        offset: u32,
        stride: u32,
        modifier: u64,
        width: u32,
        height: u32,
    },
}

const DRM_FORMAT_XRGB8888: u32 = 0x3432_5258;

/// Marks a capture buffer busy until GStreamer frees the memory that wraps it, so the compositor
/// is never handed a buffer `glupload` may still be reading.
pub fn clear_when_freed(memory: &gst::MemoryRef, busy: Arc<AtomicBool>) {
    unsafe extern "C" fn freed(data: glib::ffi::gpointer, _: *mut gst::ffi::GstMiniObject) {
        let busy = unsafe { Box::from_raw(data.cast::<Arc<AtomicBool>>()) };
        busy.store(false, Ordering::Release);
    }
    busy.store(true, Ordering::Release);
    unsafe {
        gst::ffi::gst_mini_object_weak_ref(
            memory.as_ptr().cast_mut().cast(),
            Some(freed),
            Box::into_raw(Box::new(busy)).cast(),
        );
    }
}

/// GStreamer writes a linear buffer as plain `XR24` and rejects `XR24:0x0000000000000000`.
fn dmabuf_caps(modifier: u64, width: u32, height: u32) -> String {
    let drm_format = gst_video::dma_drm_fourcc_to_string(DRM_FORMAT_XRGB8888, modifier);
    format!(
        "video/x-raw(memory:DMABuf),format=DMA_DRM,drm-format={drm_format},\
         width={width},height={height},framerate={NOMINAL_FPS}/1"
    )
}

impl Frame<'_> {
    fn caps(&self) -> gst::Caps {
        match self {
            Frame::System { format, width, height, .. } => {
                format!("video/x-raw,format={format},width={width},height={height},framerate={NOMINAL_FPS}/1")
            }
            Frame::DmaBuf { modifier, width, height, .. } => dmabuf_caps(*modifier, *width, *height),
        }
        .parse()
        .expect("frame caps")
    }

    fn size(&self) -> (u32, u32) {
        match self {
            Frame::System { width, height, .. } | Frame::DmaBuf { width, height, .. } => {
                (*width, *height)
            }
        }
    }
}

pub type SharedOutput = Arc<Mutex<Box<dyn Write + Send>>>;

/// The encoder's live pipeline, the elements it drives, and whether it has encoded a frame.
struct Pipeline {
    pipeline: gst::Pipeline,
    src: gst_app::AppSrc,
    encoder: gst::Element,
    encoded: Arc<AtomicBool>,
    /// Set when the pipeline reports an error: nothing flows through it again.
    failed: Arc<AtomicBool>,
    /// The thread reading its bus, which ends with it.
    reader: Option<std::thread::JoinHandle<()>>,
    stop: Arc<AtomicBool>,
    /// Held by the reader while it runs.
    #[cfg(test)]
    reading: std::sync::Weak<()>,
}

/// How long the bus reader waits for a message before it checks whether to stop; a stop is told
/// at once, so this only bounds one whose word didn't arrive.
const BUS_POLL: Duration = Duration::from_secs(1);
const STOP_MESSAGE: &str = "t3-encoder-stop";

impl Drop for Pipeline {
    fn drop(&mut self) {
        // The reader is told to stop before the pipeline's NULL flushes its bus, which would drop
        // the word, and joined: every pause and fallback would otherwise leave a thread behind.
        self.stop.store(true, Ordering::Release);
        if let Some(bus) = self.pipeline.bus() {
            let _ = bus.post(gst::message::Application::new(gst::Structure::new_empty(
                STOP_MESSAGE,
            )));
        }
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        let _ = self.pipeline.set_state(gst::State::Null);
    }
}

/// The stream's encoder. A session the encoder refuses before its first frame (NVENC past the
/// card's session limit, VA-API with its engines taken) falls down `order`; one that fails after
/// encoding is built again as it was. Released while paused, it holds no session, and the next
/// frame starts again from the first choice.
pub struct Encoder {
    pub kind: EncoderKind,
    /// The startup pick and what it falls back to, in order.
    order: Vec<EncoderKind>,
    /// None while released.
    pipeline: Option<Pipeline>,
    t0: Instant,
    caps: Option<gst::Caps>,
    last: Option<gst::Buffer>,
    kbps: u32,
    output: SharedOutput,
    output_closed: Arc<AtomicBool>,
    errors: Arc<dyn Fn(String) + Send + Sync>,
    /// The encoder last said: the startup pick, then each `take_changed`.
    said: EncoderKind,
    /// Every encoder failed: nothing is tried again until the next resume.
    exhausted: bool,
    /// Another encoder took over and may want other buffers: capture starts again.
    capture_stale: bool,
}

impl Encoder {
    /// Holds no session until the first frame after a resume, when `order`'s first encoder
    /// that launches takes it.
    pub fn new(
        order: &[EncoderKind],
        kbps: u32,
        output: SharedOutput,
        output_closed: Arc<AtomicBool>,
        errors: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<Encoder, String> {
        let first = *order.first().ok_or("no encoder to start")?;
        Ok(Encoder {
            kind: first,
            order: order.to_vec(),
            pipeline: None,
            t0: Instant::now(),
            caps: None,
            last: None,
            kbps,
            output,
            output_closed,
            errors: Arc::new(errors),
            said: first,
            exhausted: false,
            capture_stale: false,
        })
    }

    /// Capture must start again before the next frame: another encoder took over.
    pub fn take_capture_stale(&mut self) -> bool {
        std::mem::take(&mut self.capture_stale)
    }

    /// Launches `kind`, else each encoder after it, until one launches.
    fn start(&mut self) -> Result<(), String> {
        let from = self
            .order
            .iter()
            .position(|kind| *kind == self.kind)
            .unwrap_or(0);
        let mut last_error = String::from("no encoder left to try");
        for kind in self.order[from..].to_vec() {
            match launch(
                kind,
                self.kbps,
                &self.output,
                &self.output_closed,
                &self.errors,
            ) {
                Ok(pipeline) => {
                    self.kind = kind;
                    self.pipeline = Some(pipeline);
                    self.caps = None;
                    return Ok(());
                }
                Err(message) => {
                    (self.errors)(format!("{} would not start: {message}", kind.element()));
                    last_error = message;
                }
            }
        }
        Err(last_error)
    }

    /// The encoder now streaming, once, when it isn't the one last said. A released encoder
    /// says nothing until a frame starts it again.
    pub fn take_changed(&mut self) -> Option<EncoderKind> {
        if self.pipeline.is_none() || self.kind == self.said {
            return None;
        }
        self.said = self.kind;
        Some(self.kind)
    }

    /// Lets the pipeline go, and with it any hardware session: nobody is watching.
    pub fn release(&mut self) {
        self.pipeline = None;
        self.caps = None;
        self.last = None;
        self.exhausted = false;
        self.kind = self.order.first().copied().unwrap_or(self.kind);
    }

    /// Nothing would take the stream: it stays dark until the next resume, said once.
    fn give_up(&mut self, why: &str) {
        self.pipeline = None;
        self.last = None;
        self.exhausted = true;
        (self.errors)(format!(
            "no encoder would take this stream ({why}); it tries again when shown next"
        ));
    }

    /// A pipeline is running that hasn't shown it works, or one failed: the loop ticks until
    /// either settles, since a failure arrives on GStreamer's thread and wakes nothing.
    pub fn needs_tick(&self) -> bool {
        self.pipeline.as_ref().is_some_and(|pipeline| {
            pipeline.failed.load(Ordering::Acquire)
                || (self.last.is_some() && !pipeline.encoded.load(Ordering::Acquire))
        })
    }

    /// A pipeline that failed is replaced, so the stream goes on: by the next encoder when it
    /// never encoded a frame, else by the same one. Its first frame is a keyframe. A released
    /// encoder starts again from its first choice.
    pub fn recover(&mut self) {
        // What capture was set up for: the running encoder, or the first choice it starts from.
        let expected = match self.pipeline {
            Some(_) => self.kind,
            None => self.order.first().copied().unwrap_or(self.kind),
        };
        self.relaunch();
        if self.pipeline.is_some() && self.kind != expected {
            self.capture_stale = true;
        }
    }

    fn relaunch(&mut self) {
        match self.pipeline.as_ref() {
            None if self.exhausted => return,
            None => {
                self.kind = self.order.first().copied().unwrap_or(self.kind);
            }
            Some(pipeline) if pipeline.failed.load(Ordering::Acquire) => {
                let refused = !pipeline.encoded.load(Ordering::Acquire);
                self.pipeline = None;
                self.last = None;
                if refused {
                    let next = self.order.iter().position(|kind| *kind == self.kind);
                    match next.and_then(|index| self.order.get(index + 1)) {
                        Some(next) => self.kind = *next,
                        None => return self.give_up("the last one refused it too"),
                    }
                }
            }
            Some(_) => return,
        }
        if let Err(message) = self.start() {
            self.give_up(&message);
        }
    }

    /// Queues a captured frame. Returns true when its caps (size or format) changed. A frame
    /// that arrives as another encoder takes over is dropped: it was captured for the last one
    /// (NVENC's DMA-BUFs, which a CPU encoder can't read), and capture starts again for the new.
    pub fn push(&mut self, frame: &Frame) -> bool {
        self.recover();
        if self.capture_stale {
            return false;
        }
        let Some(pipeline) = self.pipeline.as_ref() else {
            return false;
        };
        let src = pipeline.src.clone();
        let caps = frame.caps();
        let resized = self.caps.as_ref() != Some(&caps);
        if resized {
            src.set_caps(Some(&caps));
            self.caps = Some(caps);
        }
        let mut buffer = match frame {
            Frame::System {
                data,
                stride,
                height,
                ..
            } => {
                let mut buffer =
                    gst::Buffer::from_slice(data[..(*stride * *height) as usize].to_vec());
                let (width, _) = frame.size();
                gst_video::VideoMeta::add_full(
                    buffer.get_mut().unwrap(),
                    gst_video::VideoFrameFlags::empty(),
                    video_format(frame),
                    width,
                    *height,
                    &[0],
                    &[*stride as i32],
                )
                .unwrap();
                buffer
            }
            Frame::DmaBuf {
                fd,
                busy,
                size,
                offset,
                stride,
                width,
                height,
                ..
            } => {
                let allocator = gst_alloc::DmaBufAllocator::new();
                let Ok(dup) = fd.try_clone() else {
                    return resized;
                };
                let Ok(memory) = (unsafe { allocator.alloc_dmabuf(dup, *size) }) else {
                    return resized;
                };
                clear_when_freed(&memory, Arc::clone(busy));
                let mut buffer = gst::Buffer::new();
                let buffer_mut = buffer.get_mut().unwrap();
                buffer_mut.append_memory(memory);
                gst_video::VideoMeta::add_full(
                    buffer_mut,
                    gst_video::VideoFrameFlags::empty(),
                    gst_video::VideoFormat::DmaDrm,
                    *width,
                    *height,
                    &[*offset as usize],
                    &[*stride as i32],
                )
                .unwrap();
                buffer
            }
        };
        self.stamp(&mut buffer);
        self.last = Some(buffer.clone());
        let _ = src.push_buffer(buffer);
        resized
    }

    /// Encodes the last frame again: a settle frame, or the carrier for a requested keyframe.
    pub fn repeat_last(&mut self) -> bool {
        let (Some(last), Some(pipeline)) = (self.last.as_ref(), self.pipeline.as_ref()) else {
            return false;
        };
        let mut buffer = last.copy();
        self.stamp(&mut buffer);
        let _ = pipeline.src.push_buffer(buffer);
        true
    }

    /// The next encoded frame will be a keyframe with SPS/PPS.
    pub fn request_keyframe(&self) {
        let event = gst_video::UpstreamForceKeyUnitEvent::builder()
            .all_headers(true)
            .build();
        if let Some(pad) = self
            .pipeline
            .as_ref()
            .and_then(|pipeline| pipeline.encoder.static_pad("src"))
        {
            pad.send_event(event);
        }
    }

    pub fn set_bitrate(&mut self, kbps: u32) {
        self.kbps = kbps.max(1);
        if let Some(pipeline) = self.pipeline.as_ref() {
            pipeline
                .encoder
                .set_property("bitrate", self.kind.bitrate_value(self.kbps));
        }
    }

    fn stamp(&self, buffer: &mut gst::Buffer) {
        let pts = gst::ClockTime::from_nseconds(self.t0.elapsed().as_nanos() as u64);
        buffer.get_mut().unwrap().set_pts(pts);
    }
}

fn launch(
    kind: EncoderKind,
    kbps: u32,
    output: &SharedOutput,
    output_closed: &Arc<AtomicBool>,
    errors: &Arc<dyn Fn(String) + Send + Sync>,
) -> Result<Pipeline, String> {
    let pipeline = gst::parse::launch(&kind.pipeline_description(kbps))
        .map_err(|error| error.to_string())?
        .downcast::<gst::Pipeline>()
        .map_err(|_| "not a pipeline".to_string())?;
    let src = pipeline
        .by_name("src")
        .and_then(|element| element.downcast::<gst_app::AppSrc>().ok())
        .ok_or("missing appsrc")?;
    let sink = pipeline
        .by_name("sink")
        .and_then(|element| element.downcast::<gst_app::AppSink>().ok())
        .ok_or("missing appsink")?;
    let encoder = pipeline.by_name("enc").ok_or("missing encoder")?;
    let output = Arc::clone(output);
    let output_closed = Arc::clone(output_closed);
    let encoded = Arc::new(AtomicBool::new(false));
    let wrote = Arc::clone(&encoded);
    sink.set_callbacks(
        gst_app::AppSinkCallbacks::builder()
            .new_sample(move |sink| {
                let sample = sink.pull_sample().map_err(|_| gst::FlowError::Eos)?;
                let Some(buffer) = sample.buffer() else {
                    return Ok(gst::FlowSuccess::Ok);
                };
                let key = !buffer.flags().contains(gst::BufferFlags::DELTA_UNIT);
                let pts_us = buffer.pts().map(|pts| pts.useconds()).unwrap_or(0);
                let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
                let mut out = output.lock().unwrap();
                if control::write_video(&mut *out, key, pts_us, &map).is_err() {
                    output_closed.store(true, Ordering::Relaxed);
                    return Err(gst::FlowError::Eos);
                }
                wrote.store(true, Ordering::Release);
                Ok(gst::FlowSuccess::Ok)
            })
            .build(),
    );
    let bus = pipeline.bus().ok_or("missing bus")?;
    let errors = Arc::clone(errors);
    let failed = Arc::new(AtomicBool::new(false));
    let failing = Arc::clone(&failed);
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = Arc::clone(&stop);
    let reading = Arc::new(());
    #[cfg(test)]
    let watched = Arc::downgrade(&reading);
    let reader = std::thread::spawn(move || {
        let _reading = reading;
        while !stopping.load(Ordering::Acquire) {
            let Some(message) =
                bus.timed_pop(gst::ClockTime::from_mseconds(BUS_POLL.as_millis() as u64))
            else {
                continue;
            };
            match message.view() {
                gst::MessageView::Error(error) => {
                    errors(format!("{}: {:?}", error.error(), error.debug()));
                    failing.store(true, Ordering::Release);
                }
                gst::MessageView::Eos(_) => break,
                gst::MessageView::Application(application)
                    if application
                        .structure()
                        .is_some_and(|structure| structure.name() == STOP_MESSAGE) =>
                {
                    break;
                }
                _ => {}
            }
        }
    });
    let pipeline = Pipeline {
        pipeline,
        src,
        encoder,
        encoded,
        failed,
        reader: Some(reader),
        stop,
        #[cfg(test)]
        reading: watched,
    };
    pipeline
        .pipeline
        .set_state(gst::State::Playing)
        .map_err(|error| error.to_string())?;
    Ok(pipeline)
}

fn video_format(frame: &Frame) -> gst_video::VideoFormat {
    match frame {
        Frame::System { format, .. } => gst_video::VideoFormat::from_string(format),
        Frame::DmaBuf { .. } => gst_video::VideoFormat::DmaDrm,
    }
}

/// Settle frames: after the screen stops changing, encode the final image again so the soft
/// frames sent during motion are replaced by a sharp one.
pub struct Settle {
    delay: Duration,
    frames: u8,
    remaining: u8,
    deadline: Option<Instant>,
}

pub const SETTLE_DELAY: Duration = Duration::from_millis(150);
pub const SETTLE_FRAMES: u8 = 2;

impl Settle {
    pub fn new(delay: Duration, frames: u8) -> Settle {
        Settle {
            delay,
            frames,
            remaining: 0,
            deadline: None,
        }
    }

    /// A new captured frame (re)starts the countdown.
    pub fn on_frame(&mut self, now: Instant) {
        self.remaining = self.frames;
        self.deadline = (self.frames > 0).then_some(now + self.delay);
    }

    pub fn cancel(&mut self) {
        self.remaining = 0;
        self.deadline = None;
    }

    pub fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    /// True when a settle frame is due now.
    pub fn poll(&mut self, now: Instant) -> bool {
        match self.deadline {
            Some(deadline) if now >= deadline => {
                self.remaining -= 1;
                self.deadline = (self.remaining > 0).then_some(now + self.delay);
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Counts the bytes the encoder writes, as the helper's stdout would carry them.
    struct Counter(Arc<std::sync::atomic::AtomicUsize>);
    impl Write for Counter {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.fetch_add(data.len(), Ordering::Relaxed);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Pushes frames until some encoded output arrives, or a few seconds pass.
    fn encodes(encoder: &mut Encoder, written: &std::sync::atomic::AtomicUsize) -> bool {
        let pixels = vec![0x40u8; 64 * 32 * 4];
        let start = written.load(Ordering::Relaxed);
        for _ in 0..200 {
            // As the helper's loop does: capture starts again for an encoder that took over.
            encoder.take_capture_stale();
            encoder.push(&Frame::System {
                data: &pixels,
                format: "BGRx",
                width: 64,
                height: 32,
                stride: 64 * 4,
            });
            std::thread::sleep(Duration::from_millis(20));
            if written.load(Ordering::Relaxed) > start {
                return true;
            }
        }
        false
    }

    fn installed_all(kinds: &[EncoderKind]) -> bool {
        gst::init().unwrap();
        let missing: Vec<_> = kinds
            .iter()
            .filter(|kind| gst::ElementFactory::find(kind.element()).is_none())
            .map(|kind| kind.element())
            .collect();
        if !missing.is_empty() {
            eprintln!("skipped: {} not installed", missing.join(", "));
        }
        missing.is_empty()
    }

    fn counting_encoder(
        order: &[EncoderKind],
    ) -> (
        Encoder,
        Arc<std::sync::atomic::AtomicUsize>,
        std::sync::mpsc::Receiver<String>,
    ) {
        let written = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let output: SharedOutput = Arc::new(Mutex::new(Box::new(Counter(Arc::clone(&written)))));
        let (errors, reports) = std::sync::mpsc::channel();
        let mut encoder = Encoder::new(
            order,
            2000,
            output,
            Arc::new(AtomicBool::new(false)),
            move |message| {
                let _ = errors.send(message);
            },
        )
        .unwrap();
        assert!(encoder.pipeline.is_none(), "no session until shown");
        // Shown: the first frame launches it.
        encoder.recover();
        (encoder, written, reports)
    }

    /// Fails the running pipeline as a refused hardware session does, and waits for the report.
    fn refuse(encoder: &Encoder, reports: &std::sync::mpsc::Receiver<String>) {
        encoder
            .pipeline
            .as_ref()
            .expect("a running pipeline")
            .pipeline
            .post_message(
                gst::message::Error::builder(
                    gst::ResourceError::Failed,
                    "could not open an encode session",
                )
                .build(),
            )
            .unwrap();
        reports
            .recv_timeout(Duration::from_secs(5))
            .expect("the refusal was reported");
    }

    #[test]
    fn candidates_are_the_installed_encoders_fastest_first() {
        gst::init().unwrap();
        let kinds = installed(&ENCODER_ORDER);
        let ranks: Vec<_> = kinds
            .iter()
            .map(|kind| {
                ENCODER_ORDER
                    .iter()
                    .position(|other| other == kind)
                    .unwrap()
            })
            .collect();
        assert!(ranks.windows(2).all(|pair| pair[0] < pair[1]), "{kinds:?}");
        for kind in ENCODER_ORDER {
            assert_eq!(
                kinds.contains(&kind),
                gst::ElementFactory::find(kind.element()).is_some()
            );
        }
        assert!(EncoderKind::X264.software() && EncoderKind::OpenH264.software());
        assert!(!EncoderKind::Nvidia.software() && !EncoderKind::VaApi.software());
    }

    #[test]
    fn pausing_and_resuming_ends_each_pipelines_bus_reader() {
        if !installed_all(&[EncoderKind::X264]) {
            return;
        }
        let (mut encoder, written, _reports) = counting_encoder(&[EncoderKind::X264]);
        for _ in 0..10 {
            assert!(encodes(&mut encoder, &written));
            let reading = encoder.pipeline.as_ref().unwrap().reading.clone();
            assert!(
                reading.upgrade().is_some(),
                "its reader runs while it streams"
            );
            encoder.release();
            assert!(
                reading.upgrade().is_none(),
                "a paused pipeline leaves no reader behind"
            );
        }
    }

    #[test]
    fn a_frame_arriving_as_another_encoder_takes_over_is_dropped_until_capture_starts_again() {
        if !installed_all(&[EncoderKind::X264, EncoderKind::OpenH264]) {
            return;
        }
        let (mut encoder, written, reports) =
            counting_encoder(&[EncoderKind::X264, EncoderKind::OpenH264]);
        refuse(&encoder, &reports);
        let pixels = vec![0x40u8; 64 * 32 * 4];
        let frame = Frame::System {
            data: &pixels,
            format: "BGRx",
            width: 64,
            height: 32,
            stride: 64 * 4,
        };
        // Captured for x264, it reaches openh264 as that takes over: dropped, never fed to it.
        assert!(!encoder.push(&frame));
        assert_eq!(encoder.kind, EncoderKind::OpenH264);
        assert!(encoder.last.is_none(), "nothing was fed to the new encoder");
        assert!(encoder.take_capture_stale(), "capture starts again for it");
        // The next frame, from the new capture, is encoded, and openh264 was never skipped.
        assert!(encodes(&mut encoder, &written));
        assert_eq!(encoder.kind, EncoderKind::OpenH264);
    }

    #[test]
    fn an_encoder_refused_before_its_first_frame_falls_back_to_the_next_and_says_so() {
        if !installed_all(&[EncoderKind::X264, EncoderKind::OpenH264]) {
            return;
        }
        let (mut encoder, written, reports) =
            counting_encoder(&[EncoderKind::X264, EncoderKind::OpenH264]);
        assert_eq!(encoder.kind, EncoderKind::X264);
        // Refused as the session opens, before anything was encoded: as NVENC past its session
        // limit, or VA-API with its engines taken.
        refuse(&encoder, &reports);
        assert!(
            encoder.needs_tick(),
            "a failed pipeline is recovered on the next tick"
        );
        assert!(encodes(&mut encoder, &written), "the next encoder encodes");
        assert_eq!(encoder.kind, EncoderKind::OpenH264);
        assert_eq!(encoder.take_changed(), Some(EncoderKind::OpenH264));
        assert_eq!(encoder.take_changed(), None, "said once");
        assert!(!encoder.needs_tick());
    }

    #[test]
    fn an_encoder_that_fails_after_encoding_is_built_again_as_it_was() {
        if !installed_all(&[EncoderKind::X264, EncoderKind::OpenH264]) {
            return;
        }
        let (mut encoder, written, reports) =
            counting_encoder(&[EncoderKind::X264, EncoderKind::OpenH264]);
        assert!(encodes(&mut encoder, &written));
        refuse(&encoder, &reports);
        assert!(encodes(&mut encoder, &written));
        assert_eq!(encoder.kind, EncoderKind::X264, "it worked, so it is kept");
        assert_eq!(encoder.take_changed(), None);
    }

    #[test]
    fn a_released_encoder_holds_no_pipeline_and_starts_again_from_its_first_choice() {
        if !installed_all(&[EncoderKind::X264, EncoderKind::OpenH264]) {
            return;
        }
        let (mut encoder, written, reports) =
            counting_encoder(&[EncoderKind::X264, EncoderKind::OpenH264]);
        refuse(&encoder, &reports);
        assert!(encodes(&mut encoder, &written));
        assert_eq!(encoder.take_changed(), Some(EncoderKind::OpenH264));
        // Paused: nobody watches, so no session is held, hardware or not.
        encoder.release();
        assert!(encoder.pipeline.is_none());
        assert!(!encoder.repeat_last(), "nothing is encoded while released");
        // Shown again: a session another program let go may be free now.
        assert!(encodes(&mut encoder, &written));
        assert_eq!(encoder.kind, EncoderKind::X264);
        assert_eq!(encoder.take_changed(), Some(EncoderKind::X264));
    }

    #[test]
    fn an_encoder_that_falls_past_the_startup_pick_at_launch_says_so() {
        if !installed_all(&[EncoderKind::X264]) {
            return;
        }
        if gst::ElementFactory::find(EncoderKind::VaApi.element()).is_some() {
            eprintln!("skipped: vah264enc is installed, so it would launch");
            return;
        }
        // VA-API was the pick, but its pipeline can't be built here: x264 streams instead.
        let (mut encoder, _written, _reports) =
            counting_encoder(&[EncoderKind::VaApi, EncoderKind::X264]);
        assert_eq!(encoder.kind, EncoderKind::X264);
        assert_eq!(encoder.take_changed(), Some(EncoderKind::X264));
    }

    #[test]
    fn with_every_encoder_refused_it_stops_trying_until_shown_again_and_says_so_once() {
        if !installed_all(&[EncoderKind::X264]) {
            return;
        }
        let (mut encoder, written, reports) = counting_encoder(&[EncoderKind::X264]);
        refuse(&encoder, &reports);
        let pixels = vec![0x40u8; 64 * 32 * 4];
        for _ in 0..5 {
            encoder.push(&Frame::System {
                data: &pixels,
                format: "BGRx",
                width: 64,
                height: 32,
                stride: 64 * 4,
            });
        }
        assert!(
            encoder.pipeline.is_none(),
            "no pipeline is built again per frame"
        );
        assert!(!encoder.needs_tick());
        let said: Vec<String> = reports.try_iter().collect();
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(
            said[0].starts_with("no encoder would take this stream"),
            "{said:?}"
        );
        // Shown again: it tries once more.
        encoder.release();
        assert!(encodes(&mut encoder, &written));
    }

    #[test]
    fn the_probe_is_a_one_second_test_encode() {
        let description = EncoderKind::X264.probe_description();
        assert!(description.contains("num-buffers=30 "), "{description}");
        assert!(description.contains("framerate=30/1"), "{description}");
    }

    #[test]
    fn the_x264_probe_encodes_its_second_of_video() {
        gst::init().unwrap();
        if gst::ElementFactory::find("x264enc").is_none() {
            eprintln!("skipped: x264enc is not installed");
            return;
        }
        assert!(probe(EncoderKind::X264));
    }

    #[test]
    fn a_capture_buffer_stays_busy_until_gstreamer_frees_every_copy() {
        gst::init().unwrap();
        let busy = Arc::new(AtomicBool::new(false));
        let memory = gst::Memory::from_slice(vec![0u8; 16]);
        clear_when_freed(&memory, Arc::clone(&busy));
        let mut buffer = gst::Buffer::new();
        buffer.get_mut().unwrap().append_memory(memory);
        let settle_copy = buffer.copy();
        assert!(busy.load(Ordering::Acquire));
        drop(buffer);
        assert!(busy.load(Ordering::Acquire), "a settle copy still reads it");
        drop(settle_copy);
        assert!(!busy.load(Ordering::Acquire));
    }

    #[test]
    fn dmabuf_caps_name_linear_and_tiled_buffers_the_way_gstreamer_parses_them() {
        gst::init().unwrap();
        for (modifier, drm_format) in [
            (0, "drm-format=(string)XR24,"),
            (
                0x0300_0000_0060_6014,
                "drm-format=(string)XR24:0x0300000000606014,",
            ),
        ] {
            let caps: gst::Caps = dmabuf_caps(modifier, 64, 32)
                .parse()
                .expect("caps GStreamer parses");
            assert!(caps.to_string().contains(drm_format), "{caps}");
        }
    }

    #[test]
    fn tries_nvidia_then_vaapi_then_x264_then_openh264() {
        let mut tried = Vec::new();
        let picked = pick_encoder(&ENCODER_ORDER, |kind| {
            tried.push(kind);
            kind == EncoderKind::X264
        });
        assert_eq!(picked, Some(EncoderKind::X264));
        assert_eq!(
            tried,
            vec![EncoderKind::Nvidia, EncoderKind::VaApi, EncoderKind::X264]
        );
        assert_eq!(
            pick_encoder(&ENCODER_ORDER, |kind| kind == EncoderKind::OpenH264),
            Some(EncoderKind::OpenH264)
        );
        assert_eq!(pick_encoder(&ENCODER_ORDER, |_| false), None);
    }

    #[test]
    fn nvidia_dmabuf_goes_straight_from_glupload_to_nvh264enc() {
        let description = EncoderKind::Nvidia.pipeline_description(8000);
        assert!(
            description.contains("leaky-type=downstream ! glupload ! nvh264enc"),
            "{description}"
        );
        assert!(!description.contains("glcolorconvert"));
        assert!(!description.contains(" queue"));
        assert!(description.contains("bframes=0"));
        assert!(description.contains("bitrate=8000"));
    }

    #[test]
    fn every_encoder_is_420_without_b_frames() {
        for kind in ENCODER_ORDER {
            let description = kind.pipeline_description(4000);
            assert!(
                description.contains("format=NV12")
                    || description.contains("format=I420")
                    || kind == EncoderKind::Nvidia,
                "{description}"
            );
            assert!(
                description.contains("profile=high ")
                    || description.contains("profile=constrained-baseline "),
                "a 4:2:0 profile: {description}"
            );
            assert!(
                description.contains("bframes=0")
                    || description.contains("b-frames=0")
                    || kind == EncoderKind::OpenH264,
                "{description}"
            );
            assert!(!description.contains("4:4:4"));
            assert!(description.contains("stream-format=byte-stream,alignment=au"));
        }
    }

    #[test]
    fn openh264_bitrate_is_in_bits_per_second() {
        assert!(
            EncoderKind::OpenH264
                .pipeline_description(3)
                .contains("bitrate=3000")
        );
        assert!(
            EncoderKind::X264
                .pipeline_description(3)
                .contains("bitrate=3")
        );
    }

    #[test]
    fn encoder_names_parse() {
        assert_eq!(EncoderKind::from_name("x264enc"), Some(EncoderKind::X264));
        assert_eq!(EncoderKind::from_name("x264"), Some(EncoderKind::X264));
        assert_eq!(EncoderKind::from_name("nv"), Some(EncoderKind::Nvidia));
        assert_eq!(EncoderKind::from_name("va"), Some(EncoderKind::VaApi));
        assert_eq!(
            EncoderKind::from_name("openh264"),
            Some(EncoderKind::OpenH264)
        );
        assert_eq!(EncoderKind::from_name("ffmpeg"), None);
    }

    #[test]
    fn settle_sends_frames_after_motion_stops() {
        let t0 = Instant::now();
        let ms = |n| t0 + Duration::from_millis(n);
        let mut settle = Settle::new(Duration::from_millis(100), 2);
        assert_eq!(settle.deadline(), None);

        settle.on_frame(ms(0));
        settle.on_frame(ms(50));
        assert!(!settle.poll(ms(149)), "motion restarts the countdown");
        assert!(settle.poll(ms(150)));
        assert!(!settle.poll(ms(200)));
        assert!(settle.poll(ms(250)));
        assert_eq!(settle.deadline(), None, "two settle frames, then idle");
        assert!(!settle.poll(ms(10_000)));

        settle.on_frame(ms(20_000));
        settle.cancel();
        assert!(!settle.poll(ms(30_000)));
    }
}
