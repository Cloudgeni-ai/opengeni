//! The pointers to a fleet's stored copies, which the service keeps in its
//! store ([ADR 25](../../../docs/adr/0025-pointers-in-the-control-service-and-objects-by-day.md)).
//! [`Pointers`] answers hosts, the service's own changes and the sweep,
//! but only once the pointers hosts of earlier releases kept in the object
//! store were moved in, which [`import`] does once no live host keeps them
//! there any more. Until then it answers that it cannot yet, and they try
//! again.
//!
//! It also tells hosts the fleet's clock ([`Pointers::now_ms`]), the
//! store's: hosts name the day of what they store by it, and a sweep
//! starts by it, so no host's own clock decides what a sweep may delete.

use std::collections::HashSet;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use bytes::Bytes;
use compute_fleet::{HostId, HostState, Stamp};
use compute_storage::fresh::offset_ms;
use compute_storage::pointer_store::{Kept, ObjectPointers, PointerStore, Version};
use compute_storage::store::SETTLE;
use futures::future::BoxFuture;
use futures::{StreamExt as _, TryStreamExt as _};

use crate::metrics::Metrics;
use crate::store::{Found, Import, PointerRow, Store, StoreError};

/// How many pointers an import reads from the object store at once.
const READ_AT_ONCE: usize = 16;

/// How long a replica goes by the fleet's clock as it last read it, moved
/// on by its own monotonic clock, before it reads the fleet's again.
const CLOCK_FOR: Duration = Duration::from_secs(30);

/// How long a replica believes what it last found about whether every live
/// host reads packs.
const PACKS_FOR: Duration = Duration::from_secs(30);

/// How far a replica's clock may be from the fleet's before it warns.
const CLOCK_WARN_MS: i64 = 60_000;

/// Why a pointer was not read or written.
#[derive(Debug, thiserror::Error)]
pub enum Unanswered {
    /// The pointers hosts kept in the object store are not moved in yet.
    #[error("the fleet's pointers are not in the service yet; try again")]
    NotImported,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// The fleet's pointers in the service's store.
pub struct Pointers<S> {
    store: Arc<S>,
    /// Set once the store says they were imported, which it never unsays.
    imported: AtomicBool,
    /// When this replica last read the fleet's clock, on its monotonic
    /// clock, and what it read then, in milliseconds since 1970.
    compared: Mutex<Option<(Instant, u64)>>,
    /// When this replica last asked whether every live host reads packs,
    /// and the answer.
    packs: Mutex<Option<(Instant, bool)>>,
}

impl<S> fmt::Debug for Pointers<S> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pointers")
            .field("imported", &self.imported.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

impl<S: Store> Pointers<S> {
    #[must_use]
    pub fn new(store: Arc<S>) -> Self {
        Self {
            store,
            imported: AtomicBool::new(false),
            compared: Mutex::new(None),
            packs: Mutex::new(None),
        }
    }

    /// Whether every live host says it reads copies whose chunks are in
    /// packs, so hosts may write them (ADR 31): asked of the store again
    /// every [`PACKS_FOR`]. A host of an earlier release that registers
    /// meanwhile finds such copies refused, never misread, until then.
    pub async fn packs(&self) -> Result<bool, Unanswered> {
        let asked = *self.packs.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((at, packs)) = asked
            && at.elapsed() < PACKS_FOR
        {
            return Ok(packs);
        }
        let hosts = self.store.hosts_changed(0).await?;
        let packs = hosts
            .iter()
            .filter(|host| host.state != HostState::Lost)
            .all(|host| host.capacity.reads_packs);
        *self.packs.lock().unwrap_or_else(PoisonError::into_inner) = Some((Instant::now(), packs));
        Ok(packs)
    }

    /// The fleet's clock now, in milliseconds since 1970: the store's,
    /// read again every [`CLOCK_FOR`] and moved on by the monotonic clock
    /// in between, so a step of this replica's system clock does not move
    /// it.
    pub async fn now_ms(&self) -> Result<u64, Unanswered> {
        let compared = *self.compared.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((at, fleet)) = compared
            && at.elapsed() < CLOCK_FOR
        {
            return Ok(fleet.saturating_add(elapsed_ms(at)));
        }
        let asked = Instant::now();
        let fleet = self.store.clock_ms().await?;
        // Read about midway through the request.
        let fleet = fleet.saturating_add(elapsed_ms(asked) / 2);
        let offset = offset_ms(fleet, SystemTime::now());
        if offset.saturating_abs() > CLOCK_WARN_MS {
            tracing::warn!(
                offset_ms = offset,
                "this replica's clock is far from the fleet's (its database's); \
                 hosts and sweeps go by the fleet's"
            );
        }
        *self.compared.lock().unwrap_or_else(PoisonError::into_inner) =
            Some((Instant::now(), fleet));
        Ok(fleet)
    }

    /// Answers whether the fleet's pointers are in the store, asking it
    /// until they are.
    async fn ready(&self) -> Result<(), Unanswered> {
        if self.imported.load(Ordering::Acquire) {
            return Ok(());
        }
        if self.store.pointers_imported().await?.is_none() {
            return Err(Unanswered::NotImported);
        }
        self.imported.store(true, Ordering::Release);
        Ok(())
    }

    /// Pointer `name`, or `None` when there is none.
    pub async fn read(&self, name: &str) -> Result<Option<PointerRow>, Unanswered> {
        self.ready().await?;
        Ok(self.store.pointer(name).await?)
    }

    /// Sandbox `id`'s owner and its pointer, read together; `None` when
    /// there is no such sandbox.
    pub async fn read_sandbox(
        &self,
        id: compute_protocol::host::Id,
    ) -> Result<Option<(Option<HostId>, Option<PointerRow>)>, Unanswered> {
        self.ready().await?;
        Ok(self.store.sandbox_pointer(id).await?)
    }

    /// Keeps `pointer` under `owner` as `name` only if it is still version
    /// `on` (with `None`, only if there is none): the version it is kept as,
    /// or `None` when it changed meanwhile.
    pub async fn write(
        &self,
        name: &str,
        owner: Stamp,
        pointer: &[u8],
        on: Option<i64>,
    ) -> Result<Option<i64>, Unanswered> {
        self.ready().await?;
        Ok(self.store.write_pointer(name, owner, pointer, on).await?)
    }

    /// As [`Pointers::write`], for sandbox `name`'s pointer, and only while
    /// `host` owns the sandbox under `owner`'s epoch: `None` once it moved
    /// on, even after the write was checked.
    pub async fn write_held(
        &self,
        name: &str,
        host: HostId,
        owner: Stamp,
        pointer: &[u8],
        on: Option<i64>,
    ) -> Result<Option<i64>, Unanswered> {
        self.ready().await?;
        Ok(self
            .store
            .write_held_pointer(name, host, owner, pointer, on)
            .await?)
    }
}

/// Milliseconds since `at`, on the monotonic clock.
fn elapsed_ms(at: Instant) -> u64 {
    u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn storage(error: &Unanswered) -> compute_storage::Error {
    compute_storage::Error::Transfer(error.to_string())
}

impl<S: Store> PointerStore for Pointers<S> {
    fn read<'a>(&'a self, name: &'a str) -> BoxFuture<'a, compute_storage::Result<Option<Kept>>> {
        Box::pin(async move {
            let row = Pointers::read(self, name)
                .await
                .map_err(|error| storage(&error))?;
            Ok(row.map(|row| Kept {
                owner: row.owner,
                pointer: Bytes::from(row.pointer),
                version: Version::Row(row.version),
            }))
        })
    }

    fn write<'a>(
        &'a self,
        name: &'a str,
        owner: Stamp,
        pointer: Bytes,
        on: Option<&'a Version>,
    ) -> BoxFuture<'a, compute_storage::Result<Option<Version>>> {
        Box::pin(async move {
            let on = match on {
                None => None,
                Some(Version::Row(version)) => Some(*version),
                Some(Version::Object { .. }) => {
                    return Err(compute_storage::Error::Invalid(
                        "an object's version names no pointer the service keeps",
                    ));
                }
            };
            let kept = Pointers::write(self, name, owner, &pointer, on)
                .await
                .map_err(|error| storage(&error))?;
            Ok(kept.map(Version::Row))
        })
    }

    fn names(&self) -> BoxFuture<'_, compute_storage::Result<Vec<String>>> {
        Box::pin(async move {
            self.ready().await.map_err(|error| storage(&error))?;
            self.store
                .pointer_names()
                .await
                .map_err(|error| storage(&error.into()))
        })
    }
}

/// Moves the fleet's pointers from `from`, the object store the service
/// names `url`, into the store once no live or draining host keeps its
/// pointers there, trying every `every` until that is done; from then on
/// `pointers` answers. Every replica may run it: the store imports once.
/// Then it adopts what an import on an object store still catching up
/// missed ([`adopt`]) at once and a few times over the next hour, so such a
/// sandbox can be woken long before the next sweep would adopt it.
pub async fn import<S: Store>(
    pointers: Arc<Pointers<S>>,
    from: ObjectPointers,
    url: String,
    every: Duration,
    metrics: Arc<Metrics>,
) {
    let mut waiting_for = Vec::new();
    loop {
        match import_once(&*pointers.store, &from, &url).await {
            Ok(Import::Done(imported)) => {
                pointers.imported.store(true, Ordering::Release);
                metrics.pointers(true, 0);
                tracing::info!(
                    from = %imported.from,
                    at_ms = imported.at_ms,
                    "the fleet's pointers are in the service"
                );
                break;
            }
            Ok(Import::Waiting(hosts)) => {
                metrics.pointers(false, hosts.len());
                if hosts != waiting_for {
                    tracing::warn!(
                        ?hosts,
                        "the fleet's pointers stay in the object store, and nothing is \
                         archived, while these hosts of an earlier release keep theirs there"
                    );
                    waiting_for = hosts;
                }
            }
            Err(error) => {
                tracing::warn!(%error, "moving the fleet's pointers into the service failed; trying again");
            }
        }
        tokio::time::sleep(every).await;
    }
    for after in ADOPT_AFTER {
        tokio::time::sleep(after).await;
        if let Err(error) = adopt(&*pointers.store, &from).await {
            tracing::warn!(%error, "adopting pointers an import missed failed; a later pass or the next sweep tries again");
        }
    }
}

/// When a replica adopts what an import missed, each after the one before:
/// at once, then over the next hour.
const ADOPT_AFTER: [Duration; 5] = [
    Duration::ZERO,
    Duration::from_secs(120),
    Duration::from_secs(480),
    Duration::from_secs(1_200),
    Duration::from_secs(1_800),
];

/// Imports once if it can; reads the object store only once no host
/// seems to keep its pointers there, and the store checks that again,
/// and that no such host changed since it was seen.
async fn import_once<S: Store>(
    store: &S,
    from: &ObjectPointers,
    url: &str,
) -> anyhow::Result<Import> {
    if let Some(imported) = store.pointers_imported().await? {
        return Ok(Import::Done(imported));
    }
    let hosts = store.hosts_changed(0).await?;
    let seen = hosts.iter().map(|host| host.changed).max().unwrap_or(0);
    let waiting: Vec<String> = hosts
        .into_iter()
        .filter(|host| host.state != HostState::Lost && !host.capacity.pointers_in_service)
        .map(|host| host.info.name)
        .collect();
    if !waiting.is_empty() {
        return Ok(Import::Waiting(waiting));
    }
    // By the fleet's clock, as a sweep reads when it was.
    let at_ms = store.clock_ms().await?;
    // Marked before it is read: a sweep by the pointers left there, which
    // nothing updates from now on, would delete what the service's name.
    from.mark_moved(at_ms).await?;
    let names = from.names().await?;
    let found = read_listed(names, SETTLE, |name| async move { from.read(&name).await }).await?;
    let count = found.len();
    let done = store.import_pointers(&found, url, at_ms, seen).await?;
    if matches!(&done, Import::Done(imported) if imported.at_ms == at_ms) {
        tracing::info!(count, "moved the fleet's pointers into the service");
    }
    Ok(done)
}

/// Reads every pointer of `names`, which an object store listed, with
/// `read`. Nothing removes a pointer from an object store, so one listed
/// that reads as not there is on a store still catching up: it is read
/// again for up to `settle`, and if it is still not there the whole read
/// fails, to be tried again, since leaving it out would leave what it
/// names to a sweep.
async fn read_listed<F, Fut>(
    names: Vec<String>,
    settle: Duration,
    read: F,
) -> anyhow::Result<Vec<Found>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = compute_storage::Result<Option<Kept>>>,
{
    let read = &read;
    futures::stream::iter(names)
        .map(|name| async move {
            let started = tokio::time::Instant::now();
            let mut delay = Duration::from_millis(100);
            loop {
                if let Some(kept) = read(name.clone()).await? {
                    return Ok(Found {
                        name,
                        owner: kept.owner,
                        pointer: kept.pointer.to_vec(),
                    });
                }
                let left = settle.saturating_sub(started.elapsed());
                anyhow::ensure!(
                    !left.is_zero(),
                    "the object store listed pointer {name} but does not have it"
                );
                tokio::time::sleep(delay.min(left)).await;
                delay = (delay * 2).min(Duration::from_secs(10));
            }
        })
        .buffer_unordered(READ_AT_ONCE)
        .try_collect()
        .await
}

/// Keeps every pointer `from` still holds from before the import that the
/// store has none of, as the import would have: one an import missed, on
/// an object store that listed or read it late. A pointer the store keeps
/// wins, and nothing removes one, so a name it lacks was never moved in;
/// nothing writes to `from` any more, so what it holds is what an earlier
/// release last wrote. A sweep adopts before it fences, so it never
/// deletes what such a pointer names. Answers the names adopted.
///
/// # Errors
///
/// When the store or the object store fails, or a listed pointer is not
/// there.
pub async fn adopt<S: Store>(store: &S, from: &ObjectPointers) -> anyhow::Result<Vec<String>> {
    let missing = missed(store, from).await?;
    if missing.is_empty() {
        return Ok(Vec::new());
    }
    let found = read_listed(
        missing,
        SETTLE,
        |name| async move { from.read(&name).await },
    )
    .await?;
    let adopted = store.adopt_pointers(&found).await?;
    let names: Vec<String> = found.into_iter().map(|found| found.name).collect();
    tracing::warn!(
        adopted,
        ?names,
        "kept pointers the object store held from before the import that the service \
         did not have: an import missed them"
    );
    Ok(names)
}

/// The names of the pointers `from` holds from before the import that the
/// store has none of, which [`adopt`] would keep.
///
/// # Errors
///
/// When the store or the object store fails.
pub async fn missed<S: Store>(store: &S, from: &ObjectPointers) -> anyhow::Result<Vec<String>> {
    let kept: HashSet<String> = store.pointer_names().await?.into_iter().collect();
    Ok(from
        .names()
        .await?
        .into_iter()
        .filter(|name| !kept.contains(name))
        .collect())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use compute_fleet::OwnerEpoch;
    use object_store::memory::InMemory;
    use object_store::path::Path;

    use super::*;
    use crate::store::MemoryStore;

    fn stamp(epoch: u64, save: u64) -> Stamp {
        Stamp {
            epoch: OwnerEpoch(epoch),
            save,
        }
    }

    fn kept(pointer: &'static [u8]) -> Kept {
        Kept {
            owner: stamp(1, 1),
            pointer: Bytes::from_static(pointer),
            version: Version::Row(1),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_listed_pointer_read_as_not_there_is_read_again_and_never_left_out() {
        // A store catching up: the pointer reads as not there twice, then
        // is there.
        let reads = AtomicUsize::new(0);
        let found = read_listed(vec!["s-1".into()], SETTLE, |_| {
            let read = reads.fetch_add(1, Ordering::Relaxed);
            async move { Ok((read >= 2).then(|| kept(b"late"))) }
        })
        .await
        .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].pointer, b"late");
        assert_eq!(reads.load(Ordering::Relaxed), 3);

        // One that never turns up fails the whole read, once the settle
        // ran out, rather than leave it out.
        let started = tokio::time::Instant::now();
        let failed = read_listed(
            vec!["s-1".into(), "s-gone".into()],
            SETTLE,
            |name| async move { Ok((name == "s-1").then(|| kept(b"here"))) },
        )
        .await;
        let error = failed
            .expect_err("a listed pointer was left out")
            .to_string();
        assert!(error.contains("s-gone"), "{error}");
        assert!(started.elapsed() >= SETTLE);
    }

    #[tokio::test]
    async fn a_pointer_the_import_missed_is_adopted_and_a_kept_one_wins() {
        let from = ObjectPointers::new(Arc::new(InMemory::new()), Path::from("fleet"));
        for (name, pointer) in [("s-kept", &b"older"[..]), ("s-missed", b"missed")] {
            from.write(name, stamp(1, 1), Bytes::from_static(pointer), None)
                .await
                .unwrap()
                .expect("created");
        }
        let store = MemoryStore::new();
        let version = store
            .write_pointer("s-kept", stamp(5, 2), b"newer", None)
            .await
            .unwrap()
            .expect("created");

        assert_eq!(missed(&store, &from).await.unwrap(), vec!["s-missed"]);
        assert_eq!(adopt(&store, &from).await.unwrap(), vec!["s-missed"]);
        let adopted = store.pointer("s-missed").await.unwrap().expect("adopted");
        assert_eq!(
            (adopted.owner, adopted.pointer.as_slice()),
            (stamp(1, 1), &b"missed"[..])
        );
        assert_eq!(
            store.pointer("s-kept").await.unwrap(),
            Some(PointerRow {
                owner: stamp(5, 2),
                pointer: b"newer".to_vec(),
                version,
            })
        );
        assert!(
            adopt(&store, &from).await.unwrap().is_empty(),
            "adopted once"
        );
    }

    #[tokio::test]
    async fn the_fleets_clock_is_the_stores() {
        let pointers = Pointers::new(Arc::new(MemoryStore::new()));
        let now = u64::try_from(
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis(),
        )
        .unwrap();
        let fleet = pointers.now_ms().await.unwrap();
        assert!(fleet.abs_diff(now) < 5_000, "{fleet} {now}");
        // Read again within the window, the offset is reused.
        assert!(pointers.now_ms().await.unwrap() >= fleet);
    }

    /// An import on an object store still catching up can miss a pointer
    /// it lists only later. The replica adopts it within minutes of the
    /// move, so that sandbox wakes long before the next sweep would have
    /// adopted it.
    #[tokio::test(start_paused = true)]
    async fn a_pointer_an_import_missed_is_adopted_within_minutes() {
        let from = ObjectPointers::new(Arc::new(InMemory::new()), Path::from("fleet"));
        from.write("s-listed", stamp(1, 1), Bytes::from_static(b"one"), None)
            .await
            .unwrap()
            .expect("created");
        let store = Arc::new(MemoryStore::new());
        let pointers = Arc::new(Pointers::new(Arc::clone(&store)));
        let task = tokio::spawn(import(
            Arc::clone(&pointers),
            from.clone(),
            "memory://fleet".into(),
            Duration::from_secs(5),
            Arc::new(Metrics::default()),
        ));
        while store.pointers_imported().await.unwrap().is_none() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(pointers.read("s-listed").await.unwrap().is_some());
        // Only now does the object store show this one.
        from.write("s-late", stamp(1, 1), Bytes::from_static(b"late"), None)
            .await
            .unwrap()
            .expect("created");
        tokio::time::sleep(Duration::from_secs(121)).await;
        let adopted = pointers.read("s-late").await.unwrap().expect("adopted");
        assert_eq!(adopted.pointer, b"late");
        tokio::time::sleep(Duration::from_secs(3_600)).await;
        assert!(task.is_finished(), "the passes end within the hour");
    }
}
