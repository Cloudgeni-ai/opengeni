use super::capture::{encode_png, zpixmap_to_rgba};
use super::input::{prepare_key, validate_x11_point};
use super::key_bindings::KeyBindingPlan;
use super::keyboard::{
    checked_x11_text_state, layout_chord_keys, layout_text_keysyms, named_key_to_keysym,
    num_lock_mask, resolve_keysym, x11_text_needs_check, X11KeyStroke, X11KeyboardMapping,
    X11TextCheck, NUM_LOCK,
};
use super::window_activation::{
    activation_route, active_window_from_property, focus_descends_from, same_activation_window,
    WindowActivationRoute, WindowManagerFacts,
};
use super::*;

fn fixture_keymap() -> X11KeyboardMapping {
    X11KeyboardMapping {
        min_keycode: 10,
        keysyms_per_keycode: 2,
        keysyms: vec![
            u32::from('a'),
            u32::from('A'),
            0xffe1,
            0,
            0xffe3,
            0,
            0xff0d,
            0,
        ],
        modifier_keycodes: BTreeSet::from([11, 12]),
        num_lock_mask: 0,
    }
}

#[test]
fn key_preflight_rejects_unmappable_text_and_complete_chords() {
    let mapping = fixture_keymap();
    let remap = &mut KeyBindingPlan::default();
    let mut key = v1::KeyEvent {
        key: "a🙂".into(),
        is_text: true,
        action: v1::KeyAction::Press.into(),
    };
    assert!(matches!(
        prepare_key(&mapping, None, &key, remap),
        Err(PlatformError::Unsupported(_))
    ));
    key.is_text = false;
    key.key = "Control+Escape".into();
    assert!(matches!(
        prepare_key(&mapping, None, &key, remap),
        Err(PlatformError::Unsupported(_))
    ));
    key.key = "Control+Enter".into();
    assert_eq!(
        prepare_key(&mapping, None, &key, remap).unwrap(),
        [
            (KEY_PRESS, 12),
            (KEY_PRESS, 13),
            (KEY_RELEASE, 13),
            (KEY_RELEASE, 12)
        ]
    );
    key.is_text = true;
    key.key = "aA".into();
    assert_eq!(
        prepare_key(&mapping, None, &key, remap).unwrap(),
        [
            (KEY_PRESS, 10),
            (KEY_RELEASE, 10),
            (KEY_PRESS, 11),
            (KEY_PRESS, 10),
            (KEY_RELEASE, 10),
            (KEY_RELEASE, 11)
        ]
    );
    assert_eq!(remap.bindings, []);
}

// keycode 8: a/A, 9: Shift_L, 10: spare, 11: empty but a modifier,
// 12: Greek_pi (legacy keysym), 13: spare, 14: Return.
fn spare_keymap() -> X11KeyboardMapping {
    X11KeyboardMapping {
        min_keycode: 8,
        keysyms_per_keycode: 2,
        keysyms: vec![
            0x61, 0x41, 0xffe1, 0, 0, 0, 0, 0, 0x07f0, 0, 0, 0, 0xff0d, 0,
        ],
        modifier_keycodes: BTreeSet::from([9, 11]),
        num_lock_mask: 0,
    }
}

fn text(key: &str, action: v1::KeyAction) -> v1::KeyEvent {
    v1::KeyEvent {
        key: key.into(),
        is_text: true,
        action: action.into(),
    }
}

#[test]
fn spare_keycodes_are_symbol_free_non_modifier_keys() {
    assert_eq!(spare_keymap().spare_keycodes(), [10, 13]);
    assert_eq!(fixture_keymap().spare_keycodes(), Vec::<u8>::new());
    let empty = X11KeyboardMapping {
        min_keycode: 8,
        keysyms_per_keycode: 0,
        keysyms: Vec::new(),
        modifier_keycodes: BTreeSet::new(),
        num_lock_mask: 0,
    };
    assert_eq!(empty.spare_keycodes(), Vec::<u8>::new());
}

#[test]
fn locked_caps_lock_types_text_in_the_requested_case_or_refuses_it() {
    let mapping = fixture_keymap();
    let lock = |locked: u8| X11TextCheck {
        keymap: keysym_layout::tests::keymap(&[
            (10, &[&[u32::from('a'), u32::from('A')]]),
            (11, &[&[0xffe1]]),
            (12, &[&[0xffe3]]),
            (13, &[&[0xff0d]]),
        ]),
        layout: 0,
        locked,
    };
    let shifted = |keycode: u8| {
        vec![
            (KEY_PRESS, 11),
            (KEY_PRESS, keycode),
            (KEY_RELEASE, keycode),
            (KEY_RELEASE, 11),
        ]
    };
    let plain = |keycode: u8| vec![(KEY_PRESS, keycode), (KEY_RELEASE, keycode)];
    let typed = |lock: Option<&X11TextCheck>, text_: &str| {
        prepare_key(
            &mapping,
            lock,
            &text(text_, v1::KeyAction::Press),
            &mut KeyBindingPlan::default(),
        )
        .map_err(|error| error.to_string())
    };
    // Caps Lock turns the letter key's base level into its capital, and
    // Shift with Caps Lock gives the small letter.
    let caps = lock(0x02);
    assert_eq!(typed(Some(&caps), "a"), Ok(shifted(10)));
    assert_eq!(typed(Some(&caps), "A"), Ok(plain(10)));
    assert_eq!(typed(None, "a"), Ok(plain(10)));
    // Num Lock leaves letter keys alone.
    assert_eq!(typed(Some(&lock(0x10)), "a"), Ok(plain(10)));
    // A locked Shift (Shift Lock) gives only the capital: the small
    // letter is refused rather than typed as a capital.
    assert_eq!(typed(Some(&lock(0x01)), "A"), Ok(shifted(10)));
    assert_eq!(
            typed(Some(&lock(0x01)), "a"),
            Err("unsupported operation: X11 keymap cannot type Unicode scalar U+0061; use clipboard paste".into())
        );

    // A spare keycode gives its glyph on both levels, which applications
    // capitalize under Caps Lock: a capital is bound, a small letter is
    // refused before anything is bound.
    let spare = spare_keymap();
    let mut remap = KeyBindingPlan::default();
    assert_eq!(
        prepare_key(
            &spare,
            Some(&caps),
            &text("Æ", v1::KeyAction::Press),
            &mut remap
        )
        .unwrap(),
        plain(13)
    );
    assert!(prepare_key(
        &spare,
        Some(&caps),
        &text("æ", v1::KeyAction::Press),
        &mut remap
    )
    .is_err());
    assert_eq!(remap.bindings.len(), 1);
}

#[test]
fn text_follows_an_active_group_other_than_the_first() {
    // The core keymap describes the first group only: `a` resolves to
    // key 10, which gives `ф` while the second group is active.
    let mapping = fixture_keymap();
    let check = X11TextCheck {
        keymap: keysym_layout::tests::keymap(&[
            (10, &[&[0x61, 0x41], &[0x6c6, 0x6e6]]),
            (11, &[&[0xffe1]]),
        ]),
        layout: 1,
        locked: 0,
    };
    let typed = |check: Option<&X11TextCheck>, text_: &str| {
        prepare_key(
            &mapping,
            check,
            &text(text_, v1::KeyAction::Press),
            &mut KeyBindingPlan::default(),
        )
        .map_err(|error| error.to_string())
    };
    assert_eq!(
            typed(Some(&check), "a"),
            Err("unsupported operation: X11 keymap cannot type Unicode scalar U+0061; use clipboard paste".into())
        );
    // A character only the active group has is typed on its key.
    assert_eq!(
        typed(Some(&check), "Ф"),
        Ok(vec![
            (KEY_PRESS, 11),
            (KEY_PRESS, 10),
            (KEY_RELEASE, 10),
            (KEY_RELEASE, 11)
        ])
    );
    assert_eq!(
        typed(None, "a"),
        Ok(vec![(KEY_PRESS, 10), (KEY_RELEASE, 10)])
    );
}

#[test]
fn text_is_checked_off_the_first_group_or_with_a_lock_besides_num_lock() {
    const NUM_LOCK_MOD2: u8 = 0x10;
    assert!(!x11_text_needs_check(0, 0, NUM_LOCK_MOD2));
    assert!(!x11_text_needs_check(0, NUM_LOCK_MOD2, NUM_LOCK_MOD2));
    assert!(x11_text_needs_check(0, NUM_LOCK_MOD2 | 0x02, NUM_LOCK_MOD2));
    assert!(x11_text_needs_check(0, 0x01, NUM_LOCK_MOD2));
    assert!(x11_text_needs_check(1, 0, NUM_LOCK_MOD2));
    // Without a Num Lock key, Mod2 is just another modifier.
    assert!(x11_text_needs_check(0, NUM_LOCK_MOD2, 0));

    // Num Lock (keycode 12) is bound to Mod2, the fifth of eight runs
    // of two keycodes each; Shift (keycode 11) to the first.
    let mut mapping = fixture_keymap();
    mapping.keysyms[4] = NUM_LOCK;
    let modifiers = [11, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0];
    assert_eq!(num_lock_mask(&mapping, &modifiers), NUM_LOCK_MOD2);
    assert_eq!(num_lock_mask(&fixture_keymap(), &modifiers), 0);
    assert_eq!(num_lock_mask(&mapping, &[]), 0);
}

#[test]
fn failed_x11_state_and_key_type_reads_never_mean_unchecked_text() {
    let unavailable = checked_x11_text_state(None, 0x10, || panic!("no state to check"));
    assert!(matches!(unavailable, Err(PlatformError::Timeout(_))));
    for state in [(1, 0), (0, 0x02)] {
        let unavailable = checked_x11_text_state(Some(state), 0x10, || None);
        assert!(matches!(unavailable, Err(PlatformError::Timeout(_))));
    }
    for state in [(0, 0), (0, 0x10)] {
        assert!(
            checked_x11_text_state(Some(state), 0x10, || panic!("plain text needs no types"))
                .unwrap()
                .is_none()
        );
    }
}

#[test]
fn text_the_layout_lacks_is_bound_to_spare_keycodes_once_per_glyph() {
    let mapping = spare_keymap();
    let mut remap = KeyBindingPlan::default();
    // π is on the layout through its legacy keysym; Æ and 密 are not.
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &text("πÆ密Æa", v1::KeyAction::Press),
            &mut remap
        )
        .unwrap(),
        [
            (KEY_PRESS, 12),
            (KEY_RELEASE, 12),
            (KEY_PRESS, 13),
            (KEY_RELEASE, 13),
            (KEY_PRESS, 10),
            (KEY_RELEASE, 10),
            (KEY_PRESS, 13),
            (KEY_RELEASE, 13),
            (KEY_PRESS, 8),
            (KEY_RELEASE, 8),
        ]
    );
    assert_eq!(
        remap.bindings,
        [(13, 0xc6, vec![0, 0]), (10, 0x0100_5bc6, vec![0, 0])]
    );
    // Later keys of the same batch reuse the bindings; a third glyph has no
    // spare left and fails the whole batch before any input.
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &text("密", v1::KeyAction::Unspecified),
            &mut remap
        )
        .unwrap(),
        [(KEY_PRESS, 10), (KEY_RELEASE, 10)]
    );
    let Err(PlatformError::Unsupported(message)) =
        prepare_key(&mapping, None, &text("Ø", v1::KeyAction::Press), &mut remap)
    else {
        panic!("a glyph without a spare keycode must be unsupported");
    };
    assert_eq!(
        message,
        "X11 keymap cannot type Unicode scalar U+00D8; use clipboard paste"
    );
}

#[test]
fn held_keys_and_control_characters_are_never_remapped() {
    let mapping = spare_keymap();
    let mut remap = KeyBindingPlan::default();
    for action in [v1::KeyAction::Down, v1::KeyAction::Up] {
        assert!(matches!(
            prepare_key(&mapping, None, &text("Æ", action), &mut remap),
            Err(PlatformError::Unsupported(_))
        ));
    }
    assert!(matches!(
        prepare_key(
            &mapping,
            None,
            &text("\u{7}", v1::KeyAction::Press),
            &mut remap
        ),
        Err(PlatformError::Unsupported(_))
    ));
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &text("\n", v1::KeyAction::Press),
            &mut remap
        )
        .unwrap(),
        [(KEY_PRESS, 14), (KEY_RELEASE, 14)]
    );
    assert_eq!(remap.bindings, []);
}

fn named(key: &str, action: v1::KeyAction) -> v1::KeyEvent {
    v1::KeyEvent {
        key: key.into(),
        is_text: false,
        action: action.into(),
    }
}

#[test]
fn function_keys_the_layout_lacks_are_bound_for_one_complete_press() {
    let mapping = spare_keymap();
    let mut remap = KeyBindingPlan::default();
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &named("F13", v1::KeyAction::Press),
            &mut remap
        )
        .unwrap(),
        [(KEY_PRESS, 13), (KEY_RELEASE, 13)]
    );
    // A chord binds only the missing key; a repeat reuses its binding.
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &named("Shift+F20", v1::KeyAction::Unspecified),
            &mut remap
        )
        .unwrap(),
        [
            (KEY_PRESS, 9),
            (KEY_PRESS, 10),
            (KEY_RELEASE, 10),
            (KEY_RELEASE, 9)
        ]
    );
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &named("f13", v1::KeyAction::Press),
            &mut remap
        )
        .unwrap(),
        [(KEY_PRESS, 13), (KEY_RELEASE, 13)]
    );
    assert_eq!(
        remap.bindings,
        [(13, 0xffca, vec![0, 0]), (10, 0xffd1, vec![0, 0])]
    );
    // No spare left, a held key, or a missing key that is not a function
    // key stays refused.
    for (key, action) in [
        ("F24", v1::KeyAction::Press),
        ("F13", v1::KeyAction::Down),
        ("F13", v1::KeyAction::Up),
        ("Pause", v1::KeyAction::Press),
    ] {
        let Err(PlatformError::Unsupported(message)) =
            prepare_key(&mapping, None, &named(key, action), &mut remap)
        else {
            panic!("{key} {action:?} must be unsupported");
        };
        assert!(
            message.starts_with("X11 keymap does not expose named key/chord component"),
            "{message}"
        );
    }
    assert_eq!(remap.bindings.len(), 2);
    let mut fresh = KeyBindingPlan::default();
    assert_eq!(
        prepare_key(
            &mapping,
            None,
            &named("F24", v1::KeyAction::Press),
            &mut fresh
        )
        .unwrap(),
        [(KEY_PRESS, 13), (KEY_RELEASE, 13)]
    );
    assert_eq!(fresh.bindings, [(13, 0xffd5, vec![0, 0])]);
}

#[test]
fn input_point_requires_the_original_resource_owner_even_for_embedded_children() {
    let clients = [
        x11rb::protocol::res::Client {
            resource_base: 0x0010_0000,
            resource_mask: 0xfffff,
        },
        x11rb::protocol::res::Client {
            resource_base: 0x0020_0000,
            resource_mask: 0xfffff,
        },
    ];
    assert!(same_x11_client(0x0010_0001, 0x0010_0020, &clients));
    assert!(!same_x11_client(0x0010_0001, 0x0020_0020, &clients));
    assert!(!same_x11_client(0x0010_0001, 0x0030_0020, &clients));
    assert!(!same_x11_client(0x0030_0001, 0x0030_0020, &clients));
    assert!(!same_x11_client(0x0010_0001, 0x0010_0020, &[]));
}

#[test]
fn out_of_range_input_is_refused_instead_of_moving_to_zero() {
    assert!(validate_x11_point(32767, -32768).is_ok());
    assert!(validate_x11_point(32768, 0).is_err());
    assert!(validate_x11_point(0, -32769).is_err());
}

fn managed_activation_facts() -> WindowManagerFacts {
    WindowManagerFacts {
        check_window: Some(22),
        check_confirmed: true,
        check_named: true,
        selection_owner: 23,
        redirected: true,
        manager_hints: true,
        activation_advertised: true,
    }
}

#[test]
fn activation_uses_only_verified_advertised_manager_authority() {
    let facts = managed_activation_facts();
    assert_eq!(
        activation_route(&facts, Some(24)).unwrap(),
        WindowActivationRoute::Managed {
            check_window: 22,
            active_atom: 24,
            selection_owner: 23,
        }
    );
    for defect in 0..6 {
        let mut facts = managed_activation_facts();
        let mut active_atom = Some(24);
        match defect {
            0 => facts.check_confirmed = false,
            1 => facts.check_named = false,
            2 => facts.activation_advertised = false,
            3 => facts.selection_owner = x11rb::NONE,
            4 => facts.redirected = false,
            _ => active_atom = None,
        }
        assert!(matches!(
            activation_route(&facts, active_atom),
            Err(PlatformError::Unsupported(_))
        ));
    }
}

#[test]
fn activation_never_forces_focus_when_manager_authority_is_ambiguous() {
    let unmanaged = || WindowManagerFacts {
        check_window: None,
        check_confirmed: false,
        check_named: false,
        selection_owner: x11rb::NONE,
        redirected: false,
        manager_hints: false,
        activation_advertised: false,
    };
    assert_eq!(
        activation_route(&unmanaged(), None).unwrap(),
        WindowActivationRoute::Unmanaged
    );
    for defect in 0..3 {
        let mut facts = unmanaged();
        match defect {
            0 => facts.selection_owner = 23,
            1 => facts.redirected = true,
            _ => facts.manager_hints = true,
        }
        assert!(matches!(
            activation_route(&facts, None),
            Err(PlatformError::Unsupported(_))
        ));
    }
}

#[test]
fn activation_identity_requires_known_client_process_and_exact_geometry() {
    let expected = LinuxWindow {
        id: 50,
        process_id: Some(42),
        title: "Example editor".into(),
        bounds: LinuxWindowRect {
            x: 10,
            y: 20,
            width: 420,
            height: 180,
        },
    };
    let mut current = expected.clone();
    current.title = "Unsaved example editor".into();
    assert!(same_activation_window(&expected, &current));
    current.id += 1;
    assert!(!same_activation_window(&expected, &current));
    current = expected.clone();
    current.process_id = Some(43);
    assert!(!same_activation_window(&expected, &current));
    current = expected.clone();
    current.bounds.x += 1;
    assert!(!same_activation_window(&expected, &current));
    current = expected.clone();
    current.process_id = None;
    assert!(!same_activation_window(&current, &current));
}

#[test]
fn active_window_property_accepts_one_client_with_optional_timestamp() {
    let kind = AtomEnum::WINDOW.into();
    assert_eq!(active_window_from_property(kind, 32, 0, &[50]), Some(50));
    assert_eq!(active_window_from_property(kind, 32, 0, &[50, 0]), Some(50));
    assert_eq!(
        active_window_from_property(kind, 32, 0, &[50, 123_456]),
        Some(50)
    );
    assert_ne!(
        active_window_from_property(kind, 32, 0, &[51, 50]),
        Some(50)
    );
}

#[test]
fn active_window_property_refuses_malformed_or_unbounded_values() {
    let kind = AtomEnum::WINDOW.into();
    assert_eq!(active_window_from_property(kind, 32, 0, &[]), None);
    assert_eq!(active_window_from_property(kind, 32, 0, &[50, 0, 0]), None);
    assert_eq!(active_window_from_property(kind, 32, 4, &[50, 0]), None);
    assert_eq!(active_window_from_property(kind, 16, 0, &[50]), None);
    assert_eq!(
        active_window_from_property(AtomEnum::CARDINAL.into(), 32, 0, &[50]),
        None
    );
    assert_eq!(active_window_from_property(x11rb::NONE, 32, 0, &[50]), None);
}

#[test]
fn settled_focus_must_be_exact_client_or_bounded_descendant() {
    assert!(focus_descends_from(50, 50, |_| None));
    assert!(focus_descends_from(52, 50, |id| match id {
        52 => Some(51),
        51 => Some(50),
        _ => None,
    }));
    assert!(!focus_descends_from(51, 50, |_| Some(51)));
    assert!(!focus_descends_from(51, 50, |_| None));
    assert!(!focus_descends_from(x11rb::NONE, 50, |_| Some(50)));
    assert!(!focus_descends_from(1, 50, |_| Some(50)));
    assert!(!focus_descends_from(100, 50, |id| Some(id - 1)));
}

#[test]
fn activation_failure_keeps_dispatch_uncertainty() {
    assert!(
        !LinuxWindowActivationError::before(PlatformError::Unsupported("fixture".into()))
            .dispatched
    );
    assert!(LinuxWindowActivationError::after(PlatformError::Timeout("fixture".into())).dispatched);
}

#[test]
fn button_codes_map_to_x11_numbers() {
    assert_eq!(x_button_code(v1::PointerButton::Left), 1);
    assert_eq!(x_button_code(v1::PointerButton::Middle), 2);
    assert_eq!(x_button_code(v1::PointerButton::Right), 3);
    assert_eq!(x_button_code(v1::PointerButton::Unspecified), 1);
}

#[test]
fn named_keys_resolve_and_text_falls_through() {
    assert_eq!(named_key_to_keysym("Enter"), Some(0xff0d));
    assert_eq!(named_key_to_keysym("ENTER"), Some(0xff0d));
    assert_eq!(named_key_to_keysym("Tab"), Some(0xff09));
    // A single printable char maps to its codepoint.
    assert_eq!(named_key_to_keysym("a"), Some(0x61));
    // A multi-char non-named string is not a single keysym.
    assert_eq!(named_key_to_keysym("hello"), None);
    assert_eq!(
        parse_named_key_chord("Control+c").unwrap(),
        vec![0xffe3, 0x63]
    );
    assert_eq!(
        parse_named_key_chord("CTRL+ENTER").unwrap(),
        vec![0xffe3, 0xff0d]
    );
    assert!(validate_linux_named_key_chord("NotARealKey").is_err());
    assert!(parse_named_key_chord("Control+Control+c").is_err());
    assert!(parse_named_key_chord("Control+").is_err());
}

#[test]
fn linux_named_keys_resolve() {
    // keysymdef.h values.
    for (name, keysym) in [
        ("F1", 0xffbe),
        ("f2", 0xffbf),
        ("F12", 0xffc9),
        ("F24", 0xffd5),
        ("Insert", 0xff63),
        ("Del", 0xffff),
        ("PrintScreen", 0xff61),
        ("ContextMenu", 0xff67),
        ("Menu", 0xff67),
        ("ScrollLock", 0xff14),
        ("Pause", 0xff13),
    ] {
        assert_eq!(named_key_to_keysym(name), Some(keysym), "{name}");
    }
    for name in ["F0", "F25", "F01", "Fx"] {
        assert_eq!(named_key_to_keysym(name), None, "{name}");
    }
    // Single characters keep their meaning.
    assert_eq!(named_key_to_keysym("f"), Some(0x66));
    assert_eq!(named_key_to_keysym("F"), Some(0x46));
    assert_eq!(
        parse_named_key_chord("ALT+F2").unwrap(),
        vec![0xffe9, 0xffbf]
    );
    assert_eq!(
        linux_named_key_chord_keys(None, &CompositorLayout::default(), "Shift+F10").unwrap(),
        vec![CompositorKey::Keysym(0xffe1), CompositorKey::Keysym(0xffc7)]
    );
}

#[test]
fn lock_keys_that_change_later_typing_are_refused() {
    for chord in ["CapsLock", "numlock", "Ctrl+CapsLock", "Shift+NumLock"] {
        let error = parse_named_key_chord(chord).unwrap_err().to_string();
        assert!(error.contains("unknown key"), "{error}");
        // The accepted-names list must not offer them either.
        let (_, accepted) = error.split_once("; ").expect("accepted names");
        assert!(!accepted.contains("CapsLock"), "{error}");
        assert!(!accepted.contains("NumLock"), "{error}");
        assert!(accepted.contains("ScrollLock"), "{error}");
        assert!(
            linux_named_key_chord_keys(None, &CompositorLayout::default(), chord).is_err(),
            "{chord}"
        );
        assert!(validate_linux_named_key_chord(chord).is_err(), "{chord}");
    }
}

#[test]
fn a_lone_modifier_is_a_key() {
    for name in ["Super", "meta", "Ctrl", "Alt", "Shift"] {
        assert!(validate_linux_named_key_chord(name).is_ok(), "{name}");
    }
    assert_eq!(parse_named_key_chord("Super").unwrap(), vec![0xffeb]);
    assert_eq!(
        linux_named_key_chord_keys(None, &CompositorLayout::default(), "Meta").unwrap(),
        vec![CompositorKey::Keysym(0xffeb)]
    );
    // Two modifiers still need a key, and a repeat is still refused.
    assert!(parse_named_key_chord("Ctrl+Alt").is_err());
    assert!(parse_named_key_chord("Super+Super").is_err());
}

const SHIFT_KEY: (u8, &[&[u32]]) = (50, &[&[0xffe1]]);
const ALTGR_KEY: (u8, &[&[u32]]) = (92, &[&[0xfe03]]);

fn layout_text(
    keymap: &keysym_layout::LayoutKeymap,
    active: Option<u32>,
    text: &str,
) -> Result<Vec<u32>, String> {
    layout_text_keysyms(
        Some(keymap),
        &CompositorLayout {
            active_group: active,
            ..CompositorLayout::default()
        },
        text,
    )
    .map_err(|error| error.to_string())
}

#[test]
fn layout_text_types_altgr_characters() {
    // de: `@` is AltGr+q, `¿` is AltGr+Shift+ß (a fourth level, which the
    // compositor would send unshifted as `ß`).
    let de = keysym_layout::tests::keymap(&[
        (24, &[&[0x71, 0x51, 0x40, 0x7d9]]),
        (20, &[&[0xdf, 0x3f, 0x5c, 0xbf]]),
        (38, &[&[0x61, 0x41, 0xe6, 0xc6]]),
        (56, &[&[0x62, 0x42]]),
        SHIFT_KEY,
        ALTGR_KEY,
    ]);
    assert_eq!(layout_text(&de, None, "a@b"), Ok(vec![0x61, 0x40, 0x62]));
    assert_eq!(layout_text(&de, Some(0), "A\\"), Ok(vec![0x41, 0x5c]));
    let error = layout_text(&de, None, "¿").unwrap_err();
    assert!(
        error.contains("the active keyboard layout cannot type U+00BF; use clipboard paste"),
        "{error}"
    );
    // Without an AltGr key in the layout the third level is out of reach.
    let no_altgr = keysym_layout::tests::keymap(&[(24, &[&[0x71, 0x51, 0x40]]), SHIFT_KEY]);
    assert!(layout_text(&no_altgr, None, "@").is_err());
    assert_eq!(layout_text(&no_altgr, None, "Q"), Ok(vec![0x51]));
}

#[test]
fn layout_text_follows_the_active_group() {
    // ru,us: Latin letters only in the second group; digits and space in
    // both.
    let ru_us = keysym_layout::tests::keymap(&[
        (43, &[&[0x6d2, 0x6f2], &[0x68, 0x48]]), // Cyrillic_er / h
        (26, &[&[0x6d5, 0x6f5], &[0x65, 0x45]]), // Cyrillic_u / e
        (46, &[&[0x6c4, 0x6e4], &[0x6c, 0x4c]]), // Cyrillic_de / l
        (32, &[&[0x6dd, 0x6fd], &[0x6f, 0x4f]]), // Cyrillic_shcha / o
        (10, &[&[0x31, 0x21], &[0x31, 0x21]]),
        (65, &[&[0x20]]),
        (50, &[&[0xffe1], &[0xffe1]]),
    ]);
    assert_eq!(
        layout_text(&ru_us, Some(1), "Hello 1"),
        Ok(vec![0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x31])
    );
    // In the Russian group Latin would be dropped, and when the active
    // group is unknown only what every group types is accepted.
    for active in [Some(0), None, Some(7)] {
        let error = layout_text(&ru_us, active, "hello").unwrap_err();
        assert!(error.contains("cannot type U+0068"), "{active:?}: {error}");
        assert_eq!(
            layout_text(&ru_us, active, "1 !"),
            Ok(vec![0x31, 0x20, 0x21])
        );
    }
    assert_eq!(layout_text(&ru_us, Some(0), "ру"), Ok(vec![0x6d2, 0x6d5]));
    // Line breaks and tabs are keys, not text.
    assert_eq!(layout_text(&ru_us, None, "\n"), Ok(vec![0xff0d]));
    // No layout display: unchecked.
    assert_eq!(
        layout_text_keysyms(None, &CompositorLayout::default(), "hé").unwrap(),
        vec![0x68, 0xe9]
    );
}

fn chord(
    keymap: Option<&keysym_layout::LayoutKeymap>,
    active: Option<u32>,
    name: &str,
) -> Result<Vec<CompositorKey>, String> {
    layout_chord_keys(keymap, active, &parse_named_key_chord(name).unwrap())
        .map_err(|error| error.to_string())
}

#[test]
fn chords_follow_the_active_group_or_press_the_physical_key() {
    use CompositorKey::{Keycode, Keysym};
    const CONTROL: u32 = 0xffe3;
    const SHIFT: u32 = 0xffe1;
    // ru,us: Latin letters only in the second group; modifiers and
    // function keys have one group, which serves every group.
    let ru_us = keysym_layout::tests::keymap(&[
        (37, &[&[CONTROL]]),
        (50, &[&[SHIFT]]),
        (64, &[&[0xffe9]]),
        (68, &[&[0xffbf]]),
        (54, &[&[0x6d3, 0x6f3], &[0x63, 0x43]]), // Cyrillic_es / c
        (28, &[&[0x6c5, 0x6e5], &[0x74, 0x54]]), // Cyrillic_ie / t
        (24, &[&[0x6ca, 0x6ea], &[0x71, 0x51, 0x40]]), // Cyrillic_shorti / q, @ third level
    ]);
    let ru = Some(0);
    // With Russian active, Mutter has no `c` to resolve and would drop it;
    // the physical C key (evdev 46) gives Ctrl+C the way a person's does.
    assert_eq!(
        chord(Some(&ru_us), ru, "Ctrl+c"),
        Ok(vec![Keysym(CONTROL), Keycode(46)])
    );
    assert_eq!(
        chord(Some(&ru_us), ru, "Ctrl+Shift+t"),
        Ok(vec![Keysym(CONTROL), Keysym(SHIFT), Keycode(20)])
    );
    // A Shift-level key presses the physical Shift too, unless the chord
    // already holds it.
    assert_eq!(
        chord(Some(&ru_us), ru, "Ctrl+C"),
        Ok(vec![Keysym(CONTROL), Keycode(42), Keycode(46)])
    );
    assert_eq!(
        chord(Some(&ru_us), ru, "Ctrl+Shift+C"),
        Ok(vec![Keysym(CONTROL), Keysym(SHIFT), Keycode(46)])
    );
    assert_eq!(
        chord(Some(&ru_us), ru, "Alt+F2"),
        Ok(vec![Keysym(0xffe9), Keysym(0xffbf)])
    );
    // With US active the keysyms resolve as they are.
    assert_eq!(
        chord(Some(&ru_us), Some(1), "Ctrl+c"),
        Ok(vec![Keysym(CONTROL), Keysym(0x63)])
    );
    // Group unknown: like text, a keysym is sent only when every group
    // types it; otherwise the physical key, which is right in any group.
    assert_eq!(
        chord(Some(&ru_us), None, "Ctrl+c"),
        Ok(vec![Keysym(CONTROL), Keycode(46)])
    );
    assert_eq!(chord(Some(&ru_us), None, "F2"), Ok(vec![Keysym(0xffbf)]));
    // Refused: a key no group has (F13), and one only another group's
    // AltGr level gives, which no physical key reaches with the active
    // group's AltGr.
    for (name, keysym) in [("F13", "0xffca"), ("Ctrl+@", "0x40")] {
        let error = chord(Some(&ru_us), ru, name).unwrap_err();
        assert!(
            error.contains(&format!(
                "X11 keymap does not expose named key/chord component {keysym}"
            )),
            "{name}: {error}"
        );
    }
    // No layout display: unchecked.
    assert_eq!(chord(None, None, "F13"), Ok(vec![Keysym(0xffca)]));
}

#[test]
fn chords_with_altgr_keys_in_the_active_group_are_keysyms() {
    // de: `@` is AltGr+q, the third level, which Mutter presses itself.
    let de = keysym_layout::tests::keymap(&[
        (37, &[&[0xffe3]]),
        (24, &[&[0x71, 0x51, 0x40, 0x7d9]]),
        SHIFT_KEY,
        ALTGR_KEY,
    ]);
    assert_eq!(
        chord(Some(&de), Some(0), "Ctrl+@"),
        Ok(vec![
            CompositorKey::Keysym(0xffe3),
            CompositorKey::Keysym(0x40)
        ])
    );
    assert_eq!(
        chord(Some(&de), None, "@"),
        Ok(vec![CompositorKey::Keysym(0x40)])
    );
}

#[test]
fn unknown_keys_are_refused_with_the_accepted_names() {
    let error = parse_named_key_chord("Ctrl+Hyper").unwrap_err().to_string();
    assert!(error.contains("unknown key `Hyper`"), "{error}");
    assert!(error.contains("F1-F24"), "{error}");
    assert!(parse_named_key_chord("NotARealKey").is_err());
}

#[test]
fn core_keymap_preserves_shifted_text_glyphs() {
    // keycode 8: a/A; keycode 9: -/_; later XKB groups are not guessed.
    let keysyms = [0x61, 0x41, 0, 0, 0x2d, 0x5f, 0, 0];
    assert_eq!(
        resolve_keysym(8, 4, &keysyms, 0x61),
        Some(X11KeyStroke {
            keycode: 8,
            shift: false,
        })
    );
    assert_eq!(
        resolve_keysym(8, 4, &keysyms, 0x41),
        Some(X11KeyStroke {
            keycode: 8,
            shift: true,
        })
    );
    assert_eq!(
        resolve_keysym(8, 4, &keysyms, 0x5f),
        Some(X11KeyStroke {
            keycode: 9,
            shift: true,
        })
    );
    assert_eq!(resolve_keysym(8, 4, &keysyms, 0x100), None);
}

#[test]
fn virtual_display_heuristic() {
    assert!(is_virtual_display(":99"));
    assert!(is_virtual_display(":100.0"));
    assert!(!is_virtual_display(":0"));
    assert!(!is_virtual_display(":1"));
}

#[test]
fn zpixmap_bgrx_to_rgba_swaps_channels() {
    // One 2x1 image, BGRX: pixel0 = (B=1,G=2,R=3,X=0), pixel1 = (B=4,G=5,R=6,X=0).
    let data = [1u8, 2, 3, 0, 4, 5, 6, 0];
    let rgba = zpixmap_to_rgba(&data, 2, 1, 24);
    assert_eq!(rgba, vec![3, 2, 1, 0xff, 6, 5, 4, 0xff]);
}

#[test]
fn zpixmap_honors_row_padding_stride() {
    // A 1px-wide, 2-row image where each scanline is padded from the tight
    // 4 bytes (1px * 4bpp) to an 8-byte stride. If the converter ignored the
    // padding it would read row 1 from the padding bytes of row 0 and shear.
    //   row0: pixel (B=1,G=2,R=3,X) + 4 pad bytes
    //   row1: pixel (B=4,G=5,R=6,X) + 4 pad bytes
    let data = [
        1u8, 2, 3, 0, 0xAA, 0xBB, 0xCC, 0xDD, // row 0: pixel + padding
        4, 5, 6, 0, 0xAA, 0xBB, 0xCC, 0xDD, // row 1: pixel + padding
    ];
    let rgba = zpixmap_to_rgba(&data, 1, 2, 32);
    // Expect the two REAL pixels (RGBA), not the padding.
    assert_eq!(rgba, vec![3, 2, 1, 0xff, 6, 5, 4, 0xff]);
}

#[test]
fn zpixmap_tight_32bpp_has_no_padding() {
    // A 2x2 tight 32bpp buffer: stride == width*bpp, so no rows are skipped.
    let data = [
        1u8, 2, 3, 0, 4, 5, 6, 0, // row 0: px(B1G2R3) px(B4G5R6)
        7, 8, 9, 0, 10, 11, 12, 0, // row 1: px(B7G8R9) px(B10G11R12)
    ];
    let rgba = zpixmap_to_rgba(&data, 2, 2, 24);
    assert_eq!(
        rgba,
        vec![
            3, 2, 1, 0xff, 6, 5, 4, 0xff, // row 0
            9, 8, 7, 0xff, 12, 11, 10, 0xff, // row 1
        ]
    );
}

#[test]
fn encode_png_produces_a_valid_signature() {
    // 1x1 white pixel → a decodable PNG (magic bytes present).
    let rgba = [0xff, 0xff, 0xff, 0xff];
    let png = encode_png(&rgba, 1, 1).expect("encode");
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
}
