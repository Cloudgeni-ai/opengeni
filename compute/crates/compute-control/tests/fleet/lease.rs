//! Hosts' leases: when the service gives up on a host, what becomes of its
//! sandboxes, and how a host that comes back is told what is still its.

use std::sync::Arc;
use std::time::{Duration, Instant};

use compute_control::view::View;
use compute_protocol::fleet::{Capacity, Envelope, Registered};
use compute_protocol::host::{ErrorCode, Reply, Request};
use serde_json::json;

use super::support::{
    Act, FakeHost, Fleet, OPERATOR_KEY, counted, declare_gone, given_up, id, roomy, until,
};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fixed_host_placement_tracks_cpu_recovery_and_reduction_without_reregistration() {
    let fleet = Fleet::start().await;
    let report = |cpu_millis, cpu_free_millis| Capacity {
        cpu_millis,
        cpu_free_millis,
        ..roomy()
    };
    let name = "fixed.example";
    let host = FakeHost::start(&fleet, name, report(4000, 4000)).await;
    host.restarts_in_place_as(|info| info.cpu_millis = 4000);
    let view = fleet.running.service.view();
    let seen = |total, free| {
        view.group(|n| n == name).get(name).is_some_and(|h| {
            (h.registered_cpu_millis, h.cpu_millis, h.free_cpu_millis) == (4000, total, free)
        })
    };
    until(Duration::from_secs(5), "initial CPU budget", async || {
        seen(4000, 4000)
    })
    .await;
    for (total, free, ask, expected) in [
        (7500, 7500, 6000, 201),
        (4000, 4000, 6000, 503),
        (4000, 4000, 2000, 201),
    ] {
        host.set_capacity(report(total, free));
        until(Duration::from_secs(5), "renewed CPU budget", async || {
            seen(total, free)
        })
        .await;
        let creates = || host.ops().iter().filter(|op| **op == "create").count();
        let before = creates();
        let (status, body) = fleet
            .post(
                "/v1/sandboxes",
                json!({
                    "vcpus": 8, "cpu_request_millis": ask, "memory_mib": 4096
                }),
            )
            .await;
        assert_eq!(status, expected, "{total}/{free} asked {ask}: {body}");
        assert_eq!(creates(), before + usize::from(expected == 201));
    }
}

/// Waits until the replica sees `sandbox`'s host given up on, so the
/// sandbox waits for it, and answers the sandbox's view.
async fn waiting(fleet: &Fleet, sandbox: &str) -> serde_json::Value {
    let path = format!("/v1/sandboxes/{sandbox}");
    let mut view = serde_json::Value::Null;
    until(
        Duration::from_secs(5),
        "the sandbox waits for its host",
        async || {
            view = fleet.get(&path).await.1;
            view["waiting_for"] != serde_json::Value::Null
        },
    )
    .await;
    view
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_is_given_up_on_no_sooner_than_its_term_and_margin_after_it_stopped() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    let (_, before) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    host.renewing(false);
    let stopped = Instant::now();
    let gone = given_up(&fleet, &host).await;
    let terms = fleet.terms;
    assert!(
        gone - stopped >= (terms.term + terms.margin).saturating_sub(terms.renew_every),
        "given up on {:?} after its last renewal",
        gone - stopped
    );
    // Its sandbox waits for it: the host may hold changes newer than the
    // sandbox's stored copy.
    let after = waiting(&fleet, &sandbox).await;
    assert_eq!(after["host"], serde_json::Value::Null, "{after}");
    assert_eq!(after["waiting_for"], json!("host-a.example"), "{after}");
    assert_eq!(after["owner_epoch"], before["owner_epoch"], "{after}");
}

/// A host that stops answering for a few minutes, as one that hangs and
/// is power-cycled does, is given up on; a wake meanwhile waits for it,
/// saying why, and nothing takes its sandboxes elsewhere from their older
/// archives. Back, it keeps every one, newer writes and all.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_back_from_an_outage_keeps_its_sandboxes_which_waited_for_it() {
    let fleet = Fleet::start_with(None, |settings| {
        settings.wake_within = Duration::from_secs(2);
    })
    .await;
    let a = fleet.host("host-a.example").await;
    let archived = fleet.create(json!({})).await;
    let unarchived = fleet.create(json!({})).await;
    a.archive(id(&archived), 1).await;
    let b = fleet.host("host-b.example").await;
    a.renewing(false);
    given_up(&fleet, &a).await;
    waiting(&fleet, &archived).await;

    let (status, refused) = fleet
        .post(&format!("/v1/sandboxes/{archived}/wake"), json!({}))
        .await;
    assert_eq!(status, 503, "{refused}");
    let message = refused["message"].as_str().unwrap();
    assert!(
        message.contains("host-a.example stopped answering")
            && message.contains("waits for that host"),
        "{message}"
    );
    assert!(!b.ops().contains(&"adopt"), "{:?}", b.ops());
    assert_eq!(b.holds(id(&archived)), None);
    // A move or resize waits for it as well.
    let (status, _) = fleet
        .post(
            &format!("/v1/sandboxes/{archived}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_eq!(status, 503);

    let Registered::Registered { rulings, .. } = a.register().await else {
        panic!("a host given up on registers afresh");
    };
    assert_eq!(rulings.len(), 2, "{rulings:?}");
    for sandbox in [&archived, &unarchived] {
        assert_eq!(a.holds(id(sandbox)), Some(1), "kept under its own epoch");
    }
    fleet.sees(&a).await;
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{archived}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-a.example")));
    assert_eq!(woken.get("restored"), None, "nothing went back: {woken}");
}

/// A host declared gone sends its sandboxes back to their archives, and
/// whoever wakes one is told what point in time it went back to.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sandbox_of_a_host_declared_gone_wakes_elsewhere_from_its_archive() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let archived = fleet.create(json!({})).await;
    let unarchived = fleet.create(json!({})).await;
    a.archive(id(&archived), 1).await;
    let b = fleet.host("host-b.example").await;
    // Only a host given up on can be declared gone.
    let (status, _) = fleet
        .call(
            reqwest::Method::POST,
            "/v1/hosts/host-b.example/gone",
            Some(OPERATOR_KEY),
            None,
        )
        .await;
    assert_eq!(status, 400);
    a.renewing(false);
    given_up(&fleet, &a).await;
    let declared = declare_gone(&fleet, &a).await;
    let sandboxes = declared["sandboxes"].as_array().unwrap();
    assert_eq!(sandboxes.len(), 2, "{declared}");
    let saved = |sandbox: &str| {
        sandboxes
            .iter()
            .find(|forsaken| forsaken["id"] == json!(sandbox))
            .map(|forsaken| forsaken["saved_ms"].clone())
            .unwrap()
    };
    assert!(saved(&archived).is_u64(), "{declared}");
    assert_eq!(saved(&unarchived), serde_json::Value::Null);

    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{archived}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));
    assert!(b.holds(id(&archived)).is_some_and(|epoch| epoch > 1));
    // Its lost owner may have run it on past the archive, so it is taken
    // up from the archive's files alone.
    assert_eq!(b.adopts(id(&archived)), [true]);
    // Whoever woke it is told, in plain words, what it went back to.
    let restored = &woken["restored"];
    assert_eq!(restored["host"], json!("host-a.example"), "{woken}");
    assert_eq!(restored["why"], json!("declared"));
    assert_eq!(restored["saved_ms"], saved(&archived));
    let notice = restored["notice"].as_str().unwrap();
    assert!(
        notice.contains("host-a.example was declared gone") && notice.contains("saved at"),
        "{notice}"
    );
    // With no archive, nothing of it exists anywhere but on the lost host.
    let (status, refused) = fleet
        .post(&format!("/v1/sandboxes/{unarchived}/wake"), json!({}))
        .await;
    assert_eq!(status, 503, "{refused}");
    assert_eq!(b.holds(id(&unarchived)), None);

    // Once an owner hands it off, its archive is its latest state again,
    // memory and all.
    let c = fleet.host("host-c.example").await;
    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{archived}/move"),
            json!({ "to": "host-c.example" }),
        )
        .await;
    assert_eq!(status, 200, "{moved}");
    assert_eq!(c.adopts(id(&archived)), [false]);
}

fn refuse_adopts(envelope: &Envelope) -> Act {
    match envelope.request {
        Request::Adopt { .. } => Act::Reply(Reply::Error {
            message: "full".into(),
            code: ErrorCode::HostFull,
        }),
        _ => Act::Ordinary,
    }
}

/// A host given a lost owner's copy that refused it holds nothing of it:
/// the sandbox is left with no owner again, and its copy stays unvouched,
/// so the next host still takes it up from its files.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lost_owners_copy_stays_unvouched_through_a_host_that_refused_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    a.archive(id(&sandbox), 1).await;
    let b = fleet.host("host-b.example").await;
    b.behave(refuse_adopts);
    a.renewing(false);
    given_up(&fleet, &a).await;
    declare_gone(&fleet, &a).await;
    let (status, refused) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_ne!(status, 200, "{refused}");
    assert_eq!(b.holds(id(&sandbox)), None);
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert!(row["host"].is_null(), "not left to b: {row}");

    b.behave(|_| Act::Ordinary);
    let c = fleet.host("host-c.example").await;
    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-c.example" }),
        )
        .await;
    assert_eq!(status, 200, "{moved}");
    assert!(!b.ops().contains(&"hand_off"), "{:?}", b.ops());
    assert_eq!(c.adopts(id(&sandbox)), [true]);
}

/// A host declared gone that comes back after all lists what it holds:
/// what went on elsewhere from an older archive meanwhile it sets aside,
/// never dropping a copy that may be the newer one, and what nobody took
/// it gets back, with nothing lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_declared_gone_that_comes_back_sets_aside_what_went_on_without_it() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let moved = fleet.create(json!({})).await;
    let kept = fleet.create(json!({})).await;
    a.archive(id(&moved), 1).await;
    let b = fleet.host("host-b.example").await;
    a.renewing(false);
    given_up(&fleet, &a).await;
    declare_gone(&fleet, &a).await;
    let (status, _) = fleet
        .post(&format!("/v1/sandboxes/{moved}/wake"), json!({}))
        .await;
    assert_eq!(status, 200);
    assert!(b.holds(id(&moved)).is_some());

    let old = a.epoch();
    let Registered::Registered { epoch, .. } = a.register().await else {
        panic!("a host given up on registers afresh");
    };
    assert!(epoch > old);
    assert_eq!(a.holds(id(&moved)), None, "taken by another host meanwhile");
    assert_eq!(a.set_aside(), [id(&moved)], "set aside, not dropped");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{moved}")).await;
    assert!(row["restored"]["set_aside_ms"].is_u64(), "{row}");
    assert!(
        row["restored"]["notice"]
            .as_str()
            .unwrap()
            .contains("set its own copy aside"),
        "{row}"
    );
    let reclaimed = a.holds(id(&kept)).expect("nobody took it");
    assert!(reclaimed > 1, "under a raised epoch");
    fleet.sees(&a).await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{kept}")).await;
    assert_eq!(
        (&row["host"], row["owner_epoch"].as_u64()),
        (&json!("host-a.example"), Some(reclaimed))
    );
    assert_eq!(row.get("restored"), None, "nothing went back: {row}");
}

/// A host that renews a registration the service gave up on is told so,
/// and registers again under a new epoch; until then a new attempt waits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_renewing_a_lost_registration_registers_again() {
    let fleet = Fleet::start().await;
    let host = fleet.host("host-a.example").await;
    let old = host.epoch();
    host.renewing(false);
    assert!(matches!(
        host.register().await,
        Registered::StillLive { .. }
    ));
    given_up(&fleet, &host).await;
    host.renewing(true);
    until(Duration::from_secs(5), "it registers again", async || {
        host.epoch() > old && counted(&fleet, &host).await
    })
    .await;
}

/// What `view` last heard `host` can take on.
fn heard(view: &View, host: &FakeHost) -> Option<Capacity> {
    view.hosts()
        .into_iter()
        .find(|known| known.target.host.0 == host.id())
        .map(|known| known.capacity)
}

/// A restarted agent renews the lease it holds while it takes back its
/// sandboxes, which can outlast the term, before it can say what it can
/// take on, and refuses requests until then. The service keeps the host
/// and what it last reported, so neither placement nor scaling sees a
/// host gone empty, and a create it refuses meanwhile goes elsewhere.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_renewing_while_its_agent_starts_keeps_its_lease_and_last_capacity() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let reported = Capacity {
        sandboxes: 7,
        awake: 3,
        ..roomy()
    };
    a.set_capacity(reported.clone());
    let view = Arc::clone(fleet.running.service.view());
    until(
        Duration::from_secs(5),
        "the service hears its capacity",
        async || heard(&view, &a).as_ref() == Some(&reported),
    )
    .await;
    a.starting(true);
    a.behave(|_| {
        Act::Reply(Reply::Error {
            message: "this host's agent is starting".into(),
            code: ErrorCode::Unavailable,
        })
    });
    let b = fleet.host("host-b.example").await;
    let terms = fleet.terms;
    tokio::time::sleep(terms.term + terms.margin + terms.renew_every).await;
    assert!(counted(&fleet, &a).await, "not given up on while it renews");
    assert_eq!(heard(&view, &a), Some(reported));

    for _ in 0..8 {
        let sandbox = fleet.create(json!({})).await;
        let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
        assert_eq!(row["host"], json!("host-b.example"), "{row}");
        assert!(b.holds(id(&sandbox)).is_some());
    }
}

/// The hosts the operator sees, by name, with their state and id.
async fn listed(fleet: &Fleet) -> Vec<(String, String, u64)> {
    let (status, hosts) = fleet
        .call(reqwest::Method::GET, "/v1/hosts", Some(OPERATOR_KEY), None)
        .await;
    assert_eq!(status, 200, "{hosts}");
    hosts
        .as_array()
        .unwrap()
        .iter()
        .map(|host| {
            (
                host["name"].as_str().unwrap().to_owned(),
                host["state"].as_str().unwrap().to_owned(),
                host["epoch"].as_u64().unwrap(),
            )
        })
        .collect()
}

/// A host given up on, as a replaced machine is, is listed as lost for a
/// while and then forgotten, so hosts replaced over months do not pile up
/// in the store, the listing and the metrics. Its sandboxes are unharmed,
/// and its name, if it comes back, is a new host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_given_up_on_is_forgotten_in_time_and_its_name_is_a_new_host() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    a.archive(id(&sandbox), 1).await;
    let b = fleet.host("host-b.example").await;
    a.renewing(false);
    given_up(&fleet, &a).await;
    until(Duration::from_secs(3), "it is listed as lost", async || {
        listed(&fleet)
            .await
            .iter()
            .any(|(name, state, _)| name == "host-a.example" && state == "lost")
    })
    .await;

    // Kept a while: nothing older than a day goes, nor one a sandbox
    // still waits for.
    let keep_a_day = 24 * 60 * 60 * 1000;
    assert_eq!(
        fleet.running.service.prune_hosts(keep_a_day).await.unwrap(),
        0
    );
    assert_eq!(fleet.running.service.prune_hosts(0).await.unwrap(), 0);
    declare_gone(&fleet, &a).await;
    assert_eq!(fleet.running.service.prune_hosts(0).await.unwrap(), 1);
    until(
        Duration::from_secs(15),
        "the replica forgets it",
        async || listed(&fleet).await.len() == 1,
    )
    .await;
    assert_eq!(listed(&fleet).await[0].0, "host-b.example");
    assert!(
        !fleet.scrape().await.contains("host-a.example"),
        "nor do its metrics stay"
    );

    // Its sandbox wakes elsewhere, from its archive.
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_eq!((status, &woken["host"]), (200, &json!("host-b.example")));
    assert!(b.holds(id(&sandbox)).is_some());

    // The machine comes back under its name: a new host.
    let old = a.id();
    a.renewing(true);
    until(Duration::from_secs(5), "it registers again", async || {
        counted(&fleet, &a).await
    })
    .await;
    assert_ne!(a.id(), old, "a new host");
    until(Duration::from_secs(3), "it is listed live", async || {
        listed(&fleet)
            .await
            .iter()
            .any(|(name, state, _)| name == "host-a.example" && state == "live")
    })
    .await;
    let made = fleet.create(json!({})).await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{made}")).await;
    assert!(row["host"].is_string(), "{row}");
}
