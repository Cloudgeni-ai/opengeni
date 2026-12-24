//! Sandboxes leaving a host on its way out: a wake moves one only once
//! nothing of it is left to store, and the host sees to that meanwhile.

use std::sync::Arc;
use std::time::Duration;

use compute_host::protocol::{ErrorCode, Id, LevelName, Reply, Request};
use compute_host::{Directory, Going, HostConfig};
use tokio::sync::Semaphore;
use tokio::time::sleep;

use super::fleet::{Gated, OPEN, adopt_as, code, config, hand_off, hosts};
use super::{Lab, NEVER, PAUSE_SOON, id};

/// A host whose archives each wait for a permit of `archives`.
async fn gated(archives: &Arc<Semaphore>, change: impl FnOnce(&mut HostConfig)) -> Lab {
    let root = Lab::root();
    let store = Gated {
        inner: Directory::new(root.join("shelf")),
        claims: Arc::new(Semaphore::new(OPEN)),
        archives: Arc::clone(archives),
    };
    Lab::start_stored_configured(root, Arc::default(), store, change).await
}

async fn leave_as(lab: &Lab, id: Id, going: Going) -> Reply {
    lab.client
        .call(&Request::HandOff {
            id,
            owner_epoch: 1,
            awake: going.awake,
            keep_memory: going.keep_memory,
            leaving: going.leaving,
            once_stored: going.once_stored,
        })
        .await
        .unwrap()
}

/// As a wake asks a draining host.
pub async fn leave(lab: &Lab, id: Id) -> Reply {
    let going = Going {
        awake: false,
        keep_memory: true,
        leaving: true,
        once_stored: true,
    };
    leave_as(lab, id, going).await
}

/// Waits until sandbox `id` sleeps with a step under way: stored, as the
/// host does of its own for one that is to leave.
async fn being_stored(lab: &Lab, id: Id) {
    lab.wait_until("it to be stored", |status| {
        let held = Lab::sandbox(status, id);
        held.level == LevelName::Saved && held.step.is_some()
    })
    .await;
}

/// A sandbox a wake finds asleep on a draining host, but not all in the
/// store, is not moved: the wake has it at once where it is, and nobody
/// waits for the upload. The host then stores it with its programs as soon
/// as it next sleeps, whatever its rules say; a wake in the midst of that
/// has it at once too. Once it is all stored it goes, without a step more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_moves_a_sandbox_only_once_it_is_all_stored() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let archives = Arc::new(Semaphore::new(0));
        let one = gated(&archives, |_| {}).await;
        let sandbox = id(2);
        one.create(sandbox, PAUSE_SOON).await;
        one.run(sandbox, &["set kept"]).await;
        for stored_meanwhile in [false, true] {
            if stored_meanwhile {
                being_stored(&one, sandbox).await;
            } else {
                one.wait_level(sandbox, LevelName::Paused).await;
            }
            assert_eq!(
                code(&leave(&one, sandbox).await),
                Some(ErrorCode::Busy),
                "refused at once, with the store taking nothing"
            );
            assert_eq!(one.run(sandbox, &["get"]).await, ["kept"]);
        }
        assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));

        archives.add_permits(OPEN);
        one.wait_level(sandbox, LevelName::Archived).await;
        one.wait_until("nothing under way", |status| {
            Lab::sandbox(status, sandbox).step.is_none()
        })
        .await;
        assert!(one.current(sandbox).await.memory_saved, "programs and all");
        assert_eq!(leave(&one, sandbox).await, Reply::Done);
        assert_eq!(one.status().await.sandboxes, Vec::new());
        one.assert_clean();
    })
    .await
    .expect("nothing waits for the store");
}

/// What was stored so is whole: the host it goes to wakes it with its
/// programs. One woken there keeps its rules: it is stored no more unasked.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_made_ready_to_leave_wakes_elsewhere_with_its_programs() {
    let (one, two, _shelf) = hosts().await;
    let sandbox = id(3);
    one.create(sandbox, PAUSE_SOON).await;
    one.run(sandbox, &["set kept", "write on-disk"]).await;
    assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
    one.wait_until("it to be stored", |status| {
        let held = Lab::sandbox(status, sandbox);
        held.level == LevelName::Archived && held.step.is_none()
    })
    .await;
    assert_eq!(leave(&one, sandbox).await, Reply::Done);
    let adopted = adopt_as(&two, sandbox, 2, config(PAUSE_SOON), true).await;
    assert_eq!(adopted, Reply::Done);
    assert_eq!(
        two.run(sandbox, &["get", "disk"]).await,
        ["kept", "on-disk"]
    );
    two.wait_level(sandbox, LevelName::Paused).await;
    sleep(Duration::from_millis(300)).await;
    assert_eq!(two.current(sandbox).await.level, LevelName::Paused);
    one.assert_clean();
    two.assert_clean();
}

/// A sandbox its host was told is to leave, and that was woken too often to
/// be stored, is let go by a wake all the same once that is long enough
/// ago, however often it was told since: it then waits for the upload, no
/// longer than for any hand-off, and once a wake has taken it back none
/// waits again for as long.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_never_stored_is_let_go_by_a_wake_now_and_then() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let archives = Arc::new(Semaphore::new(0));
        let (unwakeable, within) = (Duration::from_millis(100), Duration::from_secs(4));
        let one = gated(&archives, |config| {
            config.hand_off_unwakeable = unwakeable;
            config.leaves_within = within;
        })
        .await;
        let sandbox = id(4);
        one.create(sandbox, PAUSE_SOON).await;
        one.run(sandbox, &["set kept"]).await;
        for _ in 0..2 {
            assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
            sleep(within / 2).await;
        }
        being_stored(&one, sandbox).await;

        // The store takes nothing: a wake cancels it as any hand-off.
        let taken_back = async {
            sleep(unwakeable * 5).await;
            assert!(matches!(one.wake(sandbox).await, Reply::Woken { .. }));
        };
        let (left, ()) = tokio::join!(leave(&one, sandbox), taken_back);
        assert!(
            matches!(&left, Reply::Error { message, .. } if message.contains("was cancelled")),
            "it went, until a wake cancelled that: {left:?}"
        );
        being_stored(&one, sandbox).await;
        let refused = leave(&one, sandbox).await;
        assert!(
            matches!(&refused, Reply::Error { message, .. } if message.contains("not all in the store")),
            "not again at once: {refused:?}"
        );
        archives.add_permits(OPEN);
        one.wait_level(sandbox, LevelName::Archived).await;
        one.assert_clean();
    })
    .await
    .expect("the hand-offs end");
}

/// Once a host is told that it stays, none of the sandboxes it had told to
/// leave is stored for that any more, also when no copy of it was ever
/// whole: each sleeps as its rules say. Asked for again, it is stored again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_of_a_host_that_stays_sleeps_as_its_rules_say_again() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let archives = Arc::new(Semaphore::new(0));
        let one = gated(&archives, |_| {}).await;
        let sandboxes = [id(6), id(9)];
        for sandbox in sandboxes {
            one.create(sandbox, PAUSE_SOON).await;
            one.run(sandbox, &["set kept"]).await;
            assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
            // The upload never ends, and each wake cancels it.
            for _ in 0..2 {
                being_stored(&one, sandbox).await;
                assert_eq!(one.run(sandbox, &["get"]).await, ["kept"]);
            }
        }
        assert_eq!(one.client.call(&Request::Stay).await.unwrap(), Reply::Done);
        for sandbox in sandboxes {
            for _ in 0..3 {
                assert_eq!(one.run(sandbox, &["get"]).await, ["kept"]);
                one.wait_level(sandbox, LevelName::Paused).await;
                sleep(Duration::from_millis(300)).await;
                let held = one.current(sandbox).await;
                assert_eq!((held.level, held.step), (LevelName::Paused, None));
            }
        }
        let sandbox = sandboxes[0];
        assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
        assert_eq!(one.run(sandbox, &["get"]).await, ["kept"]);
        being_stored(&one, sandbox).await;
        archives.add_permits(OPEN);
        one.wait_level(sandbox, LevelName::Archived).await;
        one.assert_clean();
    })
    .await
    .expect("nothing waits for the store");
}

/// A sandbox stored once for having been told to leave is stored no more:
/// woken on that host again, as after it was taken back, it sleeps as its
/// rules say, however recently it was asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_all_stored_once_sleeps_as_its_rules_say_again() {
    let one = gated(&Arc::new(Semaphore::new(OPEN)), |_| {}).await;
    let sandbox = id(7);
    one.create(sandbox, PAUSE_SOON).await;
    one.run(sandbox, &["set kept"]).await;
    assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
    one.wait_until("it to be all stored", |status| {
        let held = Lab::sandbox(status, sandbox);
        held.level == LevelName::Archived && held.step.is_none()
    })
    .await;
    assert_eq!(one.run(sandbox, &["get"]).await, ["kept"]);
    one.wait_level(sandbox, LevelName::Paused).await;
    sleep(Duration::from_millis(300)).await;
    let held = one.current(sandbox).await;
    assert_eq!((held.level, held.step), (LevelName::Paused, None));
    one.assert_clean();
}

/// What a hand-off stores while it is under way does not count as the
/// host's own try to make a sandbox ready: one whose hand-off a wake
/// cancels, however late, is stored when it next sleeps, to go at a wake
/// after that.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_whose_hand_off_a_wake_cancels_is_stored_when_it_next_sleeps() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let archives = Arc::new(Semaphore::new(0));
        let within = Duration::from_secs(2);
        let one = gated(&archives, |config| {
            config.hand_off_unwakeable = Duration::from_millis(100);
            config.leaves_within = within;
        })
        .await;
        let sandbox = id(8);
        one.create(sandbox, PAUSE_SOON).await;
        one.run(sandbox, &["set kept"]).await;
        one.wait_level(sandbox, LevelName::Paused).await;
        assert_eq!(code(&leave(&one, sandbox).await), Some(ErrorCode::Busy));
        // Overdue now, it goes with all of it left to store.
        sleep(within).await;
        let taken_back = async {
            being_stored(&one, sandbox).await;
            sleep(within).await;
            assert!(matches!(one.wake(sandbox).await, Reply::Woken { .. }));
        };
        let (left, ()) = tokio::join!(leave(&one, sandbox), taken_back);
        assert!(
            matches!(&left, Reply::Error { message, .. } if message.contains("was cancelled")),
            "it went, until a wake cancelled that: {left:?}"
        );
        being_stored(&one, sandbox).await;
        archives.add_permits(OPEN);
        one.wait_level(sandbox, LevelName::Archived).await;
        assert_eq!(leave(&one, sandbox).await, Reply::Done);
        one.assert_clean();
    })
    .await
    .expect("the hand-off ends");
}

/// A sandbox taken off a draining host even while it is awake is not taken
/// back by a wake as soon as in another hand-off: the wake is refused past
/// that time too, and so when only one joining it asks so. A hand-off asked
/// for meanwhile waits for the same one, and both are done together.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hand_off_that_empties_a_host_outlasts_the_wakes_that_would_cancel_another() {
    tokio::time::timeout(Duration::from_secs(60), async {
        let archives = Arc::new(Semaphore::new(0));
        let unwakeable = Duration::from_millis(100);
        let one = gated(&archives, |config| config.hand_off_unwakeable = unwakeable).await;
        let sandbox = id(2);
        one.create(sandbox, NEVER).await;
        one.run(sandbox, &["set kept"]).await;
        one.sleep_to(sandbox, LevelName::Paused).await;
        one.wait_level(sandbox, LevelName::Paused).await;
        // One that says nothing of leaving, joined by one that empties the
        // host.
        let empty = Going {
            awake: true,
            leaving: true,
            ..Going::default()
        };
        let (first, second) = (hand_off(&one, sandbox, 1), leave_as(&one, sandbox, empty));
        let wakes = async {
            one.wait_until("the hand-off to begin", |status| {
                status
                    .sandboxes
                    .iter()
                    .any(|held| held.id == sandbox && held.step.is_some())
            })
            .await;
            sleep(unwakeable * 5).await;
            for _ in 0..3 {
                assert_eq!(
                    code(&one.wake(sandbox).await),
                    Some(ErrorCode::Busy),
                    "a wake past the time another hand-off refuses it for"
                );
            }
            archives.add_permits(OPEN);
        };
        let (first, second, ()) = tokio::join!(first, second, wakes);
        assert_eq!((first, second), (Reply::Done, Reply::Done));
        assert_eq!(one.status().await.sandboxes, Vec::new());
        one.assert_clean();
    })
    .await
    .expect("the hand-offs end");
}
