use super::*;
use crate::store::MemoryStore;

fn sample(tick: u64, spare: bool) -> Sample {
    Sample {
        key: "a".repeat(64),
        now: tick * 10000,
        after: Duration::from_secs(1800),
        every: Duration::from_secs(10),
        spare,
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
        let mut state = None;
        for i in from..to {
            assert_eq!(
                checkpoint(&store, &lease, &mut state, Some(sample(i, i != 75))).await,
                i == 180
            );
        }
        if to == 280 {
            assert!(!checkpoint(&store, &lease, &mut state, None).await);
        }
    }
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
