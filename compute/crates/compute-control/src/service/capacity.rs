//! Only outstanding placement misses contribute. A sandbox's ID is stable
//! across wake retries, replicas and repeated idempotent create requests.
use super::{Demand, Failure, Id, Service, Store};
use crate::store::CapacityNeed;
use std::{collections::HashMap, sync::Mutex};
use tokio::time::Instant;

#[derive(Default, Debug)]
pub(super) struct Signals(Mutex<Recent>);

#[derive(Default, Debug)]
struct Recent {
    last: HashMap<Id, (CapacityNeed, Instant)>,
    swept: Option<Instant>,
}

impl<S: Store> Service<S> {
    /// Only the configured new VM shape can justify buying capacity. Check
    /// locally: waiting for a fixed owner must not depend on a cloud API.
    pub(super) fn capacity_for(
        &self,
        demand: &Demand,
    ) -> Option<(&dyn crate::group::HostGroup, CapacityNeed)> {
        let (group, host_mib) = self.settings.capacity_group.as_ref()?;
        let memory_mib = demand.memory_on(self.settings.scale_huge_pages).max(1);
        (memory_mib <= *host_mib).then_some((
            group.as_ref(),
            CapacityNeed {
                base: 0,
                host_mib: *host_mib,
                memory_mib,
            },
        ))
    }

    /// False means another group member cannot help. A wake can still
    /// wait for its owner or a larger fixed host; a new create can fail fast.
    pub(super) async fn signal_capacity(&self, id: Id, demand: &Demand) -> Result<bool, Failure> {
        let Some((group, mut need)) = self.capacity_for(demand) else {
            return Ok(false);
        };
        let prefix = self
            .group_prefix
            .get_or_try_init(|| async {
                group
                    .describe()
                    .await
                    .map(|g| format!("{}-", g.base_instance_name))
                    .map_err(|e| {
                        Failure::Unavailable(format!("cannot identify the elastic group: {e}"))
                    })
            })
            .await?;
        need.base = self.view.capacity_base(prefix);
        {
            let mut recent = self.signalled.0.lock().unwrap();
            if recent.swept.is_none_or(|t| t.elapsed().as_secs() >= 30) {
                recent.last.retain(|_, (_, t)| t.elapsed().as_secs() < 30);
                recent.swept = Some(Instant::now());
            }
            if recent
                .last
                .get(&id)
                .is_some_and(|(previous, at)| *previous == need && at.elapsed().as_secs() < 10)
            {
                return Ok(true);
            }
        }
        self.store
            .request_capacity(&id.to_string(), Some(need))
            .await?;
        self.signalled
            .0
            .lock()
            .unwrap()
            .last
            .insert(id, (need, Instant::now()));
        Ok(true)
    }

    pub(super) async fn clear_capacity(&self, id: Id, deadline: Instant) {
        if self.settings.capacity_wait.is_some()
            && self.signalled.0.lock().unwrap().last.remove(&id).is_some()
        {
            // A lost cleanup expires; don't fail a placement already made.
            match tokio::time::timeout_at(
                deadline,
                self.store.request_capacity(&id.to_string(), None),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::warn!(%error,"letting placement demand expire"),
                Err(_) => tracing::warn!("placement deadline reached; letting demand expire"),
            }
        }
    }
}
