//! Single frames written as PNG files on a thread of their own, so converting and compressing a
//! large frame never holds up input or the stream.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;

use crate::control::Event;
use crate::wayland::shm_gst_format;

/// Writes an event to T3 from any thread.
pub type EventSink = Arc<dyn Fn(Event) + Send + Sync>;

/// A copied frame in `wl_shm` layout.
pub struct Pixels {
    pub data: memmap2::MmapMut,
    pub format: u32,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub y_invert: bool,
}

struct Job {
    path: PathBuf,
    pixels: Pixels,
}

/// Writes frames in the order given, answering each with `frameCaptured` or `frameCaptureFailed`.
/// Dropping it waits for the frames already given.
pub struct FrameWriter {
    jobs: Option<mpsc::Sender<Job>>,
    thread: Option<JoinHandle<()>>,
}

impl FrameWriter {
    pub fn new(events: EventSink) -> FrameWriter {
        let (jobs, received) = mpsc::channel::<Job>();
        let thread = std::thread::spawn(move || {
            for Job { path, pixels } in received {
                events(match write_png(&path, &pixels) {
                    Ok(()) => Event::FrameCaptured {
                        path,
                        width: pixels.width,
                        height: pixels.height,
                    },
                    Err(error) => Event::FrameCaptureFailed {
                        path,
                        message: format!("could not write the frame: {error}"),
                    },
                });
            }
        });
        FrameWriter {
            jobs: Some(jobs),
            thread: Some(thread),
        }
    }

    pub fn write(&self, path: PathBuf, pixels: Pixels) {
        if let Some(jobs) = self.jobs.as_ref() {
            let _ = jobs.send(Job { path, pixels });
        }
    }
}

impl Drop for FrameWriter {
    fn drop(&mut self) {
        self.jobs.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// One shm frame as 8-bit RGB rows, top row first.
fn rgb_rows(pixels: &Pixels) -> Option<Vec<u8>> {
    // Byte offsets of red, green and blue in one pixel, as GStreamer names the layout.
    let (bytes, [r, g, b]) = match shm_gst_format(pixels.format)? {
        "BGRx" | "BGRA" => (4, [2, 1, 0]),
        "RGBx" | "RGBA" => (4, [0, 1, 2]),
        "RGB" => (3, [0, 1, 2]),
        "BGR" => (3, [2, 1, 0]),
        _ => return None,
    };
    let (width, height, stride) = (
        pixels.width as usize,
        pixels.height as usize,
        pixels.stride as usize,
    );
    if stride < width * bytes || pixels.data.len() < stride * height {
        return None;
    }
    let mut rgb = Vec::with_capacity(width * height * 3);
    for row in 0..height {
        let source = if pixels.y_invert {
            height - 1 - row
        } else {
            row
        };
        let line = &pixels.data[source * stride..source * stride + width * bytes];
        for pixel in line.chunks_exact(bytes) {
            rgb.extend_from_slice(&[pixel[r], pixel[g], pixel[b]]);
        }
    }
    Some(rgb)
}

/// Written beside `path` under a temporary name and renamed over it, so a reader never sees half
/// a file and a failure leaves none.
fn write_png(path: &Path, pixels: &Pixels) -> io::Result<()> {
    let rgb = rgb_rows(pixels).ok_or_else(|| io::Error::other("unsupported pixel format"))?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("the path names no file"))?;
    let mut part = OsString::from(".");
    part.push(name);
    part.push(format!(".{}.part", std::process::id()));
    let part = path.with_file_name(part);
    let written = (|| {
        let mut file = io::BufWriter::new(fs::File::create(&part)?);
        let mut encoder = png::Encoder::new(&mut file, pixels.width, pixels.height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(io::Error::other)?;
        writer.write_image_data(&rgb).map_err(io::Error::other)?;
        writer.finish().map_err(io::Error::other)?;
        file.flush()?;
        fs::rename(&part, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use wayland_client::protocol::wl_shm;

    fn pixels(bytes: &[u8], format: wl_shm::Format, size: (u32, u32, u32)) -> Pixels {
        let mut data = memmap2::MmapMut::map_anon(bytes.len().max(1)).unwrap();
        data[..bytes.len()].copy_from_slice(bytes);
        Pixels {
            data,
            format: format as u32,
            width: size.0,
            height: size.1,
            stride: size.2,
            y_invert: false,
        }
    }

    /// 2x2, stride padded to 12 bytes: red, green / blue, white, in XRGB8888 (BGRx in memory).
    fn xrgb() -> Pixels {
        let bytes = [
            [0, 0, 255, 0, 0, 255, 0, 0, 9, 9, 9, 9],
            [255, 0, 0, 0, 255, 255, 255, 0, 9, 9, 9, 9],
        ]
        .concat();
        pixels(&bytes, wl_shm::Format::Xrgb8888, (2, 2, 12))
    }

    #[test]
    fn a_captured_frame_is_rgb_top_row_first_in_any_shm_layout() {
        let mut frame = xrgb();
        assert_eq!(
            rgb_rows(&frame).unwrap(),
            [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]
        );
        frame.y_invert = true;
        assert_eq!(
            rgb_rows(&frame).unwrap(),
            [0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0],
            "y-inverted copies are flipped back"
        );
        let xbgr = pixels(&[10, 20, 30, 0], wl_shm::Format::Xbgr8888, (1, 1, 4));
        assert_eq!(rgb_rows(&xbgr).unwrap(), [10, 20, 30]);
        let mut short = xrgb();
        short.stride = 4;
        assert!(rgb_rows(&short).is_none(), "stride too short");
        let mut tall = xrgb();
        tall.height = 3;
        assert!(rgb_rows(&tall).is_none(), "too few rows");
        let nv12 = pixels(&[0; 4], wl_shm::Format::Nv12, (1, 1, 4));
        assert!(rgb_rows(&nv12).is_none());
    }

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_frame_replaces_its_file_whole_or_leaves_it_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("frame.png");
        fs::write(&path, "an older frame").unwrap();
        let nv12 = pixels(&[0; 4], wl_shm::Format::Nv12, (1, 1, 4));
        assert!(write_png(&path, &nv12).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "an older frame");
        assert_eq!(entries(dir.path()), ["frame.png"], "no partial file");

        write_png(&path, &xrgb()).unwrap();
        let decoder = png::Decoder::new(io::BufReader::new(fs::File::open(&path).unwrap()));
        let info = decoder.read_info().unwrap().info().clone();
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(entries(dir.path()), ["frame.png"]);
    }

    #[test]
    fn the_writer_answers_each_frame_in_order_from_its_own_thread() {
        let dir = tempfile::tempdir().unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let writer = FrameWriter::new(Arc::new(move |event| {
            sink.lock()
                .unwrap()
                .push((event, std::thread::current().id()))
        }));
        writer.write(dir.path().join("a.png"), xrgb());
        writer.write(dir.path().join("missing/b.png"), xrgb());
        drop(writer);
        let events = events.lock().unwrap();
        assert!(matches!(&events[0].0,
            Event::FrameCaptured { path, width: 2, height: 2 } if path.ends_with("a.png")));
        assert!(matches!(&events[1].0,
            Event::FrameCaptureFailed { path, .. } if path.ends_with("missing/b.png")));
        assert_ne!(events[0].1, std::thread::current().id());
        assert_eq!(entries(dir.path()), ["a.png"]);
    }
}
