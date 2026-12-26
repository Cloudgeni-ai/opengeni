use compute_fleet::{Demand, HostId};
use compute_protocol::host::Id;

use crate::store::{Arriving, CapacityNeed, HostRow, SandboxRow, Write, combined_floor};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::time::Instant;

type Signals = HashMap<String, (CapacityNeed, Instant)>;
#[derive(Clone, Default, Debug)]
pub(super) struct Pending(Arc<Mutex<Signals>>);

impl Pending {
    pub(super) fn update(&self, key: &str, need: Option<CapacityNeed>) {
        let mut waiting = self.0.lock().unwrap();
        if let Some(need) = need {
            waiting.insert(key.to_owned(), (need, Instant::now()));
        } else {
            waiting.remove(key);
        }
    }
    pub(super) fn floor(&self) -> u32 {
        let mut waiting = self.0.lock().unwrap();
        waiting.retain(|_, (_, at)| at.elapsed().as_secs() < 30);
        let mut counts = HashMap::new();
        for (need, _) in waiting.values() {
            *counts.entry(*need).or_insert(0u64) += 1;
        }
        combined_floor(counts)
    }
}

impl crate::store::PlacementStore for super::MemoryStore {
    fn request_capacity(
        &self,
        key: &str,
        need: Option<CapacityNeed>,
    ) -> impl Future<Output = super::Result<()>> {
        self.capacity.update(key, need);
        std::future::ready(Ok(()))
    }
    fn capacity_floor(&self) -> impl Future<Output = super::Result<u32>> {
        std::future::ready(Ok(self.capacity.floor()))
    }
    fn insert_creating(
        &self,
        row: &SandboxRow,
    ) -> impl Future<Output = super::Result<Option<Write>>> {
        let mut inner = self.lock();
        let Some(record) = inner.lifecycles.get(&row.id) else {
            return std::future::ready(Ok(None));
        };
        if record.team != row.team || record.record.state != crate::e2b::lifecycle::State::Creating
        {
            return std::future::ready(Ok(None));
        }
        std::future::ready(Ok(Some(inner.insert(row))))
    }
    fn keep_place(
        &self,
        host: HostId,
        demand: &Demand,
        place: Arriving,
        now_ms: u64,
    ) -> impl Future<Output = super::Result<Option<HostRow>>> {
        let mut inner = self.lock();
        let changed = inner.changes + 1;
        let kept = inner.hosts.get_mut(&host).and_then(|host| {
            host.row.keep(demand, place, now_ms).then(|| {
                host.row.changed = changed;
                host.row.clone()
            })
        });
        if kept.is_some() {
            inner.changes = changed;
        }
        std::future::ready(Ok(kept))
    }
    fn give_up_place(&self, sandbox: Id, until_ms: u64) -> impl Future<Output = super::Result<()>> {
        self.change_places(|row| row.give_up_place(sandbox, until_ms));
        std::future::ready(Ok(()))
    }
    fn end_place(&self, sandbox: Id, until_ms: u64) -> impl Future<Output = super::Result<()>> {
        self.change_places(|row| row.end_place(sandbox, until_ms));
        std::future::ready(Ok(()))
    }
}

impl super::MemoryStore {
    /// Changes, as `change` does, each host it says it changed.
    fn change_places(&self, change: impl Fn(&mut HostRow) -> bool) {
        let mut inner = self.lock();
        let inner = &mut *inner;
        for host in inner.hosts.values_mut() {
            if change(&mut host.row) {
                inner.changes += 1;
                host.row.changed = inner.changes;
            }
        }
    }
}
