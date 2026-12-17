use super::{MemoryStore, Result};

#[derive(Debug)]
pub(super) struct Claim {
    host: String,
    action: String,
    operation: Option<String>,
}
impl Claim {
    fn deleting(&self) -> bool {
        matches!(self.action.as_str(), "delete" | "delete_accepted")
    }
}

impl super::Inner {
    pub(super) fn deleting(&self, host: compute_fleet::HostId) -> bool {
        self.slots
            .values()
            .any(|c| c.deleting() && self.by_name.get(&c.host) == Some(&host))
    }
}

#[async_trait::async_trait]
impl crate::store::SlotClaims for MemoryStore {
    async fn claim_slot(&self, slot: &str, host: &str, action: &str) -> Result<bool> {
        let mut inner = self.lock();
        if action == "delete" {
            let Some(id) = inner.by_name.get(host) else {
                return Ok(false);
            };
            if inner.hosts[id].row.state != compute_fleet::HostState::Draining
                || inner
                    .sandboxes
                    .values()
                    .any(|s| s.ownership.owner == Some(*id))
            {
                return Ok(false);
            }
        }
        // Only a legacy non-destructive enrollment can be superseded.
        if action != "runCommand"
            && inner
                .slots
                .get(slot)
                .is_some_and(|c| c.action == "runCommand")
        {
            inner.slots.remove(slot);
        }
        if let std::collections::hash_map::Entry::Vacant(entry) = inner.slots.entry(slot.to_owned())
        {
            entry.insert(Claim {
                host: host.into(),
                action: action.into(),
                operation: None,
            });
            return Ok(true);
        }
        Ok(false)
    }
    async fn accept_delete(&self, slot: &str, host: &str, operation: Option<&str>) -> Result<()> {
        if let Some(claim) = self.lock().slots.get_mut(slot)
            && claim.host == host
            && claim.action == "delete"
        {
            claim.action = "delete_accepted".into();
            claim.operation = operation.map(str::to_owned);
        }
        Ok(())
    }
    async fn failed_delete(&self, host: &str, operation: &str) -> Result<()> {
        self.lock()
            .slots
            .retain(|_, claim| claim.host != host || claim.operation.as_deref() != Some(operation));
        Ok(())
    }
    async fn deletions(&self) -> Result<Vec<crate::store::Deletion>> {
        Ok(self
            .lock()
            .slots
            .values()
            .filter(|claim| claim.deleting())
            .map(|claim| crate::store::Deletion {
                host: claim.host.clone(),
                accepted: claim.action == "delete_accepted",
                operation: claim.operation.clone(),
            })
            .collect())
    }
    async fn release_slot(&self, slot: &str, host: &str) -> Result<()> {
        self.lock()
            .slots
            .retain(|key, value| key != slot || value.host != host);
        Ok(())
    }
}
