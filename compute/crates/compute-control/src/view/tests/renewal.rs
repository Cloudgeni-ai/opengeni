use super::*;

#[test]
fn recovery_keeps_capacity_visible_but_cannot_extend_spare() {
    let view = View::new(1, SILENT_AFTER);
    view.apply(&[host(1)]);
    view.apply(&[host(2)]);
    assert!(view.group_snapshot(|_| true).1.is_some());
    for count in 3..100 {
        view.apply(&[HostRow {
            renewed_capacity: false,
            ..host(count)
        }]);
        let (hosts, expiry) = view.group_snapshot(|_| true);
        assert_eq!(hosts.len(), 1);
        assert_eq!(expiry, None);
    }
    view.apply(&[host(100)]);
    assert!(view.group_snapshot(|_| true).1.is_some());
}

#[test]
fn delayed_success_does_not_refresh_shrink_evidence() {
    let view = View::new(1, SILENT_AFTER);
    view.apply(&[host(1)]);
    let started = Instant::now().checked_sub(SILENT_AFTER).unwrap();
    view.apply_since(&[host(2)], started);
    let (hosts, expiry) = view.group_snapshot(|_| true);
    assert_eq!(hosts.len(), 1);
    assert!(expiry.unwrap() <= Instant::now());
    view.apply_all_since(&[host(3)], started);
    view.apply(&[host(3)]);
    assert!(view.group_snapshot(|_| true).1.unwrap() <= Instant::now());
    view.apply(&[host(4)]);
    assert!(view.group_snapshot(|_| true).1.unwrap() > Instant::now());
}

#[test]
fn shrink_needs_renewals_not_just_successful_reads() {
    let view = View::new(1, SILENT_AFTER);
    let fresh = || {
        view.group_snapshot(|_| true)
            .1
            .is_some_and(|until| until > Instant::now())
    };
    view.apply(&[host(1)]);
    view.apply(&[host(1)]);
    assert!(!fresh());
    view.apply(&[host(2)]);
    assert!(fresh());
    let expired = Instant::now().checked_sub(SILENT_AFTER).unwrap();
    view.write().read_at = Some(expired);
    assert!(!fresh());
    view.write().renewed.insert(HostId(1), expired);
    view.apply(&[]);
    assert!(!fresh());
    view.apply(&[host(3)]);
    assert!(fresh());
    view.write().renewed.clear();
    view.apply(&[host(3)]);
    assert!(!fresh());
    view.apply(&[host(4)]);
    assert!(fresh());
    view.apply(&[HostRow {
        epoch: HostEpoch(2),
        ..host(5)
    }]);
    assert!(!fresh());
    assert_eq!(view.group(|_| true).len(), 1);
}
