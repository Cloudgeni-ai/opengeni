//! Matching accessibility windows to X11 windows, focusing them, capturing them and sending them input.

use crate::captured_frames::dispatch_with_frame_invalidation;
use crate::{
    ComputerAdapter, NativeAction, NativeActionCommand, NativeAdapterError, NativeAdapterErrorCode,
    NativeAdapterResult, NativeCapturedFrame, NativeObservation, NativeRect, NativeTarget,
    NativeTargetKind,
};
use atspi::{Role, State};
use opengeni_agent_platform::{LinuxWindow, LinuxWindowRect, PlatformError};
use sha2::{Digest as _, Sha256};
use std::future::Future;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use super::tree::object_key;
use super::{
    driver_error, encode_live_frame, pixel_inputs, timed, validate_local_point,
    AtspiComputerAdapter, FrameFence, ObservationAdmission, StoredObservation, TargetRecord,
    WindowFocusFence, WindowFrameFence,
};

pub(super) const WINDOW_CAPTURE_RESIZE_ERROR: &str = "X11 window resized during capture";

pub(super) const WINDOW_CAPTURE_RETRY_DELAYS: [Duration; 4] = [
    Duration::ZERO,
    Duration::from_millis(16),
    Duration::from_millis(32),
    Duration::from_millis(64),
];

pub(super) async fn retry_window_capture<T, F, Fut>(mut capture: F) -> NativeAdapterResult<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = NativeAdapterResult<T>>,
{
    for (index, delay) in WINDOW_CAPTURE_RETRY_DELAYS.into_iter().enumerate() {
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        match capture().await {
            Err(error)
                if index + 1 < WINDOW_CAPTURE_RETRY_DELAYS.len()
                    && error.code == NativeAdapterErrorCode::FrameStale
                    && error.message.starts_with(WINDOW_CAPTURE_RESIZE_ERROR) =>
            {
                // No frame fence was stored. Recapture after a bounded settle
                // instead of forcing the caller to rediscover the window.
            }
            result => return result,
        }
    }
    unreachable!("the final capture attempt returns its result")
}

impl AtspiComputerAdapter {
    pub(super) async fn revalidate_window_focus(
        &self,
        fence: &WindowFocusFence,
    ) -> NativeAdapterResult<()> {
        let window = fence.target.x11_window.as_ref().ok_or_else(|| {
            NativeAdapterError::unsupported("observed window has no exact X11 client identity")
        })?;
        if fence.target.target.process_id.is_none()
            || fence.target.target.process_id != window.process_id
        {
            return Err(NativeAdapterError::unsupported(
                "window activation requires matching accessibility and X11 process identity",
            ));
        }
        if object_key(&fence.root.object)? != fence.target.key || fence.application_root.is_null() {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "observed window accessibility identity changed",
                false,
            ));
        }
        // Re-read this same semantic object on the original accessibility bus.
        // Never rediscover another frame/window to stand in for the observation.
        let proxy = self.accessible_proxy(&fence.root.object).await?;
        let (role, parent, index, states) = futures::join!(
            timed(proxy.get_role()),
            timed(proxy.parent()),
            timed(proxy.get_index_in_parent()),
            timed(proxy.get_state())
        );
        let role = role.map_err(|error| driver_error("read exact focus window role", error))?;
        let parent =
            parent.map_err(|error| driver_error("read exact focus window parent", error))?;
        let index = index.map_err(|error| driver_error("read exact focus window index", error))?;
        let states =
            states.map_err(|error| driver_error("read exact focus window state", error))?;
        let process_id = self.process_id(&fence.root.object).await;
        let bounds = self
            .component_bounds(&fence.root.object, fence.root.interfaces)
            .await;
        let identifier = self.accessible_identifier(&fence.root.object).await;
        if !matches!(role, Role::Frame | Role::Window | Role::Dialog)
            || parent != fence.root.parent
            || index != fence.root.index_in_parent
            || states.contains(State::Defunct)
            || !same_focus_target_identity(
                &fence.target.target,
                process_id,
                bounds.as_ref(),
                identifier.as_deref(),
            )
        {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "exact observed accessibility window identity or geometry changed",
                false,
            ));
        }
        Ok(())
    }

    pub(super) async fn activate_observed_window(
        &self,
        command: &NativeActionCommand,
        fence: WindowFocusFence,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        if fence.target.target.target_generation != command.expected_target_generation {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "observed window generation changed",
                false,
            ));
        }
        self.revalidate_window_focus(&fence).await?;
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window activation"))?;
        let window = fence.target.x11_window.clone().ok_or_else(|| {
            NativeAdapterError::unsupported("observed window has no exact X11 client identity")
        })?;
        let activation = desktop.activate_window(window).await.map_err(|failure| {
            if failure.dispatched {
                NativeAdapterError::outcome_unknown(format!(
                    "exact Linux window activation could not be confirmed: {}",
                    failure.error
                ))
            } else {
                match failure.error {
                    PlatformError::NotFound(message) => NativeAdapterError::definite(
                        NativeAdapterErrorCode::TargetStale,
                        message,
                        false,
                    ),
                    PlatformError::Unsupported(message) => NativeAdapterError::unsupported(message),
                    error => NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("prepare exact Linux window activation: {error}"),
                        true,
                    ),
                }
            }
        })?;
        self.invalidate_semantic_cache();
        self.revalidate_window_focus(&fence)
            .await
            .map_err(|error| {
                NativeAdapterError::outcome_unknown(format!(
                    "exact accessibility window changed after activation: {error}"
                ))
            })?;
        let admission = ObservationAdmission {
            sequence: self.sequence.fetch_add(1, Ordering::Relaxed) + 1,
            started_at: Instant::now(),
        };
        let items = self
            .application_cache(&fence.application_root)
            .await
            .map_err(|error| {
                NativeAdapterError::outcome_unknown(format!(
                    "observe exact activated application: {error}"
                ))
            })?;
        let mut target = fence.target;
        // Window activation is proved by X11 active/input-focus ownership. A
        // non-focusable AT-SPI frame is not an element keyboard-focus target.
        target.target.focused = true;
        let observation = self
            .observe_target(target, items, admission)
            .await
            .map_err(|error| {
                NativeAdapterError::outcome_unknown(format!(
                    "observe exact activated window: {error}"
                ))
            })?;
        desktop
            .verify_window_activation(activation)
            .await
            .map_err(|error| {
                NativeAdapterError::outcome_unknown(format!(
                    "exact window activation did not remain settled: {error}"
                ))
            })?;
        Ok(Some(observation))
    }

    pub(super) async fn capture_window_target(
        &self,
        record: TargetRecord,
    ) -> NativeAdapterResult<NativeCapturedFrame> {
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window capture"))?;
        let window = record.x11_window.clone().ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetNotFound,
                "AT-SPI window could not be correlated to one unambiguous X11 client window",
                true,
            )
        })?;
        retry_window_capture(|| {
            let record = record.clone();
            let window = window.clone();
            async move {
                let captured = desktop.capture_window(window.id).await.map_err(|error| {
                    NativeAdapterError::definite(
                        NativeAdapterErrorCode::DriverFailed,
                        format!("capture Linux X11 window: {error}"),
                        true,
                    )
                })?;
                self.finish_window_capture(
                    record,
                    window,
                    (captured.width, captured.height),
                    (captured.width, captured.height),
                    "image/png",
                    captured.png,
                )
                .await
            }
        })
        .await
    }

    pub(super) async fn capture_window_live_target(
        &self,
        record: TargetRecord,
        options: crate::NativeCaptureOptions,
    ) -> NativeAdapterResult<NativeCapturedFrame> {
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window capture"))?;
        let window = record.x11_window.clone().ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetNotFound,
                "AT-SPI window could not be correlated to one unambiguous X11 client window",
                true,
            )
        })?;
        retry_window_capture(|| {
            let record = record.clone();
            let window = window.clone();
            async move {
                let captured = desktop
                    .capture_window_rgba(window.id)
                    .await
                    .map_err(|error| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::DriverFailed,
                            format!("capture Linux X11 live window: {error}"),
                            true,
                        )
                    })?;
                let (width, height, mime_type, bytes) = encode_live_frame(&captured, options)?;
                self.finish_window_capture(
                    record,
                    window,
                    (captured.width, captured.height),
                    (width, height),
                    mime_type,
                    bytes,
                )
                .await
            }
        })
        .await
    }

    pub(super) async fn finish_window_capture(
        &self,
        record: TargetRecord,
        window: LinuxWindow,
        source_size: (u32, u32),
        frame_size: (u32, u32),
        mime_type: &str,
        bytes: Vec<u8>,
    ) -> NativeAdapterResult<NativeCapturedFrame> {
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window capture"))?;
        let current = desktop
            .windows()
            .await
            .map_err(|error| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::DriverFailed,
                    format!("refresh Linux X11 window after capture: {error}"),
                    true,
                )
            })?
            .into_iter()
            .find(|candidate| candidate.id == window.id)
            .ok_or_else(|| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::TargetNotFound,
                    "X11 window disappeared during capture",
                    true,
                )
            })?;
        if window.id != current.id || window.process_id != current.process_id {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "X11 window identity changed during capture",
                true,
            ));
        }
        if source_size != (current.bounds.width, current.bounds.height) {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::FrameStale,
                format!(
                    "{WINDOW_CAPTURE_RESIZE_ERROR}: captured {}x{}, current {}x{}",
                    source_size.0, source_size.1, current.bounds.width, current.bounds.height
                ),
                true,
            ));
        }

        let sequence = self.frame_sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let frame_id = format!("f_{}_{}", self.incarnation.simple(), sequence);
        let mut frames = self.captured_frames.write().await;
        frames.insert(
            record.target.id.clone(),
            frame_id.clone(),
            FrameFence::Window(WindowFrameFence {
                frame_id: frame_id.clone(),
                target_generation: record.target.target_generation.clone(),
                window: current,
                width: frame_size.0,
                height: frame_size.1,
            }),
        );
        drop(frames);
        Ok(NativeCapturedFrame {
            frame_id,
            target_id: record.target.id,
            target_generation: record.target.target_generation,
            width: frame_size.0,
            height: frame_size.1,
            mime_type: mime_type.to_string(),
            sha256: hex::encode(Sha256::digest(&bytes)),
            bytes,
        })
    }

    pub(super) async fn validate_window_pointer(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<(TargetRecord, WindowFrameFence)> {
        let (record, _) = self.load_target(&command.target_id).await?;
        if record.target.kind != NativeTargetKind::Window {
            return Err(NativeAdapterError::unsupported(
                "window-relative pointer input requires an AT-SPI window target",
            ));
        }
        if record.target.target_generation != command.expected_target_generation {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "AT-SPI window generation changed",
                true,
            ));
        }
        let current_window = record.x11_window.as_ref().ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetNotFound,
                "AT-SPI window no longer correlates to one X11 client window",
                true,
            )
        })?;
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
            .and_then(FrameFence::window)
            .cloned()
            .ok_or_else(|| {
                NativeAdapterError::definite(
                    NativeAdapterErrorCode::FrameStale,
                    "window has not been captured in this adapter incarnation",
                    true,
                )
            })?;
        let NativeAction::Pointer {
            frame_id,
            x,
            y,
            end_x,
            end_y,
            ..
        } = &command.action
        else {
            return Err(NativeAdapterError::unsupported(
                "only pointer actions may use a window frame",
            ));
        };
        if command.expected_frame_id.as_deref() != Some(frame_id)
            || frame.frame_id != *frame_id
            || !frame.matches(&command.expected_target_generation, current_window)
        {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::FrameStale,
                "X11 window frame, placement, or target generation changed",
                true,
            ));
        }
        validate_local_point(*x, *y, frame.width, frame.height)?;
        match (end_x, end_y) {
            (Some(end_x), Some(end_y)) => {
                validate_local_point(*end_x, *end_y, frame.width, frame.height)?;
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
        Ok((record, frame))
    }

    pub(super) async fn dispatch_window_pointer(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        let (record, frame) = self.validate_window_pointer(command).await?;
        if record.target.process_id.is_none() || record.target.process_id != frame.window.process_id
        {
            return Err(NativeAdapterError::unsupported(
                "window input requires matching accessibility and X11 process identity",
            ));
        }
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window input"))?;
        // Raw input never substitutes screen authority or implicitly focuses
        // another client. Explicit window focus must precede input.
        let activation = desktop
            .current_window_activation(frame.window.clone())
            .await
            .map_err(|error| window_input_error(error, false))?;
        let inputs = pixel_inputs(
            &command.action,
            f64::from(frame.window.bounds.x),
            f64::from(frame.window.bounds.y),
            f64::from(frame.window.bounds.width) / f64::from(frame.width),
            f64::from(frame.window.bounds.height) / f64::from(frame.height),
        )?;
        dispatch_with_frame_invalidation(
            &self.captured_frames,
            Some(command),
            FrameFence::same_geometry,
            async {
                desktop
                    .inject_activated_window(activation, inputs)
                    .await
                    .map_err(|failure| window_input_error(failure.error, failure.dispatched))
            },
        )
        .await?;
        // Optional AT-SPI enrichment must not delay a real second human click.
        // Delivery is already confirmed; observation remains a separate read.
        Ok(None)
    }

    pub(super) async fn window_keyboard_fence(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<WindowFocusFence> {
        let latest = self.latest.read().await;
        let stored = latest.get(&command.target_id).ok_or_else(|| {
            NativeAdapterError::definite(
                NativeAdapterErrorCode::ObservationStale,
                "window input requires an observation of the original client",
                true,
            )
        })?;
        if stored.target_kind != NativeTargetKind::Window
            || stored.target_generation != command.expected_target_generation
        {
            return Err(NativeAdapterError::definite(
                NativeAdapterErrorCode::TargetStale,
                "window input target or generation changed",
                true,
            ));
        }
        if let Some(expected) = command.expected_observation_id.as_deref() {
            if expected != stored.snapshot.observation_id() {
                let identity = stored
                    .window_focus
                    .as_ref()
                    .ok_or_else(|| {
                        NativeAdapterError::unsupported("window input has no observed client fence")
                    })?
                    .input_identity();
                return self
                    .window_input_fences
                    .read()
                    .await
                    .get(&identity, expected, Instant::now())
                    .cloned()
                    .ok_or_else(|| {
                        NativeAdapterError::definite(
                            NativeAdapterErrorCode::ObservationStale,
                            "window input has no recent observation of the original client",
                            true,
                        )
                    });
            }
        }
        stored.window_focus.clone().ok_or_else(|| {
            NativeAdapterError::unsupported("window input has no observed client fence")
        })
    }

    pub(super) async fn dispatch_window_keyboard(
        &self,
        command: &NativeActionCommand,
    ) -> NativeAdapterResult<Option<NativeObservation>> {
        self.validate(command).await?;
        let fence = self.window_keyboard_fence(command).await?;
        self.revalidate_window_focus(&fence).await?;
        let desktop = self
            .desktop
            .as_ref()
            .ok_or_else(|| self.window_control_unavailable("window input"))?;
        let window = fence.target.x11_window.clone().ok_or_else(|| {
            NativeAdapterError::unsupported("window input has no exact X11 client identity")
        })?;
        let activation = desktop
            .current_window_activation(window)
            .await
            .map_err(|error| window_input_error(error, false))?;
        let inputs = pixel_inputs(&command.action, 0.0, 0.0, 1.0, 1.0)?;
        desktop
            .inject_activated_window(activation, inputs)
            .await
            .map_err(|failure| window_input_error(failure.error, failure.dispatched))?;
        // Post-input accessibility enrichment is a separate bounded read.
        Ok(None)
    }
}

pub(super) fn window_input_error(error: PlatformError, dispatched: bool) -> NativeAdapterError {
    if dispatched {
        return NativeAdapterError::outcome_unknown(format!(
            "exact Linux window input could not be confirmed: {error}"
        ));
    }
    match error {
        PlatformError::NotFound(message) => {
            NativeAdapterError::definite(NativeAdapterErrorCode::TargetStale, message, true)
        }
        PlatformError::Unsupported(message) => NativeAdapterError::unsupported(message),
        error => NativeAdapterError::definite(
            NativeAdapterErrorCode::DriverFailed,
            format!("prepare exact Linux window input: {error}"),
            true,
        ),
    }
}

pub(super) fn correlate_x11_window(
    target: &NativeTarget,
    windows: &[LinuxWindow],
) -> Option<LinuxWindow> {
    if target.kind != NativeTargetKind::Window {
        return None;
    }
    let process_scoped = target.process_id.is_some();
    let mut candidates: Vec<&LinuxWindow> = if let Some(process_id) = target.process_id {
        windows
            .iter()
            .filter(|window| window.process_id == Some(process_id))
            .collect()
    } else {
        let title = normalized_title(&target.title);
        if title.is_empty() {
            return None;
        }
        windows
            .iter()
            .filter(|window| normalized_title(&window.title) == title)
            .collect()
    };
    if candidates.is_empty() {
        return None;
    }
    let mut placement_match = !process_scoped;

    let title = normalized_title(&target.title);
    if !title.is_empty() {
        let titled: Vec<&LinuxWindow> = candidates
            .iter()
            .copied()
            .filter(|window| normalized_title(&window.title) == title)
            .collect();
        if !titled.is_empty() {
            candidates = titled;
            placement_match = true;
        }
    }
    if let Some(bounds) = target.bounds {
        let placed: Vec<&LinuxWindow> = candidates
            .iter()
            .copied()
            .filter(|window| bounds_close(bounds, window.bounds))
            .collect();
        if !placed.is_empty() {
            candidates = placed;
            placement_match = true;
        }
    }
    (placement_match && candidates.len() == 1).then(|| candidates[0].clone())
}

pub(super) fn normalized_title(value: &str) -> String {
    value
        .split_whitespace()
        .flat_map(str::chars)
        .flat_map(char::to_lowercase)
        .collect()
}

pub(super) fn bounds_close(native: NativeRect, x11: LinuxWindowRect) -> bool {
    let tolerance = native.width.max(native.height).mul_add(0.05, 8.0);
    (native.x - f64::from(x11.x)).abs() <= tolerance
        && (native.y - f64::from(x11.y)).abs() <= tolerance
        && (native.width - f64::from(x11.width)).abs() <= tolerance
        && (native.height - f64::from(x11.height)).abs() <= tolerance
}

pub(super) fn same_window_placement(left: &LinuxWindow, right: &LinuxWindow) -> bool {
    left.id == right.id && left.process_id == right.process_id && left.bounds == right.bounds
}

pub(super) fn same_focus_target_identity(
    target: &NativeTarget,
    process_id: Option<u32>,
    bounds: Option<&NativeRect>,
    identifier: Option<&str>,
) -> bool {
    target.kind == NativeTargetKind::Window
        && target.process_id.is_some()
        && target.process_id == process_id
        && target.bounds.is_some()
        && target.bounds.as_ref() == bounds
        && target.application_id.as_deref() == identifier
}

pub(super) fn observed_window_focus(
    stored: &StoredObservation,
    key: &str,
    expected_observation: Option<&str>,
) -> NativeAdapterResult<Option<WindowFocusFence>> {
    if stored.target_kind != NativeTargetKind::Window || key != stored.target_key {
        return Ok(None);
    }
    if expected_observation.is_some_and(|id| id != stored.snapshot.observation_id()) {
        return Err(NativeAdapterError::definite(
            NativeAdapterErrorCode::ObservationStale,
            "window activation belongs to a stale observation",
            false,
        ));
    }
    stored.window_focus.clone().map(Some).ok_or_else(|| {
        NativeAdapterError::unsupported("window activation has no immutable observed client fence")
    })
}
