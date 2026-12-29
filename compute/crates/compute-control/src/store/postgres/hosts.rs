//! A host's row in Postgres, as it is read.

use compute_fleet::{HostEpoch, HostId, HostState};
use compute_protocol::fleet::{Capacity, HostInfo};
use tokio_postgres::Row;
use tokio_postgres::types::Json;

use super::{corrupt, optional, small};
use crate::store::{HostRow, Result};

/// A host's row as read, with when the leader drained it while it does
/// ([`HostRow::leader_drained_ms`]), and when it took it back as too slow
/// to drain ([`HostRow::taken_back_ms`]; `drains.rs` writes it).
pub(super) const HOST_COLUMNS: &str = "id, info, epoch, state, renewals, seq, capacity, run, restarts, \
     changed, case when state = 'draining' and drained_by = 'leader' then drained_at end \
     as leader_drained, case when drained_by = 'taken_back' then drained_at end as taken_back, \
     arriving";

pub(super) fn state_name(state: HostState) -> &'static str {
    match state {
        HostState::Live => "live",
        HostState::Draining => "draining",
        HostState::Lost => "lost",
    }
}

pub(super) fn state_of(name: &str) -> Result<HostState> {
    match name {
        "live" => Ok(HostState::Live),
        "draining" => Ok(HostState::Draining),
        "lost" => Ok(HostState::Lost),
        other => Err(corrupt(format!("host state {other}"))),
    }
}

pub(super) fn host_row(row: &Row) -> Result<HostRow> {
    let Json(info): Json<HostInfo> = row.try_get("info").map_err(corrupt)?;
    let Json(capacity): Json<Capacity> = row.try_get("capacity").map_err(corrupt)?;
    Ok(HostRow {
        id: HostId(small(row.try_get("id").map_err(corrupt)?)?),
        info,
        epoch: HostEpoch(small(row.try_get("epoch").map_err(corrupt)?)?),
        state: state_of(row.try_get("state").map_err(corrupt)?)?,
        renewals: small(row.try_get("renewals").map_err(corrupt)?)?,
        seq: small(row.try_get("seq").map_err(corrupt)?)?,
        capacity,
        run: optional(row, "run")?,
        restarts: small(row.try_get("restarts").map_err(corrupt)?)?,
        changed: small(row.try_get("changed").map_err(corrupt)?)?,
        leader_drained_ms: optional(row, "leader_drained")?,
        taken_back_ms: optional(row, "taken_back")?,
        arriving: row.try_get::<_, Json<_>>("arriving").map_err(corrupt)?.0,
    })
}
