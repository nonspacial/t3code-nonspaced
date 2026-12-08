//! A GPU-free Wayland client for the integration test: a solid-colour window that repaints on
//! clicks, keys and resizes, hides its cursor and locks the pointer while the left button is held
//! (as Blender does during a grab), and writes every input it receives to a log, one per line.
//!
//! F9 replaces its window with a new one that asks for fullscreen, as Blender replaces its
//! windows when it loads a file; labwc's rule then takes it out of fullscreen, at another size.
//! F10 opens another window in front of it, as Blender's render view does, leaving it unpainted;
//! F11 repaints that window alone. F8 opens a dialog: a window with the same app id whose parent
//! is the window under test.
//!
//! Like Blender, it first maps a main window, titled "main", before the window under test.
//!
//! Asked to close, the window under test exits; with `prompt`, it first asks to save in a dialog
//! titled "Save changes?", as FreeCAD does, and exits on a second close.
//!
//! usage: test_client TITLE LOG_PATH [prompt]

use std::fs::File;
use std::io::Write;
use std::os::fd::{AsFd, FromRawFd, OwnedFd};

use wayland_client::protocol::{
    wl_buffer, wl_compositor, wl_keyboard, wl_pointer, wl_registry, wl_seat, wl_shm, wl_shm_pool,
    wl_surface,
};
use wayland_client::{Connection, Dispatch, QueueHandle, WEnum, delegate_noop};
use wayland_protocols::wp::pointer_constraints::zv1::client::{
    zwp_locked_pointer_v1 as locked_pointer, zwp_pointer_constraints_v1 as pointer_constraints,
};
use wayland_protocols::wp::relative_pointer::zv1::client::{
    zwp_relative_pointer_manager_v1 as relative_manager,
    zwp_relative_pointer_v1 as relative_pointer,
};
use wayland_protocols::xdg::shell::client::{xdg_surface, xdg_toplevel, xdg_wm_base};
use xkbcommon::xkb;

const BTN_LEFT: u32 = 272;
const KEY_F8: u32 = 66;
const KEY_F9: u32 = 67;
const KEY_F10: u32 = 68;
const KEY_F11: u32 = 87;
/// The window under test's app id; the others have none.
const APP_ID: &str = "t3-test-client";
const COLOURS: [u32; 4] = [0xff20_4080, 0xff80_2040, 0xff40_8020, 0xffc0_c0c0];

struct Client {
    log: File,
    title: String,
    wm: xdg_wm_base::XdgWmBase,
    xdg: xdg_surface::XdgSurface,
    toplevel: xdg_toplevel::XdgToplevel,
    compositor: wl_compositor::WlCompositor,
    shm: wl_shm::WlShm,
    surface: wl_surface::WlSurface,
    cursor_surface: wl_surface::WlSurface,
    constraints: pointer_constraints::ZwpPointerConstraintsV1,
    relative: relative_manager::ZwpRelativePointerManagerV1,
    pointer: Option<wl_pointer::WlPointer>,
    locked: Option<locked_pointer::ZwpLockedPointerV1>,
    relative_pointer: Option<relative_pointer::ZwpRelativePointerV1>,
    enter_serial: u32,
    size: (i32, i32),
    /// The size last drawn: a configure that only changes focus repaints nothing, as Blender's.
    drawn: (i32, i32),
    colour: usize,
    configured: bool,
    xkb: Option<xkb::State>,
    /// Blender's main window and the render view, which only ever show one colour.
    others: Vec<(wl_surface::WlSurface, xdg_toplevel::XdgToplevel)>,
    main_shown: bool,
    /// A close asks to save first; set once it has.
    prompt_on_close: bool,
    prompted: bool,
}

/// A window of one colour, which is not the one under test.
struct Other {
    surface: wl_surface::WlSurface,
    colour: u32,
}

impl Client {
    fn log(&mut self, line: String) {
        let _ = writeln!(self.log, "{line}");
        let _ = self.log.flush();
    }

    fn buffer(
        &self,
        width: i32,
        height: i32,
        colour: u32,
        qh: &QueueHandle<Client>,
    ) -> wl_buffer::WlBuffer {
        let stride = width * 4;
        let size = (stride * height) as usize;
        let fd = unsafe {
            OwnedFd::from_raw_fd(libc::memfd_create(
                c"test-client".as_ptr(),
                libc::MFD_CLOEXEC,
            ))
        };
        let mut file = File::from(fd.try_clone().unwrap());
        let pixels: Vec<u8> = colour.to_le_bytes().repeat(size / 4);
        file.write_all(&pixels).unwrap();
        let pool = self.shm.create_pool(fd.as_fd(), size as i32, qh, ());
        let buffer = pool.create_buffer(0, width, height, stride, wl_shm::Format::Xrgb8888, qh, ());
        pool.destroy();
        buffer
    }

    fn draw(&mut self, qh: &QueueHandle<Client>) {
        let (width, height) = self.size;
        let buffer = self.buffer(width, height, COLOURS[self.colour % COLOURS.len()], qh);
        self.surface.attach(Some(&buffer), 0, 0);
        self.surface.damage_buffer(0, 0, width, height);
        self.surface.commit();
        self.drawn = (width, height);
        self.log(format!("draw {width}x{height}"));
    }

    /// A new window in place of the old one, as Blender's file load does.
    fn replace_window(&mut self, qh: &QueueHandle<Client>) {
        self.toplevel.destroy();
        self.xdg.destroy();
        self.surface.destroy();
        self.surface = self.compositor.create_surface(qh, ());
        self.xdg = self.wm.get_xdg_surface(&self.surface, qh, ());
        self.toplevel = self.xdg.get_toplevel(qh, ());
        self.toplevel.set_title(self.title.clone());
        self.toplevel.set_app_id(APP_ID.into());
        self.toplevel.set_fullscreen(None);
        self.size = (320, 240);
        self.drawn = (0, 0);
        self.colour += 1;
        self.surface.commit();
        self.log("replaced".into());
    }

    fn open_other(&mut self, title: &str, colour: u32, qh: &QueueHandle<Client>) {
        self.open_window(title, colour, false, qh);
    }

    fn open_window(&mut self, title: &str, colour: u32, dialog: bool, qh: &QueueHandle<Client>) {
        let surface = self.compositor.create_surface(qh, ());
        let other = Other {
            surface: surface.clone(),
            colour,
        };
        let xdg = self.wm.get_xdg_surface(&surface, qh, other);
        let toplevel = xdg.get_toplevel(qh, colour);
        toplevel.set_title(title.into());
        if dialog {
            toplevel.set_parent(Some(&self.toplevel));
            toplevel.set_app_id(APP_ID.into());
        }
        surface.commit();
        self.others.push((surface, toplevel));
    }

    fn show_cursor(&self, pointer: &wl_pointer::WlPointer) {
        pointer.set_cursor(self.enter_serial, Some(&self.cursor_surface), 0, 0);
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let title = args.next().expect("TITLE");
    let log = File::options()
        .append(true)
        .open(args.next().expect("LOG_PATH"))
        .expect("log");
    let prompt_on_close = args.next().as_deref() == Some("prompt");
    let connection = Connection::connect_to_env().expect("WAYLAND_DISPLAY");
    let (globals, mut queue) =
        wayland_client::globals::registry_queue_init::<Client>(&connection).unwrap();
    let qh = queue.handle();
    let compositor: wl_compositor::WlCompositor = globals.bind(&qh, 4..=6, ()).unwrap();
    let wm: xdg_wm_base::XdgWmBase = globals.bind(&qh, 1..=1, ()).unwrap();
    let _seat: wl_seat::WlSeat = globals.bind(&qh, 1..=7, ()).unwrap();
    let surface = compositor.create_surface(&qh, ());
    let xdg = wm.get_xdg_surface(&surface, &qh, ());
    let toplevel = xdg.get_toplevel(&qh, ());
    let cursor_surface = compositor.create_surface(&qh, ());
    let mut client = Client {
        log,
        title,
        wm,
        xdg,
        toplevel,
        shm: globals.bind(&qh, 1..=1, ()).unwrap(),
        constraints: globals.bind(&qh, 1..=1, ()).unwrap(),
        relative: globals.bind(&qh, 1..=1, ()).unwrap(),
        compositor,
        surface,
        cursor_surface,
        pointer: None,
        locked: None,
        relative_pointer: None,
        enter_serial: 0,
        size: (320, 240),
        drawn: (0, 0),
        colour: 0,
        configured: false,
        xkb: None,
        others: Vec::new(),
        main_shown: false,
        prompt_on_close,
        prompted: false,
    };
    client.open_other("main", 0xff00_ff00, &qh);
    while !client.main_shown {
        queue.blocking_dispatch(&mut client).unwrap();
    }
    client.toplevel.set_title(client.title.clone());
    client.toplevel.set_app_id(APP_ID.into());
    client.surface.commit();
    let cursor = client.buffer(8, 8, 0xffff_ffff, &qh);
    client.cursor_surface.attach(Some(&cursor), 0, 0);
    client.cursor_surface.commit();
    let _ = &client.compositor;
    loop {
        queue.blocking_dispatch(&mut client).unwrap();
    }
}

impl Dispatch<wl_registry::WlRegistry, wayland_client::globals::GlobalListContents> for Client {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &wayland_client::globals::GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

impl Dispatch<xdg_wm_base::XdgWmBase, ()> for Client {
    fn event(
        _: &mut Self,
        wm: &xdg_wm_base::XdgWmBase,
        event: xdg_wm_base::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let xdg_wm_base::Event::Ping { serial } = event {
            wm.pong(serial);
        }
    }
}

impl Dispatch<xdg_surface::XdgSurface, ()> for Client {
    fn event(
        client: &mut Self,
        xdg: &xdg_surface::XdgSurface,
        event: xdg_surface::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let xdg_surface::Event::Configure { serial } = event {
            xdg.ack_configure(serial);
            client.configured = true;
            if client.drawn != client.size {
                client.draw(qh);
            }
        }
    }
}

impl Dispatch<xdg_surface::XdgSurface, Other> for Client {
    fn event(
        client: &mut Self,
        xdg: &xdg_surface::XdgSurface,
        event: xdg_surface::Event,
        other: &Other,
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let xdg_surface::Event::Configure { serial } = event {
            xdg.ack_configure(serial);
            let buffer = client.buffer(240, 180, other.colour, qh);
            other.surface.attach(Some(&buffer), 0, 0);
            other.surface.damage_buffer(0, 0, 240, 180);
            other.surface.commit();
            client.main_shown = true;
            client.log(format!("shown {:08x}", other.colour));
        }
    }
}

impl Dispatch<xdg_toplevel::XdgToplevel, ()> for Client {
    fn event(
        client: &mut Self,
        _: &xdg_toplevel::XdgToplevel,
        event: xdg_toplevel::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            xdg_toplevel::Event::Configure { width, height, .. } if width > 0 && height > 0 => {
                if (width, height) != client.size {
                    client.colour += 1;
                }
                client.size = (width, height);
            }
            xdg_toplevel::Event::Close if client.prompt_on_close && !client.prompted => {
                client.prompted = true;
                client.open_window("Save changes?", 0xffff_ff00, true, qh);
                client.log("asked to save".into());
            }
            xdg_toplevel::Event::Close => std::process::exit(0),
            _ => {}
        }
    }
}

impl Dispatch<wl_seat::WlSeat, ()> for Client {
    fn event(
        client: &mut Self,
        seat: &wl_seat::WlSeat,
        event: wl_seat::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        if let wl_seat::Event::Capabilities {
            capabilities: WEnum::Value(capabilities),
        } = event
        {
            if capabilities.contains(wl_seat::Capability::Pointer) && client.pointer.is_none() {
                let pointer = seat.get_pointer(qh, ());
                client.relative_pointer =
                    Some(client.relative.get_relative_pointer(&pointer, qh, ()));
                client.pointer = Some(pointer);
            }
            if capabilities.contains(wl_seat::Capability::Keyboard) {
                seat.get_keyboard(qh, ());
            }
        }
    }
}

impl Dispatch<wl_pointer::WlPointer, ()> for Client {
    fn event(
        client: &mut Self,
        pointer: &wl_pointer::WlPointer,
        event: wl_pointer::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            wl_pointer::Event::Enter {
                serial,
                surface_x,
                surface_y,
                ..
            } => {
                client.enter_serial = serial;
                client.show_cursor(pointer);
                client.log(format!("enter {} {}", surface_x.round(), surface_y.round()));
            }
            wl_pointer::Event::Motion {
                surface_x,
                surface_y,
                ..
            } => client.log(format!(
                "motion {} {}",
                surface_x.round(),
                surface_y.round()
            )),
            wl_pointer::Event::Button {
                button,
                state: WEnum::Value(state),
                ..
            } => {
                let pressed = state == wl_pointer::ButtonState::Pressed;
                client.log(format!("button {button} {}", u8::from(pressed)));
                if button == BTN_LEFT && pressed {
                    pointer.set_cursor(client.enter_serial, None, 0, 0);
                    client.locked = Some(client.constraints.lock_pointer(
                        &client.surface,
                        pointer,
                        None,
                        pointer_constraints::Lifetime::Oneshot,
                        qh,
                        (),
                    ));
                    client.colour += 1;
                    client.draw(qh);
                } else if button == BTN_LEFT {
                    if let Some(locked) = client.locked.take() {
                        locked.destroy();
                    }
                    client.show_cursor(pointer);
                }
            }
            wl_pointer::Event::Axis {
                axis: WEnum::Value(axis),
                value,
                ..
            } => client.log(format!("axis {axis:?} {}", value.round())),
            _ => {}
        }
    }
}

impl Dispatch<relative_pointer::ZwpRelativePointerV1, ()> for Client {
    fn event(
        client: &mut Self,
        _: &relative_pointer::ZwpRelativePointerV1,
        event: relative_pointer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let relative_pointer::Event::RelativeMotion { dx, dy, .. } = event
            && client.locked.is_some()
        {
            client.log(format!("relative {} {}", dx.round(), dy.round()));
        }
    }
}

impl Dispatch<locked_pointer::ZwpLockedPointerV1, ()> for Client {
    fn event(
        client: &mut Self,
        _: &locked_pointer::ZwpLockedPointerV1,
        event: locked_pointer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let locked_pointer::Event::Locked = event {
            client.log("locked".into());
        }
    }
}

impl Dispatch<wl_keyboard::WlKeyboard, ()> for Client {
    fn event(
        client: &mut Self,
        _: &wl_keyboard::WlKeyboard,
        event: wl_keyboard::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            wl_keyboard::Event::Keymap { fd, size, .. } => {
                use std::io::Read;
                let mut text = String::with_capacity(size as usize);
                let _ = File::from(fd).read_to_string(&mut text);
                let context = xkb::Context::new(xkb::CONTEXT_NO_FLAGS);
                let keymap = xkb::Keymap::new_from_string(
                    &context,
                    text.trim_end_matches('\0').to_string(),
                    xkb::KEYMAP_FORMAT_TEXT_V1,
                    xkb::KEYMAP_COMPILE_NO_FLAGS,
                );
                client.xkb = keymap.map(|keymap| xkb::State::new(&keymap));
            }
            wl_keyboard::Event::Modifiers {
                mods_depressed,
                mods_latched,
                mods_locked,
                group,
                ..
            } => {
                if let Some(state) = client.xkb.as_mut() {
                    state.update_mask(mods_depressed, mods_latched, mods_locked, 0, 0, group);
                }
            }
            wl_keyboard::Event::Key {
                key,
                state: WEnum::Value(state),
                ..
            } => {
                let pressed = state == wl_keyboard::KeyState::Pressed;
                let name = client
                    .xkb
                    .as_ref()
                    .map(|xkb| xkb::keysym_get_name(xkb.key_get_one_sym((key + 8).into())))
                    .unwrap_or_default();
                client.log(format!("key {key} {} {name}", u8::from(pressed)));
                if pressed && key == KEY_F8 {
                    client.open_window("dialog", 0xffff_ff00, true, qh);
                } else if pressed && key == KEY_F9 {
                    client.replace_window(qh);
                } else if pressed && key == KEY_F10 {
                    client.open_other("render", 0xffff_00ff, qh);
                } else if pressed && key == KEY_F11 {
                    let Some((surface, _)) = client.others.last() else {
                        return;
                    };
                    let surface = surface.clone();
                    let buffer = client.buffer(240, 180, 0xff00_ffff, qh);
                    surface.attach(Some(&buffer), 0, 0);
                    surface.damage_buffer(0, 0, 240, 180);
                    surface.commit();
                    client.log("repainted".into());
                } else if pressed {
                    client.colour += 1;
                    client.draw(qh);
                }
            }
            _ => {}
        }
    }
}

/// The other windows keep their one size; only the window under test reacts.
impl Dispatch<xdg_toplevel::XdgToplevel, u32> for Client {
    fn event(
        _: &mut Self,
        _: &xdg_toplevel::XdgToplevel,
        _: xdg_toplevel::Event,
        _: &u32,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}

delegate_noop!(Client: ignore wl_compositor::WlCompositor);
delegate_noop!(Client: ignore wl_shm::WlShm);
delegate_noop!(Client: ignore wl_shm_pool::WlShmPool);
delegate_noop!(Client: ignore wl_buffer::WlBuffer);
delegate_noop!(Client: ignore wl_surface::WlSurface);
delegate_noop!(Client: ignore pointer_constraints::ZwpPointerConstraintsV1);
delegate_noop!(Client: ignore relative_manager::ZwpRelativePointerManagerV1);
