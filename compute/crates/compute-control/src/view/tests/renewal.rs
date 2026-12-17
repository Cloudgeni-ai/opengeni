use super::*;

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
