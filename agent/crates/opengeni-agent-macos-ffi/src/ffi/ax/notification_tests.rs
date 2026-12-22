use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use accessibility_sys::{kAXLayoutChangedNotification, kAXValueChangedNotification};
use core_foundation::string::CFString;

use super::worker::{
    ax_observer_callback, AxIdentity, AxObserverContext, AxWorkerState, StoredSnapshot,
};
use super::*;

fn fixture() -> (AxWorkerState, AxObserverContext) {
    let (sender, notification_rx) = mpsc::sync_channel(MAX_PENDING_AX_NOTIFICATIONS);
    let overflow = Arc::new(AtomicBool::new(false));
    let state = AxWorkerState {
        // Creating an AX proxy sends no actions or permission prompts.
        app: AxElement::application(0),
        next_snapshot: 0,
        snapshots: HashMap::new(),
        observer: None,
        notification_rx,
        notification_overflow: Arc::clone(&overflow),
    };
    (state, AxObserverContext { sender, overflow })
}

fn snapshot(element: i32, kind: MacTargetKind) -> StoredSnapshot {
    StoredSnapshot {
        snapshot_id: format!("snapshot-{element}"),
        target: MacTargetInfo {
            kind,
            process_id: 0,
            process_generation: "fixture".to_string(),
            application_id: None,
            application_name: "Fixture".to_string(),
            title: "Synthetic window".to_string(),
            bounds: None,
            focused: false,
            window_id: None,
            ax_window: None,
        },
        elements: HashMap::new(),
        notification_keys: vec![(
            AxIdentity(AxElement::application(element)),
            kAXValueChangedNotification.to_string(),
        )],
    }
}

#[test]
fn distinct_ax_proxies_share_notification_identity() {
    let first = AxIdentity(AxElement::application(1));
    let second = AxIdentity(AxElement::application(1));
    assert_ne!(
        first.0.as_concrete_TypeRef(),
        second.0.as_concrete_TypeRef()
    );
    let keys = HashSet::from([(first, kAXValueChangedNotification.to_string())]);
    assert!(keys.contains(&(second, kAXValueChangedNotification.to_string())));
}

#[test]
fn background_window_change_preserves_unrelated_window_but_not_app_snapshot() {
    let (mut state, context) = fixture();
    state
        .snapshots
        .insert("foreground".to_string(), snapshot(1, MacTargetKind::Window));
    state
        .snapshots
        .insert("background".to_string(), snapshot(2, MacTargetKind::Window));
    state.snapshots.insert(
        "application".to_string(),
        snapshot(3, MacTargetKind::Application),
    );
    context
        .sender
        .send((
            AxIdentity(AxElement::application(2)),
            kAXValueChangedNotification.to_string(),
        ))
        .unwrap();
    state.pump_notifications();
    assert_eq!(state.snapshots.len(), 1);
    assert!(state.snapshots.contains_key("foreground"));
    // The surviving target still expires as soon as its own state changes.
    context
        .sender
        .send((
            AxIdentity(AxElement::application(1)),
            kAXValueChangedNotification.to_string(),
        ))
        .unwrap();
    state.pump_notifications();
    assert!(state.snapshots.is_empty());
}

#[test]
fn unknown_or_shared_notification_sources_fail_closed() {
    let (mut state, context) = fixture();
    for key in ["first", "second"] {
        state
            .snapshots
            .insert(key.to_string(), snapshot(1, MacTargetKind::Window));
    }
    context
        .sender
        .send((
            AxIdentity(AxElement::application(1)),
            kAXValueChangedNotification.to_string(),
        ))
        .unwrap();
    state.pump_notifications();
    assert!(state.snapshots.is_empty());
    state
        .snapshots
        .insert("first".to_string(), snapshot(1, MacTargetKind::Window));
    context
        .sender
        .send((
            AxIdentity(AxElement::application(9)),
            kAXLayoutChangedNotification.to_string(),
        ))
        .unwrap();
    state.pump_notifications();
    assert!(state.snapshots.is_empty());
}

#[test]
fn callback_overflow_invalidates_even_an_unrelated_target() {
    let (mut state, context) = fixture();
    let element = state.app.as_concrete_TypeRef();
    state
        .snapshots
        .insert("first".to_string(), snapshot(0, MacTargetKind::Window));
    state
        .snapshots
        .insert("other".to_string(), snapshot(1, MacTargetKind::Window));
    let notification = CFString::new(kAXValueChangedNotification);
    for _ in 0..=MAX_PENDING_AX_NOTIFICATIONS {
        unsafe {
            ax_observer_callback(
                core::ptr::null_mut(),
                element,
                notification.as_concrete_TypeRef(),
                core::ptr::from_ref(&context).cast_mut().cast(),
            );
        }
    }
    assert!(context.overflow.load(Ordering::Relaxed));
    state.pump_notifications();
    assert!(state.snapshots.is_empty());
    assert!(!context.overflow.load(Ordering::Relaxed));
}
