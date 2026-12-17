//! Host capacity and renewal evidence captured together for autoscaling.
use super::{GroupHost, HashMap, HostState, Instant, View};

impl super::Inner {
    /// An advancing counter proves a renewal, but a delayed response must
    /// not extend its lifetime. Only shrink uses this conservative clock.
    pub(super) fn note_renewal(&mut self, row: &super::HostRow, started: Instant) {
        if !row.renewed_capacity
            || self
                .hosts
                .get(&row.id)
                .is_none_or(|h| h.target.epoch != row.epoch)
        {
            self.renewed.remove(&row.id);
        } else if let Some(&(previous, _)) = self.heard.get(&row.id) {
            match row.renewals.cmp(&previous) {
                std::cmp::Ordering::Greater => {
                    self.renewed.insert(row.id, started);
                }
                std::cmp::Ordering::Less => {
                    self.renewed.remove(&row.id);
                }
                std::cmp::Ordering::Equal => {}
            }
        }
    }
}

impl View {
    /// The hosts whose names `member` accepts and that the service counts
    /// on (not given up on), by name, from one read: what a host group's
    /// members are counted against for autoscaling. A name has one host.
    #[must_use]
    pub fn group(&self, member: impl Fn(&str) -> bool) -> HashMap<String, GroupHost> {
        self.group_snapshot(member).0
    }

    /// Keep stale rows for growth and take-back, but expire shrink evidence
    /// with the oldest renewal or read, from the very same locked snapshot.
    pub(crate) fn group_snapshot(
        &self,
        member: impl Fn(&str) -> bool,
    ) -> (HashMap<String, GroupHost>, Option<Instant>) {
        let inner = self.read();
        let mut oldest = inner.read_at;
        let hosts = inner
            .hosts
            .values()
            .filter(|known| known.state != HostState::Lost && member(&known.target.name))
            .map(|known| {
                oldest = oldest.min(inner.renewed.get(&known.target.host).copied());
                let host = GroupHost {
                    draining: known.state == HostState::Draining,
                    memory_mib: known.info.memory_mib,
                    free_memory_mib: known
                        .capacity
                        .memory_free_mib
                        .saturating_add(known.capacity.memory_reclaimable_mib),
                    unreclaimed_free_mib: known.capacity.memory_free_mib,
                    sandboxes: known.capacity.sandboxes,
                    awake: known.capacity.awake,
                    leader_drained_ms: known.leader_drained_ms,
                    taken_back_ms: known.taken_back_ms,
                    keeps_memory: known.info.keeps_memory,
                    cpu_millis: known.capacity.cpu_millis,
                    free_cpu_millis: known.capacity.cpu_free_millis,
                    registered_cpu_millis: known.info.cpu_millis,
                };
                (known.target.name.clone(), host)
            })
            .collect();
        (
            hosts,
            oldest.and_then(|at| at.checked_add(self.silent_after)),
        )
    }
}
