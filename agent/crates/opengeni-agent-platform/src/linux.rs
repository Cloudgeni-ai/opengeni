//! Linux-specific platform bits.
//!
//! exec/fs/git themselves are portable and live in [`crate::native`]; this module
//! holds the genuinely Linux-specific pieces folded into the cross-platform
//! [`NativePlatform`](crate::NativePlatform): reporting the OS family, building a
//! shell command via the user's `$SHELL` (falling back to `/bin/sh`), and the
//! **X11 desktop backend** ([`LinuxDesktop`]) that powers screen capture +
//! computer-use input for the M8 desktop stream.
//!
//! # Desktop: X11 via the safe [`x11rb`] binding (no `unsafe`)
//!
//! The workspace forbids `unsafe_code`. [`LinuxDesktop`] therefore uses
//! [`x11rb`] — a pure-Rust, memory-safe X11 client — for everything:
//!
//! * **Capture**: `GetImage` on the root window (ZPixmap), converted to PNG.
//! * **Geometry**: the `RANDR` extension reports the real screen size; we fall
//!   back to the root window geometry when RANDR is absent (common under Xvfb).
//! * **Input**: the `XTEST` extension (`FakeInput`) synthesizes pointer motion,
//!   button press/release, key press/release, and scroll (buttons 4/5) — the same
//!   mechanism `xdotool` drives, but in-process and safe.
//!
//! A headless box opts into a desktop by spawning Xvfb (see
//! [`crate::virtual_desktop`]) and pointing `$DISPLAY` at it; [`LinuxDesktop`]
//! then connects exactly as it would to a real `:0`.

mod capture;
mod input;
mod keyboard;
mod window_activation;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use x11rb::connection::{Connection as _, RequestConnection as _};

pub use crate::linux_session::{X11Display, XServerCheck};
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConfigureWindowAux, ConnectionExt as _, InputFocus, MapState, Screen,
    StackMode, Window,
};

use opengeni_agent_proto::v1::{self, Os};

use crate::desktop::{CapturedFrame, DesktopBackend};
use crate::error::{PlatformError, PlatformResult};

#[path = "linux_input_route.rs"]
mod input_route;
#[path = "linux_key_bindings.rs"]
mod key_bindings;
#[path = "linux_keysym_layout.rs"]
mod keysym_layout;
#[path = "linux_keysyms.rs"]
mod keysyms;
#[path = "linux_paste_offer.rs"]
mod paste_offer;

use key_bindings::KeyBindings;

pub use self::capture::LinuxRgbaFrame;
use self::capture::{
    capture_drawable_rgba, encode_captured_png, ensure_redirected, is_virtual_display,
    name_window_pixmap, screen_geometry, CompositeState,
};
use self::input::{
    has_key_input, inject_inputs, inject_prepared_inputs, prepare_inputs,
    require_session_on_screen, require_xtest, same_x11_client, verify_window_input_owners,
    x_button_code, PreparedInput, X11ServerGuard, KEY_PRESS, KEY_RELEASE, MAX_SCROLL_CLICKS,
};
use self::keyboard::{keyboard_layout_not_ready, parse_named_key_chord, read_keymap_row};
pub use self::keyboard::{
    linux_layout_text_keysyms, linux_named_key_chord_keys, validate_linux_named_key_chord,
};
use self::window_activation::verify_activation_state;
pub use self::window_activation::{LinuxWindowActivation, LinuxWindowActivationError};
pub use keysym_layout::{CompositorKey, CompositorLayout, KeymapNames};
pub use paste_offer::{LinuxPasteOffer, LinuxPasteOutcome, LinuxPreviousClipboard};

/// The OS family this build targets.
#[must_use]
pub(crate) fn os() -> Os {
    Os::Linux
}

/// Builds a command that runs `parts` through the user's POSIX shell.
///
/// The joined command is passed to `sh -c` (or `$SHELL -c`). We intentionally do
/// NOT re-quote the parts: when the caller sets `shell = true` they have opted
/// into shell interpretation of the joined string, mirroring how a terminal
/// `sh -c "<line>"` behaves.
pub(crate) fn shell_command(parts: &[String]) -> tokio::process::Command {
    // `$SHELL`, else `/bin/sh`, else dash or bash when that is gone.
    let shell = crate::system_shell::environment_shell();
    let mut cmd = tokio::process::Command::new(shell);
    cmd.arg("-c").arg(parts.join(" "));
    cmd
}

// =============================================================================
// X11 desktop backend (capture + computer-use input via the safe x11rb binding)
// =============================================================================

/// An X11 desktop backend: screen capture + synthetic input over a connection to
/// the display named by `$DISPLAY` (a real screen or an Xvfb virtual framebuffer).
///
/// All X11 access goes through [`x11rb`] (safe, pure-Rust), so this backend needs
/// no `unsafe`. The connection is opened per operation rather than held, because
/// the backend lives behind an `Arc<dyn DesktopBackend>` shared across the capture
/// pump and the input handler, and an `x11rb` connection is not `Sync` for
/// concurrent request issue; opening per-call keeps the backend trivially
/// shareable and each capture/inject self-contained. Capture is ~30ms on a typical
/// screen, well within the framebuffer pump's frame budget.
#[derive(Debug, Clone)]
pub struct LinuxDesktop {
    /// The display to connect to (e.g. `":0"`, `":99"`) and its authority.
    display: X11Display,
    composite: Option<Arc<Mutex<CompositeState>>>,
    /// Spare keycodes this session bound, restored when the last handle drops.
    key_bindings: Arc<KeyBindings>,
}

const MAX_CLIENT_WINDOWS: u32 = 4_096;
const MAX_WINDOW_TITLE_LONGS: u32 = 4_096;

/// One X11 top-level client window discovered on the desktop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxWindow {
    /// X11 window id; meaningful only on this display generation.
    pub id: u32,
    /// `_NET_WM_PID` when the client publishes it.
    pub process_id: Option<u32>,
    /// UTF-8/EWMH title, with the legacy WM name as fallback.
    pub title: String,
    /// Root-relative logical pixel bounds.
    pub bounds: LinuxWindowRect,
}

/// Root-relative X11 window rectangle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinuxWindowRect {
    /// Left edge.
    pub x: i32,
    /// Top edge.
    pub y: i32,
    /// Width.
    pub width: u32,
    /// Height.
    pub height: u32,
}

impl LinuxDesktop {
    /// Opens the desktop of the user this agent runs as: `$DISPLAY` when it is
    /// set, otherwise the display and authority file of that user's graphical
    /// login session (see [`crate::linux_session`]), otherwise `:0`. Verifies a
    /// connection can actually be established and the `XTEST` extension is
    /// present.
    ///
    /// # Errors
    ///
    /// Returns a plain reason when no desktop is reachable, saying why (no one
    /// signed in, another user's screen, Wayland, the display refused the
    /// connection). The caller maps this to `display_unavailable`: a value,
    /// never a crash.
    pub fn open_default() -> Result<Self, String> {
        Self::first_display(|display| Self::open_display(display.clone()))
    }

    /// The display [`Self::open_default`] would open, checked the same way
    /// (it connects and has `XTEST`) but without opening a desktop on it. A
    /// helper started without `DISPLAY` uses it to join the person's session.
    ///
    /// # Errors
    ///
    /// The same plain reason as [`Self::open_default`].
    pub fn find_default_display() -> Result<X11Display, String> {
        Self::first_display(|display| {
            let (conn, _screen) = display.connect().map_err(|error| error.to_string())?;
            require_xtest(&conn)?;
            Ok(display.clone())
        })
    }

    /// The first candidate display `open` accepts, or why none did.
    fn first_display<T>(open: impl Fn(&X11Display) -> Result<T, String>) -> Result<T, String> {
        let candidates = crate::linux_session::display_candidates(
            &crate::linux_session::AgentIdentity::current(),
            &crate::linux_session::SessionRoots::default(),
        );
        let mut last = None;
        for display in &candidates.displays {
            match open(display) {
                Ok(opened) => return Ok(opened),
                Err(error) => last = Some((display.name.clone(), error)),
            }
        }
        let (display, error) = last.unwrap_or_else(|| (":0".into(), "no display to try".into()));
        Err(crate::linux_session::unavailable_reason(
            &candidates,
            &display,
            &error,
        ))
    }

    /// The display this desktop is open on.
    #[must_use]
    pub fn display(&self) -> &X11Display {
        &self.display
    }

    /// Opens the backend against one exact display.
    ///
    /// # Errors
    ///
    /// Why the display did not open, such as a refused cookie or a missing
    /// `XTEST` extension.
    pub fn open_display(display: X11Display) -> Result<Self, String> {
        // Probe a real connection so a stale/dead $DISPLAY does not falsely report
        // a desktop. Drop it immediately; subsequent ops reconnect.
        let (conn, screen) = display.connect().map_err(|error| error.to_string())?;
        require_xtest(&conn)?;
        key_bindings::prune_ended_sessions(&conn, conn.setup().roots[screen].root);
        let composite = conn
            .extension_information(x11rb::protocol::composite::X11_EXTENSION_NAME)
            .map_err(|error| format!("XComposite query failed: {error}"))?
            .map(|_| {
                Arc::new(Mutex::new(CompositeState {
                    connection: conn,
                    redirected: BTreeSet::new(),
                }))
            });
        let key_bindings = Arc::new(KeyBindings::new(display.clone()));
        let desktop = Self {
            display,
            composite,
            key_bindings,
        };
        // Establish backing storage for already-mapped windows before anything
        // can occlude them. Enumeration remains best-effort here; AT-SPI/screen
        // control still works when a hostile window races startup.
        let _ = desktop.windows_blocking();
        Ok(desktop)
    }

    /// Enumerates current EWMH client windows, with a root-tree fallback for
    /// minimal Xvfb seats that have no window manager.
    ///
    /// # Errors
    ///
    /// Returns a typed platform failure when the display cannot be queried.
    pub async fn windows(&self) -> PlatformResult<Vec<LinuxWindow>> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.windows_blocking())
            .await
            .map_err(|error| PlatformError::os(format!("X11 window-list task join: {error}")))?
    }

    /// Captures one exact X11 client window from its Composite backing pixmap,
    /// including when another window occludes it.
    ///
    /// # Errors
    ///
    /// Returns a typed platform failure if the window disappeared, Composite is
    /// unavailable, or the backing pixmap cannot be read.
    pub async fn capture_window(&self, window_id: u32) -> PlatformResult<CapturedFrame> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.capture_window_blocking(window_id))
            .await
            .map_err(|error| PlatformError::os(format!("X11 window capture task join: {error}")))?
    }

    /// Captures the complete screen as tightly packed RGBA8 without an
    /// intermediate image encode. Intended for a placement-local live encoder.
    ///
    /// # Errors
    ///
    /// Returns a typed platform failure when the display cannot be queried or
    /// the X11 capture task cannot complete.
    pub async fn capture_rgba(&self) -> PlatformResult<LinuxRgbaFrame> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.capture_rgba_blocking())
            .await
            .map_err(|error| PlatformError::os(format!("X11 RGBA capture task join: {error}")))?
    }

    /// Captures one XComposite-backed window as RGBA8, including while it is
    /// occluded, without an intermediate PNG encode.
    ///
    /// # Errors
    ///
    /// Returns a typed platform failure if the window disappeared, Composite
    /// capture fails, or the X11 capture task cannot complete.
    pub async fn capture_window_rgba(&self, window_id: u32) -> PlatformResult<LinuxRgbaFrame> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.capture_window_rgba_blocking(window_id))
            .await
            .map_err(|error| {
                PlatformError::os(format!("X11 window RGBA capture task join: {error}"))
            })?
    }

    /// Raises one exact client window and injects a bounded input batch against
    /// the root-relative geometry that was correlated before dispatch.
    ///
    /// # Errors
    ///
    /// Returns a typed failure when the window moved/disappeared or XTEST did
    /// not accept the batch. The geometry check and input share one X connection.
    pub async fn inject_window(
        &self,
        window_id: u32,
        expected_bounds: LinuxWindowRect,
        inputs: Vec<v1::DesktopInput>,
    ) -> PlatformResult<()> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || {
            this.inject_window_blocking(window_id, expected_bounds, &inputs)
        })
        .await
        .map_err(|error| PlatformError::os(format!("X11 window input task join: {error}")))?
    }

    /// Gives keyboard focus to one exact client window without changing its
    /// stacking order. Semantic accessibility focus is scoped to the focused
    /// X11 client; AT-SPI alone may report success while Chromium immediately
    /// discards element focus when its client is not the keyboard focus owner.
    ///
    /// # Errors
    ///
    /// Returns a typed failure when the correlated window disappeared, moved,
    /// resized, or rejected X11 keyboard focus before semantic dispatch.
    pub async fn focus_window(
        &self,
        window_id: u32,
        expected_bounds: LinuxWindowRect,
    ) -> PlatformResult<()> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || {
            this.focus_window_blocking(window_id, expected_bounds)
        })
        .await
        .map_err(|error| PlatformError::os(format!("X11 window focus task join: {error}")))?
    }

    /// Delivers a bounded batch only while the original activated client still
    /// owns focus. Identity and ownership checks share the delivery connection.
    ///
    /// # Errors
    /// Refuses changed ownership before delivery; failures after input retain
    /// an ambiguous outcome and must never be blindly replayed.
    pub async fn inject_activated_window(
        &self,
        activation: LinuxWindowActivation,
        inputs: Vec<v1::DesktopInput>,
    ) -> Result<(), LinuxWindowActivationError> {
        let this = self.clone();
        crate::spawn_blocking_reserved(move || {
            if this.display.name != activation.display_name {
                return Err(LinuxWindowActivationError::before(PlatformError::NotFound(
                    "window input belongs to another display".into(),
                )));
            }
            input_route::validate_input_size(&inputs)
                .map_err(LinuxWindowActivationError::before)?;
            let (conn, screen) = this.connect().map_err(LinuxWindowActivationError::before)?;
            // The fresh delivery connection owns every temporary grab. Closing
            // its socket on a hard deadline releases them even if an X reply
            // stops arriving; an async timeout alone cannot stop blocking I/O.
            let deadline = input_route::DeliveryDeadline::start(&conn)
                .map_err(LinuxWindowActivationError::before)?;
            if has_key_input(&inputs) {
                this.key_bindings.prepare();
            }
            let guard =
                X11ServerGuard::acquire(&conn).map_err(LinuxWindowActivationError::before)?;
            let (prepared, plan) =
                prepare_inputs(&conn, &inputs).map_err(LinuxWindowActivationError::before)?;
            verify_activation_state(&conn, &screen, &activation.window, activation.route)
                .map_err(LinuxWindowActivationError::before)?;
            verify_window_input_owners(&conn, screen.root, activation.window.id, &prepared)
                .map_err(LinuxWindowActivationError::before)?;
            this.key_bindings
                .claim(&conn, screen.root, &plan, true)
                .map_err(LinuxWindowActivationError::before)?;
            // The route proof below follows the session's key bindings, so
            // bound glyphs are verified like every other key.
            let routing =
                input_route::preflight(&conn, screen.root, activation.window.id, &prepared)
                    .map_err(LinuxWindowActivationError::before)?;
            // A grab probe can emit focus/crossing notifications. Check the
            // original authority again with only the empty XI1 slave keeper
            // retained. The master route remains owned by the original client.
            verify_activation_state(&conn, &screen, &activation.window, activation.route)
                .map_err(LinuxWindowActivationError::before)?;
            verify_window_input_owners(&conn, screen.root, activation.window.id, &prepared)
                .map_err(LinuxWindowActivationError::before)?;
            inject_prepared_inputs(&conn, screen.root, &this.display, &prepared)
                .map_err(LinuxWindowActivationError::after)?;
            verify_activation_state(&conn, &screen, &activation.window, activation.route)
                .map_err(LinuxWindowActivationError::after)?;
            verify_window_input_owners(&conn, screen.root, activation.window.id, &prepared)
                .map_err(LinuxWindowActivationError::after)?;
            routing
                .verify(&conn, screen.root)
                .map_err(LinuxWindowActivationError::after)?;
            routing
                .release(&conn)
                .map_err(LinuxWindowActivationError::after)?;
            guard.release().map_err(LinuxWindowActivationError::after)?;
            deadline.finish().map_err(LinuxWindowActivationError::after)
        })
        .await
        .map_err(|error| {
            LinuxWindowActivationError::after(PlatformError::os(format!(
                "X11 exact window delivery task join: {error}"
            )))
        })?
    }

    /// Whether the connected display exposes the Composite extension required
    /// for occlusion-independent client-window capture.
    #[must_use]
    pub fn supports_window_capture(&self) -> bool {
        self.composite.is_some()
    }

    /// Establishes a fresh X11 connection plus the default screen for one op.
    /// A desktop found through a login session refuses once that session is
    /// no longer the one on the screen, so nothing is captured from or typed
    /// into a desktop nobody sees.
    /// Takes the CLIPBOARD selection with `text` on a dedicated connection
    /// until the returned offer is dropped, so the caller can paste it and
    /// learn when the focused client has read it.
    ///
    /// # Errors
    /// Unsupported when the display refuses the selection or the text needs
    /// an incremental transfer.
    pub fn offer_paste_text(&self, text: String) -> PlatformResult<LinuxPasteOffer> {
        self.require_current_session()?;
        paste_offer::offer(&self.display, text)
    }

    fn connect(&self) -> PlatformResult<(x11rb::rust_connection::RustConnection, Screen)> {
        self.require_current_session()?;
        let (conn, screen_num) = self.display.connect().map_err(|e| {
            PlatformError::os(format!("connect X display {}: {e}", self.display.name))
        })?;
        let screen = conn.setup().roots[screen_num].clone();
        Ok((conn, screen))
    }

    fn require_current_session(&self) -> PlatformResult<()> {
        require_session_on_screen(&self.display)
    }

    /// Why this desktop may not be used right now, in plain words: its login
    /// session is no longer the one on the screen, or it ended. `None` while
    /// it may be used.
    #[must_use]
    pub fn session_unavailable_reason(&self) -> Option<String> {
        self.display
            .session
            .as_deref()
            .and_then(|session| crate::linux_session::require_current_session(session).err())
    }

    fn composite(&self) -> PlatformResult<MutexGuard<'_, CompositeState>> {
        self.require_current_session()?;
        self.composite
            .as_ref()
            .ok_or_else(|| {
                PlatformError::Unsupported("XComposite is unavailable on this display".to_string())
            })?
            .lock()
            .map_err(|_| PlatformError::os("XComposite connection lock was poisoned"))
    }
}

#[async_trait]
impl DesktopBackend for LinuxDesktop {
    fn probe(&self) -> Option<v1::Display> {
        let (conn, screen) = self.connect().ok()?;
        let (width, height) = screen_geometry(&conn, &screen);
        let virtual_fb = is_virtual_display(&self.display.name);
        Some(v1::Display {
            id: self.display.name.clone(),
            width,
            height,
            r#virtual: virtual_fb,
        })
    }

    async fn capture(&self) -> PlatformResult<CapturedFrame> {
        // x11rb is blocking; run the capture on the blocking pool so the async
        // runtime is never stalled by a slow GetImage.
        let this = self.clone();
        crate::spawn_blocking_reserved(move || this.capture_blocking())
            .await
            .map_err(|e| PlatformError::os(format!("capture task join: {e}")))?
    }

    async fn inject(&self, input: &v1::DesktopInput) -> PlatformResult<()> {
        let this = self.clone();
        let input = input.clone();
        crate::spawn_blocking_reserved(move || this.inject_blocking(std::slice::from_ref(&input)))
            .await
            .map_err(|e| PlatformError::os(format!("inject task join: {e}")))?
    }
}

impl LinuxDesktop {
    /// Captures the root window via `GetImage` and PNG-encodes it. Runs on the
    /// blocking pool (x11rb is synchronous).
    fn capture_blocking(&self) -> PlatformResult<CapturedFrame> {
        let frame = self.capture_rgba_blocking()?;
        encode_captured_png(&frame)
    }

    fn capture_rgba_blocking(&self) -> PlatformResult<LinuxRgbaFrame> {
        let (conn, screen) = self.connect()?;
        let (width, height) = screen_geometry(&conn, &screen);
        capture_drawable_rgba(&conn, screen.root, width, height)
    }

    fn windows_blocking(&self) -> PlatformResult<Vec<LinuxWindow>> {
        let (conn, screen) = self.connect()?;
        let stacking = intern_existing_atom(&conn, b"_NET_CLIENT_LIST_STACKING")?;
        let clients = intern_existing_atom(&conn, b"_NET_CLIENT_LIST")?;
        let net_wm_pid = intern_existing_atom(&conn, b"_NET_WM_PID")?;
        let net_wm_name = intern_existing_atom(&conn, b"_NET_WM_NAME")?;
        let utf8_string = intern_existing_atom(&conn, b"UTF8_STRING")?;

        let mut ids = stacking
            .and_then(|atom| window_property(&conn, screen.root, atom).ok())
            .filter(|ids| !ids.is_empty())
            .or_else(|| {
                clients
                    .and_then(|atom| window_property(&conn, screen.root, atom).ok())
                    .filter(|ids| !ids.is_empty())
            })
            .unwrap_or_else(|| {
                conn.query_tree(screen.root)
                    .ok()
                    .and_then(|cookie| cookie.reply().ok())
                    .map_or_else(Vec::new, |reply| reply.children)
            });
        ids.truncate(MAX_CLIENT_WINDOWS as usize);
        let mut seen = BTreeSet::new();
        ids.retain(|id| seen.insert(*id));

        let mut windows = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(window) =
                inspect_window(&conn, &screen, id, net_wm_pid, net_wm_name, utf8_string)
            {
                windows.push(window);
            }
        }
        self.sync_redirected_windows(&windows)?;
        Ok(windows)
    }

    fn capture_window_blocking(&self, window_id: u32) -> PlatformResult<CapturedFrame> {
        let frame = self.capture_window_rgba_blocking(window_id)?;
        encode_captured_png(&frame)
    }

    fn capture_window_rgba_blocking(&self, window_id: u32) -> PlatformResult<LinuxRgbaFrame> {
        let mut composite = self.composite()?;
        ensure_redirected(&mut composite, window_id)?;
        let geometry = composite
            .connection
            .get_geometry(window_id)
            .map_err(|error| {
                PlatformError::os(format!(
                    "request geometry for X11 window {window_id:#x}: {error}"
                ))
            })?
            .reply()
            .map_err(|error| {
                PlatformError::NotFound(format!(
                    "X11 window {window_id:#x} disappeared before capture: {error}"
                ))
            })?;
        if geometry.width == 0 || geometry.height == 0 {
            return Err(PlatformError::Unsupported(format!(
                "X11 window {window_id:#x} has empty geometry"
            )));
        }

        let pixmap = composite.connection.generate_id().map_err(|error| {
            PlatformError::os(format!("allocate XComposite pixmap id: {error}"))
        })?;
        let result = (|| {
            name_window_pixmap(&mut composite, window_id, pixmap)?;
            capture_drawable_rgba(
                &composite.connection,
                pixmap,
                u32::from(geometry.width),
                u32::from(geometry.height),
            )
        })();

        // The named pixmap is per-capture; the redirect deliberately remains
        // owned by the dedicated connection so obscured contents stay complete.
        if let Ok(cookie) = composite.connection.free_pixmap(pixmap) {
            let _ = cookie.check();
        }
        result
    }

    fn sync_redirected_windows(&self, windows: &[LinuxWindow]) -> PlatformResult<()> {
        use x11rb::protocol::composite::{ConnectionExt as _, Redirect};

        let Some(state) = &self.composite else {
            return Ok(());
        };
        let mut state = state
            .lock()
            .map_err(|_| PlatformError::os("XComposite connection lock was poisoned"))?;
        let current: BTreeSet<Window> = windows.iter().map(|window| window.id).collect();
        let departed_windows: Vec<Window> =
            state.redirected.difference(&current).copied().collect();
        for window in departed_windows {
            if let Ok(cookie) = state
                .connection
                .composite_unredirect_window(window, Redirect::AUTOMATIC)
            {
                let _ = cookie.check();
            }
            state.redirected.remove(&window);
        }
        for window in current {
            // Input-only/helper windows may reject Composite redirection. One
            // such client must not erase every otherwise usable window from
            // discovery; capture of that exact target will return its own error.
            let _ = ensure_redirected(&mut state, window);
        }
        Ok(())
    }

    /// Synthesizes one input event via the `XTEST` `FakeInput` request.
    fn inject_blocking(&self, inputs: &[v1::DesktopInput]) -> PlatformResult<()> {
        let (conn, screen) = self.connect()?;
        inject_inputs(
            &conn,
            screen.root,
            &self.display,
            &self.key_bindings,
            inputs,
        )
    }

    fn inject_window_blocking(
        &self,
        window_id: Window,
        expected_bounds: LinuxWindowRect,
        inputs: &[v1::DesktopInput],
    ) -> PlatformResult<()> {
        let (conn, screen) = self.connect()?;
        let current = window_bounds(&conn, &screen, window_id).ok_or_else(|| {
            PlatformError::NotFound(format!(
                "X11 window {window_id:#x} disappeared before input"
            ))
        })?;
        if current != expected_bounds {
            return Err(PlatformError::NotFound(format!(
                "X11 window {window_id:#x} moved or resized before input"
            )));
        }
        conn.configure_window(
            window_id,
            &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
        )
        .map_err(|error| {
            PlatformError::os(format!(
                "request raise for X11 window {window_id:#x}: {error}"
            ))
        })?
        .check()
        .map_err(|error| PlatformError::os(format!("raise X11 window {window_id:#x}: {error}")))?;
        conn.set_input_focus(InputFocus::PARENT, window_id, x11rb::CURRENT_TIME)
            .map_err(|error| {
                PlatformError::os(format!(
                    "request focus for X11 window {window_id:#x}: {error}"
                ))
            })?
            .check()
            .map_err(|error| {
                PlatformError::os(format!("focus X11 window {window_id:#x}: {error}"))
            })?;
        inject_inputs(
            &conn,
            screen.root,
            &self.display,
            &self.key_bindings,
            inputs,
        )
    }

    fn focus_window_blocking(
        &self,
        window_id: Window,
        expected_bounds: LinuxWindowRect,
    ) -> PlatformResult<()> {
        let (conn, screen) = self.connect()?;
        let current = window_bounds(&conn, &screen, window_id).ok_or_else(|| {
            PlatformError::NotFound(format!(
                "X11 window {window_id:#x} disappeared before focus"
            ))
        })?;
        if current != expected_bounds {
            return Err(PlatformError::NotFound(format!(
                "X11 window {window_id:#x} moved or resized before focus"
            )));
        }
        conn.set_input_focus(InputFocus::PARENT, window_id, x11rb::CURRENT_TIME)
            .map_err(|error| {
                PlatformError::os(format!(
                    "request focus for X11 window {window_id:#x}: {error}"
                ))
            })?
            .check()
            .map_err(|error| {
                PlatformError::os(format!("focus X11 window {window_id:#x}: {error}"))
            })?;
        conn.flush()
            .map_err(|error| PlatformError::os(format!("flush X11 window focus: {error}")))
    }
}

// --- Window discovery + geometry + image conversion -------------------------

fn intern_existing_atom(
    conn: &x11rb::rust_connection::RustConnection,
    name: &[u8],
) -> PlatformResult<Option<Atom>> {
    let reply = conn
        .intern_atom(true, name)
        .map_err(|error| {
            PlatformError::os(format!(
                "request X11 atom {}: {error}",
                String::from_utf8_lossy(name)
            ))
        })?
        .reply()
        .map_err(|error| {
            PlatformError::os(format!(
                "resolve X11 atom {}: {error}",
                String::from_utf8_lossy(name)
            ))
        })?;
    Ok((reply.atom != x11rb::NONE).then_some(reply.atom))
}

fn window_property(
    conn: &x11rb::rust_connection::RustConnection,
    window: Window,
    property: Atom,
) -> PlatformResult<Vec<Window>> {
    let reply = conn
        .get_property(
            false,
            window,
            property,
            AtomEnum::WINDOW,
            0,
            MAX_CLIENT_WINDOWS,
        )
        .map_err(|error| PlatformError::os(format!("request X11 client list: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("read X11 client list: {error}")))?;
    Ok(reply.value32().map_or_else(Vec::new, Iterator::collect))
}

fn inspect_window(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
    id: Window,
    net_wm_pid: Option<Atom>,
    net_wm_name: Option<Atom>,
    utf8_string: Option<Atom>,
) -> Option<LinuxWindow> {
    let attributes = conn.get_window_attributes(id).ok()?.reply().ok()?;
    if attributes.map_state == MapState::UNMAPPED {
        return None;
    }
    let bounds = window_bounds(conn, screen, id)?;

    let process_id = net_wm_pid.and_then(|atom| u32_property(conn, id, atom));
    let title = net_wm_name
        .zip(utf8_string)
        .and_then(|(property, kind)| string_property(conn, id, property, kind))
        .filter(|title| !title.is_empty())
        .or_else(|| string_property(conn, id, AtomEnum::WM_NAME.into(), AtomEnum::STRING.into()))
        .unwrap_or_default();
    Some(LinuxWindow {
        id,
        process_id,
        title,
        bounds,
    })
}

fn window_bounds(
    conn: &x11rb::rust_connection::RustConnection,
    screen: &Screen,
    id: Window,
) -> Option<LinuxWindowRect> {
    let geometry = conn.get_geometry(id).ok()?.reply().ok()?;
    if geometry.width == 0 || geometry.height == 0 {
        return None;
    }
    let translated = conn
        .translate_coordinates(id, screen.root, 0, 0)
        .ok()?
        .reply()
        .ok()?;
    if !translated.same_screen {
        return None;
    }
    Some(LinuxWindowRect {
        x: i32::from(translated.dst_x),
        y: i32::from(translated.dst_y),
        width: u32::from(geometry.width),
        height: u32::from(geometry.height),
    })
}

fn u32_property(
    conn: &x11rb::rust_connection::RustConnection,
    window: Window,
    property: Atom,
) -> Option<u32> {
    conn.get_property(false, window, property, AtomEnum::CARDINAL, 0, 1)
        .ok()?
        .reply()
        .ok()?
        .value32()?
        .next()
}

fn string_property(
    conn: &x11rb::rust_connection::RustConnection,
    window: Window,
    property: Atom,
    kind: Atom,
) -> Option<String> {
    let reply = conn
        .get_property(false, window, property, kind, 0, MAX_WINDOW_TITLE_LONGS)
        .ok()?
        .reply()
        .ok()?;
    let bytes: Vec<u8> = reply.value8()?.take(16 * 1024).collect();
    let value = String::from_utf8_lossy(&bytes)
        .trim_matches(char::from(0))
        .trim()
        .to_string();
    Some(value)
}

#[cfg(test)]
mod tests;
