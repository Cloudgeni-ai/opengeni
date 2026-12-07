//! What found no room, and until when room is coming, in memory (see
//! [`crate::store::Store::want`]).

use compute_fleet::Unmet;

use super::Inner;
use crate::store::Want;

impl Inner {
    pub(super) fn want(&mut self, want: &Want) {
        if self
            .wants
            .get(&want.id)
            .is_none_or(|noted| noted.at_ms <= want.at_ms)
        {
            self.wants.insert(want.id, *want);
        }
    }

    pub(super) fn unmet(&mut self, since_ms: u64) -> Unmet {
        self.wants.retain(|_, want| want.at_ms >= since_ms);
        self.wants
            .values()
            .filter(|want| {
                let row = self.sandboxes.get(&want.id);
                match want.epoch {
                    None => row.is_none(),
                    Some(epoch) => row.is_some_and(|row| {
                        row.ownership.owner.is_none() || row.ownership.epoch == epoch
                    }),
                }
            })
            .fold(Unmet::default(), |unmet, want| Unmet {
                sandboxes: unmet.sandboxes + 1,
                memory_mib: unmet.memory_mib.saturating_add(want.memory_mib),
                cpu_millis: unmet.cpu_millis.saturating_add(want.cpu_millis),
            })
    }
}
