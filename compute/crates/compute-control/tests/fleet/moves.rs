//! Moving sandboxes between hosts: to a named host, off a host for the
//! next wake to place, and off a draining host.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use compute_control::service::Service;
use compute_control::store::{Arriving, MemoryStore, Store as _};
use compute_protocol::fleet::Capacity;
use compute_protocol::host::{ErrorCode, PriorityName, Reply, Request};
use serde_json::{Value, json};

use super::support::{
    Act, FakeHost, Fleet, OPERATOR_KEY, TEAM, counted, given_up, id, roomy, until,
};

async fn operator(fleet: &Fleet, method: reqwest::Method, path: &str) -> (u16, Value) {
    fleet.call(method, path, Some(OPERATOR_KEY), None).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_to_a_named_host_hands_off_then_adopts_there_and_fences_the_old_owner() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    assert_eq!(a.holds(id(&sandbox)), Some(1));
    let b = fleet.host("host-b.example").await;

    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_eq!(status, 200, "{moved}");
    assert_eq!(moved["host"], "host-b.example", "{moved}");
    let epoch = moved["owner_epoch"].as_u64().unwrap();
    assert!(epoch > 1, "{moved}");
    assert_eq!(a.holds(id(&sandbox)), None);
    assert_eq!(b.holds(id(&sandbox)), Some(epoch));
    assert!(a.ops().contains(&"hand_off"), "{:?}", a.ops());
    // Handed off, its archive is its latest state, memory and all.
    assert_eq!(b.adopts(id(&sandbox)), [false]);
    // An archive the old owner finishes late lands nowhere.
    assert!(a.try_archive(id(&sandbox), 1).await.is_err());
    // Moving it to where it is changes nothing.
    let (status, again) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_eq!((status, again["owner_epoch"].as_u64()), (200, Some(epoch)));
}

/// A hand-off can take minutes (the owner archives first), far longer than
/// a host accepts a request for. The named host still adopts: its adopt
/// carries that host's renewal as it stands once the hand-off is done.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_whose_hand_off_outlasts_the_request_window_still_adopts_on_the_named_host() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    // Five renewals are a second here; the hand-off takes about ten.
    b.refuse_older_than(5);
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::After(Duration::from_secs(2)),
        _ => Act::Ordinary,
    });
    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_eq!(status, 200, "{moved}");
    assert_eq!(moved["host"], "host-b.example", "{moved}");
    let epoch = moved["owner_epoch"].as_u64().unwrap();
    assert_eq!(b.holds(id(&sandbox)), Some(epoch));
    assert_eq!(a.holds(id(&sandbox)), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_without_a_target_leaves_it_for_its_next_wake_to_place() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (status, moved) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/move"), json!({}))
        .await;
    assert_eq!(status, 200, "{moved}");
    assert_eq!(moved["host"], Value::Null, "{moved}");
    assert_eq!(a.holds(id(&sandbox)), None);

    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_eq!(status, 200, "{woken}");
    assert_eq!(woken["host"], "host-a.example", "{woken}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    let epoch = row["owner_epoch"].as_u64().unwrap();
    assert_eq!(a.holds(id(&sandbox)), Some(epoch));
    assert!(epoch > 1, "adopted under a raised epoch: {row}");
}

/// A named host that refuses a move as full holds nothing of the sandbox.
/// The move fails without leaving it owned by that host (where nothing
/// could reach it until a wake repaired it), and a second move there,
/// while that host has reported nothing new, fails before the owner hands
/// anything off, so that sandbox stays where it is under the same epoch,
/// also when the full host is of another class than its owner.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_a_full_host_refuses_leaves_no_owner_that_never_took_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let first = fleet.create(json!({})).await;
    let second = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    b.restarts_in_place_as(|info| info.cpu_template = "other".into());
    until(
        Duration::from_secs(10),
        "b is of another class",
        async || {
            let (_, hosts) = operator(&fleet, reqwest::Method::GET, "/v1/hosts").await;
            hosts
                .as_array()
                .unwrap()
                .iter()
                .any(|host| host["name"] == "host-b.example" && host["cpu_template"] == "other")
        },
    )
    .await;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::HostFull,
            message: "no room".into(),
        }),
        _ => Act::Ordinary,
    });
    let to_b = json!({ "to": "host-b.example" });

    let (status, refused) = fleet
        .post(&format!("/v1/sandboxes/{first}/move"), to_b.clone())
        .await;
    assert_eq!(status, 503, "{refused}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{first}")).await;
    assert!(
        row["host"].is_null(),
        "not left to the host that refused it: {row}"
    );
    assert_eq!((a.holds(id(&first)), b.holds(id(&first))), (None, None));
    let (status, state) = fleet.get(&format!("/v1/sandboxes/{first}/state")).await;
    assert_eq!(status, 200, "{state}");

    let (_, before) = fleet.get(&format!("/v1/sandboxes/{second}")).await;
    let handed_off = |ops: Vec<&str>| ops.iter().filter(|op| **op == "hand_off").count();
    let hand_offs = handed_off(a.ops());
    let (status, refused) = fleet
        .post(&format!("/v1/sandboxes/{second}/move"), to_b)
        .await;
    assert_eq!(status, 503, "{refused}");
    let (_, after) = fleet.get(&format!("/v1/sandboxes/{second}")).await;
    assert_eq!(
        (&after["host"], &after["owner_epoch"]),
        (&before["host"], &before["owner_epoch"]),
        "{after}"
    );
    assert_eq!(handed_off(a.ops()), hand_offs);
    assert_eq!(a.holds(id(&second)), before["owner_epoch"].as_u64());

    // The first one's next wake places it on a host with room.
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{first}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-a.example")));
}

/// A move whose adopt the named host fails without refusing it outright
/// (broken, busy) does not leave the sandbox owned by that host either:
/// asked to hand it off again, a host that never took it answers that it
/// holds nothing, which clears the owner, and the next wake places it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_whose_adopt_fails_leaves_no_owner_that_never_took_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Broken,
            message: "the adopt failed".into(),
        }),
        _ => Act::Ordinary,
    });
    let (status, failed) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_ne!(status, 200, "{failed}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert!(row["host"].is_null(), "not left to b: {row}");
    assert_eq!(b.holds(id(&sandbox)), None);
    // Its next wake places it where there is room.
    b.behave(|envelope| match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::HostFull,
            message: "no room".into(),
        }),
        _ => Act::Ordinary,
    });
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_eq!(status, 200, "{woken}");
    assert_eq!(woken["host"], "host-a.example", "{woken}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(a.holds(id(&sandbox)), row["owner_epoch"].as_u64());
}

/// A wake that finds no host to place a sandbox nobody owns on (its only
/// host is draining, say, or restarting) waits for one, as it does for a
/// full or unreachable owner, instead of failing at once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_with_no_host_to_place_on_waits_for_one() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (status, drained) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    )
    .await;
    assert_eq!(status, 200, "{drained}");
    assert_eq!(a.holds(id(&sandbox)), None);
    let live = async |want: &str| {
        let (_, hosts) = operator(&fleet, reqwest::Method::GET, "/v1/hosts").await;
        hosts
            .as_array()
            .unwrap()
            .iter()
            .any(|host| host["name"] == "host-a.example" && host["state"] == json!(want))
    };
    until(
        Duration::from_secs(5),
        "the view sees it draining",
        async || live("draining").await,
    )
    .await;

    let woken = {
        let fleet = &fleet;
        let path = format!("/v1/sandboxes/{sandbox}/wake");
        async move { fleet.post(&path, json!({})).await }
    };
    let back = async {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let (status, _) = operator(
            &fleet,
            reqwest::Method::POST,
            "/v1/hosts/host-a.example/undrain",
        )
        .await;
        assert_eq!(status, 204);
    };
    let ((status, woken), ()) = tokio::join!(woken, back);
    assert_eq!(status, 200, "{woken}");
    assert_eq!(woken["host"], "host-a.example", "{woken}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(a.holds(id(&sandbox)), row["owner_epoch"].as_u64());
}

/// A sandbox's state is what its owner says of it now, and with no owner
/// it is in the store alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandboxs_state_is_what_its_owner_says_of_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let path = format!("/v1/sandboxes/{sandbox}/state");
    let (status, state) = fleet.get(&path).await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(
        state,
        json!({
            "host": "host-a.example",
            "level": "running",
            "step": null,
            "generation": 1,
        })
    );
    assert!(matches!(
        a.seen().last().unwrap().envelope.request,
        Request::Status
    ));

    // Its host says nothing of it under its owner epoch, as before it
    // takes it up: that is for later.
    let wrong = a.holds(id(&sandbox)).unwrap() + 1;
    a.hold(id(&sandbox), wrong);
    let (status, refused) = fleet.get(&path).await;
    assert_eq!(status, 503, "{refused}");

    let (status, moved) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/move"), json!({}))
        .await;
    assert_eq!(status, 200, "{moved}");
    let (status, state) = fleet.get(&path).await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(
        state,
        json!({ "host": null, "level": "remote", "step": null, "generation": null })
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_draining_host_hands_its_sandboxes_off_and_gets_nothing_new_until_undrained() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let first = fleet.create(json!({})).await;
    let second = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;

    let (status, drained) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    )
    .await;
    assert_eq!(status, 200, "{drained}");
    assert_eq!(drained, json!({ "moved": 2, "left": 0 }));
    assert_eq!((a.holds(id(&first)), a.holds(id(&second))), (None, None));
    let state = |hosts: &Value, name: &str| {
        hosts
            .as_array()
            .unwrap()
            .iter()
            .find(|host| host["name"] == name)
            .map(|host| host["state"].clone())
    };
    super::support::until(
        std::time::Duration::from_secs(5),
        "the view sees it draining",
        async || {
            let (_, hosts) = operator(&fleet, reqwest::Method::GET, "/v1/hosts").await;
            state(&hosts, "host-a.example") == Some(json!("draining"))
        },
    )
    .await;

    // Placement passes it by, for creates and for the moved sandboxes'
    // next wakes.
    for _ in 0..4 {
        let created = fleet.create(json!({})).await;
        assert!(b.holds(id(&created)).is_some());
    }
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{first}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));

    let (status, _) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/undrain",
    )
    .await;
    assert_eq!(status, 204);
    super::support::until(
        std::time::Duration::from_secs(5),
        "the view sees it live again",
        async || {
            let (_, hosts) = operator(&fleet, reqwest::Method::GET, "/v1/hosts").await;
            state(&hosts, "host-a.example") == Some(json!("live"))
        },
    )
    .await;
}

/// A drained host whose lease lapses, given up on and registering again,
/// comes back draining: a host on its way out takes nothing new until an
/// operator undrains it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drained_host_given_up_on_comes_back_draining_until_undrained() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let b = fleet.host("host-b.example").await;
    let (status, drained) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    )
    .await;
    assert_eq!(status, 200, "{drained}");
    let listed = async || {
        let (_, hosts) = operator(&fleet, reqwest::Method::GET, "/v1/hosts").await;
        hosts
            .as_array()
            .unwrap()
            .iter()
            .find(|host| host["name"] == "host-a.example")
            .map(|host| host["state"].clone())
    };

    // Its lease lapses (a network break, or a fence that reset it), and it
    // registers again.
    let old = a.epoch();
    a.renewing(false);
    given_up(&fleet, &a).await;
    until(
        Duration::from_secs(5),
        "the view sees it lost",
        async || listed().await == Some(json!("lost")),
    )
    .await;
    a.renewing(true);
    until(Duration::from_secs(5), "it registers again", async || {
        a.epoch() > old && counted(&fleet, &a).await
    })
    .await;
    until(
        Duration::from_secs(5),
        "the view sees it back",
        async || listed().await == Some(json!("draining")),
    )
    .await;
    for _ in 0..4 {
        let created = fleet.create(json!({})).await;
        assert!(b.holds(id(&created)).is_some(), "placed on the live host");
    }

    let (status, _) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/undrain",
    )
    .await;
    assert_eq!(status, 204);
    until(
        Duration::from_secs(5),
        "the view sees it live",
        async || listed().await == Some(json!("live")),
    )
    .await;
}

/// A sandbox something keeps awake stays on a draining host, counted
/// left, until a drain asks for those too; then its owner hands it off
/// awake, and its next wake places it elsewhere. A move can ask the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drain_asked_to_moves_the_sandboxes_that_stay_awake_too() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let kept = fleet.create(json!({})).await;
    let watched = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    // As a host does for a sandbox held awake, unless told to go awake.
    a.behave(|envelope| match envelope.request {
        Request::HandOff { awake: false, .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Busy,
            message: "awake".into(),
        }),
        _ => Act::Ordinary,
    });
    let drain = |body: Option<Value>| {
        fleet.call(
            reqwest::Method::POST,
            "/v1/hosts/host-a.example/drain",
            Some(OPERATOR_KEY),
            body,
        )
    };
    assert_eq!(drain(None).await, (200, json!({ "moved": 0, "left": 2 })));
    assert_eq!(
        drain(Some(json!({}))).await,
        (200, json!({ "moved": 0, "left": 2 }))
    );
    assert!(a.holds(id(&kept)).is_some());

    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{kept}/move"),
            json!({ "to": "host-b.example", "awake": true }),
        )
        .await;
    assert_eq!((status, &moved["host"]), (200, &json!("host-b.example")));
    assert_eq!(
        drain(Some(json!({ "awake": true }))).await,
        (200, json!({ "moved": 1, "left": 0 }))
    );
    assert_eq!((a.holds(id(&kept)), a.holds(id(&watched))), (None, None));
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{watched}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));
    assert!(b.holds(id(&watched)).is_some());
    let (status, refused) = drain(Some(json!({ "awake": "yes" }))).await;
    assert_eq!(status, 422, "{refused}");
}

/// Waits until the view has host `name` draining.
async fn seen_draining(fleet: &Fleet, name: &str) {
    until(
        Duration::from_secs(5),
        "the view sees it draining",
        async || {
            let (_, hosts) = operator(fleet, reqwest::Method::GET, "/v1/hosts").await;
            hosts
                .as_array()
                .unwrap()
                .iter()
                .any(|host| host["name"] == name && host["state"] == "draining")
        },
    )
    .await;
}

fn count(host: &FakeHost, op: &str) -> usize {
    host.ops().iter().filter(|seen| **seen == op).count()
}

/// A wake that arrives while a draining host hands its sandbox off joins
/// the hand-off and runs on another host. The old host is not asked to
/// wake it and is given no new ownership of it, and the copy counts as
/// whole whichever of the two hears of the hand-off first.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wake_during_a_drains_hand_off_joins_it_and_runs_elsewhere() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    // Each answers once the copy is stored, the drain's and the wake's.
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::After(Duration::from_secs(2)),
        _ => Act::Ordinary,
    });
    let drain = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    );
    let wake = async {
        until(
            Duration::from_secs(5),
            "the drain asks for it",
            async || count(&a, "hand_off") == 1,
        )
        .await;
        seen_draining(&fleet, "host-a.example").await;
        fleet
            .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
            .await
    };
    let ((status, drained), (answered, woken)) = tokio::join!(drain, wake);
    assert_eq!((status, drained), (200, json!({ "moved": 1, "left": 0 })));
    assert_eq!((answered, &woken["host"]), (200, &json!("host-b.example")));
    assert_eq!(a.holds(id(&sandbox)), None);
    assert!(b.holds(id(&sandbox)).is_some());
    assert_eq!((count(&a, "wake"), count(&a, "adopt")), (0, 0));
    assert_eq!(b.adopts(id(&sandbox)), [false], "adopted once, as whole");
    let left: Vec<bool> = a
        .seen()
        .iter()
        .filter_map(|seen| match seen.envelope.request {
            Request::HandOff { leaving, .. } => Some(leaving),
            _ => None,
        })
        .collect();
    assert_eq!(left, [true, true], "both say the host is on its way out");
}

/// A sandbox in use whenever a drain looks stays, but leaves at a wake once
/// its host has it all stored: no drain has to catch it asleep, and it does
/// not come back. Until then each wake has it where it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_woken_again_and_again_leaves_a_draining_host() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let b = fleet.host("host-b.example").await;
    // As a host that finds it in use, or not all stored.
    let stored = Arc::new(AtomicBool::new(false));
    let all = Arc::clone(&stored);
    a.behave(move |envelope| match envelope.request {
        Request::HandOff { .. } if all.load(Ordering::SeqCst) => Act::Ordinary,
        Request::HandOff { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Busy,
            message: "not now".into(),
        }),
        _ => Act::Ordinary,
    });
    let wake = async || {
        let (status, woken) = fleet
            .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
            .await;
        assert_eq!(status, 200, "{woken}");
        woken["host"].as_str().unwrap().to_owned()
    };
    assert_eq!(wake().await, "host-a.example");
    let (status, drained) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    )
    .await;
    assert_eq!((status, drained), (200, json!({ "moved": 0, "left": 1 })));
    seen_draining(&fleet, "host-a.example").await;
    for _ in 0..3 {
        assert_eq!(wake().await, "host-a.example", "not all stored");
    }
    stored.store(true, Ordering::SeqCst);
    for _ in 0..3 {
        assert_eq!(wake().await, "host-b.example");
    }
    assert_eq!(a.holds(id(&sandbox)), None);
    assert!(b.holds(id(&sandbox)).is_some());
    assert_eq!(count(&a, "adopt"), 0);
    let asked: Vec<(bool, bool, bool)> = a
        .seen()
        .iter()
        .filter_map(|seen| match seen.envelope.request {
            Request::HandOff {
                leaving,
                once_stored,
                keep_memory,
                ..
            } => Some((leaving, once_stored, keep_memory)),
            _ => None,
        })
        .collect();
    assert_eq!(asked[0], (true, false, false), "the drain's");
    assert_eq!(
        asked[1..],
        [(true, true, true); 4],
        "a wake asks for it only once nothing is left to store"
    );
}

/// With no other host to go to, a sandbox a drain left wakes where it is,
/// unasked to leave. A drain asked for those in use too empties the host
/// all the same: each is stored, awake or not, and waits in the store for a
/// host that can take it. It is not given back to the draining one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_drain_asked_to_empties_a_host_with_no_other_to_go_to() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { awake: false, .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Busy,
            message: "awake".into(),
        }),
        _ => Act::Ordinary,
    });
    let drain = |body: Value| {
        fleet.call(
            reqwest::Method::POST,
            "/v1/hosts/host-a.example/drain",
            Some(OPERATOR_KEY),
            Some(body),
        )
    };
    assert_eq!(
        drain(json!({})).await,
        (200, json!({ "moved": 0, "left": 1 }))
    );
    seen_draining(&fleet, "host-a.example").await;
    let path = format!("/v1/sandboxes/{sandbox}/wake");
    let (status, woken) = fleet.post(&path, json!({})).await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-a.example")));
    assert_eq!(count(&a, "hand_off"), 1, "the drain's alone");

    assert_eq!(
        drain(json!({ "awake": true })).await,
        (200, json!({ "moved": 1, "left": 0 }))
    );
    assert_eq!(a.holds(id(&sandbox)), None);
    let room = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        fleet.host("host-b.example").await
    };
    let ((status, woken), b) = tokio::join!(fleet.post(&path, json!({})), room);
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));
    assert_eq!(b.adopts(id(&sandbox)), [false], "from a whole copy");
    assert_eq!(count(&a, "adopt"), 0);
}

/// A draining owner that holds nothing of its sandbox any more is not
/// given it back from the archive, also while no other host can take it: it
/// is taken off that owner at once, and the wake waits for a host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_draining_owner_that_lost_its_sandbox_is_not_given_it_again() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    a.archive(id(&sandbox), 1).await;
    // The drain finds it in use.
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::Busy,
            message: "awake".into(),
        }),
        _ => Act::Ordinary,
    });
    let (_, drained) = operator(
        &fleet,
        reqwest::Method::POST,
        "/v1/hosts/host-a.example/drain",
    )
    .await;
    assert_eq!(drained, json!({ "moved": 0, "left": 1 }));
    seen_draining(&fleet, "host-a.example").await;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } | Request::Wake { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::NotFound,
            message: "no such sandbox".into(),
        }),
        _ => Act::Ordinary,
    });
    let path = format!("/v1/sandboxes/{sandbox}/wake");
    let wake = fleet.post(&path, json!({}));
    let room = async {
        until(Duration::from_secs(5), "it to have no owner", async || {
            let row = fleet.store.sandbox(id(&sandbox)).await.unwrap().unwrap();
            row.ownership.owner.is_none()
        })
        .await;
        fleet.host("host-b.example").await
    };
    let ((status, woken), b) = tokio::join!(wake, room);
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));
    assert!(b.holds(id(&sandbox)).is_some());
    assert_eq!(count(&a, "adopt"), 0);
}

/// A second drain of a host is refused as busy while one runs, and goes
/// ahead once that is over.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_drain_of_a_host_is_refused_while_one_runs() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    fleet.create(json!({})).await;
    a.behave(|envelope| match envelope.request {
        Request::HandOff { .. } => Act::After(Duration::from_secs(1)),
        _ => Act::Ordinary,
    });
    let drain = || {
        operator(
            &fleet,
            reqwest::Method::POST,
            "/v1/hosts/host-a.example/drain",
        )
    };
    let second = async {
        until(
            Duration::from_secs(5),
            "the first asks for the sandbox",
            async || count(&a, "hand_off") == 1,
        )
        .await;
        drain().await
    };
    let ((status, drained), (refused, why)) = tokio::join!(drain(), second);
    assert_eq!((status, drained), (200, json!({ "moved": 1, "left": 0 })));
    assert_eq!((refused, &why["code"]), (409, &json!("busy")), "{why}");
    assert!(
        why.to_string().contains("already being drained"),
        "says why: {why}"
    );
    assert_eq!(count(&a, "hand_off"), 1, "it asked for nothing");
    assert_eq!(drain().await, (200, json!({ "moved": 0, "left": 0 })));
}

/// A hand-off its host answers as done after someone else who asked for it
/// cleared the owner is done; one after which the same host took the
/// sandbox up again says so, rather than that done was unexpected.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hand_off_done_while_the_row_moved_on_says_what_became_of_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    for taken_up_again in [false, true] {
        let sandbox = fleet.create(json!({})).await;
        // The second to ask hears it is done well after the first.
        let asked = AtomicUsize::new(0);
        a.behave(move |envelope| match envelope.request {
            Request::HandOff { .. } if asked.fetch_add(1, Ordering::SeqCst) == 1 => {
                Act::ReplyAfter(Duration::from_secs(4), Reply::Done)
            }
            Request::HandOff { .. } => Act::After(Duration::from_millis(500)),
            _ => Act::Ordinary,
        });
        let before = count(&a, "hand_off");
        let path = format!("/v1/sandboxes/{sandbox}/move");
        let first = async {
            let moved = fleet.post(&path, json!({})).await;
            if taken_up_again {
                let (status, woken) = fleet
                    .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
                    .await;
                assert_eq!(
                    (status, &woken["host"]),
                    (200, &json!("host-a.example")),
                    "{woken}"
                );
            }
            moved
        };
        let second = async {
            until(
                Duration::from_secs(5),
                "the first asks for the sandbox",
                async || count(&a, "hand_off") == before + 1,
            )
            .await;
            fleet.post(&path, json!({})).await
        };
        let ((status, moved), (late, answered)) = tokio::join!(first, second);
        assert_eq!(status, 200, "{moved}");
        if taken_up_again {
            assert_eq!(
                (late, &answered["code"]),
                (503, &json!("unavailable")),
                "{answered}"
            );
            assert!(
                answered.to_string().contains("took it up again"),
                "{answered}"
            );
        } else {
            assert_eq!((late, &answered["host"]), (200, &Value::Null), "{answered}");
        }
    }
}

/// A fleet whose `host-a.example` drains with these four sandboxes, each in
/// use when the drain looked and ready to go since, and whose
/// `host-b.example` has room for one of them and refuses more.
async fn room_for_one_of_four() -> (Fleet, FakeHost, FakeHost, Vec<String>) {
    let fleet = Fleet::start().await;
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

/// Of four sandboxes woken at once on a draining host, with room for one
/// elsewhere, one goes and the rest wake where they are, each with its
/// programs. Handed off without a place, three had nowhere to run: the
/// draining host is given nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_more_sandboxes_leave_a_draining_host_than_others_have_room_for() {
    let (fleet, a, b, sandboxes) = room_for_one_of_four().await;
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
    let (fleet, a, b, sandboxes) = room_for_one_of_four().await;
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
    let (fleet, a, b, sandboxes) = room_for_one_of_four().await;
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
    let kept = async {
        until(Duration::from_secs(5), "a place to be kept", async || {
            places(&fleet).await.len() == 1
        })
        .await;
    };
    let services: [&Service<MemoryStore>; 1] = [service];
    let (hosts, ()) = tokio::join!(woken_at(&services, &sandboxes[..1]), kept);
    assert_eq!(hosts, [a.id()], "it stays");
    assert_eq!(places(&fleet).await, []);
    until(Duration::from_secs(5), "the view to follow", async || {
        service.view().kept(id(&sandboxes[0])).is_none()
    })
    .await;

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
