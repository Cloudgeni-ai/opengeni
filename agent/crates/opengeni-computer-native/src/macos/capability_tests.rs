use super::*;

fn window_target(window_id: Option<u32>, title: &str, x: f64) -> MacTargetInfo {
    MacTargetInfo {
        kind: MacTargetKind::Window,
        process_id: 42,
        process_generation: "launch-1".to_string(),
        application_id: Some("com.example.fixture".to_string()),
        application_name: "Fixture".to_string(),
        title: title.to_string(),
        bounds: Some(MacRect {
            x,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        }),
        focused: false,
        window_id,
        ax_window: None,
    }
}

#[test]
fn native_window_generation_survives_mutable_title_and_bounds() {
    let initial = target_record(window_target(Some(77), "Initial", 10.0));
    let changed = target_record(window_target(Some(77), "Changed", 30.0));
    assert_eq!(initial.target.id, changed.target.id);
    assert_eq!(
        initial.target.target_generation,
        changed.target.target_generation
    );

    let ax_only_initial = target_record(window_target(None, "Initial", 10.0));
    let ax_only_changed = target_record(window_target(None, "Changed", 30.0));
    assert_eq!(ax_only_initial.target.id, ax_only_changed.target.id);
    assert_ne!(
        ax_only_initial.target.target_generation,
        ax_only_changed.target.target_generation
    );
}

#[test]
fn painted_window_frame_survives_capture_but_not_identity_or_placement_changes() {
    let record = target_record(window_target(Some(77), "Fixture", 10.0));
    let frame = WindowFrameFence {
        frame_id: "painted".into(),
        target_generation: record.target.target_generation.clone(),
        window_id: 77,
        bounds: record.native.bounds.unwrap(),
        width: 400,
        height: 300,
    };
    let mut frames = CapturedFrames::new();
    frames.insert(
        record.target.id.clone(),
        "painted".into(),
        FrameFence::Window(frame.clone()),
    );
    frames.insert(
        record.target.id.clone(),
        "new".into(),
        FrameFence::Window(WindowFrameFence {
            frame_id: "new".into(),
            width: 800,
            height: 600,
            ..frame
        }),
    );
    let painted = frames
        .get(&record.target.id, "painted")
        .and_then(FrameFence::window)
        .unwrap();
    assert_eq!((painted.width, painted.height), (400, 300));
    assert!(painted.matches(&record));
    assert!(!painted.matches(&target_record(window_target(Some(78), "Fixture", 10.0))));
    assert!(!painted.matches(&target_record(window_target(Some(77), "Fixture", 13.0))));
    let mut resized = record.clone();
    resized.native.bounds.as_mut().unwrap().width += 4.0;
    assert!(!painted.matches(&resized));
    let mut replaced = record.native;
    replaced.process_generation = "launch-2".into();
    assert!(!painted.matches(&target_record(replaced)));
}

#[test]
fn continuation_retention_requires_exact_capture_geometry_and_identity() {
    let record = target_record(window_target(Some(77), "Fixture", 10.0));
    let frame = WindowFrameFence {
        frame_id: "painted-a".into(),
        target_generation: record.target.target_generation,
        window_id: 77,
        bounds: record.native.bounds.unwrap(),
        width: 400,
        height: 300,
    };
    let left = FrameFence::Window(frame.clone());
    let mut right = frame.clone();
    right.frame_id = "painted-b".into();
    assert!(left.same_geometry(&FrameFence::Window(right.clone())));
    right.bounds.x += 1.0;
    assert!(!left.same_geometry(&FrameFence::Window(right)));
    let mut resized = frame.clone();
    resized.width = 800;
    assert!(!left.same_geometry(&FrameFence::Window(resized)));
    let mut replaced = frame.clone();
    replaced.window_id = 88;
    assert!(!left.same_geometry(&FrameFence::Window(replaced)));
    let mut generation = frame;
    generation.target_generation = "another-generation".into();
    assert!(!left.same_geometry(&FrameFence::Window(generation)));
    assert!(!left.same_geometry(&FrameFence::Screen(ScreenFrameFence {
        frame_id: "screen-frame".into(),
        target_generation: "screen-generation".into(),
        width: 400,
        height: 300,
    })));
}

#[test]
fn projects_each_live_tcc_and_lock_boundary_independently() {
    let complete_grants = MacCapabilityGrants {
        unlocked: true,
        accessibility: true,
        input_monitoring: true,
        screen_capture: true,
        clipboard: true,
    };
    let complete = capabilities_for_grants(complete_grants);
    assert!(
        complete.semantic_actions
            && complete.pointer_input
            && complete.pointer_click_continuation
            && complete.window_capture
            && complete.clipboard
    );

    let accessibility_revoked = capabilities_for_grants(MacCapabilityGrants {
        accessibility: false,
        ..complete_grants
    });
    assert!(!accessibility_revoked.semantic_observation);
    assert!(!accessibility_revoked.semantic_actions);
    assert!(!accessibility_revoked.pointer_input);
    assert!(!accessibility_revoked.pointer_click_continuation);
    assert!(accessibility_revoked.window_capture);

    let monitoring_revoked = capabilities_for_grants(MacCapabilityGrants {
        input_monitoring: false,
        ..complete_grants
    });
    assert!(monitoring_revoked.semantic_actions);
    assert!(!monitoring_revoked.pointer_input && !monitoring_revoked.keyboard_input);
    assert!(!monitoring_revoked.pointer_click_continuation);
    assert!(monitoring_revoked.window_capture);

    let capture_revoked = capabilities_for_grants(MacCapabilityGrants {
        screen_capture: false,
        ..complete_grants
    });
    assert!(capture_revoked.semantic_actions && capture_revoked.pointer_input);
    assert!(capture_revoked.pointer_click_continuation);
    assert!(!capture_revoked.window_capture && !capture_revoked.screen_capture);

    let locked = capabilities_for_grants(MacCapabilityGrants {
        unlocked: false,
        ..complete_grants
    });
    assert!(!locked.app_discovery && !locked.app_launch);
    assert!(
        !locked.semantic_actions
            && !locked.pointer_input
            && !locked.pointer_click_continuation
            && !locked.window_capture
            && !locked.clipboard
    );
}

#[test]
fn live_profile_encoding_preserves_aspect_ratio_and_reports_output_geometry() {
    let rgba = vec![255_u8; 8 * 4 * 4];
    let options = NativeCaptureOptions {
        format: NativeFrameFormat::Png,
        quality: 70,
        max_width: 4,
        max_height: 4,
    };
    let (bytes, mime_type, width, height) =
        encode_frame(&rgba, 8, 4, Some(options)).expect("encode compact frame");
    assert_eq!(mime_type, "image/png");
    assert_eq!((width, height), (4, 2));
    assert_ne!(bytes, Vec::<u8>::new());
}
