//! A host's renewals and reports in Postgres: each is one update of its
//! row, keeping what it can take on and what it says it is now
//! ([`Capacity::info`]).

use compute_protocol::fleet::{Capacity, Renew, Report};
use tokio_postgres::types::Json;

use super::{PostgresStore, asked_of, big, database, pointers, run_of};
use crate::store::Result;

/// A host row's description once the host told it is parameter `param`
/// (`null` if it told none): what it told under the name and boot the row
/// holds, as [`compute_protocol::fleet::HostInfo::told_again`] keeps it,
/// in the row's own update.
fn told(param: u8) -> String {
    format!(
        "coalesce((${param}::jsonb - 'name' - 'boot') \
         || jsonb_build_object('name', info->'name') \
         || case when info ? 'boot' then jsonb_build_object('boot', info->'boot') \
         else '{{}}'::jsonb end, info)"
    )
}

impl PostgresStore {
    pub(super) async fn renew_now(&self, renew: &Renew, names: &[String]) -> Result<bool> {
        // A renewal without a capacity keeps the one last heard, and one
        // without a description the one last heard. Stamp only a new
        // capacity-bearing renewal with the resulting counter. Older
        // writers either replace the JSON or advance past the stamp;
        // older readers ignore this store-only field.
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        let in_service = renew
            .capacity
            .as_ref()
            .is_none_or(|capacity| capacity.pointers_in_service);
        if pointers::outdated(&tx, in_service).await? {
            return Ok(false);
        }
        let (capacity, described) = renew
            .capacity
            .as_ref()
            .map(Capacity::split)
            .map_or((None, None), |(capacity, info)| (Some(capacity), info));
        let updated = tx
            .execute(
                &format!(
                    "update compute_hosts set renewals = renewals + 1, \
                     seq = greatest(seq, $3), capacity = coalesce(\
                       $4::jsonb || case when $3 > seq then jsonb_build_object('_renewal', renewals + 1) \
                       else '{{}}'::jsonb end, capacity), \
                     restarts = restarts + case when run < $7 and not $8 then 1 else 0 end, \
                     run = greatest(run, $7), \
                     info = {}, changed = nextval('compute_changes') \
                     where id = $1 and epoch = $2 and state <> 'lost' and name = any($5)",
                    told(6)
                ),
                &[
                    &big(renew.host)?,
                    &big(renew.epoch)?,
                    &big(renew.seq)?,
                    &capacity.as_ref().map(Json),
                    &names,
                    &described.as_ref().map(Json),
                    // A later run of its agent than the latest is its
                    // agent starting again, a fault unless it followed a
                    // stop that was asked for; an earlier one heard late
                    // changes nothing.
                    &run_of(renew.capacity.as_ref())?,
                    &asked_of(renew.capacity.as_ref()),
                ],
            )
            .await
            .map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(updated == 1)
    }

    pub(super) async fn report_now(&self, report: &Report, names: &[String]) -> Result<bool> {
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        if pointers::outdated(&tx, report.capacity.pointers_in_service).await? {
            return Ok(false);
        }
        let (capacity, described) = report.capacity.split();
        let updated = tx
            .execute(
                &format!(
                    "update compute_hosts set capacity = $3::jsonb || \
                     jsonb_build_object('_renewal', capacity->'_renewal'), info = {}, \
                     restarts = restarts + case when run < $6 and not $7 then 1 else 0 end, \
                     run = greatest(run, $6), changed = nextval('compute_changes') \
                     where id = $1 and epoch = $2 and state <> 'lost' and name = any($4)",
                    told(5)
                ),
                &[
                    &big(report.host)?,
                    &big(report.epoch)?,
                    &Json(&capacity),
                    &names,
                    &described.as_ref().map(Json),
                    &run_of(Some(&report.capacity))?,
                    &asked_of(Some(&report.capacity)),
                ],
            )
            .await
            .map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(updated == 1)
    }
}
