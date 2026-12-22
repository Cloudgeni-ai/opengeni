mod application_launch;
mod clipboard;
mod observation;
mod semantic_actions;
mod tree;
mod windows;

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use atspi::{AccessibilityConnection, CacheItem, InterfaceSet, ObjectRefOwned};
use futures::stream::StreamExt as _;
use image::{
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    imageops::FilterType,
    ExtendedColorType, ImageEncoder as _, RgbaImage,
};
use opengeni_agent_platform::{
    validate_linux_named_key_chord, CapturedFrame, DesktopBackend as _, LinuxDesktop,
    LinuxRgbaFrame, LinuxWindow, PlatformError,
};
use opengeni_agent_proto::v1;
use sha2::{Digest as _, Sha256};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use self::application_launch::{validate_linux_application_id, LinuxApplicationLauncher};
use self::clipboard::{restoring_paste_text, validate_clipboard_payload};
use self::tree::register_semantic_events;
use self::windows::{observed_window_focus, same_window_placement};
use crate::captured_frames::{
    dispatch_with_frame_invalidation, dispatch_with_mutation_invalidation, CapturedFrames,
};
use crate::clipboard::NativeClipboardController;
use crate::linux_gnome::{self, GnomeScreen, WaylandScreen};
use crate::window_input_fences::{WindowInputFences, WindowInputIdentity};
use crate::{
    ComputerAdapter, NativeAction, NativeActionCommand, NativeAdapterError, NativeAdapterErrorCode,
    NativeAdapterResult, NativeCapabilities, NativeCapturedFrame, NativeClipboard,
    NativeClipboardAction, NativeKeyboardAction, NativeLocator, NativeObservation, NativeRect,
    NativeSemanticAction, NativeTarget, NativeTargetKind, SemanticSnapshotIndex,
};

const CACHE_TIMEOUT: Duration = Duration::from_secs(5);
const NATIVE_CALL_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_CACHE_ITEMS: usize = 50_000;
const MAX_ENRICH_CONCURRENCY: usize = 32;
const MAX_DETAILED_ENRICHMENT_NODES: usize = 64;
const MAX_APPLICATION_SNAPSHOTS: usize = 128;
/// Chromium and Electron register an AT-SPI root with empty top-level frames
/// and build the rest of their tree only after an assistive client queries a
/// frame. These delays bound how long one observation waits for that build.
const TREE_ACTIVATION_SETTLE_DELAYS: [Duration; 2] =
    [Duration::from_millis(150), Duration::from_millis(350)];
/// Environment that makes toolkits which otherwise wait for an assistive
/// client (Chromium/Electron, Firefox and GTK2, Qt) expose their tree from
/// startup when launched through computer use.
const LINUX_APPLICATION_ACCESSIBILITY_ENVIRONMENT: [(&str, &str); 3] = [
    ("ACCESSIBILITY_ENABLED", "1"),
    ("GNOME_ACCESSIBILITY", "1"),
    ("QT_LINUX_ACCESSIBILITY_ALWAYS_ON", "1"),
];
const MUTATION_SETTLE_DELAYS: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_millis(16),
    Duration::from_millis(32),
    Duration::from_millis(64),
];
const FOCUS_SETTLE_DELAYS: [Duration; 7] = [
    Duration::ZERO,
    Duration::from_millis(16),
    Duration::from_millis(32),
    Duration::from_millis(64),
    Duration::from_millis(128),
    Duration::from_millis(256),
    Duration::from_millis(256),
];

#[derive(Clone)]
struct ObjectRecord {
    object: ObjectRefOwned,
    parent: ObjectRefOwned,
    index_in_parent: i32,
    interfaces: InterfaceSet,
    focused: bool,
}

struct StoredObservation {
    admission_sequence: u64,
    target_generation: String,
    target_key: String,
    target_kind: NativeTargetKind,
    window_focus: Option<WindowFocusFence>,
    snapshot: SemanticSnapshotIndex,
    objects: BTreeMap<String, ObjectRecord>,
}

#[derive(Clone)]
struct WindowFocusFence {
    target: TargetRecord,
    application_root: ObjectRefOwned,
    root: ObjectRecord,
}

impl WindowFocusFence {
    fn input_identity(&self) -> WindowInputIdentity {
        WindowInputIdentity {
            target_id: self.target.target.id.clone(),
            generation: self.target.target.target_generation.clone(),
            key: self.target.key.clone(),
            // Focus and title may change during an ordinary read. The native
            // object, its placement and owning process cannot be substituted.
            client: format!(
                "{:?}",
                (
                    self.application_root.name_as_str(),
                    self.application_root.path_as_str(),
                    self.root.object.name_as_str(),
                    self.root.object.path_as_str(),
                    self.root.parent.name_as_str(),
                    self.root.parent.path_as_str(),
                    self.root.index_in_parent,
                    self.target.target.application_id.as_deref(),
                    self.target.target.process_id,
                    self.target.target.bounds.as_ref(),
                    self.target.x11_window.as_ref().map(|window| (
                        window.id,
                        window.process_id,
                        window.bounds
                    )),
                )
            ),
        }
    }
}

#[derive(Clone, Copy)]
struct ObservationAdmission {
    sequence: u64,
    started_at: Instant,
}

#[derive(Clone)]
struct CachedApplicationSnapshot {
    generation: u64,
    items: Vec<CacheItem>,
}

#[derive(Clone)]
struct TargetRecord {
    key: String,
    target: NativeTarget,
    x11_window: Option<LinuxWindow>,
}

#[derive(Clone)]
struct TargetLocator {
    application_root: ObjectRefOwned,
    record: TargetRecord,
}

#[derive(Clone)]
struct WindowFrameFence {
    frame_id: String,
    target_generation: String,
    window: LinuxWindow,
    width: u32,
    height: u32,
}

impl WindowFrameFence {
    fn matches(&self, generation: &str, window: &LinuxWindow) -> bool {
        self.target_generation == generation && same_window_placement(&self.window, window)
    }
}

#[derive(Clone)]
struct ScreenFrameFence {
    frame_id: String,
    target_generation: String,
    width: u32,
    height: u32,
}

#[derive(Clone)]
enum FrameFence {
    Window(WindowFrameFence),
    Screen(ScreenFrameFence),
}

impl FrameFence {
    fn same_geometry(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Window(left), Self::Window(right)) => {
                left.target_generation == right.target_generation
                    && same_window_placement(&left.window, &right.window)
                    && left.width == right.width
                    && left.height == right.height
            }
            (Self::Screen(left), Self::Screen(right)) => {
                left.target_generation == right.target_generation
                    && left.width == right.width
                    && left.height == right.height
            }
            _ => false,
        }
    }
    fn window(&self) -> Option<&WindowFrameFence> {
        match self {
            Self::Window(frame) => Some(frame),
            Self::Screen(_) => None,
        }
    }
    fn screen(&self) -> Option<&ScreenFrameFence> {
        match self {
            Self::Screen(frame) => Some(frame),
            Self::Window(_) => None,
        }
    }
}

/// Linux semantic adapter over the modern AT-SPI cache and typed interfaces.
/// All object handles remain private; observations contain only short refs.
/// Without an AT-SPI bus (for example an Xvfb virtual desktop on a headless
/// host) it still sees and drives the screen with pixel input.
pub(crate) struct AtspiComputerAdapter {
    /// `None` when the session has no reachable AT-SPI bus.
    connection: Option<AccessibilityConnection>,
    /// Why `connection` is `None`.
    accessibility_unavailable: Option<String>,
    incarnation: Uuid,
    sequence: AtomicU64,
    frame_sequence: AtomicU64,
    latest: RwLock<BTreeMap<String, StoredObservation>>,
    window_input_fences: RwLock<WindowInputFences<WindowFocusFence>>,
    target_locators: RwLock<BTreeMap<String, TargetLocator>>,
    desktop: Option<LinuxDesktop>,
    /// GNOME Wayland whole-screen control; X11 window control is then absent.
    gnome: Option<Arc<GnomeScreen>>,
    /// Why no screen backend is available, when neither is.
    screen_unavailable: Option<String>,
    application_launcher: Option<LinuxApplicationLauncher>,
    clipboard: Option<NativeClipboardController>,
    captured_frames: RwLock<CapturedFrames<FrameFence>>,
    input_seat: Mutex<()>,
    semantic_generation: Arc<AtomicU64>,
    application_snapshots: RwLock<BTreeMap<String, CachedApplicationSnapshot>>,
    semantic_event_cache: Arc<AtomicBool>,
    /// Applications whose dormant tree this adapter already tried to wake.
    activated_applications: Mutex<BTreeSet<String>>,
}

impl AtspiComputerAdapter {
    pub(crate) async fn open() -> NativeAdapterResult<Self> {
        // Toolkits only register with AT-SPI while the session reports
        // accessibility as enabled. This is the IsEnabled flag alone; the
        // screen-reader flag stays untouched so no screen reader starts.
        let _ = tokio::time::timeout(
            CACHE_TIMEOUT,
            atspi::connection::set_session_accessibility(true),
        )
        .await;
        let accessibility = tokio::time::timeout(CACHE_TIMEOUT, AccessibilityConnection::new())
            .await
            .map_err(|_| "Linux AT-SPI accessibility bus connection timed out".to_string())
            .and_then(|connection| {
                connection.map_err(|error| {
                    format!("Linux AT-SPI accessibility bus is unavailable: {error}")
                })
            });
        let (desktop, gnome, screen_unavailable) = match linux_gnome::detect().await {
            WaylandScreen::NotWayland => match LinuxDesktop::open_default() {
                Ok(desktop) => (Some(desktop), None, None),
                Err(reason) => (None, None, Some(reason)),
            },
            WaylandScreen::Gnome(screen) => (None, Some(screen), None),
            WaylandScreen::Unsupported(reason) => (None, None, Some(reason)),
        };
        // The screen is an independent control plane: without AT-SPI the
        // adapter still captures and drives it, and only fails when neither
        // semantic nor screen control is reachable.
        let (connection, accessibility_unavailable) = match accessibility {
            Ok(connection) => (Some(connection), None),
            Err(reason) if desktop.is_some() || gnome.is_some() => (None, Some(reason)),
            Err(reason) => return Err(NativeAdapterError::unavailable(reason, true)),
        };
        let semantic_generation = Arc::new(AtomicU64::new(0));
        let semantic_event_cache = Arc::new(AtomicBool::new(match &connection {
            Some(connection) => register_semantic_events(connection).await,
            None => false,
        }));
        if let Some(event_connection) = connection
            .as_ref()
            .filter(|_| semantic_event_cache.load(Ordering::Acquire))
            .cloned()
        {
            let event_generation = Arc::clone(&semantic_generation);
            let event_cache_enabled = Arc::clone(&semantic_event_cache);
            tokio::spawn(async move {
                let events = event_connection.event_stream();
                futures::pin_mut!(events);
                while events.next().await.is_some() {
                    event_generation.fetch_add(1, Ordering::AcqRel);
                }
                event_cache_enabled.store(false, Ordering::Release);
                event_generation.fetch_add(1, Ordering::AcqRel);
            });
        }
        Ok(Self {
            connection,
            accessibility_unavailable,
            incarnation: Uuid::new_v4(),
            sequence: AtomicU64::new(0),
            frame_sequence: AtomicU64::new(0),
            latest: RwLock::new(BTreeMap::new()),
            window_input_fences: RwLock::new(WindowInputFences::new()),
            target_locators: RwLock::new(BTreeMap::new()),
            desktop,
            gnome,
            screen_unavailable,
            application_launcher: LinuxApplicationLauncher::discover(),
            clipboard: NativeClipboardController::open().ok(),
            captured_frames: RwLock::new(CapturedFrames::new()),
            input_seat: Mutex::new(()),
            semantic_generation,
            application_snapshots: RwLock::new(BTreeMap::new()),
            semantic_event_cache,
            activated_applications: Mutex::new(BTreeSet::new()),
        })
    }

    /// The AT-SPI connection, or why semantic access is unavailable.
    fn accessibility(&self) -> NativeAdapterResult<&AccessibilityConnection> {
        self.connection.as_ref().ok_or_else(|| {
            NativeAdapterError::unavailable(
                self.accessibility_unavailable
                    .clone()
                    .unwrap_or_else(|| "Linux AT-SPI accessibility is unavailable".to_string()),
                true,
            )
        })
    }

    fn screen_device(&self) -> NativeAdapterResult<ScreenDevice<'_>> {
        if let Some(screen) = &self.gnome {
            return Ok(ScreenDevice::Gnome(screen));
        }
        self.desktop.as_ref().map(ScreenDevice::X11).ok_or_else(|| {
            NativeAdapterError::unavailable(
                format!(
                    "this Linux desktop cannot be seen or controlled: {}",
                    self.screen_unavailable
                        .as_deref()
                        .unwrap_or("no graphical display is reachable")
                ),
                true,
            )
        })
    }

    fn window_control_unavailable(&self, what: &str) -> NativeAdapterError {
        if self.gnome.is_some() {
            NativeAdapterError::unsupported(format!(
                "Linux {what} is not available on GNOME Wayland; use the screen target for pointer, keyboard and screenshots, and semantic actions for windows"
            ))
        } else {
            NativeAdapterError::unavailable(format!("Linux X11 {what} is unavailable"), true)
        }
    }

    fn screen_target(&self) -> Option<NativeTarget> {
        let display = self.screen_device().ok()?.probe()?;
        let key = format!("{}\0{}\0{}", display.id, display.width, display.height);
        Some(NativeTarget {
            id: format!("screen:{}", stable_digest(&display.id)),
            target_generation: format!("g_{}", stable_digest(&key)),
            kind: NativeTargetKind::Screen,
            application_id: None,
            process_id: None,
            title: format!("Linux desktop {}", display.id),
            bounds: Some(NativeRect {
                x: 0.0,
                y: 0.0,
                width: f64::from(display.width),
                height: f64::from(display.height),
            }),
            focused: true,
        })
    }

    async fn screen_observation(&self, target: NativeTarget) -> NativeObservation {
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let frame_id = self
            .captured_frames
            .read()
            .await
            .latest(&target.id)
            .and_then(FrameFence::screen)
            .map(|frame| frame.frame_id.clone());
        NativeObservation {
            observation_id: format!("o_{}_{}", self.incarnation.simple(), sequence),
            target,
            frame_id,
            roots: Vec::new(),
            node_count: 0,
            focused_ref: None,
            changed_regions: Vec::new(),
        }
    }

    async fn validate_screen(
        &self,
        command: &NativeActionCommand,
        target: &NativeTarget,
    ) -> NativeAdapterResult<()> {
        if target.target_generation != command.expected_target_generation {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "Linux X11 display geometry changed",
                true,
            ));
        }
        match &command.action {
            NativeAction::Pointer {
                frame_id,
                x,
                y,
                end_x,
                end_y,
                ..
            } => {
                let frames = self.captured_frames.read().await;
                let frame = frames
                    .get_for_action(
                        &command.target_id,
                        frame_id,
                        &command.action,
                        FrameFence::same_geometry,
                    )
                    .and_then(FrameFence::screen)
                    .ok_or_else(|| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::FrameStale,
                            "Linux pointer coordinates target a stale captured frame",
                            true,
                        )
                    })?;
                if command.expected_frame_id.as_deref() != Some(frame_id)
                    || frame.frame_id != *frame_id
                    || frame.target_generation != target.target_generation
                {
                    return Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::FrameStale,
                        "Linux pointer coordinates target a stale captured frame",
                        true,
                    ));
                }
                validate_screen_frame_point(*x, *y, frame.width, frame.height)?;
                match (end_x, end_y) {
                    (Some(end_x), Some(end_y)) => {
                        validate_screen_frame_point(*end_x, *end_y, frame.width, frame.height)?;
                    }
                    (None, None) => {}
                    _ => {
                        return Err(NativeAdapterError::definite(
                            NativeAdapterErrorCode::InvalidAction,
                            "pointer end coordinates must be supplied together",
                            false,
                        ));
                    }
                }
            }
            NativeAction::Keyboard { action, value } => {
                if *action == NativeKeyboardAction::Press {
                    validate_linux_named_key_chord(value)
                        .map_err(|error| invalid_action(error.to_string()))?;
                }
            }
            NativeAction::Clipboard { operation, text } => {
                validate_clipboard_payload(*operation, text.as_deref())?;
                if self.clipboard.is_none() {
                    return Err(NativeAdapterError::unsupported(
                        "native text clipboard is unavailable on this Linux graphical seat",
                    ));
                }
            }
            NativeAction::Launch { application_id } => {
                validate_linux_application_id(application_id)?;
                if self.application_launcher.is_none() {
                    return Err(NativeAdapterError::unsupported(
                        "Linux application launcher is unavailable on this graphical seat",
                    ));
                }
            }
            NativeAction::Semantic { .. } | NativeAction::Focus { .. } => {
                return Err(NativeAdapterError::unsupported(
                    "semantic/focus actions cannot target the X11 screen",
                ));
            }
        }
        Ok(())
    }

    async fn dispatch_screen_action(
        &self,
        command: &NativeActionCommand,
        target: &NativeTarget,
        frame: Option<&ScreenFrameFence>,
    ) -> NativeAdapterResult<()> {
        let desktop = self.screen_device()?;
        let inputs = screen_inputs(&command.action, target, frame)?;
        for (index, input) in inputs.into_iter().enumerate() {
            desktop
                .inject(&input)
                .await
                .map_err(|error| screen_input_error(error, index == 0))?;
        }
        Ok(())
    }
}

#[async_trait]
impl ComputerAdapter for AtspiComputerAdapter {
    fn capabilities(&self) -> NativeCapabilities {
        let desktop = self.desktop.is_some() || self.gnome.is_some();
        // App and window targets come from AT-SPI; without it only the
        // whole screen is a target.
        let semantic = self.connection.is_some();
        NativeCapabilities {
            semantic_observation: semantic,
            app_discovery: semantic,
            app_launch: desktop && self.application_launcher.is_some(),
            window_capture: semantic
                && self
                    .desktop
                    .as_ref()
                    .is_some_and(LinuxDesktop::supports_window_capture),
            screen_capture: desktop,
            semantic_actions: semantic,
            pointer_input: desktop,
            pointer_click_continuation: desktop,
            keyboard_input: desktop,
            clipboard: self.clipboard.is_some(),
            background_actions: semantic,
            parallel_apps: semantic,
        }
    }

    async fn targets(&self) -> NativeAdapterResult<Vec<NativeTarget>> {
        // The X11 screen is an independent, always useful control plane. A
        // transient AT-SPI discovery failure must degrade to pixel control,
        // never remove the desktop or turn UI polling into a 500 loop.
        let mut targets = Vec::new();
        if let Ok(items) = self.cache_items().await {
            if let Ok(records) = self.target_records(&items).await {
                let _ = self.replace_target_locators(&records, &items).await;
                targets.extend(records.into_iter().map(|record| record.target));
            }
        }
        if let Some(screen) = self.screen_target() {
            targets.push(screen);
        }
        Ok(targets)
    }

    async fn observe(&self, target_id: &str) -> NativeAdapterResult<NativeObservation> {
        let admission = ObservationAdmission {
            sequence: self.sequence.fetch_add(1, Ordering::Relaxed) + 1,
            started_at: Instant::now(),
        };
        if let Some(screen) = self.screen_target() {
            if screen.id == target_id {
                return Ok(self.screen_observation(screen).await);
            }
        }
        let (target, items) = self.load_target(target_id).await?;
        self.observe_target(target, items, admission).await
    }

    async fn capture(&self, target_id: &str) -> NativeAdapterResult<NativeCapturedFrame> {
        if let Some(target) = self.screen_target() {
            if target.id == target_id {
                let desktop = self.screen_device()?;
                let captured = desktop.capture().await.map_err(|error| {
                    NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("capture Linux screen: {error}"),
                        true,
                    )
                })?;
                let sequence = self.frame_sequence.fetch_add(1, Ordering::Relaxed) + 1;
                let frame_id = format!("f_{}_{}", self.incarnation.simple(), sequence);
                self.captured_frames.write().await.insert(
                    target.id.clone(),
                    frame_id.clone(),
                    FrameFence::Screen(ScreenFrameFence {
                        frame_id: frame_id.clone(),
                        target_generation: target.target_generation.clone(),
                        width: captured.width,
                        height: captured.height,
                    }),
                );
                return Ok(NativeCapturedFrame {
                    frame_id,
                    target_id: target.id,
                    target_generation: target.target_generation,
                    width: captured.width,
                    height: captured.height,
                    mime_type: "image/png".to_string(),
                    sha256: hex::encode(Sha256::digest(&captured.png)),
                    bytes: captured.png,
                });
            }
        }
        let (record, _) = self.load_target(target_id).await?;
        self.capture_window_target(record).await
    }

    async fn capture_still(
        &self,
        target_id: &str,
        options: crate::NativeCaptureOptions,
    ) -> NativeAdapterResult<NativeCapturedFrame> {
        // Linux captures each frame independently; no live-stream resource is required.
        self.capture_stream(target_id, options).await
    }

    async fn capture_stream(
        &self,
        target_id: &str,
        options: crate::NativeCaptureOptions,
    ) -> NativeAdapterResult<NativeCapturedFrame> {
        if let Some(target) = self.screen_target() {
            if target.id == target_id {
                let desktop = self.screen_device()?;
                let captured = desktop.capture_rgba().await.map_err(|error| {
                    NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("capture Linux live screen: {error}"),
                        true,
                    )
                })?;
                let (width, height, mime_type, bytes) = encode_live_frame(&captured, options)?;
                let sequence = self.frame_sequence.fetch_add(1, Ordering::Relaxed) + 1;
                let frame_id = format!("f_{}_{}", self.incarnation.simple(), sequence);
                self.captured_frames.write().await.insert(
                    target.id.clone(),
                    frame_id.clone(),
                    FrameFence::Screen(ScreenFrameFence {
                        frame_id: frame_id.clone(),
                        target_generation: target.target_generation.clone(),
                        width,
                        height,
                    }),
                );
                return Ok(NativeCapturedFrame {
                    frame_id,
                    target_id: target.id,
                    target_generation: target.target_generation,
                    width,
                    height,
                    mime_type: mime_type.to_string(),
                    sha256: hex::encode(Sha256::digest(&bytes)),
                    bytes,
                });
            }
        }
        let (record, _) = self.load_target(target_id).await?;
        self.capture_window_live_target(record, options).await
    }

    async fn clipboard(&self) -> NativeAdapterResult<NativeClipboard> {
        self.clipboard
            .as_ref()
            .ok_or_else(|| {
                NativeAdapterError::unsupported(
                    "native text clipboard is unavailable on this Linux graphical seat",
                )
            })?
            .read()
            .await
    }

    #[allow(clippy::too_many_lines)] // one route per action kind, checked in dispatch order
    async fn validate(&self, command: &NativeActionCommand) -> NativeAdapterResult<()> {
        command.validate_click_identity().map_err(invalid_action)?;
        if let Some(text) = restoring_paste_text(&command.action) {
            return self.validate_restoring_paste(command, text).await;
        }
        if let Some(screen) = self.screen_target() {
            if screen.id == command.target_id {
                return self.validate_screen(command, &screen).await;
            }
        }
        if matches!(command.action, NativeAction::Pointer { .. }) {
            self.validate_window_pointer(command).await?;
            return Ok(());
        }
        if let NativeAction::Keyboard { action, value } = &command.action {
            if *action == NativeKeyboardAction::Press {
                validate_linux_named_key_chord(value)
                    .map_err(|error| invalid_action(error.to_string()))?;
            }
            self.window_keyboard_fence(command).await?;
            return Ok(());
        }
        if let NativeAction::Clipboard { operation, text } = &command.action {
            validate_clipboard_payload(*operation, text.as_deref())?;
            if matches!(
                operation,
                NativeClipboardAction::Copy | NativeClipboardAction::Paste
            ) {
                if self.clipboard.is_none() {
                    return Err(NativeAdapterError::unsupported(
                        "native text clipboard is unavailable on this Linux graphical seat",
                    ));
                }
                self.window_keyboard_fence(command).await?;
                return Ok(());
            }
        }
        let latest = self.latest.read().await;
        let stored = latest.get(&command.target_id).ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::ObservationStale,
                "native target has not been observed in this adapter incarnation",
                true,
            )
        })?;
        if stored.target_generation != command.expected_target_generation {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "AT-SPI target generation changed",
                true,
            ));
        }
        match &command.action {
            NativeAction::Semantic { locator, .. } => {
                if matches!(locator, NativeLocator::Ref { .. })
                    && command.expected_observation_id.as_deref()
                        != Some(stored.snapshot.observation_id())
                {
                    return Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::ObservationStale,
                        "semantic ref belongs to a stale AT-SPI observation",
                        true,
                    ));
                }
                let _ = stored.snapshot.resolve(locator)?;
            }
            NativeAction::Pointer { .. } => unreachable!("window pointer validation runs first"),
            NativeAction::Keyboard { .. } => unreachable!("window keyboard validation runs first"),
            NativeAction::Clipboard { operation, text } => {
                validate_clipboard_payload(*operation, text.as_deref())?;
                if self.clipboard.is_none() {
                    return Err(NativeAdapterError::unsupported(
                        "native text clipboard is unavailable on this Linux graphical seat",
                    ));
                }
            }
            NativeAction::Focus { target_id } => {
                if target_id != &command.target_id {
                    return Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::InvalidAction,
                        "focus action target must equal the command target",
                        false,
                    ));
                }
                if stored.target_kind == NativeTargetKind::Window
                    && command
                        .expected_observation_id
                        .as_deref()
                        .is_some_and(|id| id != stored.snapshot.observation_id())
                {
                    return Err(NativeAdapterError::definite(
                        NativeAdapterErrorCode::ObservationStale,
                        "window focus belongs to a stale AT-SPI observation",
                        true,
                    ));
                }
            }
            NativeAction::Launch { .. } => {
                return Err(NativeAdapterError::unsupported(
                    "Linux application launch must target the exact X11 screen",
                ));
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_lines)]
    async fn dispatch(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        // Only input and explicit activation contend for the physical seat.
        // Background AT-SPI mutations stay independent while revoking causal
        // click authority below. Each dispatch path revalidates its live target.
        let _seat = if physical_seat_mutation(&command.action) {
            Some(self.input_seat.lock().await)
        } else {
            None
        };
        let is_pointer = matches!(command.action, NativeAction::Pointer { .. });
        let result = if is_pointer {
            self.dispatch_on_seat(command).await
        } else {
            Box::pin(dispatch_with_mutation_invalidation(
                &self.captured_frames,
                command.operation_id.as_deref(),
                self.dispatch_on_seat(command),
            ))
            .await
        };
        if is_pointer && result.is_err() {
            self.captured_frames.write().await.clear();
        }
        result
    }
}

impl AtspiComputerAdapter {
    #[allow(clippy::too_many_lines)]
    async fn dispatch_on_seat(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        command.validate_click_identity().map_err(invalid_action)?;
        // Do not wait for the accessibility bus to deliver our own mutation
        // event before the settlement observation. External mutations are
        // invalidated by the registered AT-SPI event stream above.
        self.invalidate_semantic_cache();
        if let Some(text) = restoring_paste_text(&command.action) {
            return self.dispatch_restoring_paste(command, text).await;
        }
        if let Some(result) = self.dispatch_clipboard_storage(command).await {
            return result;
        }
        if let Some(screen) = self.screen_target() {
            if screen.id == command.target_id {
                self.validate_screen(command, &screen).await?;
                let frame = self
                    .captured_frames
                    .read()
                    .await
                    .get_for_action(
                        &command.target_id,
                        command.expected_frame_id.as_deref().unwrap_or(""),
                        &command.action,
                        FrameFence::same_geometry,
                    )
                    .and_then(FrameFence::screen)
                    .cloned();
                dispatch_with_frame_invalidation(
                    &self.captured_frames,
                    Some(command),
                    FrameFence::same_geometry,
                    async {
                        if let NativeAction::Launch { application_id } = &command.action {
                            self.application_launcher
                                .as_ref()
                                .ok_or_else(|| {
                                    NativeAdapterError::unsupported(
                            "Linux application launcher is unavailable on this graphical seat",
                        )
                                })?
                                .launch(application_id)
                                .await?;
                        } else {
                            self.dispatch_screen_action(command, &screen, frame.as_ref())
                                .await?;
                        }
                        Ok::<(), NativeAdapterError>(())
                    },
                )
                .await?;
                return Ok(Some(self.screen_observation(screen).await));
            }
        }
        if matches!(command.action, NativeAction::Pointer { .. }) {
            return self.dispatch_window_pointer(command).await;
        }
        if matches!(
            command.action,
            NativeAction::Keyboard { .. }
                | NativeAction::Clipboard {
                    operation: NativeClipboardAction::Copy | NativeClipboardAction::Paste,
                    ..
                }
        ) {
            return self.dispatch_window_keyboard(command).await;
        }
        self.validate(command).await?;
        let (record, semantic, before_roots, expected_focus_key, window_focus) = {
            let latest = self.latest.read().await;
            let stored = latest.get(&command.target_id).ok_or_else(|| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::ObservationStale,
                    "AT-SPI observation expired before dispatch",
                    true,
                )
            })?;
            match &command.action {
                NativeAction::Semantic {
                    locator,
                    action,
                    value,
                } => {
                    let key = stored.snapshot.resolve(locator)?;
                    let record = stored.objects.get(key).cloned().ok_or_else(|| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::ObservationStale,
                            "AT-SPI object disappeared from its observation",
                            true,
                        )
                    })?;
                    (
                        record,
                        Some((*action, value.clone())),
                        stored.snapshot.roots().to_vec(),
                        (*action == NativeSemanticAction::Focus).then(|| key.to_string()),
                        if *action == NativeSemanticAction::Focus {
                            observed_window_focus(
                                stored,
                                key,
                                command.expected_observation_id.as_deref(),
                            )?
                        } else {
                            None
                        },
                    )
                }
                NativeAction::Focus { .. } => {
                    let root = stored.snapshot.roots().first().ok_or_else(|| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::TargetNotFound,
                            "AT-SPI target has no accessible root",
                            true,
                        )
                    })?;
                    let key = stored.snapshot.resolve(&NativeLocator::Ref {
                        r#ref: root.r#ref.clone(),
                    })?;
                    let record = stored.objects.get(key).cloned().ok_or_else(|| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::ObservationStale,
                            "AT-SPI target root disappeared",
                            true,
                        )
                    })?;
                    (
                        record,
                        Some((NativeSemanticAction::Focus, None)),
                        stored.snapshot.roots().to_vec(),
                        Some(key.to_string()),
                        observed_window_focus(
                            stored,
                            key,
                            command.expected_observation_id.as_deref(),
                        )?,
                    )
                }
                NativeAction::Pointer { .. }
                | NativeAction::Keyboard { .. }
                | NativeAction::Clipboard { .. }
                | NativeAction::Launch { .. } => {
                    return Err(NativeAdapterError::unsupported(
                        "native action is unavailable in the AT-SPI adapter",
                    ));
                }
            }
        };
        if let Some(window_focus) = window_focus {
            return self.activate_observed_window(command, window_focus).await;
        }
        if let Some((action, value)) = semantic {
            if action == NativeSemanticAction::Focus {
                let locator = self
                    .target_locators
                    .read()
                    .await
                    .get(&command.target_id)
                    .cloned();
                if let Some(window) = locator.and_then(|locator| locator.record.x11_window) {
                    let desktop = self
                        .desktop
                        .as_ref()
                        .ok_or_else(|| self.window_control_unavailable("window focus"))?;
                    desktop
                        .focus_window(window.id, window.bounds)
                        .await
                        .map_err(|error| match error {
                            PlatformError::NotFound(message) => NativeAdapterError::definite(
                                NativeAdapterErrorCode::TargetStale,
                                format!("X11 window changed immediately before focus: {message}"),
                                true,
                            ),
                            error => NativeAdapterError::definite(
                                NativeAdapterErrorCode::DriverFailed,
                                format!("focus correlated Linux X11 window: {error}"),
                                true,
                            ),
                        })?;
                }
            }
            self.perform_semantic(&record, action, value.as_ref())
                .await?;
        }
        self.captured_frames.write().await.clear();
        if let Some(expected_focus_key) = expected_focus_key {
            return Ok(Some(
                self.observe_after_focus(&command.target_id, &expected_focus_key)
                    .await?,
            ));
        }
        Ok(self
            .observe_after_mutation(&command.target_id, &before_roots)
            .await
            .ok())
    }
}

/// `LinuxDesktop::inject` resolves one whole input before its first XTEST
/// event, so an unsupported refusal (such as a glyph no keycode can carry)
/// of the first input emitted nothing and is a definite failure. Any other
/// failure, or one after an earlier input, may follow delivered events.
fn screen_input_error(error: PlatformError, first_input: bool) -> NativeAdapterError {
    match error {
        PlatformError::Unsupported(message) if first_input => {
            NativeAdapterError::unsupported(message)
        }
        error => NativeAdapterError::outcome_unknown(format!(
            "Linux input delivery could not be confirmed: {error}"
        )),
    }
}

/// The whole-screen backend: X11 (a real display, Xvfb or another X server) or
/// GNOME on Wayland through Mutter.
enum ScreenDevice<'a> {
    X11(&'a LinuxDesktop),
    Gnome(&'a GnomeScreen),
}

impl ScreenDevice<'_> {
    fn probe(&self) -> Option<v1::Display> {
        match self {
            Self::X11(desktop) => desktop.probe(),
            Self::Gnome(screen) => screen.probe(),
        }
    }

    async fn capture(&self) -> Result<CapturedFrame, PlatformError> {
        match self {
            Self::X11(desktop) => desktop.capture().await,
            Self::Gnome(screen) => screen.capture().await,
        }
    }

    async fn capture_rgba(&self) -> Result<LinuxRgbaFrame, PlatformError> {
        match self {
            Self::X11(desktop) => desktop.capture_rgba().await,
            Self::Gnome(screen) => screen.capture_rgba().await,
        }
    }

    async fn inject(&self, input: &v1::DesktopInput) -> Result<(), PlatformError> {
        match self {
            Self::X11(desktop) => desktop.inject(input).await,
            Self::Gnome(screen) => screen.inject(input).await,
        }
    }
}

fn physical_seat_mutation(action: &NativeAction) -> bool {
    matches!(
        action,
        NativeAction::Pointer { .. }
            | NativeAction::Keyboard { .. }
            | NativeAction::Focus { .. }
            | NativeAction::Launch { .. }
            | NativeAction::Semantic {
                action: NativeSemanticAction::Focus,
                ..
            }
            | NativeAction::Clipboard {
                operation: NativeClipboardAction::Copy | NativeClipboardAction::Paste,
                ..
            }
    )
}

fn encode_live_frame(
    frame: &LinuxRgbaFrame,
    options: crate::NativeCaptureOptions,
) -> NativeAdapterResult<(u32, u32, &'static str, Vec<u8>)> {
    let (rgba, width, height) = fit_live_rgba(frame, options)?;
    if options.format == crate::NativeFrameFormat::Png {
        let mut png = Vec::new();
        PngEncoder::new(&mut png)
            .write_image(&rgba, width, height, ExtendedColorType::Rgba8)
            .map_err(|error| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::DriverFailed,
                    format!("encode Linux live frame: {error}"),
                    true,
                )
            })?;
        return Ok((width, height, "image/png", png));
    }
    let mut rgb = Vec::with_capacity(rgba.len() / 4 * 3);
    for pixel in rgba.chunks_exact(4) {
        rgb.extend_from_slice(&pixel[..3]);
    }
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, options.quality)
        .write_image(&rgb, width, height, ExtendedColorType::Rgb8)
        .map_err(|error| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                format!("encode Linux live frame: {error}"),
                true,
            )
        })?;
    Ok((width, height, "image/jpeg", jpeg))
}

fn fit_live_rgba(
    frame: &LinuxRgbaFrame,
    options: crate::NativeCaptureOptions,
) -> NativeAdapterResult<(Vec<u8>, u32, u32)> {
    let Some((output_width, output_height)) = crate::model::fit_frame_dimensions(
        frame.width,
        frame.height,
        options.max_width,
        options.max_height,
    ) else {
        return Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::DriverFailed,
            "Linux capture dimensions are invalid",
            true,
        ));
    };
    if (output_width, output_height) == (frame.width, frame.height) {
        return Ok((frame.rgba.clone(), frame.width, frame.height));
    }
    let source =
        RgbaImage::from_raw(frame.width, frame.height, frame.rgba.clone()).ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "Linux capture RGBA dimensions are inconsistent",
                true,
            )
        })?;
    let resized =
        image::imageops::resize(&source, output_width, output_height, FilterType::Triangle);
    Ok((resized.into_raw(), output_width, output_height))
}

const fn target_kind_rank(kind: NativeTargetKind) -> u8 {
    match kind {
        NativeTargetKind::App => 0,
        NativeTargetKind::Window => 1,
        NativeTargetKind::Screen => 2,
    }
}

const fn target_kind_prefix(kind: NativeTargetKind) -> &'static str {
    match kind {
        NativeTargetKind::App => "app",
        NativeTargetKind::Window => "window",
        NativeTargetKind::Screen => "screen",
    }
}

fn validate_local_point(x: f64, y: f64, width: u32, height: u32) -> NativeAdapterResult<()> {
    if !x.is_finite()
        || !y.is_finite()
        || x < 0.0
        || y < 0.0
        || x >= f64::from(width)
        || y >= f64::from(height)
    {
        return Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::InvalidAction,
            "pointer coordinates are outside the captured X11 window",
            false,
        ));
    }
    Ok(())
}

fn validate_screen_frame_point(x: f64, y: f64, width: u32, height: u32) -> NativeAdapterResult<()> {
    if !x.is_finite()
        || !y.is_finite()
        || x < 0.0
        || y < 0.0
        || x >= f64::from(width)
        || y >= f64::from(height)
    {
        return Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::InvalidAction,
            "pointer coordinates are outside the captured X11 screen frame",
            false,
        ));
    }
    Ok(())
}

fn screen_inputs(
    action: &NativeAction,
    target: &NativeTarget,
    frame: Option<&ScreenFrameFence>,
) -> NativeAdapterResult<Vec<v1::DesktopInput>> {
    if let NativeAction::Pointer { frame_id, .. } = action {
        let frame = frame
            .filter(|frame| frame.frame_id == *frame_id)
            .ok_or_else(|| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::FrameStale,
                    "Linux pointer coordinates target a stale captured frame",
                    true,
                )
            })?;
        let bounds = target.bounds.ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::DriverFailed,
                "Linux X11 screen has no geometry",
                true,
            )
        })?;
        return pixel_inputs(
            action,
            bounds.x,
            bounds.y,
            bounds.width / f64::from(frame.width),
            bounds.height / f64::from(frame.height),
        );
    }
    pixel_inputs(action, 0.0, 0.0, 1.0, 1.0)
}

fn pixel_inputs(
    action: &NativeAction,
    offset_x: f64,
    offset_y: f64,
    scale_x: f64,
    scale_y: f64,
) -> NativeAdapterResult<Vec<v1::DesktopInput>> {
    match action {
        NativeAction::Pointer { .. } => {
            crate::linux_pointer::project_pointer(action, offset_x, offset_y, scale_x, scale_y)
        }
        NativeAction::Keyboard { action, value } => Ok(vec![desktop_input(
            v1::desktop_input::Event::Key(v1::KeyEvent {
                key: value.clone(),
                is_text: *action == NativeKeyboardAction::Type,
                action: v1::KeyAction::Press as i32,
            }),
        )]),
        NativeAction::Clipboard { operation, text } => {
            validate_clipboard_payload(*operation, text.as_deref())?;
            let key = match operation {
                NativeClipboardAction::Copy => "Control+c",
                NativeClipboardAction::Paste => "Control+v",
                NativeClipboardAction::Write | NativeClipboardAction::Clear => {
                    return Err(NativeAdapterError::unsupported(
                        "clipboard storage mutations are not X11 key input",
                    ));
                }
            };
            Ok(vec![desktop_input(v1::desktop_input::Event::Key(
                v1::KeyEvent {
                    key: key.to_string(),
                    is_text: false,
                    action: v1::KeyAction::Press as i32,
                },
            ))])
        }
        NativeAction::Semantic { .. }
        | NativeAction::Focus { .. }
        | NativeAction::Launch { .. } => Err(NativeAdapterError::unsupported(
            "action is not an X11 screen input",
        )),
    }
}

fn desktop_input(event: v1::desktop_input::Event) -> v1::DesktopInput {
    v1::DesktopInput {
        channel_id: String::new(),
        event: Some(event),
    }
}

fn invalid_action(message: impl Into<String>) -> NativeAdapterError {
    NativeAdapterError::definite(NativeAdapterErrorCode::InvalidAction, message, false)
}

fn stable_digest(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    hex::encode(&digest[..12])
}

fn first_nonempty(values: &[&str]) -> Option<String> {
    values
        .iter()
        .find(|value| !value.trim().is_empty())
        .map(|value| (*value).to_string())
}

async fn timed<T, E>(future: impl Future<Output = Result<T, E>>) -> Result<T, E>
where
    E: From<atspi::zbus::Error>,
{
    match tokio::time::timeout(NATIVE_CALL_TIMEOUT, future).await {
        Ok(result) => result,
        Err(_) => Err(atspi::zbus::Error::Failure(
            "native accessibility call timed out".to_string(),
        )
        .into()),
    }
}

fn driver_error(context: &str, error: impl std::fmt::Display) -> NativeAdapterError {
    NativeAdapterError::definite(
        NativeAdapterErrorCode::DriverFailed,
        format!("{context}: {error}"),
        true,
    )
}

fn ambiguous(context: &str, error: impl std::fmt::Display) -> NativeAdapterError {
    NativeAdapterError::outcome_unknown(format!(
        "{context} outcome could not be confirmed: {error}"
    ))
}

#[cfg(test)]
mod action_tests;

#[cfg(test)]
mod live_tests;
