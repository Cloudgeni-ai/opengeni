use super::{MemoryStore, Result};

#[derive(Debug)]
pub(super) struct Claim {
    host: String,
    action: String,
}

#[async_trait::async_trait]
impl crate::store::SlotClaims for MemoryStore {
    async fn claim_slot(&self, slot: u32, host: &str, action: &str) -> Result<bool> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let std::collections::hash_map::Entry::Vacant(entry) = slots.entry(slot) {
            entry.insert(Claim {
                host: host.into(),
                action: action.into(),
            });
            return Ok(true);
        }
        Ok(false)
    }
    async fn accept_delete(&self, slot: u32, host: &str) -> Result<()> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(claim) = slots.get_mut(&slot)
            && claim.host == host
            && claim.action == "delete"
        {
            claim.action = "delete_accepted".into();
        }
        Ok(())
    }
    async fn accepted_deletes(&self) -> Result<Vec<String>> {
        Ok(self
            .slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .filter(|claim| claim.action == "delete_accepted")
            .map(|claim| claim.host.clone())
            .collect())
    }
    async fn release_slot(&self, slot: u32, host: &str) -> Result<()> {
        self.slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, value| *key != slot || value.host != host);
        Ok(())
    }
}
