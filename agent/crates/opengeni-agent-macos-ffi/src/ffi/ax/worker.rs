//! The worker thread that owns every accessibility element, and the notifications it observes.

use super::super::ax_element::AxElement;
use crate::{
    MacAxAction, MacAxElementSelector, MacAxSnapshot, MacFfiError, MacTargetInfo, MacTargetKind,
};
use accessibility_sys::{
    kAXApplicationActivatedNotification, kAXApplicationDeactivatedNotification,
    kAXErrorNotificationAlreadyRegistered, kAXErrorSuccess, kAXFocusedUIElementChangedNotification,
    kAXFocusedWindowChangedNotification, kAXLayoutChangedNotification,
    kAXMainWindowChangedNotification, kAXSelectedChildrenChangedNotification,
    kAXTitleChangedNotification, kAXUIElementDestroyedNotification, kAXValueChangedNotification,
    kAXWindowCreatedNotification, AXObserverAddNotification, AXObserverCreate,
    AXObserverGetRunLoopSource, AXObserverRef, AXObserverRemoveNotification, AXUIElementRef,
};
use core_foundation::base::{CFHash, CFType, TCFType};
use core_foundation::runloop::{kCFRunLoopDefaultMode, CFRunLoop, CFRunLoopSource};
use core_foundation::string::CFString;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::elements::{perform_element_action, verify_fingerprint, verify_observed_state};
use super::windows::validate_running_application;
use super::{
    build_snapshot, resolve_selector_from_app, target_key, AX_MESSAGE_TIMEOUT_SECONDS,
    AX_WORKER_LIVENESS_POLL, AX_WORKER_POLL, MAX_AX_OBSERVED_ELEMENTS,
    MAX_AX_SNAPSHOTS_PER_PROCESS, MAX_PENDING_AX_NOTIFICATIONS,
};

pub(super) struct AxWorkerHandle {
    pub(super) sender: mpsc::Sender<AxWorkerCommand>,
    pub(super) join: Option<JoinHandle<()>>,
    pub(super) process_generation: String,
}

pub(super) enum AxWorkerCommand {
    Snapshot {
        target: MacTargetInfo,
        response: mpsc::Sender<Result<MacAxSnapshot, MacFfiError>>,
    },
    Perform {
        target: MacTargetInfo,
        selector: Box<MacAxElementSelector>,
        action: MacAxAction,
        response: mpsc::Sender<Result<(), MacFfiError>>,
    },
    Shutdown,
}

// AX notifications can carry a distinct CF proxy for the registered control.
// Retain the proxy and use CFEqual/CFHash, never its allocation address. These
// values stay on the owning AX worker, including its bounded callback queue.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct AxIdentity(pub(super) AxElement);

impl Hash for AxIdentity {
    fn hash<H: Hasher>(&self, state: &mut H) {
        unsafe { CFHash(self.0.as_CFTypeRef()) }.hash(state);
    }
}

pub(super) struct StoredSnapshot {
    pub(super) snapshot_id: String,
    pub(super) target: MacTargetInfo,
    pub(super) elements: HashMap<String, AxElement>,
    pub(super) notification_keys: Vec<(AxIdentity, String)>,
}

pub(super) struct AxWorkerState {
    pub(super) app: AxElement,
    pub(super) next_snapshot: u64,
    pub(super) snapshots: HashMap<String, StoredSnapshot>,
    pub(super) observer: Option<AxObserver>,
    pub(super) notification_rx: mpsc::Receiver<(AxIdentity, String)>,
    pub(super) notification_overflow: Arc<AtomicBool>,
}

pub(super) struct AxObserver {
    pub(super) raw: AXObserverRef,
    pub(super) _owner: CFType,
    pub(super) source: CFRunLoopSource,
    pub(super) run_loop: CFRunLoop,
    pub(super) context: Box<AxObserverContext>,
    pub(super) registrations: HashMap<(AxIdentity, String), ObserverRegistration>,
    pub(super) base_keys: HashSet<(AxIdentity, String)>,
}

pub(super) struct ObserverRegistration {
    pub(super) element: AxElement,
    pub(super) references: usize,
}

pub(super) struct AxObserverContext {
    pub(super) sender: mpsc::SyncSender<(AxIdentity, String)>,
    pub(super) overflow: Arc<AtomicBool>,
}

pub(super) fn ax_worker_main(
    worker_target: &MacTargetInfo,
    commands: &mpsc::Receiver<AxWorkerCommand>,
    ready: &mpsc::Sender<Result<(), MacFfiError>>,
) {
    let process_id = worker_target.process_id;
    let Ok(pid) = i32::try_from(process_id) else {
        let _ = ready.send(Err(MacFfiError::Invalid(
            "target process id exceeds the macOS pid range".to_string(),
        )));
        return;
    };
    let app = AxElement::application(pid);
    if let Err(error) = app.set_messaging_timeout(AX_MESSAGE_TIMEOUT_SECONDS) {
        let _ = ready.send(Err(MacFfiError::Ffi(format!(
            "initialize AX application root: {error}"
        ))));
        return;
    }
    // Retain bounded notification identities so a change in one observed window
    // does not invalidate every other window in the same application. Overflow
    // falls back to process-wide invalidation; dropped hints never authorize use
    // of a potentially stale snapshot.
    let (notification_tx, notification_rx) = mpsc::sync_channel(MAX_PENDING_AX_NOTIFICATIONS);
    let notification_overflow = Arc::new(AtomicBool::new(false));
    let observer = match AxObserver::open(
        pid,
        &app,
        notification_tx,
        Arc::clone(&notification_overflow),
    ) {
        Ok(observer) => Some(observer),
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let mut state = AxWorkerState {
        app,
        next_snapshot: 0,
        snapshots: HashMap::new(),
        observer,
        notification_rx,
        notification_overflow,
    };
    let _ = ready.send(Ok(()));
    let mut last_liveness_poll = Instant::now();

    loop {
        let keep_running = crate::with_autorelease_pool(|| {
            state.pump_notifications();
            match commands.recv_timeout(AX_WORKER_POLL) {
                Ok(AxWorkerCommand::Snapshot { target, response }) => {
                    state.pump_notifications();
                    let _ = response.send(state.snapshot(target));
                }
                Ok(AxWorkerCommand::Perform {
                    target,
                    selector,
                    action,
                    response,
                }) => {
                    state.pump_notifications();
                    let _ = response.send(state.perform(&target, &selector, &action));
                }
                Ok(AxWorkerCommand::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return false
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if last_liveness_poll.elapsed() >= AX_WORKER_LIVENESS_POLL {
                if validate_running_application(worker_target).is_err() {
                    return false;
                }
                last_liveness_poll = Instant::now();
            }
            true
        });
        if !keep_running {
            break;
        }
    }
    state.invalidate_all();
}

impl AxWorkerState {
    pub(super) fn pump_notifications(&mut self) {
        if self.observer.is_some() {
            let _ = unsafe {
                CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, Duration::from_millis(1), true)
            };
        }
        let notifications: HashSet<_> = self.notification_rx.try_iter().collect();
        if self.notification_overflow.swap(false, Ordering::Relaxed) {
            self.invalidate_all();
            return;
        }
        let mut affected = HashSet::new();
        for notification in notifications {
            // App-wide focus/layout changes still invalidate the whole process.
            if self
                .observer
                .as_ref()
                .is_some_and(|observer| observer.base_keys.contains(&notification))
            {
                self.invalidate_all();
                return;
            }
            let mut matched = false;
            for (key, snapshot) in &self.snapshots {
                if snapshot.notification_keys.contains(&notification) {
                    matched = true;
                    affected.insert(key.clone());
                }
                if snapshot.target.kind == MacTargetKind::Application {
                    affected.insert(key.clone());
                }
            }
            // A delayed event after deregistration cannot safely be narrowed.
            if !matched {
                self.invalidate_all();
                return;
            }
        }
        for key in affected {
            self.remove_snapshot(&key);
        }
    }

    pub(super) fn snapshot(&mut self, target: MacTargetInfo) -> Result<MacAxSnapshot, MacFfiError> {
        validate_running_application(&target)?;
        let target_key = target_key(&target);
        self.remove_snapshot(&target_key);
        if self.snapshots.len() >= MAX_AX_SNAPSHOTS_PER_PROCESS {
            // A process can expose an arbitrary number of windows. Clear the
            // bounded retained-object cache rather than allowing old refs to
            // grow memory indefinitely; callers simply receive stale refs.
            self.invalidate_all();
        }
        self.next_snapshot = self.next_snapshot.saturating_add(1);
        let snapshot_id = format!("axs_{}_{}", target.process_id, self.next_snapshot);
        let (snapshot, elements) = build_snapshot(&self.app, &target, snapshot_id.clone())?;
        let notification_keys = self.observer.as_mut().map_or_else(Vec::new, |observer| {
            observer.register_snapshot(&elements, &snapshot)
        });
        self.snapshots.insert(
            target_key,
            StoredSnapshot {
                snapshot_id,
                target,
                elements,
                notification_keys,
            },
        );
        Ok(snapshot)
    }

    pub(super) fn perform(
        &mut self,
        target: &MacTargetInfo,
        selector: &MacAxElementSelector,
        action: &MacAxAction,
    ) -> Result<(), MacFfiError> {
        validate_running_application(target)?;
        let key = target_key(target);
        let stored = self.snapshots.get(&key).ok_or_else(|| {
            MacFfiError::SelectorStale(
                "AX observation was invalidated before action dispatch".to_string(),
            )
        })?;
        if stored.snapshot_id != selector.snapshot_id || stored.target != *target {
            return Err(MacFfiError::SelectorStale(
                "AX selector does not belong to the target's latest observation".to_string(),
            ));
        }
        let element = if let Some(element) = stored.elements.get(&selector.element_key) {
            if verify_fingerprint(
                element,
                selector
                    .path
                    .last()
                    .map_or(&selector.root, |step| &step.fingerprint),
            )
            .is_ok()
            {
                element.clone()
            } else {
                resolve_selector_from_app(&self.app, target, selector)?
            }
        } else {
            resolve_selector_from_app(&self.app, target, selector)?
        };
        verify_observed_state(&element, &selector.observed_state)?;
        let result = perform_element_action(&element, action);
        // An attempted semantic mutation ends the observation generation even
        // on an ambiguous native error; callers must observe before another act.
        self.remove_snapshot(&key);
        result
    }

    pub(super) fn remove_snapshot(&mut self, key: &str) {
        if let Some(snapshot) = self.snapshots.remove(key) {
            if let Some(observer) = &mut self.observer {
                observer.unregister_keys(&snapshot.notification_keys);
            }
        }
    }

    pub(super) fn invalidate_all(&mut self) {
        let snapshots = std::mem::take(&mut self.snapshots);
        if let Some(observer) = &mut self.observer {
            for snapshot in snapshots.values() {
                observer.unregister_keys(&snapshot.notification_keys);
            }
        }
    }
}

impl AxObserver {
    pub(super) fn open(
        pid: i32,
        app: &AxElement,
        sender: mpsc::SyncSender<(AxIdentity, String)>,
        overflow: Arc<AtomicBool>,
    ) -> Result<Self, MacFfiError> {
        let mut raw = core::ptr::null_mut();
        let result = unsafe { AXObserverCreate(pid, ax_observer_callback, &raw mut raw) };
        if result != kAXErrorSuccess || raw.is_null() {
            return Err(MacFfiError::Ffi(format!(
                "AXObserverCreate failed with code {result}"
            )));
        }
        let owner = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
        let source_ref = unsafe { AXObserverGetRunLoopSource(raw) };
        if source_ref.is_null() {
            return Err(MacFfiError::Ffi(
                "AXObserver returned no run-loop source".to_string(),
            ));
        }
        let source = unsafe { CFRunLoopSource::wrap_under_get_rule(source_ref) };
        let run_loop = CFRunLoop::get_current();
        unsafe {
            run_loop.add_source(&source, kCFRunLoopDefaultMode);
        }
        let mut observer = Self {
            raw,
            _owner: owner,
            source,
            run_loop,
            context: Box::new(AxObserverContext { sender, overflow }),
            registrations: HashMap::new(),
            base_keys: HashSet::new(),
        };
        for notification in [
            kAXMainWindowChangedNotification,
            kAXFocusedWindowChangedNotification,
            kAXFocusedUIElementChangedNotification,
            kAXApplicationActivatedNotification,
            kAXApplicationDeactivatedNotification,
            kAXWindowCreatedNotification,
            kAXLayoutChangedNotification,
        ] {
            if let Some(key) = observer.register(app, notification) {
                observer.base_keys.insert(key);
            }
        }
        Ok(observer)
    }

    pub(super) fn register_snapshot(
        &mut self,
        elements: &HashMap<String, AxElement>,
        snapshot: &MacAxSnapshot,
    ) -> Vec<(AxIdentity, String)> {
        let mut keys = Vec::new();
        for (index, node) in snapshot.nodes.iter().enumerate() {
            let Some(element) = elements.get(&node.key) else {
                continue;
            };
            let notifications: &[&str] = if index == 0 {
                &[
                    kAXUIElementDestroyedNotification,
                    kAXValueChangedNotification,
                    kAXTitleChangedNotification,
                    kAXLayoutChangedNotification,
                    kAXSelectedChildrenChangedNotification,
                ]
            } else if index <= MAX_AX_OBSERVED_ELEMENTS
                && (!node.actions.is_empty() || node.value.is_some())
            {
                &[
                    kAXUIElementDestroyedNotification,
                    kAXValueChangedNotification,
                ]
            } else {
                &[]
            };
            for notification in notifications {
                if let Some(key) = self.register(element, notification) {
                    keys.push(key);
                }
            }
        }
        keys
    }

    pub(super) fn register(
        &mut self,
        element: &AxElement,
        notification: &str,
    ) -> Option<(AxIdentity, String)> {
        let identity = AxIdentity(element.clone());
        let key = (identity, notification.to_string());
        if let Some(registration) = self.registrations.get_mut(&key) {
            registration.references = registration.references.saturating_add(1);
            return Some(key);
        }
        let notification_string = CFString::new(notification);
        let context = core::ptr::from_ref(&*self.context)
            .cast_mut()
            .cast::<core::ffi::c_void>();
        let result = unsafe {
            AXObserverAddNotification(
                self.raw,
                element.as_concrete_TypeRef(),
                notification_string.as_concrete_TypeRef(),
                context,
            )
        };
        if result != kAXErrorSuccess && result != kAXErrorNotificationAlreadyRegistered {
            return None;
        }
        self.registrations.insert(
            key.clone(),
            ObserverRegistration {
                element: element.clone(),
                references: 1,
            },
        );
        Some(key)
    }

    pub(super) fn unregister_keys(&mut self, keys: &[(AxIdentity, String)]) {
        for key in keys {
            if self.base_keys.contains(key) {
                if let Some(registration) = self.registrations.get_mut(key) {
                    registration.references = registration.references.saturating_sub(1).max(1);
                }
                continue;
            }
            let remove = self.registrations.get_mut(key).is_some_and(|registration| {
                registration.references = registration.references.saturating_sub(1);
                registration.references == 0
            });
            if !remove {
                continue;
            }
            if let Some(registration) = self.registrations.remove(key) {
                let notification = CFString::new(&key.1);
                unsafe {
                    let _ = AXObserverRemoveNotification(
                        self.raw,
                        registration.element.as_concrete_TypeRef(),
                        notification.as_concrete_TypeRef(),
                    );
                }
            }
        }
    }
}

impl Drop for AxObserver {
    fn drop(&mut self) {
        unsafe {
            self.run_loop
                .remove_source(&self.source, kCFRunLoopDefaultMode);
        }
    }
}

pub(super) unsafe extern "C" fn ax_observer_callback(
    _observer: AXObserverRef,
    element: AXUIElementRef,
    notification: core_foundation::string::CFStringRef,
    refcon: *mut core::ffi::c_void,
) {
    if refcon.is_null() {
        return;
    }
    let context: &AxObserverContext = unsafe { &*refcon.cast::<AxObserverContext>() };
    if element.is_null() || notification.is_null() {
        context.overflow.store(true, Ordering::Relaxed);
        return;
    }
    let notification = unsafe { CFString::wrap_under_get_rule(notification) };
    // Retain until the owning worker drains this bounded queue.
    if context
        .sender
        .try_send((
            AxIdentity(unsafe { AxElement::wrap_under_get_rule(element) }),
            notification.to_string(),
        ))
        .is_err()
    {
        context.overflow.store(true, Ordering::Relaxed);
    }
}
