//! The leader against a fake Compute Engine API: it grows the host group
//! before spare memory runs out, and fences a lapsed host of the group
//! (resetting it, or finding it stopped and starting it again after) before
//! it gives up on it.

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use compute_control::group::{Credentials, GcpGroup, ServiceAccountKey};
use compute_control::leader::{Leading, Scaling};
use compute_control::store::{Admission, Counted, MemoryStore, Store as _};
use compute_control::view::View;
use compute_fleet::{HostId, ScalePolicy};
use compute_protocol::fleet::{Boot, Capacity, HostInfo, Register, Registered};
use serde_json::{Value, json};

use compute_control::shrink::Shrinking;

use super::support::{
    Act, FakeHost, Fleet, OPERATOR_KEY, host_status, roomy, sandbox_status, until, value,
};

const GROUP: &str = "projects/p/zones/z/instanceGroupManagers/hosts";
/// How long a member without a host counts as booting.
const BOOT_WITHIN: Duration = Duration::from_secs(3);

/// What the fake API holds and was asked.
#[derive(Default)]
struct Compute {
    target_size: AtomicU32,
    fail_describe: AtomicBool,
    stall_describe: AtomicBool,
    /// Instances by name, with their status.
    instances: Mutex<HashMap<String, String>>,
    /// What the group itself is doing to an instance, by name; `NONE` for
    /// one not named.
    actions: Mutex<HashMap<String, String>>,
    /// Instances the group lists but has deleted: an action on one fails
    /// as not found.
    deleted: Mutex<HashSet<String>>,
    /// What it was asked to do, in order: `resize N`, `reset NAME`,
    /// `start NAME`, `stop NAME`, `gone ACTION NAME`.
    asked: Mutex<Vec<String>>,
    /// Resets fail while set.
    fail_resets: AtomicBool,
    /// Operations stay running while set.
    hold_operations: AtomicBool,
    /// How long the next read of an instance takes, by name, if not at
    /// once: it answers with the status the instance had when asked.
    slow_reads: Mutex<HashMap<String, Duration>>,
    /// The boot each instance's host last wrote to its guest attribute,
    /// by name; none written for one not named.
    boots: Mutex<HashMap<String, String>>,
    /// When each instance was made (`creationTimestamp`), by name; not
    /// said for one not named.
    made: Mutex<HashMap<String, String>>,
    /// The template the group makes instances from, if it names one.
    template: Mutex<Option<String>>,
    /// The template each instance was made from (`instance-template`
    /// metadata), by name; none noted for one not named.
    made_from: Mutex<HashMap<String, String>>,
    /// Each instance's unique id, by name; none said for one not named.
    ids: Mutex<HashMap<String, String>>,
}

impl Compute {
    fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }

    fn note(&self, what: String) {
        self.asked.lock().unwrap().push(what);
    }

    /// Has instance `name`'s host write `boot` to its guest attribute.
    fn booted(&self, name: &str, boot: &Boot) {
        let value = serde_json::to_string(boot).unwrap();
        self.boots.lock().unwrap().insert(name.to_owned(), value);
    }
}

fn operation(name: &str, done: bool) -> Value {
    json!({ "name": name, "status": if done { "DONE" } else { "RUNNING" } })
}

async fn token() -> Json<Value> {
    Json(json!({ "access_token": "token", "expires_in": 3600 }))
}

async fn describe(State(compute): State<Arc<Compute>>) -> Result<Json<Value>, StatusCode> {
    if compute.stall_describe.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
    if compute.fail_describe.load(Ordering::SeqCst) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let mut group = json!({
        "targetSize": compute.target_size.load(Ordering::SeqCst),
        "baseInstanceName": "hosts",
    });
    if let Some(template) = compute.template.lock().unwrap().clone() {
        group["instanceTemplate"] = template.into();
    }
    Ok(Json(group))
}

async fn group_action(
    State(compute): State<Arc<Compute>>,
    Path(action): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    match action.as_str() {
        "resize" => {
            let size: u32 = query["size"].parse().unwrap();
            compute.target_size.store(size, Ordering::SeqCst);
            compute.note(format!("resize {size}"));
            Json(operation("resize", true)).into_response()
        }
        "listManagedInstances" => {
            let instances = compute.instances.lock().unwrap().clone();
            let actions = compute.actions.lock().unwrap().clone();
            let ids = compute.ids.lock().unwrap().clone();
            let managed: Vec<Value> = instances
                .iter()
                .map(|(name, status)| {
                    let mut managed = json!({
                        "instance": format!("https://compute.example/compute/v1/projects/p/zones/z/instances/{name}"),
                        "instanceStatus": status,
                        "currentAction": actions.get(name).map_or("NONE", String::as_str),
                    });
                    if let Some(id) = ids.get(name) {
                        managed["id"] = id.clone().into();
                    }
                    managed
                })
                .collect();
            Json(json!({ "managedInstances": managed })).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Deletes the named instances from the group, as the API does: the group
/// is one smaller for each, and lists each as being deleted.
async fn delete_instances(
    State(compute): State<Arc<Compute>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    for instance in body["instances"].as_array().unwrap() {
        let name = instance
            .as_str()
            .unwrap()
            .rsplit('/')
            .next()
            .unwrap()
            .to_owned();
        compute.target_size.fetch_sub(1, Ordering::SeqCst);
        compute
            .actions
            .lock()
            .unwrap()
            .insert(name.clone(), "DELETING".into());
        compute.note(format!("remove {name}"));
    }
    Json(operation("delete-instances", true))
}

async fn instance(State(compute): State<Arc<Compute>>, Path(name): Path<String>) -> Response {
    let status = compute.instances.lock().unwrap().get(&name).cloned();
    let slow = compute.slow_reads.lock().unwrap().remove(&name);
    if let Some(slow) = slow {
        tokio::time::sleep(slow).await;
    }
    let made = compute.made.lock().unwrap().get(&name).cloned();
    match status {
        Some(status) => {
            let mut instance = json!({ "name": name, "status": status });
            if let Some(made) = made {
                instance["creationTimestamp"] = made.into();
            }
            if let Some(id) = compute.ids.lock().unwrap().get(&name) {
                instance["id"] = id.clone().into();
            }
            if let Some(from) = compute.made_from.lock().unwrap().get(&name) {
                instance["metadata"] =
                    json!({ "items": [{ "key": "instance-template", "value": from }] });
            }
            Json(instance).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn instance_action(
    State(compute): State<Arc<Compute>>,
    Path((name, action)): Path<(String, String)>,
) -> Response {
    if compute.deleted.lock().unwrap().contains(&name) {
        compute.note(format!("gone {action} {name}"));
        return StatusCode::NOT_FOUND.into_response();
    }
    if action == "reset" && compute.fail_resets.load(Ordering::SeqCst) {
        compute.note(format!("failed reset {name}"));
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let status = match action.as_str() {
        "reset" | "start" => "RUNNING",
        "stop" => "TERMINATED",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    compute
        .instances
        .lock()
        .unwrap()
        .insert(name.clone(), status.to_owned());
    compute.note(format!("{action} {name}"));
    let held = compute.hold_operations.load(Ordering::SeqCst);
    Json(operation(&format!("{action}-{name}"), !held)).into_response()
}

/// Reads an instance's guest attribute, as the API does: not found while
/// none is written.
async fn instance_read(
    State(compute): State<Arc<Compute>>,
    Path((name, read)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if read != "getGuestAttributes"
        || query.get("variableKey").map(String::as_str) != Some("compute/boot")
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match compute.boots.lock().unwrap().get(&name) {
        Some(boot) => Json(json!({
            "kind": "compute#guestAttributes",
            "variableKey": "compute/boot",
            "variableValue": boot,
        }))
        .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn zone_operation(
    State(compute): State<Arc<Compute>>,
    Path(name): Path<String>,
) -> Json<Value> {
    Json(operation(
        &name,
        !compute.hold_operations.load(Ordering::SeqCst),
    ))
}

/// Serves the fake API on loopback, returning its address.
async fn serve(compute: Arc<Compute>) -> String {
    let router = axum::Router::new()
        .route(
            "/computeMetadata/v1/instance/service-accounts/default/token",
            get(token),
        )
        .route(&format!("/compute/v1/{GROUP}"), get(describe))
        .route(
            &format!("/compute/v1/{GROUP}/deleteInstances"),
            post(delete_instances),
        )
        .route(
            &format!("/compute/v1/{GROUP}/{{action}}"),
            post(group_action),
        )
        .route(
            "/compute/v1/projects/p/zones/z/instances/{name}",
            get(instance),
        )
        .route(
            "/compute/v1/projects/p/zones/z/instances/{name}/{action}",
            post(instance_action).get(instance_read),
        )
        .route(
            "/compute/v1/projects/p/zones/z/operations/{name}",
            get(zone_operation),
        )
        .with_state(compute);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

/// A fleet whose leader sizes and fences the fake group, which has the
/// instances `instances` and asks for that many.
async fn fleet(instances: &[(&str, &str)]) -> (Fleet, Arc<Compute>) {
    fleet_with(instances, |_| {}).await
}

/// [`fleet`], with the fake group set up further by `setup` before the
/// leader first looks at it.
async fn fleet_with(
    instances: &[(&str, &str)],
    setup: impl FnOnce(&Compute),
) -> (Fleet, Arc<Compute>) {
    fleet_full(instances, setup, Duration::ZERO, None).await
}

/// [`fleet`], whose leader waits up to `give_up_after` for a silent host
/// holding sandboxes.
async fn fleet_giving_up_after(
    instances: &[(&str, &str)],
    give_up_after: Duration,
) -> (Fleet, Arc<Compute>) {
    fleet_full(instances, |_| {}, give_up_after, None).await
}

/// [`fleet`], whose leader shrinks the group by itself as `shrinking` says.
async fn fleet_shrinking(
    instances: &[(&str, &str)],
    shrinking: Shrinking,
) -> (Fleet, Arc<Compute>) {
    fleet_full(instances, |_| {}, Duration::ZERO, Some(shrinking)).await
}

async fn fleet_full(
    instances: &[(&str, &str)],
    setup: impl FnOnce(&Compute),
    give_up_after: Duration,
    shrinking: Option<Shrinking>,
) -> (Fleet, Arc<Compute>) {
    let compute = Arc::new(Compute::default());
    compute
        .target_size
        .store(u32::try_from(instances.len()).unwrap(), Ordering::SeqCst);
    *compute.instances.lock().unwrap() = instances
        .iter()
        .map(|(name, status)| ((*name).to_owned(), (*status).to_owned()))
        .collect();
    setup(&compute);
    let api = serve(Arc::clone(&compute)).await;
    let scaling = Scaling {
        working_hours: None,
        group: Arc::new(GcpGroup::new(GROUP, &api, Credentials::Metadata(api.clone())).unwrap()),
        policy: ScalePolicy {
            spare_per_mille: 200,
            spare_largest: 2,
            largest_mib: 4096,
            largest_cpu_millis: 2000,
            host_memory_mib: 65_536,
            min_hosts: 1,
            max_hosts: 10,
            shrink_to_target: false,
        },
        every: Duration::from_millis(200),
        boot_within: BOOT_WITHIN,
        shrinking,
    };
    let fleet = Fleet::start_with(Some(scaling), |settings| {
        settings.give_up_after = give_up_after;
    })
    .await;
    (fleet, compute)
}

/// Whether the fleet still counts on `host`.
async fn counted(fleet: &Fleet, host: &FakeHost) -> bool {
    fleet
        .store
        .renewals()
        .await
        .unwrap()
        .iter()
        .any(|counted| counted.host == HostId(host.id()))
}

/// Longer than a lapse takes to be noticed: the term and margin, and a few
/// of the leader's looks.
fn past_lapse(fleet: &Fleet) -> Duration {
    fleet.terms.term + fleet.terms.margin + Duration::from_secs(1)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_public_creates_at_zero_wait_for_one_boot() {
    cold_creates(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_boot_retries_the_only_host_while_its_base_image_builds() {
    cold_creates(true).await;
}

async fn cold_fleet(host_memory_mib: u64, max_hosts: u32) -> (Fleet, Arc<Compute>) {
    cold_profile(host_memory_mib, max_hosts, true, 12).await
}

async fn cold_profile(
    host_memory_mib: u64,
    max_hosts: u32,
    huge_pages: bool,
    wait_s: u64,
) -> (Fleet, Arc<Compute>) {
    cold_limits(host_memory_mib, max_hosts, huge_pages, wait_s, 4000, 65536).await
}

async fn cold_limits(
    host_memory_mib: u64,
    max_hosts: u32,
    huge_pages: bool,
    wait_s: u64,
    cpu: u64,
    disk: u64,
) -> (Fleet, Arc<Compute>) {
    let compute = Arc::new(Compute::default());
    let api = serve(compute.clone()).await;
    let scaling = Scaling {
        working_hours: None,
        group: Arc::new(GcpGroup::new(GROUP, &api, Credentials::Metadata(api.clone())).unwrap()),
        policy: ScalePolicy {
            spare_per_mille: 200,
            spare_largest: 2,
            largest_mib: 4096,
            largest_cpu_millis: 2000,
            host_memory_mib,
            min_hosts: 0,
            max_hosts,
            shrink_to_target: true,
        },
        every: Duration::from_millis(100),
        boot_within: BOOT_WITHIN,
        shrinking: None,
    };
    let fleet = Fleet::start_with(Some(scaling), |settings| {
        settings.capacity_wait = Some(Duration::from_secs(wait_s));
        settings.scale_huge_pages = huge_pages;
        settings.scale_host_cpu_millis = cpu;
        settings.scale_host_disk_mib = disk;
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
    (fleet, compute)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn oversized_create_never_buys_small_hosts_but_can_use_a_large_fixed_host() {
    let (fleet, compute) = cold_fleet(8192, 4).await;
    let large = json!({"vcpus":1,"memory_mib":12288,"memory_request_mib":4096});
    let (status, body) = fleet.post("/v1/sandboxes", large.clone()).await;
    assert!(matches!(status, 429 | 503), "{status}: {body}");
    let _host = fleet.host("fixed-large").await;
    let (status, body) = fleet.post("/v1/sandboxes", large).await;
    assert_eq!(status, 201, "{body}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_old_profile_cannot_trigger_incompatible_boots() {
    let (fleet, compute) = cold_fleet(8192, 4).await;
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-old".into(), "RUNNING".into());
    compute.target_size.store(1, Ordering::SeqCst);
    let host = FakeHost::start(
        &fleet,
        "hosts-old",
        Capacity {
            memory_free_mib: 0,
            ..roomy()
        },
    )
    .await;
    host.restarts_in_place_as(|info| {
        info.profile = "bare-metal".into();
        info.memory_mib = 8192;
    });
    host.behave(super::lifecycle::refuse_creates);
    fleet.sees(&host).await;
    until(Duration::from_secs(4), "old host profile", async || {
        fleet
            .running
            .service
            .view()
            .hosts()
            .iter()
            .any(|h| h.info.profile == "bare-metal")
    })
    .await;
    let guest = json!({"vcpus":1,"memory_mib":12288,"memory_request_mib":4096});
    let (status, body) = fleet.post("/v1/sandboxes", guest.clone()).await;
    assert!(matches!(status, 429 | 503), "{status}: {body}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
    host.behave(|_| Act::Ordinary);
    host.set_capacity(Capacity {
        memory_free_mib: 8192,
        sandboxes: 1,
        ..roomy()
    });
    until(Duration::from_secs(4), "old host free", async || {
        fleet
            .running
            .service
            .view()
            .hosts()
            .iter()
            .any(|h| h.capacity.memory_free_mib == 8192)
    })
    .await;
    let (status, body) = fleet.post("/v1/sandboxes", guest).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["host"], "hosts-old");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_cpu_and_disk_limits_apply_before_build_and_placement() {
    let (fleet, compute) = cold_fleet(8192, 4).await;
    fleet
        .running
        .service
        .settings()
        .images
        .await_builds(["named"]);
    for mut config in [
        json!({"vcpus":8,"cpu_request_millis":8000,"memory_mib":4096}),
        json!({"vcpus":1,"memory_mib":4096,"disk_mib":65537}),
    ] {
        for build in [false, true] {
            if build {
                config["image"] = json!("named");
            }
            let (status, body) = tokio::time::timeout(
                Duration::from_secs(3),
                fleet.post("/v1/sandboxes", config.clone()),
            )
            .await
            .unwrap();
            assert!(matches!(status, 429 | 503), "{status}: {body}");
        }
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
    // vCPUs can burst; only guaranteed processor time counts.
    let fitting = fleet.post(
        "/v1/sandboxes",
        json!({"vcpus":8,"cpu_request_millis":2000,"memory_mib":4096}),
    );
    let register = async {
        until(Duration::from_secs(4), "one fitting host", async || {
            compute.target_size.load(Ordering::SeqCst) == 1
        })
        .await;
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-fit".into(), "RUNNING".into());
        fleet.host("hosts-fit").await
    };
    let ((status, body), _host) = tokio::join!(fitting, register);
    assert_eq!(status, 201, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn empty_host_refusal_does_not_buy_identical_hosts_on_each_retry() {
    let (fleet, compute) = cold_profile(8192, 4, true, 3).await;
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-empty".into(), "RUNNING".into());
    compute.target_size.store(1, Ordering::SeqCst);
    let host = fleet.host("hosts-empty").await;
    host.behave(super::lifecycle::refuse_creates);
    let (status, body) = fleet
        .post(
            "/v1/sandboxes",
            json!({"vcpus":2,"cpu_request_millis":2000,"memory_mib":4096}),
        )
        .await;
    assert!(matches!(status, 429 | 503), "{status}: {body}");
    assert!(host.ops().contains(&"create"));
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unknown_limits_discover_once_then_refuse_an_impossible_cpu_request() {
    let (fleet, compute) = cold_limits(8192, 4, true, 8, 0, 0).await;
    let create = || {
        fleet.post(
            "/v1/sandboxes",
            json!({"vcpus":8,"cpu_request_millis":8000,"memory_mib":4096}),
        )
    };
    let register = async {
        until(Duration::from_secs(4), "one discovery VM", async || {
            compute.target_size.load(Ordering::SeqCst) == 1
        })
        .await;
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-small".into(), "RUNNING".into());
        let host = FakeHost::start(
            &fleet,
            "hosts-small",
            Capacity {
                cpu_millis: 4000,
                cpu_free_millis: 4000,
                ..roomy()
            },
        )
        .await;
        host.behave(super::lifecycle::refuse_creates);
        host.restarts_in_place_as(|info| {
            info.cpu_millis = 4000;
            info.memory_mib = 8192;
        });
        fleet.sees(&host).await;
        host
    };
    let (first, second, third, _host) = tokio::join!(create(), create(), create(), register);
    for (status, body) in [first, second, third] {
        assert!(matches!(status, 429 | 503), "{status}: {body}");
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
    let _large = fleet.host("fixed-large").await;
    let (status, body) = create().await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["host"], "fixed-large");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mixed_burst_during_resize_keeps_one_snapshot_despite_an_empty_refusal() {
    let (fleet, compute) = cold_limits(8192, 8, true, 12, 8000, 65536).await;
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-old".into(), "RUNNING".into());
    compute.target_size.store(1, Ordering::SeqCst);
    let host = FakeHost::start(
        &fleet,
        "hosts-old",
        Capacity {
            cpu_millis: 4000,
            cpu_free_millis: 4000,
            ..roomy()
        },
    )
    .await;
    host.restarts_in_place_as(|info| info.cpu_millis = 4000);
    host.behave(super::lifecycle::refuse_creates);
    fleet.sees(&host).await;
    let burst = futures::future::join_all((0..6).map(|id| {
        let cpu = if id < 4 { 4000 } else { 8000 };
        fleet.post(
            "/v1/sandboxes",
            json!({
                "request_id":format!("resize-{id}"), "vcpus":8,
                "memory_mib":4096, "cpu_request_millis":cpu
            }),
        )
    }));
    let goal = async {
        until(
            Duration::from_secs(8),
            "old member plus four boots",
            async || {
                host.ops().contains(&"create") && compute.target_size.load(Ordering::SeqCst) >= 5
            },
        )
        .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(compute.target_size.load(Ordering::SeqCst), 5);
    };
    tokio::select! {
        () = goal => {},
        results = burst => panic!("unexpected early completion: {results:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cold_profile_counts_the_same_slots_as_placement() {
    for (nested, cpu, expected) in [(true, 100, 43), (false, 100, 11), (true, 2000, 128)] {
        let (fleet, compute) = cold_profile(24576, 160, nested, 12).await;
        let burst = futures::future::join_all((0..256).map(|id| {
            fleet.post(
                "/v1/sandboxes",
                json!({
                    "request_id": format!("burst-{id}"),
                    "vcpus": 2,
                    "cpu_request_millis":cpu,
                    "memory_mib": 4096,
                    "memory_request_mib": 1024,
                }),
            )
        }));
        let goal = async {
            until(Duration::from_secs(9), "burst target", async || {
                compute.target_size.load(Ordering::SeqCst) >= expected
            })
            .await;
            tokio::time::sleep(Duration::from_millis(500)).await;
            assert_eq!(compute.target_size.load(Ordering::SeqCst), expected);
        };
        tokio::select! {
            () = goal => {},
            results = burst => panic!("unexpected early completion: {:?}", results.first()),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn burst_at_zero_grows_in_parallel_before_first_registration() {
    let (fleet, compute) = cold_fleet(9000, 3).await;
    let create = || fleet.post("/v1/sandboxes", json!({"vcpus":1,"memory_mib":4096}));
    let register = async {
        until(Duration::from_secs(5), "three boots", async || {
            compute.target_size.load(Ordering::SeqCst) == 3
        })
        .await;
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-burst".into(), "RUNNING".into());
        fleet.host("hosts-burst").await
    };
    let (first, second, third, fourth, fifth, _host) =
        tokio::join!(create(), create(), create(), create(), create(), register);
    for (status, body) in [first, second, third, fourth, fifth] {
        assert_eq!(status, 201, "{body}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mixed_size_cold_creates_share_the_first_vm() {
    let (fleet, compute) = cold_fleet(8192, 4).await;
    let create = |memory| fleet.post("/v1/sandboxes", json!({"vcpus":1,"memory_mib":memory}));
    let register = async {
        until(Duration::from_secs(5), "a boot", async || {
            compute.target_size.load(Ordering::SeqCst) > 0
        })
        .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-mixed".into(), "RUNNING".into());
        fleet.host("hosts-mixed").await
    };
    let (large, small, _host) = tokio::join!(create(4096), create(2048), register);
    assert_eq!((large.0, small.0), (201, 201));
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stalled_describe_neither_extends_create_nor_hides_new_fixed_hosts() {
    let (fleet, compute) = cold_profile(8192, 4, true, 2).await;
    compute.stall_describe.store(true, Ordering::SeqCst);
    let create = || fleet.post("/v1/sandboxes", json!({"vcpus":1,"memory_mib":4096}));
    let started = tokio::time::Instant::now();
    let (status, body) = tokio::time::timeout(Duration::from_secs(4), create())
        .await
        .unwrap();
    assert!(matches!(status, 429 | 503), "{status}: {body}");
    assert!(started.elapsed() >= Duration::from_secs(2));
    let register = async {
        tokio::time::sleep(Duration::from_millis(400)).await;
        fleet.host("fixed-late").await
    };
    let ((status, body), _host) = tokio::join!(create(), register);
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["host"], "fixed-late");
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stalled_wake_observes_another_replica_consuming_the_last_slot() {
    use super::support::{TEAM, declare_gone, given_up, id};
    use compute_control::view::Refused;
    use compute_fleet::{Demand, Offers, Prefer};
    let (fleet, compute) = cold_fleet(8192, 4).await;
    let owner = fleet.host("fixed-owner").await;
    let (status, body) = fleet
        .post("/v1/sandboxes", json!({"vcpus":1,"memory_mib":4096}))
        .await;
    assert_eq!(status, 201, "{body}");
    let name = body["id"].as_str().unwrap();
    let sandbox = id(name);
    owner.archive(sandbox, 1).await;
    owner.renewing(false);
    given_up(&fleet, &owner).await;
    declare_gone(&fleet, &owner).await;
    let dest = FakeHost::start(
        &fleet,
        "fixed-last",
        Capacity {
            memory_free_mib: 4096,
            ..roomy()
        },
    )
    .await;
    fleet.sees(&dest).await;
    let local = fleet.running.service.view();
    // Only the first replica remembers a refusal from the last host.
    let row = fleet.store.sandbox(sandbox).await.unwrap().unwrap();
    let prefer = row
        .class
        .as_deref()
        .and_then(|c| local.class(c))
        .map_or(Prefer::Any, Prefer::Class);
    local.refused(
        HostId(dest.id()),
        Refused::Place(Demand {
            prefer,
            memory_mib: 4096,
            memory_max_mib: 4096,
            cpu_millis: 0,
            vcpus: 1,
            disk_mib: 0,
            reach: Offers::NONE,
        }),
    );
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    let second = compute_control::start(
        fleet.store.clone(),
        compute_control::Config {
            api: addr,
            api_tls: None,
            hosts: addr,
            tls: fleet.pki.service(),
            identity: None,
            archive: Some(fleet.objects.clone()),
            settings: fleet.running.service.settings().clone(),
            operator: "operator".into(),
            scaling: None,
            seed: 9,
            e2b: None,
            metrics: None,
            host_metrics: None,
            image_sources: std::collections::BTreeMap::new(),
        },
    )
    .await
    .unwrap();
    compute.stall_describe.store(true, Ordering::SeqCst);
    let other = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(dest.adopts(sandbox), [] as [bool; 0]);
        second
            .service
            .wake(
                TEAM,
                sandbox,
                compute_protocol::host::PriorityName::Interactive,
            )
            .await
            .unwrap();
        dest.set_capacity(Capacity {
            memory_free_mib: 0,
            sandboxes: 1,
            awake: 1,
            ..roomy()
        });
    };
    let path = format!("/v1/sandboxes/{name}/wake");
    let ((status, result), ()) = tokio::join!(fleet.post(&path, json!({})), other);
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["host"], "fixed-last");
    assert_eq!(dest.adopts(sandbox).len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn wake_waits_for_fixed_owner_or_archive_destination_during_cloud_outage() {
    use super::support::{declare_gone, given_up, id};
    for (archived, memory, cpu, stalled) in [
        (false, 12288, 100, false),
        (true, 12288, 100, false),
        (false, 4096, 8000, false),
        (true, 4096, 8000, false),
        (false, 4096, 2000, false),
        (true, 4096, 2000, false),
        (false, 4096, 2000, true),
        (true, 4096, 2000, true),
    ] {
        let (fleet, compute) = cold_fleet(8192, 4).await;
        let owner = fleet.host("fixed-owner").await;
        let (status, body) = fleet
            .post(
                "/v1/sandboxes",
                json!({"vcpus":8,"cpu_request_millis":cpu,"memory_mib":memory,"memory_request_mib":4096}),
            )
            .await;
        assert_eq!(status, 201, "{body}");
        let sandbox = body["id"].as_str().unwrap();
        let (status, body) = fleet
            .post(
                &format!("/v1/sandboxes/{sandbox}/sleep"),
                json!({"level":"paused"}),
            )
            .await;
        assert_eq!(status, 204, "{body}");
        let (fixed, op) = if archived {
            owner.archive(id(sandbox), 1).await;
            let other = fleet.host("fixed-other").await;
            other.behave(super::room::refuse_adopts);
            owner.renewing(false);
            given_up(&fleet, &owner).await;
            declare_gone(&fleet, &owner).await;
            (other, "adopt")
        } else {
            owner.behave(super::room::refuse_wakes);
            (owner, "wake")
        };
        // The only viable host is fixed. Even the first wake on this
        // replica must not require the provider to answer describe().
        compute.fail_describe.store(true, Ordering::SeqCst);
        compute.stall_describe.store(stalled, Ordering::SeqCst);
        let path = format!("/v1/sandboxes/{sandbox}/wake");
        let release = async {
            until(Duration::from_secs(5), "fixed host asked", async || {
                fixed.ops().contains(&op)
            })
            .await;
            tokio::time::sleep(Duration::from_millis(500)).await;
            fixed.behave(|_| Act::Ordinary);
            fixed.set_capacity(Capacity {
                sandboxes: 1,
                ..roomy()
            });
        };
        let ((status, body), ()) = tokio::join!(fleet.post(&path, json!({})), release);
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["host"], fixed.name());
        assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn first_build_only_wakes_hosts_that_can_fit_the_guest() {
    use compute_protocol::host::ImageId;
    let (fleet, compute) = cold_fleet(8192, 4).await;
    let images = &fleet.running.service.settings().images;
    images.await_builds(["named"]);
    let create = |image: &str, memory| {
        fleet.post(
            "/v1/sandboxes",
            json!({"image":image,"vcpus":1,"memory_mib":memory,"memory_request_mib":4096}),
        )
    };
    let (status, body) = tokio::time::timeout(Duration::from_secs(3), create("named", 12288))
        .await
        .expect("oversized create must not wait for an image");
    assert_eq!(status, 503, "{body}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 0);
    let build = async {
        until(
            Duration::from_secs(5),
            "first build needs one VM",
            async || compute.target_size.load(Ordering::SeqCst) == 1,
        )
        .await;
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-build".into(), "RUNNING".into());
        let host = fleet.host("hosts-build").await;
        images.set("named", ImageId([7; 32]));
        host
    };
    let ((status, body), _host) = tokio::join!(create("named", 4096), build);
    assert_eq!(status, 201, "{body}");
    let (fixed_fleet, fixed_compute) = cold_fleet(8192, 4).await;
    let _fixed = fixed_fleet.host("fixed-large").await;
    let fixed_images = &fixed_fleet.running.service.settings().images;
    for (name, memory) in [("fixed-only", 12288), ("fits-both", 4096)] {
        fixed_images.await_builds([name]);
        let publish = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            fixed_images.set(name, ImageId([8; 32]));
        };
        let ((status, body), ()) = tokio::join!(
            fixed_fleet.post(
                "/v1/sandboxes",
                json!({"image":name,"vcpus":1,"memory_mib":memory})
            ),
            publish
        );
        assert_eq!(status, 201, "{body}");
        assert_eq!(body["host"], "fixed-large");
        assert_eq!(fixed_compute.target_size.load(Ordering::SeqCst), 0);
    }
}

async fn cold_creates(building: bool) {
    let (fleet, compute) = cold_fleet(65536, 3).await;
    let fixed = FakeHost::start(
        &fleet,
        "fixed",
        Capacity {
            memory_free_mib: 0,
            ..roomy()
        },
    )
    .await;
    fixed.behave(super::lifecycle::refuse_creates);
    fleet.sees(&fixed).await;
    let register = async {
        until(
            Duration::from_secs(5),
            "a create wakes the empty group",
            async || compute.target_size.load(Ordering::SeqCst) == 1,
        )
        .await;
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-cold".into(), "RUNNING".into());
        if !building {
            return fleet.host("hosts-cold").await;
        }
        let host = FakeHost::start(&fleet, "hosts-cold", roomy()).await;
        host.behave(
            |envelope| match super::lifecycle::refuse_creates(envelope) {
                Act::Reply(compute_protocol::host::Reply::Error { code, .. }) => {
                    Act::Reply(compute_protocol::host::Reply::Error {
                        message: "this host has no base image at /var/lib/compute/base.ext4 yet"
                            .into(),
                        code,
                    })
                }
                other => other,
            },
        );
        fleet.sees(&host).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        host.behave(|_| Act::Ordinary);
        host.set_capacity(Capacity {
            memory_free_mib: roomy().memory_free_mib - 1,
            ..roomy()
        });
        host
    };
    let (a, b, _host) = tokio::join!(fleet.create(json!({})), fleet.create(json!({})), register);
    assert_ne!(a, b);
    assert_eq!(
        compute
            .asked()
            .iter()
            .filter(|s| s.starts_with("resize"))
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_group_grows_before_spare_memory_runs_out_and_only_once() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("resize")),
        "{:?}",
        compute.asked()
    );
    // Its spare runs short as sandboxes fill it.
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        ..roomy()
    });
    until(Duration::from_secs(5), "the group grows", async || {
        compute.asked().contains(&"resize 2".to_owned())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let resizes: Vec<String> = compute
        .asked()
        .into_iter()
        .filter(|asked| asked.starts_with("resize"))
        .collect();
    assert_eq!(resizes, ["resize 2"], "the booting host counts as coming");
}

/// Memory a host frees at once by ending idle VM processes whose state is
/// saved counts as spare: idle sandboxes grow no group until it is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_saved_idle_sandboxes_hold_counts_as_spare_for_the_group() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        memory_reclaimable_mib: 63 * 1024,
        ..roomy()
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    let resized = |compute: &Vec<String>| compute.iter().any(|asked| asked.starts_with("resize"));
    assert!(!resized(&compute.asked()), "{:?}", compute.asked());
    // Once those sandboxes wake, it is gone and the group grows.
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        memory_reclaimable_mib: 0,
        ..roomy()
    });
    until(Duration::from_secs(5), "the group grows", async || {
        compute.asked().contains(&"resize 2".to_owned())
    })
    .await;
}

/// A host of the group that stops renewing, its machine still on the boot
/// it registered from, is reset before its sandboxes lose their owner, and
/// not given up on while the reset is under way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lapsed_host_of_the_group_is_reset_before_it_is_given_up_on() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    compute.booted("hosts-a1b2", &host.boot());
    let sandbox = fleet.create(json!({})).await;
    assert!(host.holds(super::support::id(&sandbox)).is_some());
    compute.hold_operations.store(true, Ordering::SeqCst);
    host.renewing(false);
    until(past_lapse(&fleet), "the host is reset", async || {
        compute.asked().contains(&"reset hosts-a1b2".to_owned())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        counted(&fleet, &host).await,
        "given up on before its reset finished"
    );
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(row["host"], "hosts-a1b2", "{row}");

    compute.hold_operations.store(false, Ordering::SeqCst);
    until(
        Duration::from_secs(5),
        "the host is given up on",
        async || !counted(&fleet, &host).await,
    )
    .await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("start")),
        "a reset host boots by itself: {:?}",
        compute.asked()
    );
}

/// A silent host may still be waited for, but it runs no VM once its term
/// has passed: new sandboxes go to the hosts that renew, not to it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn new_sandboxes_pass_over_a_silent_host_that_is_waited_for() {
    let (fleet, compute) = fleet_giving_up_after(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "RUNNING")],
        Duration::from_secs(60),
    )
    .await;
    let silent = fleet.host("hosts-a1b2").await;
    let renewing = fleet.host("hosts-c3d4").await;
    holding_one(&silent).await;
    silent.renewing(false);
    tokio::time::sleep(fleet.terms.term + Duration::from_secs(1)).await;
    for _ in 0..6 {
        let sandbox = fleet.create(json!({})).await;
        let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
        assert_eq!(row["host"], "hosts-c3d4", "{row}");
    }
    assert!(
        counted(&fleet, &silent).await,
        "given up on while waited for"
    );
    assert!(counted(&fleet, &renewing).await);
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
}

/// Asking the cloud about one silent host's instance holds up nothing
/// else: another host that lapses meanwhile, holding no sandbox, is reset
/// and given up on as soon as its lease allows, however slow the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_answer_about_one_silent_host_holds_up_no_other() {
    let (fleet, compute) = fleet_giving_up_after(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "RUNNING")],
        Duration::from_secs(60),
    )
    .await;
    compute
        .slow_reads
        .lock()
        .unwrap()
        .insert("hosts-a1b2".into(), Duration::from_secs(20));
    let waited_for = fleet.host("hosts-a1b2").await;
    let empty = fleet.host("hosts-c3d4").await;
    holding_one(&waited_for).await;
    waited_for.renewing(false);
    // The waited-for host lapses first, and its read starts and hangs.
    tokio::time::sleep(Duration::from_secs(1)).await;
    empty.renewing(false);
    until(
        past_lapse(&fleet) + Duration::from_secs(2),
        "the empty host is reset and given up on",
        async || reset(&compute, "hosts-c3d4") && !counted(&fleet, &empty).await,
    )
    .await;
    assert!(
        counted(&fleet, &waited_for).await,
        "given up on while waited for"
    );
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
}

/// An answer asked for in an earlier silence says nothing of a later one:
/// an instance found stopped before its host came back and renewed does
/// not end the wait once the host falls silent again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_from_an_earlier_silence_does_not_end_a_later_wait() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("hosts-a1b2").await;
    holding_one(&host).await;
    let set = |status: &str| {
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-a1b2".into(), status.into());
    };
    // The first silence's read finds the instance stopped, and answers
    // late.
    compute
        .slow_reads
        .lock()
        .unwrap()
        .insert("hosts-a1b2".into(), Duration::from_secs(9));
    set("TERMINATED");
    host.renewing(false);
    tokio::time::sleep(past_lapse(&fleet)).await;
    // The host comes back and renews, then falls silent again, running.
    set("RUNNING");
    host.renewing(true);
    tokio::time::sleep(Duration::from_secs(1)).await;
    host.renewing(false);
    // Past the late answer, inside the new wait.
    tokio::time::sleep(Duration::from_secs(11)).await;
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
    assert!(counted(&fleet, &host).await, "given up on while waited for");
}

/// An instance on its way to running, as when it resumes from a suspend
/// with its memory kept, is not taken as fenced: the leader waits until it
/// runs, resets it, and only then gives up on its host.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_resuming_host_of_the_group_is_reset_once_it_runs_before_it_is_given_up_on() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    let set = |status: &str| {
        compute
            .instances
            .lock()
            .unwrap()
            .insert("hosts-a1b2".into(), status.into());
    };
    set("PROVISIONING");
    host.renewing(false);
    tokio::time::sleep(past_lapse(&fleet) + Duration::from_secs(2)).await;
    assert!(
        counted(&fleet, &host).await,
        "given up on while provisioning: {:?}",
        compute.asked()
    );
    set("STAGING");
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(
        counted(&fleet, &host).await,
        "given up on while staging: {:?}",
        compute.asked()
    );
    assert!(compute.asked().is_empty(), "{:?}", compute.asked());
    set("RUNNING");
    until(
        Duration::from_secs(10),
        "the host is given up on",
        async || !counted(&fleet, &host).await,
    )
    .await;
    assert_eq!(compute.asked(), ["reset hosts-a1b2"]);
}

/// While its fence fails, a host is never given up on; once one succeeds,
/// it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_whose_fence_fails_is_kept_until_one_succeeds() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    compute.fail_resets.store(true, Ordering::SeqCst);
    host.renewing(false);
    until(past_lapse(&fleet), "a reset is tried", async || {
        compute
            .asked()
            .contains(&"failed reset hosts-a1b2".to_owned())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(counted(&fleet, &host).await, "given up on without a fence");
    compute.fail_resets.store(false, Ordering::SeqCst);
    until(
        Duration::from_secs(10),
        "the host is given up on",
        async || !counted(&fleet, &host).await,
    )
    .await;
    assert!(compute.asked().contains(&"reset hosts-a1b2".to_owned()));
}

/// A host whose instance is already stopped needs no reset: it is given up
/// on, then started again to register afresh.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_host_of_the_group_is_given_up_on_and_started_again() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    host.renewing(false);
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-a1b2".into(), "TERMINATED".into());
    until(past_lapse(&fleet), "the host is given up on", async || {
        !counted(&fleet, &host).await
    })
    .await;
    until(Duration::from_secs(5), "it is started", async || {
        compute.asked().contains(&"start hosts-a1b2".to_owned())
    })
    .await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("reset")),
        "{:?}",
        compute.asked()
    );
}

/// A stopped instance of the group whose host is gone is started again by
/// the group's next look, as after a leader that stopped between giving up
/// on a host and starting it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_instance_whose_host_is_gone_is_started() {
    let (_fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "TERMINATED")]).await;
    until(Duration::from_secs(5), "it is started", async || {
        compute.asked().contains(&"start hosts-c3d4".to_owned())
    })
    .await;
}

/// A stopped instance the group is recreating itself, as its autohealing
/// does, is left to the group; once the group is done with it and it is
/// still stopped, it is started.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_instance_the_group_is_recreating_is_left_to_it() {
    let (_fleet, compute) = fleet_with(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "TERMINATED")],
        |compute| {
            compute
                .actions
                .lock()
                .unwrap()
                .insert("hosts-c3d4".into(), "RECREATING".into());
        },
    )
    .await;
    // Several of the group's looks.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.contains("hosts-c3d4")),
        "{:?}",
        compute.asked()
    );
    compute.actions.lock().unwrap().remove("hosts-c3d4");
    until(Duration::from_secs(5), "it is started", async || {
        compute.asked().contains(&"start hosts-c3d4".to_owned())
    })
    .await;
}

/// A stopped instance the group deletes before the leader's start reaches
/// it is no failure, and once it has stood without a host past the boot
/// allowance it no longer counts as coming: the group grows past it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stopped_instance_deleted_before_its_start_keeps_the_group_growing() {
    let (fleet, compute) = fleet_with(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "TERMINATED")],
        |compute| {
            compute.deleted.lock().unwrap().insert("hosts-c3d4".into());
        },
    )
    .await;
    let host = fleet.host("hosts-a1b2").await;
    until(Duration::from_secs(5), "its start is tried", async || {
        compute
            .asked()
            .contains(&"gone start hosts-c3d4".to_owned())
    })
    .await;
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        ..roomy()
    });
    until(
        BOOT_WITHIN + Duration::from_secs(5),
        "the group grows",
        async || compute.asked().contains(&"resize 3".to_owned()),
    )
    .await;
    assert!(
        !compute.asked().contains(&"resize 2".to_owned()),
        "the stalled member keeps its place: {:?}",
        compute.asked()
    );
}

/// A member the group never gets running, as when it cannot create the
/// instance, counts as coming only for the boot allowance; past it the
/// group grows around it rather than waiting on it for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_that_never_registers_stops_counting_as_coming() {
    let (fleet, compute) = fleet_with(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "PROVISIONING")],
        |compute| {
            compute
                .actions
                .lock()
                .unwrap()
                .insert("hosts-c3d4".into(), "CREATING".into());
        },
    )
    .await;
    let host = fleet.host("hosts-a1b2").await;
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        ..roomy()
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("resize")),
        "a booting member counts as coming: {:?}",
        compute.asked()
    );
    until(
        BOOT_WITHIN + Duration::from_secs(5),
        "the group grows past it",
        async || compute.asked().contains(&"resize 3".to_owned()),
    )
    .await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.contains("hosts-c3d4")),
        "left to the group: {:?}",
        compute.asked()
    );
}

/// A registered host the group's listing does not name yet takes the
/// place asked for: it is not counted again as coming, so the group grows
/// when that host runs short.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_the_listing_does_not_name_yet_counts_once() {
    let (fleet, compute) = fleet_with(&[], |compute| {
        compute.target_size.store(1, Ordering::SeqCst);
    })
    .await;
    let host = fleet.host("hosts-a1b2").await;
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        ..roomy()
    });
    until(Duration::from_secs(5), "the group grows", async || {
        compute.asked().contains(&"resize 2".to_owned())
    })
    .await;
}

/// A draining host and a stalled member each keep their place in the
/// group: growth asks for the usable host it is short on top of both.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn growth_counts_the_places_draining_and_stalled_hosts_hold() {
    let (fleet, compute) = fleet_with(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "PROVISIONING"),
        ],
        |compute| {
            compute
                .actions
                .lock()
                .unwrap()
                .insert("hosts-e5f6".into(), "CREATING".into());
        },
    )
    .await;
    let host = fleet.host("hosts-a1b2").await;
    let _draining = fleet.host("hosts-c3d4").await;
    let (status, drained) = fleet
        .call(
            reqwest::Method::POST,
            "/v1/hosts/hosts-c3d4/drain",
            Some(OPERATOR_KEY),
            None,
        )
        .await;
    assert_eq!(status, 200, "{drained}");
    host.set_capacity(Capacity {
        memory_free_mib: 1024,
        ..roomy()
    });
    until(
        BOOT_WITHIN + Duration::from_secs(5),
        "the group grows past both",
        async || compute.asked().contains(&"resize 4".to_owned()),
    )
    .await;
    assert!(
        !compute.asked().contains(&"resize 3".to_owned()),
        "{:?}",
        compute.asked()
    );
}

/// A host outside the group has no instance to fence: it is given up on
/// once its lease ran out, as without a group.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_outside_the_group_is_given_up_on_without_a_fence() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("other-1.example").await;
    host.renewing(false);
    until(past_lapse(&fleet), "the host is given up on", async || {
        !counted(&fleet, &host).await
    })
    .await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.contains("other-1")),
        "{:?}",
        compute.asked()
    );
}

/// Has `host` report one sandbox from its next renewal, and waits until the
/// fleet has seen it.
async fn holding_one(host: &FakeHost) {
    host.set_capacity(Capacity {
        sandboxes: 1,
        ..roomy()
    });
    tokio::time::sleep(Duration::from_secs(1)).await;
}

/// Whether the leader asked the cloud to reset instance `name`.
fn reset(compute: &Compute, name: &str) -> bool {
    compute.asked().contains(&format!("reset {name}"))
}

/// Whether the leader asked the cloud to reset, stop or start anything.
fn acted(compute: &Compute) -> bool {
    compute.asked().iter().any(|asked| {
        ["reset ", "stop ", "start "]
            .iter()
            .any(|action| asked.starts_with(action))
    })
}

/// A machine that restarted runs nothing from before: once its host's
/// lease has lapsed and its instance names a later boot than the host
/// registered from, the host is given up on at once, neither waited for
/// nor reset again, and registers again as soon as it asks. Until then,
/// its boot unchanged, it is waited for as any.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_whose_machine_restarted_is_given_up_on_without_a_reset_or_a_wait() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("hosts-a1b2").await;
    compute.booted("hosts-a1b2", &host.boot());
    fleet.create(json!({})).await;
    holding_one(&host).await;
    host.renewing(false);
    tokio::time::sleep(past_lapse(&fleet) + Duration::from_secs(2)).await;
    assert!(counted(&fleet, &host).await, "given up on on the same boot");
    assert!(!acted(&compute), "{:?}", compute.asked());

    // The machine restarts; its agent writes the new boot as it starts.
    compute.booted("hosts-a1b2", &host.restart());
    until(
        Duration::from_secs(15),
        "the host is given up on",
        async || !counted(&fleet, &host).await,
    )
    .await;
    assert!(!acted(&compute), "{:?}", compute.asked());
    let answer = host.register().await;
    assert!(
        matches!(answer, Registered::Registered { .. }),
        "{answer:?}"
    );
    assert!(counted(&fleet, &host).await);
}

/// A lapsed host holding nothing is fenced at once, but a fence finds a
/// machine that restarted since its host registered already fenced, and
/// leaves it be.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lapsed_host_whose_machine_restarted_is_given_up_on_without_a_reset() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    host.renewing(false);
    compute.booted("hosts-a1b2", &host.restart());
    until(past_lapse(&fleet), "the host is given up on", async || {
        !counted(&fleet, &host).await
    })
    .await;
    assert!(!acted(&compute), "{:?}", compute.asked());
}

/// An instance naming another boot counted no later than the one its host
/// registered from, such as one written before, proves no restart: the
/// lapsed host is reset as any.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_lapsed_host_whose_instance_names_an_earlier_boot_is_reset() {
    let (fleet, compute) = fleet(&[("hosts-a1b2", "RUNNING")]).await;
    let host = fleet.host("hosts-a1b2").await;
    let registered = host.boot();
    let earlier = Boot {
        id: "boot-before".into(),
        nth: registered.nth,
    };
    compute.booted("hosts-a1b2", &earlier);
    host.renewing(false);
    until(past_lapse(&fleet), "the host is given up on", async || {
        !counted(&fleet, &host).await
    })
    .await;
    assert!(reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
}

/// A registration from `boot` of the host named `name`, under `attempt`,
/// holding nothing.
fn registration(name: &str, attempt: u64, boot: Boot) -> Register {
    Register {
        host: None,
        attempt,
        info: HostInfo {
            name: name.to_owned(),
            address: "127.0.0.1:1".into(),
            zone: "z".into(),
            profile: "nested".into(),
            cpu_template: "none".into(),
            memory_mib: 4096,
            cpu_millis: 4000,
            disk_mib: 4096,
            offers: Vec::new(),
            boot: Some(boot),
            keeps_memory: true,
        },
        capacity: roomy(),
        held: Vec::new(),
    }
}

/// What decides a fence is the boot named by the registration given up
/// on, not an earlier registration's, which a view behind the store may
/// still show: a host given up on, which registered again from a later
/// boot that its instance names, still runs what it registered then, and
/// is reset.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_view_of_an_earlier_registration_spares_the_current_one_no_reset() {
    let compute = Arc::new(Compute::default());
    compute.target_size.store(1, Ordering::SeqCst);
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-a1b2".into(), "RUNNING".into());
    let api = serve(Arc::clone(&compute)).await;
    let group = Arc::new(GcpGroup::new(GROUP, &api, Credentials::Metadata(api.clone())).unwrap());
    let store = Arc::new(MemoryStore::new());
    let terms = super::support::terms();
    let boot = |id: &str, nth| Boot { id: id.into(), nth };

    let first = registration("hosts-a1b2", 1, boot("boot-a", 1));
    let Admission::Registered { host, .. } = store.register(&first).await.unwrap() else {
        panic!("the first registration is refused");
    };
    // The view sees the first registration, and nothing after it.
    let view = View::new(1, terms.term);
    view.apply(&store.hosts_changed(0).await.unwrap());
    let count = |counted: Vec<Counted>| {
        counted
            .into_iter()
            .find(|counted| counted.host == host)
            .map(|counted| counted.renewals)
    };
    let renewals = count(store.renewals().await.unwrap()).unwrap();
    assert!(store.give_up(host, renewals, 1).await.unwrap().is_some());
    // The machine restarted: its host registers again from the next boot,
    // which its instance names, and then stops renewing.
    let second = registration("hosts-a1b2", 2, boot("boot-b", 2));
    assert!(matches!(
        store.register(&second).await.unwrap(),
        Admission::Registered { host: again, .. } if again == host
    ));
    compute.booted("hosts-a1b2", &boot("boot-b", 2));

    let mut leading = Leading::new(Arc::clone(&store), terms, Some(group));
    let within = tokio::time::Instant::now() + Duration::from_secs(15);
    while !reset(&compute, "hosts-a1b2") {
        assert!(
            tokio::time::Instant::now() < within,
            "never reset: {:?}, counted {:?}",
            compute.asked(),
            count(store.renewals().await.unwrap())
        );
        leading.tick(&view).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// A host cut off only by the network still holds its sandboxes, frozen,
/// and runs them on once it renews again: while it holds sandboxes and its
/// instance runs, the leader waits for it, neither resetting it nor giving
/// up on it, and it comes back with its sandboxes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_holding_sandboxes_is_waited_for_and_comes_back_with_them() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("hosts-a1b2").await;
    let sandbox = fleet.create(json!({})).await;
    holding_one(&host).await;
    host.renewing(false);
    tokio::time::sleep(past_lapse(&fleet) + Duration::from_secs(2)).await;
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
    assert!(counted(&fleet, &host).await, "given up on while waited for");

    host.renewing(true);
    tokio::time::sleep(past_lapse(&fleet)).await;
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
    assert!(counted(&fleet, &host).await);
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(row["host"], "hosts-a1b2", "{row}");
}

/// The wait ends `give_up_after` from the host's last renewal: then it is
/// reset and given up on as any lapsed host of the group is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_holding_sandboxes_is_reset_and_given_up_on_once_the_wait_ends() {
    let terms = super::support::terms();
    let lapse = terms.term + terms.margin;
    let give_up_after = lapse + Duration::from_secs(3);
    let (fleet, compute) = fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], give_up_after).await;
    let host = fleet.host("hosts-a1b2").await;
    holding_one(&host).await;
    host.renewing(false);
    tokio::time::sleep(lapse + Duration::from_secs(1)).await;
    assert!(!reset(&compute, "hosts-a1b2"), "{:?}", compute.asked());
    assert!(counted(&fleet, &host).await);
    until(
        Duration::from_secs(6),
        "the host is reset and given up on",
        async || reset(&compute, "hosts-a1b2") && !counted(&fleet, &host).await,
    )
    .await;
}

/// A silent host whose instance its group finds stopped holds nothing to
/// wait for: it is given up on, and started again, as soon as its lease
/// allows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_whose_instance_stopped_is_given_up_on_without_waiting() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("hosts-a1b2").await;
    holding_one(&host).await;
    host.renewing(false);
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-a1b2".into(), "TERMINATED".into());
    until(past_lapse(&fleet), "the host is given up on", async || {
        !counted(&fleet, &host).await
    })
    .await;
    until(Duration::from_secs(5), "it is started", async || {
        compute.asked().contains(&"start hosts-a1b2".to_owned())
    })
    .await;
}

/// A silent host that holds no sandbox has nothing to keep: it is reset and
/// given up on as soon as its lease allows, however long the leader would
/// wait for one that holds some.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_holding_no_sandbox_is_given_up_on_without_waiting() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("hosts-a1b2").await;
    host.renewing(false);
    until(
        past_lapse(&fleet) + Duration::from_secs(2),
        "the host is reset and given up on",
        async || reset(&compute, "hosts-a1b2") && !counted(&fleet, &host).await,
    )
    .await;
}

/// A host outside the group holding sandboxes is waited for too: nothing
/// says whether its machine still runs them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_silent_host_outside_the_group_holding_sandboxes_is_waited_for() {
    let (fleet, compute) =
        fleet_giving_up_after(&[("hosts-a1b2", "RUNNING")], Duration::from_secs(60)).await;
    let host = fleet.host("other-1.example").await;
    holding_one(&host).await;
    host.renewing(false);
    tokio::time::sleep(past_lapse(&fleet) + Duration::from_secs(2)).await;
    assert!(counted(&fleet, &host).await, "given up on while waited for");
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.contains("other-1")),
        "{:?}",
        compute.asked()
    );
}

/// A key made for the tests alone (PKCS #1 DER in base64), the one the
/// identity tests sign with: it signs nothing else.
const TEST_KEY: &str = include_str!("../../src/testdata/token-signer.rsa.b64");

/// DER's length of `len` bytes.
fn der_len(len: usize) -> Vec<u8> {
    match u16::try_from(len) {
        Ok(short) if short < 0x80 => vec![u8::try_from(short).unwrap()],
        Ok(long) if long <= 0xff => vec![0x81, u8::try_from(long).unwrap()],
        Ok(long) => {
            let [high, low] = long.to_be_bytes();
            vec![0x82, high, low]
        }
        Err(_) => unreachable!("a test key"),
    }
}

/// The test key in PKCS #8, as Google's key files hold one.
fn test_key_pkcs8() -> Vec<u8> {
    use base64::Engine as _;
    let pkcs1 = base64::engine::general_purpose::STANDARD
        .decode(TEST_KEY.split_whitespace().collect::<String>())
        .unwrap();
    let mut body = vec![0x02, 0x01, 0x00];
    // rsaEncryption, no parameters.
    body.extend([
        0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
    ]);
    body.push(0x04);
    body.extend(der_len(pkcs1.len()));
    body.extend(pkcs1);
    let mut der = vec![0x30];
    der.extend(der_len(body.len()));
    der.extend(body);
    der
}

/// A key file as `gcloud iam service-accounts keys create` writes one,
/// whose token endpoint is `token_uri`.
fn key_file(token_uri: &str) -> Vec<u8> {
    use base64::Engine as _;
    let encoded = base64::engine::general_purpose::STANDARD.encode(test_key_pkcs8());
    let lines: Vec<&str> = encoded
        .as_bytes()
        .chunks(64)
        .map(|line| std::str::from_utf8(line).unwrap())
        .collect();
    let pem = format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
        lines.join("\n")
    );
    serde_json::to_vec(&json!({
        "type": "service_account",
        "project_id": "p",
        "private_key_id": "key-1",
        "private_key": pem,
        "client_email": "control@p.iam.gserviceaccount.com",
        "client_id": "1",
        "token_uri": token_uri,
    }))
    .unwrap()
}

/// What the fake token endpoint was sent and gave out.
#[derive(Default)]
struct Grants {
    /// Token requests whose assertion verified, with its claims.
    granted: Mutex<Vec<Value>>,
}

/// Grants a token for an assertion the test key signed, and only then.
async fn grant(State(grants): State<Arc<Grants>>, body: String) -> Response {
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let form: HashMap<String, String> = form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    if form.get("grant_type").map(String::as_str)
        != Some("urn:ietf:params:oauth:grant-type:jwt-bearer")
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let assertion = &form["assertion"];
    let (signed, signature) = assertion.rsplit_once('.').unwrap();
    let key = ring::signature::RsaKeyPair::from_pkcs8(&test_key_pkcs8()).unwrap();
    let public = ring::signature::UnparsedPublicKey::new(
        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
        ring::signature::KeyPair::public_key(&key).as_ref().to_vec(),
    );
    if public
        .verify(
            signed.as_bytes(),
            &URL_SAFE_NO_PAD.decode(signature).unwrap(),
        )
        .is_err()
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let (header, claims) = signed.split_once('.').unwrap();
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(header).unwrap()).unwrap();
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
    assert_eq!(
        header,
        json!({"alg": "RS256", "typ": "JWT", "kid": "key-1"})
    );
    grants.granted.lock().unwrap().push(claims);
    Json(json!({ "access_token": "keyed", "expires_in": 3600, "token_type": "Bearer" }))
        .into_response()
}

/// Answers the group only with the token the key got.
async fn describe_keyed(headers: axum::http::HeaderMap) -> Response {
    if headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        != Some("Bearer keyed")
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(json!({ "targetSize": 1, "baseInstanceName": "hosts" })).into_response()
}

/// A service off Google Cloud signs its own token requests with a service
/// account's key, for the Compute Engine API, and calls the API with the
/// token it got, until that nears its expiry.
#[tokio::test]
async fn a_service_off_google_cloud_gets_its_tokens_with_a_key() {
    let grants = Arc::new(Grants::default());
    let router = axum::Router::new()
        .route("/token", post(grant))
        .route(&format!("/compute/v1/{GROUP}"), get(describe_keyed))
        .with_state(Arc::clone(&grants));
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let api = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let token_uri = format!("{api}/token");
    let key = ServiceAccountKey::from_json(&key_file(&token_uri)).unwrap();
    assert!(!format!("{key:?}").contains("PRIVATE"), "{key:?}");
    let group = GcpGroup::new(GROUP, &api, Credentials::Key(Box::new(key))).unwrap();
    for _ in 0..2 {
        let described = group.describe().await.unwrap();
        assert_eq!(
            (described.target_size, described.base_instance_name.as_str()),
            (1, "hosts")
        );
    }
    let granted = grants.granted.lock().unwrap().clone();
    assert_eq!(granted.len(), 1, "one token, used until it nears expiry");
    let claims = &granted[0];
    assert_eq!(claims["iss"], "control@p.iam.gserviceaccount.com");
    assert_eq!(claims["scope"], "https://www.googleapis.com/auth/compute");
    assert_eq!(claims["aud"], token_uri.as_str());
    let issued = claims["iat"].as_u64().unwrap();
    assert_eq!(claims["exp"].as_u64().unwrap(), issued + 3600);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    assert!(issued.abs_diff(now) < 60, "{issued} vs {now}");
}

/// Only a service account's key file is taken: other credential files,
/// such as workload identity federation's, are refused when the service
/// starts, not on the first fence.
#[test]
fn other_credential_files_are_refused() {
    let mut file: Value =
        serde_json::from_slice(&key_file("https://oauth2.example/token")).unwrap();
    file["type"] = "external_account".into();
    let error = ServiceAccountKey::from_json(&serde_json::to_vec(&file).unwrap()).unwrap_err();
    assert!(error.to_string().contains("external_account"), "{error:#}");
    file["type"] = "service_account".into();
    file["private_key"] = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n".into();
    assert!(ServiceAccountKey::from_json(&serde_json::to_vec(&file).unwrap()).is_err());
    assert!(ServiceAccountKey::from_json(b"{}").is_err());
}

/// Shrinking quickly enough for a test.
const SHRINKING: Shrinking = Shrinking {
    windowed: false,
    after: Duration::from_secs(1),
    drain_every: Duration::from_millis(300),
    drain_within: Duration::from_secs(60),
    adopt_after: None,
    quiet: Duration::from_secs(1),
    rotate_after: None,
};

/// Rotating hosts made before 2026, and shrinking for spare only after
/// longer than a test runs.
const ROTATING: Shrinking = Shrinking {
    after: Duration::from_secs(3600),
    rotate_after: Some(Duration::from_secs(24 * 3600)),
    ..SHRINKING
};
/// Long past [`ROTATING`]'s age, and not yet made.
const OLD: &str = "2025-11-01T00:56:04.154-07:00";
const NEW: &str = "2100-01-01T00:00:00.000-08:00";

/// A host past the group's age is replaced, keeping its sandbox's
/// programs: a group that can spare it drains it at once (no shrink period
/// and no growth) and removes it; the younger hosts stay.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_past_its_age_that_the_group_can_spare_is_drained_and_removed() {
    let (fleet, compute) = fleet_full(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        |compute| {
            *compute.made.lock().unwrap() = [
                ("hosts-a1b2".to_owned(), NEW.to_owned()),
                ("hosts-c3d4".to_owned(), OLD.to_owned()),
                ("hosts-e5f6".to_owned(), NEW.to_owned()),
            ]
            .into();
        },
        Duration::ZERO,
        Some(ROTATING),
    )
    .await;
    let others = [
        fleet.host("hosts-a1b2").await,
        fleet.host("hosts-e5f6").await,
    ];
    let old = fleet.host("hosts-c3d4").await;
    until(
        Duration::from_secs(20),
        "the old host is removed",
        async || compute.asked().contains(&"remove hosts-c3d4".to_owned()),
    )
    .await;
    let asked = compute.asked();
    assert!(
        !asked.iter().any(|asked| asked.starts_with("resize")),
        "{asked:?}"
    );
    assert_eq!(
        asked
            .iter()
            .filter(|asked| asked.starts_with("remove"))
            .count(),
        1,
        "{asked:?}"
    );
    drop((others, old));
    // The leader counts it once the group has taken the removal.
    until(
        Duration::from_secs(10),
        "the rotation is counted",
        async || {
            value(
                &fleet.scrape().await,
                "compute_fleet_rotation_removals_total",
            ) == Some(1.0)
        },
    )
    .await;
}

/// A host past the group's age that the group cannot spare (here it is the
/// group's only host, at its minimum) is replaced first: the group grows
/// by one, and the old host is drained and removed only once the new one
/// has registered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_the_group_cannot_spare_is_replaced_before_it_goes() {
    let (fleet, compute) = fleet_full(
        &[("hosts-a1b2", "RUNNING")],
        |compute| {
            compute
                .made
                .lock()
                .unwrap()
                .insert("hosts-a1b2".to_owned(), OLD.to_owned());
        },
        Duration::ZERO,
        Some(ROTATING),
    )
    .await;
    let _old = fleet.host("hosts-a1b2").await;
    until(
        Duration::from_secs(20),
        "the group grows by one",
        async || compute.asked().contains(&"resize 2".to_owned()),
    )
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let asked = compute.asked();
    assert!(
        !asked.iter().any(|asked| asked.starts_with("remove")),
        "nothing goes before its replacement registers: {asked:?}"
    );
    assert_eq!(
        asked
            .iter()
            .filter(|asked| asked.starts_with("resize"))
            .count(),
        1,
        "grown once, while the new host boots: {asked:?}"
    );
    // The group makes the new instance, and its host registers.
    compute
        .made
        .lock()
        .unwrap()
        .insert("hosts-n3w0".to_owned(), NEW.to_owned());
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-n3w0".to_owned(), "RUNNING".to_owned());
    let _new = fleet.host("hosts-n3w0").await;
    until(
        Duration::from_secs(20),
        "the old host is removed",
        async || compute.asked().contains(&"remove hosts-a1b2".to_owned()),
    )
    .await;
    let asked = compute.asked();
    assert_eq!(
        asked
            .iter()
            .filter(|asked| asked.starts_with("resize"))
            .count(),
        1,
        "{asked:?}"
    );
    assert!(
        !asked.contains(&"remove hosts-n3w0".to_owned()),
        "{asked:?}"
    );
}

/// A host made from an older template than the group's (as after a new
/// bundle) is replaced however young, once rotation is on; a host of the
/// group's template stays, and so does one the group is refreshing, which
/// a refresh that needs a restart leaves listed for good.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_of_an_older_template_is_replaced_however_young() {
    let (fleet, compute) = fleet_full(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        |compute| {
            *compute.template.lock().unwrap() = Some(
                "https://compute.example/compute/v1/projects/p/global/instanceTemplates/hosts-2"
                    .to_owned(),
            );
            *compute.made.lock().unwrap() = [
                ("hosts-a1b2".to_owned(), NEW.to_owned()),
                ("hosts-c3d4".to_owned(), NEW.to_owned()),
                ("hosts-e5f6".to_owned(), NEW.to_owned()),
            ]
            .into();
            *compute.made_from.lock().unwrap() = [
                (
                    "hosts-a1b2".to_owned(),
                    "projects/1038/global/instanceTemplates/hosts-2".to_owned(),
                ),
                (
                    "hosts-c3d4".to_owned(),
                    "projects/1038/global/instanceTemplates/hosts-1".to_owned(),
                ),
                (
                    "hosts-e5f6".to_owned(),
                    "projects/1038/global/instanceTemplates/hosts-2".to_owned(),
                ),
            ]
            .into();
            compute
                .actions
                .lock()
                .unwrap()
                .insert("hosts-c3d4".to_owned(), "REFRESHING".to_owned());
        },
        Duration::ZERO,
        Some(ROTATING),
    )
    .await;
    let _hosts = [
        fleet.host("hosts-a1b2").await,
        fleet.host("hosts-c3d4").await,
        fleet.host("hosts-e5f6").await,
    ];
    until(
        Duration::from_secs(20),
        "the host of the older template is removed",
        async || compute.asked().contains(&"remove hosts-c3d4".to_owned()),
    )
    .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let asked = compute.asked();
    assert_eq!(
        asked
            .iter()
            .filter(|asked| asked.starts_with("remove"))
            .count(),
        1,
        "the hosts of the group's template stay: {asked:?}"
    );
}

/// Reading when the group's instances were made, for rotation, holds up
/// nothing the leader watches: a host that lapses while one of those reads
/// hangs, holding no sandbox, is reset and given up on as soon as its
/// lease allows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_read_of_an_instances_age_holds_up_no_recovery() {
    let (fleet, compute) = fleet_full(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "RUNNING")],
        |compute| {
            *compute.made.lock().unwrap() = [
                ("hosts-a1b2".to_owned(), NEW.to_owned()),
                ("hosts-c3d4".to_owned(), NEW.to_owned()),
            ]
            .into();
            // The leader's first read of hosts-a1b2's age hangs.
            compute
                .slow_reads
                .lock()
                .unwrap()
                .insert("hosts-a1b2".into(), Duration::from_secs(25));
        },
        Duration::from_secs(60),
        Some(ROTATING),
    )
    .await;
    let _hanging = fleet.host("hosts-a1b2").await;
    let empty = fleet.host("hosts-c3d4").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    empty.renewing(false);
    until(
        past_lapse(&fleet) + Duration::from_secs(2),
        "the empty host is reset and given up on",
        async || reset(&compute, "hosts-c3d4") && !counted(&fleet, &empty).await,
    )
    .await;
}

/// What the leader read of an instance holds for that instance only: once
/// the group lists one under the same name with another id (it made it
/// again), the leader reads its age at once rather than going by the one
/// before's for up to an hour; here the cloud says the new one is old.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_instance_listed_under_another_id_is_read_again_at_once() {
    let (fleet, compute) = fleet_full(
        &[("hosts-a1b2", "RUNNING"), ("hosts-c3d4", "RUNNING")],
        |compute| {
            *compute.made.lock().unwrap() = [
                ("hosts-a1b2".to_owned(), NEW.to_owned()),
                ("hosts-c3d4".to_owned(), NEW.to_owned()),
            ]
            .into();
            *compute.ids.lock().unwrap() = [
                ("hosts-a1b2".to_owned(), "1".to_owned()),
                ("hosts-c3d4".to_owned(), "2".to_owned()),
            ]
            .into();
        },
        Duration::ZERO,
        Some(ROTATING),
    )
    .await;
    let _hosts = [
        fleet.host("hosts-a1b2").await,
        fleet.host("hosts-c3d4").await,
    ];
    // Read as young; then listed under another id, and old.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("remove")),
        "{:?}",
        compute.asked()
    );
    compute
        .made
        .lock()
        .unwrap()
        .insert("hosts-a1b2".to_owned(), OLD.to_owned());
    compute
        .ids
        .lock()
        .unwrap()
        .insert("hosts-a1b2".to_owned(), "3".to_owned());
    until(
        Duration::from_secs(20),
        "the instance made again, and old, is removed",
        async || compute.asked().contains(&"remove hosts-a1b2".to_owned()),
    )
    .await;
}

/// A group with more spare than it needs, for long enough, loses its
/// roomiest host: the leader drains it, putting its idle sandbox to sleep
/// with its programs before handing it off (an idle hand-off alone would
/// keep only its files), and removes its instance from the group once it
/// owns nothing. Before, the leader only logged that a host could go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn windowed_leader_waits_then_removes_one_empty_host() {
    let (fleet, compute) = fleet_shrinking(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        Shrinking {
            windowed: true,
            after: Duration::from_secs(2),
            ..SHRINKING
        },
    )
    .await;
    let hosts = [
        fleet.host("hosts-a1b2").await,
        fleet.host("hosts-c3d4").await,
        fleet.host("hosts-e5f6").await,
    ];
    // The host keeps renewing its lease while recovering, but the old
    // capacity must not let the leader remove even a different host.
    hosts[0].starting(true);
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!compute.asked().iter().any(|a| a.starts_with("remove")));
    hosts[0].starting(false);
    until(Duration::from_secs(20), "windowed removal", async || {
        compute.asked().iter().any(|a| a.starts_with("remove"))
    })
    .await;
    assert_eq!(
        compute
            .asked()
            .iter()
            .filter(|a| a.starts_with("remove"))
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_with_plenty_drains_and_removes_a_host_keeping_programs() {
    let (fleet, compute) = fleet_shrinking(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        SHRINKING,
    )
    .await;
    let outgoing = fleet.host("hosts-a1b2").await;
    let sandbox = fleet.create(json!({})).await;
    let id = super::support::id(&sandbox);
    let epoch = outgoing.holds(id).expect("created on the only host");
    // Idle in its host's memory, until it is put to sleep with it.
    let slept = Arc::new(AtomicBool::new(false));
    let saw = Arc::clone(&slept);
    let kept = Arc::new(AtomicBool::new(false));
    let asked_to_keep = Arc::clone(&kept);
    outgoing.behave(move |envelope| match &envelope.request {
        compute_protocol::host::Request::Sleep { id: asked, .. } if *asked == id => {
            saw.store(true, Ordering::SeqCst);
            Act::Ordinary
        }
        compute_protocol::host::Request::HandOff {
            id: asked,
            keep_memory,
            ..
        } if *asked == id => {
            asked_to_keep.store(*keep_memory, Ordering::SeqCst);
            Act::Ordinary
        }
        compute_protocol::host::Request::Status => {
            let (level, durability, memory_saved) = if saw.load(Ordering::SeqCst) {
                ("archived", "remote", true)
            } else {
                ("paused", "volatile", false)
            };
            let mut status = sandbox_status(id, epoch, level, durability, 0);
            status["memory_saved"] = memory_saved.into();
            Act::Reply(host_status(&[status]))
        }
        _ => Act::Ordinary,
    });
    // The others have a little less spare than it.
    let fuller = Capacity {
        memory_free_mib: 60 * 1024,
        ..roomy()
    };
    let others = [
        FakeHost::start(&fleet, "hosts-c3d4", fuller.clone()).await,
        FakeHost::start(&fleet, "hosts-e5f6", fuller).await,
    ];
    until(Duration::from_secs(20), "the host is removed", async || {
        compute.asked().contains(&"remove hosts-a1b2".to_owned())
    })
    .await;
    assert!(slept.load(Ordering::SeqCst));
    assert!(
        kept.load(Ordering::SeqCst),
        "handed off asked to keep its memory, so a wake since the status read loses nothing"
    );
    let ops = outgoing.ops();
    let slept_at = ops.iter().position(|op| *op == "sleep").expect("slept");
    let handed_at = ops
        .iter()
        .position(|op| *op == "hand_off")
        .expect("handed off");
    assert!(slept_at < handed_at, "{ops:?}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert!(row["host"].is_null(), "{row}");
    let asked = compute.asked();
    assert_eq!(
        asked
            .iter()
            .filter(|asked| asked.starts_with("remove"))
            .count(),
        1,
        "{asked:?}"
    );
    assert!(
        !asked.iter().any(|asked| asked.starts_with("resize")),
        "{asked:?}"
    );
    for other in &others {
        assert!(
            !other.ops().contains(&"hand_off"),
            "only the roomiest host goes"
        );
    }
}

/// A sandbox in use keeps its host: it is never forced off, and the host
/// is never removed while it owns one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_whose_sandbox_stays_in_use_is_not_removed() {
    let (fleet, compute) = fleet_shrinking(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        SHRINKING,
    )
    .await;
    let outgoing = fleet.host("hosts-a1b2").await;
    let sandbox = fleet.create(json!({})).await;
    assert!(outgoing.holds(super::support::id(&sandbox)).is_some());
    let fuller = Capacity {
        memory_free_mib: 60 * 1024,
        ..roomy()
    };
    let _others = [
        FakeHost::start(&fleet, "hosts-c3d4", fuller.clone()).await,
        FakeHost::start(&fleet, "hosts-e5f6", fuller).await,
    ];
    // An ordinary host reports its sandbox running.
    until(Duration::from_secs(10), "the host drains", async || {
        let (_, hosts) = fleet
            .call(reqwest::Method::GET, "/v1/hosts", Some(OPERATOR_KEY), None)
            .await;
        hosts
            .as_array()
            .unwrap()
            .iter()
            .any(|host| host["name"] == "hosts-a1b2" && host["state"] == "draining")
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let ops = outgoing.ops();
    assert!(
        !ops.contains(&"hand_off") && !ops.contains(&"sleep"),
        "{ops:?}"
    );
    let asked = compute.asked();
    assert!(
        !asked.iter().any(|asked| asked.starts_with("remove")),
        "{asked:?}"
    );
}

/// A sandbox given to a host by an adopt that never landed (the host
/// failed it, or an older controller left it owned after a refusal) does
/// not hold up that host's drain: the host holds nothing of it, so the
/// drain clears its owner and the host is removed. Before, the drain
/// counted it as left for as long as it ran.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_owning_a_sandbox_it_never_took_is_still_drained_and_removed() {
    let (fleet, compute) = fleet_shrinking(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        // Long enough before a drain for the move below to go first.
        Shrinking {
            after: Duration::from_secs(3),
            ..SHRINKING
        },
    )
    .await;
    let fuller = Capacity {
        memory_free_mib: 60 * 1024,
        ..roomy()
    };
    let first = FakeHost::start(&fleet, "hosts-c3d4", fuller.clone()).await;
    fleet.sees(&first).await;
    let sandbox = fleet.create(json!({})).await;
    let id = super::support::id(&sandbox);
    assert!(first.holds(id).is_some());
    let outgoing = fleet.host("hosts-a1b2").await;
    // It fails the adopt, and the move's hand-off to undo it too, as an
    // older controller's move left such a row.
    outgoing.behave(|envelope| match envelope.request {
        compute_protocol::host::Request::Adopt { .. }
        | compute_protocol::host::Request::HandOff { .. } => {
            Act::Reply(compute_protocol::host::Reply::Error {
                code: compute_protocol::host::ErrorCode::Broken,
                message: "failed".into(),
            })
        }
        _ => Act::Ordinary,
    });
    let (status, failed) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "hosts-a1b2" }),
        )
        .await;
    assert_ne!(status, 200, "{failed}");
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert_eq!(row["host"], "hosts-a1b2", "owned, never landed: {row}");
    assert_eq!(outgoing.holds(id), None);
    outgoing.behave(|_| Act::Ordinary);
    let _other = FakeHost::start(&fleet, "hosts-e5f6", fuller).await;

    until(Duration::from_secs(20), "the host is removed", async || {
        compute.asked().contains(&"remove hosts-a1b2".to_owned())
    })
    .await;
    let (_, row) = fleet.get(&format!("/v1/sandboxes/{sandbox}")).await;
    assert!(row["host"].is_null(), "{row}");
    let (status, woken) = fleet
        .post(&format!("/v1/sandboxes/{sandbox}/wake"), json!({}))
        .await;
    assert_eq!(status, 200, "{woken}");
    assert_ne!(woken["host"], "hosts-a1b2", "{woken}");
}

/// A host the leader removes stops renewing as its machine shuts down on
/// its way to being deleted. That is planned, so while the leader fences
/// it (the fence waits for the instance to stop or go) its renewal age is
/// not reported, and an alert on that age does not page for a removal.
/// Before, the drained, empty host read as unreachable for as long as
/// its fence waited (staging, 5 Dec 2026). A host the group keeps is
/// reported as before, and the removed one is given up as removed once
/// its instance is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_the_leader_removed_does_not_read_as_unreachable_while_it_goes() {
    let (fleet, compute) = fleet_shrinking(
        &[
            ("hosts-a1b2", "RUNNING"),
            ("hosts-c3d4", "RUNNING"),
            ("hosts-e5f6", "RUNNING"),
        ],
        SHRINKING,
    )
    .await;
    let outgoing = fleet.host("hosts-a1b2").await;
    let fuller = Capacity {
        memory_free_mib: 60 * 1024,
        ..roomy()
    };
    let others = [
        FakeHost::start(&fleet, "hosts-c3d4", fuller.clone()).await,
        FakeHost::start(&fleet, "hosts-e5f6", fuller).await,
    ];
    until(Duration::from_secs(20), "the host is removed", async || {
        compute.asked().contains(&"remove hosts-a1b2".to_owned())
    })
    .await;
    // Its machine shuts down: its agent stops renewing, and its instance
    // stops on its way to being deleted, which the fence waits out.
    compute
        .instances
        .lock()
        .unwrap()
        .insert("hosts-a1b2".to_owned(), "STOPPING".to_owned());
    outgoing.renewing(false);
    // One of the group it keeps falls silent too, and is reported.
    others[0].renewing(false);
    let age = |text: &str, name: &str| {
        value(
            text,
            &format!("compute_fleet_host_renewal_age_seconds{{host_name=\"{name}\"}}"),
        )
    };
    tokio::time::sleep(fleet.terms.term / 2).await;
    let text = fleet.scrape().await;
    assert_eq!(age(&text, "hosts-a1b2"), None, "{text}");
    assert!(
        age(&text, "hosts-c3d4").is_some_and(|age| age > 0.5),
        "{text}"
    );
    assert!(age(&text, "hosts-e5f6").is_some(), "{text}");

    // Past its lapse it is still not given up on, as its fence waits for
    // the instance, and still not reported.
    tokio::time::sleep(past_lapse(&fleet)).await;
    let text = fleet.scrape().await;
    assert!(counted(&fleet, &outgoing).await, "its fence waits");
    assert!(
        text.contains("compute_fleet_host_info{host_name=\"hosts-a1b2\",state=\"draining\""),
        "{text}"
    );
    assert_eq!(age(&text, "hosts-a1b2"), None, "{text}");

    // Once its instance is gone, the leader gives it up as removed.
    compute.instances.lock().unwrap().remove("hosts-a1b2");
    until(
        Duration::from_secs(10),
        "the host is given up",
        async || !counted(&fleet, &outgoing).await,
    )
    .await;
    until(
        Duration::from_secs(10),
        "the host counts as removed",
        async || {
            value(
                &fleet.scrape().await,
                "compute_control_hosts_given_up_total{cause=\"removed\"}",
            ) == Some(1.0)
        },
    )
    .await;
}
