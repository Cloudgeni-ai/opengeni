//! Growing a sandbox's disk where it is
//! ([ADR 49](../../../../docs/adr/0049-a-disk-grows-where-its-sandbox-runs.md)):
//! its owner lengthens it in place, while it runs or sleeps, and its row
//! takes the longer disk after. Nothing is handed off or ended, so a busy
//! sandbox filling its disk keeps running; an owner that cannot grow it
//! now (busy, short of disk, or from before this) is answered as such, and
//! the caller asks again later. One nobody owns takes the length at its
//! next wake, as a resize gives it.

use std::time::Duration;

use compute_fleet::{HostId, Outcome};
use compute_protocol::host::{ErrorCode, Id, MAX_DISK_MIB, Request};

use super::{Failure, Service, host_failure};
use crate::store::{SandboxRow, Store};

/// How long a host may take to lengthen a disk where it is: it books the
/// length, lengthens and syncs the disk's file, records it and tells the
/// VM.
const GROW_WAIT: Duration = Duration::from_secs(60);
/// How many times a growth reads its sandbox's row before it gives up on
/// one whose row changes each time.
const GROW_TRIES: usize = 3;

impl<S: Store> Service<S> {
    /// Makes a team's sandbox's disk at least `disk_mib` MiB long where it
    /// is, keeping everything in it running, and answers its row with the
    /// longer disk. A disk already that long is left as it is.
    ///
    /// Unlike a resize, nothing is handed off: an owner busy with it, as
    /// while it saves or wakes, is answered `busy`; one whose disk cannot
    /// take the longer disk now, `no_capacity`; and one from before this
    /// request, `unavailable`. Each is worth asking again later.
    pub async fn grow_disk(
        &self,
        team: &str,
        id: Id,
        disk_mib: u32,
    ) -> Result<SandboxRow, Failure> {
        if !(1..=MAX_DISK_MIB).contains(&disk_mib) {
            return Err(Failure::Invalid(format!(
                "disk_mib must be between 1 and {MAX_DISK_MIB}"
            )));
        }
        for _ in 0..GROW_TRIES {
            let mut row = self.get(team, id).await?;
            if row
                .spec
                .config
                .disk_mib
                .is_some_and(|asked| asked >= disk_mib)
            {
                return Ok(row);
            }
            let mut config = row.spec.config.clone();
            config.disk_mib = Some(disk_mib);
            config.validate().map_err(Failure::Invalid)?;
            let written = if let Some(host) = row.ownership.owner {
                // Written only while it is still the row read and its
                // owner is not given up on; otherwise read again.
                self.grow_in_place(&row, host, disk_mib).await?;
                row.spec.config = config;
                self.store.replace(&row).await?.done()
            } else {
                // As a resize does: taken anew, keeping its memory, so a
                // host given up on that still holds it drops its copy.
                row.ownership = row.ownership.retake(true).set;
                row.spec.config = config;
                self.store.respec(&row).await?
            };
            if written {
                tracing::info!(%id, disk_mib, "sandbox's disk grown where it is");
                return self.get(team, id).await;
            }
        }
        Err(Failure::Unavailable(
            "it changed each time its disk was grown; try again".into(),
        ))
    }

    /// Has `host`, the owner, make `row`'s sandbox's disk at least
    /// `disk_mib` MiB long where it is.
    async fn grow_in_place(
        &self,
        row: &SandboxRow,
        host: HostId,
        disk_mib: u32,
    ) -> Result<(), Failure> {
        let target = self
            .view
            .target(host)
            .ok_or_else(|| Failure::Unavailable(self.unreachable(host)))?;
        let request = Request::GrowDisk {
            id: row.id,
            disk_mib,
        };
        let answered = self
            .hosts
            .call(&target, Some(row.ownership.epoch), &request, GROW_WAIT)
            .await
            .map_err(|error| Failure::Unavailable(error.to_string()))?;
        if answered.outcome() == Outcome::Done {
            return Ok(());
        }
        Err(match answered.code() {
            // A host from before this request cannot read it.
            Some(ErrorCode::Invalid) => Failure::Unavailable(
                "its host cannot grow a disk where it runs until it is updated; try again later"
                    .into(),
            ),
            Some(ErrorCode::NotFound) => Failure::Unavailable(
                "its host may still be creating it; try again in a few seconds".into(),
            ),
            Some(ErrorCode::Stale) => {
                Failure::Unavailable("it changed meanwhile; try again".into())
            }
            _ => host_failure(&answered),
        })
    }
}
