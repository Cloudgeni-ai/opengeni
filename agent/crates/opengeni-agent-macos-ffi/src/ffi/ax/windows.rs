//! Listing, focusing and restoring windows, and starting applications.

use super::super::{ax_element::AxElement, ShareableWindow};
use crate::window_presence::{classify_window, AxWindowFacts};
use crate::{
    MacAxFingerprint, MacAxWindowSelector, MacFfiError, MacRect, MacTargetInfo, MacTargetKind,
    MacWindowPresence, MacWindowQuery,
};
use accessibility_sys::{
    kAXFocusedWindowAttribute, kAXFrontmostAttribute, kAXMainAttribute, kAXMinimizedAttribute,
    kAXTitleAttribute,
};
use block2::RcBlock;
use core_foundation::base::TCFType;
use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSApplicationActivationPolicy, NSRunningApplication,
    NSWorkspace, NSWorkspaceOpenConfiguration,
};
use objc2_foundation::{NSArray, NSError, NSString, NSURL};
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use super::elements::{
    ax_bounds, fingerprint, optional_bool, set_bool_attribute, set_cf_attribute,
};
use super::worker::AxObserver;
use super::{
    rects_match, require_accessibility, same_target, target_rank, target_root, union_bounds,
    AX_MESSAGE_TIMEOUT_SECONDS, AX_WINDOW_DEMINIATURIZED_NOTIFICATION, DEMINIATURIZE_SETTLE,
    MAX_AX_APPS, MAX_AX_WINDOWS_PER_APP, MAX_PENDING_AX_NOTIFICATIONS,
};

pub(super) const SET_FRONT_PROCESS_FRONT_WINDOW_ONLY: u32 = 1 << 0;

pub(super) const SET_FRONT_PROCESS_CAUSED_BY_USER: u32 = 1 << 1;

#[repr(C)]
pub(super) struct ProcessSerialNumber {
    pub(super) high: u32,
    pub(super) low: u32,
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn GetProcessForPID(pid: i32, process: *mut ProcessSerialNumber) -> i32;
    fn SetFrontProcessWithOptions(process: *const ProcessSerialNumber, options: u32) -> i32;
}

pub(crate) fn list_targets(shareable_windows: &[ShareableWindow]) -> Vec<MacTargetInfo> {
    let workspace = NSWorkspace::sharedWorkspace();
    let workspace_applications = workspace.runningApplications();
    let mut applications = Vec::new();
    let mut application_processes = HashSet::new();
    // ScreenCaptureKit reflects new GUI processes immediately, while
    // NSWorkspace's collection can lag when this controller has no AppKit run
    // loop. Resolve those exact PIDs first so a long-lived agent never loses
    // semantic control of newly launched apps.
    for window in shareable_windows {
        let Ok(process_id) = i32::try_from(window.process_id) else {
            continue;
        };
        if application_processes.insert(process_id) {
            if let Some(application) =
                NSRunningApplication::runningApplicationWithProcessIdentifier(process_id)
            {
                applications.push(application);
            }
        }
    }
    for application in &workspace_applications {
        if application_processes.insert(application.processIdentifier()) {
            applications.push(application);
        }
    }
    let mut targets = Vec::new();
    let mut correlated_window_ids = HashSet::new();

    for application in applications
        .iter()
        .filter(|application| {
            !application.isTerminated()
                && application.activationPolicy() != NSApplicationActivationPolicy::Prohibited
        })
        .take(MAX_AX_APPS)
    {
        let activation_policy = application.activationPolicy();
        let pid = application.processIdentifier();
        let Ok(process_id) = u32::try_from(pid) else {
            continue;
        };
        let application_id = application
            .bundleIdentifier()
            .map(|value| value.to_string());
        let application_name = application.localizedName().map_or_else(
            || format!("Process {process_id}"),
            |value| value.to_string(),
        );
        let Some(process_generation) = application_generation(application) else {
            continue;
        };
        let focused = application.isActive();
        let app_shareable: Vec<&ShareableWindow> = shareable_windows
            .iter()
            .filter(|window| window.process_id == process_id)
            .collect();
        let meaningful_shareable: Vec<&ShareableWindow> = app_shareable
            .iter()
            .copied()
            .filter(|window| meaningful_shareable_window(window))
            .collect();

        let mut ax_windows = Vec::new();
        if super::super::accessibility_trusted() {
            let app = AxElement::application(pid);
            let _ = app.set_messaging_timeout(AX_MESSAGE_TIMEOUT_SECONDS);
            if let Ok((windows, _truncated)) = app.windows_bounded(MAX_AX_WINDOWS_PER_APP) {
                for (index, window) in windows.into_iter().enumerate() {
                    let Ok(window_index) = u32::try_from(index) else {
                        break;
                    };
                    if let Some(fingerprint) = fingerprint(&window) {
                        ax_windows.push((window_index, window, fingerprint));
                    }
                }
            }
        }

        let mut resolved_ax_windows = Vec::new();
        for (window_index, window, fingerprint) in ax_windows {
            let matched = correlate_shareable_window(
                process_id,
                &fingerprint,
                &meaningful_shareable,
                &correlated_window_ids,
            );
            let is_main = focused
                && window
                    .bool_attribute(kAXMainAttribute)
                    .is_ok_and(bool::from);
            let minimized = window
                .bool_attribute(kAXMinimizedAttribute)
                .is_ok_and(bool::from);
            if fingerprint.title.as_deref().is_none_or(str::is_empty)
                && matched.is_none()
                && !is_main
                && !minimized
            {
                continue;
            }
            if let Some(matched) = matched {
                correlated_window_ids.insert(matched.window_id);
            }
            resolved_ax_windows.push((window_index, window, fingerprint, matched, is_main));
        }

        if activation_policy != NSApplicationActivationPolicy::Regular
            && resolved_ax_windows.is_empty()
            && meaningful_shareable.is_empty()
        {
            continue;
        }
        let ax_bounds = union_bounds(
            resolved_ax_windows
                .iter()
                .filter_map(|(_, _, fingerprint, _, _)| fingerprint.bounds),
        );
        let app_bounds = ax_bounds
            .or_else(|| union_bounds(meaningful_shareable.iter().map(|window| window.bounds)));
        targets.push(MacTargetInfo {
            kind: MacTargetKind::Application,
            process_id,
            process_generation: process_generation.clone(),
            application_id: application_id.clone(),
            application_name: application_name.clone(),
            title: application_name.clone(),
            bounds: app_bounds,
            focused,
            window_id: None,
            ax_window: None,
        });

        for (window_index, _window, fingerprint, matched, is_focused) in resolved_ax_windows {
            let title = fingerprint
                .title
                .clone()
                .filter(|title| !title.is_empty())
                .or_else(|| {
                    matched
                        .map(|candidate| candidate.title.clone())
                        .filter(|title| !title.is_empty())
                })
                .unwrap_or_else(|| application_name.clone());
            targets.push(MacTargetInfo {
                kind: MacTargetKind::Window,
                process_id,
                process_generation: process_generation.clone(),
                application_id: application_id.clone(),
                application_name: application_name.clone(),
                title,
                bounds: fingerprint
                    .bounds
                    .or_else(|| matched.map(|window| window.bounds)),
                focused: is_focused,
                window_id: matched.map(|window| window.window_id),
                ax_window: Some(MacAxWindowSelector {
                    window_index,
                    fingerprint,
                }),
            });
        }
    }

    // ScreenCaptureKit remains useful without Accessibility and for apps whose
    // AX window list is incomplete. Such targets retain exact capture/pixel
    // capability while honestly exposing no semantic selector.
    for window in shareable_windows {
        if correlated_window_ids.contains(&window.window_id) || !meaningful_shareable_window(window)
        {
            continue;
        }
        let Ok(process_generation) = application_generation_for_pid(window.process_id) else {
            continue;
        };
        targets.push(MacTargetInfo {
            kind: MacTargetKind::Window,
            process_id: window.process_id,
            process_generation,
            application_id: window.application_id.clone(),
            application_name: window.application_name.clone(),
            title: window.title.clone(),
            bounds: Some(window.bounds),
            focused: window.focused,
            window_id: Some(window.window_id),
            ax_window: None,
        });
    }

    targets.sort_by(|left, right| {
        target_rank(left.kind)
            .cmp(&target_rank(right.kind))
            .then_with(|| left.application_name.cmp(&right.application_name))
            .then_with(|| left.title.cmp(&right.title))
            .then_with(|| left.process_id.cmp(&right.process_id))
            .then_with(|| left.window_id.cmp(&right.window_id))
    });
    targets.dedup_by(|left, right| same_target(left, right));
    targets
}

pub(super) fn meaningful_shareable_window(window: &ShareableWindow) -> bool {
    !window.title.trim().is_empty()
        || (window.on_screen && window.bounds.width >= 64.0 && window.bounds.height >= 64.0)
}

pub(crate) fn focus_target(target: &MacTargetInfo) -> Result<(), MacFfiError> {
    validate_running_application(target)?;
    let pid = i32::try_from(target.process_id).map_err(|_| {
        MacFfiError::Invalid("target process id exceeds the macOS pid range".to_string())
    })?;
    let application = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .ok_or_else(|| MacFfiError::TargetStale("application is no longer running".to_string()))?;
    let application_element = AxElement::application(pid);
    // Resolve and verify the exact window before the first foreground side
    // effect. A stale selector therefore remains a definite safe rejection.
    let window = if target.kind == MacTargetKind::Window {
        require_accessibility()?;
        Some(target_root(target)?.0)
    } else {
        None
    };
    let was_application_frontmost = application_element
        .bool_attribute(kAXFrontmostAttribute)
        .is_ok_and(bool::from);
    let was_window_main = window.as_ref().is_none_or(|window| {
        window
            .bool_attribute(kAXMainAttribute)
            .is_ok_and(bool::from)
    });
    // AXFrontmost below is the exact per-PID foreground primitive. AppKit's
    // activateWithOptions is bundle-oriented and can synchronously stall for a
    // full second (especially with multiple Chrome processes), so using both
    // was slower and less exact. Unhide only restores a genuinely hidden app.
    if application.isHidden() {
        let _ = application.unhide();
    }
    set_bool_attribute(&application_element, kAXFrontmostAttribute, true).map_err(|error| {
        MacFfiError::OutcomeUnknown(format!(
            "Accessibility could not make the exact process frontmost: {error}"
        ))
    })?;
    if let Some(window) = window.as_ref() {
        if application_element
            .is_settable(kAXFocusedWindowAttribute)
            .unwrap_or(false)
        {
            let focused_window = window.as_CFType();
            set_cf_attribute(
                &application_element,
                kAXFocusedWindowAttribute,
                &focused_window,
            )
            .map_err(|error| {
                MacFfiError::OutcomeUnknown(format!(
                    "Accessibility could not select the exact focused window: {error}"
                ))
            })?;
        }
        set_bool_attribute(window, kAXMainAttribute, true).map_err(|error| {
            MacFfiError::OutcomeUnknown(format!(
                "Accessibility could not make the exact window main: {error}"
            ))
        })?;
        if !was_application_frontmost || !was_window_main {
            window.raise_if_supported().map_err(|error| {
                MacFfiError::OutcomeUnknown(format!("AXRaise could not be confirmed: {error}"))
            })?;
        }
    }
    // AXFrontmost is exact and normally settles immediately. A separately
    // launched Chrome process can nevertheless accept the AX write without
    // WindowServer activating that process while another Chrome instance owns
    // the application foreground. NSRunningApplication activation is
    // bundle-oriented in that case and can select the user's other Chrome
    // instance. Escalate only an explicit focus request through the exact PID's
    // Process Manager identity, then reassert the exact AX window. Browser
    // creation itself never takes this path and remains background-safe.
    let fallback_at = Instant::now() + Duration::from_millis(100);
    let mut exact_process_activation_attempted = false;
    let mut deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let application_frontmost = application_element
            .bool_attribute(kAXFrontmostAttribute)
            .is_ok_and(bool::from);
        let window_main = window.as_ref().is_none_or(|window| {
            window
                .bool_attribute(kAXMainAttribute)
                .is_ok_and(bool::from)
        });
        if application_frontmost && window_main {
            break;
        }
        if !exact_process_activation_attempted && Instant::now() >= fallback_at {
            exact_process_activation_attempted = true;
            activate_exact_process(pid)?;
            if let Some(window) = window.as_ref() {
                if application_element
                    .is_settable(kAXFocusedWindowAttribute)
                    .unwrap_or(false)
                {
                    let focused_window = window.as_CFType();
                    set_cf_attribute(
                        &application_element,
                        kAXFocusedWindowAttribute,
                        &focused_window,
                    )
                    .map_err(|error| {
                        MacFfiError::OutcomeUnknown(format!(
                            "Accessibility could not reselect the exact focused window after exact process activation: {error}"
                        ))
                    })?;
                }
                set_bool_attribute(window, kAXMainAttribute, true).map_err(|error| {
                    MacFfiError::OutcomeUnknown(format!(
                        "Accessibility could not reassert the exact window after exact process activation: {error}"
                    ))
                })?;
                window.raise_if_supported().map_err(|error| {
                    MacFfiError::OutcomeUnknown(format!(
                        "AXRaise could not be confirmed after exact process activation: {error}"
                    ))
                })?;
            }
            // Process activation synchronously coordinates with WindowServer.
            // Give confirmation its own bounded interval rather than charging
            // that coordination against the AX fast path.
            deadline = Instant::now() + Duration::from_secs(2);
        }
        if Instant::now() >= deadline {
            return Err(MacFfiError::OutcomeUnknown(
                "Accessibility and exact process activation accepted focus but the exact process/window did not confirm it within the bounded interval"
                    .to_string(),
            ));
        }
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}

pub(super) fn activate_exact_process(pid: i32) -> Result<(), MacFfiError> {
    let mut process = ProcessSerialNumber { high: 0, low: 0 };
    let lookup = unsafe { GetProcessForPID(pid, &raw mut process) };
    if lookup != 0 {
        return Err(MacFfiError::OutcomeUnknown(format!(
            "Process Manager could not resolve the exact foreground process ({lookup})"
        )));
    }
    let options = SET_FRONT_PROCESS_FRONT_WINDOW_ONLY | SET_FRONT_PROCESS_CAUSED_BY_USER;
    let activation = unsafe { SetFrontProcessWithOptions(&raw const process, options) };
    if activation != 0 {
        return Err(MacFfiError::OutcomeUnknown(format!(
            "Process Manager could not activate the exact foreground process ({activation})"
        )));
    }
    Ok(())
}

pub(crate) fn current_target_bounds(target: &MacTargetInfo) -> Result<MacRect, MacFfiError> {
    require_accessibility()?;
    validate_running_application(target)?;
    let (element, _) = target_root(target)?;
    fingerprint(&element)
        .and_then(|fingerprint| fingerprint.bounds)
        .ok_or_else(|| {
            MacFfiError::TargetStale(
                "AX target no longer exposes finite logical bounds".to_string(),
            )
        })
}

pub(crate) fn window_presence(query: &MacWindowQuery) -> Result<MacWindowPresence, MacFfiError> {
    locate_window(query).map(|(presence, _, _)| presence)
}

pub(crate) fn restore_window_behind(
    query: &MacWindowQuery,
) -> Result<MacWindowPresence, MacFfiError> {
    let (presence, window, application) = locate_window(query)?;
    let (MacWindowPresence::Minimized | MacWindowPresence::ApplicationHidden, Some(window)) =
        (presence, window)
    else {
        return Ok(presence);
    };
    // A restored window is ordered in front of every other window, but it
    // must not cover what the person is working in. Note their front window
    // first and raise it again afterwards: its app is already active, so this
    // reorders windows without activating anything.
    let front_window = focused_window_of_frontmost_application().filter(|front| *front != window);
    if application.isHidden() {
        // Unhiding orders the app's windows back behind the active app's
        // without activating it. AppKit reports false even when it succeeds.
        let _ = application.unhide();
    }
    if presence == MacWindowPresence::Minimized {
        deminiaturize(query.process_id, &window)?;
    }
    if let Some(front) = front_window {
        // The window is back either way; a front window that cannot be raised
        // only leaves it in front.
        let _ = front.raise_if_supported();
    }
    Ok(presence)
}

/// Restores a minimized window and waits for its animation to end: the window
/// server orders the window to the front only then, so the person's window is
/// raised over it afterwards, and a read finds it settled.
pub(super) fn deminiaturize(process_id: u32, window: &AxElement) -> Result<(), MacFfiError> {
    let pid = i32::try_from(process_id).map_err(|_| {
        MacFfiError::Invalid("window process id exceeds the macOS pid range".to_string())
    })?;
    let (sender, receiver) = mpsc::sync_channel(MAX_PENDING_AX_NOTIFICATIONS);
    let mut observer =
        AxObserver::open(pid, &AxElement::application(pid), sender, Arc::default()).ok();
    let watching = observer
        .as_mut()
        .and_then(|observer| observer.register(window, AX_WINDOW_DEMINIATURIZED_NOTIFICATION))
        .is_some();
    set_bool_attribute(window, kAXMinimizedAttribute, false)?;
    let settle_by = Instant::now() + DEMINIATURIZE_SETTLE;
    while watching && Instant::now() < settle_by {
        let _ = unsafe {
            CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, Duration::from_millis(20), true)
        };
        while let Ok((element, notification)) = receiver.try_recv() {
            if notification == AX_WINDOW_DEMINIATURIZED_NOTIFICATION && element.0 == *window {
                return Ok(());
            }
        }
    }
    Ok(())
}

/// Finds a window the window server lists among its application's
/// Accessibility windows, and says why it is not on screen.
pub(super) fn locate_window(
    query: &MacWindowQuery,
) -> Result<
    (
        MacWindowPresence,
        Option<AxElement>,
        objc2::rc::Retained<NSRunningApplication>,
    ),
    MacFfiError,
> {
    require_accessibility()?;
    let pid = i32::try_from(query.process_id).map_err(|_| {
        MacFfiError::Invalid("window process id exceeds the macOS pid range".to_string())
    })?;
    let application = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .filter(|application| !application.isTerminated())
        .ok_or_else(|| MacFfiError::TargetStale("application is no longer running".to_string()))?;
    let element = AxElement::application(pid);
    let _ = element.set_messaging_timeout(AX_MESSAGE_TIMEOUT_SECONDS);
    let Ok((windows, truncated)) = element.windows_bounded(MAX_AX_WINDOWS_PER_APP) else {
        return Ok((MacWindowPresence::Unknown, None, application));
    };
    let facts: Vec<AxWindowFacts> = windows
        .iter()
        .map(|window| AxWindowFacts {
            bounds: ax_bounds(window),
            title: window
                .string_attribute(kAXTitleAttribute)
                .ok()
                .map(|title| title.to_string()),
            minimized: optional_bool(window, kAXMinimizedAttribute).unwrap_or(false),
        })
        .collect();
    let (presence, index) = classify_window(query, &facts, application.isHidden());
    // A truncated list cannot show that a window is absent from it.
    let presence = if truncated && presence == MacWindowPresence::NotShown {
        MacWindowPresence::Unknown
    } else {
        presence
    };
    Ok((
        presence,
        index.map(|index| windows[index].clone()),
        application,
    ))
}

pub(super) fn focused_window_of_frontmost_application() -> Option<AxElement> {
    let front = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    let application = AxElement::application(front.processIdentifier());
    let _ = application.set_messaging_timeout(AX_MESSAGE_TIMEOUT_SECONDS);
    application
        .attribute(kAXFocusedWindowAttribute)
        .ok()?
        .downcast::<AxElement>()
}

pub(crate) fn launch_application(application_id: &str) -> Result<(), MacFfiError> {
    if application_id.trim().is_empty() {
        return Err(MacFfiError::Invalid(
            "application bundle identifier is empty".to_string(),
        ));
    }
    let workspace = NSWorkspace::sharedWorkspace();
    let identifier = objc2_foundation::NSString::from_str(application_id);
    let url = workspace
        .URLForApplicationWithBundleIdentifier(&identifier)
        .ok_or_else(|| {
            MacFfiError::TargetStale(format!(
                "no installed application has bundle id {application_id}"
            ))
        })?;
    let configuration = NSWorkspaceOpenConfiguration::configuration();
    configuration.setActivates(true);
    configuration.setAddsToRecentItems(false);
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let completion = RcBlock::new(
        move |application: *mut NSRunningApplication, error: *mut NSError| {
            if !application.is_null() {
                let _ = tx.send(Ok(()));
            } else if error.is_null() {
                let _ = tx.send(Err("LaunchServices returned no application".to_string()));
            } else {
                let error: &NSError = unsafe { &*error };
                let _ = tx.send(Err(format!("{error}")));
            }
        },
    );
    workspace.openApplicationAtURL_configuration_completionHandler(
        &url,
        &configuration,
        Some(&*completion),
    );
    match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(message)) => Err(MacFfiError::OutcomeUnknown(format!(
            "LaunchServices rejected application launch: {message}"
        ))),
        Err(_) => Err(MacFfiError::OutcomeUnknown(
            "LaunchServices did not settle within 15 seconds after accepting the request"
                .to_string(),
        )),
    }
}

pub(crate) fn run_background_application(
    application_bundle: &str,
    arguments: &[String],
    pid_file: Option<&Path>,
) -> Result<(), MacFfiError> {
    if application_bundle.trim().is_empty() {
        return Err(MacFfiError::Invalid(
            "application bundle path is empty".to_string(),
        ));
    }
    if arguments.len() > 256 || arguments.iter().any(|value| value.contains('\0')) {
        return Err(MacFfiError::Invalid(
            "background application arguments are invalid".to_string(),
        ));
    }

    let workspace = NSWorkspace::sharedWorkspace();
    let prior_frontmost = workspace.frontmostApplication();
    let bundle_path = NSString::from_str(application_bundle);
    let bundle_url = NSURL::fileURLWithPath(&bundle_path);
    let native_arguments = arguments
        .iter()
        .map(|argument| NSString::from_str(argument))
        .collect::<Vec<_>>();
    let native_arguments = NSArray::from_retained_slice(&native_arguments);
    let configuration = NSWorkspaceOpenConfiguration::configuration();
    configuration.setActivates(false);
    configuration.setAddsToRecentItems(false);
    configuration.setCreatesNewApplicationInstance(true);
    configuration.setArguments(&native_arguments);

    let (tx, rx) = mpsc::channel::<Result<i32, String>>();
    let completion = RcBlock::new(
        move |application: *mut NSRunningApplication, error: *mut NSError| {
            if !application.is_null() {
                let application: &NSRunningApplication = unsafe { &*application };
                let _ = tx.send(Ok(application.processIdentifier()));
            } else if error.is_null() {
                let _ = tx.send(Err("LaunchServices returned no application".to_string()));
            } else {
                let error: &NSError = unsafe { &*error };
                let _ = tx.send(Err(format!("{error}")));
            }
        },
    );
    workspace.openApplicationAtURL_configuration_completionHandler(
        &bundle_url,
        &configuration,
        Some(&*completion),
    );
    let process_id = match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(Ok(process_id)) if process_id > 0 => process_id,
        Ok(Ok(_)) => {
            return Err(MacFfiError::OutcomeUnknown(
                "LaunchServices returned an invalid process identifier".to_string(),
            ));
        }
        Ok(Err(message)) => {
            return Err(MacFfiError::OutcomeUnknown(format!(
                "LaunchServices rejected background application launch: {message}"
            )));
        }
        Err(_) => {
            return Err(MacFfiError::OutcomeUnknown(
                "LaunchServices did not settle within 15 seconds after accepting the background application"
                    .to_string(),
            ));
        }
    };
    let launched = NSRunningApplication::runningApplicationWithProcessIdentifier(process_id)
        .ok_or_else(|| {
            MacFfiError::OutcomeUnknown(
                "launched background application disappeared before supervision".to_string(),
            )
        })?;
    if let Some(path) = pid_file {
        if let Err(error) = write_background_browser_pid(path, process_id) {
            let _ = launched.terminate();
            return Err(error);
        }
    }

    // Chrome can activate its first native window after LaunchServices has
    // already completed. Keep the exact prior foreground owner authoritative
    // until that first window exists, but do not hide Chrome: hidden windows
    // are unavailable to ScreenCaptureKit and headed CDP frame capture can
    // throttle. Ending the guard on this causal boundary also ensures a later
    // explicit Computer focus is never undone by a blind startup timer.
    let guard_until = Instant::now() + Duration::from_secs(5);
    let application_element =
        super::super::accessibility_trusted().then(|| AxElement::application(process_id));
    let mut guarding_startup = true;
    let mut first_window_seen_at = None;
    while let Some(application) =
        NSRunningApplication::runningApplicationWithProcessIdentifier(process_id)
    {
        let first_window_exists = application_element.as_ref().is_some_and(|element| {
            element
                .windows_bounded(1)
                .is_ok_and(|(windows, _)| !windows.is_empty())
        });
        if first_window_exists && first_window_seen_at.is_none() {
            first_window_seen_at = Some(Instant::now());
        }
        if guarding_startup && application.isActive() {
            if let Some(prior) = prior_frontmost
                .as_ref()
                .filter(|prior| !prior.isTerminated() && prior.processIdentifier() != process_id)
            {
                #[allow(deprecated)]
                let options = NSApplicationActivationOptions::ActivateIgnoringOtherApps;
                let _ = prior.activateWithOptions(options);
            }
        }
        if guarding_startup
            && (first_window_seen_at
                .is_some_and(|seen_at| seen_at.elapsed() >= Duration::from_millis(250))
                || Instant::now() >= guard_until)
        {
            guarding_startup = false;
        }
        thread::sleep(if guarding_startup {
            Duration::from_millis(20)
        } else {
            Duration::from_millis(250)
        });
    }
    if let Some(path) = pid_file {
        clear_background_browser_pid(path, process_id);
    }
    Ok(())
}

pub(super) fn write_background_browser_pid(
    path: &Path,
    process_id: i32,
) -> Result<(), MacFfiError> {
    let parent = path.parent().ok_or_else(|| {
        MacFfiError::Invalid("background browser PID file has no parent directory".to_string())
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        MacFfiError::OutcomeUnknown(format!(
            "could not create background browser PID directory: {error}"
        ))
    })?;
    let temporary = path.with_extension(format!("pid.tmp-{}", std::process::id()));
    fs::write(&temporary, format!("{process_id}\n")).map_err(|error| {
        MacFfiError::OutcomeUnknown(format!(
            "could not write background browser PID file: {error}"
        ))
    })?;
    fs::rename(&temporary, path).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        MacFfiError::OutcomeUnknown(format!(
            "could not publish background browser PID file: {error}"
        ))
    })
}

pub(super) fn clear_background_browser_pid(path: &Path, process_id: i32) {
    let Ok(value) = fs::read_to_string(path) else {
        return;
    };
    if value.trim() == process_id.to_string() {
        let _ = fs::remove_file(path);
    }
}

pub(super) fn correlate_shareable_window<'a>(
    process_id: u32,
    fingerprint: &MacAxFingerprint,
    windows: &[&'a ShareableWindow],
    used: &HashSet<u32>,
) -> Option<&'a ShareableWindow> {
    let candidates: Vec<&ShareableWindow> = windows
        .iter()
        .copied()
        .filter(|window| {
            window.process_id == process_id
                && !used.contains(&window.window_id)
                && rects_match(fingerprint.bounds, Some(window.bounds), 2.0)
        })
        .collect();
    if candidates.len() == 1 {
        return Some(candidates[0]);
    }
    let title = fingerprint.title.as_deref()?.trim();
    let best_score = candidates
        .iter()
        .map(|window| window_title_match_score(title, &window.title))
        .max()?;
    if best_score == 0 {
        return None;
    }
    let mut best = candidates
        .into_iter()
        .filter(|window| window_title_match_score(title, &window.title) == best_score);
    let matched = best.next()?;
    best.next().is_none().then_some(matched)
}

/// AX and ScreenCaptureKit do not promise identical window titles. Chrome, for
/// example, exposes `Page - Google Chrome - Profile` through AX while SCK
/// commonly exposes only `Page`. Correlate that documented shape without ever
/// picking arbitrarily when PID + geometry still leave a tie.
pub(super) fn window_title_match_score(ax_title: &str, capture_title: &str) -> u8 {
    let ax_title = ax_title.trim();
    let capture_title = capture_title.trim();
    if ax_title.is_empty() || capture_title.is_empty() {
        return 0;
    }
    if ax_title == capture_title {
        return 4;
    }
    if title_has_app_suffix(ax_title, capture_title)
        || title_has_app_suffix(capture_title, ax_title)
    {
        return 3;
    }
    if ax_title.eq_ignore_ascii_case(capture_title) {
        return 2;
    }
    // ScreenCaptureKit truncates some Chrome titles in the middle. A long,
    // unique leading run still safely distinguishes same-sized windows; the
    // caller rejects equal-score ties rather than guessing.
    u8::from(
        ax_title
            .chars()
            .zip(capture_title.chars())
            .take_while(|(left, right)| left == right)
            .count()
            >= 16,
    )
}

pub(super) fn title_has_app_suffix(longer: &str, shorter: &str) -> bool {
    let Some(suffix) = longer.strip_prefix(shorter) else {
        return false;
    };
    [" - ", " — ", " · "]
        .iter()
        .any(|separator| suffix.starts_with(separator))
}

pub(super) fn validate_running_application(target: &MacTargetInfo) -> Result<(), MacFfiError> {
    let pid = i32::try_from(target.process_id).map_err(|_| {
        MacFfiError::Invalid("target process id exceeds the macOS pid range".to_string())
    })?;
    let application = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .ok_or_else(|| MacFfiError::TargetStale("application is no longer running".to_string()))?;
    if application.isTerminated() {
        return Err(MacFfiError::TargetStale(
            "application terminated after discovery".to_string(),
        ));
    }
    if application_generation(&application).as_deref() != Some(&target.process_generation) {
        return Err(MacFfiError::TargetStale(
            "process id belongs to another application launch generation".to_string(),
        ));
    }
    let current_id = application
        .bundleIdentifier()
        .map(|value| value.to_string());
    if target.application_id.is_some() && target.application_id != current_id {
        return Err(MacFfiError::TargetStale(
            "process id now belongs to a different application".to_string(),
        ));
    }
    Ok(())
}

pub(super) fn application_generation(application: &NSRunningApplication) -> Option<String> {
    let launched_at = application.launchDate()?.timeIntervalSinceReferenceDate();
    launched_at
        .is_finite()
        .then(|| format!("launch_{:016x}", launched_at.to_bits()))
}

pub(super) fn application_generation_for_pid(process_id: u32) -> Result<String, MacFfiError> {
    let pid = i32::try_from(process_id).map_err(|_| {
        MacFfiError::Invalid("target process id exceeds the macOS pid range".to_string())
    })?;
    let application = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .ok_or_else(|| MacFfiError::TargetStale("application is no longer running".to_string()))?;
    application_generation(&application).ok_or_else(|| {
        MacFfiError::TargetStale(
            "application launch generation is unavailable from AppKit".to_string(),
        )
    })
}
