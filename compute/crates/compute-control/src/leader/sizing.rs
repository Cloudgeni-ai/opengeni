//! Inputs and effects shared by ordinary sizing and the pre-drain recheck.
use super::{
    BTreeSet, GroupSeen, GroupView, Instant, ScalePolicy, Scaling, Sizing, Store, grown_size,
};

impl Scaling {
    pub(super) fn effective_policy(&self) -> ScalePolicy {
        let mut policy = self.policy;
        if let Some(hours) = &self.working_hours {
            policy.min_hosts = hours.minimum(chrono::Utc::now(), policy.min_hosts);
        }
        policy
    }

    pub(super) async fn requested<S: Store>(&self, sizing: &Sizing<S>) -> anyhow::Result<u32> {
        Ok(if self.policy.min_hosts == 0 {
            sizing.service.store().capacity_floor().await?
        } else {
            0
        })
    }

    pub(super) async fn grow(
        &self,
        target: u32,
        seen: &GroupView,
        requested: u32,
        draining: u32,
    ) -> anyhow::Result<()> {
        let to = grown_size(target, seen, requested, self.policy.max_hosts, draining);
        // A removal finishing beside this look leaves the target it read one
        // too high; the next look grows by the rest.
        if to > target {
            tracing::info!(
                from = target,
                to,
                draining = seen.draining,
                draining_allowance = draining,
                stalled = seen.stalled,
                free_mib = seen.free_memory_mib,
                "growing the host group"
            );
            self.group.resize(to).await?;
        }
        Ok(())
    }
}

impl<S> Sizing<S> {
    pub(super) fn report(
        &self,
        scaling: &Scaling,
        target: u32,
        seen: GroupView,
        leaving: BTreeSet<String>,
    ) -> GroupSeen {
        GroupSeen {
            view: seen,
            size: target,
            max: scaling.policy.max_hosts,
            shrink: scaling
                .shrinking
                .is_some()
                .then(|| self.shrinker.seen(Instant::now())),
            leaving,
            every: scaling.every,
        }
    }
}
