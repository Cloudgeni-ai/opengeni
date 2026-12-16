//! Leader election and short-lived demand shared by all placement replicas.
use super::{LEADER_LOCK, PostgresLead, PostgresStore, Result, corrupt, database};

#[async_trait::async_trait]
impl crate::store::SlotClaims for PostgresStore {
    async fn claim_slot(&self, slot: u32, host: &str, action: &str) -> Result<bool> {
        let statement = "insert into compute_slot_claims (slot,host,action)
                         values ($1,$2,$3) on conflict do nothing";
        let inserted = self
            .client()
            .await?
            .execute(statement, &[&i64::from(slot), &host, &action])
            .await
            .map_err(database)?;
        Ok(inserted == 1)
    }
    async fn accept_delete(&self, slot: u32, host: &str) -> Result<()> {
        self.client().await?.execute(
            "update compute_slot_claims set action='delete_accepted' where slot=$1 and host=$2 and action='delete'",
            &[&i64::from(slot), &host],
        ).await.map_err(database)?;
        Ok(())
    }
    async fn accepted_deletes(&self) -> Result<Vec<String>> {
        let rows = self
            .client()
            .await?
            .query(
                "select host from compute_slot_claims where action='delete_accepted'",
                &[],
            )
            .await
            .map_err(database)?;
        Ok(rows.iter().map(|row| row.get(0)).collect())
    }
    async fn release_slot(&self, slot: u32, host: &str) -> Result<()> {
        self.client()
            .await?
            .execute(
                "delete from compute_slot_claims where slot=$1 and host=$2",
                &[&i64::from(slot), &host],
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
        // Taken out of the pool either way: a pooled connection must never
        // carry the lock to a request.
        let client = deadpool_postgres::Object::take(client);
        Ok(taken.then_some(PostgresLead(client)))
    }

    pub(super) async fn request_capacity_now(&self, floor: u32) -> Result<()> {
        self.client().await?.execute(
            "insert into compute_capacity_requests (floor, expires)
             select $1, now() + interval '30 seconds' where not exists
             (select from compute_capacity_requests where floor = $1 and expires > now() + interval '20 seconds')
             on conflict (floor) do update set expires = greatest(compute_capacity_requests.expires, excluded.expires)",
            &[&i64::from(floor)],
        ).await.map_err(database)?;
        Ok(())
    }

    pub(super) async fn capacity_floor_now(&self) -> Result<u32> {
        let row = self.client().await?.query_one(
            "select coalesce(max(floor), 0) from compute_capacity_requests where expires > now()", &[]
        ).await.map_err(database)?;
        u32::try_from(row.get::<_, i64>(0)).map_err(corrupt)
    }
}
