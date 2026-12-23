//! Reading window and screen pixels, and encoding them.

use crate::desktop::CapturedFrame;
use crate::error::{PlatformError, PlatformResult};
use std::collections::{BTreeMap, BTreeSet};
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat, Screen, Window};

/// One unencoded X11 capture. Computer live-view encoding consumes this
/// directly so a frame is never PNG-encoded only to be decoded and encoded as
/// JPEG again. The ordinary desktop relay continues to use [`CapturedFrame`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxRgbaFrame {
    /// Tightly packed RGBA8 pixels.
    pub rgba: Vec<u8>,
    /// Capture width in pixels.
    pub width: u32,
    /// Capture height in pixels.
    pub height: u32,
}

#[derive(Debug)]
pub(super) struct CompositeState {
    pub(super) connection: x11rb::rust_connection::RustConnection,
    pub(super) redirected: BTreeSet<Window>,
}

pub(super) fn ensure_redirected(state: &mut CompositeState, window: Window) -> PlatformResult<()> {
    use x11rb::protocol::composite::{ConnectionExt as _, Redirect};

    if state.redirected.contains(&window) {
        return Ok(());
    }
    state
        .connection
        .composite_redirect_window(window, Redirect::AUTOMATIC)
        .map_err(|error| {
            PlatformError::os(format!(
                "request redirect for X11 window {window:#x}: {error}"
            ))
        })?
        .check()
        .map_err(|error| PlatformError::os(format!("redirect X11 window {window:#x}: {error}")))?;
    state.redirected.insert(window);
    Ok(())
}

pub(super) fn name_window_pixmap(
    state: &mut CompositeState,
    window: Window,
    pixmap: u32,
) -> PlatformResult<()> {
    fn attempt(state: &CompositeState, window: Window, pixmap: u32) -> Result<(), String> {
        use x11rb::protocol::composite::ConnectionExt as _;

        state
            .connection
            .composite_name_window_pixmap(window, pixmap)
            .map_err(|error| format!("request failed: {error}"))?
            .check()
            .map_err(|error| format!("server rejected request: {error}"))
    }

    match attempt(state, window, pixmap) {
        Ok(()) => Ok(()),
        Err(first) => {
            // An XID can be destroyed and reused between discovery snapshots.
            // Re-establish this connection's redirect ownership once rather
            // than trusting the local set forever; never retry a mutation.
            state.redirected.remove(&window);
            ensure_redirected(state, window)?;
            attempt(state, window, pixmap).map_err(|second| {
                PlatformError::os(format!(
                    "name backing pixmap for X11 window {window:#x}: {second} (first attempt: {first})"
                ))
            })
        }
    }
}

pub(super) fn capture_drawable_rgba(
    conn: &x11rb::rust_connection::RustConnection,
    drawable: u32,
    width: u32,
    height: u32,
) -> PlatformResult<LinuxRgbaFrame> {
    let w = u16::try_from(width).unwrap_or(u16::MAX);
    let h = u16::try_from(height).unwrap_or(u16::MAX);
    let image = conn
        .get_image(ImageFormat::Z_PIXMAP, drawable, 0, 0, w, h, u32::MAX)
        .map_err(|error| PlatformError::os(format!("request X11 drawable image: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read X11 drawable image: {error}")))?;
    let rgba = zpixmap_to_rgba(&image.data, width, height, image.depth);
    Ok(LinuxRgbaFrame {
        rgba,
        width,
        height,
    })
}

pub(super) fn encode_captured_png(frame: &LinuxRgbaFrame) -> PlatformResult<CapturedFrame> {
    let png = encode_png(&frame.rgba, frame.width, frame.height)?;
    Ok(CapturedFrame {
        png,
        width: frame.width,
        height: frame.height,
    })
}

/// Reports the screen geometry, preferring `RANDR`'s current mode (accurate under
/// a resized real screen) and falling back to the root window's `width/height`
/// (which is what Xvfb reports). Always returns a sane non-zero pair.
pub(super) fn screen_geometry(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
) -> (u32, u32) {
    use x11rb::protocol::randr::ConnectionExt as _;
    if let Ok(cookie) = conn.randr_get_screen_resources_current(screen.root) {
        if let Ok(res) = cookie.reply() {
            if let Some(crtc) = res.crtcs.first() {
                if let Ok(info) = conn.randr_get_crtc_info(*crtc, 0) {
                    if let Ok(info) = info.reply() {
                        if info.width > 0 && info.height > 0 {
                            return (u32::from(info.width), u32::from(info.height));
                        }
                    }
                }
            }
        }
    }
    (
        u32::from(screen.width_in_pixels),
        u32::from(screen.height_in_pixels),
    )
}

/// Whether a `$DISPLAY` name indicates a virtual framebuffer. Xvfb has no reliable
/// protocol marker, so we use the heuristic that high display numbers (>= 99, the
/// conventional Xvfb range used by `--virtual-desktop`) are virtual. A false
/// negative is harmless (it only affects the `virtual` flag the UI shows).
pub(super) fn is_virtual_display(display_name: &str) -> bool {
    display_name
        .trim_start_matches(':')
        .split('.')
        .next()
        .and_then(|n| n.parse::<u32>().ok())
        .is_some_and(|n| n >= 99)
}

/// Converts a server `ZPixmap` image buffer to tightly-packed RGBA8.
///
/// X servers commonly deliver 24/32-bit pixels as little-endian BGRX; we read each
/// 4-byte (or 3-byte) pixel and emit `R,G,B,255`.
///
/// # Row padding (stride)
///
/// A `ZPixmap` scanline is padded up to the server's `bitmap_format_scanline_pad`
/// (commonly 32 bits), so a row occupies `bytes_per_line >= width * bpp` bytes —
/// the padding bytes at the end of each row must be SKIPPED, not consumed as
/// pixels, or every row after the first is shifted and the frame shears. The
/// `GetImage` reply does not carry `bytes_per_line`, but `data.len()` is exactly
/// `bytes_per_line * height`, so we recover the true stride as `data.len() /
/// height` and walk each pixel at `row * stride + col * bpp`. A short/garbled
/// buffer falls back to the tight `width * bpp` stride and is clamped so a read
/// never panics.
pub(super) fn zpixmap_to_rgba(data: &[u8], width: u32, height: u32, depth: u8) -> Vec<u8> {
    let w = width as usize;
    let h = height as usize;
    let bpp = zpixmap_bytes_per_pixel(data.len(), width, height, depth);
    let tight = w * bpp;
    // True (possibly padded) bytes-per-line, recovered from the buffer length.
    // Fall back to the tight row when height is 0 or the buffer is shorter than a
    // single un-padded frame (we then clamp per-pixel below).
    let stride = if h > 0 && data.len() >= tight * h {
        data.len() / h
    } else {
        tight
    };
    let mut rgba = Vec::with_capacity(w * h * 4);
    for row in 0..h {
        let row_start = row * stride;
        for col in 0..w {
            let off = row_start + col * bpp;
            if off + 2 < data.len() {
                // BGRX byte order: byte0=B, byte1=G, byte2=R.
                rgba.push(data[off + 2]);
                rgba.push(data[off + 1]);
                rgba.push(data[off]);
                rgba.push(0xff);
            } else {
                rgba.extend_from_slice(&[0, 0, 0, 0xff]);
            }
        }
    }
    rgba
}

/// Picks the bytes-per-pixel for a `ZPixmap` buffer of `depth`. A depth <= 24
/// image whose buffer is exactly `width*height*3` is tightly-packed 24bpp;
/// otherwise the server delivered 4 bytes per pixel (the common 32bpp BGRX case),
/// possibly with row padding the caller accounts for via the stride.
pub(super) fn zpixmap_bytes_per_pixel(
    data_len: usize,
    width: u32,
    height: u32,
    depth: u8,
) -> usize {
    if depth <= 24 && data_len == (width as usize * height as usize * 3) {
        3
    } else {
        4
    }
}

/// PNG-encodes a tightly-packed RGBA8 buffer.
pub(super) fn encode_png(rgba: &[u8], width: u32, height: u32) -> PlatformResult<Vec<u8>> {
    use image::ImageEncoder as _;
    let mut out = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut out);
    encoder
        .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|e| {
            let mut detail = BTreeMap::new();
            detail.insert("stage".to_string(), "png-encode".to_string());
            PlatformError::Os {
                message: format!("png encode failed: {e}"),
                detail,
            }
        })?;
    Ok(out)
}
