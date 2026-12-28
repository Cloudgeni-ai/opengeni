//! Leader election and short-lived demand shared by all placement replicas.
use compute_fleet::{Demand, HostId};
use compute_protocol::host::Id;

use deadpool_postgres::ClientWrapper;

use super::{HostRow, LEADER_LOCK, PostgresStore, Result, corrupt, database};
use crate::store::Arriving;

/// The first key of the advisory lock a drain of a host holds, the second
/// being the host. Postgres keeps two-key locks apart from [`LEADER_LOCK`]'s
/// kind.
const DRAIN_LOCK: i32 = 7_231_403;

/// The leader's own connection, which holds the advisory lock; dropping it
/// closes the connection and so releases the lock.
#[derive(Debug)]
pub struct PostgresLead(pub(super) ClientWrapper);

/// A drain's own connection, which holds its host's advisory lock as
/// [`PostgresLead`] holds the leader's.
#[derive(Debug)]
pub struct PostgresDrain(#[expect(dead_code, reason = "held for its lock")] ClientWrapper);

#[async_trait::async_trait]
impl crate::store::SlotClaims for PostgresStore {
    async fn claim_slot(&self, slot: &str, host: &str, action: &str) -> Result<bool> {
        let statement = "insert into compute_slot_claims (slot,host,action)
                         values ($1,$2,$3) on conflict (slot) do update
                         set host=excluded.host,action=excluded.action,operation=null,started=now()
                         where compute_slot_claims.action='runCommand' and excluded.action <> 'runCommand'";
        let mut client = self.client().await?;
        let tx = client.transaction().await.map_err(database)?;
        // Serialize with set_state_marked. Never dispatch a deletion on
        // the strength of an earlier leader's stale drain observation.
        if action == "delete" {
            let Some(row) = tx
                .query_opt(
                    "select id from compute_hosts where name=$1 and state='draining' for update",
                    &[&host],
                )
                .await
                .map_err(database)?
            else {
                return Ok(false);
            };
            if tx
                .query_opt(
                    "select 1 from compute_sandboxes where owner=$1 limit 1",
                    &[&row.get::<_, i64>(0)],
                )
                .await
                .map_err(database)?
                .is_some()
            {
                return Ok(false);
            }
        }
        let inserted = tx
            .execute(statement, &[&slot, &host, &action])
            .await
            .map_err(database)?;
        tx.commit().await.map_err(database)?;
        Ok(inserted == 1)
    }
    async fn accept_delete(&self, slot: &str, host: &str, operation: Option<&str>) -> Result<()> {
        let statement = "update compute_slot_claims set action='delete_accepted', operation=$3 \
                         where slot=$1 and host=$2 and action='delete'";
        self.client()
            .await?
            .execute(statement, &[&slot, &host, &operation])
            .await
            .map_err(database)?;
        Ok(())
    }
    async fn failed_delete(&self, host: &str, operation: &str) -> Result<()> {
        let statement = "delete from compute_slot_claims where host=$1 \
                         and action='delete_accepted' and operation=$2";
        self.client()
            .await?
            .execute(statement, &[&host, &operation])
            .await
            .map_err(database)?;
        Ok(())
    }
    async fn deletions(&self) -> Result<Vec<crate::store::Deletion>> {
        let rows = self
            .client()
            .await?
            .query(
                "select host,action='delete_accepted',operation from compute_slot_claims where action in ('delete','delete_accepted')",
                &[],
            )
            .await
            .map_err(database)?;
        Ok(rows
            .iter()
            .map(|row| crate::store::Deletion {
                host: row.get(0),
                accepted: row.get(1),
                operation: row.get(2),
            })
            .collect())
    }
    async fn release_slot(&self, slot: &str, host: &str) -> Result<()> {
        self.client()
            .await?
            .execute(
                "delete from compute_slot_claims where slot=$1 and host=$2",
                &[&slot, &host],
            )
            .await
            .map_err(database)?;
        Ok(())
    }
}

impl PostgresStore {
    pub(super) async fn try_lead_now(&self) -> Result<Option<PostgresLead>> {
        let client = self.client().await?;
        let taken: bool = client
            .query_one("select pg_try_advisory_lock($1)", &[&LEADER_LOCK])
            .await
            .map_err(database)?
            .get(0);
        if !taken {
            // This connection holds no lock, so it goes back to the pool. A
            // standby asks every second and would otherwise open one each time.
            return Ok(None);
        }
        // Out of the pool: a pooled connection must never carry the lock to a
        // request.
        Ok(Some(PostgresLead(deadpool_postgres::Object::take(client))))
    }

    /// Takes the lock on a connection of its own, as [`Self::try_lead_now`]
    /// does. Two hosts whose ids hash alike share a lock, which at worst
    /// refuses the drain of one while the other's runs.
    pub(super) async fn try_drain_now(&self, host: HostId) -> Result<Option<PostgresDrain>> {
        let client = self.client().await?;
        let host = i64::try_from(host.0).map_err(corrupt)?;
        let taken: bool = client
            .query_one(
                "select pg_try_advisory_lock($1::int4, hashint8($2::int8))",
                &[&DRAIN_LOCK, &host],
            )
            .await
            .map_err(database)?
            .get(0);
        Ok(taken.then(|| PostgresDrain(deadpool_postgres::Object::take(client))))
    }
}

impl crate::store::PlacementStore for PostgresStore {
    async fn insert_creating(
        &self,
        row: &crate::store::SandboxRow,
    ) -> Result<Option<crate::store::Write>> {
        let (write, live) = self.insert_for(row, None, true).await?;
        Ok(live.then_some(write))
    }

    async fn keep_place(
        &self,
        host: HostId,
        demand: &Demand,
        place: Arriving,
        now_ms: u64,
    ) -> Result<Option<HostRow>> {
        self.keep_place_now(host, demand, place, now_ms).await
    }

    async fn give_up_place(&self, sandbox: Id, until_ms: u64) -> Result<()> {
        self.change_places(sandbox, move |row| row.give_up_place(sandbox, until_ms))
            .await
    }

    async fn end_place(&self, sandbox: Id, until_ms: u64) -> Result<()> {
        self.change_places(sandbox, move |row| row.end_place(sandbox, until_ms))
            .await
    }

    async fn request_capacity(
        &self,
        key: &str,
        need: Option<crate::store::CapacityNeed>,
    ) -> Result<()> {
        let client = self.client().await?;
        if let Some(need) = need {
            let statement="insert into compute_capacity_requests as pending (demand_key, base, host_mib, memory_mib, host_cpu, cpu, host_disk, disk, pending_hosts, expires)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 seconds')
             on conflict (demand_key) do update set base=excluded.base,host_mib=excluded.host_mib,memory_mib=excluded.memory_mib,
             host_cpu=excluded.host_cpu,cpu=excluded.cpu,host_disk=excluded.host_disk,disk=excluded.disk,
             pending_hosts=excluded.pending_hosts,
             expires=greatest(pending.expires,excluded.expires)
             where pending.expires <= now()+interval '20 seconds' or pending.base <> excluded.base
             or pending.pending_hosts <> excluded.pending_hosts
             or pending.host_cpu <> excluded.host_cpu or pending.cpu <> excluded.cpu
             or pending.host_disk <> excluded.host_disk or pending.disk <> excluded.disk
             or pending.host_mib <> excluded.host_mib or pending.memory_mib <> excluded.memory_mib";
            client
                .execute(
                    statement,
                    &[
                        &key,
                        &i64::from(need.base),
                        &i64::try_from(need.host.memory_mib).map_err(corrupt)?,
                        &i64::try_from(need.guest.memory_mib).map_err(corrupt)?,
                        &i64::try_from(need.host.cpu_millis).map_err(corrupt)?,
                        &i64::try_from(need.guest.cpu_millis).map_err(corrupt)?,
                        &i64::try_from(need.host.disk_mib).map_err(corrupt)?,
                        &i64::try_from(need.guest.disk_mib).map_err(corrupt)?,
                        &i64::from(need.pending),
                    ],
                )
                .await
                .map_err(database)?;
        } else {
            client
                .execute(
                    "delete from compute_capacity_requests where demand_key=$1",
                    &[&key],
                )
                .await
                .map_err(database)?;
        }
        Ok(())
    }

    async fn capacity_floor(&self) -> Result<u32> {
        let statement="with expired as (delete from compute_capacity_requests where expires <= now())
            select base,host_mib,memory_mib,host_cpu,cpu,host_disk,disk,count(*),min(pending_hosts)
            from compute_capacity_requests where expires > now() group by base,host_mib,memory_mib,host_cpu,cpu,host_disk,disk";
        let rows = self
            .client()
            .await?
            .query(statement, &[])
            .await
            .map_err(database)?;
        let mut counts = Vec::new();
        for row in rows {
            counts.push((
                crate::store::CapacityNeed {
                    base: u32::try_from(row.get::<_, i64>(0)).map_err(corrupt)?,
                    pending: u32::try_from(row.get::<_, i64>(8)).map_err(corrupt)?,
                    host: compute_fleet::Resources {
                        memory_mib: u64::try_from(row.get::<_, i64>(1)).map_err(corrupt)?,
                        cpu_millis: u64::try_from(row.get::<_, i64>(3)).map_err(corrupt)?,
                        disk_mib: u64::try_from(row.get::<_, i64>(5)).map_err(corrupt)?,
                    },
                    guest: compute_fleet::Resources {
                        memory_mib: u64::try_from(row.get::<_, i64>(2)).map_err(corrupt)?,
                        cpu_millis: u64::try_from(row.get::<_, i64>(4)).map_err(corrupt)?,
                        disk_mib: u64::try_from(row.get::<_, i64>(6)).map_err(corrupt)?,
                    },
                },
                u64::try_from(row.get::<_, i64>(7)).map_err(corrupt)?,
            ));
        }
        Ok(crate::store::combined_floor(counts))
    }
}
