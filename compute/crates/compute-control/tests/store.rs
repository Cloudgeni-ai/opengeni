//! What every store must do, checked against the store in memory and,
//! when `COMPUTE_TEST_POSTGRES` names a database, against Postgres: the
//! conditional writes the service's correctness rests on.
//!
//! Each check uses host names and sandbox ids of its own, so they can share
//! one database and run at once.

use std::collections::BTreeMap;
use std::future::Future;
use std::time::{Duration, Instant};

use compute_control::e2b::lifecycle::{OnTimeout, Record, State};
use compute_control::store::{
    Admission, AgentRef, Arriving, Collector, Found, Gone, HostRow, Import, Imported, Inserted,
    LifecycleRow, Linked, MemoryStore, PointerRow, PostgresStore, RequestRow, SandboxRow, Spec,
    Store, TEMPLATE_PREFIX, TemplateRow, Write, replace_lifecycle,
};
use compute_control::store::{PlacementStore as _, SlotClaims as _};
use compute_fleet::{
    AnsweredAt, Demand, HostId, HostState, Offers, OwnerEpoch, Ownership, Prefer, SandboxId, Sends,
    Stamp,
};
use compute_protocol::fleet::{Boot, Capacity, Held, HostInfo, Register, Renew, Report, Verdict};
use compute_protocol::host::{Id, ImageId, SandboxConfig, SleepConfig};

fn random() -> u64 {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).unwrap();
    u64::from_le_bytes(bytes)
}

/// The time now, which checks give up on hosts at: later than any time
/// [`forgetting`] prunes before.
fn now_ms() -> u64 {
    let since = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    u64::try_from(since.as_millis()).unwrap()
}

fn capacity() -> Capacity {
    Capacity {
        guest: None,
        memory_free_mib: 1024,
        memory_reclaimable_mib: 0,
        paused_holding_commands: 0,
        paused_holding_memory_mib: 0,
        paused_holding_save_mib: 0,
        cpu_millis: 4000,
        cpu_free_millis: 4000,
        vcpus_awake: 0,
        disk_free_mib: 1024,
        disk_available_mib: None,
        disk_reclaimable_mib: 0,
        ready: Vec::new(),
        awake: 0,
        sandboxes: 0,
        pointers_in_service: true,
        reads_packs: true,
        sets_aside: true,
        run: None,
        after_asked_stop: false,
        info: None,
    }
}

/// A registration of a host named `name` under attempt `attempt`.
fn register(name: &str, attempt: u64, held: Vec<Held>) -> Register {
    Register {
        host: None,
        attempt,
        info: HostInfo {
            name: name.to_owned(),
            address: "127.0.0.1:1".into(),
            zone: "zone-a".into(),
            profile: "nested".into(),
            cpu_template: "none".into(),
            memory_mib: 4096,
            cpu_millis: 4000,
            disk_mib: 4096,
            offers: Vec::new(),
            boot: None,
            keeps_memory: false,
        },
        capacity: capacity(),
        held,
    }
}

/// A host name no other check uses.
fn name() -> String {
    format!("host-{:016x}.example", random())
}

fn sandbox(owner: HostId) -> SandboxRow {
    SandboxRow {
        id: Id(SandboxId(u128::from(random()) << 64 | u128::from(random()))),
        team: format!("team-{:x}", random()),
        spec: Spec {
            image: "base".into(),
            config: SandboxConfig {
                disk_mib: None,
                scratch_disk: false,
                reach: Vec::new(),
                vcpus: 1,
                memory_mib: 256,
                memory_request_mib: None,
                cpu_request_millis: None,
                sleep: SleepConfig::RECOMMENDED.keeping_memory(),
                image: None,
                link: None,
            },
            agent: Some(AgentRef {
                workspace: "w".into(),
                agent: "a".into(),
            }),
        },
        metadata: BTreeMap::from([("purpose".to_owned(), "conformance".to_owned())]),
        ownership: Ownership::created(owner),
        sends: Sends::default(),
        class: Some("nested/none".into()),
        created_ms: 1,
        lost: None,
        version: 0,
    }
}

async fn registered<S: Store>(store: &S, register: &Register) -> (HostId, u64) {
    match store.register(register).await.unwrap() {
        Admission::Registered { host, epoch, .. } => (host, epoch.0),
        Admission::StillLive => panic!("{} is still live", register.info.name),
        Admission::Outdated => panic!("{} is outdated", register.info.name),
    }
}

async fn renewals<S: Store>(store: &S, host: HostId) -> Option<u64> {
    store
        .renewals()
        .await
        .unwrap()
        .into_iter()
        .find_map(|counted| (counted.host == host).then_some(counted.renewals))
}

/// Runs a check against every store at hand: `memory` and `postgres` are
/// the same check for each.
async fn each<M, P>(
    memory: impl FnOnce(MemoryStore) -> M,
    postgres: impl FnOnce(PostgresStore) -> P,
) where
    M: Future<Output = ()>,
    P: Future<Output = ()>,
{
    memory(MemoryStore::new()).await;
    if let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") {
        let store = PostgresStore::connect(&url, None, 16).await.unwrap();
        postgres(store).await;
    }
}

async fn registration<S: Store>(store: S) {
    let name = name();
    // Attempts are nonces over the whole of `u64`.
    let attempt = u64::MAX - random() % 1000;
    let first = register(&name, attempt, Vec::new());
    let (host, epoch) = registered(&store, &first).await;
    assert_eq!(
        registered(&store, &first).await,
        (host, epoch),
        "the same attempt is answered again"
    );
    let next = register(&name, attempt - 1, Vec::new());
    assert_eq!(store.register(&next).await.unwrap(), Admission::StillLive);
    // Its pointer requests are answered for it, by its registration and a
    // name its certificate gives, and for no other.
    let names = [format!("other-{name}"), name.clone()];
    assert_eq!(store.registered(epoch, &names).await.unwrap(), Some(host));
    assert_eq!(
        store.registered(epoch, &names[..1]).await.unwrap(),
        None,
        "another name"
    );
    assert_eq!(
        store.registered(epoch + 1, &names).await.unwrap(),
        None,
        "another registration"
    );
    let renew = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(capacity()),
    };
    assert!(
        store
            .renew(&renew, std::slice::from_ref(&name))
            .await
            .unwrap()
    );
    // A restarted agent renews while it takes its sandboxes back, before
    // it can say what it can take on: the capacity last heard stays.
    let starting = Renew {
        seq: 2,
        capacity: None,
        ..renew.clone()
    };
    assert!(
        store
            .renew(&starting, std::slice::from_ref(&name))
            .await
            .unwrap()
    );
    let hosts = store.hosts_changed(0).await.unwrap();
    let row = hosts.iter().find(|row| row.id == host).unwrap();
    assert_eq!((row.seq, &row.capacity), (2, &capacity()));
    assert!(
        !store
            .renew(&renew, &["someone-else.example".into()])
            .await
            .unwrap(),
        "only the host named may renew"
    );
    let count = renewals(&store, host).await.expect("counted");
    assert_eq!(
        store.give_up(host, count - 1, now_ms()).await.unwrap(),
        None,
        "a renewal since saves it"
    );
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    assert_eq!(renewals(&store, host).await, None);
    assert_eq!(
        store
            .registered(epoch, std::slice::from_ref(&name))
            .await
            .unwrap(),
        None,
        "a host given up on"
    );
    assert!(
        !store
            .renew(&renew, std::slice::from_ref(&name))
            .await
            .unwrap(),
        "a lost registration renews nothing"
    );
    let (again, fresh) = registered(&store, &next).await;
    assert_eq!(again, host, "the same host, by name");
    assert!(fresh > epoch, "a fresh epoch");
}

#[tokio::test]
async fn registrations_are_answered_once_refused_while_live_and_renewed_by_their_host() {
    each(registration, registration).await;
}

/// What a host can take on, told by run `run` of its agent.
fn in_run(run: u64) -> Capacity {
    Capacity {
        run: Some(run),
        ..capacity()
    }
}

/// What a host can take on, told by run `run` of its agent, which started
/// after the run before it was asked to stop.
fn in_run_asked(run: u64) -> Capacity {
    Capacity {
        after_asked_stop: true,
        ..in_run(run)
    }
}

/// The latest run of `host`'s agent, and its restarts, as the store holds
/// them.
async fn restarts<S: Store>(store: &S, host: HostId) -> (Option<u64>, u64) {
    let row = row_of(store, host).await;
    (row.run, row.restarts)
}

async fn agent_restarts<S: Store>(store: S) {
    let name = name();
    let names = std::slice::from_ref(&name);
    let mut first = register(&name, random(), Vec::new());
    first.capacity.run = Some(100);
    let (host, epoch) = registered(&store, &first).await;
    assert_eq!(
        restarts(&store, host).await,
        (Some(100), 0),
        "its first run is no restart"
    );
    // Its agent restarts in place, keeping its registration: the new run
    // renews without a capacity while it takes its sandboxes back, then
    // tells its run. A renewal of the earlier run heard late changes
    // nothing.
    let capacities = [
        None,
        Some(in_run(100)),
        Some(in_run(200)),
        Some(in_run(100)),
        Some(in_run(200)),
    ];
    for (seq, capacity) in (1..).zip(capacities) {
        let renew = Renew {
            host: host.0,
            epoch,
            seq,
            capacity,
        };
        assert!(store.renew(&renew, names).await.unwrap());
    }
    assert_eq!(
        restarts(&store, host).await,
        (Some(200), 1),
        "each run counted once"
    );
    // A report tells a run too.
    let report = Report {
        host: host.0,
        epoch,
        capacity: in_run(300),
    };
    assert!(store.report(&report, names).await.unwrap());
    assert_eq!(restarts(&store, host).await, (Some(300), 2));
    // Rebooted and given up on, it registers afresh with a later run, and
    // keeps its count.
    let count = renewals(&store, host).await.expect("counted");
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    let mut again = register(&name, random(), Vec::new());
    again.capacity.run = Some(400);
    let (same, epoch) = registered(&store, &again).await;
    assert_eq!(same, host);
    assert_eq!(restarts(&store, host).await, (Some(400), 3));
    // Upgraded in place: the run before it was asked to stop, so the new
    // run is taken in but is no fault, by renewal or report alike.
    let renew = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(in_run_asked(500)),
    };
    assert!(store.renew(&renew, names).await.unwrap());
    assert_eq!(restarts(&store, host).await, (Some(500), 3));
    let report = Report {
        host: host.0,
        epoch,
        capacity: in_run_asked(600),
    };
    assert!(store.report(&report, names).await.unwrap());
    assert_eq!(restarts(&store, host).await, (Some(600), 3));
    // Rebooted on purpose, it registers afresh after an asked stop: not
    // counted either. One that crashed after is.
    let count = renewals(&store, host).await.expect("counted");
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    let mut planned = register(&name, random(), Vec::new());
    planned.capacity = in_run_asked(700);
    let (same, epoch) = registered(&store, &planned).await;
    assert_eq!(same, host);
    assert_eq!(restarts(&store, host).await, (Some(700), 3));
    let crashed = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(in_run(800)),
    };
    assert!(store.renew(&crashed, names).await.unwrap());
    assert_eq!(restarts(&store, host).await, (Some(800), 4));
}

#[tokio::test]
async fn each_later_run_of_a_hosts_agent_not_asked_for_is_counted_once() {
    each(agent_restarts, agent_restarts).await;
}

/// What a host can take on, telling that it is `info`.
fn telling(info: &HostInfo) -> Capacity {
    Capacity {
        info: Some(info.clone()),
        ..capacity()
    }
}

async fn row_of<S: Store>(store: &S, host: HostId) -> HostRow {
    let rows = store.hosts_changed(0).await.unwrap();
    rows.into_iter().find(|row| row.id == host).unwrap()
}

async fn told_again<S: Store>(store: S) {
    let name = name();
    let mut first = register(&name, random(), Vec::new());
    first.info.boot = Some(Boot {
        id: "first-boot".into(),
        nth: 3,
    });
    // What it registers with carries its description too, kept once.
    first.capacity = telling(&first.info);
    let (host, epoch) = registered(&store, &first).await;
    let registered_row = row_of(&store, host).await;
    assert_eq!(registered_row.info, first.info);
    assert_eq!(
        registered_row.capacity,
        capacity(),
        "kept as its description"
    );

    // Its agent restarts in place with a larger share and another offer,
    // keeping its registration: it says so with what it can take on.
    let grown = HostInfo {
        name: "another-name.example".into(),
        memory_mib: 8192,
        address: "127.0.0.1:2".into(),
        offers: vec!["previews".into()],
        boot: None,
        ..first.info.clone()
    };
    let renew = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(telling(&grown)),
    };
    assert!(
        store
            .renew(&renew, std::slice::from_ref(&name))
            .await
            .unwrap()
    );
    let renewed = row_of(&store, host).await;
    assert!(renewed.changed > registered_row.changed);
    assert_eq!(
        renewed.info,
        HostInfo {
            name: name.clone(),
            boot: first.info.boot.clone(),
            ..grown.clone()
        },
        "all it says, under the name and boot it registered with"
    );
    assert_eq!(renewed.capacity, capacity());

    // A renewal that says nothing, as while it takes its sandboxes back,
    // or one from an earlier release, keeps the description last heard.
    for capacity in [None, Some(capacity())] {
        let quiet = Renew {
            seq: 2,
            capacity,
            ..renew.clone()
        };
        assert!(
            store
                .renew(&quiet, std::slice::from_ref(&name))
                .await
                .unwrap()
        );
        assert_eq!(row_of(&store, host).await.info, renewed.info);
    }
    told_in_reports(&store, &first.info, (host, epoch), &grown).await;
}

/// A report tells what the host is too; one under another registration
/// changes nothing.
async fn told_in_reports<S: Store>(
    store: &S,
    registered: &HostInfo,
    (host, epoch): (HostId, u64),
    grown: &HostInfo,
) {
    let name = &registered.name;
    let shrunk = HostInfo {
        memory_mib: 2048,
        ..grown.clone()
    };
    let report = Report {
        host: host.0,
        epoch,
        capacity: telling(&shrunk),
    };
    let stale = Report {
        epoch: epoch + 1_000_000,
        capacity: telling(&HostInfo {
            memory_mib: 1,
            ..shrunk.clone()
        }),
        ..report.clone()
    };
    assert!(
        !store
            .report(&stale, std::slice::from_ref(name))
            .await
            .unwrap()
    );
    assert!(
        store
            .report(&report, std::slice::from_ref(name))
            .await
            .unwrap()
    );
    let reported = row_of(store, host).await;
    assert_eq!(reported.info, shrunk.told_again(registered));
    assert_eq!(reported.info.memory_mib, 2048);
    assert_eq!(reported.capacity, capacity());

    // Once given up on, what its last renewal tells changes nothing.
    let count = renewals(store, host).await.expect("counted");
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    let late = Renew {
        host: host.0,
        epoch,
        seq: 9,
        capacity: Some(telling(&HostInfo {
            memory_mib: 3,
            ..shrunk
        })),
    };
    assert!(
        !store
            .renew(&late, std::slice::from_ref(name))
            .await
            .unwrap()
    );
    assert_eq!(row_of(store, host).await.info, reported.info);
}

#[tokio::test]
async fn a_host_restarted_in_place_is_kept_as_it_says_it_is_now() {
    each(told_again, told_again).await;
}

async fn conditional_writes<S: Store>(store: S) {
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let mut row = sandbox(host);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Conflict);
    assert_eq!(store.sandbox(row.id).await.unwrap().as_ref(), Some(&row));

    row.metadata.insert("step".into(), "one".into());
    assert_eq!(
        compute_control::store::replace(&store, &mut row)
            .await
            .unwrap(),
        Write::Done
    );
    assert_eq!(row.version, 1);
    let mut stale = row.clone();
    stale.version = 0;
    assert_eq!(store.replace(&stale).await.unwrap(), Write::Conflict);
    assert_eq!(store.sandbox(row.id).await.unwrap().as_ref(), Some(&row));

    let listed = store.list(&row.team, &row.metadata).await.unwrap();
    assert_eq!(listed, vec![row.clone()]);
    let other = BTreeMap::from([("step".to_owned(), "two".to_owned())]);
    assert_eq!(store.list(&row.team, &other).await.unwrap(), Vec::new());
    assert_eq!(store.owned_by(host).await.unwrap(), vec![row.clone()]);

    assert!(!store.delete(row.id, 0).await.unwrap(), "a stale delete");
    assert!(store.delete(row.id, row.version).await.unwrap());
    assert_eq!(store.sandbox(row.id).await.unwrap(), None);
}

#[tokio::test]
async fn sandbox_writes_are_conditional_on_the_version_read() {
    each(conditional_writes, conditional_writes).await;
}

async fn owner_lost<S: Store>(store: S) {
    let (lost, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let mut owned = sandbox(lost);
    assert_eq!(store.insert(&owned).await.unwrap(), Write::Done);
    let count = renewals(&store, lost).await.unwrap();
    assert_eq!(store.give_up(lost, count, now_ms()).await.unwrap(), Some(1));
    let waiting = store.sandbox(owned.id).await.unwrap().unwrap();
    assert_eq!(waiting.ownership, owned.ownership, "it waits for its host");
    let forsaken = store
        .declare_gone(lost, Gone::Declared, now_ms())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(forsaken.len(), 1);

    // Declaring it gone cleared its owner under a raised epoch.
    let cleared = store.sandbox(owned.id).await.unwrap().unwrap();
    assert_eq!(cleared.ownership.owner, None);
    assert!(cleared.ownership.epoch > owned.ownership.epoch);
    assert!(cleared.version > owned.version);
    // Its next owner starts it from its stored files.
    assert!(!cleared.ownership.whole_copy(), "{cleared:?}");

    // Nothing can make it, or a new sandbox, the lost host's again.
    assert_eq!(
        store.insert(&sandbox(lost)).await.unwrap(),
        Write::OwnerLost
    );
    // Nor a host the store never had.
    let unknown = HostId((1 << 62) + random() % 1000);
    assert_eq!(
        store.insert(&sandbox(unknown)).await.unwrap(),
        Write::OwnerLost
    );
    owned = cleared;
    let mut back = owned.clone();
    back.ownership = owned.ownership.give(lost).set;
    assert_eq!(store.replace(&back).await.unwrap(), Write::OwnerLost);
    let mut unknown_owner = owned.clone();
    unknown_owner.ownership = owned.ownership.give(unknown).set;
    assert_eq!(
        store.replace(&unknown_owner).await.unwrap(),
        Write::OwnerLost
    );
    let mut elsewhere = owned.clone();
    elsewhere.ownership = owned.ownership.give(live).set;
    assert_eq!(store.replace(&elsewhere).await.unwrap(), Write::Done);
    let given = store.owned_by(live).await.unwrap().remove(0);
    assert_eq!(given.ownership.owner, Some(live));
    assert!(!given.ownership.whole_copy(), "giving it on keeps that");
    // Cleared from an owner that held nothing, it is no more whole...
    let mut cleared = given.clone();
    cleared.ownership = given.ownership.clear().set;
    assert_eq!(store.replace(&cleared).await.unwrap(), Write::Done);
    let cleared = store.sandbox(owned.id).await.unwrap().unwrap();
    assert!(!cleared.ownership.whole_copy(), "{cleared:?}");
    // ...until an owner hands it off.
    let mut given = cleared.clone();
    given.ownership = cleared.ownership.give(live).set;
    assert_eq!(store.replace(&given).await.unwrap(), Write::Done);
    let given = store.sandbox(owned.id).await.unwrap().unwrap();
    let mut released = given.clone();
    released.ownership = given.ownership.release().set;
    assert_eq!(store.replace(&released).await.unwrap(), Write::Done);
    let handed_off = store.sandbox(owned.id).await.unwrap().unwrap();
    assert!(handed_off.ownership.whole_copy(), "{handed_off:?}");
}

#[tokio::test]
async fn no_write_gives_a_sandbox_to_a_host_given_up_on() {
    each(owner_lost, owner_lost).await;
}

async fn racing_give_up<S: Store>(store: S) {
    // Writes naming a host race its give-up: whichever order they land in,
    // once it is declared gone no sandbox is owned by the lost host.
    for _ in 0..20 {
        let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
        let count = renewals(&store, host).await.unwrap();
        let rows: Vec<SandboxRow> = (0..8).map(|_| sandbox(host)).collect();
        let (writes, given_up) = tokio::join!(
            futures::future::join_all(rows.iter().map(|row| store.insert(row))),
            store.give_up(host, count, now_ms()),
        );
        assert_eq!(
            given_up.unwrap(),
            Some(
                writes
                    .iter()
                    .filter(|write| matches!(write, Ok(Write::Done)))
                    .count()
            )
        );
        // What landed waits for the host, until it is declared gone.
        let forsaken = store
            .declare_gone(host, Gone::Declared, now_ms())
            .await
            .unwrap()
            .unwrap();
        for row in &rows {
            if let Some(stored) = store.sandbox(row.id).await.unwrap() {
                assert_ne!(stored.ownership.owner, Some(host), "{stored:?}");
                assert!(forsaken.iter().any(|lost| lost.id == row.id));
            }
        }
    }
}

#[tokio::test]
async fn writes_racing_a_give_up_never_leave_a_sandbox_with_the_lost_host() {
    each(racing_give_up, racing_give_up).await;
}

/// Whether the store lists `host`, in any state.
async fn listed<S: Store>(store: &S, host: HostId) -> bool {
    store
        .hosts_changed(0)
        .await
        .unwrap()
        .iter()
        .any(|row| row.id == host)
}

async fn forgetting<S: Store>(store: S) {
    let replaced = name();
    let (host, _) = registered(&store, &register(&replaced, random(), Vec::new())).await;
    let owned = sandbox(host);
    assert_eq!(store.insert(&owned).await.unwrap(), Write::Done);
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    // Given up on long ago, before any other check's give-ups, so pruning
    // before then forgets only hosts like this one.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, 10).await.unwrap(), Some(1));
    store.prune_hosts(10).await.unwrap();
    assert!(listed(&store, host).await, "kept until its time is up");
    store.prune_hosts(11).await.unwrap();
    assert!(listed(&store, host).await, "kept while its sandbox waits");
    store
        .declare_gone(host, Gone::Declared, now_ms())
        .await
        .unwrap()
        .unwrap();
    assert!(store.prune_hosts(11).await.unwrap() >= 1);
    assert!(!listed(&store, host).await, "forgotten");
    assert!(listed(&store, live).await, "a live host is kept");
    assert_eq!(renewals(&store, host).await, None);

    // A write naming the forgotten host is refused, as for any host given
    // up on; one naming no owner, or a live one, is not.
    assert_eq!(
        store.insert(&sandbox(host)).await.unwrap(),
        Write::OwnerLost
    );
    let cleared = store.sandbox(owned.id).await.unwrap().unwrap();
    assert_eq!(cleared.ownership.owner, None);
    let mut back = cleared.clone();
    back.ownership = cleared.ownership.give(host).set;
    assert_eq!(store.replace(&back).await.unwrap(), Write::OwnerLost);
    let mut unowned = cleared.clone();
    unowned.metadata.insert("step".into(), "unowned".into());
    assert_eq!(store.replace(&unowned).await.unwrap(), Write::Done);
    let mut unowned = store.sandbox(owned.id).await.unwrap().unwrap();
    let mut elsewhere = unowned.clone();
    elsewhere.ownership = unowned.ownership.give(live).set;
    assert_eq!(store.replace(&elsewhere).await.unwrap(), Write::Done);
    unowned = store.sandbox(owned.id).await.unwrap().unwrap();
    assert_eq!(unowned.ownership.owner, Some(live));

    // Its name registers afresh, as a new host that writes may name.
    let (again, _) = registered(&store, &register(&replaced, random(), Vec::new())).await;
    assert_ne!(again, host, "a new host");
    assert!(renewals(&store, again).await.is_some());
    assert_eq!(store.insert(&sandbox(again)).await.unwrap(), Write::Done);
    store.prune_hosts(11).await.unwrap();
    assert!(listed(&store, again).await, "a registered host is kept");
}

#[tokio::test]
async fn hosts_given_up_on_are_forgotten_in_time_and_stay_refused() {
    each(forgetting, forgetting).await;
}

/// The state the store has for `host`.
async fn state<S: Store>(store: &S, host: HostId) -> HostState {
    store
        .hosts_changed(0)
        .await
        .unwrap()
        .iter()
        .find(|row| row.id == host)
        .expect("listed")
        .state
}

/// Gives up on `host` and registers it again, as after a fence.
async fn back_after_a_fence<S: Store>(store: &S, name: &str, host: HostId) {
    let count = renewals(store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    assert_eq!(state(store, host).await, HostState::Lost);
    let (again, _) = registered(store, &register(name, random(), Vec::new())).await;
    assert_eq!(again, host, "the same host, by name");
}

async fn drained<S: Store>(store: S) {
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    assert_eq!(state(&store, host).await, HostState::Live);
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(
        state(&store, host).await,
        HostState::Draining,
        "a drained host comes back drained"
    );
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(
        state(&store, host).await,
        HostState::Live,
        "an undrained host comes back live"
    );

    // Undrained while given up on, it stays given up on, then comes back
    // live; a host given up on cannot be drained.
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap(),
        "undrained while given up on"
    );
    assert_eq!(state(&store, host).await, HostState::Lost);
    assert!(
        !store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap(),
        "undrained once"
    );
    assert!(
        !store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap(),
        "not drained while given up on"
    );
    let (again, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    assert_eq!(again, host);
    assert_eq!(state(&store, host).await, HostState::Live);
}

#[tokio::test]
async fn a_drained_host_given_up_on_registers_again_drained_until_undrained() {
    each(drained, drained).await;
}

async fn draining_owner<S: Store>(store: S) {
    let (draining, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let mut kept = sandbox(draining);
    assert_eq!(store.insert(&kept).await.unwrap(), Write::Done);
    let mut moving = sandbox(live);
    assert_eq!(store.insert(&moving).await.unwrap(), Write::Done);
    assert!(store.drain_to_remove(draining, now_ms()).await.unwrap());

    // Nothing new goes to it: not a new sandbox, not one another host
    // owned, not one nobody owns.
    assert_eq!(
        store.insert(&sandbox(draining)).await.unwrap(),
        Write::OwnerLost
    );
    let mut taken = moving.clone();
    taken.ownership = moving.ownership.give(draining).set;
    assert_eq!(store.replace(&taken).await.unwrap(), Write::OwnerLost);
    let mut released = moving.clone();
    released.ownership = moving.ownership.release().set;
    assert_eq!(store.replace(&released).await.unwrap(), Write::Done);
    moving = store.sandbox(moving.id).await.unwrap().unwrap();
    let mut adopted = moving.clone();
    adopted.ownership = moving.ownership.give(draining).set;
    assert_eq!(
        store.replace(&adopted).await.unwrap(),
        Write::OwnerLost,
        "an adoption whose hand-off began before the drain goes elsewhere"
    );
    let mut elsewhere = moving.clone();
    elsewhere.ownership = moving.ownership.give(live).set;
    assert_eq!(store.replace(&elsewhere).await.unwrap(), Write::Done);

    // What it owns stays its own, written as ever, until handed off, but
    // is not given to it anew: not even its own sandbox, from the archive.
    let mut confirmed = kept.clone();
    confirmed.sends.landed = Some((
        kept.ownership.epoch,
        AnsweredAt {
            host_epoch: None,
            seq: 1,
        },
    ));
    assert_eq!(store.replace(&confirmed).await.unwrap(), Write::Done);
    kept = store.sandbox(kept.id).await.unwrap().unwrap();
    let mut again = kept.clone();
    again.ownership = kept.ownership.give(draining).set;
    assert_eq!(store.replace(&again).await.unwrap(), Write::OwnerLost);
    let mut handed_off = kept.clone();
    handed_off.ownership = kept.ownership.release().set;
    assert_eq!(store.replace(&handed_off).await.unwrap(), Write::Done);
    assert_eq!(store.owned_by(draining).await.unwrap().len(), 0);

    // An operator's drain is the same; undrained, it takes sandboxes again.
    assert!(
        store
            .set_state(draining, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    assert_eq!(
        store.insert(&sandbox(draining)).await.unwrap(),
        Write::OwnerLost
    );
    assert!(
        store
            .set_state(draining, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    assert_eq!(store.insert(&sandbox(draining)).await.unwrap(), Write::Done);
}

/// A draining host is given no sandbox it does not own already: a move
/// whose hand-off (minutes, at worst) began before the drain landed used to
/// adopt onto it anyway, and the leader could remove it under the sandbox,
/// which then went back to its last stored copy. Refused, the sandbox is
/// placed elsewhere.
#[tokio::test]
async fn a_draining_host_keeps_its_sandboxes_but_is_given_none() {
    each(draining_owner, draining_owner).await;
}

async fn drained_once<S: Store>(store: S) {
    let (one, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (two, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let first = store.try_drain(one).await.unwrap().expect("none runs");
    assert!(
        store.try_drain(one).await.unwrap().is_none(),
        "one at a time"
    );
    let other = store.try_drain(two).await.unwrap();
    assert!(other.is_some(), "another host's is its own");
    drop(first);
    // Postgres lets go once it sees the connection closed.
    for _ in 0..100 {
        if store.try_drain(one).await.unwrap().is_some() {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("a finished drain keeps the next from starting");
}

#[tokio::test]
async fn one_drain_of_a_host_runs_at_a_time() {
    each(drained_once, drained_once).await;
}

async fn leader_drained<S: Store>(store: S) {
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    let began = now_ms() - 3_600_000;
    assert!(store.drain_to_remove(host, began).await.unwrap());
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms),
        (HostState::Draining, Some(began))
    );
    assert!(
        store.drain_to_remove(host, now_ms()).await.unwrap(),
        "again, keeping when it began"
    );
    assert_eq!(row_of(&store, host).await.leader_drained_ms, Some(began));
    back_after_a_fence(&store, &name, host).await;
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms),
        (HostState::Draining, Some(began)),
        "outlasting its host going away and coming back"
    );

    // An operator draining it again makes it theirs.
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms),
        (HostState::Draining, None)
    );
    assert!(
        !store.drain_to_remove(host, now_ms()).await.unwrap(),
        "someone else's drain"
    );
    assert_eq!(row_of(&store, host).await.leader_drained_ms, None);

    // Undrained, it is the leader's to drain again, and taken back it is
    // nobody's drain.
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    let later = now_ms();
    assert!(store.drain_to_remove(host, later).await.unwrap());
    assert_eq!(row_of(&store, host).await.leader_drained_ms, Some(later));
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    let row = row_of(&store, host).await;
    assert_eq!((row.state, row.leader_drained_ms), (HostState::Live, None));

    // Given up on, or unknown, it is not drained.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(0));
    assert!(!store.drain_to_remove(host, now_ms()).await.unwrap());
    assert_eq!(state(&store, host).await, HostState::Lost);
    let unknown = HostId((1 << 62) + random() % 1000);
    assert!(!store.drain_to_remove(unknown, now_ms()).await.unwrap());
}

/// The store notes that the leader drained a host to remove it, and when,
/// so the next leader goes on with that drain as its own; anyone else's
/// drain or undrain ends that.
#[tokio::test]
async fn the_leaders_drain_is_noted_with_when_it_began() {
    each(leader_drained, leader_drained).await;
}

/// A place for a sandbox of its own.
fn place() -> Arriving {
    Arriving {
        sandbox: Id(SandboxId(u128::from(random()))),
        memory_mib: 0,
        cpu_millis: 0,
        disk_mib: 0,
        until_ms: now_ms() + 60_000,
    }
}

async fn places_kept<S: Store>(store: S) {
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    // The host reports 1024 MiB: room for two of these.
    let demand = Demand {
        memory_mib: 256,
        memory_max_mib: 512,
        cpu_millis: 100,
        vcpus: 1,
        disk_mib: 100,
        reach: Offers::NONE,
        prefer: Prefer::Any,
    };
    let (first, second, third) = (place(), place(), place());
    let keep =
        async |place: &Arriving, now: u64| store.keep_place(host, &demand, *place, now).await;
    // Asked for at once, as through several replicas: as many as fit.
    let (one, two, three) = tokio::join!(
        keep(&first, now_ms()),
        keep(&second, now_ms()),
        keep(&third, now_ms())
    );
    let kept: Vec<bool> = [one, two, three]
        .into_iter()
        .map(|kept| kept.unwrap().is_some())
        .collect();
    assert_eq!(kept.iter().filter(|kept| **kept).count(), 2, "{kept:?}");
    let row = row_of(&store, host).await;
    assert_eq!(row.arriving.len(), 2);
    assert!(row.arriving.iter().all(|place| place.memory_mib == 512));
    let (held, other) = (row.arriving[0], row.arriving[1]);
    let refused = [&first, &second, &third]
        .into_iter()
        .find(|place| {
            row.arriving
                .iter()
                .all(|kept| kept.sandbox != place.sandbox)
        })
        .unwrap();

    // One asked for again is kept for longer, also by a wake whose clock
    // is behind, and then only who asked last gives it up.
    let until_ms = |row: &HostRow| {
        let places = row.arriving.iter();
        (places.filter(|place| place.sandbox == held.sandbox))
            .map(|place| place.until_ms)
            .next()
    };
    let mut last = held.until_ms;
    for asked in [last + 5000, last + 5000, last - 5000] {
        let again = Arriving {
            until_ms: asked,
            ..held
        };
        let row = keep(&again, now_ms()).await.unwrap().unwrap();
        let kept = until_ms(&row).unwrap();
        assert!(kept >= asked && kept > last, "{kept} after {last}");
        store.give_up_place(held.sandbox, last).await.unwrap();
        assert_eq!(until_ms(&row_of(&store, host).await), Some(kept));
        last = kept;
    }
    let changed = row_of(&store, host).await.changed;
    assert!(changed > row.changed, "replicas read it");
    store.give_up_place(held.sandbox, last).await.unwrap();
    let row = row_of(&store, host).await;
    assert_eq!(row.arriving, [other]);
    assert!(row.changed > changed);
    assert!(keep(refused, now_ms()).await.unwrap().is_some());

    // The host going away and back, and what it reports, leave them be.
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(row_of(&store, host).await.arriving.len(), 2);

    // One that ended is room again; a draining host keeps no more.
    store
        .end_place(other.sandbox, now_ms() + 1000)
        .await
        .unwrap();
    assert!(keep(&held, now_ms()).await.unwrap().is_none());
    assert!(keep(&held, now_ms() + 2000).await.unwrap().is_some());
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    assert!(keep(&held, now_ms()).await.unwrap().is_none());
}

/// A host keeps places for sandboxes on their way there, no more than it
/// has room for, whoever asks.
#[tokio::test]
async fn a_host_keeps_no_more_places_than_it_has_room_for() {
    each(places_kept, places_kept).await;
}

/// A build from before a place was its sandbox's, still running during a
/// rollout, stored with each which wake asked for it last, and reads no
/// host's row that lacks that. Rows with and without it are read here.
#[tokio::test]
async fn an_older_build_reads_the_places_kept_and_its_own_are_read() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let store = PostgresStore::connect(&url, None, 2).await.unwrap();
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let at = i64::try_from(host.0).unwrap();
    let demand = Demand {
        memory_mib: 256,
        memory_max_mib: 256,
        cpu_millis: 100,
        vcpus: 1,
        disk_mib: 100,
        reach: Offers::NONE,
        prefer: Prefer::Any,
    };
    let kept = store.keep_place(host, &demand, place(), now_ms()).await;
    let kept = kept.unwrap().unwrap().arriving;
    let stored = "select (arriving->0->>'by')::bigint from compute_hosts where id = $1";
    let by: Option<i64> = client.query_one(stored, &[&at]).await.unwrap().get(0);
    assert_eq!(by, Some(0));

    for change in [
        "jsonb_set(arriving, '{0,by}', '18446744073709551615')",
        "arriving #- '{0,by}'",
    ] {
        let change = format!("update compute_hosts set arriving = {change} where id = $1");
        assert_eq!(client.execute(&change, &[&at]).await.unwrap(), 1);
        assert_eq!(row_of(&store, host).await.arriving, kept);
    }
}

async fn taken_back_slow<S: Store>(store: S) {
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    assert!(
        store
            .drain_to_remove(host, now_ms() - 6 * 3_600_000)
            .await
            .unwrap()
    );
    let at = now_ms();
    assert!(store.take_back_slow(host, at).await.unwrap());
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms, row.taken_back_ms),
        (HostState::Live, None, Some(at))
    );
    back_after_a_fence(&store, &name, host).await;
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.taken_back_ms),
        (HostState::Live, Some(at)),
        "outlasting its host going away and coming back"
    );

    // The leader draining it again ends the mark.
    let later = now_ms();
    assert!(store.drain_to_remove(host, later).await.unwrap());
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms, row.taken_back_ms),
        (HostState::Draining, Some(later), None)
    );

    // So does an operator's drain, or undrain of the host taken back.
    assert!(store.take_back_slow(host, at).await.unwrap());
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap()
    );
    let row = row_of(&store, host).await;
    assert_eq!(
        (row.state, row.leader_drained_ms, row.taken_back_ms),
        (HostState::Draining, None, None)
    );
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    assert!(
        store.take_back_slow(host, at).await.unwrap(),
        "live already, noted now"
    );
    assert!(
        !store.take_back_slow(host, at).await.unwrap(),
        "noted already"
    );
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap(),
        "the mark mended away"
    );
    assert_eq!(row_of(&store, host).await.taken_back_ms, None);

    let unknown = HostId((1 << 62) + random() % 1000);
    assert!(!store.take_back_slow(unknown, at).await.unwrap());
}

/// The store notes that the leader took a host back because its
/// sandboxes did not leave its drain in time, and when, so the next
/// leader leaves it be as long; it outlasts the host going away and
/// coming back, and anyone's drain or undrain ends it.
#[tokio::test]
async fn a_host_taken_back_as_too_slow_to_drain_is_noted_with_when() {
    each(taken_back_slow, taken_back_slow).await;
}

/// Moves `host` from `from` to `to` as a build from before the drain mark
/// did.
async fn moved_by_an_older_build(
    client: &tokio_postgres::Client,
    host: HostId,
    from: &'static str,
    to: &'static str,
) {
    let moved = client
        .execute(
            "update compute_hosts set state = $3, changed = nextval('compute_changes') \
             where id = $1 and state = $2",
            &[&i64::try_from(host.0).unwrap(), &from, &to],
        )
        .await
        .unwrap();
    assert_eq!(moved, 1);
}

/// A build from before the mark, still running during a rollout, moves a
/// host without it: repeating the drain or undrain sets the mark for the
/// state the host is in already, so the operator's latest word holds when
/// the host is given up on and comes back. Repeated with the mark in step,
/// it changes nothing.
#[tokio::test]
async fn a_repeated_drain_or_undrain_mends_the_mark_an_older_build_left() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let store = PostgresStore::connect(&url, None, 2).await.unwrap();
    let older = |host, from, to| moved_by_an_older_build(&client, host, from, to);

    // Drained by the older build, then again by this one.
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    older(host, "live", "draining").await;
    assert!(
        store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap(),
        "the mark is set"
    );
    assert!(
        !store
            .set_state(host, HostState::Live, HostState::Draining)
            .await
            .unwrap(),
        "once"
    );
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(state(&store, host).await, HostState::Draining);

    // Undrained by the older build, then again by this one.
    older(host, "draining", "live").await;
    assert!(
        store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap(),
        "the mark is cleared"
    );
    assert!(
        !store
            .set_state(host, HostState::Draining, HostState::Live)
            .await
            .unwrap(),
        "once"
    );
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(state(&store, host).await, HostState::Live);
}

async fn reclaim<S: Store>(store: S) {
    let returning = name();
    let (host, _) = registered(&store, &register(&returning, random(), Vec::new())).await;
    let kept = sandbox(host);
    let moved = sandbox(host);
    for row in [&kept, &moved] {
        assert_eq!(store.insert(row).await.unwrap(), Write::Done);
    }
    let count = renewals(&store, host).await.unwrap();
    store.give_up(host, count, now_ms()).await.unwrap();
    let (other, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let mut taken = store.sandbox(moved.id).await.unwrap().unwrap();
    taken.ownership = taken.ownership.give(other).set;
    assert_eq!(store.replace(&taken).await.unwrap(), Write::Done);

    let held = [&kept, &moved]
        .map(|row| Held {
            id: row.id,
            owner_epoch: row.ownership.epoch.0,
        })
        .to_vec();
    let Admission::Registered { rulings, .. } = store
        .register(&register(&returning, random(), held))
        .await
        .unwrap()
    else {
        panic!("a host given up on registers afresh");
    };
    let verdict = |id: Id| {
        rulings
            .iter()
            .find(|ruling| ruling.id == id)
            .map(|ruling| ruling.verdict)
    };
    assert_eq!(verdict(moved.id), Some(Verdict::Drop));
    let Some(Verdict::Keep { owner_epoch }) = verdict(kept.id) else {
        panic!("{rulings:?}");
    };
    let back = store.sandbox(kept.id).await.unwrap().unwrap();
    assert_eq!(
        (back.ownership.owner, back.ownership.epoch),
        (Some(host), OwnerEpoch(owner_epoch))
    );
    let hosts = store.hosts_changed(0).await.unwrap();
    let row = hosts.iter().find(|row| row.id == host).unwrap();
    assert_eq!(row.state, HostState::Live);
}

#[tokio::test]
async fn a_returning_host_gets_back_only_what_nobody_took() {
    each(reclaim, reclaim).await;
}

async fn reclaim_by_another<S: Store>(store: S) {
    let owner = name();
    let (host, _) = registered(&store, &register(&owner, random(), Vec::new())).await;
    let row = sandbox(host);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    // Its owner hands it off: nobody owns it, and nobody took it since.
    let mut stored = store.sandbox(row.id).await.unwrap().unwrap();
    stored.ownership = stored.ownership.release().set;
    assert_eq!(store.replace(&stored).await.unwrap(), Write::Done);
    let held = vec![Held {
        id: row.id,
        owner_epoch: row.ownership.epoch.0,
    }];
    let verdict = |admission: Admission| {
        let Admission::Registered { rulings, .. } = admission else {
            panic!("{admission:?}");
        };
        rulings
            .iter()
            .find(|ruling| ruling.id == row.id)
            .map(|ruling| ruling.verdict)
    };

    // Another host lists it under the epoch its owner ran it: it gets
    // nothing, and nobody owns it still.
    let other = store
        .register(&register(&name(), random(), held.clone()))
        .await
        .unwrap();
    assert_eq!(verdict(other), Some(Verdict::Drop));
    let after = store.sandbox(row.id).await.unwrap().unwrap();
    assert_eq!(after.ownership.owner, None);

    // Its owner, back with its copy, gets it back.
    let count = renewals(&store, host).await.unwrap();
    store.give_up(host, count, now_ms()).await.unwrap();
    let back = store
        .register(&register(&owner, random(), held))
        .await
        .unwrap();
    assert!(matches!(verdict(back), Some(Verdict::Keep { .. })));
    let after = store.sandbox(row.id).await.unwrap().unwrap();
    assert_eq!(after.ownership.owner, Some(host));
}

#[tokio::test]
async fn a_released_sandbox_goes_back_to_no_other_host() {
    each(reclaim_by_another, reclaim_by_another).await;
}

async fn respec<S: Store>(store: S) {
    let returning = name();
    let (host, _) = registered(&store, &register(&returning, random(), Vec::new())).await;
    let created = sandbox(host);
    assert_eq!(store.insert(&created).await.unwrap(), Write::Done);
    let mut resized = created.clone();
    resized.spec.config.vcpus = 2;
    resized.ownership = Ownership {
        owner: None,
        ..created.ownership
    };
    assert!(
        !store.respec(&resized).await.unwrap(),
        "never while a host owns it"
    );

    // Its host given up on and declared gone, nobody owns it.
    let count = renewals(&store, host).await.unwrap();
    store.give_up(host, count, now_ms()).await.unwrap();
    store
        .declare_gone(host, Gone::Declared, now_ms())
        .await
        .unwrap()
        .unwrap();
    let lost = store.sandbox(created.id).await.unwrap().unwrap();
    assert_eq!(lost.ownership.owner, None);
    let mut resized = lost.clone();
    resized.spec.config.vcpus = 2;
    resized.ownership = lost.ownership.retake(false).set;
    let stale = SandboxRow {
        version: lost.version - 1,
        ..resized.clone()
    };
    assert!(!store.respec(&stale).await.unwrap(), "a stale write");
    let owned = SandboxRow {
        ownership: lost.ownership.give(host).set,
        ..resized.clone()
    };
    assert!(!store.respec(&owned).await.unwrap(), "never to an owner");
    assert!(store.respec(&resized).await.unwrap());
    let now = store.sandbox(created.id).await.unwrap().unwrap();
    assert_eq!(
        now,
        SandboxRow {
            version: lost.version + 1,
            ..resized.clone()
        }
    );

    // Back, the host that held it at its old shape, and from before it
    // was declared gone, sets its copy aside: it may be the newer one.
    let held = vec![Held {
        id: created.id,
        owner_epoch: created.ownership.epoch.0,
    }];
    let Admission::Registered { rulings, .. } = store
        .register(&register(&returning, random(), held))
        .await
        .unwrap()
    else {
        panic!("a host given up on registers afresh");
    };
    assert_eq!(rulings.len(), 1, "{rulings:?}");
    assert_eq!(rulings[0].verdict, Verdict::SetAside);
    let after = store.sandbox(created.id).await.unwrap().unwrap();
    assert_eq!(after.ownership, now.ownership);
    assert!(
        after.lost.unwrap().set_aside_ms.is_some(),
        "the setting aside is noted"
    );
}

#[tokio::test]
async fn a_sandboxs_spec_changes_only_while_nobody_owns_it_and_no_old_holder_gets_it_back() {
    each(respec, respec).await;
}

async fn reclaim_forgotten<S: Store>(store: S) {
    let returning = name();
    let (host, _) = registered(&store, &register(&returning, random(), Vec::new())).await;
    let row = sandbox(host);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    // Given up on long ago, before the give-ups other checks count on
    // keeping, declared gone, then forgotten.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, 5).await.unwrap(), Some(1));
    store
        .declare_gone(host, Gone::Declared, now_ms())
        .await
        .unwrap()
        .unwrap();
    store.prune_hosts(6).await.unwrap();
    assert!(!listed(&store, host).await, "forgotten");

    // Back after being forgotten, it registers as a new host and gets back
    // what it still holds and nobody took.
    let held = vec![Held {
        id: row.id,
        owner_epoch: row.ownership.epoch.0,
    }];
    let Admission::Registered {
        host: again,
        rulings,
        ..
    } = store
        .register(&register(&returning, random(), held))
        .await
        .unwrap()
    else {
        panic!("a forgotten host registers afresh");
    };
    assert_ne!(again, host, "a new host");
    let Some(Verdict::Keep { owner_epoch }) = rulings
        .iter()
        .find(|ruling| ruling.id == row.id)
        .map(|ruling| ruling.verdict)
    else {
        panic!("{rulings:?}");
    };
    let back = store.sandbox(row.id).await.unwrap().unwrap();
    assert_eq!(
        (back.ownership.owner, back.ownership.epoch),
        (Some(again), OwnerEpoch(owner_epoch))
    );
}

#[tokio::test]
async fn a_host_back_after_being_forgotten_gets_back_what_nobody_took() {
    each(reclaim_forgotten, reclaim_forgotten).await;
}

async fn waiting_for_a_lost_host<S: Store>(store: S) {
    let returning = name();
    let (host, _) = registered(&store, &register(&returning, random(), Vec::new())).await;
    let [kept, unlisted] = [sandbox(host), sandbox(host)];
    for row in [&kept, &unlisted] {
        assert_eq!(store.insert(row).await.unwrap(), Write::Done);
    }
    let held = |rows: &[&SandboxRow]| {
        rows.iter()
            .map(|row| Held {
                id: row.id,
                owner_epoch: row.ownership.epoch.0,
            })
            .collect::<Vec<_>>()
    };
    // Given up on long ago, before the give-ups other checks count on
    // keeping, so pruning before then forgets only hosts like this one.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, 3).await.unwrap(), Some(2));

    // Giving up on it leaves its sandboxes its own, waiting for it, and
    // only a host given up on can be declared gone.
    for row in [&kept, &unlisted] {
        let stored = store.sandbox(row.id).await.unwrap().unwrap();
        assert_eq!(stored.ownership, row.ownership, "{stored:?}");
        assert_eq!(stored.lost, None);
    }
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    assert_eq!(
        store
            .declare_gone(live, Gone::Declared, now_ms())
            .await
            .unwrap(),
        None
    );
    store.prune_hosts(4).await.unwrap();
    assert!(listed(&store, host).await, "kept while its sandboxes wait");

    // Back, it keeps what it lists under the same epoch; what it no longer
    // has goes on without it from its stored copy.
    let Admission::Registered { rulings, .. } = store
        .register(&register(&returning, random(), held(&[&kept])))
        .await
        .unwrap()
    else {
        panic!("a host given up on registers afresh");
    };
    assert_eq!(
        rulings
            .iter()
            .find(|ruling| ruling.id == kept.id)
            .map(|ruling| ruling.verdict),
        Some(Verdict::Keep {
            owner_epoch: kept.ownership.epoch.0
        })
    );
    let back = store.sandbox(kept.id).await.unwrap().unwrap();
    assert_eq!(back.ownership.owner, Some(host));
    assert!(back.version > kept.version, "a reader sees it changed");
    let gone = store.sandbox(unlisted.id).await.unwrap().unwrap();
    assert_eq!(gone.ownership.owner, None);
    assert!(gone.ownership.epoch > unlisted.ownership.epoch);

    // Given up on and declared gone, each sandbox it still owns notes the
    // loss; back after all, it gets back what nobody took, the note gone.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, now_ms()).await.unwrap(), Some(1));
    let at_ms = now_ms();
    let forsaken = store
        .declare_gone(host, Gone::Declared, at_ms)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        forsaken.iter().map(|lost| lost.id).collect::<Vec<_>>(),
        [kept.id]
    );
    let noted = store.sandbox(kept.id).await.unwrap().unwrap();
    let lost = noted.lost.clone().unwrap();
    assert_eq!(
        (lost.host.as_str(), lost.why, lost.at_ms, lost.epoch),
        (
            returning.as_str(),
            Gone::Declared,
            at_ms,
            noted.ownership.epoch.0
        )
    );
    assert_eq!(noted.ownership.owner, None);
    let Admission::Registered { rulings, .. } = store
        .register(&register(&returning, random(), held(&[&kept])))
        .await
        .unwrap()
    else {
        panic!("a host declared gone registers afresh");
    };
    assert!(
        matches!(rulings[0].verdict, Verdict::Keep { .. }),
        "{rulings:?}"
    );
    let reclaimed = store.sandbox(kept.id).await.unwrap().unwrap();
    assert_eq!(reclaimed.ownership.owner, Some(host));
    assert_eq!(reclaimed.lost, None, "nothing was lost after all");
}

/// A host given up on keeps its sandboxes, which wait for it, until it is
/// declared gone; back, it keeps what it still has, and a declaration it
/// comes back from is undone for what nobody took.
#[tokio::test]
async fn a_host_given_up_on_keeps_its_sandboxes_until_declared_gone() {
    each(waiting_for_a_lost_host, waiting_for_a_lost_host).await;
}

fn image_id() -> ImageId {
    let mut id = [0; 32];
    for chunk in id.chunks_mut(8) {
        chunk.copy_from_slice(&random().to_le_bytes());
    }
    ImageId(id)
}

async fn images<S: Store>(store: S) {
    let name = format!("image-{:016x}", random());
    let old = format!("registry.example/sandbox@sha256:{:064x}", random());
    let new = format!("registry.example/sandbox@sha256:{:064x}", random());
    assert_eq!(store.image_built(&old).await.unwrap(), None);
    assert_eq!(store.latest_built(&name).await.unwrap(), None);

    let first = image_id();
    assert_eq!(
        store.record_built(&old, &name, first, 1).await.unwrap(),
        Some(first)
    );
    // Another host's build of the same OCI image is not the image recorded.
    let again = image_id();
    assert_eq!(
        store.record_built(&old, &name, again, 2).await.unwrap(),
        Some(first)
    );
    assert_eq!(store.image_built(&old).await.unwrap(), Some(first));
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(first));

    // A newer source under the name is its latest; the older one keeps its
    // image, for a rollback to find.
    let next = image_id();
    assert_eq!(
        store.record_built(&new, &name, next, 3).await.unwrap(),
        Some(next)
    );
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(next));
    assert_eq!(store.image_built(&old).await.unwrap(), Some(first));
    assert_eq!(store.image_built(&new).await.unwrap(), Some(next));

    // A second name using the old source keeps it as its latest, with the
    // image recorded first, while the first name moved on.
    let alias = format!("{name}-alias");
    assert_eq!(
        store
            .record_built(&old, &alias, image_id(), 4)
            .await
            .unwrap(),
        Some(first)
    );
    assert_eq!(store.latest_built(&alias).await.unwrap(), Some(first));
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(next));

    // A rollback to the old source makes it the name's latest again.
    assert_eq!(
        store
            .record_built(&old, &name, image_id(), 5)
            .await
            .unwrap(),
        Some(first)
    );
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(first));
}

#[tokio::test]
async fn the_first_image_recorded_for_a_source_is_the_one_kept() {
    each(images, images).await;
}

/// A use of a name's source that waited on its row while later uses were
/// recorded does not undo them: a rollback to that source, recorded
/// meanwhile, stays the name's latest.
#[tokio::test]
async fn a_delayed_use_does_not_undo_a_later_one() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (mut client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (watch, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_uses_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    // The store's connections carry the schema's name, so the wait below
    // sees only this check's writes, not another run's on the same server.
    let scoped = format!("{url} options='-c search_path={schema}' application_name={schema}");
    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let name = "sandbox";
    let old = "registry.example/sandbox@sha256:01";
    let new = "registry.example/sandbox@sha256:02";
    let first = image_id();
    store.record_built(old, name, first, 1).await.unwrap();

    // Another write of the old source draws its number, then waits on the
    // row this transaction holds.
    let holder = client.transaction().await.unwrap();
    holder
        .execute(
            &format!(
                "select 1 from {schema}.compute_image_names \
                 where name = $1 and source = $2 for update"
            ),
            &[&name, &old],
        )
        .await
        .unwrap();
    let delayed = {
        let store = store.clone();
        tokio::spawn(async move { store.record_built(old, name, image_id(), 2).await })
    };
    let waiting = "select count(*) from pg_stat_activity where application_name = $1 \
                   and wait_event_type = 'Lock' and query like 'insert into compute_image_names%'";
    let mut waited = 0;
    while watch
        .query_one(waiting, &[&schema])
        .await
        .unwrap()
        .get::<_, i64>(0)
        == 0
    {
        assert!(waited < 500, "the delayed write never waited on the row");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        waited += 1;
    }

    // Meanwhile the name moves to a new source and rolls back to the old
    // one: the rollback is recorded by the transaction holding the row.
    let next = image_id();
    assert_eq!(
        store.record_built(new, name, next, 3).await.unwrap(),
        Some(next)
    );
    holder
        .execute(
            &format!(
                "update {schema}.compute_image_names \
                 set used = nextval('{schema}.compute_image_uses') \
                 where name = $1 and source = $2"
            ),
            &[&name, &old],
        )
        .await
        .unwrap();
    holder.commit().await.unwrap();
    assert_eq!(delayed.await.unwrap().unwrap(), Some(first));
    assert_eq!(store.latest_built(name).await.unwrap(), Some(first));

    drop(store);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

async fn keys<S: Store>(store: S) {
    let digest = format!("{:x}", random());
    assert_eq!(store.team_of(&digest).await.unwrap(), None);
    store.add_key(&digest, "team-k").await.unwrap();
    assert_eq!(
        store.team_of(&digest).await.unwrap().as_deref(),
        Some("team-k")
    );
}

#[tokio::test]
async fn keys_name_their_team() {
    each(keys, keys).await;
}

fn request(row: &SandboxRow, request_id: &str) -> RequestRow {
    RequestRow {
        team: row.team.clone(),
        request_id: request_id.into(),
        id: row.id,
        digest: "d1".into(),
        created_ms: 10,
        gone_ms: None,
    }
}

async fn requests<S: Store>(store: S) {
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let row = sandbox(host);
    let team = row.team.clone();
    let first = request(&row, "lease-1");
    assert_eq!(store.claim_request(&first).await.unwrap(), first);
    let again = RequestRow {
        id: Id(SandboxId(u128::from(random()))),
        digest: "d2".into(),
        ..first.clone()
    };
    assert_eq!(
        store.claim_request(&again).await.unwrap(),
        first,
        "a request id answers what it first made"
    );
    let other_team = RequestRow {
        team: format!("team-{:x}", random()),
        ..first.clone()
    };
    assert_eq!(store.claim_request(&other_team).await.unwrap(), other_team);
    assert_eq!(
        store.request(&team, "lease-1").await.unwrap(),
        Some(first.clone())
    );
    assert_eq!(store.request(&team, "lease-2").await.unwrap(), None);

    // Made for its request, while the request is live.
    assert_eq!(
        store.insert_requested(&row, "lease-1").await.unwrap(),
        Some(Write::Done)
    );
    // A delete for a create that left nothing retires nothing.
    let stale = row.version + 1;
    assert!(!store.delete_retiring(row.id, stale, 50).await.unwrap());
    assert!(
        !store
            .request(&team, "lease-1")
            .await
            .unwrap()
            .unwrap()
            .gone()
    );
    // Deleted for good: its team's requests retire with it, in one write.
    assert!(
        store
            .delete_retiring(row.id, row.version, 50)
            .await
            .unwrap()
    );
    let gone = store.request(&team, "lease-1").await.unwrap().unwrap();
    assert_eq!(gone.gone_ms, Some(50));
    assert!(store.claim_request(&first).await.unwrap().gone());
    assert!(
        !store
            .request(&other_team.team, "lease-1")
            .await
            .unwrap()
            .unwrap()
            .gone(),
        "only the deleting team's requests retire"
    );
    // A replay that read the request before it retired cannot make the
    // sandbox again.
    assert_eq!(store.insert_requested(&row, "lease-1").await.unwrap(), None);
    assert_eq!(store.sandbox(row.id).await.unwrap(), None);
    // Nor can a request no create claimed.
    assert_eq!(store.insert_requested(&row, "lease-9").await.unwrap(), None);

    // Kept for as long from the deletion, however old the create.
    assert_eq!(store.prune_requests(50).await.unwrap(), 0);
    assert!(store.prune_requests(51).await.unwrap() >= 1);
    assert_eq!(store.request(&team, "lease-1").await.unwrap(), None);
    assert!(
        store
            .request(&other_team.team, "lease-1")
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn create_requests_answer_their_first_sandbox_until_it_is_gone() {
    each(requests, requests).await;
}

async fn replay_racing_delete<S: Store>(store: S) {
    // A replay that finds no row creates the sandbox again only if it was
    // never made: one that races its deletion never brings it back.
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    for _ in 0..30 {
        let row = sandbox(host);
        store.claim_request(&request(&row, "lease")).await.unwrap();
        assert_eq!(
            store.insert_requested(&row, "lease").await.unwrap(),
            Some(Write::Done)
        );
        let replay = async {
            loop {
                if store.sandbox(row.id).await.unwrap().is_none() {
                    return store.insert_requested(&row, "lease").await.unwrap();
                }
                tokio::task::yield_now().await;
            }
        };
        let (deleted, replayed) =
            tokio::join!(store.delete_retiring(row.id, row.version, 99), replay);
        assert!(deleted.unwrap());
        assert_eq!(replayed, None, "a deleted sandbox was made again");
        assert_eq!(store.sandbox(row.id).await.unwrap(), None);
        let request = store.request(&row.team, "lease").await.unwrap().unwrap();
        assert_eq!(request.gone_ms, Some(99));
    }
}

#[tokio::test]
async fn a_replayed_create_never_brings_back_a_deleted_sandbox() {
    each(replay_racing_delete, replay_racing_delete).await;
}

async fn agents<S: Store>(store: S) {
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let linked = sandbox(host);
    let mut plain = sandbox(host);
    plain.spec.agent = None;
    for row in [&linked, &plain] {
        assert_eq!(store.insert(row).await.unwrap(), Write::Done);
    }
    let missing = sandbox(host).id;
    let found = store.agents(&[linked.id, plain.id, missing]).await.unwrap();
    assert_eq!(
        found,
        vec![Linked {
            id: linked.id,
            team: linked.team.clone(),
            agent: linked.spec.agent.clone().unwrap(),
        }]
    );
    assert_eq!(store.agents(&[]).await.unwrap(), Vec::new());
}

#[tokio::test]
async fn the_agents_of_listed_sandboxes_are_found_in_one_read() {
    each(agents, agents).await;
}

fn lifecycle(team: &str, state: State, end_ms: u64) -> LifecycleRow {
    LifecycleRow {
        id: Id(SandboxId(u128::from(random()) << 64 | u128::from(random()))),
        team: team.to_owned(),
        record: Record {
            template: "base".into(),
            state,
            started_ms: 1,
            end_ms,
            timeout_ms: 300_000,
            on_timeout: OnTimeout::Pause,
            auto_resume: true,
            envd_token: "token".into(),
            traffic_token: None,
            cpu_count: 1,
            memory_mb: 512,
            changed_ms: 1,
        },
        version: 0,
    }
}

async fn burst_capacity<S: Store>(stores: &[S]) {
    use compute_control::store::CapacityNeed;
    let need = CapacityNeed {
        base: 0,
        pending: 0,
        host: compute_fleet::Resources {
            memory_mib: 24576,
            cpu_millis: 4000,
            disk_mib: 65536,
        },
        guest: compute_fleet::Resources {
            memory_mib: 4096,
            cpu_millis: 100,
            disk_mib: 1024,
        },
    };
    for i in 0..256 {
        stores[i % stores.len()]
            .request_capacity(&i.to_string(), Some(need))
            .await
            .unwrap();
        stores[0]
            .request_capacity(&i.to_string(), Some(need))
            .await
            .unwrap();
    }
    assert_eq!(stores[1].capacity_floor().await.unwrap(), 43);
    let mut cpu_bound = need;
    cpu_bound.guest.cpu_millis = 2000;
    for i in 0..256 {
        stores[i % stores.len()]
            .request_capacity(&i.to_string(), Some(cpu_bound))
            .await
            .unwrap();
    }
    assert_eq!(stores[1].capacity_floor().await.unwrap(), 128);
    for i in 0..256 {
        stores[0]
            .request_capacity(&i.to_string(), None)
            .await
            .unwrap();
    }
    assert_eq!(stores[1].capacity_floor().await.unwrap(), 0);
    let mut mixed = need;
    mixed.base = 1;
    mixed.host.cpu_millis = 8000;
    for i in 0..6 {
        mixed.guest.cpu_millis = if i < 4 { 4000 } else { 8000 };
        mixed.pending = u32::from(i < 4);
        stores[i % stores.len()]
            .request_capacity(&i.to_string(), Some(mixed))
            .await
            .unwrap();
    }
    assert_eq!(stores[1].capacity_floor().await.unwrap(), 5);
    mixed.pending = 1;
    for i in 4..6 {
        stores[0]
            .request_capacity(&i.to_string(), Some(mixed))
            .await
            .unwrap();
    }
    assert_eq!(stores[1].capacity_floor().await.unwrap(), 4);
    for i in 0..6 {
        stores[0]
            .request_capacity(&i.to_string(), None)
            .await
            .unwrap();
    }
}

#[tokio::test]
async fn memory_only_signals_survive_upgrade_and_old_writers_still_work() {
    use compute_control::store::PlacementStore;
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_demand_{:x}", random());
    let insert = format!(
        "insert into {schema}.compute_capacity_requests(demand_key, base, host_mib, memory_mib, expires) values ($1, 0, 4096, 4096, now()+interval '30 seconds')"
    );
    client.batch_execute(&format!("create schema {schema};
        create table {schema}.compute_schema(one boolean primary key default true, version integer not null);
        insert into {schema}.compute_schema(version) values(14);
        create table {schema}.compute_hosts(id bigint primary key);
        create table {schema}.compute_capacity_requests(demand_key text primary key, base bigint not null, host_mib bigint not null, memory_mib bigint not null, expires timestamptz not null)" )).await.unwrap();
    client.execute(&insert, &[&"before"]).await.unwrap();
    let scoped = format!("{url} options='-c search_path={schema}'");
    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    assert_eq!(store.capacity_floor().await.unwrap(), 1);
    client.execute(&insert, &[&"after"]).await.unwrap();
    assert_eq!(store.capacity_floor().await.unwrap(), 2);
    drop(store);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

#[tokio::test]
async fn memory_coalesces_burst_demand() {
    let store = MemoryStore::default();
    burst_capacity(&[store.clone(), store]).await;
}

async fn retired_placement<S: Store>(store: S) {
    let (host, _) = registered(&store, &register(&name(), random(), vec![])).await;
    let mut row = sandbox(host);
    let mut life = lifecycle(&row.team, State::Creating, 5);
    row.id = life.id;
    assert!(store.insert_lifecycle(&life).await.unwrap());
    life.record.set(State::Killing, 7);
    assert!(replace_lifecycle(&store, &mut life).await.unwrap());
    assert_eq!(store.insert_creating(&row).await.unwrap(), None);
    assert!(store.delete_lifecycle(life.id, life.version).await.unwrap());
    assert_eq!(store.insert_creating(&row).await.unwrap(), None);
    assert_eq!(store.sandbox(row.id).await.unwrap(), None);
    let fresh = lifecycle(&row.team, State::Creating, 10);
    row.id = fresh.id;
    assert!(store.insert_lifecycle(&fresh).await.unwrap());
    assert_eq!(
        store.insert_creating(&row).await.unwrap(),
        Some(Write::Done)
    );
}

#[tokio::test]
async fn an_e2b_create_cannot_insert_after_retirement() {
    each(retired_placement, retired_placement).await;
}

async fn lifecycles<S: Store>(store: S) {
    let team = format!("team-{:x}", random());
    // Due long ago, so other checks sharing the database find it first.
    let mut running = lifecycle(&team, State::Running, 5);
    let paused = lifecycle(&team, State::Paused, 5);
    assert!(store.insert_lifecycle(&running).await.unwrap());
    assert!(!store.insert_lifecycle(&running).await.unwrap(), "exists");
    assert!(store.insert_lifecycle(&paused).await.unwrap());
    assert_eq!(
        store.lifecycle(running.id).await.unwrap().as_ref(),
        Some(&running)
    );

    let stale = running.clone();
    running.record.set(State::Pausing, 7);
    assert!(replace_lifecycle(&store, &mut running).await.unwrap());
    assert_eq!(running.version, 1);
    assert!(
        !store.replace_lifecycle(&stale).await.unwrap(),
        "a write from the version before loses"
    );
    assert_eq!(
        store.lifecycle(running.id).await.unwrap(),
        Some(running.clone())
    );

    let mut listed = store.lifecycles(&team).await.unwrap();
    listed.sort_by_key(|row| row.id);
    let mut both = vec![running.clone(), paused.clone()];
    both.sort_by_key(|row| row.id);
    assert_eq!(listed, both);

    // A pause under way is due at once; a paused sandbox never is.
    let due: Vec<Id> = store
        .lifecycles_due(u64::MAX - 1, None, 100_000)
        .await
        .unwrap()
        .into_iter()
        .map(|row| row.id)
        .collect();
    assert!(due.contains(&running.id));
    assert!(!due.contains(&paused.id));
    assert!(
        store
            .lifecycles_due(0, None, 10)
            .await
            .unwrap()
            .iter()
            .all(|row| row.record.due_ms() == 0)
    );

    // Read a page at a time, the due ones come each once, in order, past
    // any number due at the same time.
    let mut same = Vec::new();
    for _ in 0..5 {
        let row = lifecycle(&team, State::Killing, 0);
        assert!(store.insert_lifecycle(&row).await.unwrap());
        same.push(row.id);
    }
    let mut paged = Vec::new();
    let mut after = None;
    loop {
        let page = store.lifecycles_due(u64::MAX - 1, after, 2).await.unwrap();
        after = page.last().map(|row| (row.record.due_ms(), row.id));
        paged.extend(page.iter().map(|row| (row.record.due_ms(), row.id)));
        if page.len() < 2 {
            break;
        }
    }
    let mut sorted = paged.clone();
    sorted.sort_by_key(|(due, id)| (*due, id.to_string()));
    sorted.dedup();
    assert_eq!(paged, sorted, "in order, each once");
    for id in same.iter().chain([&running.id]) {
        assert!(paged.iter().any(|(_, paged)| paged == id));
    }
    for id in same {
        assert!(store.delete_lifecycle(id, 0).await.unwrap());
    }

    assert!(!store.delete_lifecycle(running.id, 0).await.unwrap());
    assert!(store.delete_lifecycle(running.id, 1).await.unwrap());
    assert!(store.delete_lifecycle(paused.id, 0).await.unwrap());
    assert_eq!(store.lifecycle(running.id).await.unwrap(), None);
    assert_eq!(store.lifecycles(&team).await.unwrap().len(), 0);
}

#[tokio::test]
async fn e2b_lifecycle_writes_are_conditional_and_due_ones_are_found() {
    each(lifecycles, lifecycles).await;
}

/// Paused lifecycles come a page at a time, each once, in order of id, and
/// nothing else does.
async fn paused_lifecycles<S: Store>(store: S) {
    let team = format!("team-{:x}", random());
    let running = lifecycle(&team, State::Running, 5);
    assert!(store.insert_lifecycle(&running).await.unwrap());
    let mut more = Vec::new();
    for _ in 0..5 {
        let row = lifecycle(&team, State::Paused, 5);
        assert!(store.insert_lifecycle(&row).await.unwrap());
        more.push(row.id);
    }
    let mut paged = Vec::new();
    let mut after = None;
    loop {
        let page = store.lifecycles_paused(after, 2).await.unwrap();
        assert!(page.iter().all(|row| row.record.state == State::Paused));
        after = page.last().map(|row| row.id);
        paged.extend(page.iter().map(|row| row.id.to_string()));
        if page.len() < 2 {
            break;
        }
    }
    let mut sorted = paged.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(paged, sorted, "in order, each once");
    for id in &more {
        assert!(paged.contains(&id.to_string()));
    }
    assert!(!paged.contains(&running.id.to_string()));
    assert!(store.delete_lifecycle(running.id, 0).await.unwrap());
    for id in &more {
        assert!(store.delete_lifecycle(*id, 0).await.unwrap());
    }
}

#[tokio::test]
async fn paused_e2b_lifecycles_are_read_a_page_at_a_time() {
    each(paused_lifecycles, paused_lifecycles).await;
}

/// Replicas starting together on an empty database migrate it once, to
/// the latest version, and starting again changes nothing.
#[tokio::test]
async fn replicas_starting_together_migrate_a_new_database_once() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_upgrade_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}'");
    let replicas: Vec<_> = (0..4)
        .map(|_| {
            let scoped = scoped.clone();
            tokio::spawn(async move { PostgresStore::connect(&scoped, None, 2).await })
        })
        .collect();
    let mut stores = Vec::new();
    for replica in replicas {
        stores.push(replica.await.unwrap().expect("every replica starts"));
    }
    let (host, _) = registered(&stores[0], &register(&name(), random(), Vec::new())).await;
    let row = sandbox(host);
    assert_eq!(stores[0].insert(&row).await.unwrap(), Write::Done);
    burst_capacity(&stores).await;
    slot_interlocks(&stores).await;
    drop(stores);
    let again = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    assert_eq!(again.sandbox(row.id).await.unwrap(), Some(row));
    let version: i32 = client
        .query_one(&format!("select version from {schema}.compute_schema"), &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(version, 16);
    drop(again);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// Waits until a connection to the schema named as its application waits
/// for a lock of the kind `event`.
async fn waits_for(client: &tokio_postgres::Client, schema: &str, event: &str) {
    let waiting = "select count(*) from pg_stat_activity where application_name = $1 \
                   and wait_event_type = 'Lock' and wait_event = $2";
    tokio::time::timeout(Duration::from_secs(60), async {
        while client
            .query_one(waiting, &[&schema, &event])
            .await
            .unwrap()
            .get::<_, i64>(0)
            == 0
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("nothing waits for a lock ({event})"));
}

/// An empty schema of its own, by name, and how a store reaches it.
async fn schema_of_its_own(client: &tokio_postgres::Client, url: &str) -> (String, String) {
    let schema = format!("compute_locked_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}' application_name={schema}");
    (schema, scoped)
}

async fn version_of(client: &tokio_postgres::Client, schema: &str) -> i32 {
    client
        .query_one(&format!("select version from {schema}.compute_schema"), &[])
        .await
        .unwrap()
        .get(0)
}

/// A migration of a table that something reads for hours, as a backup
/// does, gives up in seconds: every renewal queues behind it meanwhile.
/// The service that starts next migrates once the table is free.
#[tokio::test]
async fn a_migration_gives_up_on_a_table_in_long_use_and_the_next_start_tries_again() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (mut backup, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (schema, scoped) = schema_of_its_own(&client, &url).await;
    // A replica of the build before, which runs on.
    let running = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let name = name();
    let (host, epoch) = registered(&running, &register(&name, random(), Vec::new())).await;
    // Version 16 alters the hosts' table, also when it has nothing to add.
    let back = format!("update {schema}.compute_schema set version = 15");
    client.batch_execute(&back).await.unwrap();

    let reads = backup.transaction().await.unwrap();
    reads
        .batch_execute(&format!(
            "lock table {schema}.compute_hosts in access share mode"
        ))
        .await
        .unwrap();
    let starting = {
        let scoped = scoped.clone();
        tokio::spawn(async move { PostgresStore::connect(&scoped, None, 1).await })
    };
    waits_for(&client, &schema, "relation").await;
    let waited = Instant::now();
    let renew = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(capacity()),
    };
    let renewed = running.renew(&renew, std::slice::from_ref(&name));
    let renewed = tokio::time::timeout(Duration::from_secs(10), renewed).await;
    assert!(
        matches!(renewed, Ok(Ok(true))),
        "the host renews while the table is still read: {renewed:?}"
    );
    let started = tokio::time::timeout(Duration::from_secs(10), starting).await;
    let refused = started.expect("it gives up").unwrap().unwrap_err();
    assert!(waited.elapsed() < Duration::from_secs(10));
    let refused = refused.to_string();
    assert!(
        refused.contains("stays at version 15") && refused.contains("the next start tries again"),
        "{refused}"
    );
    assert_eq!(version_of(&client, &schema).await, 15);

    reads.commit().await.unwrap();
    let next = PostgresStore::connect(&scoped, None, 1).await.unwrap();
    assert_eq!(version_of(&client, &schema).await, 16);
    drop((running, next));
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A build older than the schema, as after a rollback, starts on it and leaves
/// its version: written back down, the newer build would apply its migrations
/// a second time.
#[tokio::test]
async fn a_build_older_than_the_schema_leaves_its_version() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (schema, scoped) = schema_of_its_own(&client, &url).await;
    drop(PostgresStore::connect(&scoped, None, 1).await.unwrap());
    let newer = version_of(&client, &schema).await + 1;
    let raise = format!("update {schema}.compute_schema set version = {newer}");
    client.batch_execute(&raise).await.unwrap();
    drop(PostgresStore::connect(&scoped, None, 1).await.unwrap());
    assert_eq!(version_of(&client, &schema).await, newer);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A service whose schema is at the latest version starts although other
/// tables are locked and another replica migrates. One that has something
/// to migrate waits for its turn for longer than for a table.
#[tokio::test]
async fn only_a_service_with_something_to_migrate_waits_for_a_lock() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (mut other, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let (schema, scoped) = schema_of_its_own(&client, &url).await;
    drop(PostgresStore::connect(&scoped, None, 1).await.unwrap());

    // The lock replicas take turns by, and the tables.
    let migrates = other.transaction().await.unwrap();
    migrates
        .batch_execute(&format!(
            "select pg_advisory_xact_lock(7231401); \
             lock table {schema}.compute_hosts, {schema}.compute_sandboxes \
             in access exclusive mode"
        ))
        .await
        .unwrap();
    let latest = PostgresStore::connect(&scoped, None, 1);
    let latest = tokio::time::timeout(Duration::from_secs(10), latest).await;
    drop(latest.expect("it waits for no lock").unwrap());

    let back = format!("update {schema}.compute_schema set version = 15");
    client.batch_execute(&back).await.unwrap();
    let starting = {
        let scoped = scoped.clone();
        tokio::spawn(async move { PostgresStore::connect(&scoped, None, 1).await })
    };
    waits_for(&client, &schema, "advisory").await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!starting.is_finished(), "it waits for its turn");
    migrates.commit().await.unwrap();
    drop(starting.await.unwrap().expect("it has its turn"));
    assert_eq!(version_of(&client, &schema).await, 16);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

async fn slot_interlocks(stores: &[PostgresStore]) {
    assert!(
        stores[0]
            .claim_slot("7", "original", "runCommand")
            .await
            .unwrap()
    );
    let (original, _) = registered(&stores[0], &register("original", random(), Vec::new())).await;
    assert!(
        !stores[0]
            .claim_slot("7", "original", "delete")
            .await
            .unwrap()
    );
    assert!(stores[0].drain_to_remove(original, 1).await.unwrap());
    assert!(
        stores[0]
            .claim_slot("7", "original", "delete")
            .await
            .unwrap()
    );
    assert!(
        !stores[1]
            .claim_slot("7", "replacement", "powerOff")
            .await
            .unwrap()
    );
    stores[1].release_slot("7", "replacement").await.unwrap();
    assert!(
        !stores[2]
            .claim_slot("7", "original", "delete")
            .await
            .unwrap()
    );
    assert!(!stores[1].deletions().await.unwrap()[0].accepted);
    assert!(
        !stores[1]
            .set_state(original, HostState::Draining, HostState::Live)
            .await
            .unwrap()
    );
    stores[0]
        .accept_delete("7", "original", Some("operation"))
        .await
        .unwrap();
    stores[2]
        .failed_delete("original", "earlier")
        .await
        .unwrap();
    assert!(!stores[2].take_back_slow(original, 2).await.unwrap());
    stores[0]
        .failed_delete("original", "operation")
        .await
        .unwrap();
    assert!(stores[2].take_back_slow(original, 3).await.unwrap());
    assert!(
        stores[1]
            .claim_slot("7", "replacement", "start")
            .await
            .unwrap()
    );
    stores[1].release_slot("7", "replacement").await.unwrap();
}

/// A replica of an older build, still running during a rollout, refuses
/// only a sandbox write naming an owner listed as lost, so a host it does
/// not find passes its check. The database itself refuses a write naming a
/// host since forgotten: no build can leave a sandbox owned by a host that
/// nothing can give up on.
#[tokio::test]
async fn the_database_refuses_an_older_builds_write_naming_a_forgotten_host() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let store = PostgresStore::connect(&url, None, 2).await.unwrap();
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let row = sandbox(live);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    // Given up on before any other check's give-ups, then forgotten.
    let count = renewals(&store, host).await.unwrap();
    assert_eq!(store.give_up(host, count, 5).await.unwrap(), Some(0));
    store.prune_hosts(6).await.unwrap();
    assert!(!listed(&store, host).await, "forgotten");

    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let forgotten = i64::try_from(host.0).unwrap();
    let older = "with owner as (select state = 'lost' as lost from compute_hosts \
                 where id = $1 for share) \
                 update compute_sandboxes set owner = $1, epoch = epoch + 1, \
                 version = version + 1 \
                 where id = $2 and not exists (select 1 from owner where lost)";
    let refused = client
        .execute(older, &[&forgotten, &row.id.to_string()])
        .await
        .expect_err("refused by the database");
    assert_eq!(
        refused.code(),
        Some(&tokio_postgres::error::SqlState::FOREIGN_KEY_VIOLATION),
        "{refused}"
    );
    let kept = store.sandbox(row.id).await.unwrap().unwrap();
    assert_eq!(kept.ownership, row.ownership, "the sandbox is unchanged");
}

/// A database whose sandbox names a host it does not have (none should)
/// still migrates: that sandbox is given up on, as giving up on its host
/// would, before the owner must be a host the store has.
#[tokio::test]
async fn migrating_gives_up_on_a_sandbox_naming_a_host_the_store_lacks() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_dangling_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}'");
    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (live, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let dangling = sandbox(host);
    let kept = sandbox(live);
    for row in [&dangling, &kept] {
        assert_eq!(store.insert(row).await.unwrap(), Write::Done);
    }
    drop(store);
    // As the database was before this version: no constraint, and here a
    // host row gone that a sandbox still names.
    client
        .batch_execute(&format!(
            "alter table {schema}.compute_sandboxes drop constraint compute_sandboxes_owner_host; \
             delete from {schema}.compute_hosts where id = {}; \
             update {schema}.compute_schema set version = 2",
            host.0
        ))
        .await
        .unwrap();

    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let given_up = store.sandbox(dangling.id).await.unwrap().unwrap();
    assert_eq!(given_up.ownership.owner, None);
    assert_eq!(given_up.ownership.epoch.0, dangling.ownership.epoch.0 + 1);
    assert_eq!(
        store.sandbox(kept.id).await.unwrap().unwrap().ownership,
        kept.ownership,
        "a sandbox naming a host the store has is unchanged"
    );
    let refused = client
        .execute(
            &format!("update {schema}.compute_sandboxes set owner = $1 where id = $2"),
            &[&i64::try_from(host.0).unwrap(), &kept.id.to_string()],
        )
        .await
        .expect_err("the owner must be a host the store has");
    assert_eq!(
        refused.code(),
        Some(&tokio_postgres::error::SqlState::FOREIGN_KEY_VIOLATION),
        "{refused}"
    );
    drop(store);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A database from before built images were forgotten gets a record for
/// every image it stores: each one built, and each one a pointer still
/// names, though no build of it was recorded. The collector then forgets
/// the ones nothing uses.
#[tokio::test]
async fn migrating_records_every_stored_image_for_the_collector() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_built_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}'");
    drop(PostgresStore::connect(&scoped, None, 2).await.unwrap());
    // As the database was before this version: builds and pointers with
    // no record beside the captured images.
    let (latest, older, unrecorded, emptied) = (image_id(), image_id(), image_id(), image_id());
    let sandbox_id = "00000000-0000-4000-8000-000000000001";
    client
        .batch_execute(&format!(
            "set search_path = {schema}; \
             insert into compute_images (source, image, built_ms) values \
             ('registry.example/sandbox@sha256:01', '{older}', 1), \
             ('registry.example/sandbox@sha256:02', '{latest}', 2); \
             insert into compute_image_names (name, source, used) values \
             ('sandbox', 'registry.example/sandbox@sha256:01', nextval('compute_image_uses')), \
             ('sandbox', 'registry.example/sandbox@sha256:02', nextval('compute_image_uses')); \
             insert into compute_pointers (name, owner_epoch, owner_save, pointer, version) values \
             ('rootfs-{unrecorded}', 0, 0, '\\x01', 1), \
             ('rootfs-{emptied}', 0, 0, '', 2), \
             ('{sandbox_id}', 0, 0, '\\x01', 3); \
             update compute_schema set version = 9"
        ))
        .await
        .unwrap();

    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let mine = [latest, older, unrecorded, emptied];
    assert_eq!(unused(&store, 10, 10, &mine).await, Vec::new());
    let mut forgotten = vec![older, unrecorded];
    forgotten.sort();
    assert_eq!(
        unused(&store, 20, 11, &mine).await,
        forgotten,
        "all but the name's latest build, and the image no longer stored"
    );
    drop(store);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A host draining when the database is brought to the version that
/// remembers drains is remembered as drained, so it too comes back
/// draining after a fence.
#[tokio::test]
async fn migrating_remembers_the_hosts_draining_then_as_drained() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_drained_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}'");
    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    let name = name();
    let (host, _) = registered(&store, &register(&name, random(), Vec::new())).await;
    drop(store);
    // As the database was before this version, with the host draining.
    client
        .batch_execute(&format!(
            "alter table {schema}.compute_hosts drop column drained; \
             update {schema}.compute_hosts set state = 'draining' where id = {}; \
             update {schema}.compute_schema set version = 4",
            host.0
        ))
        .await
        .unwrap();

    let store = PostgresStore::connect(&scoped, None, 2).await.unwrap();
    back_after_a_fence(&store, &name, host).await;
    assert_eq!(state(&store, host).await, HostState::Draining);
    drop(store);
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A template of team `team`'s, of image `image`.
fn template(team: &str, image: ImageId, name: Option<&str>, created_ms: u64) -> TemplateRow {
    TemplateRow {
        team: team.to_owned(),
        id: Id(SandboxId(u128::from(random()) << 64 | u128::from(random()))).to_string(),
        name: name.map(str::to_owned),
        image,
        source: Id(SandboxId(u128::from(random()) << 64 | u128::from(random()))),
        vcpus: 2,
        memory_mib: 1024,
        memory_request_mib: None,
        cpu_request_millis: None,
        disk_mib: 8192,
        created_ms,
    }
}

async fn templates<S: Store>(store: S) {
    let team = format!("team-{:x}", random());
    let other = format!("team-{:x}", random());
    // One guaranteed less than its shape, which it keeps, one all of it.
    let named = TemplateRow {
        memory_request_mib: Some(512),
        cpu_request_millis: Some(250),
        ..template(&team, image_id(), Some("warm"), 2)
    };
    let plain = template(&team, image_id(), None, 1);
    for row in [&named, &plain] {
        assert_eq!(store.insert_template(row).await.unwrap(), Inserted::Done);
    }
    assert_eq!(
        store.template(&team, &named.id).await.unwrap().as_ref(),
        Some(&named),
        "by its id"
    );
    assert_eq!(
        store.template(&team, "warm").await.unwrap().as_ref(),
        Some(&named),
        "by its name"
    );
    assert_eq!(store.template(&other, "warm").await.unwrap(), None);
    assert_eq!(store.template(&other, &named.id).await.unwrap(), None);

    // A name is its team's only: taken there, free in another team.
    let again = template(&team, image_id(), Some("warm"), 3);
    assert_eq!(
        store.insert_template(&again).await.unwrap(),
        Inserted::NameTaken
    );
    assert_eq!(store.template(&team, &again.id).await.unwrap(), None);
    let elsewhere = template(&other, again.image, Some("warm"), 3);
    assert_eq!(
        store.insert_template(&elsewhere).await.unwrap(),
        Inserted::Done
    );

    assert_eq!(
        store.templates(&team).await.unwrap(),
        vec![plain.clone(), named.clone()],
        "oldest first"
    );
    assert_eq!(
        store.templates(&other).await.unwrap(),
        vec![elsewhere.clone()]
    );

    assert!(
        !store.delete_template(&other, &named.id).await.unwrap(),
        "another team's"
    );
    assert!(store.delete_template(&team, &named.id).await.unwrap());
    assert!(!store.delete_template(&team, &named.id).await.unwrap());
    assert_eq!(store.template(&team, "warm").await.unwrap(), None);
    let reused = template(&team, image_id(), Some("warm"), 4);
    assert_eq!(
        store.insert_template(&reused).await.unwrap(),
        Inserted::Done,
        "a deleted template's name is free again"
    );

    for (team, id) in [
        (&team, &plain.id),
        (&team, &reused.id),
        (&other, &elsewhere.id),
    ] {
        assert!(store.delete_template(team, id).await.unwrap());
    }
}

#[tokio::test]
async fn templates_are_found_by_id_or_by_a_name_unique_in_their_team() {
    each(templates, templates).await;
}

/// Of the images `unused_images` answers, the ones in `mine`: other checks
/// sharing the database capture images of their own.
async fn unused<S: Store>(
    store: &S,
    now_ms: u64,
    before_ms: u64,
    mine: &[ImageId],
) -> Vec<ImageId> {
    unused_stored(store, now_ms, before_ms, 0, mine).await
}

/// As [`unused`], recording first the images stored before
/// `stored_before_ms` that have no record.
async fn unused_stored<S: Store>(
    store: &S,
    now_ms: u64,
    before_ms: u64,
    stored_before_ms: u64,
    mine: &[ImageId],
) -> Vec<ImageId> {
    let mut found: Vec<ImageId> = store
        .unused_images(now_ms, before_ms, stored_before_ms)
        .await
        .unwrap()
        .into_iter()
        .filter(|image| mine.contains(image))
        .collect();
    found.sort();
    found
}

/// A collector that claims at `at_ms`, taking over claims made before
/// `lapsed_ms`.
fn collector(at_ms: u64, lapsed_ms: u64) -> Collector {
    Collector {
        id: format!("collector-{:x}", random()),
        at_ms,
        lapsed_ms,
    }
}

async fn collecting<S: Store>(store: &S) {
    let team = format!("team-{:x}", random());
    let kept = template(&team, image_id(), None, 1);
    let dropped = template(&team, image_id(), None, 1);
    let booted = template(&team, image_id(), None, 1);
    let built = template(&team, image_id(), None, 1);
    for row in [&kept, &dropped, &booted, &built] {
        assert_eq!(store.insert_template(row).await.unwrap(), Inserted::Done);
    }
    // A sandbox started from a template keeps its image once the template
    // is gone; so does an image a host built, which a capture of an
    // unchanged disk can be.
    let (host, _) = registered(store, &register(&name(), random(), Vec::new())).await;
    let mut started = sandbox(host);
    started.team = team.clone();
    started.spec.config.image = Some(booted.image);
    assert_eq!(store.insert(&started).await.unwrap(), Write::Done);
    let source = format!("registry.example/sandbox@sha256:{:064x}", random());
    store
        .record_built(&source, &format!("image-{:016x}", random()), built.image, 1)
        .await
        .unwrap();
    for row in [&dropped, &booted, &built] {
        assert!(store.delete_template(&team, &row.id).await.unwrap());
    }
    let mine = [kept.image, dropped.image, booted.image, built.image];

    let at = now_ms();
    let first = collector(at, 0);
    assert_eq!(
        unused(store, at, at, &mine).await,
        Vec::new(),
        "nothing is collected as it is first found unused"
    );
    assert_eq!(
        unused(store, at + 10, at, &mine).await,
        Vec::new(),
        "a later look keeps the time it was first found unused"
    );
    assert_eq!(
        unused(store, at + 20, at + 1, &mine).await,
        vec![dropped.image]
    );

    let collects = |image: ImageId, before: u64| store.collect_image(image, before, &first);
    assert!(
        !collects(dropped.image, at).await.unwrap(),
        "not unused for long enough"
    );
    for used in [kept.image, booted.image, built.image] {
        assert!(!collects(used, at + 1).await.unwrap());
    }
    assert!(!collects(image_id(), at + 1).await.unwrap());
    assert!(collects(dropped.image, at + 1).await.unwrap());
    assert!(
        collects(dropped.image, 0).await.unwrap(),
        "its collector holds its claim whatever the time"
    );
    assert_eq!(unused(store, at + 30, 0, &mine).await, vec![dropped.image]);

    let late = template(&team, dropped.image, None, 2);
    assert_eq!(
        store.insert_template(&late).await.unwrap(),
        Inserted::Collecting,
        "no template is recorded over an image being collected"
    );
    assert_eq!(store.template(&team, &late.id).await.unwrap(), None);
    store.collected(dropped.image, &first.id).await.unwrap();
    assert_eq!(unused(store, at + 40, at + 41, &mine).await, Vec::new());
    assert_eq!(
        store.insert_template(&late).await.unwrap(),
        Inserted::Done,
        "once forgotten, it can be captured again"
    );

    // Unused once its sandbox is gone; then a sandbox started from it
    // before the next look keeps it, though that look is not yet taken.
    assert!(store.delete(started.id, started.version).await.unwrap());
    assert_eq!(unused(store, at + 50, at + 50, &mine).await, Vec::new());
    assert_eq!(
        unused(store, at + 60, at + 51, &mine).await,
        vec![booted.image]
    );
    let mut again = sandbox(host);
    again.team = team.clone();
    again.spec.config.image = Some(booted.image);
    assert_eq!(store.insert(&again).await.unwrap(), Write::Done);
    assert!(!collects(booted.image, at + 51).await.unwrap());
    assert_eq!(unused(store, at + 70, at + 61, &mine).await, Vec::new());

    assert!(store.delete(again.id, again.version).await.unwrap());
    for row in [&kept, &late] {
        assert!(store.delete_template(&team, &row.id).await.unwrap());
    }
}

/// An unused captured image of team `team`'s, its template deleted, found
/// unused at `at` and so unused since before `at + 1`.
async fn unused_image<S: Store>(store: &S, team: &str, at: u64) -> ImageId {
    let row = template(team, image_id(), None, 1);
    assert_eq!(store.insert_template(&row).await.unwrap(), Inserted::Done);
    assert!(store.delete_template(team, &row.id).await.unwrap());
    assert_eq!(unused(store, at, at, &[row.image]).await, Vec::new());
    row.image
}

async fn claims<S: Store>(store: &S) {
    let team = format!("team-{:x}", random());
    let at = now_ms();
    let image = unused_image(store, &team, at).await;

    let first = collector(at + 10, at);
    assert!(store.collect_image(image, at + 1, &first).await.unwrap());
    assert!(store.collecting(image, &first.id).await.unwrap());
    // Another collector neither shares the claim nor, while it lasts,
    // takes it over.
    let second = collector(at + 20, at + 10);
    assert!(!store.collect_image(image, at + 1, &second).await.unwrap());
    assert!(!store.collecting(image, &second.id).await.unwrap());
    store.collected(image, &second.id).await.unwrap();
    assert!(
        store.collecting(image, &first.id).await.unwrap(),
        "only its collector deletes its record"
    );

    // Once it lapses, another takes it over; the first, held up, finds
    // its claim lost and deletes nothing.
    let third = collector(at + 30, at + 11);
    assert!(store.collect_image(image, at + 1, &third).await.unwrap());
    assert!(!store.collecting(image, &first.id).await.unwrap());
    assert!(store.collecting(image, &third.id).await.unwrap());
    assert!(
        !store.collect_image(image, at + 1, &first).await.unwrap(),
        "a lost claim is not taken back while the new one lasts"
    );
    store.collected(image, &first.id).await.unwrap();
    assert!(store.collecting(image, &third.id).await.unwrap());
    store.collected(image, &third.id).await.unwrap();
    assert!(!store.collecting(image, &third.id).await.unwrap());
    assert_eq!(unused(store, at + 40, at + 41, &[image]).await, Vec::new());

    // Captured again after, it is a new record: the old collectors hold
    // nothing of it.
    let late = template(&team, image, None, 2);
    assert_eq!(store.insert_template(&late).await.unwrap(), Inserted::Done);
    for old in [&first, &third] {
        assert!(!store.collecting(image, &old.id).await.unwrap());
        assert!(!store.collect_image(image, u64::MAX, old).await.unwrap());
    }
    assert!(store.delete_template(&team, &late.id).await.unwrap());
}

async fn uses_after_a_claim<S: Store>(store: &S) {
    let team = format!("team-{:x}", random());
    let at = now_ms();
    let image = unused_image(store, &team, at).await;
    let claimed = collector(at + 10, 0);
    assert!(store.collect_image(image, at + 1, &claimed).await.unwrap());

    // A template of the claimed image is not recorded.
    assert_eq!(
        store
            .insert_template(&template(&team, image, None, 3))
            .await
            .unwrap(),
        Inserted::Collecting
    );
    assert!(store.collecting(image, &claimed.id).await.unwrap());
}

/// A built image is kept while it is the latest build some name uses, or
/// a sandbox names it. Any other is forgotten with the record of its
/// build, and nothing is recorded of it meanwhile, so its OCI image is
/// built again, as a new image, when a name next uses it.
async fn builds<S: Store>(store: &S) {
    let name = format!("image-{:016x}", random());
    let old = format!("registry.example/sandbox@sha256:{:064x}", random());
    let new = format!("registry.example/sandbox@sha256:{:064x}", random());
    let (first, spare, next) = (image_id(), image_id(), image_id());
    let mine = [first, spare, next];
    let sorted = |mut images: Vec<ImageId>| {
        images.sort();
        images
    };
    let at = now_ms();
    assert_eq!(
        store.record_built(&old, &name, first, at).await.unwrap(),
        Some(first)
    );
    // Another host's build of the same OCI image is stored too, and
    // nothing uses it from the start.
    assert_eq!(
        store.record_built(&old, &name, spare, at).await.unwrap(),
        Some(first)
    );
    assert_eq!(unused(store, at, at, &mine).await, Vec::new());
    assert_eq!(unused(store, at + 10, at + 1, &mine).await, vec![spare]);

    // The name moves to a newer OCI image: the older build is no longer
    // its latest, and a sandbox started from it keeps it until it is gone.
    let (host, _) = registered(store, &register(&name, random(), Vec::new())).await;
    let mut started = sandbox(host);
    started.spec.config.image = Some(first);
    assert_eq!(store.insert(&started).await.unwrap(), Write::Done);
    assert_eq!(
        store
            .record_built(&new, &name, next, at + 11)
            .await
            .unwrap(),
        Some(next)
    );
    assert_eq!(unused(store, at + 20, at + 20, &mine).await, vec![spare]);
    assert!(store.delete(started.id, started.version).await.unwrap());
    assert_eq!(unused(store, at + 30, at + 30, &mine).await, vec![spare]);
    assert_eq!(
        unused(store, at + 40, at + 31, &mine).await,
        sorted(vec![first, spare])
    );

    let claimed = collector(at + 40, 0);
    assert!(
        !store.collect_image(next, u64::MAX, &claimed).await.unwrap(),
        "the latest build a name uses is kept"
    );
    assert!(store.collect_image(first, at + 31, &claimed).await.unwrap());
    // Claimed, it is no source's image, and no use of it is recorded: the
    // name stays on its latest.
    assert_eq!(store.image_built(&old).await.unwrap(), None);
    assert_eq!(
        store
            .record_built(&old, &name, image_id(), at + 41)
            .await
            .unwrap(),
        None
    );
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(next));
    assert!(store.collecting(first, &claimed.id).await.unwrap());

    // Forgotten with the record of its build, a rollback to its OCI image
    // records the image built then, which is the name's latest again.
    store.collected(first, &claimed.id).await.unwrap();
    assert_eq!(store.image_built(&old).await.unwrap(), None);
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(next));
    let rebuilt = image_id();
    assert_eq!(
        store
            .record_built(&old, &name, rebuilt, at + 50)
            .await
            .unwrap(),
        Some(rebuilt)
    );
    assert_eq!(store.image_built(&old).await.unwrap(), Some(rebuilt));
    assert_eq!(store.latest_built(&name).await.unwrap(), Some(rebuilt));
    assert!(
        !store
            .collect_image(rebuilt, u64::MAX, &claimed)
            .await
            .unwrap()
    );

    // The spare build has no record of a build to delete.
    assert!(store.collect_image(spare, at + 1, &claimed).await.unwrap());
    store.collected(spare, &claimed.id).await.unwrap();
    assert_eq!(store.image_built(&old).await.unwrap(), Some(rebuilt));
}

/// Stores image `image` under its pointer, as a host does before the
/// service records it: the pointer's version.
async fn stored<S: Store>(store: &S, image: ImageId) -> i64 {
    store
        .write_pointer(&image.pointer(), stamp(1, 1), b"stored", None)
        .await
        .unwrap()
        .unwrap()
}

/// An image a host stored that nothing recorded, as when the service
/// stopped asking before it heard of it, gets a record once it was stored
/// before the time given, or at a time not known, and is then collected
/// like any other nothing uses. A use recorded after keeps it, as it keeps
/// any other. An emptied pointer, a sandbox's pointer and an image
/// recorded already are left as they are.
async fn unrecorded<S: Store>(store: &S) {
    let team = format!("team-{:x}", random());
    let recorded = unused_image(store, &team, now_ms()).await;
    let [orphan, booted, captured, built, emptied, imported, fresh] =
        std::array::from_fn(|_| image_id());
    for image in [recorded, orphan, booted, captured, built] {
        stored(store, image).await;
    }
    let version = stored(store, emptied).await;
    store
        .write_pointer(&emptied.pointer(), stamp(1, 2), b"", Some(version))
        .await
        .unwrap()
        .unwrap();
    let (host, _) = registered(store, &register(&name(), random(), Vec::new())).await;
    let mut started = sandbox(host);
    started.team.clone_from(&team);
    started.spec.config.image = Some(booted);
    assert_eq!(store.insert(&started).await.unwrap(), Write::Done);
    store
        .write_pointer(&started.id.to_string(), stamp(1, 1), b"saved", None)
        .await
        .unwrap()
        .unwrap();
    // Moved into the store from object storage: when it was stored is not
    // known.
    store
        .adopt_pointers(&[Found {
            name: imported.pointer(),
            owner: stamp(1, 1),
            pointer: b"stored".to_vec(),
        }])
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let stored_before = now_ms();
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    stored(store, fresh).await;
    let mine = [
        recorded, orphan, booted, captured, built, emptied, imported, fresh,
    ];
    let sorted = |mut images: Vec<ImageId>| {
        images.sort();
        images
    };

    let at = now_ms();
    assert_eq!(
        unused_stored(store, at, at, stored_before, &mine).await,
        vec![recorded],
        "the ones recorded now are found unused from now on; the one \
         recorded before keeps the time it was found unused; a sandbox's \
         pointer names no image"
    );

    // Uses recorded after: a capture's template, a name's build.
    let kept = template(&team, captured, None, 1);
    assert_eq!(store.insert_template(&kept).await.unwrap(), Inserted::Done);
    let source = format!("registry.example/sandbox@sha256:{:064x}", random());
    let name = format!("image-{:016x}", random());
    assert_eq!(
        store.record_built(&source, &name, built, at).await.unwrap(),
        Some(built)
    );
    assert_eq!(
        unused_stored(store, at + 10, at + 1, stored_before, &mine).await,
        sorted(vec![recorded, orphan, imported]),
        "unused since they were recorded; the template, the build and \
         the sandbox keep theirs, and the one stored later has no record"
    );

    // The one stored later is recorded once it is old enough, and never
    // the one whose pointer is emptied.
    let later = now_ms() + 60_000;
    assert_eq!(
        unused_stored(store, at + 20, at + 1, later, &mine).await,
        sorted(vec![recorded, orphan, imported])
    );
    assert_eq!(
        unused_stored(store, at + 30, at + 21, later, &mine).await,
        sorted(vec![recorded, orphan, imported, fresh])
    );
    assert!(store.delete(started.id, started.version).await.unwrap());
    assert_eq!(
        unused_stored(store, at + 40, at + 40, later, &mine).await,
        sorted(vec![recorded, orphan, imported, fresh])
    );
    assert_eq!(
        unused_stored(store, at + 50, at + 41, later, &mine).await,
        sorted(vec![recorded, orphan, imported, fresh, booted]),
        "the sandbox's image, recorded while it ran, once the sandbox is gone"
    );

    for image in [captured, built] {
        let claimed = collector(at + 50, 0);
        assert!(!store.collect_image(image, at + 41, &claimed).await.unwrap());
    }
    forgotten_stay_forgotten(
        store,
        &team,
        &[recorded, orphan, imported, fresh, booted],
        at + 50,
        later,
    )
    .await;
    assert!(store.delete_template(&team, &kept.id).await.unwrap());
}

/// Claims and forgets `images`, each unused since before `at - 9`: none
/// takes a use once claimed, and once forgotten, as a collector does it,
/// their emptied pointers give them no record again, though they were
/// stored before `stored_before_ms`.
async fn forgotten_stay_forgotten<S: Store>(
    store: &S,
    team: &str,
    images: &[ImageId],
    at: u64,
    stored_before_ms: u64,
) {
    let claimed = collector(at, 0);
    for image in images {
        assert!(store.collect_image(*image, at - 9, &claimed).await.unwrap());
        assert_eq!(
            store
                .insert_template(&template(team, *image, None, 2))
                .await
                .unwrap(),
            Inserted::Collecting,
            "a capture recorded late finds it claimed"
        );
    }
    for image in images.iter().copied() {
        let version = store
            .pointer(&image.pointer())
            .await
            .unwrap()
            .unwrap()
            .version;
        store
            .write_pointer(&image.pointer(), stamp(1, 2), b"", Some(version))
            .await
            .unwrap()
            .unwrap();
        store.collected(image, &claimed.id).await.unwrap();
    }
    assert_eq!(
        unused_stored(store, at + 10, at + 10, stored_before_ms, images).await,
        Vec::new()
    );
    assert_eq!(
        unused_stored(store, at + 20, at + 11, stored_before_ms, images).await,
        Vec::new()
    );
}

/// Captured and built images are collected only once nothing has used
/// them for a while, by one collector at a time, which holds an image
/// until its claim lapses, and no use of an image is recorded once one
/// claims it. An image stored and never recorded is recorded once it was
/// stored long enough ago.
/// One check, its parts in turn: each look for unused images notes the
/// time on every captured image in the store, so two at once would move
/// each other's.
async fn collection<S: Store>(store: S) {
    collecting(&store).await;
    claims(&store).await;
    uses_after_a_claim(&store).await;
    builds(&store).await;
    unrecorded(&store).await;
}

#[tokio::test]
async fn captured_images_are_collected_only_once_nothing_has_used_them_for_a_while() {
    each(collection, collection).await;
}

async fn sandboxes_from_templates<S: Store>(store: S) {
    let team = format!("team-{:x}", random());
    let row = template(&team, image_id(), None, 1);
    assert_eq!(store.insert_template(&row).await.unwrap(), Inserted::Done);
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let from = |id: &str| {
        let mut created = sandbox(host);
        created.team.clone_from(&team);
        created.spec.image = format!("{TEMPLATE_PREFIX}{id}");
        created.spec.config.image = Some(row.image);
        created
    };
    let first = from(&row.id);
    assert_eq!(store.insert(&first).await.unwrap(), Write::Done);

    // Another team's template of the same id is not this team's.
    let mut elsewhere = from(&row.id);
    elsewhere.team = format!("team-{:x}", random());
    assert_eq!(store.insert(&elsewhere).await.unwrap(), Write::TemplateGone);

    assert!(store.delete_template(&team, &row.id).await.unwrap());
    let late = from(&row.id);
    assert_eq!(
        store.insert(&late).await.unwrap(),
        Write::TemplateGone,
        "a create that found the template before its delete inserts nothing"
    );
    assert_eq!(store.sandbox(late.id).await.unwrap(), None);
    let request_id = format!("request-{:x}", random());
    let claimed = request(&late, &request_id);
    assert_eq!(store.claim_request(&claimed).await.unwrap(), claimed);
    assert_eq!(
        store.insert_requested(&late, &request_id).await.unwrap(),
        Some(Write::TemplateGone)
    );
    assert_eq!(store.sandbox(late.id).await.unwrap(), None);
    assert!(store.delete(first.id, first.version).await.unwrap());
}

#[tokio::test]
async fn a_sandbox_is_created_from_a_template_only_while_the_template_is_there() {
    each(sandboxes_from_templates, sandboxes_from_templates).await;
}

fn stamp(epoch: u64, save: u64) -> Stamp {
    Stamp {
        epoch: OwnerEpoch(epoch),
        save,
    }
}

/// The save a deleted sandbox's tombstone carries.
const TOMBSTONE_SAVE: u64 = u64::MAX;

/// The latest change to any host row, as an import reads it before it
/// reads the object store.
async fn seen<S: Store>(store: &S) -> u64 {
    store
        .hosts_changed(0)
        .await
        .unwrap()
        .iter()
        .map(|host| host.changed)
        .max()
        .unwrap_or(0)
}

async fn pointer_writes<S: Store>(store: S) {
    let name = format!("pointers/v3/sandboxes/{}", name());
    assert_eq!(store.pointer(&name).await.unwrap(), None);
    let first = store
        .write_pointer(&name, stamp(1, 1), b"first", None)
        .await
        .unwrap()
        .expect("created");
    assert_eq!(
        store
            .write_pointer(&name, stamp(1, 2), b"again", None)
            .await
            .unwrap(),
        None,
        "a create finds it there"
    );
    let second = store
        .write_pointer(&name, stamp(1, 2), b"second", Some(first))
        .await
        .unwrap()
        .expect("replaced on the version read");
    assert!(second > first);
    assert_eq!(
        store
            .write_pointer(&name, stamp(2, 0), b"late", Some(first))
            .await
            .unwrap(),
        None,
        "a write held up in flight lands on nothing newer"
    );
    assert_eq!(
        store.pointer(&name).await.unwrap(),
        Some(PointerRow {
            owner: stamp(1, 2),
            pointer: b"second".to_vec(),
            version: second,
        })
    );
    assert!(store.pointer_names().await.unwrap().contains(&name));

    // Writes racing on one version: exactly one lands.
    let raced = futures::future::join_all(
        (0..8).map(|save| store.write_pointer(&name, stamp(1, 3 + save), b"raced", Some(second))),
    )
    .await;
    let landed: Vec<i64> = raced
        .into_iter()
        .filter_map(|write| write.unwrap())
        .collect();
    assert_eq!(landed.len(), 1, "{landed:?}");

    // An empty pointer, as an archive in flight or a tombstone keeps, is
    // kept like any other, a tombstone's save (`u64::MAX`) as it is, and
    // versions never repeat across names.
    let emptied = store
        .write_pointer(&name, stamp(3, TOMBSTONE_SAVE), b"", Some(landed[0]))
        .await
        .unwrap()
        .expect("emptied");
    let kept = store.pointer(&name).await.unwrap().unwrap();
    assert_eq!(
        (kept.owner, kept.pointer.as_slice()),
        (stamp(3, TOMBSTONE_SAVE), b"".as_slice())
    );
    let other = format!("pointers/v3/images/{}", self::name());
    let elsewhere = store
        .write_pointer(&other, stamp(1, 1), b"other", None)
        .await
        .unwrap()
        .expect("created");
    assert!(elsewhere > emptied);
}

#[tokio::test]
async fn pointers_are_replaced_only_on_the_version_their_writer_read() {
    each(pointer_writes, pointer_writes).await;
}

async fn held_pointer_writes<S: Store>(store: S) {
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let (other, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let row = sandbox(host);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    let name = row.id.to_string();
    let epoch = row.ownership.epoch.0;
    // Not its sandbox, or not under the epoch it holds it: nothing lands,
    // nor makes the pointer.
    for (writer, under) in [(other, epoch), (host, epoch + 1)] {
        assert_eq!(
            store
                .write_held_pointer(&name, writer, stamp(under, 1), b"forged", None)
                .await
                .unwrap(),
            None
        );
    }
    assert_eq!(store.pointer(&name).await.unwrap(), None);
    // Its owner's writes land, made and replaced.
    let first = store
        .write_held_pointer(&name, host, stamp(epoch, 1), b"first", None)
        .await
        .unwrap()
        .expect("made by its owner");
    let second = store
        .write_held_pointer(&name, host, stamp(epoch, 2), b"second", Some(first))
        .await
        .unwrap()
        .expect("replaced by its owner");
    // Handed off between the check and the write: the write, on the
    // version it read, lands on nothing.
    let mut stored = store.sandbox(row.id).await.unwrap().unwrap();
    stored.ownership = stored.ownership.release().set;
    assert_eq!(store.replace(&stored).await.unwrap(), Write::Done);
    assert_eq!(
        store
            .write_held_pointer(&name, host, stamp(epoch, 3), b"late", Some(second))
            .await
            .unwrap(),
        None
    );
    let kept = store.pointer(&name).await.unwrap().unwrap();
    assert_eq!(
        (kept.version, kept.pointer.as_slice()),
        (second, b"second".as_slice())
    );
    // Its owner and pointer read together: nobody owns it now.
    assert_eq!(
        store.sandbox_pointer(row.id).await.unwrap(),
        Some((None, Some(kept.clone())))
    );
    assert_eq!(store.sandbox_pointer(sandbox(host).id).await.unwrap(), None);
    // The service's own writes are not held to an owner.
    assert!(
        store
            .write_pointer(&name, stamp(epoch + 1, TOMBSTONE_SAVE), b"", Some(second))
            .await
            .unwrap()
            .is_some()
    );
}

#[tokio::test]
async fn a_hosts_pointer_write_lands_only_while_it_owns_the_sandbox_under_that_epoch() {
    each(held_pointer_writes, held_pointer_writes).await;
}

/// A host's pointer write that overlaps a change of the sandbox's owner
/// waits for it, and lands on nothing once the sandbox moved on: the
/// check is on the row the change wrote, not on what the write first saw.
#[tokio::test]
async fn a_hosts_pointer_write_overlapping_a_hand_off_waits_and_lands_on_nothing() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (mut client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let store = PostgresStore::connect(&url, None, 2).await.unwrap();
    let (host, _) = registered(&store, &register(&name(), random(), Vec::new())).await;
    let row = sandbox(host);
    assert_eq!(store.insert(&row).await.unwrap(), Write::Done);
    let name = row.id.to_string();
    let epoch = row.ownership.epoch.0;
    let first = store
        .write_held_pointer(&name, host, stamp(epoch, 1), b"first", None)
        .await
        .unwrap()
        .expect("made by its owner");

    // A hand-off in flight, not yet committed.
    let handoff = client.transaction().await.unwrap();
    handoff
        .execute(
            "update compute_sandboxes set owner = null, epoch = epoch + 1, \
             version = version + 1 where id = $1",
            &[&name],
        )
        .await
        .unwrap();
    let write = tokio::spawn({
        let store = store.clone();
        let name = name.clone();
        async move {
            store
                .write_held_pointer(&name, host, stamp(epoch, 2), b"late", Some(first))
                .await
                .unwrap()
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!write.is_finished(), "the write waits for the hand-off");
    handoff.commit().await.unwrap();
    assert_eq!(write.await.unwrap(), None, "and lands on nothing after it");
    let kept = store.pointer(&name).await.unwrap().unwrap();
    assert_eq!(
        (kept.version, kept.pointer.as_slice()),
        (first, b"first".as_slice())
    );
}

async fn pointer_adoptions<S: Store>(store: S) {
    let kept = format!("s-{:016x}", random());
    let missed = format!("s-{:016x}", random());
    let version = store
        .write_pointer(&kept, stamp(5, 1), b"newer", None)
        .await
        .unwrap()
        .expect("created");
    let found = |name: &str, pointer: &[u8]| Found {
        name: name.to_owned(),
        owner: stamp(1, 1),
        pointer: pointer.to_vec(),
    };
    // Pointers an object store still holds from before the import: one the
    // store keeps a newer copy of, and one an import missed.
    let adopted = store
        .adopt_pointers(&[found(&kept, b"older"), found(&missed, b"missed")])
        .await
        .unwrap();
    assert_eq!(adopted, 1, "only the one the store had none of");
    assert_eq!(
        store.pointer(&kept).await.unwrap(),
        Some(PointerRow {
            owner: stamp(5, 1),
            pointer: b"newer".to_vec(),
            version,
        }),
        "a pointer the store keeps wins"
    );
    let row = store.pointer(&missed).await.unwrap().expect("adopted");
    assert_eq!(
        (row.owner, row.pointer.as_slice()),
        (stamp(1, 1), &b"missed"[..])
    );
    assert!(row.version > version, "a version no write had");
    assert_eq!(
        store
            .adopt_pointers(&[found(&missed, b"again")])
            .await
            .unwrap(),
        0
    );
    assert_eq!(store.adopt_pointers(&[]).await.unwrap(), 0);

    // The fleet's clock is the store's.
    let clock = store.clock_ms().await.unwrap();
    assert!(clock.abs_diff(now_ms()) < 60_000, "{clock}");
}

#[tokio::test]
async fn pointers_an_import_missed_are_adopted_and_a_kept_one_wins() {
    each(pointer_adoptions, pointer_adoptions).await;
}

/// A registration of a host of a release that keeps its pointers in the
/// object store itself.
fn earlier(name: &str) -> Register {
    Register {
        capacity: Capacity {
            pointers_in_service: false,
            reads_packs: false,
            ..capacity()
        },
        ..register(name, random(), Vec::new())
    }
}

#[expect(clippy::too_many_lines, reason = "one import, step by step")]
async fn importing<S: Store>(store: S) {
    const FROM: &str = "s3://earlier/archive";
    // A pointer the service keeps already, and one only the object store
    // has.
    let kept = format!("pointers/v3/sandboxes/{}", name());
    let moved = format!("pointers/v3/sandboxes/{}", name());
    let deleted = format!("pointers/v3/sandboxes/{}", name());
    let version = store
        .write_pointer(&kept, stamp(5, 5), b"kept", None)
        .await
        .unwrap()
        .expect("created");
    let found = [
        Found {
            name: kept.clone(),
            owner: stamp(1, 1),
            pointer: b"stale".to_vec(),
        },
        Found {
            name: moved.clone(),
            owner: stamp(1, 2),
            pointer: b"moved".to_vec(),
        },
        // A deleted sandbox's tombstone.
        Found {
            name: deleted.clone(),
            owner: stamp(3, TOMBSTONE_SAVE),
            pointer: Vec::new(),
        },
    ];

    // A host of an earlier release holds it up while it is live,
    let older = name();
    let (host, epoch) = registered(&store, &earlier(&older)).await;
    let renew = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(earlier(&older).capacity),
    };
    assert!(
        store
            .renew(&renew, std::slice::from_ref(&older))
            .await
            .unwrap()
    );
    let before = seen(&store).await;
    assert_eq!(
        store
            .import_pointers(&found, FROM, 1_000, before)
            .await
            .unwrap(),
        Import::Waiting(vec![older.clone()])
    );
    // and once given up on, still, if that was after the import looked:
    // it may have written a pointer the import did not read.
    let count = renewals(&store, host).await.unwrap();
    assert!(
        store
            .give_up(host, count, now_ms())
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        store
            .import_pointers(&found, FROM, 1_000, before)
            .await
            .unwrap(),
        Import::Waiting(vec![older.clone()])
    );
    assert_eq!(store.pointers_imported().await.unwrap(), None);

    // Looked at again, with a host of this release live: imported, a
    // pointer kept already winning over the one found.
    let current = name();
    let (host, epoch) = registered(&store, &register(&current, random(), Vec::new())).await;
    let imported = Imported {
        at_ms: 2_000,
        from: FROM.to_owned(),
    };
    let after = seen(&store).await;
    assert_eq!(
        store
            .import_pointers(&found, FROM, 2_000, after)
            .await
            .unwrap(),
        Import::Done(imported.clone())
    );
    assert_eq!(
        store.pointer(&kept).await.unwrap(),
        Some(PointerRow {
            owner: stamp(5, 5),
            pointer: b"kept".to_vec(),
            version,
        })
    );
    let row = store.pointer(&moved).await.unwrap().expect("imported");
    assert_eq!(
        (row.owner, row.pointer.as_slice()),
        (stamp(1, 2), b"moved".as_slice())
    );
    assert!(row.version > version);
    let tombstone = store.pointer(&deleted).await.unwrap().expect("imported");
    assert_eq!(
        (tombstone.owner, tombstone.pointer.as_slice()),
        (stamp(3, TOMBSTONE_SAVE), b"".as_slice())
    );

    // Once: a later import answers the first and changes nothing.
    let again = [Found {
        name: moved.clone(),
        owner: stamp(9, 9),
        pointer: b"again".to_vec(),
    }];
    assert_eq!(
        store
            .import_pointers(&again, "s3://elsewhere", 3_000, seen(&store).await)
            .await
            .unwrap(),
        Import::Done(imported.clone())
    );
    assert_eq!(store.pointer(&moved).await.unwrap(), Some(row));
    assert_eq!(store.pointers_imported().await.unwrap(), Some(imported));

    // From then on a host of an earlier release is refused, registering
    // anew or coming back, and so is a renewal or report without the mark.
    assert_eq!(
        store.register(&earlier(&name())).await.unwrap(),
        Admission::Outdated
    );
    assert_eq!(
        store.register(&earlier(&older)).await.unwrap(),
        Admission::Outdated
    );
    let names = std::slice::from_ref(&current);
    let unmarked = Renew {
        host: host.0,
        epoch,
        seq: 1,
        capacity: Some(earlier(&current).capacity),
    };
    assert!(!store.renew(&unmarked, names).await.unwrap());
    let report = Report {
        host: host.0,
        epoch,
        capacity: earlier(&current).capacity,
    };
    assert!(!store.report(&report, names).await.unwrap());
    // Renewing while it takes its sandboxes back, saying nothing of its
    // capacity, or with it, a host of this release renews.
    let starting = Renew {
        capacity: None,
        seq: 2,
        ..unmarked.clone()
    };
    assert!(store.renew(&starting, names).await.unwrap());
    let marked = Renew {
        capacity: Some(capacity()),
        seq: 3,
        ..unmarked
    };
    assert!(store.renew(&marked, names).await.unwrap());
}

/// A schema of its own in the database `COMPUTE_TEST_POSTGRES` names, for
/// a check of what a fleet keeps once, such as whether its pointers were
/// imported; dropped after.
async fn own_schema<F, P>(check: F)
where
    F: FnOnce(PostgresStore) -> P,
    P: Future<Output = ()>,
{
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let schema = format!("compute_pointers_{:x}", random());
    client
        .batch_execute(&format!("create schema {schema}"))
        .await
        .unwrap();
    let scoped = format!("{url} options='-c search_path={schema}' application_name={schema}");
    check(PostgresStore::connect(&scoped, None, 4).await.unwrap()).await;
    client
        .batch_execute(&format!("drop schema {schema} cascade"))
        .await
        .unwrap();
}

/// A fleet's pointers move into the service once, only while no host that
/// keeps them in the object store is live or changed since the import
/// looked, and from then on such a host is refused (ADR 25).
#[tokio::test]
async fn a_fleets_pointers_are_imported_once_no_earlier_host_can_write_them() {
    importing(MemoryStore::new()).await;
    own_schema(importing).await;
}

/// A standby asks for the lead every second, for as long as another replica
/// leads: it must not open a connection for each question.
#[tokio::test]
async fn a_standby_asks_for_the_lead_on_the_connection_it_has() {
    let Ok(url) = std::env::var("COMPUTE_TEST_POSTGRES") else {
        return;
    };
    let (watcher, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    let standby_name = format!("standby-{}", random());
    let mut config: tokio_postgres::Config = url.parse().unwrap();
    config.application_name(&standby_name);
    let standby = PostgresStore::connect_with(config, None, 1).await.unwrap();
    let leader = PostgresStore::connect(&url, None, 1).await.unwrap();
    let connections = async || -> Vec<i32> {
        let statement = "select pid from pg_stat_activity where application_name = $1";
        let rows = watcher.query(statement, &[&standby_name]).await.unwrap();
        rows.iter().map(|row| row.get(0)).collect()
    };

    let lead = leader.try_lead().await.unwrap().expect("no one else leads");
    let before = connections().await;
    assert_eq!(before.len(), 1);
    for _ in 0..5 {
        assert!(standby.try_lead().await.unwrap().is_none());
        assert_eq!(connections().await, before);
    }

    // The leader's connection ends: the same standby leads, and what it leads
    // with is no longer the pool's to hand to a request.
    drop(lead);
    let mut taken = None;
    for _ in 0..100 {
        taken = standby.try_lead().await.unwrap();
        if taken.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let mut taken = taken.expect("the standby leads once the leader is gone");
    standby.renewals().await.unwrap();
    assert!(standby.leads(&mut taken).await);
    assert_eq!(connections().await.len(), 2);
}
