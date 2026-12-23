//! Injecting pointer, key and text input through XTEST.

use super::key_bindings::{KeyBindingPlan, KeyBindings};
use crate::error::{PlatformError, PlatformResult};
use opengeni_agent_proto::v1;
use std::collections::BTreeSet;
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{ConnectionExt as _, Window};

use super::keyboard::{
    bind_character, bind_spare, keyboard_mapping, parse_named_key_chord, x11_text_check,
    X11KeyStroke, X11KeyboardMapping, X11TextCheck,
};
use super::X11Display;

/// XTEST is required for computer-use input; capture works without it, but a
/// desktop the agent cannot drive is not the desktop capability it advertises.
pub(super) fn require_xtest(
    conn: &impl x11rb::connection::RequestConnection,
) -> Result<(), String> {
    conn.extension_information(x11rb::protocol::xtest::X11_EXTENSION_NAME)
        .map_err(|e| format!("XTEST query failed: {e}"))?
        .map(|_| ())
        .ok_or_else(|| "it has no XTEST extension, which the agent needs to control it".to_string())
}

pub(super) enum PreparedInput {
    Pointer(v1::PointerEvent),
    Key {
        request: v1::KeyEvent,
        events: Vec<(u8, u8)>,
    },
    Scroll(v1::ScrollEvent),
}

// Blocks ordinary client topology/focus changes across preflight and delivery.
// This is not a device grab: hardware input and impervious XTEST clients remain
// possible, so a failed postcheck still has an unknown physical outcome.
pub(super) struct X11ServerGuard<'a> {
    pub(super) conn: &'a x11rb::rust_connection::RustConnection,
    pub(super) released: bool,
}

impl<'a> X11ServerGuard<'a> {
    pub(super) fn acquire(
        conn: &'a x11rb::rust_connection::RustConnection,
    ) -> PlatformResult<Self> {
        conn.grab_server()
            .map_err(|error| PlatformError::os(format!("request X11 delivery guard: {error}")))?
            .check()
            .map_err(|error| PlatformError::os(format!("confirm X11 delivery guard: {error}")))?;
        Ok(Self {
            conn,
            released: false,
        })
    }

    pub(super) fn release(mut self) -> PlatformResult<()> {
        self.conn
            .ungrab_server()
            .map_err(|error| PlatformError::os(format!("release X11 delivery guard: {error}")))?
            .check()
            .map_err(|error| {
                PlatformError::os(format!("confirm X11 delivery guard release: {error}"))
            })?;
        self.released = true;
        Ok(())
    }
}

impl Drop for X11ServerGuard<'_> {
    fn drop(&mut self) {
        if !self.released {
            // One server-side disconnect cleanup releases the guard/grabs and
            // registered XKB restoration. Do not reopen ordinary clients with
            // temporary controls still armed on this fresh delivery connection.
            let _ = rustix::net::shutdown(self.conn.stream(), rustix::net::Shutdown::Both);
        }
    }
}

pub(super) fn verify_window_input_owners(
    conn: &x11rb::rust_connection::RustConnection,
    root: Window,
    window: Window,
    inputs: &[PreparedInput],
) -> PlatformResult<()> {
    use x11rb::protocol::res::ConnectionExt as _;
    let points = inputs
        .iter()
        .filter_map(|input| match input {
            PreparedInput::Pointer(pointer) => Some((pointer.x, pointer.y)),
            PreparedInput::Scroll(scroll) => Some((scroll.x, scroll.y)),
            PreparedInput::Key { .. } => None,
        })
        .collect::<BTreeSet<_>>();
    let keyboard = inputs
        .iter()
        .any(|input| matches!(input, PreparedInput::Key { .. }));
    if points.is_empty() && !keyboard {
        return Ok(());
    }
    // Window/PID properties alone cannot identify a foreign embedded child.
    // XRes maps every resource to its actual owning client connection.
    let clients = conn
        .res_query_clients()
        .map_err(|error| {
            PlatformError::Unsupported(format!(
                "X11 window client ownership is unavailable: {error}"
            ))
        })?
        .reply()
        .map_err(|error| {
            PlatformError::Unsupported(format!(
                "X11 window client ownership is unavailable: {error}"
            ))
        })?
        .clients;
    if keyboard {
        let focused = conn
            .get_input_focus()
            .map_err(|error| PlatformError::os(format!("request X11 keyboard owner: {error}")))?
            .reply()
            .map_err(|error| PlatformError::os(format!("read X11 keyboard owner: {error}")))?
            .focus;
        // An XEmbed child can be a descendant of the intended window while
        // belonging to an entirely different client. Ancestry is insufficient.
        if !same_x11_client(window, focused, &clients) {
            return Err(PlatformError::NotFound(
                "window keyboard focus belongs to another client".into(),
            ));
        }
    }
    for (x, y) in points {
        let mut current = root;
        let mut visited = BTreeSet::new();
        let mut original_seen = false;
        let mut confirmed = false;
        for _ in 0..64 {
            if !visited.insert(current) {
                break;
            }
            original_seen |= current == window;
            let translated = conn
                .translate_coordinates(
                    root,
                    current,
                    i16::try_from(x).expect("point was preflighted"),
                    i16::try_from(y).expect("point was preflighted"),
                )
                .map_err(|error| {
                    PlatformError::os(format!("request X11 input point owner: {error}"))
                })?
                .reply()
                .map_err(|error| {
                    PlatformError::os(format!("read X11 input point owner: {error}"))
                })?;
            if !translated.same_screen {
                break;
            }
            if translated.child == x11rb::NONE {
                confirmed = original_seen && same_x11_client(window, current, &clients);
                break;
            }
            current = translated.child;
        }
        if !confirmed {
            return Err(PlatformError::NotFound(
                "window input point is covered or belongs to another client".into(),
            ));
        }
    }
    Ok(())
}

pub(super) fn same_x11_client(
    window: Window,
    child: Window,
    clients: &[x11rb::protocol::res::Client],
) -> bool {
    let owner = |resource| {
        clients
            .iter()
            .find(|client| resource & !client.resource_mask == client.resource_base)
            .map(|client| client.resource_base)
    };
    let expected = owner(window);
    expected.is_some() && owner(child) == expected
}

// Resolve the entire batch on its delivery connection before any XTEST input.
// A later unsupported glyph/chord must not turn an earlier emitted prefix into
// a supposedly definite failure. Characters the layout lacks only reserve spare
// keycodes here; the returned plan binds them for the session after every check
// passed.
pub(super) fn prepare_inputs(
    conn: &x11rb::rust_connection::RustConnection,
    inputs: &[v1::DesktopInput],
) -> PlatformResult<(Vec<PreparedInput>, KeyBindingPlan)> {
    let mut mapping = None;
    let mut check = None;
    let mut remap = KeyBindingPlan::default();
    let prepared = inputs
        .iter()
        .map(|input| match input.event.as_ref() {
            Some(v1::desktop_input::Event::Pointer(pointer)) => {
                validate_x11_point(pointer.x, pointer.y)?;
                Ok(PreparedInput::Pointer(*pointer))
            }
            Some(v1::desktop_input::Event::Scroll(scroll)) => {
                validate_x11_point(scroll.x, scroll.y)?;
                Ok(PreparedInput::Scroll(*scroll))
            }
            Some(v1::desktop_input::Event::Key(key)) => {
                if mapping.is_none() {
                    mapping = Some(keyboard_mapping(conn).ok_or_else(|| {
                        PlatformError::Unsupported("X11 keyboard mapping is unavailable".into())
                    })?);
                }
                let mapping = mapping.as_ref().expect("keymap was loaded");
                if key.is_text && check.is_none() {
                    check = Some(x11_text_check(conn, mapping)?);
                }
                let events = prepare_key(
                    mapping,
                    check.as_ref().and_then(Option::as_ref),
                    key,
                    &mut remap,
                )?;
                for (_, keycode) in &events {
                    if let Some(row) = mapping.row(*keycode) {
                        remap.note_used(*keycode, row);
                    }
                }
                Ok(PreparedInput::Key {
                    request: key.clone(),
                    events,
                })
            }
            None => Err(PlatformError::os("DesktopInput carried no event")),
        })
        .collect::<PlatformResult<Vec<_>>>()?;
    Ok((prepared, remap))
}

pub(super) fn validate_x11_point(x: i32, y: i32) -> PlatformResult<()> {
    if i16::try_from(x).is_err() || i16::try_from(y).is_err() {
        return Err(PlatformError::Unsupported(
            "input point is outside X11 coordinate range".into(),
        ));
    }
    Ok(())
}

pub(super) fn has_key_input(inputs: &[v1::DesktopInput]) -> bool {
    inputs
        .iter()
        .any(|input| matches!(input.event, Some(v1::desktop_input::Event::Key(_))))
}

pub(super) fn inject_inputs(
    conn: &x11rb::rust_connection::RustConnection,
    root: Window,
    display: &X11Display,
    key_bindings: &KeyBindings,
    inputs: &[v1::DesktopInput],
) -> PlatformResult<()> {
    if has_key_input(inputs) {
        key_bindings.prepare();
    }
    let (prepared, plan) = prepare_inputs(conn, inputs)?;
    key_bindings.claim(conn, root, &plan, false)?;
    inject_prepared_inputs(conn, root, display, &prepared)
}

/// Refuses once a desktop found through a login session is no longer the
/// one on the screen, or that session ended.
pub(super) fn require_session_on_screen(display: &X11Display) -> PlatformResult<()> {
    match &display.session {
        Some(session) => crate::linux_session::require_current_session(session)
            .map_err(PlatformError::Unsupported),
        None => Ok(()),
    }
}

pub(super) fn inject_prepared_inputs(
    conn: &x11rb::rust_connection::RustConnection,
    root: Window,
    display: &X11Display,
    inputs: &[PreparedInput],
) -> PlatformResult<()> {
    for input in inputs {
        // The screen can switch to another session mid-batch; the rest of the
        // batch must not land in a desktop nobody sees. One small file read.
        require_session_on_screen(display)?;
        match input {
            PreparedInput::Pointer(pointer) => inject_pointer(conn, root, pointer)?,
            PreparedInput::Key { events, .. } => {
                for &(event, keycode) in events {
                    if event == KEY_PRESS {
                        key_press(conn, keycode)?;
                    } else {
                        key_release(conn, keycode)?;
                    }
                }
            }
            PreparedInput::Scroll(scroll) => inject_scroll(conn, root, scroll)?,
        }
    }
    conn.flush()
        .map_err(|error| PlatformError::os(format!("XTEST flush: {error}")))?;
    conn.get_input_focus()
        .map_err(|error| PlatformError::os(format!("X11 input sync request: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("X11 input sync reply: {error}")))?;
    Ok(())
}

/// Maps a [`PointerEvent`](v1::PointerEvent) to one or more XTEST `FakeInput`
/// motion/button events.
pub(super) fn inject_pointer(
    conn: &x11rb::rust_connection::RustConnection,
    root: x11rb::protocol::xproto::Window,
    p: &v1::PointerEvent,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    let x = i16::try_from(p.x).unwrap_or(0);
    let y = i16::try_from(p.y).unwrap_or(0);
    let button = x_button_code(p.button());

    // Every pointer event first moves to the target coordinate (XTEST motion uses
    // detail 0, the absolute root-relative position).
    conn.xtest_fake_input(MOTION_NOTIFY, 0, 0, root, x, y, 0)
        .map_err(|e| PlatformError::os(format!("XTEST motion: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST motion result: {e}")))?;

    match p.action() {
        v1::PointerAction::Move | v1::PointerAction::Unspecified => {}
        v1::PointerAction::Down => press(conn, button)?,
        v1::PointerAction::Up => release(conn, button)?,
        v1::PointerAction::Click => {
            press(conn, button)?;
            release(conn, button)?;
        }
        v1::PointerAction::DoubleClick => {
            press(conn, button)?;
            release(conn, button)?;
            press(conn, button)?;
            release(conn, button)?;
        }
    }
    Ok(())
}

/// Prepares key events from one complete immutable delivery keymap.
/// Text the layout cannot type is bound to spare keycodes in `remap` for the
/// rest of the session (complete presses only). So is a function key the
/// layout lacks (F13 to F24 on most layouts).
/// With another layout group active or a modifier such as Caps Lock locked
/// (`check`), each character is sent on a key and with or without Shift so
/// that it arrives as requested, or refused.
pub(super) fn prepare_key(
    mapping: &X11KeyboardMapping,
    check: Option<&X11TextCheck>,
    key: &v1::KeyEvent,
    remap: &mut KeyBindingPlan,
) -> PlatformResult<Vec<(u8, u8)>> {
    let mut events = Vec::new();
    if key.is_text {
        let complete = matches!(
            key.action(),
            v1::KeyAction::Press | v1::KeyAction::Unspecified
        );
        let strokes = key
            .key
            .chars()
            .map(|character| text_stroke(mapping, check, remap, complete, character))
            .collect::<PlatformResult<Vec<_>>>()?;
        let shift = if strokes.iter().any(|stroke| stroke.shift) {
            Some(
                mapping
                    .resolve(0xffe1)
                    .map(|stroke| stroke.keycode)
                    .ok_or_else(|| {
                        PlatformError::Unsupported(
                            "X11 keymap has shifted glyphs but no Shift key".into(),
                        )
                    })?,
            )
        } else {
            None
        };
        for stroke in strokes {
            if stroke.shift {
                events.push((KEY_PRESS, shift.expect("shift was preflighted")));
            }
            match key.action() {
                v1::KeyAction::Down => events.push((KEY_PRESS, stroke.keycode)),
                v1::KeyAction::Up => events.push((KEY_RELEASE, stroke.keycode)),
                v1::KeyAction::Press | v1::KeyAction::Unspecified => {
                    events.push((KEY_PRESS, stroke.keycode));
                    events.push((KEY_RELEASE, stroke.keycode));
                }
            }
            if stroke.shift {
                events.push((KEY_RELEASE, shift.expect("shift was preflighted")));
            }
        }
        return Ok(events);
    }
    let complete = matches!(
        key.action(),
        v1::KeyAction::Press | v1::KeyAction::Unspecified
    );
    let keycodes = parse_named_key_chord(&key.key)?
        .into_iter()
        .map(|keysym| {
            mapping
                .resolve(keysym)
                .map(|stroke| stroke.keycode)
                .or_else(|| {
                    (complete && is_function_keysym(keysym))
                        .then(|| bind_spare(remap, mapping, keysym))
                        .flatten()
                })
                .ok_or_else(|| {
                    PlatformError::Unsupported(format!(
                        "X11 keymap does not expose named key/chord component {keysym:#x}"
                    ))
                })
        })
        .collect::<PlatformResult<Vec<_>>>()?;
    match key.action() {
        v1::KeyAction::Down => events.extend(keycodes.iter().map(|&code| (KEY_PRESS, code))),
        v1::KeyAction::Up => events.extend(keycodes.iter().rev().map(|&code| (KEY_RELEASE, code))),
        v1::KeyAction::Press | v1::KeyAction::Unspecified => {
            let (last, modifiers) = keycodes
                .split_last()
                .expect("validated chord contains a key");
            events.extend(modifiers.iter().map(|&code| (KEY_PRESS, code)));
            events.push((KEY_PRESS, *last));
            events.push((KEY_RELEASE, *last));
            events.extend(modifiers.iter().rev().map(|&code| (KEY_RELEASE, code)));
        }
    }
    Ok(events)
}

/// F1 to F24. These have no modifier or lock action, so a layout that lacks one
/// can take it on a spare keycode bound for the session (complete presses only).
pub(super) fn is_function_keysym(keysym: u32) -> bool {
    (0xffbe..=0xffd5).contains(&keysym)
}

/// The stroke that types `character`: on the layout (in the active group and
/// with Shift as locked modifiers require), or else (complete presses only)
/// on a spare keycode bound for the rest of the session. Text is refused before
/// input once no spare keycode is left.
pub(super) fn text_stroke(
    mapping: &X11KeyboardMapping,
    check: Option<&X11TextCheck>,
    remap: &mut KeyBindingPlan,
    complete: bool,
    character: char,
) -> PlatformResult<X11KeyStroke> {
    let resolved = mapping.resolve_character(character);
    match check {
        Some(check) => check.stroke(resolved, character),
        None => resolved,
    }
    .or_else(|| {
        (complete && check.is_none_or(|check| check.bound_types(character)))
            .then(|| bind_character(remap, mapping, character))
            .flatten()
            .map(|keycode| X11KeyStroke {
                keycode,
                shift: false,
            })
    })
    .ok_or_else(|| {
        PlatformError::Unsupported(format!(
            "X11 keymap cannot type Unicode scalar U+{:04X}; use clipboard paste",
            character as u32
        ))
    })
}

/// The maximum number of synthetic wheel clicks one scroll event may emit per
/// axis. A real wheel gesture is a handful of clicks; this bound only exists to
/// keep a malformed/hostile delta (e.g. `i32::MIN`) from spinning the blocking
/// inject for ~2^31 round-tripped `FakeInput` events.
pub(super) const MAX_SCROLL_CLICKS: u32 = 32;

/// Maps a [`ScrollEvent`](v1::ScrollEvent) to XTEST button 4/5 (vertical) and 6/7
/// (horizontal) clicks — the X11 convention for wheel scrolling.
pub(super) fn inject_scroll(
    conn: &x11rb::rust_connection::RustConnection,
    root: x11rb::protocol::xproto::Window,
    s: &v1::ScrollEvent,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    let x = i16::try_from(s.x).unwrap_or(0);
    let y = i16::try_from(s.y).unwrap_or(0);
    conn.xtest_fake_input(MOTION_NOTIFY, 0, 0, root, x, y, 0)
        .map_err(|e| PlatformError::os(format!("XTEST scroll motion: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST scroll motion result: {e}")))?;

    // Vertical: button 4 = up, 5 = down. Horizontal: 6 = left, 7 = right.
    let v_button = if s.delta_y < 0 { 4 } else { 5 };
    let h_button = if s.delta_x < 0 { 6 } else { 7 };
    // Each unit of delta is one synthetic wheel click. Clamp the per-axis repeat
    // so a hostile/huge magnitude (up to i32::MIN.unsigned_abs() == 2^31) cannot
    // spin the inject for billions of round-tripped FakeInput events and wedge the
    // blocking pool. MAX_SCROLL_CLICKS is well past any real wheel gesture.
    let v_clicks = s.delta_y.unsigned_abs().min(MAX_SCROLL_CLICKS);
    let h_clicks = s.delta_x.unsigned_abs().min(MAX_SCROLL_CLICKS);
    for _ in 0..v_clicks {
        press(conn, v_button)?;
        release(conn, v_button)?;
    }
    for _ in 0..h_clicks {
        press(conn, h_button)?;
        release(conn, h_button)?;
    }
    Ok(())
}

/// X11 event-type constants for XTEST `FakeInput` (from the core protocol).
pub(super) const KEY_PRESS: u8 = 2;

pub(super) const KEY_RELEASE: u8 = 3;

pub(super) const BUTTON_PRESS: u8 = 4;

pub(super) const BUTTON_RELEASE: u8 = 5;

pub(super) const MOTION_NOTIFY: u8 = 6;

pub(super) fn press(
    conn: &x11rb::rust_connection::RustConnection,
    button: u8,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    conn.xtest_fake_input(BUTTON_PRESS, button, 0, x11rb::NONE, 0, 0, 0)
        .map_err(|e| PlatformError::os(format!("XTEST button press: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST button press result: {e}")))?;
    Ok(())
}

pub(super) fn release(
    conn: &x11rb::rust_connection::RustConnection,
    button: u8,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    conn.xtest_fake_input(BUTTON_RELEASE, button, 0, x11rb::NONE, 0, 0, 0)
        .map_err(|e| PlatformError::os(format!("XTEST button release: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST button release result: {e}")))?;
    Ok(())
}

pub(super) fn key_press(
    conn: &x11rb::rust_connection::RustConnection,
    keycode: u8,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    conn.xtest_fake_input(KEY_PRESS, keycode, 0, x11rb::NONE, 0, 0, 0)
        .map_err(|e| PlatformError::os(format!("XTEST key press: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST key press result: {e}")))?;
    Ok(())
}

pub(super) fn key_release(
    conn: &x11rb::rust_connection::RustConnection,
    keycode: u8,
) -> PlatformResult<()> {
    use x11rb::protocol::xtest::ConnectionExt as _;
    conn.xtest_fake_input(KEY_RELEASE, keycode, 0, x11rb::NONE, 0, 0, 0)
        .map_err(|e| PlatformError::os(format!("XTEST key release: {e}")))?
        .check()
        .map_err(|e| PlatformError::os(format!("XTEST key release result: {e}")))?;
    Ok(())
}

/// Maps the proto [`PointerButton`](v1::PointerButton) to the X11 button number
/// (1 = left, 2 = middle, 3 = right).
pub(super) fn x_button_code(button: v1::PointerButton) -> u8 {
    match button {
        v1::PointerButton::Right => 3,
        v1::PointerButton::Middle => 2,
        // Left + unspecified default to the primary button.
        v1::PointerButton::Left | v1::PointerButton::Unspecified => 1,
    }
}
