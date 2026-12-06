//! Moving sandboxes between hosts: to a named host, off a host for the
//! next wake to place, and off a draining host.

use std::time::Duration;

use compute_protocol::host::{ErrorCode, Reply, Request};
use serde_json::{Value, json};

use super::support::{Act, Fleet, OPERATOR_KEY, counted, given_up, id, until};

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
