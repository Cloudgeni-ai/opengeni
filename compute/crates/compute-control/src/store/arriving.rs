//! Places kept on hosts for sandboxes on their way there
//! ([ADR 51](../../../../docs/adr/0051-a-sandbox-leaves-a-draining-host-at-a-wake.md)).
//!
//! A sandbox that leaves a draining host cannot go back to it, so its place
//! on another is kept before it is handed off. The place is in that host's
//! row, so it is granted under the row's lock against what the host last
//! reported and every place kept already, whichever replica asks, and each
//! replica's view reads it with the row and counts it as taken. A host does
//! not know of the places kept on it: a wake of a sandbox it holds may
//! still use the room.

use compute_fleet::{Capacity, Demand, HostState, Resources};
use compute_protocol::host::Id;
use serde::{Deserialize, Serialize};

use super::HostRow;

/// A place on a host for a sandbox on its way there.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Arriving {
    pub sandbox: Id,
    pub memory_mib: u64,
    pub cpu_millis: u64,
    pub disk_mib: u64,
    /// Until when it is kept, by the service's clock in milliseconds.
    pub until_ms: u64,
}

/// Counts `arriving` as taken from what a host reported.
pub(crate) fn take(capacity: &mut Capacity, arriving: &[Arriving], now_ms: u64) {
    for place in arriving.iter().filter(|place| place.until_ms > now_ms) {
        let from_free = place.memory_mib.min(capacity.free_memory_mib);
        capacity.free_memory_mib -= from_free;
        capacity.reclaimable_memory_mib = capacity
            .reclaimable_memory_mib
            .saturating_sub(place.memory_mib - from_free);
        capacity.free_cpu_millis = capacity.free_cpu_millis.saturating_sub(place.cpu_millis);
        // Kept only in what is free, but the host may have used that since:
        // the sandbox then ends checkpoints there, as any wake does.
        let from_free = place.disk_mib.min(capacity.free_disk_mib);
        capacity.free_disk_mib -= from_free;
        capacity.checkpoint_disk_mib = capacity
            .checkpoint_disk_mib
            .saturating_sub(place.disk_mib - from_free);
    }
}

impl HostRow {
    /// Keeps a place for `place.sandbox`, which needs `demand`, if the host
    /// takes sandboxes and has room by its last report beside the places it
    /// keeps already. One it has a place for keeps it, for longer each
    /// time, also when asked for no longer: who asked last is told the
    /// latest end ([`Self::give_up_place`]). Says whether it has one now.
    pub(super) fn keep(&mut self, demand: &Demand, place: Arriving, now_ms: u64) -> bool {
        self.arriving.retain(|kept| kept.until_ms > now_ms);
        if self.state != HostState::Live {
            return false;
        }
        if let Some(kept) = (self.arriving.iter_mut()).find(|kept| kept.sandbox == place.sandbox) {
            kept.until_ms = place.until_ms.max(kept.until_ms.saturating_add(1));
            return true;
        }
        let need = demand.resources_on(self.info.profile == "nested");
        let mut left = crate::view::capacity(&self.info, &self.capacity);
        take(&mut left, &self.arriving, now_ms);
        let free = Resources {
            memory_mib: left
                .free_memory_mib
                .saturating_add(left.reclaimable_memory_mib),
            cpu_millis: left.free_cpu_millis,
            disk_mib: left.free_disk_mib,
        };
        if !free.fits(need) {
            return false;
        }
        self.arriving.push(Arriving {
            memory_mib: need.memory_mib,
            cpu_millis: need.cpu_millis,
            disk_mib: need.disk_mib,
            ..place
        });
        true
    }

    /// Gives up the place of `sandbox`, unless it is kept past `until_ms`:
    /// another wake prolonged it then. Says whether that changed anything.
    pub(super) fn give_up_place(&mut self, sandbox: Id, until_ms: u64) -> bool {
        let before = self.arriving.len();
        self.arriving
            .retain(|kept| kept.sandbox != sandbox || kept.until_ms > until_ms);
        self.arriving.len() != before
    }

    /// Keeps the place of `sandbox` until `until_ms` at most. Says whether
    /// that changed anything.
    pub(super) fn end_place(&mut self, sandbox: Id, until_ms: u64) -> bool {
        let mut changed = false;
        for kept in &mut self.arriving {
            if kept.sandbox == sandbox && kept.until_ms > until_ms {
                kept.until_ms = until_ms;
                changed = true;
            }
        }
        changed
    }
}
