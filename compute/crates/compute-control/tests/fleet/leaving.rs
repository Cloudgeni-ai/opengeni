//! Sandboxes leaving a draining host, each only for a place kept for it on
//! another, and the host taken back.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use compute_control::service::{Service, Settings};
use compute_control::store::{Arriving, MemoryStore, Store as _};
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
    let soon = std::time::SystemTime::now() + Duration::from_secs(5);
    let soon = soon
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    assert!(
        (places(&fleet).await.iter()).all(|place| u128::from(place.until_ms) < soon),
        "it is no longer kept for minutes"
    );
}

/// A wake that ends without its sandbox running gives up the place it had
/// kept, and the next sandbox has it: one whose caller goes away in the
/// midst of the hand-off, and one that runs out of time then. The first
/// goes to that place too once it is woken again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_given_up_gives_its_place_up() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(3);
    })
    .await;
    let path = |at: usize| format!("/v1/sandboxes/{}/wake", sandboxes[at]);
    // No hand-off ends in time.
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::ReplyAfter(
            Duration::from_secs(30),
            Reply::Error {
                code: ErrorCode::Busy,
                message: "the hand-off was cancelled".into(),
            },
        ),
        _ => Act::Ordinary,
    });
    {
        let (path, body) = (path(0), json!({}));
        let wake = fleet.post(&path, body);
        tokio::pin!(wake);
        tokio::select! {
            answered = &mut wake => panic!("it waits for the hand-off: {answered:?}"),
            () = kept(&fleet, &sandboxes, 1) => {}
        }
        // Its caller hangs up.
    }
    kept(&fleet, &sandboxes, 0).await;

    let (status, answered) = fleet.post(&path(1), json!({})).await;
    assert_eq!(
        (status, &answered["code"]),
        (503, &json!("unavailable")),
        "{answered}"
    );
    assert_eq!(count(&a, "wake"), 0, "neither was woken where it is");
    kept(&fleet, &sandboxes, 0).await;

    a.behave(|_| Act::Ordinary);
    let (status, woken) = fleet.post(&path(2), json!({})).await;
    assert_eq!((status, &woken["host"]), (200, &json!(b.name())), "{woken}");
}

/// So does a wake that moved its sandbox off and then found no host to
/// take it, as when the one that kept the place refuses it as full.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_that_moved_a_sandbox_off_and_could_not_place_it_gives_its_place_up() {
    let (fleet, _a, b, sandboxes) = room_for_one_of_four(|settings| {
        settings.wake_within = Duration::from_secs(3);
    })
    .await;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::HostFull,
            message: "no room".into(),
        }),
        _ => Act::Ordinary,
    });
    let path = format!("/v1/sandboxes/{}/wake", sandboxes[0]);
    let (status, answered) = fleet.post(&path, json!({})).await;
    assert_eq!(status, 503, "{answered}");
    assert_eq!(b.adopts(id(&sandboxes[0])), [false], "it was moved off");
    kept(&fleet, &sandboxes, 0).await;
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
