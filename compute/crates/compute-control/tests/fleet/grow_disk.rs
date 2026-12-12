//! Growing a sandbox's disk where it is (ADR 49): its owner lengthens it
//! in place and its row takes the longer disk, with nothing handed off or
//! ended. An owner that cannot now (busy, short of disk, or from before
//! this request) is answered as such, never with a hand-off.

use compute_protocol::host::{ErrorCode, Reply, Request};
use serde_json::{Value, json};

use super::support::{Act, Fleet, id};

async fn grow(fleet: &Fleet, sandbox: &str, disk_mib: u32) -> (u16, Value) {
    fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/grow-disk"),
            json!({ "disk_mib": disk_mib }),
        )
        .await
}

/// The owner is asked to grow the disk where it is, under the sandbox's
/// owner epoch; the row takes the longer disk and keeps its host, owner
/// epoch and the rest of its shape. Asking for no more than it has asks
/// nothing of the host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_owned_sandboxs_disk_grows_where_it_is_with_nothing_handed_off() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (_, before) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;

    let (status, grown) = grow(&fleet, &sandbox, 16_384).await;
    assert_eq!(status, 200, "{grown}");
    assert_eq!(grown["config"]["disk_mib"], 16_384);
    assert_eq!(grown["host"], before["host"], "it stays where it is");
    assert_eq!(grown["owner_epoch"], before["owner_epoch"]);
    assert_eq!(grown["config"]["vcpus"], before["config"]["vcpus"]);
    let asked: Vec<_> = a
        .seen()
        .into_iter()
        .filter_map(|seen| match seen.envelope.request {
            Request::GrowDisk { disk_mib, .. } => Some((disk_mib, seen.envelope.sent.owner_epoch)),
            _ => None,
        })
        .collect();
    assert_eq!(
        asked,
        [(16_384, before["owner_epoch"].as_u64())],
        "asked once, under its owner epoch"
    );
    let ops = a.ops();
    assert!(!ops.contains(&"hand_off"), "{ops:?}");
    assert_eq!(a.holds(id(&sandbox)), Some(1));
    let (_, read) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(read["config"]["disk_mib"], 16_384, "the row keeps it");

    let (status, same) = grow(&fleet, &sandbox, 8_192).await;
    assert_eq!(status, 200, "{same}");
    assert_eq!(same["config"]["disk_mib"], 16_384, "a disk never shrinks");
    assert_eq!(a.ops().len(), ops.len(), "the host was not asked");
}

/// What an owner says it cannot do now reaches the caller as such, the
/// row unchanged, and nothing handed off: a host from before this request
/// (which cannot read it), one busy with the sandbox, and one whose disk
/// cannot take the longer disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_owner_that_cannot_grow_the_disk_now_is_answered_without_a_hand_off() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (_, before) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    for (code, message, status, answered) in [
        (
            ErrorCode::Invalid,
            "invalid request: unknown variant `grow_disk`",
            503,
            "unavailable",
        ),
        (ErrorCode::Busy, "sandbox is busy", 409, "busy"),
        (
            ErrorCode::HostFull,
            "host full: sandbox needs 8 GiB of disk",
            503,
            "no_capacity",
        ),
    ] {
        a.behave(move |envelope| match envelope.request {
            Request::GrowDisk { .. } => Act::Reply(Reply::Error {
                code,
                message: message.into(),
            }),
            _ => Act::Ordinary,
        });
        let (got, refused) = grow(&fleet, &sandbox, 16_384).await;
        assert_eq!(
            (got, &refused["code"]),
            (status, &json!(answered)),
            "{refused}"
        );
    }
    let ops = a.ops();
    assert!(!ops.contains(&"hand_off"), "{ops:?}");
    assert_eq!(a.holds(id(&sandbox)), Some(1));
    let (_, after) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(after["config"], before["config"], "the row is unchanged");
    assert_eq!(after["owner_epoch"], before["owner_epoch"]);
}

/// One nobody owns takes the longer disk in its row at once, without
/// asking a host, and its next wake takes it up with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_nobody_owns_takes_the_longer_disk_at_its_next_wake() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (status, moved) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/move"), json!({}))
        .await;
    assert_eq!(status, 200, "{moved}");
    let asked = a.ops().len();

    let (status, grown) = grow(&fleet, &sandbox, 16_384).await;
    assert_eq!(status, 200, "{grown}");
    assert_eq!(grown["config"]["disk_mib"], 16_384);
    assert_eq!(a.ops().len(), asked, "{:?}", a.ops());

    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_eq!(status, 200, "{woken}");
    let adopted: Vec<_> = a
        .seen()
        .into_iter()
        .filter_map(|seen| match seen.envelope.request {
            Request::Adopt { config, .. } => Some(config.disk_mib),
            _ => None,
        })
        .collect();
    assert_eq!(adopted.last(), Some(&Some(16_384)), "{adopted:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_growth_out_of_bounds_or_of_an_unknown_sandbox_is_refused() {
    let fleet = Fleet::start().await;
    let _a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (status, refused) = grow(&fleet, &sandbox, 0).await;
    assert_eq!(
        (status, &refused["code"]),
        (400, &json!("invalid")),
        "{refused}"
    );
    let (status, refused) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/grow-disk"),
            json!({ "disk_mib": 16_384, "awake": true }),
        )
        .await;
    assert!((400..500).contains(&status), "unknown fields: {refused}");
    let (status, deleted) = fleet.delete(&format!("/v1/sandboxes/{sandbox}")).await;
    assert!(status == 204 || status == 200, "{deleted}");
    let (status, missing) = grow(&fleet, &sandbox, 16_384).await;
    assert_eq!(
        (status, &missing["code"]),
        (404, &json!("not_found")),
        "{missing}"
    );
}
