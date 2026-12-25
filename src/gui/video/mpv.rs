// Minimal bindings to the libmpv client and software render APIs. All calls and
// the renderer live on one playback worker with advanced control disabled.
use super::Playback;
use anyhow::{Context, Result, ensure};
use eframe::egui::{Color32, ColorImage};
use libloading::Library;
use std::{
    ffi::{CStr, CString, c_char, c_int, c_void},
    path::Path,
    ptr,
};

type Handle = *mut c_void;

#[repr(C)]
struct RenderParam(c_int, *mut c_void);

#[repr(C)]
struct Event {
    id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct EndFile {
    reason: c_int,
    error: c_int,
}

macro_rules! mpv_api {
    ($($name:ident($($arg:ty),*) $(-> $ret:ty)?;)+) => {
        struct Api {
            $($name: unsafe extern "C" fn($($arg),*) $(-> $ret)?,)+
            _library: Library,
        }

        impl Api {
            fn load() -> Result<Self> {
                #[cfg(target_os = "macos")]
                let name = "libmpv.2.dylib";
                #[cfg(target_os = "windows")]
                let name = "mpv-2.dll";
                #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                let name = "libmpv.so.2";
                // Keep the library loaded until the render context and player are destroyed.
                unsafe {
                    let library = Library::new(name).context("Could not load libmpv")?;
                    Ok(Self {
                        $($name: *library.get(stringify!($name).as_bytes())?,)+
                        _library: library,
                    })
                }
            }
        }
    };
}

mpv_api! {
    mpv_create() -> Handle;
    mpv_initialize(Handle) -> c_int;
    mpv_terminate_destroy(Handle);
    mpv_set_option_string(Handle, *const c_char, *const c_char) -> c_int;
    mpv_command(Handle, *const *const c_char) -> c_int;
    mpv_get_property(Handle, *const c_char, c_int, *mut c_void) -> c_int;
    mpv_error_string(c_int) -> *const c_char;
    mpv_wait_event(Handle, f64) -> *const Event;
    mpv_render_context_create(*mut Handle, Handle, *mut RenderParam) -> c_int;
    mpv_render_context_update(Handle) -> u64;
    mpv_render_context_render(Handle, *mut RenderParam) -> c_int;
    mpv_render_context_free(Handle);
}

pub(super) struct Mpv {
    api: Api,
    core: Handle,
    renderer: Handle,
    pixels: Vec<u32>,
}

impl Mpv {
    pub(super) fn open(path: &Path) -> Result<Self> {
        let api = Api::load()?;
        let core = unsafe { (api.mpv_create)() };
        ensure!(!core.is_null(), "Could not create mpv player");
        let mut player = Self {
            api,
            core,
            renderer: ptr::null_mut(),
            pixels: Vec::new(),
        };
        for (option, value) in [
            (c"config", c"no"),
            (c"load-scripts", c"no"),
            (c"autoload-files", c"no"),
            (c"access-references", c"no"),
            (c"ytdl", c"no"),
            (c"vo", c"libmpv"),
            // The software renderer can crop outside the decoded frame when
            // libmpv applies phone-video rotation metadata.
            (c"video-rotate", c"no"),
            (c"idle", c"yes"),
            (c"keep-open", c"yes"),
        ] {
            player.check(unsafe {
                (player.api.mpv_set_option_string)(core, option.as_ptr(), value.as_ptr())
            })?;
        }
        player.check(unsafe { (player.api.mpv_initialize)(core) })?;
        const API_TYPE: c_int = 1;
        let mut params = [
            RenderParam(API_TYPE, c"sw".as_ptr().cast_mut().cast()),
            RenderParam(0, ptr::null_mut()),
        ];
        let status = unsafe {
            (player.api.mpv_render_context_create)(&mut player.renderer, core, params.as_mut_ptr())
        };
        player.check(status)?;
        let path = CString::new(path.as_os_str().as_encoded_bytes())?;
        player.command(&[c"loadfile", &path])?;
        Ok(player)
    }

    fn check(&self, status: c_int) -> Result<()> {
        if status < 0 {
            let message = unsafe { CStr::from_ptr((self.api.mpv_error_string)(status)) };
            anyhow::bail!("mpv: {}", message.to_string_lossy());
        }
        Ok(())
    }

    fn command(&self, args: &[&CStr]) -> Result<()> {
        let mut args: Vec<_> = args.iter().map(|arg| arg.as_ptr()).collect();
        args.push(ptr::null());
        self.check(unsafe { (self.api.mpv_command)(self.core, args.as_ptr()) })
    }

    pub(super) fn toggle_pause(&self) -> Result<()> {
        if self.flag(c"eof-reached") {
            self.seek(0.)?;
            self.command(&[c"set", c"pause", c"no"])
        } else {
            self.command(&[c"cycle", c"pause"])
        }
    }

    pub(super) fn seek(&self, position: f64) -> Result<()> {
        self.command(&[
            c"seek",
            &CString::new(position.to_string())?,
            c"absolute+exact",
        ])
    }

    fn flag(&self, property: &CStr) -> bool {
        const FLAG: c_int = 3;
        let mut value: c_int = 0;
        let status = unsafe {
            (self.api.mpv_get_property)(
                self.core,
                property.as_ptr(),
                FLAG,
                ptr::from_mut(&mut value).cast(),
            )
        };
        status >= 0 && value != 0
    }

    fn number(&self, property: &CStr) -> f64 {
        const DOUBLE: c_int = 5;
        let mut value: f64 = 0.;
        let status = unsafe {
            (self.api.mpv_get_property)(
                self.core,
                property.as_ptr(),
                DOUBLE,
                ptr::from_mut(&mut value).cast(),
            )
        };
        if status >= 0 && value.is_finite() {
            value.max(0.)
        } else {
            0.
        }
    }

    pub(super) fn playback(&self) -> Playback {
        Playback {
            position: self.number(c"time-pos"),
            duration: self.number(c"duration"),
            paused: self.flag(c"pause"),
        }
    }

    pub(super) fn check_events(&self) -> Result<()> {
        const END_FILE: c_int = 7;
        const FILE_LOADED: c_int = 8;
        loop {
            // mpv owns the event and its payload until the next wait_event call.
            let event = unsafe { &*(self.api.mpv_wait_event)(self.core, 0.) };
            match event.id {
                0 => return Ok(()),
                END_FILE => {
                    let end = unsafe { &*event.data.cast::<EndFile>() };
                    self.check(end.error)?;
                    anyhow::bail!("Video playback ended unexpectedly");
                }
                FILE_LOADED => ensure!(
                    self.number(c"vid") > 0.,
                    "Attachment has no playable video track"
                ),
                _ => {}
            }
        }
    }

    pub(super) fn frame(&mut self) -> Result<Option<ColorImage>> {
        const UPDATE_FRAME: u64 = 1;
        if unsafe { (self.api.mpv_render_context_update)(self.renderer) } & UPDATE_FRAME == 0 {
            return Ok(None);
        }

        let width = self.number(c"dwidth");
        let height = self.number(c"dheight");
        if width < 1. || height < 1. {
            return Ok(None);
        }
        // Bound uploads and CPU scaling work while keeping the source aspect ratio.
        let scale = (720. / width.max(height)).min(1.);
        // mpv 0.41's software scaler aligns its crop to even coordinates.
        let mut size =
            [width, height].map(|side| ((side * scale / 2.).round().max(1.) as c_int) * 2);
        let [width, height] = size.map(|n| n as usize);
        let mut stride = width * 4;
        // u32 storage meets libmpv's minimum alignment for rgb0.
        self.pixels.resize(width * height, 0);
        let mut params = [
            RenderParam(17, size.as_mut_ptr().cast()),
            RenderParam(18, c"rgb0".as_ptr().cast_mut().cast()),
            RenderParam(19, ptr::from_mut(&mut stride).cast()),
            RenderParam(20, self.pixels.as_mut_ptr().cast()),
            RenderParam(0, ptr::null_mut()),
        ];
        self.check(unsafe {
            (self.api.mpv_render_context_render)(self.renderer, params.as_mut_ptr())
        })?;
        let rotation = self.number(c"video-dec-params/rotate") as u32;
        let size = match rotation {
            90 | 270 => [height, width],
            _ => [width, height],
        };
        let mut pixels = Vec::with_capacity(width * height);
        for y in 0..size[1] {
            for x in 0..size[0] {
                let (source_x, source_y) = match rotation {
                    90 => (y, height - 1 - x),
                    180 => (width - 1 - x, height - 1 - y),
                    270 => (width - 1 - y, x),
                    _ => (x, y),
                };
                let [r, g, b, _] = self.pixels[source_y * width + source_x].to_ne_bytes();
                pixels.push(Color32::from_rgb(r, g, b));
            }
        }
        Ok(Some(ColorImage::new(size, pixels)))
    }
}

impl Drop for Mpv {
    fn drop(&mut self) {
        unsafe {
            if !self.renderer.is_null() {
                (self.api.mpv_render_context_free)(self.renderer);
            }
            (self.api.mpv_terminate_destroy)(self.core);
        }
    }
}
