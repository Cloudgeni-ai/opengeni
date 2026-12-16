use super::{MemoryStore, Result};

#[async_trait::async_trait]
impl crate::store::SlotClaims for MemoryStore {
    async fn claim_slot(&self, slot: u32, host: &str, _: &str) -> Result<bool> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let std::collections::hash_map::Entry::Vacant(entry) = slots.entry(slot) {
            entry.insert(host.into());
            return Ok(true);
        }
        Ok(false)
    }
    async fn release_slot(&self, slot: u32, host: &str) -> Result<()> {
        self.slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, value| *key != slot || value != host);
        Ok(())
    }
}
