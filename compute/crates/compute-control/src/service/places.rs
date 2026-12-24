//! Places kept for sandboxes that leave a draining host
//! ([`crate::store::PlacementStore::keep_place`]).
//!
//! A place is its sandbox's, not one wake's. Each wake of the sandbox keeps
//! it for longer, and a wake that ends without the sandbox running, as when
//! it fails or its caller goes away, leaves it be: another wake may rely on
//! it, or the sandbox may have left the draining host, which cannot take it
//! back. If nobody wakes it again, the place lapses.

use std::collections::HashSet;
use std::time::Duration;

use compute_fleet::{Demand, HostId};
use compute_protocol::host::Id;

use super::{Service, now_ms};
use crate::store::{Arriving, Result, SandboxRow, Store};

/// How long a place is kept past the time a wake may take
/// ([`super::Settings::wake_within`]): what a caller told that its sandbox
/// is being moved has to come back in.
const COMES_BACK_WITHIN: Duration = Duration::from_secs(120);
/// How long a place is still kept for a sandbox once it runs there: by
/// then its host's reports count it.
const PLACE_KEPT_AFTER: Duration = Duration::from_secs(3);

/// `wait` from now, by the service's clock in milliseconds.
fn after(wait: Duration) -> u64 {
    now_ms().saturating_add(u64::try_from(wait.as_millis()).unwrap_or(u64::MAX))
}

impl<S: Store> Service<S> {
    /// Has a host other than `from` keep a place for `row`'s sandbox, or
    /// keep the one it has for longer: until when, or `None` if no host has
    /// room for it now.
    pub(super) async fn keep_place(&self, row: &SandboxRow, from: HostId) -> Option<u64> {
        let demand = self.placing(row);
        let mut exclude = HashSet::from([from]);
        loop {
            let host = self
                .view
                .kept(row.id)
                .filter(|host| !exclude.contains(host))
                .or_else(|| self.view.fitting(&demand, &row.spec.config.reach, &exclude))?;
            match self.keep_place_on(host, row, &demand).await {
                Ok(Some(until_ms)) => return Some(until_ms),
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

    /// Has the place kept for `row`'s sandbox, which nobody owns, if any,
    /// kept for longer: this wake relies on it. Once is enough for a wake:
    /// not if it `kept` one already.
    pub(super) async fn prolong_place(&self, row: &SandboxRow, kept: &mut bool) {
        if std::mem::replace(kept, true) {
            return;
        }
        let Some(host) = self.view.kept(row.id) else {
            return;
        };
        if let Err(error) = self.keep_place_on(host, row, &self.placing(row)).await {
            tracing::warn!(%error, sandbox = %row.id, "a kept place was not prolonged");
        }
    }

    async fn keep_place_on(
        &self,
        host: HostId,
        row: &SandboxRow,
        demand: &Demand,
    ) -> Result<Option<u64>> {
        let place = Arriving {
            sandbox: row.id,
            memory_mib: 0,
            cpu_millis: 0,
            disk_mib: 0,
            until_ms: after(self.settings.wake_within + COMES_BACK_WITHIN),
        };
        let kept = self.store.keep_place(host, demand, place, now_ms()).await?;
        Ok(kept.and_then(|kept| {
            let until_ms = (kept.arriving.iter())
                .find(|place| place.sandbox == row.id)
                .map(|place| place.until_ms);
            self.view.apply(&[kept]);
            until_ms
        }))
    }

    /// Sandbox `id` stays where it is: gives up the place that a wake was
    /// told is kept until `until_ms`, unless another wake prolonged it
    /// since.
    pub(super) async fn give_up_place(&self, id: Id, until_ms: u64) {
        if let Err(error) = self.store.give_up_place(id, until_ms).await {
            tracing::warn!(%error, sandbox = %id, "letting a kept place lapse");
        }
    }

    /// Sandbox `id` runs: a place kept for it, if any, is not needed much
    /// longer.
    pub(super) async fn arrived(&self, id: Id) {
        if self.view.kept(id).is_none() {
            return;
        }
        if let Err(error) = self.store.end_place(id, after(PLACE_KEPT_AFTER)).await {
            tracing::warn!(%error, sandbox = %id, "letting a kept place lapse");
        }
    }
}
