//! The drains of a [`MemoryStore`](super::MemoryStore)'s hosts, one of
//! each at a time.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};

use compute_fleet::HostId;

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
