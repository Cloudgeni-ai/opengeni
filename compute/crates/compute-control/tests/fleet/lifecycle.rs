//! Registering, renewing, and a sandbox's life on one host: create, wake,
//! connect, list, delete; refusals and keys.

use std::time::Duration;

use compute_fleet::HostId;
use compute_protocol::fleet::{Capacity, HostInfo, REGISTER_PATH, Register, Registered};
use compute_protocol::host::{ErrorCode, Reply, Request};
use reqwest::Method;
use serde_json::json;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

use crate::support::{
    Act, FakeHost, Fleet, KEY, OPERATOR_KEY, OTHER_KEY, connect, id, op_name, roomy, until,
};

#[tokio::test]
async fn a_host_registers_renews_and_the_operator_sees_it_live() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let (status, hosts) = fleet
        .call(Method::GET, "/v1/hosts", Some(OPERATOR_KEY), None)
        .await;
    assert_eq!(status, 200, "{hosts}");
    assert_eq!(hosts[0]["name"], "host-a.example");
    assert_eq!(hosts[0]["state"], "live");
    assert_eq!(hosts[0]["epoch"], host.epoch());

    // Renewals are accepted: the stamp on the service's requests rises.
    let view = std::sync::Arc::clone(fleet.running.service.view());
    let first = view.target(HostId(host.id())).unwrap().seq;
    until(
        Duration::from_secs(3),
        "a renewal is accepted",
        async || {
            view.target(HostId(host.id()))
                .is_some_and(|target| target.seq > first)
        },
    )
    .await;

    let (status, _) = fleet.call(Method::GET, "/v1/hosts", Some(KEY), None).await;
    assert_eq!(status, 403, "hosts are for the operator only");
}

#[tokio::test]
async fn a_registration_is_answered_again_and_refused_while_the_last_is_live() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let epoch = host.epoch();
    // Another copy of the attempt gets the answer the first got.
    match host.register_again().await {
        Registered::Registered { epoch: again, .. } => assert_eq!(again, epoch),
        other @ Registered::StillLive { .. } => panic!("{other:?}"),
    }
    // A new attempt waits for the live registration to lapse.
    assert!(matches!(
        host.register().await,
        Registered::StillLive { .. }
    ));
    assert_eq!(host.epoch(), epoch);
}

#[tokio::test]
async fn a_host_registers_only_under_a_name_its_certificate_carries() {
    let fleet = Fleet::start().await;
    let url = format!("https://{}{REGISTER_PATH}", fleet.running.hosts);
    let body = Register {
        host: None,
        attempt: 1,
        info: HostInfo {
            name: "host-c.example".into(),
            address: "127.0.0.1:1".into(),
            zone: "zone-a".into(),
            profile: "nested".into(),
            cpu_template: "none".into(),
            memory_mib: 1024,
            cpu_millis: 64_000,
            disk_mib: 1024,
            offers: Vec::new(),
            boot: None,
            keeps_memory: false,
        },
        capacity: roomy(),
        held: Vec::new(),
    };
    let other = reqwest::Client::builder()
        .use_preconfigured_tls(fleet.pki.host_client("host-b.example"))
        .build()
        .unwrap();
    let response = other.post(&url).json(&body).send().await.unwrap();
    assert_eq!(response.status(), 403);
}

#[tokio::test]
async fn a_sandbox_is_created_woken_connected_to_listed_and_deleted() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({ "purpose": "test" })).await;
    let path = format!("/v1/sandboxes/{sandbox}");
    let (status, row) = fleet.get(&path).await;
    assert_eq!(status, 200, "{row}");
    assert_eq!(row["host"], "host-a.example");
    let owner_epoch = row["owner_epoch"].as_u64().unwrap();
    assert_eq!(host.holds(id(&sandbox)), Some(owner_epoch));
    // The create went out under the host's registration and the owner
    // epoch the store recorded.
    let created = &host.seen()[0].envelope;
    assert_eq!(created.sent.host_epoch, host.epoch());
    assert_eq!(created.sent.owner_epoch, Some(owner_epoch));

    let (status, woken) = fleet.post(&format!("{path}/wake"), json!({})).await;
    assert_eq!(status, 200, "{woken}");
    assert_eq!(woken["host"], "host-a.example");
    assert_eq!(woken["generation"], 1);

    let (head, mut stream) = connect(&fleet, &sandbox, 8080).await;
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    stream.write_all(b"ping").await.unwrap();
    let mut echoed = [0u8; 4];
    stream.read_exact(&mut echoed).await.unwrap();
    assert_eq!(&echoed, b"ping");
    let Request::Connect { port, .. } = host.seen().last().unwrap().envelope.request else {
        panic!("not a connect");
    };
    assert_eq!(port, 8080);

    let other = fleet.create(json!({ "purpose": "other" })).await;
    let (_, listed) = fleet.get("/v1/sandboxes?purpose=test").await;
    let listed: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(listed, [sandbox.as_str()]);
    let (_, all) = fleet.get("/v1/sandboxes").await;
    assert_eq!(all.as_array().unwrap().len(), 2);

    let (status, _) = fleet.delete(&path).await;
    assert_eq!(status, 204);
    assert_eq!(host.holds(id(&sandbox)), None);
    assert_eq!(fleet.get(&path).await.0, 404);
    assert!(host.holds(id(&other)).is_some());
}

#[tokio::test]
async fn a_sandbox_whose_create_says_nothing_of_sleep_is_checkpointed_as_the_fleet_says() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(
        row["config"]["sleep"]["checkpoint_every_ms"], 600_000,
        "{row}"
    );
    let Request::Create { config, .. } = &host.seen()[0].envelope.request else {
        panic!("not a create");
    };
    assert_eq!(config.sleep, compute_control::service::DEFAULT_SLEEP);

    // One that says how it sleeps is taken at its word.
    let sleep = json!({ "pause_after_ms": 10_000, "compress_paused": true });
    let (status, row) = fleet
        .post(
            "/v1/sandboxes",
            json!({ "vcpus": 1, "memory_mib": 256, "sleep": sleep }),
        )
        .await;
    assert_eq!(status, 201, "{row}");
    assert_eq!(row["config"]["sleep"], sleep);
}

/// A create may ask for a longer disk than its image's: it goes only to a
/// host with that much disk free, which is asked for it. One asking for a
/// size no disk is made with is refused before any host is asked.
#[tokio::test]
async fn a_create_asking_for_a_longer_disk_goes_to_a_host_with_room_for_it() {
    let fleet = Fleet::start().await;
    let small = FakeHost::start(
        &fleet,
        "host-a.example",
        Capacity {
            disk_free_mib: 32 << 10,
            ..roomy()
        },
    )
    .await;
    fleet.sees(&small).await;
    let large = fleet.host("host-b.example").await;
    let asking = |disk_mib: u32| json!({ "vcpus": 1, "memory_mib": 256, "disk_mib": disk_mib });
    let (status, row) = fleet.post("/v1/sandboxes", asking(64 << 10)).await;
    assert_eq!(status, 201, "{row}");
    assert_eq!(row["host"], "host-b.example");
    assert_eq!(row["config"]["disk_mib"], 64 << 10);
    let Request::Create { config, .. } = &large.seen()[0].envelope.request else {
        panic!("not a create");
    };
    assert_eq!(config.disk_mib, Some(64 << 10));
    assert!(small.ops().is_empty(), "{:?}", small.ops());

    let (status, body) = fleet.post("/v1/sandboxes", asking(0)).await;
    assert_eq!(status, 400, "{body}");
    assert!(small.ops().is_empty() && large.ops().len() == 1);
}

#[tokio::test]
async fn keys_are_needed_and_a_team_sees_only_its_own_sandboxes() {
    let fleet = Fleet::start().await;
    let _host = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let path = format!("/v1/sandboxes/{sandbox}");
    assert_eq!(fleet.call(Method::GET, &path, None, None).await.0, 401);
    assert_eq!(
        fleet
            .call(Method::GET, &path, Some("not-a-key"), None)
            .await
            .0,
        401
    );
    assert_eq!(
        fleet
            .call(Method::GET, &path, Some(OTHER_KEY), None)
            .await
            .0,
        404
    );
    assert_eq!(
        fleet
            .call(Method::DELETE, &path, Some(OTHER_KEY), None)
            .await
            .0,
        404
    );
    let (_, theirs) = fleet
        .call(Method::GET, "/v1/sandboxes", Some(OTHER_KEY), None)
        .await;
    assert_eq!(theirs, json!([]));
    assert_eq!(fleet.get(&path).await.0, 200, "still there");
}

pub(super) fn refuse_creates(envelope: &compute_protocol::fleet::Envelope) -> Act {
    match envelope.request {
        Request::Create { .. } => Act::Reply(Reply::Error {
            message: "full".into(),
            code: ErrorCode::HostFull,
        }),
        _ => Act::Ordinary,
    }
}

#[tokio::test]
async fn a_create_one_host_refuses_goes_to_another_under_a_later_owner_epoch() {
    let fleet = Fleet::start().await;
    let full = fleet.host("host-a.example").await;
    // Its ready clones make placement try it first.
    full.advertise_ready();
    full.behave(refuse_creates);
    let room = fleet.host("host-b.example").await;
    let view = std::sync::Arc::clone(fleet.running.service.view());
    until(
        Duration::from_secs(3),
        "the view has the ready clones",
        async || {
            view.named("host-a.example")
                .is_some_and(|known| !known.capacity.ready.is_empty())
        },
    )
    .await;

    let sandbox = fleet.create(json!({})).await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(row["host"], "host-b.example");
    assert_eq!(full.ops(), ["create"]);
    assert_eq!(room.ops(), ["create"]);
    let refused = full.seen()[0].envelope.sent.owner_epoch.unwrap();
    let taken = room.seen()[0].envelope.sent.owner_epoch.unwrap();
    assert!(taken > refused, "{taken} after {refused}");
    assert_eq!(room.holds(id(&sandbox)), Some(taken));
    assert_eq!(row["owner_epoch"], taken);
}

#[tokio::test]
async fn a_create_every_host_refuses_leaves_no_sandbox_behind() {
    let fleet = Fleet::start().await;
    let full = fleet.host("host-a.example").await;
    full.behave(refuse_creates);
    let (status, body) = fleet
        .post("/v1/sandboxes", json!({ "vcpus": 1, "memory_mib": 256 }))
        .await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(full.ops(), ["create"]);
    let (_, all) = fleet.get("/v1/sandboxes").await;
    assert_eq!(all, json!([]), "the refused create left a row");
}

/// The search for a host has no fixed number of tries: a create that
/// many hosts refuse, each once, still goes to the one with room.
#[tokio::test]
async fn a_create_many_hosts_refuse_goes_to_the_one_with_room() {
    let fleet = Fleet::start().await;
    let mut full = Vec::new();
    for name in ["a", "b", "c", "d", "e"] {
        let host = fleet.host(&format!("host-{name}.example")).await;
        // Its ready clones make placement try it before the one with room.
        host.advertise_ready();
        host.behave(refuse_creates);
        full.push(host);
    }
    let room = fleet.host("host-f.example").await;
    let view = std::sync::Arc::clone(fleet.running.service.view());
    until(
        Duration::from_secs(3),
        "the view has the ready clones",
        async || {
            ["a", "b", "c", "d", "e"].iter().all(|name| {
                view.named(&format!("host-{name}.example"))
                    .is_some_and(|known| !known.capacity.ready.is_empty())
            })
        },
    )
    .await;

    let sandbox = fleet.create(json!({})).await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(row["host"], "host-f.example");
    for host in &full {
        assert_eq!(host.ops(), ["create"], "asked once");
    }
    assert_eq!(room.ops(), ["create"]);
}

#[tokio::test]
async fn the_service_keeps_its_side_open_until_a_host_answers() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    host.check_open();
    let sandbox = fleet.create(json!({})).await;
    let path = format!("/v1/sandboxes/{sandbox}");
    assert_eq!(fleet.post(&format!("{path}/wake"), json!({})).await.0, 200);
    assert_eq!(fleet.delete(&path).await.0, 204);
    let seen = host.seen();
    assert_eq!(seen.len(), 3);
    for request in seen {
        assert_eq!(
            request.open_until_answer,
            Some(true),
            "{} closed early",
            op_name(&request.envelope.request)
        );
    }
}

/// Hosts start sandboxes from their one base image, so a create naming
/// another image is refused rather than given the base.
#[tokio::test]
async fn a_create_naming_an_image_the_fleet_lacks_is_refused() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let (status, body) = fleet
        .post(
            "/v1/sandboxes",
            serde_json::json!({ "image": "ghcr.io/example/other:1", "vcpus": 1, "memory_mib": 256 }),
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert!(!host.ops().contains(&"create"), "{:?}", host.ops());
    let (status, body) = fleet
        .post(
            "/v1/sandboxes",
            serde_json::json!({ "image": "base", "vcpus": 1, "memory_mib": 256 }),
        )
        .await;
    assert_eq!(status, 201, "{body}");
}

/// A host that handed a sandbox off before the service heard, its copy
/// published and its own gone, answers the delete's removal that it has no
/// such sandbox: the delete still leaves no copy behind with nothing to
/// delete it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_delete_a_host_answers_after_an_unheard_hand_off_leaves_no_copy() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let path = format!("/v1/sandboxes/{sandbox}");
    let (_, row) = fleet.get(&path).await;
    let epoch = row["owner_epoch"].as_u64().expect("an owner epoch");
    host.archive(id(&sandbox), epoch).await;
    assert!(fleet.archive.get_pointer(&sandbox).await.unwrap().is_some());
    host.behave(|envelope| match envelope.request {
        Request::Remove { .. } => Act::Reply(Reply::Error {
            code: ErrorCode::NotFound,
            message: "no such sandbox".into(),
        }),
        _ => Act::Ordinary,
    });

    let mut status = 0;
    until(Duration::from_secs(20), "the delete is final", async || {
        status = fleet.delete(&path).await.0;
        status == 204
    })
    .await;
    assert_eq!(fleet.get(&path).await.0, 404);
    assert!(
        fleet.archive.get_pointer(&sandbox).await.unwrap().is_none(),
        "the handed-off copy is deleted with its sandbox"
    );
}
