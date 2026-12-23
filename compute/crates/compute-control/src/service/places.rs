//! Places kept for sandboxes that leave a draining host
//! ([`crate::store::PlacementStore::keep_place`]), and given up again.
//!
//! A wake keeps the place it had kept until it ends. One that ends without
//! its sandbox running gives it up, whether it failed, ran out of time or
//! its caller went away, so that another sandbox can have it: the next wake
//! of this one keeps a place of its own.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use compute_fleet::HostId;
use compute_protocol::host::Id;

use super::moves::LEAVING_WAIT;
use super::{Service, now_ms};
use crate::store::{Arriving, SandboxRow, Store};

/// How long a place is still kept for a sandbox once it runs there: by
/// then its host's reports count it.
const PLACE_KEPT_AFTER: Duration = Duration::from_secs(3);

/// A place one wake had kept for its sandbox, given up when dropped.
#[derive(Debug)]
pub(super) struct Kept<S: Store> {
    store: Arc<S>,
    sandbox: Id,
    /// Which wake asked for it: a place another asked for since is not
    /// given up. `None` once there is nothing to give up.
    by: Option<u64>,
}

impl<S: Store> Kept<S> {
    /// Gives it up now.
    pub(super) async fn give_up(mut self) {
        if let Some(by) = self.by {
            give_up(&*self.store, self.sandbox, by).await;
            self.by = None;
        }
    }

    /// Nothing is left to give up: another wake's now, never kept, or ending
    /// by itself soon.
    fn settled(mut self) {
        self.by = None;
    }
}

impl<S: Store> Drop for Kept<S> {
    fn drop(&mut self) {
        // With the service stopping, it lapses.
        if let Some(by) = self.by.take()
            && let Ok(runtime) = tokio::runtime::Handle::try_current()
        {
            let (store, sandbox) = (Arc::clone(&self.store), self.sandbox);
            runtime.spawn(async move { give_up(&*store, sandbox, by).await });
        }
    }
}

async fn give_up<S: Store>(store: &S, sandbox: Id, by: u64) {
    if let Err(error) = store.give_up_place(sandbox, by).await {
        tracing::warn!(%error, %sandbox, "letting a kept place lapse");
    }
}

impl<S: Store> Service<S> {
    /// Has a host other than `from` keep a place for `row`'s sandbox, or
    /// keep the one it has for longer, which then is this wake's rather
    /// than `had`: `None` if no host has room for it now.
    pub(super) async fn keep_place(
        &self,
        row: &SandboxRow,
        from: HostId,
        had: Option<Kept<S>>,
    ) -> Option<Kept<S>> {
        let demand = self.placing(row);
        let mut exclude = HashSet::from([from]);
        let mut by = [0; 8];
        getrandom::fill(&mut by).ok()?;
        let by = u64::from_le_bytes(by);
        // From before it is asked for, so that it is given up too when the
        // wake ends before the store has answered.
        let place = Kept {
            store: Arc::clone(&self.store),
            sandbox: row.id,
            by: Some(by),
        };
        loop {
            let kept_already = self.view.kept(row.id);
            let Some(host) = kept_already
                .filter(|host| !exclude.contains(host))
                .or_else(|| self.view.fitting(&demand, &row.spec.config.reach, &exclude))
            else {
                place.settled();
                return None;
            };
            let now_ms = now_ms();
            let kept_for = u64::try_from(LEAVING_WAIT.as_millis()).unwrap_or(u64::MAX);
            let arriving = Arriving {
                sandbox: row.id,
                memory_mib: 0,
                cpu_millis: 0,
                disk_mib: 0,
                until_ms: now_ms.saturating_add(kept_for),
                by,
            };
            let kept = self.store.keep_place(host, &demand, arriving, now_ms).await;
            match kept {
                Ok(Some(kept)) => {
                    self.view.apply(&[kept]);
                    if let Some(had) = had {
                        had.settled();
                    }
                    return Some(place);
                }
                // Taken since this replica last read: another, then.
                Ok(None) => {
                    exclude.insert(host);
                }
                Err(error) => {
                    tracing::warn!(%error, sandbox = %row.id, "keeping a place failed");
                    return None;
                }
            }
        }
    }

    /// Sandbox `id` runs: a place kept for it, by this wake or another, is
    /// not needed much longer.
    pub(super) async fn arrived(&self, id: Id, place: Option<Kept<S>>) {
        if self.view.kept(id).is_none() {
            return;
        }
        let after = u64::try_from(PLACE_KEPT_AFTER.as_millis()).unwrap_or(u64::MAX);
        let until_ms = now_ms().saturating_add(after);
        match self.store.end_place(id, until_ms).await {
            Ok(()) => {
                if let Some(place) = place {
                    place.settled();
                }
            }
            Err(error) => tracing::warn!(%error, sandbox = %id, "a kept place was not ended"),
        }
    }
}
