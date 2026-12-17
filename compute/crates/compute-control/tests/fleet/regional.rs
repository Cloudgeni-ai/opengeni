//! A regional host group, spread over zones, against a fake Compute Engine
//! API whose instances share names only across zones: the group takes
//! each instance's zone from its listing and acts on it there, never on a
//! machine of the same name in another zone, waits for an instance's
//! operation in its zone and the group's in its region, and finds an
//! instance gone only when no zone of the group has it. Before, a regional
//! group was refused, so the fleet could live in one zone only.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use compute_control::group::{Credentials, Fenced, GcpGroup, Started};
use compute_control::leader::Scaling;
use compute_control::store::Store as _;
use compute_fleet::{HostId, ScalePolicy};
use serde_json::{Value, json};

use super::support::{Fleet, until};

const GROUP: &str = "projects/p/regions/r/instanceGroupManagers/hosts";
const ZONES: [&str; 2] = ["r-a", "r-b"];

/// What the fake API holds and was asked.
#[derive(Default)]
struct Compute {
    target_size: AtomicU32,
    /// Instances by zone and name: their status, and whether the group
    /// manages them (lists them) or they only share its zones.
    instances: Mutex<HashMap<(String, String), (String, bool)>>,
    /// Where the listing puts an instance, by name, whatever its zone is:
    /// a listing behind the instances, as while the group replaces one.
    stale: Mutex<HashMap<String, String>>,
    /// A zone whose reads fail while named.
    failing_zone: Mutex<Option<String>>,
    /// What it was asked, in order: `get ZONE NAME`, `ACTION ZONE NAME`,
    /// `remove PATH`, `operation SCOPE NAME`.
    asked: Mutex<Vec<String>>,
}

impl Compute {
    fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }

    fn note(&self, what: String) {
        self.asked.lock().unwrap().push(what);
    }

    /// Puts the group's instance `name` in `zone`, from any other zone.
    fn put(&self, name: &str, zone: &str, status: &str) {
        let mut instances = self.instances.lock().unwrap();
        instances.retain(|(_, at), (_, managed)| !(*managed && at == name));
        instances.insert(
            (zone.to_owned(), name.to_owned()),
            (status.to_owned(), true),
        );
    }

    /// Puts a machine the group does not manage, named `name`, in `zone`.
    fn put_standalone(&self, name: &str, zone: &str, status: &str) {
        self.instances.lock().unwrap().insert(
            (zone.to_owned(), name.to_owned()),
            (status.to_owned(), false),
        );
    }

    fn status(&self, name: &str, zone: &str) -> Option<String> {
        self.instances
            .lock()
            .unwrap()
            .get(&(zone.to_owned(), name.to_owned()))
            .map(|(status, _)| status.clone())
    }
}

async fn token() -> Json<Value> {
    Json(json!({ "access_token": "token", "expires_in": 3600 }))
}

async fn describe(State(compute): State<Arc<Compute>>) -> Json<Value> {
    Json(json!({
        "targetSize": compute.target_size.load(Ordering::SeqCst),
        "baseInstanceName": "hosts",
        "distributionPolicy": {"zones": ZONES.map(|zone| json!({
            "zone": format!("https://www.googleapis.com/compute/v1/projects/p/zones/{zone}"),
        }))},
    }))
}

async fn group_action(
    State(compute): State<Arc<Compute>>,
    Path(action): Path<String>,
    body: String,
) -> Response {
    match action.as_str() {
        "listManagedInstances" => {
            let mut listed: HashMap<String, (String, String)> = compute
                .instances
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, (_, managed))| *managed)
                .map(|((zone, name), (status, _))| (name.clone(), (zone.clone(), status.clone())))
                .collect();
            for (name, zone) in compute.stale.lock().unwrap().iter() {
                listed
                    .entry(name.clone())
                    .or_insert_with(|| (zone.clone(), "RUNNING".to_owned()))
                    .0
                    .clone_from(zone);
            }
            let managed: Vec<Value> = listed
                .iter()
                .map(|(name, (zone, status))| {
                    json!({
                        "instance": format!("https://www.googleapis.com/compute/v1/projects/p/zones/{zone}/instances/{name}"),
                        "instanceStatus": status,
                        "currentAction": "NONE",
                    })
                })
                .collect();
            Json(json!({ "managedInstances": managed })).into_response()
        }
        "deleteInstances" => {
            let body: Value = serde_json::from_str(&body).unwrap();
            for path in body["instances"].as_array().unwrap() {
                let path = path.as_str().unwrap().to_owned();
                let (zone, name) = path
                    .strip_prefix("projects/p/zones/")
                    .and_then(|rest| rest.split_once("/instances/"))
                    .unwrap();
                // A regional group's instance is named with its zone.
                if !compute
                    .instances
                    .lock()
                    .unwrap()
                    .get(&(zone.to_owned(), name.to_owned()))
                    .is_some_and(|(_, managed)| *managed)
                {
                    return StatusCode::BAD_REQUEST.into_response();
                }
                compute.target_size.fetch_sub(1, Ordering::SeqCst);
                compute.note(format!("remove {path}"));
            }
            // Not done yet: the caller waits on the region's operation.
            Json(json!({ "name": "delete-1", "status": "RUNNING" })).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// An instance in `zone`, as the API reads it: not found in any other.
async fn instance(
    State(compute): State<Arc<Compute>>,
    Path((zone, name)): Path<(String, String)>,
) -> Response {
    compute.note(format!("get {zone} {name}"));
    if compute.failing_zone.lock().unwrap().as_deref() == Some(zone.as_str()) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    match compute.status(&name, &zone) {
        Some(status) => Json(json!({
            "name": name,
            "status": status,
            "id": format!("{zone}-{name}"),
            "creationTimestamp": "2026-12-01T00:00:00.000-08:00",
        }))
        .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn instance_action(
    State(compute): State<Arc<Compute>>,
    Path((zone, name, action)): Path<(String, String, String)>,
) -> Response {
    let mut instances = compute.instances.lock().unwrap();
    let Some((status, _)) = instances.get_mut(&(zone.clone(), name.clone())) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if action == "getGuestAttributes" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let next = match action.as_str() {
        "reset" | "start" => "RUNNING",
        "stop" => "TERMINATED",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    next.clone_into(status);
    drop(instances);
    compute.note(format!("{action} {zone} {name}"));
    Json(json!({ "name": format!("{action}-{name}"), "status": "RUNNING" })).into_response()
}

async fn operation(
    State(compute): State<Arc<Compute>>,
    Path((scope, place, name)): Path<(String, String, String)>,
) -> Json<Value> {
    compute.note(format!("operation {scope}/{place} {name}"));
    Json(json!({ "name": name, "status": "DONE" }))
}

async fn serve(compute: Arc<Compute>) -> String {
    let router = axum::Router::new()
        .route(
            "/computeMetadata/v1/instance/service-accounts/default/token",
            get(token),
        )
        .route(&format!("/compute/v1/{GROUP}"), get(describe))
        .route(
            &format!("/compute/v1/{GROUP}/{{action}}"),
            post(group_action),
        )
        .route(
            "/compute/v1/projects/p/zones/{zone}/instances/{name}",
            get(instance),
        )
        .route(
            "/compute/v1/projects/p/zones/{zone}/instances/{name}/{action}",
            post(instance_action).get(instance_action),
        )
        .route(
            "/compute/v1/projects/p/{scope}/{place}/operations/{name}",
            get(operation),
        )
        .with_state(compute);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

/// The fake API with hosts-a1 in r-a and hosts-b1 in r-b, both running, and
/// a group over it.
async fn regional() -> (Arc<Compute>, String, GcpGroup) {
    let compute = Arc::new(Compute::default());
    compute.target_size.store(2, Ordering::SeqCst);
    compute.put("hosts-a1", "r-a", "RUNNING");
    compute.put("hosts-b1", "r-b", "RUNNING");
    let api = serve(Arc::clone(&compute)).await;
    let group = GcpGroup::new(GROUP, &api, Credentials::Metadata(api.clone())).unwrap();
    (compute, api, group)
}

#[test]
fn a_group_is_zonal_or_regional() {
    let metadata = || Credentials::Metadata("http://metadata.example".into());
    for path in [
        "projects/p/zones/z/instanceGroupManagers/hosts",
        "projects/p/regions/r/instanceGroupManagers/hosts",
        "/projects/p/regions/r/instanceGroupManagers/hosts/",
    ] {
        assert!(
            GcpGroup::new(path, "http://api", metadata()).is_ok(),
            "{path}"
        );
    }
    for path in [
        "projects/p/locations/r/instanceGroupManagers/hosts",
        "projects/p/regions/r/instanceGroupManagers/",
        "projects/p/regions//instanceGroupManagers/hosts",
        "projects/p/zones/z/instanceGroups/hosts",
        "https://compute.googleapis.com/compute/v1/projects/p/zones/z/instanceGroupManagers/h",
    ] {
        assert!(
            GcpGroup::new(path, "http://api", metadata()).is_err(),
            "{path}"
        );
    }
}

/// Listed instances are acted on in their own zones: a fence resets the
/// one in r-b there and waits on r-b's operation, a start starts the one in
/// r-a there, and removing one names it with its zone and waits on the
/// region's operation.
#[tokio::test]
async fn each_instance_is_acted_on_in_its_own_zone() {
    let (compute, _, group) = regional().await;
    compute.put("hosts-a1", "r-a", "TERMINATED");
    let mut members = group.members().await.unwrap();
    members.sort_by(|a, b| a.name.cmp(&b.name));
    assert_eq!(
        members
            .iter()
            .map(|member| (member.name.as_str(), member.stopped))
            .collect::<Vec<_>>(),
        [("hosts-a1", true), ("hosts-b1", false)]
    );

    let fenced = group
        .fence("hosts-b1", None, Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(fenced, Fenced::Reset);
    assert_eq!(group.start("hosts-a1").await.unwrap(), Started::Asked);
    group.remove("hosts-b1").await.unwrap();
    let asked = compute.asked();
    for expected in [
        "get r-b hosts-b1",
        "reset r-b hosts-b1",
        "operation zones/r-b reset-hosts-b1",
        "start r-a hosts-a1",
        "remove projects/p/zones/r-b/instances/hosts-b1",
        "operation regions/r delete-1",
    ] {
        assert!(
            asked.contains(&expected.to_owned()),
            "{expected}: {asked:?}"
        );
    }
    // The listing named each zone: nothing was looked for elsewhere.
    assert!(
        !asked.iter().any(|asked| asked == "get r-a hosts-b1"),
        "{asked:?}"
    );
    assert_eq!(compute.target_size.load(Ordering::SeqCst), 1);
}

/// An instance whose zone is not known yet is found through the group's
/// listing, then read where it is; one in no zone is gone, and a zone that
/// cannot be read proves nothing.
#[tokio::test]
async fn an_instance_is_found_in_its_zone_and_gone_only_from_every_zone() {
    let (compute, _, group) = regional().await;
    assert!(group.may_hold_memory("hosts-b1", None).await.unwrap());
    assert!(group.may_hold_memory("hosts-b1", None).await.unwrap());
    let gets = |name: &str| {
        compute
            .asked()
            .into_iter()
            .filter(|asked| asked.starts_with("get ") && asked.ends_with(name))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        gets("hosts-b1"),
        ["get r-b hosts-b1", "get r-b hosts-b1"],
        "listed in its zone, and read only there"
    );

    assert!(!group.may_hold_memory("hosts-gone", None).await.unwrap());
    assert_eq!(
        group
            .fence("hosts-gone", None, Duration::from_secs(5))
            .await
            .unwrap(),
        Fenced::Gone
    );
    assert_eq!(group.start("hosts-gone").await.unwrap(), Started::Gone);
    group.remove("hosts-gone").await.unwrap();
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("remove")),
        "nothing to remove"
    );

    *compute.failing_zone.lock().unwrap() = Some("r-a".into());
    assert!(
        group
            .fence("hosts-elsewhere", None, Duration::from_secs(5))
            .await
            .is_err(),
        "an unreadable zone may hold it"
    );

    // A zone that cannot be read does not hide the group's instance in
    // another zone: its listing says where it is, and it is fenced there.
    compute.put("hosts-b2", "r-b", "RUNNING");
    assert_eq!(
        group
            .fence("hosts-b2", None, Duration::from_secs(5))
            .await
            .unwrap(),
        Fenced::Reset
    );
    assert!(
        compute.asked().contains(&"reset r-b hosts-b2".to_owned()),
        "{:?}",
        compute.asked()
    );
}

/// A machine the group does not manage, named as its host is, in a zone
/// looked at first, is never taken for the host: with nothing known of
/// where the host is, it is fenced in the zone the group's listing puts
/// it in, and the other machine is left alone. Before, the first zone to
/// have an instance of that name was taken as the host's, so a fence
/// reset (or found stopped) the wrong machine and the leader gave up on a
/// host still running.
#[tokio::test]
async fn a_machine_of_the_same_name_outside_the_group_is_not_fenced() {
    let (compute, _, group) = regional().await;
    compute.put_standalone("hosts-b1", "r-a", "TERMINATED");
    assert_eq!(
        group
            .fence("hosts-b1", None, Duration::from_secs(10))
            .await
            .unwrap(),
        Fenced::Reset
    );
    let asked = compute.asked();
    assert!(
        asked.contains(&"reset r-b hosts-b1".to_owned()),
        "{asked:?}"
    );
    assert!(
        !asked.iter().any(|asked| asked.ends_with("r-a hosts-b1")),
        "the other machine was looked at: {asked:?}"
    );
    assert_eq!(
        compute.status("hosts-b1", "r-a").as_deref(),
        Some("TERMINATED")
    );
    assert_eq!(group.start("hosts-b1").await.unwrap(), Started::Asked);
    assert!(
        compute.asked().contains(&"start r-b hosts-b1".to_owned()),
        "{:?}",
        compute.asked()
    );
}

/// An instance the group does not list is acted on only where it is the
/// one instance of its name in the group's zones, as a zonal group's
/// would be. Two of that name, or one where another zone cannot be read,
/// leave which is which unknown: the fence fails, so the leader keeps the
/// host's leases and tries again, and neither machine is touched.
#[tokio::test]
async fn an_unlisted_instance_is_fenced_only_where_it_is_the_one_of_its_name() {
    let (compute, _, group) = regional().await;
    compute.put_standalone("hosts-left", "r-b", "RUNNING");
    assert_eq!(
        group
            .fence("hosts-left", None, Duration::from_secs(10))
            .await
            .unwrap(),
        Fenced::Reset
    );
    assert!(
        compute.asked().contains(&"reset r-b hosts-left".to_owned()),
        "{:?}",
        compute.asked()
    );

    compute.put_standalone("hosts-twice", "r-a", "RUNNING");
    compute.put_standalone("hosts-twice", "r-b", "RUNNING");
    let error = group
        .fence("hosts-twice", None, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(format!("{error:#}").contains("unknown"), "{error:#}");

    *compute.failing_zone.lock().unwrap() = Some("r-a".into());
    assert!(
        group
            .fence("hosts-left", None, Duration::from_secs(5))
            .await
            .is_err(),
        "the unreadable zone may hold another of its name"
    );
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("reset ") && asked.ends_with("hosts-twice")),
        "{:?}",
        compute.asked()
    );
}

/// A listing behind the instances, putting the group's instance in a zone
/// that no longer has it while another does, as while the group replaces
/// it, proves it neither gone nor where it is: the fence fails and touches
/// nothing, so the leader keeps the host's leases and tries again. Gone
/// only when no zone has one of its name; fenced where it is once the
/// listing agrees. Before, a 404 where the listing put it was taken as
/// gone, and the leader gave up on a host that might still run.
#[tokio::test]
async fn a_listing_behind_the_instances_proves_nothing_gone() {
    let (compute, _, group) = regional().await;
    compute
        .stale
        .lock()
        .unwrap()
        .insert("hosts-b1".into(), "r-b".into());
    compute.put("hosts-b1", "r-a", "RUNNING");
    let error = group
        .fence("hosts-b1", None, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(format!("{error:#}").contains("unknown"), "{error:#}");
    assert!(group.may_hold_memory("hosts-b1", None).await.is_err());

    *compute.failing_zone.lock().unwrap() = Some("r-a".into());
    compute
        .instances
        .lock()
        .unwrap()
        .remove(&("r-a".to_owned(), "hosts-b1".to_owned()));
    assert!(
        group
            .fence("hosts-b1", None, Duration::from_secs(5))
            .await
            .is_err(),
        "the unreadable zone may hold it"
    );
    assert!(
        !compute
            .asked()
            .iter()
            .any(|asked| asked.starts_with("reset ")),
        "{:?}",
        compute.asked()
    );

    *compute.failing_zone.lock().unwrap() = None;
    assert_eq!(
        group
            .fence("hosts-b1", None, Duration::from_secs(5))
            .await
            .unwrap(),
        Fenced::Gone,
        "no zone has one of its name"
    );

    compute.put("hosts-b1", "r-a", "RUNNING");
    compute.stale.lock().unwrap().clear();
    assert_eq!(
        group
            .fence("hosts-b1", None, Duration::from_secs(5))
            .await
            .unwrap(),
        Fenced::Reset
    );
    assert!(
        compute.asked().contains(&"reset r-a hosts-b1".to_owned()),
        "{:?}",
        compute.asked()
    );
}

/// An instance no longer in the zone it was found in is looked for again,
/// and fenced where it is now.
#[tokio::test]
async fn an_instance_not_where_it_was_is_found_again() {
    let (compute, _, group) = regional().await;
    group.members().await.unwrap();
    compute.put("hosts-b1", "r-a", "RUNNING");
    assert_eq!(
        group
            .fence("hosts-b1", None, Duration::from_secs(10))
            .await
            .unwrap(),
        Fenced::Reset
    );
    assert!(
        compute.asked().contains(&"reset r-a hosts-b1".to_owned()),
        "{:?}",
        compute.asked()
    );
}

/// The leader fences a lapsed host of a regional group in the instance's
/// own zone before it gives up on it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_leader_fences_a_lapsed_host_of_a_regional_group_in_its_zone() {
    let (compute, api, _) = regional().await;
    let scaling = Scaling {
        working_hours: None,
        group: Arc::new(GcpGroup::new(GROUP, &api, Credentials::Metadata(api.clone())).unwrap()),
        policy: ScalePolicy {
            spare_per_mille: 0,
            spare_largest: 0,
            largest_mib: 4096,
            largest_cpu_millis: 2000,
            host_memory_mib: 65_536,
            min_hosts: 1,
            max_hosts: 10,
            shrink_to_target: false,
        },
        every: Duration::from_millis(200),
        boot_within: Duration::from_secs(3),
        shrinking: None,
    };
    let fleet = Fleet::start_with(Some(scaling), |_| {}).await;
    let _other = fleet.host("hosts-a1").await;
    let host = fleet.host("hosts-b1").await;
    host.renewing(false);
    let lapse = fleet.terms.term + fleet.terms.margin + Duration::from_secs(5);
    until(lapse, "the host is reset in its zone", async || {
        compute.asked().contains(&"reset r-b hosts-b1".to_owned())
    })
    .await;
    until(
        Duration::from_secs(10),
        "the host is given up on",
        async || {
            !fleet
                .store
                .renewals()
                .await
                .unwrap()
                .iter()
                .any(|counted| counted.host == HostId(host.id()))
        },
    )
    .await;
}

/// A regional group's instance's age is read in its zone. One not where
/// the listing puts it is an error, read again later, never taken for gone
/// (which would read a replaced host's age as none at all); one in no zone
/// is gone. Before regional groups, ages were read in the group's zone.
#[tokio::test]
async fn a_regional_instances_age_is_read_in_its_zone() {
    let (compute, _, group) = regional().await;
    let made = group.made("hosts-b1").await.unwrap().expect("it exists");
    assert_eq!(made.id.as_deref(), Some("r-b-hosts-b1"));
    assert_eq!(made.at_ms, 1_796_112_000_000);
    assert!(
        compute.asked().contains(&"get r-b hosts-b1".to_owned()),
        "{:?}",
        compute.asked()
    );
    assert!(group.made("hosts-gone").await.unwrap().is_none());

    // Moved to r-a while the listing still says r-b.
    compute.put("hosts-b1", "r-a", "RUNNING");
    compute
        .stale
        .lock()
        .unwrap()
        .insert("hosts-b1".into(), "r-b".into());
    assert!(group.made("hosts-b1").await.is_err());
}
