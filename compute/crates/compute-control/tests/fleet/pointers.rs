//! A fleet's pointers move from its object store into the service once no
//! host of an earlier release is live, and hosts reach them only under a
//! registration the service knows (ADR 25), and only those of their own
//! sandboxes and of images.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use compute_fleet::{OwnerEpoch, Stamp};
use compute_protocol::fleet::{
    Capacity, KeptPointer, POINTER_READ_PATH, POINTER_WRITE_PATH, PointerFound, PointerRead,
    PointerWrite, PointerWritten, READS_PACKS_HEADER, REGISTER_PATH,
};
use compute_storage::pointer_store::PointerStore as _;
use compute_storage::store::ChunkStore;
use serde_json::json;

use crate::support::{FakeHost, Fleet, Seed, id, register_of, roomy, until};

/// An image an earlier host stored in the object store.
const NAME: &str = "rootfs-abababababababababababababababababababababababababababababababab";

/// An image an earlier host started storing there, its pointer still the
/// empty one a store begins with.
const STARTED: &str = "rootfs-cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";

fn earlier() -> Capacity {
    Capacity {
        pointers_in_service: false,
        reads_packs: false,
        ..roomy()
    }
}

async fn read(fleet: &Fleet, host: &str, epoch: u64) -> (u16, String) {
    read_named(fleet, host, epoch, NAME).await
}

async fn read_named(fleet: &Fleet, host: &str, epoch: u64, name: &str) -> (u16, String) {
    let read = PointerRead {
        epoch,
        name: name.into(),
    };
    fleet.post_as_host(host, POINTER_READ_PATH, &read).await
}

/// An object store holding the pointers an earlier release's hosts kept:
/// [`NAME`] stored, [`STARTED`] only started.
async fn kept_by_an_earlier_release() -> ChunkStore {
    let objects = ChunkStore::new(
        Arc::new(object_store::memory::InMemory::new()),
        object_store::path::Path::from("fleet"),
    );
    for (name, save, pointer) in [
        (NAME, 1, Bytes::from_static(b"an earlier copy")),
        (STARTED, 0, Bytes::new()),
    ] {
        let stamp = Stamp {
            epoch: OwnerEpoch::FIRST,
            save,
        };
        objects
            .object_pointers()
            .write(name, stamp, pointer, None)
            .await
            .unwrap()
            .expect("created");
    }
    objects
}

#[tokio::test(flavor = "multi_thread")]
async fn pointers_an_earlier_release_kept_move_into_the_service_once_none_of_its_hosts_is_live() {
    // A pointer a host of an earlier release kept in the object store, and
    // that host still registered.
    let objects = kept_by_an_earlier_release().await;
    // It never renews, and is given up on a few seconds after its lease
    // lapses: time enough to see the move wait for it.
    let fleet = Fleet::start_seeded(
        Seed {
            objects: Some(objects.clone()),
            hosts: vec![register_of("host-earlier", earlier())],
        },
        |settings| settings.give_up_after = Duration::from_secs(4),
    )
    .await;

    // A host of this release joins, but reads no pointer while the earlier
    // host may still write its own to the object store.
    let host = FakeHost::start(&fleet, "host-now", roomy()).await;
    let (status, body) = read(&fleet, "host-now", host.epoch()).await;
    assert_eq!(status, 503, "read before the move: {body}");
    assert!(
        objects.check_pointers().await.is_ok(),
        "the object store was marked before the move"
    );

    // Once the earlier host is given up on, the pointer is in the service.
    let mut found = String::new();
    until(
        Duration::from_secs(20),
        "the pointers move in",
        async || {
            let (status, body) = read(&fleet, "host-now", host.epoch()).await;
            found = body;
            status == 200
        },
    )
    .await;
    let found = serde_json::from_str::<PointerFound>(&found).unwrap();
    // The answer tells the fleet's clock, which hosts name what they store
    // by: here the store's, this machine's own.
    let now_ms = u64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap();
    assert!(found.now_ms.abs_diff(now_ms) < 60_000, "{}", found.now_ms);
    let kept = found.kept.expect("the earlier pointer");
    assert_eq!(kept.pointer, b"an earlier copy");
    assert_eq!((kept.owner_epoch, kept.owner_save), (1, 1));

    // The object store's pointers are marked as moved: a host on its own,
    // or a sweep by them, refuses the store.
    let refused = objects.check_pointers().await;
    assert!(
        matches!(refused, Err(compute_storage::Error::Unsupported(_))),
        "{refused:?}"
    );

    // A write lands only on the version it read, and once.
    let (status, body) = read_named(&fleet, "host-now", host.epoch(), STARTED).await;
    assert_eq!(status, 200, "{body}");
    let kept = serde_json::from_str::<PointerFound>(&body)
        .unwrap()
        .kept
        .expect("the started image");
    assert_eq!(kept.pointer, b"");
    let write = |on| PointerWrite {
        epoch: host.epoch(),
        name: STARTED.into(),
        owner_epoch: 1,
        owner_save: 1,
        pointer: b"a newer copy".to_vec(),
        on,
    };
    let (status, body) = fleet
        .post_as_host("host-now", POINTER_WRITE_PATH, &write(Some(kept.version)))
        .await;
    assert_eq!(status, 200, "{body}");
    let written: PointerWritten = serde_json::from_str(&body).unwrap();
    let version = written.version.expect("written on the version read");
    assert_ne!(version, kept.version);
    let (status, body) = fleet
        .post_as_host("host-now", POINTER_WRITE_PATH, &write(Some(kept.version)))
        .await;
    assert_eq!(status, 200, "{body}");
    let late: PointerWritten = serde_json::from_str(&body).unwrap();
    assert_eq!(late.version, None, "a write on a replaced version landed");
    let start = PointerWrite {
        owner_save: 0,
        pointer: Vec::new(),
        ..write(None)
    };
    let (status, body) = fleet
        .post_as_host("host-now", POINTER_WRITE_PATH, &start)
        .await;
    assert_eq!(status, 200, "{body}");
    let twice: PointerWritten = serde_json::from_str(&body).unwrap();
    assert_eq!(twice.version, None, "a create over a kept pointer landed");

    // A registration the service does not know, and another host's, are
    // refused.
    let (status, body) = read(&fleet, "host-now", host.epoch() + 1_000).await;
    assert_eq!(status, 404, "an unknown registration read: {body}");
    let (status, body) = read(&fleet, "host-other", host.epoch()).await;
    assert_eq!(status, 404, "another host's registration read: {body}");

    // From now on a host of the earlier release is refused registration.
    let (status, body) = fleet
        .post_as_host(
            "host-earlier",
            REGISTER_PATH,
            &register_of("host-earlier", earlier()),
        )
        .await;
    assert_eq!(
        status, 409,
        "an earlier host registered after the move: {body}"
    );
}

/// Whether `host`'s fleet tells it to write copies in packs, asking as a
/// host that reads them; and the answer as an earlier release sees it.
async fn told_packs(fleet: &Fleet, host: &FakeHost, name: &str) -> (bool, String) {
    let asked = PointerRead {
        epoch: host.epoch(),
        name: NAME.into(),
    };
    let mut found = String::new();
    until(Duration::from_secs(20), "pointers are read", async || {
        let (status, body) = fleet
            .post_as_host_with(
                name,
                POINTER_READ_PATH,
                &asked,
                &[(READS_PACKS_HEADER, "1")],
            )
            .await;
        found = body;
        status == 200
    })
    .await;
    let packs = serde_json::from_str::<PointerFound>(&found).unwrap().packs;
    let (status, plain) = read(fleet, name, host.epoch()).await;
    assert_eq!(status, 200, "{plain}");
    (packs, plain)
}

/// Hosts may write copies in packs (ADR 31) once every live host reads
/// them, and are told so only when they ask: the answer to a host that
/// does not is as an earlier release parses it, without the field.
#[tokio::test(flavor = "multi_thread")]
async fn hosts_are_told_to_write_packs_only_once_every_live_host_reads_them() {
    let fleet = Fleet::start().await;
    let host = FakeHost::start(&fleet, "host-packs", roomy()).await;
    let (packs, plain) = told_packs(&fleet, &host, "host-packs").await;
    assert!(packs, "every live host reads packs");
    assert!(!plain.contains("packs"), "an unasked answer: {plain}");

    let fleet = Fleet::start().await;
    let host = FakeHost::start(&fleet, "host-packs", roomy()).await;
    let _earlier = FakeHost::start(
        &fleet,
        "host-no-packs",
        Capacity {
            reads_packs: false,
            ..roomy()
        },
    )
    .await;
    let (packs, _) = told_packs(&fleet, &host, "host-packs").await;
    assert!(!packs, "a live host does not read packs");
}

/// A pointer write as host `host` holding registration `epoch` asks it.
fn pointer_write(
    epoch: u64,
    name: &str,
    stamp: (u64, u64),
    pointer: &[u8],
    on: Option<i64>,
) -> PointerWrite {
    PointerWrite {
        epoch,
        name: name.into(),
        owner_epoch: stamp.0,
        owner_save: stamp.1,
        pointer: pointer.to_vec(),
        on,
    }
}

/// What pointer `name` keeps, as host `host` reads it.
async fn kept(fleet: &Fleet, host: &FakeHost, name: &str) -> KeptPointer {
    let (status, body) = read_named(fleet, host.name(), host.epoch(), name).await;
    assert_eq!(status, 200, "{body}");
    serde_json::from_str::<PointerFound>(&body)
        .unwrap()
        .kept
        .expect("a pointer")
}

/// A host taken over (a guest that escaped to it, or its stolen
/// certificate) cannot read or replace another host's sandbox's pointer,
/// so it cannot make that sandbox wake from a copy it crafted, or delete
/// it: the service answers a sandbox's pointer to its owner alone, and
/// takes a write only under the owner epoch it gave that owner. The owner's
/// own work, and the next owner's after a move, go on as before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_host_uses_only_the_pointers_of_sandboxes_it_owns_under_the_epoch_it_was_given() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let sandbox = fleet.create(json!({})).await;
    assert_eq!(a.holds(id(&sandbox)), Some(1));
    a.archive(id(&sandbox), 1).await;
    let name = id(&sandbox).to_string();
    let copy = format!("{name} by host-a.example").into_bytes();
    let version = kept(&fleet, &a, &name).await.version;

    let b = fleet.host("host-b.example").await;
    let (status, body) = read_named(&fleet, b.name(), b.epoch(), &name).await;
    assert_eq!(status, 403, "another host read the pointer: {body}");
    for (stamp, pointer, on, what) in [
        (
            (1, 99),
            &b"a crafted copy"[..],
            Some(version),
            "a crafted copy",
        ),
        (
            (2, 1),
            &b"a crafted copy"[..],
            Some(version),
            "a later epoch",
        ),
        ((1, u64::MAX), &b""[..], Some(version), "a tombstone"),
        ((1, 0), &b""[..], None, "a create"),
    ] {
        let write = pointer_write(b.epoch(), &name, stamp, pointer, on);
        let (status, body) = fleet
            .post_as_host(b.name(), POINTER_WRITE_PATH, &write)
            .await;
        assert_eq!(status, 403, "another host wrote {what}: {body}");
    }
    // Its owner, too, writes only under the epoch it was given.
    let write = pointer_write(a.epoch(), &name, (2, 99), b"a crafted copy", Some(version));
    let (status, body) = fleet
        .post_as_host(a.name(), POINTER_WRITE_PATH, &write)
        .await;
    assert_eq!(status, 403, "the owner wrote under another epoch: {body}");
    assert_eq!(
        fleet.archive.get_pointer(&name).await.unwrap(),
        Some(copy.clone()),
        "the copy changed"
    );

    // Moved, the sandbox's pointer is its new owner's alone.
    let (status, moved) = fleet
        .post(
            &format!("/v1/sandboxes/{sandbox}/move"),
            json!({ "to": "host-b.example" }),
        )
        .await;
    assert_eq!(status, 200, "{moved}");
    let epoch = moved["owner_epoch"].as_u64().unwrap();
    assert_eq!(b.holds(id(&sandbox)), Some(epoch));
    let (status, body) = read_named(&fleet, a.name(), a.epoch(), &name).await;
    assert_eq!(status, 403, "the former owner read the pointer: {body}");
    assert_eq!(kept(&fleet, &b, &name).await.owner_epoch, epoch);
    b.archive(id(&sandbox), epoch).await;
    assert_eq!(
        fleet.archive.get_pointer(&name).await.unwrap(),
        Some(format!("{name} by host-b.example").into_bytes())
    );
}

/// Every host reads images' pointers and stores images, which belong to
/// no host, but none replaces or empties an image stored, nor uses a
/// pointer that is neither a sandbox's nor an image's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn hosts_store_images_but_never_replace_one_stored() {
    let fleet = Fleet::start().await;
    let a = fleet.host("host-a.example").await;
    let b = fleet.host("host-b.example").await;
    let image = "rootfs-efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef";
    let post = async |host: &FakeHost, write: &PointerWrite| {
        let (status, body) = fleet
            .post_as_host(host.name(), POINTER_WRITE_PATH, write)
            .await;
        let written = (status == 200).then(|| {
            serde_json::from_str::<PointerWritten>(&body)
                .unwrap()
                .version
        });
        (status, written.flatten(), body)
    };

    // A host starts storing it, and publishes it into the empty pointer.
    let (status, started, body) =
        post(&a, &pointer_write(a.epoch(), image, (1, 0), b"", None)).await;
    assert_eq!(status, 200, "{body}");
    let started = started.expect("started");
    let (status, stored, body) = post(
        &a,
        &pointer_write(a.epoch(), image, (1, 1), b"an image", Some(started)),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let stored = stored.expect("stored");
    assert_eq!(kept(&fleet, &b, image).await.pointer, b"an image");

    // No host replaces it, empties it, deletes it or claims it.
    for (host, stamp, pointer, what) in [
        (&b, (1, 1), &b"another image"[..], "replaced it"),
        (&a, (1, 1), &b"another image"[..], "replaced its own"),
        (&b, (1, 0), &b""[..], "emptied it"),
        (&b, (1, u64::MAX), &b""[..], "left a tombstone"),
        (&b, (2, 1), &b"an image"[..], "claimed it"),
    ] {
        let write = pointer_write(host.epoch(), image, stamp, pointer, Some(stored));
        let (status, _, body) = post(host, &write).await;
        assert_eq!(status, 403, "a host {what}: {body}");
    }
    assert_eq!(
        fleet.archive.get_pointer(image).await.unwrap(),
        Some(b"an image".to_vec())
    );

    // Nor any pointer that is no sandbox's id or image's, exactly as hosts
    // name them.
    let sandbox = fleet.create(json!({})).await;
    let owner = if a.holds(id(&sandbox)).is_some() {
        &a
    } else {
        &b
    };
    let canonical = id(&sandbox).to_string();
    for name in [
        "s-kept-by-an-earlier-host".to_owned(),
        canonical.to_uppercase(),
        format!("{}-{}", &canonical[..8], &canonical[8..]),
        format!("rootfs-{}", "EF".repeat(32)),
        "rootfs-ef".to_owned(),
    ] {
        let (status, body) = read_named(&fleet, owner.name(), owner.epoch(), &name).await;
        assert_eq!(status, 403, "{name} was read: {body}");
        let write = pointer_write(owner.epoch(), &name, (1, 0), b"", None);
        let (status, _, body) = post(owner, &write).await;
        assert_eq!(status, 403, "{name} was written: {body}");
    }
}
