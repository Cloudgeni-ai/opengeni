//! What found no room, and until when room is coming, in Postgres (see
//! [`crate::store::Store::want`]), in the tables of schema version 13.

use compute_fleet::Unmet;
use compute_protocol::host::Id;

use super::{PostgresStore, big, database, small};
use crate::store::{Result, Want};

impl PostgresStore {
    pub(super) async fn want_now(&self, want: &Want) -> Result<()> {
        let epoch = want.epoch.map(|epoch| big(epoch.0)).transpose()?;
        self.client()
            .await?
            .execute(
                "insert into compute_wants (id, epoch, memory_mib, cpu_millis, at_ms) \
                 values ($1, $2, $3, $4, $5) \
                 on conflict (id) do update set epoch = excluded.epoch, \
                 memory_mib = excluded.memory_mib, cpu_millis = excluded.cpu_millis, \
                 at_ms = excluded.at_ms where compute_wants.at_ms <= excluded.at_ms",
                &[
                    &want.id.to_string(),
                    &epoch,
                    &big(want.memory_mib)?,
                    &big(want.cpu_millis)?,
                    &big(want.at_ms)?,
                ],
            )
            .await
            .map_err(database)?;
        Ok(())
    }

    pub(super) async fn met_now(&self, id: Id) -> Result<()> {
        self.client()
            .await?
            .execute(
                "delete from compute_wants where id = $1",
                &[&id.to_string()],
            )
            .await
            .map_err(database)?;
        Ok(())
    }

    pub(super) async fn unmet_now(&self, since_ms: u64) -> Result<Unmet> {
        let since = big(since_ms)?;
        let client = self.client().await?;
        client
            .execute("delete from compute_wants where at_ms < $1", &[&since])
            .await
            .map_err(database)?;
        let row = client
            .query_one(
                "select count(*) as sandboxes, \
                 coalesce(sum(w.memory_mib), 0)::bigint as memory_mib, \
                 coalesce(sum(w.cpu_millis), 0)::bigint as cpu_millis \
                 from compute_wants w left join compute_sandboxes s on s.id = w.id \
                 where w.at_ms >= $1 and case when w.epoch is null then s.id is null \
                 else s.id is not null and (s.owner is null or s.epoch = w.epoch) end",
                &[&since],
            )
            .await
            .map_err(database)?;
        Ok(Unmet {
            sandboxes: small(row.get("sandboxes"))?,
            memory_mib: small(row.get("memory_mib"))?,
            cpu_millis: small(row.get("cpu_millis"))?,
        })
    }

    pub(super) async fn set_room_coming_now(&self, until_ms: u64) -> Result<()> {
        self.client()
            .await?
            .execute(
                "insert into compute_room (coming_until_ms) values ($1) \
                 on conflict (one) do update set coming_until_ms = excluded.coming_until_ms",
                &[&big(until_ms)?],
            )
            .await
            .map_err(database)?;
        Ok(())
    }

    pub(super) async fn room_coming_now(&self) -> Result<Option<u64>> {
        self.client()
            .await?
            .query_opt("select coming_until_ms from compute_room", &[])
            .await
            .map_err(database)?
            .map(|row| small(row.get(0)))
            .transpose()
    }
}
