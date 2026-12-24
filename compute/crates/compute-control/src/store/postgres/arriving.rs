//! Places kept on hosts for sandboxes on their way there, in Postgres: in
//! the host's row (schema version 16), changed under its lock.

use compute_fleet::{Demand, HostId};
use compute_protocol::host::Id;
use serde::Serialize;
use tokio_postgres::types::Json;

use super::hosts::{HOST_COLUMNS, host_row};
use super::{PostgresStore, big, corrupt, database, small};
use crate::store::arriving::Arriving;
use crate::store::{HostRow, Result};

impl PostgresStore {
    pub(super) async fn keep_place_now(
        &self,
        host: HostId,
        demand: &Demand,
        place: Arriving,
        now_ms: u64,
    ) -> Result<Option<HostRow>> {
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        let Some(found) = tx
            .query_opt(
                &format!("select {HOST_COLUMNS} from compute_hosts where id = $1 for update"),
                &[&big(host.0)?],
            )
            .await
            .map_err(database)?
        else {
            return Ok(None);
        };
        let mut row = host_row(&found)?;
        if !row.keep(demand, place, now_ms) {
            return Ok(None);
        }
        row.changed = write(&tx, &row).await?;
        tx.commit().await.map_err(database)?;
        Ok(Some(row))
    }

    /// Changes, as `change` does, each host that keeps a place for
    /// `sandbox`.
    pub(super) async fn change_places(
        &self,
        sandbox: Id,
        change: impl Fn(&mut HostRow) -> bool + Send,
    ) -> Result<()> {
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        let found = tx
            .query(
                &format!(
                    "select {HOST_COLUMNS} from compute_hosts where arriving @> $1 \
                     order by id for update"
                ),
                &[&Json(serde_json::json!([{ "sandbox": sandbox }]))],
            )
            .await
            .map_err(database)?;
        for found in &found {
            let mut row = host_row(found)?;
            if change(&mut row) {
                write(&tx, &row).await?;
            }
        }
        tx.commit().await.map_err(database)
    }
}

/// A place as it is stored. A build from before places were their
/// sandbox's reads no host's row that lacks `by`, the wake that asked for
/// the place last: none of its wakes has this number, so none gives the
/// place up.
#[derive(Debug, Serialize)]
struct Stored {
    #[serde(flatten)]
    place: Arriving,
    by: u64,
}

/// Writes the places `row` keeps; the number of the change.
async fn write(tx: &deadpool_postgres::Transaction<'_>, row: &HostRow) -> Result<u64> {
    let places: Vec<Stored> = (row.arriving.iter())
        .map(|place| Stored {
            place: *place,
            by: 0,
        })
        .collect();
    let written = tx
        .query_one(
            "update compute_hosts set arriving = $2, changed = nextval('compute_changes') \
             where id = $1 returning changed",
            &[&big(row.id.0)?, &Json(&places)],
        )
        .await
        .map_err(database)?;
    small(written.try_get(0).map_err(corrupt)?)
}
