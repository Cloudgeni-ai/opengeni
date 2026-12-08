//! Hosts read and write the fleet's pointers (ADR 25), with their
//! certificates and under the registration they hold.
//!
//! A host uses only the pointers its own work needs, so a host taken over
//! (a guest that escaped, a stolen certificate) cannot reach another
//! sandbox's copy through them:
//!
//! - **A sandbox's pointer** (its id): only its owner as the service
//!   records it reads it, and writes it only under the owner epoch the
//!   service gave it now. A host is told that epoch before it is sent
//!   anything to do with the sandbox (create, adopt, a registration's
//!   ruling), and a sandbox leaves its owner only once that owner handed
//!   it off or holds nothing of it, or once the service gave up on that
//!   host, whose registration it then no longer answers. So every write a
//!   host makes in its own work passes, and one of an owner the service
//!   has moved on from is refused, as the fence would refuse it once the
//!   next owner claims the pointer.
//! - **An image's pointer** (`rootfs-<digest>`): images belong to no
//!   host, and a host reads any. It may only start one that is not stored
//!   (an empty pointer, under the image stamp's number 0) or publish into
//!   such an empty one, under the image stamp; never replace or empty a
//!   stored image. A fetch checks every image against its digest anyway,
//!   so a bad pointer can only fail fetches, never change what a sandbox
//!   boots. Forgetting an image is the service's own work.
//! - **Anything else** is no host's.
//!
//! A refusal is answered 403, which a host takes as a failed transfer and
//! tries again, and is logged: a host of this fleet's own releases never
//! meets one but in a race with its sandbox leaving it.

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use compute_fleet::{HostId, OwnerEpoch, Ownership, Stamp};
use compute_protocol::fleet::{
    KeptPointer, PointerFound, PointerRead, PointerWrite, PointerWritten, READS_PACKS_HEADER,
};
use compute_protocol::host::{Id, ImageId};
use compute_storage::pointer_store::check_name;
use compute_storage::store::MAX_POINTER_BYTES;

use super::{HostApi, Peer, unavailable};
use crate::pointers::{Pointers, Unanswered};
use crate::store::Store;

type Refused = (StatusCode, String);

/// The prefix of an image's pointer ([`ImageId::pointer`]).
const IMAGE_PREFIX: &str = "rootfs-";

/// The owner stamp's number under which a host starts storing an image:
/// the empty pointer a store begins with.
const IMAGE_START: u64 = 0;

/// The owner stamp's number every stored image carries (the host's
/// `IMAGE_STAMP`, under [`OwnerEpoch::FIRST`]).
const IMAGE_STORED: u64 = 1;

/// What a pointer keeps, by its name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// A sandbox's copy.
    Sandbox(Id),
    /// An image, which belongs to no host.
    Image,
}

/// What pointer `name` keeps, if it is one a host may use: a sandbox's id
/// or an image's pointer, each exactly as hosts write it.
fn kind(name: &str) -> Option<Kind> {
    if let Some(digest) = name.strip_prefix(IMAGE_PREFIX) {
        return digest
            .parse::<ImageId>()
            .ok()
            .filter(|image| image.pointer() == name)
            .map(|_| Kind::Image);
    }
    name.parse::<Id>()
        .ok()
        .filter(|id| id.to_string() == name)
        .map(Kind::Sandbox)
}

/// A refusal of a host's request for pointer `name`, logged: only a host
/// racing its sandbox's move, or one that is not what it should be, is
/// refused.
fn refused(host: HostId, name: &str, why: &str) -> Refused {
    tracing::warn!(
        host = host.0,
        pointer = name,
        why,
        "refused a host's pointer request"
    );
    (StatusCode::FORBIDDEN, why.to_owned())
}

/// A host's request for one pointer, once it is let use the service's
/// pointers at all.
struct Asked<'a, S> {
    pointers: &'a Pointers<S>,
    /// The host asking, by the registration it holds.
    host: HostId,
    kind: Kind,
}

/// The service's pointers, if a host holding the registration of host
/// epoch `epoch` and named by its certificate may use them, with that host
/// and what pointer `name` keeps.
async fn pointers_for<'a, S: Store>(
    api: &'a HostApi<S>,
    peer: &Peer,
    epoch: u64,
    name: &str,
) -> Result<Asked<'a, S>, Refused> {
    check_name(name).map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
    let Some(pointers) = api.0.pointers.as_deref() else {
        return Err(unavailable(
            "this service has no archive store, so it keeps no pointers",
        ));
    };
    let Some(host) = api
        .0
        .store
        .registered(epoch, &peer.0)
        .await
        .map_err(unavailable)?
    else {
        return Err((
            StatusCode::NOT_FOUND,
            "the service does not know this registration; register again".into(),
        ));
    };
    let Some(kind) = kind(name) else {
        return Err(refused(
            host,
            name,
            "a host uses only sandboxes' and images' pointers",
        ));
    };
    Ok(Asked {
        pointers,
        host,
        kind,
    })
}

/// Sandbox `id`'s ownership, if the asking host owns it now.
async fn owned<S: Store>(
    api: &HostApi<S>,
    host: HostId,
    id: Id,
    name: &str,
) -> Result<Ownership, Refused> {
    match api.0.store.sandbox(id).await.map_err(unavailable)? {
        Some(row) if row.ownership.owner == Some(host) => Ok(row.ownership),
        _ => Err(not_owner(host, name)),
    }
}

/// The refusal of a host that does not own the sandbox pointer `name` is
/// named for.
fn not_owner(host: HostId, name: &str) -> Refused {
    refused(
        host,
        name,
        "this host does not own the sandbox, so it may not use its pointer",
    )
}

/// Whether `write`, of an image's pointer, only starts storing the image
/// or publishes it into the empty pointer it started: never replaces or
/// empties an image stored.
async fn image_write<S: Store>(
    pointers: &Pointers<S>,
    host: HostId,
    write: &PointerWrite,
) -> Result<(), Refused> {
    let refuse = |why| Err(refused(host, &write.name, why));
    if write.owner_epoch != OwnerEpoch::FIRST.0 {
        return refuse("an image's pointer is written only under the image stamp");
    }
    match (write.owner_save, write.on, write.pointer.is_empty()) {
        (IMAGE_START, None, true) => Ok(()),
        (IMAGE_STORED, Some(on), false) => {
            // On any other version the write does not land anyway: versions
            // never repeat.
            let stored = pointers
                .read(&write.name)
                .await
                .map_err(unanswered)?
                .is_some_and(|row| row.version == on && !row.pointer.is_empty());
            if stored {
                return refuse("an image stored is never replaced by a host");
            }
            Ok(())
        }
        _ => refuse("a host only starts storing an image, or publishes the one it started"),
    }
}

fn unanswered(error: Unanswered) -> Refused {
    unavailable(error)
}

/// What to answer as [`PointerFound::packs`]: nothing to a host that does
/// not read it.
async fn packs<S: Store>(pointers: &Pointers<S>, headers: &HeaderMap) -> Result<bool, Refused> {
    if !headers.contains_key(READS_PACKS_HEADER) {
        return Ok(false);
    }
    pointers.packs().await.map_err(unanswered)
}

pub(super) async fn read<S: Store>(
    State(api): State<HostApi<S>>,
    peer: Peer,
    headers: HeaderMap,
    Json(read): Json<PointerRead>,
) -> Result<Json<PointerFound>, Refused> {
    let Asked {
        pointers,
        host,
        kind,
    } = pointers_for(&api, &peer, read.epoch, &read.name).await?;
    let kept = match kind {
        // Its owner and its pointer, from one read: a hand-off between
        // the two never pairs the old owner's check with the new owner's
        // pointer.
        Kind::Sandbox(id) => match pointers.read_sandbox(id).await.map_err(unanswered)? {
            Some((owner, kept)) if owner == Some(host) => kept,
            _ => return Err(not_owner(host, &read.name)),
        },
        Kind::Image => pointers.read(&read.name).await.map_err(unanswered)?,
    };
    let now_ms = pointers.now_ms().await.map_err(unanswered)?;
    let packs = packs(pointers, &headers).await?;
    Ok(Json(PointerFound {
        kept: kept.map(|row| KeptPointer {
            owner_epoch: row.owner.epoch.0,
            owner_save: row.owner.save,
            pointer: row.pointer,
            version: row.version,
        }),
        now_ms,
        packs,
    }))
}

pub(super) async fn write<S: Store>(
    State(api): State<HostApi<S>>,
    peer: Peer,
    headers: HeaderMap,
    Json(write): Json<PointerWrite>,
) -> Result<Json<PointerWritten>, Refused> {
    if write.pointer.len() > MAX_POINTER_BYTES {
        return Err((StatusCode::BAD_REQUEST, "the pointer is too large".into()));
    }
    let Asked {
        pointers,
        host,
        kind,
    } = pointers_for(&api, &peer, write.epoch, &write.name).await?;
    let held = match kind {
        Kind::Sandbox(id) => {
            let ownership = owned(&api, host, id, &write.name).await?;
            if write.owner_epoch != ownership.epoch.0 {
                return Err(refused(
                    host,
                    &write.name,
                    "the write is not under the owner epoch the service gave this host",
                ));
            }
            Some(host)
        }
        Kind::Image => {
            image_write(pointers, host, &write).await?;
            None
        }
    };
    let owner = Stamp {
        epoch: OwnerEpoch(write.owner_epoch),
        save: write.owner_save,
    };
    // Read first, so a write that lands is never answered as failed.
    let now_ms = pointers.now_ms().await.map_err(unanswered)?;
    let packs = packs(pointers, &headers).await?;
    // A sandbox's pointer is written only while the host still owns it
    // under that epoch, in the same step: a write checked just before a
    // hand-off lands on nothing, as one on a changed version does.
    let version = match held {
        Some(host) => {
            pointers
                .write_held(&write.name, host, owner, &write.pointer, write.on)
                .await
        }
        None => {
            pointers
                .write(&write.name, owner, &write.pointer, write.on)
                .await
        }
    }
    .map_err(unanswered)?;
    Ok(Json(PointerWritten {
        version,
        now_ms,
        packs,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_uses_sandboxes_and_images_pointers_named_as_hosts_name_them() {
        let id: Id = "0123456789abcdef0123456789abcdef".parse().unwrap();
        assert_eq!(kind(&id.to_string()), Some(Kind::Sandbox(id)));
        let image = format!("rootfs-{}", "ab".repeat(32));
        assert_eq!(kind(&image), Some(Kind::Image));
        for other in [
            "s-kept",
            "0123456789ABCDEF0123456789ABCDEF",
            "01234567-89ab-cdef-0123-456789abcdef",
            "0123456789abcdef0123456789abcde",
            "rootfs-ab",
            &format!("rootfs-{}", "AB".repeat(32)),
            &format!("rootfs-{}0", "ab".repeat(32)),
            &format!("image-{}", "ab".repeat(32)),
        ] {
            assert_eq!(kind(other), None, "{other}");
        }
    }
}
