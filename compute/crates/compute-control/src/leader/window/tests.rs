use super::*;
use crate::store::MemoryStore;

fn sample(tick: u64, spare: bool) -> Sample {
    Sample {
        key: "a".repeat(64),
        now: tick * 10000,
        poll_started: tick * 10000,
        after: Duration::from_secs(1800),
        every: Duration::from_secs(10),
        spare,
        candidate: true,
    }
}

#[test]
fn interrupted_spare_needs_full_duration_coverage_and_quiet_tail() {
    for (holds, expected) in [
        (70..87, true),
        (70..88, false),
        (170..171, false),
        (180..181, false),
    ] {
        let mut window = Window::default();
        for i in 0..=180 {
            assert_eq!(
                window.observe(sample(i, !holds.contains(&i))),
                i == 180 && expected
            );
        }
    }
}

#[test]
fn stale_duplicate_backward_changed_and_missing_looks_do_not_buy_time() {
    for tick in [179, 150, 182, 10000] {
        let mut window = Window::default();
        for i in 0..180 {
            assert!(!window.observe(sample(i, true)));
        }
        assert!(!window.observe(sample(tick, true)));
        assert_eq!(window.start, tick * 10000);
    }
    let mut window = Window::default();
    for i in (0..=180).step_by(2) {
        assert!(!window.observe(sample(i, true)));
    }
    assert!(!window.observe(Sample {
        key: "changed".into(),
        ..sample(181, true)
    }));
    assert_eq!(window.start, 1_810_000);
}

#[tokio::test]
async fn restart_resumes_but_consumption_and_growth_reset_the_window() {
    let store = MemoryStore::new();
    for (from, to) in [(0, 91), (91, 181), (181, 280), (280, 370)] {
        let lease = Mutex::new(store.try_lead().await.unwrap().unwrap());
        let mut state = claim(&store, &lease).await;
        for i in from..to {
            let mut current = sample(i, i != 75);
            if i == from && i > 0 {
                current.now -= 1000;
                current.poll_started = current.now;
            }
            assert_eq!(
                checkpoint(&store, &lease, &mut state, Some(current)).await,
                i == 180
            );
        }
        if to == 280 {
            assert!(!checkpoint(&store, &lease, &mut state, None).await);
        }
    }
}

#[test]
fn one_interval_can_cover_a_short_window() {
    for secs in [5, 10] {
        let mut window = Window::default();
        for now in [0, 10_250] {
            assert_eq!(
                window.observe(Sample {
                    now,
                    after: Duration::from_secs(secs),
                    ..sample(0, true)
                }),
                now > 0
            );
        }
    }
}

#[tokio::test]
async fn unavailable_reset_cannot_revive_a_missed_poll() {
    let store = MemoryStore::new();
    let mut state = Window::default();
    for i in 0..179 {
        assert!(!state.observe(sample(i, true)));
    }
    // The last poll took four seconds. The next one fails before it can
    // advance the revision. An eight-second-old result is already stale.
    assert!(!state.observe(Sample {
        now: 1_794_000,
        ..sample(179, true)
    }));
    let mut lead = store.try_lead().await.unwrap().unwrap();
    store
        .save_window(&mut lead, &serde_json::to_string(&state).unwrap())
        .await
        .unwrap();
    drop(lead);
    let lease = Mutex::new(store.try_lead().await.unwrap().unwrap());
    let mut restored = claim(&store, &lease).await;
    assert!(restored.is_some());
    assert!(
        !checkpoint(
            &store,
            &lease,
            &mut restored,
            Some(Sample {
                now: 1_802_000,
                ..sample(180, true)
            })
        )
        .await
    );
    assert_eq!(restored.unwrap().start, 1_802_000);
}

#[test]
fn mature_history_waits_for_an_idle_candidate() {
    let mut window = Window::default();
    for i in 0..=180 {
        assert!(!window.observe(Sample {
            candidate: false,
            ..sample(i, true)
        }));
    }
    assert!(window.observe(sample(181, true)));
}

#[tokio::test]
async fn leader_interrupted_during_growth_cannot_pass_on_its_predecessors_checkpoint() {
    let store = MemoryStore::new();
    let lease = Mutex::new(store.try_lead().await.unwrap().unwrap());
    assert!(!checkpoint(&store, &lease, &mut None, Some(sample(1, true))).await);
    drop(lease);
    let interrupted = Mutex::new(store.try_lead().await.unwrap().unwrap());
    assert!(claim(&store, &interrupted).await.is_some());
    drop(interrupted);
    let successor = Mutex::new(store.try_lead().await.unwrap().unwrap());
    assert!(claim(&store, &successor).await.is_none());
}

#[test]
fn million_looks_have_bounded_history() {
    let mut window = Window::default();
    for i in 0..1_000_000 {
        assert!(!window.observe(sample(i, i % 3 != 0)));
    }
    assert_eq!(window.runs.len(), MAX_RUNS);
    assert!(serde_json::to_string(&window).unwrap().len() < 4096);
}
