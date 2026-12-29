//! The X11 keyboard map: which key and modifiers type a character or a named chord.

use super::key_bindings::KeyBindingPlan;
use crate::error::{PlatformError, PlatformResult};
use std::collections::BTreeSet;
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::ConnectionExt as _;

use super::{
    keysym_layout, keysyms, CompositorKey, CompositorLayout, KeymapNames, X11Display, XServerCheck,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct X11KeyStroke {
    pub(super) keycode: u8,
    pub(super) shift: bool,
}

pub(super) struct X11KeyboardMapping {
    pub(super) min_keycode: u8,
    pub(super) keysyms_per_keycode: usize,
    pub(super) keysyms: Vec<u32>,
    /// Keycodes bound to a modifier; never used as spare keycodes.
    pub(super) modifier_keycodes: BTreeSet<u8>,
    /// The modifiers a Num Lock key is bound to.
    pub(super) num_lock_mask: u8,
}

impl X11KeyboardMapping {
    pub(super) fn resolve(&self, keysym: u32) -> Option<X11KeyStroke> {
        resolve_keysym(
            self.min_keycode,
            self.keysyms_per_keycode,
            &self.keysyms,
            keysym,
        )
    }

    /// Resolves a character through any keysym that types it (Latin-1, direct
    /// Unicode, or the legacy keysym many layouts still use).
    pub(super) fn resolve_character(&self, character: char) -> Option<X11KeyStroke> {
        keysyms::character_keysyms(character).find_map(|keysym| self.resolve(keysym))
    }

    pub(super) fn row(&self, keycode: u8) -> Option<&[u32]> {
        let start = usize::from(keycode.checked_sub(self.min_keycode)?) * self.keysyms_per_keycode;
        self.keysyms.get(start..start + self.keysyms_per_keycode)
    }

    /// Keycodes with no symbol at any level and no modifier role, ascending.
    /// Like xdotool, binding starts from the highest one.
    pub(super) fn spare_keycodes(&self) -> Vec<u8> {
        if self.keysyms_per_keycode == 0 {
            return Vec::new();
        }
        self.keysyms
            .chunks(self.keysyms_per_keycode)
            .enumerate()
            .filter(|(_, row)| row.iter().all(|keysym| *keysym == 0))
            .filter_map(|(index, _)| self.min_keycode.checked_add(u8::try_from(index).ok()?))
            .filter(|keycode| !self.modifier_keycodes.contains(keycode))
            .collect()
    }
}

pub(super) fn keyboard_mapping(
    conn: &x11rb::rust_connection::RustConnection,
) -> Option<X11KeyboardMapping> {
    let setup = conn.setup();
    let min = setup.min_keycode;
    let max = setup.max_keycode;
    let count = max - min + 1;
    let mapping = conn.get_keyboard_mapping(min, count).ok()?.reply().ok()?;
    let modifiers = conn.get_modifier_mapping().ok()?.reply().ok()?;
    let mut mapping = X11KeyboardMapping {
        min_keycode: min,
        keysyms_per_keycode: mapping.keysyms_per_keycode as usize,
        keysyms: mapping.keysyms,
        modifier_keycodes: modifiers
            .keycodes
            .iter()
            .copied()
            .filter(|keycode| *keycode != 0)
            .collect(),
        num_lock_mask: 0,
    };
    mapping.num_lock_mask = num_lock_mask(&mapping, &modifiers.keycodes);
    Some(mapping)
}

/// The modifiers whose keys (eight equal runs of `modifier_keycodes`, one per
/// modifier) include a Num Lock key.
pub(super) fn num_lock_mask(mapping: &X11KeyboardMapping, modifier_keycodes: &[u8]) -> u8 {
    let per_modifier = modifier_keycodes.len() / 8;
    if per_modifier == 0 {
        return 0;
    }
    modifier_keycodes
        .chunks(per_modifier)
        .zip(0..8)
        .filter(|(keycodes, _)| {
            keycodes.iter().any(|&keycode| {
                mapping
                    .row(keycode)
                    .is_some_and(|row| row.contains(&NUM_LOCK))
            })
        })
        .fold(0, |mask, (_, index)| mask | 1 << index)
}

pub(super) const NUM_LOCK: u32 = 0xff7f;

/// What typed text must be checked against when the keyboard is not in its
/// plain state: an active layout group other than the first, or a locked
/// modifier other than Num Lock. The core keymap describes only the first
/// group, and a locked modifier changes the level a key gives (applications
/// also capitalize a letter its key type leaves Lock to), so a plain stroke
/// could arrive as another character.
pub(super) struct X11TextCheck {
    pub(super) keymap: keysym_layout::LayoutKeymap,
    /// The active layout group.
    pub(super) layout: usize,
    pub(super) locked: u8,
}

impl X11TextCheck {
    /// The stroke that types `character` in the active group under the locked
    /// modifiers: `resolved`, with Shift as resolved or the other way round,
    /// or else the lowest key that gives it with or without Shift.
    pub(super) fn stroke(
        &self,
        resolved: Option<X11KeyStroke>,
        character: char,
    ) -> Option<X11KeyStroke> {
        let candidates =
            resolved
                .into_iter()
                .flat_map(|stroke| {
                    [stroke.shift, !stroke.shift].map(|shift| X11KeyStroke {
                        keycode: stroke.keycode,
                        shift,
                    })
                })
                .chain(self.keymap.keycodes().flat_map(|keycode| {
                    [false, true].map(|shift| X11KeyStroke { keycode, shift })
                }));
        candidates.into_iter().find(|candidate| {
            self.keymap.keycode_gives(
                candidate.keycode,
                self.layout,
                u8::from(candidate.shift),
                self.locked,
                character,
            )
        })
    }

    /// Whether a spare keycode bound to `character` (one group, the glyph on
    /// both levels) types it under the locked modifiers.
    pub(super) fn bound_types(&self, character: char) -> bool {
        keysym_layout::gives(
            keysyms::text_keysym(character),
            character,
            self.locked & 0x02 != 0,
        )
    }
}

/// Whether text must be checked in active group `group` with `locked`
/// modifiers. Num Lock alone changes only keypad keys, which text never
/// resolves to.
pub(super) fn x11_text_needs_check(group: u8, locked: u8, num_lock: u8) -> bool {
    group != 0 || locked & !num_lock != 0
}

/// Reads the keyboard state and, when text must be checked, the XKB keymap.
/// `None` without XKB or in the plain state.
///
/// # Errors
///
/// A retryable failure when the state or the keymap cannot be read, rather
/// than typing unchecked text that could arrive as other characters.
pub(super) fn x11_text_check(
    conn: &x11rb::rust_connection::RustConnection,
    mapping: &X11KeyboardMapping,
) -> PlatformResult<Option<X11TextCheck>> {
    use x11rb::protocol::xkb::{self, ConnectionExt as _};
    let supported = conn
        .xkb_use_extension(1, 0)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .ok_or_else(keyboard_layout_not_ready)?
        .supported;
    if !supported {
        return Ok(None);
    }
    let state = conn
        .xkb_get_state(xkb::ID::USE_CORE_KBD.into())
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .map(|state| {
            (
                u8::from(state.group),
                u16::from(state.locked_mods).to_le_bytes()[0],
            )
        });
    checked_x11_text_state(state, mapping.num_lock_mask, || {
        keysym_layout::LayoutKeymap::read_types(conn)
    })
}

/// Keep failed reads distinct from a plain keyboard that needs no extra check.
pub(super) fn checked_x11_text_state(
    state: Option<(u8, u8)>,
    num_lock: u8,
    read_types: impl FnOnce() -> Option<keysym_layout::LayoutKeymap>,
) -> PlatformResult<Option<X11TextCheck>> {
    let (group, locked) = state.ok_or_else(keyboard_layout_not_ready)?;
    if !x11_text_needs_check(group, locked, num_lock) {
        return Ok(None);
    }
    Ok(Some(X11TextCheck {
        keymap: read_types().ok_or_else(keyboard_layout_not_ready)?,
        layout: usize::from(group),
        locked,
    }))
}

pub(super) fn keyboard_layout_not_ready() -> PlatformError {
    PlatformError::Timeout(
        "the keyboard layout is not ready yet; retry, or use clipboard paste".to_string(),
    )
}

/// Binds `character` to a spare keycode in `plan`, reusing a binding for a
/// repeated character. `None` when it is not a glyph or no spare is left.
pub(super) fn bind_character(
    plan: &mut KeyBindingPlan,
    mapping: &X11KeyboardMapping,
    character: char,
) -> Option<u8> {
    if !keysyms::remappable(character) {
        return None;
    }
    bind_spare(plan, mapping, keysyms::text_keysym(character))
}

/// Binds `keysym` to a spare keycode in `plan`. `None` when no spare is left.
pub(super) fn bind_spare(
    plan: &mut KeyBindingPlan,
    mapping: &X11KeyboardMapping,
    keysym: u32,
) -> Option<u8> {
    plan.bind_keysym(
        || mapping.spare_keycodes(),
        |keycode| mapping.row(keycode).map(<[u32]>::to_vec),
        keysym,
    )
}

pub(super) fn read_keymap_row(
    conn: &x11rb::rust_connection::RustConnection,
    keycode: u8,
) -> PlatformResult<Vec<u32>> {
    Ok(conn
        .get_keyboard_mapping(keycode, 1)
        .map_err(|error| PlatformError::os(format!("X11 keymap read: {error}")))?
        .reply()
        .map_err(|error| PlatformError::os(format!("X11 keymap read result: {error}")))?
        .keysyms)
}

/// Resolve the base or Shift level of a core X11 keyboard mapping. Higher XKB
/// groups require AltGr/level modifiers and are intentionally rejected; the
/// clipboard path provides lossless arbitrary UTF-8 input without guessing the
/// active layout.
pub(super) fn resolve_keysym(
    min_keycode: u8,
    keysyms_per_keycode: usize,
    keysyms: &[u32],
    keysym: u32,
) -> Option<X11KeyStroke> {
    if keysyms_per_keycode == 0 {
        return None;
    }
    for (key_index, chunk) in keysyms.chunks(keysyms_per_keycode).enumerate() {
        for (level, candidate) in chunk.iter().take(2).enumerate() {
            if *candidate == keysym {
                return Some(X11KeyStroke {
                    keycode: min_keycode.checked_add(u8::try_from(key_index).ok()?)?,
                    shift: level == 1,
                });
            }
        }
    }
    None
}

/// Maps the named keys the computer-use tool accepts on every platform to X11
/// keysyms. Printable single characters fall through to their ASCII codepoint,
/// which equals the Latin-1 keysym for the printable range.
pub(super) fn named_key_to_keysym(name: &str) -> Option<u32> {
    // X11 keysym constants (from keysymdef.h).
    let lower = name.to_ascii_lowercase();
    let sym = match lower.as_str() {
        "enter" | "return" => 0xff0d,
        "tab" => 0xff09,
        "escape" | "esc" => 0xff1b,
        "backspace" => 0xff08,
        "delete" | "del" => 0xffff,
        "insert" => 0xff63,
        "space" | " " => 0x0020,
        "arrowleft" | "left" => 0xff51,
        "arrowup" | "up" => 0xff52,
        "arrowright" | "right" => 0xff53,
        "arrowdown" | "down" => 0xff54,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "printscreen" | "print" => 0xff61,
        "contextmenu" | "menu" | "apps" => 0xff67,
        // CapsLock and NumLock are refused: a lock left on silently changes
        // later typed text, and the window route refuses a locked keyboard.
        "scrolllock" => 0xff14,
        "pause" => 0xff13,
        _ => {
            // F1 to F24 are consecutive keysyms from F1 (0xffbe).
            if let Some(number) = lower
                .strip_prefix('f')
                .filter(|digits| !digits.starts_with('0'))
                .and_then(|digits| digits.parse::<u32>().ok())
            {
                return (1..=24).contains(&number).then(|| 0xffbe + number - 1);
            }
            // A single printable char maps to its codepoint (Latin-1 keysym range).
            // Use the original spelling here: `A` intentionally resolves to the
            // shifted glyph, while named controls are case-insensitive.
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_none() && (c as u32) < 0x100 {
                c as u32
            } else {
                return None;
            }
        }
    };
    Some(sym)
}

/// Preflights one X11 named key or chord before an operation is durably marked
/// dispatched. This is the same parser used by injection, so invalid input is a
/// definite client failure rather than an ambiguous post-dispatch outcome.
///
/// # Errors
///
/// Returns an unsupported-input failure when the key or chord is empty,
/// ambiguous, repeated, or unavailable through the X11 mapping.
pub fn validate_linux_named_key_chord(name: &str) -> PlatformResult<()> {
    parse_named_key_chord(name).map(|_| ())
}

/// The keys of one named key or chord, modifiers first, for compositors that
/// take keysym input but silently drop a keysym their active layout group
/// lacks (GNOME Wayland remote desktop).
///
/// `layout_display` names an X display that mirrors the compositor's layout
/// (Xwayland), and `layout` what the compositor reports about it, as for
/// [`linux_layout_text_keysyms`]. A key the compositor types from its active
/// group (from every group when that is unknown) is sent as its keysym. A key
/// only another group has is sent as the physical key that gives it there,
/// with Shift when it is that group's Shift level, the way a person presses a
/// Latin shortcut on a non-Latin layout: applications match shortcuts by
/// keycode across groups. A key no group has at its base or Shift level is
/// refused. Without the display the keysyms are returned unchecked.
///
/// A chord of keys that are not characters (Enter, Escape, arrows, function
/// keys, modifiers) does not depend on the layout, so it uses the display's
/// keymap as it is, without waiting for the compositor's keymap names.
///
/// # Errors
///
/// The same unsupported-input failures as [`validate_linux_named_key_chord`],
/// one naming the first keysym the layout cannot give, and the timeout of
/// [`linux_layout_text_keysyms`] while the display's keymap is not the
/// compositor's yet, for a chord whose key is a character.
pub fn linux_named_key_chord_keys(
    layout_display: Option<&str>,
    layout: &CompositorLayout,
    name: &str,
) -> PlatformResult<Vec<CompositorKey>> {
    let keysyms = parse_named_key_chord(name)?;
    let expected = if keysyms.iter().all(|&keysym| layout_independent(keysym)) {
        None
    } else {
        layout.keymap.as_ref()
    };
    let keymap = match layout_connection(layout_display) {
        Some(conn) => synced_layout_keymap(&conn, expected)?,
        None => None,
    };
    layout_chord_keys(keymap.as_ref(), layout.active_group, &keysyms)
}

/// Whether a keysym names a key that is not a character: the function,
/// cursor, editing and modifier keys (keysyms 0xff00-0xffff), which every
/// layout keeps in the same place.
pub(super) fn layout_independent(keysym: u32) -> bool {
    (0xff00..=0xffff).contains(&keysym)
}

pub(super) fn layout_chord_keys(
    keymap: Option<&keysym_layout::LayoutKeymap>,
    active_layout: Option<u32>,
    keysyms: &[u32],
) -> PlatformResult<Vec<CompositorKey>> {
    let Some(keymap) = keymap else {
        return Ok(keysyms.iter().copied().map(CompositorKey::Keysym).collect());
    };
    let missing = |keysym: u32| {
        PlatformError::Unsupported(format!(
            "X11 keymap does not expose named key/chord component {keysym:#x}"
        ))
    };
    // X11 keycodes are Linux evdev keycodes plus 8.
    let evdev = |keycode: u8| CompositorKey::Keycode(u32::from(keycode).saturating_sub(8));
    let mut keys = Vec::with_capacity(keysyms.len() + 1);
    for &keysym in keysyms {
        if keymap.types(keysym, active_layout) {
            keys.push(CompositorKey::Keysym(keysym));
            continue;
        }
        match keymap.physical_key(keysym) {
            Some((keycode, 0)) => keys.push(evdev(keycode)),
            Some((keycode, _shift_level)) => {
                if !keysyms.contains(&keysym_layout::SHIFT_L) {
                    let (shift, _) = keymap
                        .physical_key(keysym_layout::SHIFT_L)
                        .ok_or_else(|| missing(keysym))?;
                    keys.push(evdev(shift));
                }
                keys.push(evdev(keycode));
            }
            None => return Err(missing(keysym)),
        }
    }
    Ok(keys)
}

pub(super) fn layout_connection(
    layout_display: Option<&str>,
) -> Option<x11rb::rust_connection::RustConnection> {
    layout_display.and_then(|display| {
        // Xwayland runs as the user; its socket file and server are checked
        // like any other display before the cookie is sent.
        X11Display {
            server: XServerCheck::AgentUser,
            ..X11Display::named(display)
        }
        .connect()
        .ok()
        .map(|(conn, _)| conn)
    })
}

/// The keysym that types each character of `text` in the active keyboard
/// layout, for compositors that accept keysym input directly but silently drop
/// keysyms the layout lacks.
///
/// `layout_display` names an X display that mirrors the compositor's layout
/// (Xwayland). When it is reachable every character is checked the way the
/// compositor resolves it (see [`keysym_layout`]): in the compositor's active
/// layout group, or in every group when that is unknown. Otherwise each
/// character maps to its canonical keysym unchecked. When `layout` names the
/// compositor's keymap, the display's keymap is used only once it carries
/// those names.
/// When `layout` reports locked modifiers, such as Caps Lock, each character
/// is sent as the keysym that arrives as that character with them locked
/// (`A` for `a` with Caps Lock), or refused when none does.
///
/// # Errors
///
/// Returns an unsupported-input failure naming the first character the layout
/// cannot type, or a timeout when the display has not taken the compositor's
/// keymap within [`LAYOUT_SYNC_WAIT`].
pub fn linux_layout_text_keysyms(
    layout_display: Option<&str>,
    layout: &CompositorLayout,
    text: &str,
) -> PlatformResult<Vec<u32>> {
    let keymap = match layout_connection(layout_display) {
        Some(conn) => synced_layout_keymap(&conn, layout.keymap.as_ref())?,
        None => None,
    };
    layout_text_keysyms(keymap.as_ref(), layout, text)
}

/// How long a layout display may take to show the compositor's keymap.
/// Xwayland started on demand has a default keymap for its first moments.
pub(super) const LAYOUT_SYNC_WAIT: std::time::Duration = std::time::Duration::from_secs(1);

pub(super) const LAYOUT_SYNC_POLL: std::time::Duration = std::time::Duration::from_millis(50);

/// The layout display's keymap once it carries `expected` names. `None` when
/// the display has no XKB keymap to read.
pub(super) fn synced_layout_keymap(
    conn: &x11rb::rust_connection::RustConnection,
    expected: Option<&KeymapNames>,
) -> PlatformResult<Option<keysym_layout::LayoutKeymap>> {
    let deadline = std::time::Instant::now() + LAYOUT_SYNC_WAIT;
    loop {
        let Some(keymap) = keysym_layout::LayoutKeymap::read(conn) else {
            return Ok(None);
        };
        match expected {
            Some(expected) if !expected.is_empty() && keymap.names() != expected => {}
            _ => return Ok(Some(keymap)),
        }
        if std::time::Instant::now() >= deadline {
            return Err(keyboard_layout_not_ready());
        }
        std::thread::sleep(LAYOUT_SYNC_POLL);
    }
}

pub(super) fn layout_text_keysyms(
    keymap: Option<&keysym_layout::LayoutKeymap>,
    layout: &CompositorLayout,
    text: &str,
) -> PlatformResult<Vec<u32>> {
    text.chars()
        .map(|character| match keymap {
            None => Ok(keysyms::text_keysym(character)),
            Some(keymap) => match character {
                '\n' | '\r' | '\t' => Ok(keysyms::text_keysym(character)),
                _ => keymap
                    .text_keysym(character, layout.active_group, layout.locked_modifiers)
                    .ok_or_else(|| {
                        PlatformError::Unsupported(format!(
                            "the active keyboard layout cannot type U+{:04X}; use clipboard paste",
                            u32::from(character)
                        ))
                    }),
            },
        })
        .collect()
}

pub(super) fn parse_named_key_chord(name: &str) -> PlatformResult<Vec<u32>> {
    let parts: Vec<&str> = name.split('+').map(str::trim).collect();
    if parts.is_empty() || parts.iter().any(|part| part.is_empty()) {
        return Err(PlatformError::Unsupported(
            "X11 named key/chord contains an empty component".to_string(),
        ));
    }
    // A modifier pressed on its own is a key too: a lone Super opens the
    // application menu on most desktops.
    if let [single] = parts.as_slice() {
        if let Some(modifier) = modifier_keysym(single) {
            return Ok(vec![modifier]);
        }
    }
    let mut result = Vec::with_capacity(parts.len());
    let mut seen_modifiers = BTreeSet::new();
    for (index, part) in parts.iter().enumerate() {
        if let Some(modifier) = modifier_keysym(part) {
            if index + 1 == parts.len() || !seen_modifiers.insert(modifier) {
                return Err(PlatformError::Unsupported(format!(
                    "invalid or repeated X11 modifier in key chord `{name}`"
                )));
            }
            result.push(modifier);
            continue;
        }
        if index + 1 != parts.len() {
            return Err(PlatformError::Unsupported(format!(
                "X11 key chord `{name}` must end with exactly one non-modifier key"
            )));
        }
        result.push(named_key_to_keysym(part).ok_or_else(|| {
            PlatformError::Unsupported(format!(
                "unknown key `{part}`; use one character or a key name: Enter, Tab, Escape, Backspace, Delete, Insert, Home, End, PageUp, PageDown, ArrowUp/Down/Left/Right, Space, F1-F24, PrintScreen, ContextMenu, ScrollLock, Pause, or a modifier (Ctrl, Shift, Alt, Super) alone or with one key"
            ))
        })?);
    }
    if result.is_empty() || result.len() == seen_modifiers.len() {
        return Err(PlatformError::Unsupported(format!(
            "X11 key chord `{name}` has modifiers but no key"
        )));
    }
    Ok(result)
}

pub(super) fn modifier_keysym(name: &str) -> Option<u32> {
    match name.to_ascii_lowercase().as_str() {
        "control" | "ctrl" => Some(0xffe3),
        "shift" => Some(0xffe1),
        "alt" | "option" => Some(0xffe9),
        "meta" | "super" | "command" | "cmd" => Some(0xffeb),
        _ => None,
    }
}
