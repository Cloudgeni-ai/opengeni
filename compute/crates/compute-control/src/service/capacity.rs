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
    pub(super) async fn signal_capacity(&self, id: Id, demand: &Demand) -> Result<(), Failure> {
        let Some((group, memory)) = &self.settings.capacity_group else {
            return Ok(());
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
        // Ordinary placement, including larger fixed hosts, was tried
        // first. Never buy additional VMs of a shape that cannot fit.
        let need = self
            .view
            .capacity_need(prefix, *memory, demand)
            .ok_or(Failure::NoCapacity)?;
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
                return Ok(());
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
        Ok(())
    }

    pub(super) async fn clear_capacity(&self, id: Id) {
        if self.settings.capacity_wait.is_some()
            && self.signalled.0.lock().unwrap().last.remove(&id).is_some()
        {
            // A lost cleanup expires; don't fail a placement already made.
            if let Err(error) = self.store.request_capacity(&id.to_string(), None).await {
                tracing::warn!(%error,"letting placement demand expire");
            }
        }
    }
}
