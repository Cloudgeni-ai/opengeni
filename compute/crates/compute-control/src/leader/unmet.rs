//! What the leader reads of what found no room, which it sizes its host
//! group for on top of the spare ([`compute_fleet::Unmet`]), and what it
//! tells replicas of room coming, which a create that finds none waits
//! for ([`crate::store::Store::room_coming`]).

use std::time::Duration;

use compute_fleet::{GroupView, Unmet};

use super::Sizing;
use crate::service::now_ms;
use crate::store::Store;

/// How long the leader's word that room is coming holds at least: a
/// leader that stops sizing its group stops it within this.
const ROOM_COMING_FOR: Duration = Duration::from_secs(60);

/// `duration` in whole milliseconds.
fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Whether a group `seen` so, of at most `max_hosts` that take sandboxes,
/// brings room: it has members booting, or places left to grow into. A
/// stalled member keeps its place, as it does when the group grows.
fn room_coming(seen: &GroupView, max_hosts: u32) -> bool {
    seen.booting > 0
        || seen
            .hosts
            .saturating_add(seen.booting)
            .saturating_add(seen.stalled)
            < max_hosts
}

impl<S: Store> Sizing<S> {
    /// What found no room within the service's window, each sandbox once,
    /// and not placed since; none when it notes nothing or the store
    /// cannot tell, which sizes the group by its spare alone.
    pub(super) async fn unmet(&self) -> Unmet {
        let within = self.service.settings().unmet_within;
        if within.is_zero() {
            return Unmet::default();
        }
        let since = now_ms().saturating_sub(millis(within));
        self.service
            .store()
            .unmet(since)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "reading what found no room");
                Unmet::default()
            })
    }

    /// Tells replicas whether room is coming ([`room_coming`]). Said for
    /// some time ahead, `every` the group is sized, and said again halfway
    /// through; unsaid once it is not coming. Writes nothing while creates
    /// never wait.
    pub(super) async fn tell_room(&mut self, seen: &GroupView, max_hosts: u32, every: Duration) {
        if self.service.settings().create_wait.is_zero() {
            return;
        }
        let now = now_ms();
        let coming = room_coming(seen, max_hosts);
        let lasts = millis(ROOM_COMING_FOR.max(every.saturating_mul(6)));
        let until = if coming {
            if self
                .room
                .is_some_and(|until| until > now.saturating_add(lasts / 2))
            {
                return;
            }
            now.saturating_add(lasts)
        } else {
            // Unsaid once per leadership, in case another leader said it.
            if self.room.is_some_and(|until| until <= now) {
                return;
            }
            now
        };
        match self.service.store().set_room_coming(until).await {
            Ok(()) => self.room = Some(until),
            Err(error) => tracing::warn!(%error, "telling replicas whether room is coming"),
        }
    }
}

#[cfg(test)]
mod tests {
    use compute_fleet::GroupView;

    use super::room_coming;

    /// Room comes while hosts boot or the group may still grow; not once
    /// live and stalled members fill its maximum with none booting.
    #[test]
    fn room_comes_while_hosts_boot_or_places_are_left() {
        let seen = |hosts, booting, stalled| GroupView {
            hosts,
            booting,
            stalled,
            ..GroupView::default()
        };
        assert!(room_coming(&seen(4, 0, 0), 7));
        assert!(room_coming(&seen(4, 3, 0), 7));
        assert!(room_coming(&seen(4, 1, 2), 7));
        assert!(!room_coming(&seen(7, 0, 0), 7));
        assert!(!room_coming(&seen(4, 0, 3), 7));
    }
}
