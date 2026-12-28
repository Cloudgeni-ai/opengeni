//! Draining and undraining a host in Postgres, noting the leader's drain
//! to remove it (see [`crate::store::Store::set_state`] and
//! [`crate::store::Store::drain_to_remove`]), and its taking a host back as
//! too slow to drain ([`crate::store::Store::take_back_slow`]).
//!
//! Both marks live in the columns of schema version 12: `drained_by` is
//! `leader` with `drained_at` when its drain began while the leader drains
//! the host, and `taken_back` with `drained_at` when it took the host back
//! once undrained that way. Any other drain or undrain clears them. A
//! build from before the take-back mark reads `drained_by` only for a
//! draining host, so it never sees it.

use compute_fleet::{HostId, HostState};

use super::hosts::state_name;
use super::{PostgresStore, big, database};
use crate::store::Result;

/// `drained_by` of a host the leader took back as too slow to drain, as
/// `HOST_COLUMNS` reads it.
const TAKEN_BACK: &str = "taken_back";

impl PostgresStore {
    pub(super) async fn set_state_now(
        &self,
        host: HostId,
        from: HostState,
        to: HostState,
    ) -> Result<bool> {
        self.set_state_marked(host, from, to, None).await
    }

    pub(super) async fn take_back_slow_now(&self, host: HostId, at_ms: u64) -> Result<bool> {
        self.set_state_marked(host, HostState::Draining, HostState::Live, Some(at_ms))
            .await
    }

    /// Moves a host as [`crate::store::Store::set_state`] does, leaving
    /// the take-back mark at `taken_back_ms` if given, and no mark
    /// otherwise.
    async fn set_state_marked(
        &self,
        host: HostId,
        from: HostState,
        to: HostState,
        taken_back_ms: Option<u64>,
    ) -> Result<bool> {
        let by = taken_back_ms.map(|_| TAKEN_BACK);
        let at = taken_back_ms.map(big).transpose()?;
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        if to == HostState::Live {
            // Take the same host lock as claim_slot, then read the claim
            // in a fresh statement snapshot after any lock wait.
            tx.query_opt(
                "select id from compute_hosts where id=$1 for update",
                &[&big(host.0)?],
            )
            .await
            .map_err(database)?;
            let deleting = "select 1 from compute_hosts h join compute_slot_claims c on h.name=c.host \
                            where h.id=$1 and c.action in ('delete','delete_accepted') limit 1";
            if tx
                .query_opt(deleting, &[&big(host.0)?])
                .await
                .map_err(database)?
                .is_some()
            {
                return Ok(false);
            }
        }
        let updated = tx
            .execute(
                "update compute_hosts \
                 set state = case when state = 'lost' then state else $3 end, \
                 drained = $3 = 'draining', drained_by = $4::text, drained_at = $5::bigint, \
                 changed = nextval('compute_changes') \
                 where id = $1 and (state = $2 \
                 or (state = $3 and (drained <> ($3 = 'draining') \
                     or drained_by is distinct from $4::text)) \
                 or (state = 'lost' and drained and $2 = 'draining' and $3 = 'live'))",
                &[&big(host.0)?, &state_name(from), &state_name(to), &by, &at],
            )
            .await
            .map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(updated == 1)
    }

    pub(super) async fn drain_to_remove_now(&self, host: HostId, at_ms: u64) -> Result<bool> {
        let ours = self
            .client()
            .await?
            .query_one(
                "with drained as (update compute_hosts set state = 'draining', drained = true, \
                 drained_by = 'leader', drained_at = $2, changed = nextval('compute_changes') \
                 where id = $1 and state = 'live' returning 1) \
                 select exists (select 1 from drained) or exists (select 1 from compute_hosts \
                 where id = $1 and state = 'draining' and drained_by = 'leader') as ours",
                &[&big(host.0)?, &big(at_ms)?],
            )
            .await
            .map_err(database)?;
        Ok(ours.get("ours"))
    }
}
