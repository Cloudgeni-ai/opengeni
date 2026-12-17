//! Host capacity and renewal evidence captured together for autoscaling.
use super::{GroupHost, HashMap, HostState, Instant, View};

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
