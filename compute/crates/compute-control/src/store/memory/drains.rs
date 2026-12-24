//! The drains of a [`MemoryStore`]'s hosts, one of each at a time, and
//! what its hosts' rows say of being drained.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use compute_fleet::{HostId, HostState};

use super::MemoryStore;

/// The hosts a drain runs of now.
#[derive(Clone, Debug, Default)]
pub(super) struct Drains(Arc<Mutex<HashSet<HostId>>>);

/// The one drain of a host, over when dropped.
#[derive(Debug)]
pub struct MemoryDrain {
    drains: Drains,
    host: HostId,
}

impl Drains {
    /// The drain of `host` that runs from now; `None` while another does.
    pub(super) fn start(&self, host: HostId) -> Option<MemoryDrain> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(host)
            .then(|| MemoryDrain {
                drains: self.clone(),
                host,
            })
    }
}

impl Drop for MemoryDrain {
    fn drop(&mut self) {
        self.drains
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.host);
    }
}

impl MemoryStore {
    pub(super) fn set_state_now(&self, host: HostId, from: HostState, to: HostState) -> bool {
        self.set_state_marked(host, from, to, None)
    }

    /// Moves a host as [`Store::set_state`](crate::store::Store::set_state) does, leaving the take-back
    /// mark at `taken_back_ms` if given, and none otherwise.
    pub(super) fn set_state_marked(
        &self,
        host: HostId,
        from: HostState,
        to: HostState,
        taken_back_ms: Option<u64>,
    ) -> bool {
        let mut inner = self.lock();
        if to == HostState::Live && inner.deleting(host) {
            return false;
        }
        let changed = inner.changes + 1;
        let Some(entry) = inner.hosts.get_mut(&host) else {
            return false;
        };
        let undrained_while_lost = entry.row.state == HostState::Lost
            && entry.drained
            && from == HostState::Draining
            && to == HostState::Live;
        let marked_apart = entry.row.state == to
            && (entry.drained != (to == HostState::Draining)
                || entry.row.leader_drained_ms.is_some()
                || entry.row.taken_back_ms.is_some() != taken_back_ms.is_some());
        if entry.row.state != from && !undrained_while_lost && !marked_apart {
            return false;
        }
        if !undrained_while_lost {
            entry.row.state = to;
        }
        entry.drained = to == HostState::Draining;
        entry.row.leader_drained_ms = None;
        entry.row.taken_back_ms = taken_back_ms;
        entry.row.changed = changed;
        inner.changes = changed;
        true
    }

    pub(super) fn drain_to_remove_now(&self, host: HostId, at_ms: u64) -> bool {
        let mut inner = self.lock();
        let changed = inner.changes + 1;
        let Some(entry) = inner.hosts.get_mut(&host) else {
            return false;
        };
        match entry.row.state {
            HostState::Live => {}
            HostState::Draining => return entry.row.leader_drained_ms.is_some(),
            HostState::Lost => return false,
        }
        entry.row.state = HostState::Draining;
        entry.drained = true;
        entry.row.leader_drained_ms = Some(at_ms);
        entry.row.taken_back_ms = None;
        entry.row.changed = changed;
        inner.changes = changed;
        true
    }
}
