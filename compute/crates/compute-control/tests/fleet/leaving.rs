//! Sandboxes leaving a draining host, each only for a place kept for it on
//! another, and the host taken back.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use compute_control::service::{Failure, Reached, Service, Settings};
use compute_control::store::{Arriving, MemoryStore, PlacementStore as _, Store as _};
use compute_fleet::HostState;
use compute_protocol::fleet::Capacity;
use compute_protocol::host::{ErrorCode, PriorityName, Reply, Request};
use serde_json::json;

use super::moves::{count, operator, seen_draining};
use super::support::{Act, FakeHost, Fleet, TEAM, id, roomy, until};

/// A fleet whose `host-a.example` drains with these four sandboxes, each in
/// use when the drain looked and ready to go since, and whose
/// `host-b.example` has room for one of them and refuses more.
async fn room_for_one_of_four(
    adjust: impl FnOnce(&mut Settings),
) -> (Fleet, FakeHost, FakeHost, Vec<String>) {
    let fleet = Fleet::start_with(None, adjust).await;
    let a = fleet.host("host-a.example").await;
    let mut sandboxes = Vec::new();
    for _ in 0..4 {
        sandboxes.push(fleet.create(json!({})).await);
    }
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Busy,
            message: "awake".into(),
        }),
        _ => Act::Ordinary,
    });
    let b = fleet.host("host-b.example").await;
    let first = fleet.store.sandbox(id(&sandboxes[0])).await.unwrap();
    let needs = u64::from(first.unwrap().spec.config.memory_mib);
    b.set_capacity(Capacity {
        memory_free_mib: needs,
        ..roomy()
    });
    let adopted = AtomicUsize::new(0);
    b.behave(move |envelope| match envelope.request {
        Request::Adopt { .. } if adopted.fetch_add(1, Ordering::SeqCst) > 0 => {
            Act::Reply(Reply::Error {
                code: ErrorCode::HostFull,
                message: "no room".into(),
            })
        }
        _ => Act::Ordinary,
    });
    let drain = "/v1/hosts/host-a.example/drain";
    let (_, drained) = operator(&fleet, reqwest::Method::POST, drain).await;
    assert_eq!(drained, json!({ "moved": 0, "left": 4 }));
    ready(&fleet.running.service, needs).await;
    // Each takes a while, so that all are under way at once.
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::After(Duration::from_millis(500)),
        _ => Act::Ordinary,
    });
    (fleet, a, b, sandboxes)
}

/// Waits until `service` sees `host-a.example` drain and that
/// `host-b.example` has `free` MiB.
async fn ready(service: &Service<MemoryStore>, free: u64) {
    until(Duration::from_secs(5), "the view to follow", async || {
        let view = service.view();
        view.named("host-a.example")
            .is_some_and(|known| view.draining(known.target.host))
            && view
                .named("host-b.example")
                .is_some_and(|known| known.capacity.memory_free_mib == free)
    })
    .await;
}

/// Wakes `sandboxes` at once, in turn through each of `services`; the hosts
/// they run on.
async fn woken_at(services: &[&Service<MemoryStore>], sandboxes: &[String]) -> Vec<u64> {
    let wakes = sandboxes.iter().enumerate().map(|(at, sandbox)| {
        services[at % services.len()].wake(TEAM, id(sandbox), PriorityName::Interactive)
    });
    let mut hosts: Vec<u64> = futures::future::join_all(wakes)
        .await
        .into_iter()
        .map(|woken| woken.expect("each runs somewhere").row)
        .map(|row| row.ownership.owner.expect("it is owned").0)
        .collect();
    hosts.sort_unstable();
    hosts
}

async fn wake(service: &Service<MemoryStore>, sandbox: &str) -> Result<Reached, Failure> {
    Box::pin(service.wake(TEAM, id(sandbox), PriorityName::Interactive)).await
}

/// How often `host` was asked to hand a sandbox off since the drain, which
/// asked it once for each of the four.
fn asked_to_leave(host: &FakeHost) -> usize {
    count(host, "hand_off") - 4
}

/// Lets `wake` go on until `seen`, and then has its caller hang up.
async fn hangs_up_once(
    wake: impl Future<Output = Result<Reached, Failure>>,
    what: &str,
    seen: impl AsyncFnMut() -> bool,
) {
    tokio::select! {
        woken = wake => panic!("it waits for the hand-off: {woken:?}"),
        () = until(Duration::from_secs(5), what, seen) => {}
    }
}

/// Refused as busy, `wait` from now.
fn busy_after(wait: Duration) -> Act {
    Act::ReplyAfter(
        wait,
        Reply::Error {
            code: ErrorCode::Busy,
            message: "not now".into(),
        },
    )
}

fn now_ms() -> u64 {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    u64::try_from(now.unwrap().as_millis()).unwrap()
}

fn host_full() -> Reply {
    Reply::Error {
        code: ErrorCode::HostFull,
        message: "no room".into(),
    }
}

/// The one place kept, which is `sandbox`'s.
async fn place_of(fleet: &Fleet, sandbox: &str) -> Arriving {
    let places = places(fleet).await;
    assert_eq!(places.len(), 1, "{places:?}");
    assert_eq!(places[0].sandbox, id(sandbox));
    places[0]
}

async fn places(fleet: &Fleet) -> Vec<Arriving> {
    let rows = fleet.store.hosts_changed(0).await.unwrap();
    rows.into_iter().flat_map(|row| row.arriving).collect()
}

/// Waits until `kept` places are kept, as the store and `service` have it.
async fn kept(fleet: &Fleet, sandboxes: &[String], kept: usize) {
    let what = format!("{kept} places to be kept");
    until(Duration::from_secs(5), &what, async || {
        let view = fleet.running.service.view();
        let seen = |sandbox: &&String| view.kept(id(sandbox)).is_some();
        places(fleet).await.len() == kept && sandboxes.iter().filter(seen).count() == kept
    })
    .await;
}

/// Of four sandboxes woken at once on a draining host, with room for one
/// elsewhere, one goes and the rest wake where they are, each with its
/// programs. Handed off without a place, three had nowhere to run: the
/// draining host is given nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_more_sandboxes_leave_a_draining_host_than_others_have_room_for() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let hosts = woken_at(&[&fleet.running.service], &sandboxes).await;
    assert_eq!(hosts, [a.id(), a.id(), a.id(), b.id()]);
    let moved: Vec<bool> = (sandboxes.iter())
        .flat_map(|sandbox| b.adopts(id(sandbox)))
        .collect();
    assert_eq!(moved, [false], "one, and not from its files alone");
    assert_eq!((count(&a, "adopt"), count(&a, "restart")), (0, 0));
}

/// The same with the wakes at two replicas, neither of which has read what
/// the other keeps.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_replicas_together_let_no_more_leave_than_others_have_room_for() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let other = fleet.replica().await;
    let free = |known: compute_control::view::Known| known.capacity.memory_free_mib;
    let needs = fleet.running.service.view().named(b.name()).map(free);
    ready(&other.service, needs.unwrap()).await;
    let hosts = woken_at(&[&fleet.running.service, &other.service], &sandboxes).await;
    assert_eq!(hosts, [a.id(), a.id(), a.id(), b.id()]);
    assert_eq!(count(&b, "adopt"), 1);
}

/// A place kept for a sandbox that stays after all is given up at once, and
/// the next has it: one its host refuses to let go, or whose hand-off is
/// cancelled. One that went keeps its place only until its host counts it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_place_kept_for_a_sandbox_that_stays_is_given_up() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let service = &fleet.running.service;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::ReplyAfter(
            Duration::from_millis(500),
            Reply::Error {
                code: ErrorCode::Busy,
                message: "the hand-off was cancelled".into(),
            },
        ),
        _ => Act::Ordinary,
    });
    let services: [&Service<MemoryStore>; 1] = [service];
    let (hosts, ()) = tokio::join!(
        woken_at(&services, &sandboxes[..1]),
        kept(&fleet, &sandboxes, 1)
    );
    assert_eq!(hosts, [a.id()], "it stays");
    assert_eq!(places(&fleet).await, []);
    kept(&fleet, &sandboxes, 0).await;

    a.behave(|_| Act::Ordinary);
    assert_eq!(woken_at(&[service], &sandboxes[1..2]).await, [b.id()]);
    let ran = now_ms();
    let place = place_of(&fleet, &sandboxes[1]).await;
    assert!(
        (ran + 1000..=ran + 3000).contains(&place.until_ms),
        "kept for three seconds more, not for minutes: {} ms",
        i128::from(place.until_ms) - i128::from(ran)
    );
}

/// Not when another wake of it prolonged the place since: that one still
/// relies on it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_place_another_wake_prolonged_outlasts_one_that_found_its_sandbox_to_stay() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let service = &fleet.running.service;
    let asked = AtomicUsize::new(0);
    a.behave(move |envelope| match envelope.request {
        // The first is refused, once the second is under way.
        Request::HandOff { .. } if asked.fetch_add(1, Ordering::SeqCst) == 0 => {
            busy_after(Duration::from_secs(2))
        }
        Request::HandOff { .. } => Act::After(Duration::from_secs(4)),
        Request::Wake { .. } => busy_after(Duration::from_secs(4)),
        _ => Act::Ordinary,
    });
    let services: [&Service<MemoryStore>; 1] = [service];
    let first = woken_at(&services, &sandboxes[..1]);
    let second = async {
        until(Duration::from_secs(5), "the first to ask", async || {
            asked_to_leave(&a) == 1
        })
        .await;
        woken_at(&[service], &sandboxes[..1]).await
    };
    let refused = async {
        // The first is past its refusal when it asks for a wake.
        until(Duration::from_secs(8), "the first's refusal", async || {
            count(&a, "wake") == 1
        })
        .await;
        assert_eq!(asked_to_leave(&a), 2, "the second waits for its own");
        assert_eq!(places(&fleet).await.len(), 1, "kept for the second");
    };
    let (first, second, ()) = tokio::join!(first, second, refused);
    assert_eq!((first, second), (vec![b.id()], vec![b.id()]));
}

/// Nor when it is not known whether the sandbox stays, as when the owner's
/// answer is lost: it may have left.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_place_outlasts_a_hand_off_whose_end_is_not_known() {
    let (fleet, a, _b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(3);
    })
    .await;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Unavailable,
            message: "the agent is starting".into(),
        }),
        Request::Wake { .. } => busy_after(Duration::from_secs(3)),
        _ => Act::Ordinary,
    });
    let woken = wake(&fleet.running.service, &sandboxes[0]).await;
    assert!(matches!(woken, Err(Failure::Unavailable(_))), "{woken:?}");
    assert_eq!(asked_to_leave(&a), 1);
    kept(&fleet, &sandboxes, 1).await;
}

/// Two callers wake one sandbox, and the later hangs up in the midst of the
/// hand-off: the place stays, as the first still relies on it. Another
/// sandbox woken then runs where it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_caller_who_hangs_up_leaves_the_place_to_another_of_the_same_sandbox() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let service = &fleet.running.service;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::After(Duration::from_secs(4)),
        _ => Act::Ordinary,
    });
    let others = async {
        kept(&fleet, &sandboxes, 1).await;
        let until_ms = place_of(&fleet, &sandboxes[0]).await.until_ms;
        hangs_up_once(
            wake(service, &sandboxes[0]),
            "it to be prolonged",
            async || asked_to_leave(&a) == 2,
        )
        .await;
        let prolonged = place_of(&fleet, &sandboxes[0]).await.until_ms;
        assert!(prolonged > until_ms, "{prolonged} after {until_ms}");
        woken_at(&[service], &sandboxes[1..2]).await
    };
    let services: [&Service<MemoryStore>; 1] = [service];
    let (first, other) = tokio::join!(woken_at(&services, &sandboxes[..1]), others);
    assert_eq!((first, other), (vec![b.id()], vec![a.id()]));
    assert_eq!(b.adopts(id(&sandboxes[0])), [false], "with its programs");
}

/// A caller who hangs up in the midst of the hand-off and comes back once
/// it is done finds the place still kept, although another sandbox was
/// woken meanwhile: that one runs where it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_caller_who_comes_back_finds_the_place_of_its_sandbox() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let service = &fleet.running.service;
    hangs_up_once(wake(service, &sandboxes[0]), "the hand-off", async || {
        asked_to_leave(&a) == 1
    })
    .await;
    until(Duration::from_secs(5), "it to be handed off", async || {
        a.holds(id(&sandboxes[0])).is_none()
    })
    .await;
    assert_eq!(woken_at(&[service], &sandboxes[1..2]).await, [a.id()]);
    assert_eq!(woken_at(&[service], &sandboxes[..1]).await, [b.id()]);
    assert_eq!(b.adopts(id(&sandboxes[0])), [false], "with its programs");
}

/// A wake that moved its sandbox off and then found no host to take it, as
/// when the one that kept the place refuses it as full, leaves the place to
/// the next wake, and that one prolongs it: nobody owns the sandbox, so it
/// has nowhere else to go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_of_a_sandbox_between_hosts_prolongs_its_place() {
    let (fleet, _a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(3);
    })
    .await;
    let service = &fleet.running.service;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::HostFull,
            message: "no room".into(),
        }),
        _ => Act::Ordinary,
    });
    let mut last = 0;
    for _ in 0..2 {
        let woken = wake(service, &sandboxes[0]).await;
        assert!(woken.is_err(), "{woken:?}");
        let until_ms = place_of(&fleet, &sandboxes[0]).await.until_ms;
        assert!(until_ms > last + 1000, "{until_ms} after {last}");
        last = until_ms;
    }
    assert!(!b.adopts(id(&sandboxes[0]))[0], "it was moved off");
}

/// The place kept for a sandbox is room for it: when its host fails to take
/// it, that is what every caller waits on, not a full fleet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_that_fails_to_take_a_sandbox_it_kept_a_place_for_is_no_full_fleet() {
    let (fleet, _a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(4);
    })
    .await;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Unavailable,
            message: "the disk store does not answer".into(),
        }),
        _ => Act::Ordinary,
    });
    let service = &fleet.running.service;
    let wakes = (0..3).map(|_| wake(service, &sandboxes[0]));
    for woken in futures::future::join_all(wakes).await {
        assert!(matches!(woken, Err(Failure::Unavailable(_))), "{woken:?}");
    }
    assert!(count(&b, "adopt") > 0);
}

/// A host too full to take the sandbox it kept a place for is a full fleet,
/// to the caller with the turn and to those waiting behind it, also once
/// what the host reports changes and its refusal is forgotten.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_too_full_for_a_sandbox_it_kept_a_place_for_is_a_full_fleet() {
    let (fleet, _a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(4);
    })
    .await;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(host_full()),
        _ => Act::Ordinary,
    });
    let service = &fleet.running.service;
    let wakes = futures::future::join_all((0..8).map(|_| wake(service, &sandboxes[0])));
    tokio::pin!(wakes);
    let mut reports = 0;
    let woken = loop {
        tokio::select! {
            woken = &mut wakes => break woken,
            () = tokio::time::sleep(Duration::from_millis(300)) => {
                reports += 1;
                // Its room went to a sandbox it holds, once it was asked.
                if reports > 3 {
                    b.set_capacity(Capacity {
                        memory_free_mib: 0,
                        memory_reclaimable_mib: reports % 2,
                        ..roomy()
                    });
                }
            }
        }
    };
    assert!(count(&b, "adopt") > 0);
    for woken in woken {
        assert!(matches!(woken, Err(Failure::NoCapacity)), "{woken:?}");
    }
}

/// A sandbox whose owner was taken back after a drain and is full, while
/// the other host still keeps a place for it, all the room there is.
async fn full_owner_and_a_place_kept() -> (Fleet, FakeHost, FakeHost, Vec<String>) {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(4);
    })
    .await;
    let service = &fleet.running.service;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => busy_after(Duration::from_millis(800)),
        _ => Act::Ordinary,
    });
    hangs_up_once(wake(service, &sandboxes[0]), "the hand-off", async || {
        asked_to_leave(&a) == 1
    })
    .await;
    let undrain = "/v1/hosts/host-a.example/undrain";
    operator(&fleet, reqwest::Method::POST, undrain).await;
    let (view, host_a) = (service.view(), compute_fleet::HostId(a.id()));
    until(Duration::from_secs(10), "it to be taken back", async || {
        !view.draining(host_a) && view.kept(id(&sandboxes[0])).is_some()
    })
    .await;
    // The hand-off nobody waits for any more is over.
    tokio::time::sleep(Duration::from_secs(1)).await;
    a.behave(|envelope| match envelope.request {
        Request::Wake { .. } | Request::Connect { .. } => Act::Reply(host_full()),
        _ => Act::Ordinary,
    });
    (fleet, a, b, sandboxes)
}

/// An owner taken back after a drain, and full by then, hands the sandbox
/// on to the host that still keeps a place for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_owner_hands_on_to_the_place_kept_for_its_sandbox() {
    let (fleet, a, b, sandboxes) = full_owner_and_a_place_kept().await;
    let service = &fleet.running.service;
    let before = asked_to_leave(&a);
    assert_eq!(woken_at(&[service], &sandboxes[..1]).await, [b.id()]);
    assert_eq!(asked_to_leave(&a) - before, 1);
}

/// A place a silent host keeps is no room: a full owner does not hand the
/// sandbox on to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_owner_does_not_hand_on_to_a_silent_host() {
    let (fleet, a, b, sandboxes) = full_owner_and_a_place_kept().await;
    let service = &fleet.running.service;
    let (view, host_b) = (service.view(), compute_fleet::HostId(b.id()));
    b.renewing(false);
    // Judged straight after a read: only then does a host found silent stay
    // so, since the next read forgives it most of the time between the two.
    until(Duration::from_secs(10), "it to be silent", async || {
        view.apply(&[]);
        !view.heard(host_b)
    })
    .await;
    let before = asked_to_leave(&a);
    let woken = wake(service, &sandboxes[0]).await;
    assert!(matches!(woken, Err(Failure::NoCapacity)), "{woken:?}");
    assert_eq!(asked_to_leave(&a), before);
}

/// A place nobody comes back for is kept for as long as a wake may take
/// and two minutes, and then another sandbox has it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_place_nobody_comes_back_for_lapses() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|_| {}).await;
    let service = &fleet.running.service;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => busy_after(Duration::from_secs(30)),
        _ => Act::Ordinary,
    });
    let before = now_ms();
    hangs_up_once(wake(service, &sandboxes[0]), "the hand-off", async || {
        asked_to_leave(&a) == 1
    })
    .await;
    let after = now_ms();
    let place = place_of(&fleet, &sandboxes[0]).await;
    let lease = u64::try_from(service.settings().wake_within.as_millis()).unwrap() + 120_000;
    assert!(
        (before + lease..=after + lease).contains(&place.until_ms),
        "kept for {} ms",
        i128::from(place.until_ms) - i128::from(before)
    );

    // As if that long had passed.
    let store = &fleet.store;
    store.end_place(place.sandbox, now_ms()).await.unwrap();
    a.behave(|_| Act::Ordinary);
    until(Duration::from_secs(10), "another to have it", async || {
        woken_at(&[service], &sandboxes[1..2]).await == [b.id()]
    })
    .await;
}

/// A host taken back after a drain, by an operator or by the leader for
/// having been slow, is told that it stays, so that it stores its sandboxes
/// to leave no more. One that cannot be told, or is from before that
/// request, is taken back all the same; asked again, it is told again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_taken_back_is_told_that_it_stays() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let post = async |what: &str| {
        let path = format!("/v1/hosts/{}/{what}", a.name());
        operator(&fleet, reqwest::Method::POST, &path).await.0
    };
    let live = async || {
        until(Duration::from_secs(5), "the host to be live", async || {
            let known = fleet.running.service.view().named(a.name());
            known.is_some_and(|known| known.state == HostState::Live)
        })
        .await;
    };
    assert_eq!(post("drain").await, 200);
    seen_draining(&fleet, a.name()).await;
    assert_eq!(count(&a, "stay"), 0);
    assert_eq!(post("undrain").await, 204);
    assert_eq!(count(&a, "stay"), 1);
    live().await;

    for (told, code) in [(2, ErrorCode::Invalid), (3, ErrorCode::Unavailable)] {
        assert_eq!(post("drain").await, 200);
        seen_draining(&fleet, a.name()).await;
        a.behave(move |envelope| match envelope.request {
            Request::Stay => Act::Reply(Reply::Error {
                code,
                message: "not now".into(),
            }),
            _ => Act::Ordinary,
        });
        assert_eq!(post("undrain").await, 204);
        assert_eq!(count(&a, "stay"), told);
        live().await;
    }
    assert_eq!(post("undrain").await, 204);
    assert_eq!(count(&a, "stay"), 4, "told again");

    let service = &fleet.running.service;
    service
        .drain_keeping_programs(a.name(), false)
        .await
        .unwrap();
    seen_draining(&fleet, a.name()).await;
    assert!(service.take_back_slow(a.name()).await.unwrap());
    assert_eq!(count(&a, "stay"), 5);
    live().await;
    assert!(!service.take_back_slow(a.name()).await.unwrap());
    assert_eq!(count(&a, "stay"), 5, "not taken back again");
}
