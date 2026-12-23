use std::fs;
use std::os::unix::fs::PermissionsExt as _;
use std::time::{Duration, Instant};

use atspi::Role;
use opengeni_agent_platform::LinuxWindowRect;
use tokio::io::{AsyncBufReadExt as _, BufReader};
use tokio::process::Command;

use super::application_launch::is_executable_file;
use super::tree::dormant_tree_shape;
use super::windows::{correlate_x11_window, retry_window_capture, same_focus_target_identity};
use super::*;
use crate::{NativeActionValue, NativeNodeValue, NativePointerAction, NativePointerButton};

/// Create an executable script fixture without this test process ever
/// holding it open for writing. Tests in this binary run concurrently and
/// spawn processes: a fork on another thread while this process has the
/// script open for writing hands that child the descriptor until it execs,
/// and executing the script in that window fails with ETXTBSY ("Text file
/// busy"). A short-lived `sh` writes the file instead, so the only
/// writable descriptor belongs to a process that has exited before the
/// test runs the script.
fn write_executable_script(path: &std::path::Path, script: &str) {
    let status = std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg("printf '%s' \"$2\" > \"$1\" && chmod 755 \"$1\"")
        .arg("sh")
        .arg(path)
        .arg(script)
        .status()
        .expect("start fixture writer");
    assert!(status.success(), "write executable fixture: {status}");
}

#[tokio::test]
#[ignore = "requires DISPLAY on an X11 server and a session bus without AT-SPI (e.g. DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent)"]
async fn drives_the_screen_without_an_accessibility_bus() {
    let adapter = AtspiComputerAdapter::open()
        .await
        .expect("a reachable screen is enough to open the adapter");
    assert!(
        adapter.connection.is_none(),
        "this test needs a session without AT-SPI"
    );
    let capabilities = adapter.capabilities();
    assert!(capabilities.screen_capture && capabilities.pointer_input);
    assert!(!capabilities.semantic_observation && !capabilities.app_discovery);
    let targets = adapter.targets().await.expect("targets");
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].kind, NativeTargetKind::Screen);
    let observation = adapter
        .observe(&targets[0].id)
        .await
        .expect("observe screen");
    assert_eq!(observation.target.id, targets[0].id);
    adapter
        .capture(&targets[0].id)
        .await
        .expect("capture the screen without AT-SPI");
}

#[test]
fn only_a_refused_first_screen_input_is_a_definite_failure() {
    let glyph = || {
        PlatformError::Unsupported(
            "X11 keymap cannot type Unicode scalar U+00C6; use clipboard paste".into(),
        )
    };
    let refused = screen_input_error(glyph(), true);
    assert_eq!(refused.code, NativeAdapterErrorCode::Unsupported);
    assert!(!refused.dispatched);
    assert!(refused.message.contains("use clipboard paste"));
    for error in [
        screen_input_error(glyph(), false),
        screen_input_error(PlatformError::os("XTEST key press result: broken"), true),
    ] {
        assert_eq!(error.code, NativeAdapterErrorCode::OutcomeUnknown);
        assert!(error.dispatched);
    }
}

#[tokio::test]
async fn window_capture_retries_only_a_resize_before_recording_a_frame() {
    let mut attempts = 0;
    let frame = retry_window_capture(|| {
        attempts += 1;
        let attempt = attempts;
        async move {
            if attempt == 1 {
                Err(NativeAdapterError::definite(
                    NativeAdapterErrorCode::FrameStale,
                    "X11 window resized during capture: captured 420x180, current 430x180",
                    true,
                ))
            } else {
                Ok(attempt)
            }
        }
    })
    .await
    .expect("the new frame is returned after a resize");
    assert_eq!(frame, 2);
    assert_eq!(attempts, 2);

    let mut attempts = 0;
    let error = retry_window_capture(|| {
        attempts += 1;
        async {
            Err::<(), _>(NativeAdapterError::definite(
                NativeAdapterErrorCode::FrameStale,
                "X11 window frame, placement, or target generation changed",
                true,
            ))
        }
    })
    .await
    .expect_err("other stale-frame errors must not be replayed");
    assert_eq!(error.code, NativeAdapterErrorCode::FrameStale);
    assert_eq!(attempts, 1);
}

#[test]
fn validates_linux_desktop_application_ids_without_shell_metacharacters() {
    for valid in [
        "opengeni-browser",
        "opengeni-browser.desktop",
        "org.xfce.Terminal+safe_1.desktop",
    ] {
        validate_linux_application_id(valid).expect("valid desktop application id");
    }
    for invalid in [
        "",
        "-help",
        "../../bin/sh",
        "browser;touch-owned",
        "browser desktop",
        "browser\n.desktop",
    ] {
        assert!(validate_linux_application_id(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn executable_probe_requires_a_regular_executable_file() {
    let directory = tempfile::tempdir().expect("tempdir");
    let launcher = directory.path().join("gtk-launch");
    fs::write(&launcher, "#!/bin/sh\n").expect("write fixture");
    assert!(!is_executable_file(&launcher));
    fs::set_permissions(&launcher, fs::Permissions::from_mode(0o755))
        .expect("make fixture executable");
    assert!(is_executable_file(&launcher));
    assert!(!is_executable_file(directory.path()));
}

#[tokio::test]
async fn application_launch_returns_after_a_long_running_launcher_starts() {
    let directory = tempfile::tempdir().expect("tempdir");
    let executable = directory.path().join("gtk-launch");
    write_executable_script(&executable, "#!/bin/sh\nsleep 2\n");
    let launcher = LinuxApplicationLauncher { executable };

    tokio::time::timeout(
        Duration::from_secs(1),
        launcher.launch("opengeni-browser.desktop"),
    )
    .await
    .expect("launch returns after startup grace")
    .expect("long-running launcher accepted");
}

#[tokio::test]
async fn application_launch_requests_toolkit_accessibility() {
    let directory = tempfile::tempdir().expect("tempdir");
    let executable = directory.path().join("gtk-launch");
    let environment = directory.path().join("environment");
    write_executable_script(
            &executable,
            &format!(
                "#!/bin/sh\nprintf '%s %s %s' \"$ACCESSIBILITY_ENABLED\" \"$GNOME_ACCESSIBILITY\" \"$QT_LINUX_ACCESSIBILITY_ALWAYS_ON\" > '{}'\n",
                environment.display()
            ),
        );
    let launcher = LinuxApplicationLauncher { executable };

    launcher
        .launch("opengeni-browser.desktop")
        .await
        .expect("launcher accepted");
    assert_eq!(
        fs::read_to_string(&environment).expect("launcher environment"),
        "1 1 1"
    );
}

#[test]
fn only_empty_top_level_windows_mark_a_dormant_tree() {
    assert!(dormant_tree_shape([
        (Role::Application, 1),
        (Role::Frame, 0)
    ]));
    assert!(dormant_tree_shape([
        (Role::Application, 2),
        (Role::Frame, 0),
        (Role::Dialog, 0),
    ]));
    assert!(!dormant_tree_shape([(Role::Application, 0)]));
    assert!(!dormant_tree_shape([
        (Role::Application, 1),
        (Role::Frame, 1)
    ]));
    assert!(!dormant_tree_shape([
        (Role::Application, 1),
        (Role::Frame, 1),
        (Role::Button, 0),
    ]));
}

#[tokio::test]
async fn application_launch_reports_immediate_launcher_failure() {
    let directory = tempfile::tempdir().expect("tempdir");
    let executable = directory.path().join("gtk-launch");
    write_executable_script(&executable, "#!/bin/sh\nexit 9\n");
    let launcher = LinuxApplicationLauncher { executable };

    let error = launcher
        .launch("opengeni-browser.desktop")
        .await
        .expect_err("failed launcher rejected");
    assert_eq!(error.code, NativeAdapterErrorCode::DriverFailed);
    assert!(error.message.contains("exit status: 9"));
}

fn native_window(process_id: Option<u32>, title: &str, bounds: NativeRect) -> NativeTarget {
    NativeTarget {
        id: "window:test".to_string(),
        target_generation: "g_test".to_string(),
        kind: NativeTargetKind::Window,
        application_id: None,
        process_id,
        title: title.to_string(),
        bounds: Some(bounds),
        focused: false,
    }
}

#[test]
fn window_focus_revalidates_process_bounds_and_semantic_identifier() {
    let bounds = NativeRect {
        x: 10.0,
        y: 20.0,
        width: 420.0,
        height: 180.0,
    };
    let mut target = native_window(Some(42), "Example editor", bounds);
    target.application_id = Some("example-window".into());
    assert!(same_focus_target_identity(
        &target,
        Some(42),
        Some(&bounds),
        Some("example-window")
    ));
    assert!(!same_focus_target_identity(
        &target,
        Some(43),
        Some(&bounds),
        Some("example-window")
    ));
    assert!(!same_focus_target_identity(
        &target,
        None,
        Some(&bounds),
        Some("example-window")
    ));
    assert!(!same_focus_target_identity(
        &target,
        Some(42),
        None,
        Some("example-window")
    ));
    assert!(!same_focus_target_identity(
        &target,
        Some(42),
        Some(&bounds),
        Some("replacement-window")
    ));
    let moved = NativeRect { x: 11.0, ..bounds };
    assert!(!same_focus_target_identity(
        &target,
        Some(42),
        Some(&moved),
        Some("example-window")
    ));
    target.kind = NativeTargetKind::App;
    assert!(!same_focus_target_identity(
        &target,
        Some(42),
        Some(&bounds),
        Some("example-window")
    ));
}

fn focus_observation(kind: NativeTargetKind) -> StoredObservation {
    StoredObservation {
        admission_sequence: 1,
        target_generation: "g_example".into(),
        target_key: "window-root".into(),
        target_kind: kind,
        window_focus: None,
        snapshot: SemanticSnapshotIndex::build("o_example", &[], Vec::new()).unwrap(),
        objects: BTreeMap::new(),
    }
}

#[test]
fn window_root_without_observed_fence_cannot_fall_back_to_element_focus() {
    let stored = focus_observation(NativeTargetKind::Window);
    let Err(error) = observed_window_focus(&stored, "window-root", Some("o_example")) else {
        panic!("window root needs its immutable observed client fence");
    };
    assert_eq!(error.code, NativeAdapterErrorCode::Unsupported);
    assert!(!error.dispatched);
    assert!(
        observed_window_focus(&stored, "child-entry", Some("o_example"))
            .unwrap()
            .is_none()
    );
    let app = focus_observation(NativeTargetKind::App);
    assert!(
        observed_window_focus(&app, "window-root", Some("o_example"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn window_focus_refuses_stale_observation_before_activation() {
    let stored = focus_observation(NativeTargetKind::Window);
    let Err(error) = observed_window_focus(&stored, "window-root", Some("o_old")) else {
        panic!("stale observed window cannot activate");
    };
    assert_eq!(error.code, NativeAdapterErrorCode::ObservationStale);
    assert!(!error.dispatched);
}

fn x11_window(id: u32, process_id: Option<u32>, title: &str, x: i32) -> LinuxWindow {
    LinuxWindow {
        id,
        process_id,
        title: title.to_string(),
        bounds: LinuxWindowRect {
            x,
            y: 20,
            width: 420,
            height: 180,
        },
    }
}

#[test]
fn painted_window_frame_survives_capture_but_not_identity_or_placement_changes() {
    let window = x11_window(77, Some(42), "Fixture", 10);
    let frame = WindowFrameFence {
        frame_id: "painted".into(),
        target_generation: "g_window".into(),
        window: window.clone(),
        width: 210,
        height: 90,
    };
    let mut frames = CapturedFrames::new();
    frames.insert(
        "window".into(),
        "painted".into(),
        FrameFence::Window(frame.clone()),
    );
    frames.insert(
        "window".into(),
        "new".into(),
        FrameFence::Window(WindowFrameFence {
            frame_id: "new".into(),
            width: 420,
            height: 180,
            ..frame
        }),
    );
    let painted = frames
        .get("window", "painted")
        .and_then(FrameFence::window)
        .unwrap();
    assert_eq!((painted.width, painted.height), (210, 90));
    assert!(painted.matches("g_window", &window));
    assert!(!painted.matches("g_replaced", &window));
    for changed in [
        LinuxWindow {
            id: 78,
            ..window.clone()
        },
        LinuxWindow {
            process_id: Some(43),
            ..window.clone()
        },
        LinuxWindow {
            bounds: LinuxWindowRect {
                x: 11,
                ..window.bounds
            },
            ..window.clone()
        },
        LinuxWindow {
            bounds: LinuxWindowRect {
                width: 421,
                ..window.bounds
            },
            ..window.clone()
        },
    ] {
        assert!(!painted.matches("g_window", &changed));
    }
}

#[test]
fn continuation_retention_requires_exact_capture_geometry_and_identity() {
    let frame = WindowFrameFence {
        frame_id: "painted-a".into(),
        target_generation: "window-generation".into(),
        window: x11_window(77, Some(42), "Fixture", 10),
        width: 210,
        height: 90,
    };
    let left = FrameFence::Window(frame.clone());
    let mut right = frame.clone();
    right.frame_id = "painted-b".into();
    right.window.title = "Updated title".into();
    assert!(left.same_geometry(&FrameFence::Window(right.clone())));
    right.window.bounds.x += 1;
    assert!(!left.same_geometry(&FrameFence::Window(right)));
    let mut resized = frame.clone();
    resized.width = 420;
    assert!(!left.same_geometry(&FrameFence::Window(resized)));
    let mut replaced = frame.clone();
    replaced.window.id = 88;
    assert!(!left.same_geometry(&FrameFence::Window(replaced)));
    let mut generation = frame;
    generation.target_generation = "another-generation".into();
    assert!(!left.same_geometry(&FrameFence::Window(generation)));
    assert!(!left.same_geometry(&FrameFence::Screen(ScreenFrameFence {
        frame_id: "screen-frame".into(),
        target_generation: "screen-generation".into(),
        width: 210,
        height: 90,
    })));
}

#[test]
fn live_frame_encoding_downscales_jpeg_without_changing_aspect_ratio() {
    let frame = LinuxRgbaFrame {
        rgba: vec![255_u8; 1_280 * 800 * 4],
        width: 1_280,
        height: 800,
    };
    let options = crate::NativeCaptureOptions {
        format: crate::NativeFrameFormat::Jpeg,
        quality: 72,
        max_width: 720,
        max_height: 720,
    };

    let (width, height, mime_type, bytes) =
        encode_live_frame(&frame, options).expect("encode compact Linux live frame");

    assert_eq!((width, height), (720, 450));
    assert_eq!(mime_type, "image/jpeg");
    let decoded = image::load_from_memory(&bytes).expect("decode JPEG");
    assert_eq!((decoded.width(), decoded.height()), (720, 450));
}

#[test]
fn scaled_window_frame_coordinates_map_to_the_native_window() {
    let click = NativeAction::Pointer {
        frame_id: "frame:test".to_string(),
        click_count: None,
        continuation_of_operation_id: None,
        action: NativePointerAction::Click,
        x: 105.0,
        y: 45.0,
        end_x: None,
        end_y: None,
        delta_x: None,
        delta_y: None,
        button: Some(NativePointerButton::Left),
    };
    let inputs = pixel_inputs(&click, 510.0, 20.0, 2.0, 2.0).expect("mapped click");
    let Some(v1::desktop_input::Event::Pointer(pointer)) = &inputs[0].event else {
        panic!("expected pointer input");
    };
    assert_eq!((pointer.x, pointer.y), (720, 110));
}

#[test]
fn scaled_screen_frame_coordinates_map_to_the_native_desktop() {
    let click = NativeAction::Pointer {
        frame_id: "frame:screen".to_string(),
        click_count: None,
        continuation_of_operation_id: None,
        action: NativePointerAction::Click,
        x: 202.0,
        y: 272.0,
        end_x: None,
        end_y: None,
        delta_x: None,
        delta_y: None,
        button: Some(NativePointerButton::Left),
    };
    let screen = NativeTarget {
        id: "screen:test".to_string(),
        target_generation: "g_screen".to_string(),
        kind: NativeTargetKind::Screen,
        application_id: None,
        process_id: None,
        title: "Desktop".to_string(),
        bounds: Some(NativeRect {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        }),
        focused: true,
    };
    let frame = ScreenFrameFence {
        frame_id: "frame:screen".to_string(),
        target_generation: "g_screen".to_string(),
        width: 1024,
        height: 640,
    };
    validate_screen_frame_point(202.0, 272.0, frame.width, frame.height)
        .expect("visible link is inside the captured frame");
    assert!(validate_screen_frame_point(1024.0, 272.0, frame.width, frame.height).is_err());
    let inputs = screen_inputs(&click, &screen, Some(&frame)).expect("mapped screen click");
    let Some(v1::desktop_input::Event::Pointer(pointer)) = &inputs[0].event else {
        panic!("expected pointer input");
    };
    assert_eq!((pointer.x, pointer.y), (284, 383));
    let stale_frame = ScreenFrameFence {
        frame_id: "frame:stale".to_string(),
        ..frame
    };
    assert!(screen_inputs(&click, &screen, Some(&stale_frame)).is_err());
}

#[test]
fn live_frame_encoding_preserves_bounded_png_geometry() {
    let frame = LinuxRgbaFrame {
        rgba: vec![128_u8; 640 * 360 * 4],
        width: 640,
        height: 360,
    };
    let options = crate::NativeCaptureOptions {
        format: crate::NativeFrameFormat::Png,
        quality: 80,
        max_width: 720,
        max_height: 720,
    };

    let (width, height, mime_type, bytes) =
        encode_live_frame(&frame, options).expect("encode bounded Linux live frame");

    assert_eq!((width, height), (640, 360));
    assert_eq!(mime_type, "image/png");
    let decoded = image::load_from_memory(&bytes).expect("decode PNG");
    assert_eq!((decoded.width(), decoded.height()), (640, 360));
}

#[test]
fn x11_correlation_uses_pid_then_title_and_geometry_without_guessing() {
    let target = native_window(
        Some(42),
        "Editor — notes",
        NativeRect {
            x: 510.0,
            y: 20.0,
            width: 420.0,
            height: 180.0,
        },
    );
    let windows = vec![
        x11_window(1, Some(42), "Editor — settings", 10),
        x11_window(2, Some(42), " Editor   — NOTES ", 510),
        x11_window(3, Some(7), "Editor — notes", 510),
    ];
    assert_eq!(
        correlate_x11_window(&target, &windows).map(|w| w.id),
        Some(2)
    );

    let ambiguous = native_window(Some(42), "Editor", target.bounds.expect("bounds"));
    let duplicates = vec![
        x11_window(4, Some(42), "Editor", 510),
        x11_window(5, Some(42), "Editor", 510),
    ];
    assert!(correlate_x11_window(&ambiguous, &duplicates).is_none());
}

#[test]
fn x11_correlation_without_pid_requires_a_unique_title() {
    let target = native_window(
        None,
        "Workspace",
        NativeRect {
            x: 10.0,
            y: 20.0,
            width: 420.0,
            height: 180.0,
        },
    );
    assert_eq!(
        correlate_x11_window(
            &target,
            &[
                x11_window(9, None, "other", 10),
                x11_window(10, None, "Workspace", 10),
            ],
        )
        .map(|window| window.id),
        Some(10)
    );
    assert!(correlate_x11_window(
        &target,
        &[
            x11_window(10, None, "Workspace", 10),
            x11_window(11, None, "Workspace", 10),
        ],
    )
    .is_none());
}

const GTK_FIXTURE: &str = r"
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk

window = Gtk.Window(title='Opengeni AT-SPI Fixture')
window.set_default_size(420, 180)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
window.add(box)
entry = Gtk.Entry()
entry.get_accessible().set_name('Fixture input')
button = Gtk.Button(label='Apply')
status = Gtk.Label(label='Ready')
status.get_accessible().set_name('Fixture status')
button.connect('clicked', lambda _button: status.set_text('Applied: ' + entry.get_text()))
box.pack_start(entry, True, True, 0)
box.pack_start(button, True, True, 0)
box.pack_start(status, True, True, 0)
window.connect('destroy', Gtk.main_quit)
window.show_all()
print('READY', flush=True)
Gtk.main()
";

const GTK_OCCLUDER: &str = r"
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk

window = Gtk.Window(title='Opengeni X11 Occluder')
window.set_default_size(420, 180)
window.set_decorated(False)
window.move(0, 0)
area = Gtk.EventBox()
area.override_background_color(Gtk.StateFlags.NORMAL, Gdk.RGBA(0.9, 0.1, 0.1, 1.0))
window.add(area)
window.connect('destroy', Gtk.main_quit)
window.show_all()
print('READY', flush=True)
Gtk.main()
";

#[tokio::test]
#[ignore = "requires an isolated X11 seat, AT-SPI bus, GTK 3 and python3-gi"]
#[allow(clippy::too_many_lines)]
async fn controls_live_gtk_through_atspi_and_rejects_stale_refs() {
    let mut fixture = Command::new("python3")
        .args(["-c", GTK_FIXTURE])
        .env("NO_AT_BRIDGE", "0")
        .env("GTK_MODULES", "gail:atk-bridge")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("launch GTK accessibility fixture");
    let stdout = fixture.stdout.take().expect("fixture stdout");
    let ready = BufReader::new(stdout)
        .lines()
        .next_line()
        .await
        .expect("read fixture readiness")
        .expect("fixture readiness line");
    assert_eq!(ready, "READY");

    let adapter = AtspiComputerAdapter::open()
        .await
        .expect("open AT-SPI adapter");
    let deadline = Instant::now() + Duration::from_secs(10);
    let (target, screen) = loop {
        let targets = adapter.targets().await.expect("enumerate AT-SPI targets");
        let target = targets
            .iter()
            .find(|target| {
                target.kind == NativeTargetKind::Window && target.title == "Opengeni AT-SPI Fixture"
            })
            .cloned();
        let screen = targets
            .iter()
            .find(|target| target.kind == NativeTargetKind::Screen)
            .cloned();
        if let (Some(target), Some(screen)) = (target, screen) {
            break (target, screen);
        }
        assert!(
            Instant::now() < deadline,
            "fixture window never reached AT-SPI; last targets: {targets:#?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };

    let initial = adapter.observe(&target.id).await.expect("observe fixture");
    let entry_ref = find_ref(&initial.roots, "Fixture input").expect("entry ref");
    let set_value = command(
        &initial,
        entry_ref.clone(),
        NativeSemanticAction::SetValue,
        Some(NativeActionValue::String("hello from AT-SPI".to_string())),
    );
    let after_value = adapter
        .dispatch(&set_value)
        .await
        .expect("set entry value")
        .expect("semantic set-value returns a settlement observation");
    assert!(has_text(&after_value.roots, "hello from AT-SPI"));

    let stale = command(&initial, entry_ref, NativeSemanticAction::Focus, None);
    let stale_error = adapter
        .validate(&stale)
        .await
        .expect_err("old observation ref must be stale");
    assert_eq!(stale_error.code, NativeAdapterErrorCode::ObservationStale);

    let apply_ref = find_ref(&after_value.roots, "Apply").expect("button ref");
    let invoke = command(&after_value, apply_ref, NativeSemanticAction::Invoke, None);
    let after_invoke = adapter
        .dispatch(&invoke)
        .await
        .expect("invoke button")
        .expect("semantic invoke returns a settlement observation");
    assert!(
        has_text(&after_invoke.roots, "Applied: hello from AT-SPI"),
        "updated label absent from observation: {:#?}",
        after_invoke.roots
    );

    let entry_ref = find_ref(&after_invoke.roots, "Fixture input").expect("fresh entry ref");
    let set_pixel_value = command(
        &after_invoke,
        entry_ref,
        NativeSemanticAction::SetValue,
        Some(NativeActionValue::String("hello from XTEST".to_string())),
    );
    let after_pixel_value = adapter
        .dispatch(&set_pixel_value)
        .await
        .expect("set value before pixel click")
        .expect("semantic set-value returns a settlement observation");
    let button_bounds = find_bounds(&after_pixel_value.roots, "Apply").expect("button bounds");
    let window_bounds = after_pixel_value
        .target
        .bounds
        .expect("fixture window bounds");
    assert!(adapter.capabilities().window_capture);
    let frame = adapter
        .capture(&target.id)
        .await
        .expect("capture correlated X11 window");
    assert_eq!(frame.target_id, target.id);
    assert_eq!((frame.width, frame.height), (420, 180));
    assert!(frame.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    let click = pointer_command(
        &target,
        &frame,
        button_bounds.x - window_bounds.x + button_bounds.width / 2.0,
        button_bounds.y - window_bounds.y + button_bounds.height / 2.0,
    );
    // A live viewer paints this frame, then delays the click while new
    // captures arrive. The painted frame must retain its own pixel scale.
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        adapter
            .capture_stream(
                &target.id,
                crate::NativeCaptureOptions {
                    format: crate::NativeFrameFormat::Jpeg,
                    quality: 72,
                    max_width: 210,
                    max_height: 90,
                },
            )
            .await
            .expect("capture a newer streaming frame before the painted-frame click");
    }
    adapter
        .dispatch(&click)
        .await
        .expect("click GTK button through window-relative XTEST");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let after_pixel = adapter
        .observe(&target.id)
        .await
        .expect("observe XTEST result");
    assert!(has_text(&after_pixel.roots, "Applied: hello from XTEST"));

    let entry_ref = find_ref(&after_pixel.roots, "Fixture input").expect("fresh entry ref");
    let set_scaled_value = command(
        &after_pixel,
        entry_ref,
        NativeSemanticAction::SetValue,
        Some(NativeActionValue::String(
            "hello from scaled XTEST".to_string(),
        )),
    );
    let before_scaled_click = adapter
        .dispatch(&set_scaled_value)
        .await
        .expect("set value before scaled click")
        .expect("semantic set-value returns an observation");
    let scaled_button =
        find_bounds(&before_scaled_click.roots, "Apply").expect("scaled button bounds");
    let scaled_window = before_scaled_click
        .target
        .bounds
        .expect("scaled fixture window bounds");
    let scaled_frame = adapter
        .capture_still(
            &target.id,
            crate::NativeCaptureOptions {
                format: crate::NativeFrameFormat::Jpeg,
                quality: 72,
                max_width: 210,
                max_height: 90,
            },
        )
        .await
        .expect("capture a scaled X11 window still");
    assert_eq!((scaled_frame.width, scaled_frame.height), (210, 90));
    let scaled_click = pointer_command(
        &target,
        &scaled_frame,
        (scaled_button.x - scaled_window.x + scaled_button.width / 2.0) / 2.0,
        (scaled_button.y - scaled_window.y + scaled_button.height / 2.0) / 2.0,
    );
    adapter
        .dispatch(&scaled_click)
        .await
        .expect("click GTK button through a scaled window frame");
    let after_scaled_click = adapter
        .observe(&target.id)
        .await
        .expect("observe scaled XTEST result");
    assert!(has_text(
        &after_scaled_click.roots,
        "Applied: hello from scaled XTEST"
    ));

    let newer_frame = adapter
        .capture(&target.id)
        .await
        .expect("capture newer X11 window frame");
    assert_ne!(newer_frame.frame_id, frame.frame_id);

    let mut occluder = Command::new("python3")
        .args(["-c", GTK_OCCLUDER])
        .env("NO_AT_BRIDGE", "0")
        .env("GTK_MODULES", "gail:atk-bridge")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .expect("launch GTK occluder");
    let occluder_stdout = occluder.stdout.take().expect("occluder stdout");
    let occluder_ready = BufReader::new(occluder_stdout)
        .lines()
        .next_line()
        .await
        .expect("read occluder readiness")
        .expect("occluder readiness line");
    assert_eq!(occluder_ready, "READY");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let covered_screen = adapter
        .capture(&screen.id)
        .await
        .expect("capture screen with X11 occluder");
    let (screen_red, screen_sampled) = red_pixels(&covered_screen.bytes, 420, 180);
    assert!(
        screen_red * 10 > screen_sampled * 8,
        "the root capture must prove the red window actually covers the fixture"
    );
    let occluded_frame = adapter
        .capture(&target.id)
        .await
        .expect("capture fixture through an occluding X11 window");
    let (window_red, window_sampled) = red_pixels(
        &occluded_frame.bytes,
        occluded_frame.width,
        occluded_frame.height,
    );
    assert!(
        window_red * 10 < window_sampled,
        "Composite capture must read the fixture backing pixmap, not the red root pixels"
    );
    let stale_frame = adapter
        .validate(&click)
        .await
        .expect_err("old pixel frame must be stale");
    assert_eq!(stale_frame.code, NativeAdapterErrorCode::FrameStale);

    let screen_frame = adapter
        .capture(&screen.id)
        .await
        .expect("capture X11 screen fallback");
    assert_eq!((screen_frame.width, screen_frame.height), (1280, 800));
    assert!(screen_frame.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    occluder.kill().await.expect("stop GTK occluder");
    occluder.wait().await.expect("reap GTK occluder");

    fixture.kill().await.expect("stop GTK fixture");
    fixture.wait().await.expect("reap GTK fixture");
}

fn command(
    observation: &NativeObservation,
    r#ref: String,
    action: NativeSemanticAction,
    value: Option<NativeActionValue>,
) -> NativeActionCommand {
    NativeActionCommand {
        operation_id: None,
        target_id: observation.target.id.clone(),
        expected_target_generation: observation.target.target_generation.clone(),
        expected_observation_id: Some(observation.observation_id.clone()),
        expected_frame_id: None,
        action: NativeAction::Semantic {
            locator: NativeLocator::Ref { r#ref },
            action,
            value,
        },
    }
}

fn pointer_command(
    screen: &NativeTarget,
    frame: &NativeCapturedFrame,
    x: f64,
    y: f64,
) -> NativeActionCommand {
    NativeActionCommand {
        operation_id: None,
        target_id: screen.id.clone(),
        expected_target_generation: frame.target_generation.clone(),
        expected_observation_id: None,
        expected_frame_id: Some(frame.frame_id.clone()),
        action: NativeAction::Pointer {
            frame_id: frame.frame_id.clone(),
            click_count: None,
            continuation_of_operation_id: None,
            action: NativePointerAction::Click,
            x,
            y,
            end_x: None,
            end_y: None,
            delta_x: None,
            delta_y: None,
            button: Some(NativePointerButton::Left),
        },
    }
}

fn find_ref(nodes: &[crate::NativeSemanticNode], name: &str) -> Option<String> {
    for node in nodes {
        if node.name.as_deref() == Some(name) {
            return Some(node.r#ref.clone());
        }
        if let Some(found) = find_ref(&node.children, name) {
            return Some(found);
        }
    }
    None
}

fn find_bounds(nodes: &[crate::NativeSemanticNode], name: &str) -> Option<NativeRect> {
    for node in nodes {
        if node.name.as_deref() == Some(name) {
            return node.bounds;
        }
        if let Some(found) = find_bounds(&node.children, name) {
            return Some(found);
        }
    }
    None
}

fn has_text(nodes: &[crate::NativeSemanticNode], expected: &str) -> bool {
    nodes.iter().any(|node| {
        node.name.as_deref() == Some(expected)
            || matches!(&node.value, Some(NativeNodeValue::Text(value)) if value == expected)
            || has_text(&node.children, expected)
    })
}

fn red_pixels(png: &[u8], width: u32, height: u32) -> (usize, usize) {
    let image = image::load_from_memory(png)
        .expect("decode captured PNG")
        .to_rgb8();
    let mut red = 0usize;
    let mut sampled = 0usize;
    for (x, y, pixel) in image.enumerate_pixels() {
        if x >= width || y >= height {
            continue;
        }
        sampled += 1;
        if pixel[0] > 180 && pixel[1] < 80 && pixel[2] < 80 {
            red += 1;
        }
    }
    assert!(sampled > 0, "captured PNG sample must not be empty");
    (red, sampled)
}
