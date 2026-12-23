#[test]
fn every_attempt_round_trips_through_a_bigint() {
    for attempt in [0, 1, u64::MAX / 2, u64::MAX / 2 + 1, u64::MAX] {
        assert_eq!(super::nonce_of(super::nonce(attempt)), attempt);
    }
    assert!(
        super::nonce(u64::MAX) < 0,
        "the upper half is stored, not refused"
    );
}
