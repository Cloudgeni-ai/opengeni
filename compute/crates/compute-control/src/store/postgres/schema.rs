//! The schema of the store in Postgres, and bringing a database up to it.

use std::time::Duration;

use deadpool_postgres::{Object, Transaction};
use tokio_postgres::error::SqlState;

use super::{corrupt, database};
use crate::store::{Result, StoreError};

/// The schema, one migration for each version, applied in order by
/// [`migrate`]. A released migration is never changed: a change to the
/// schema is a new one at the end.
const MIGRATIONS: &[&str] = &[
    MIGRATION_1,
    MIGRATION_2,
    MIGRATION_3,
    MIGRATION_4,
    MIGRATION_5,
    MIGRATION_6,
    MIGRATION_7,
    MIGRATION_8,
    MIGRATION_9,
    MIGRATION_10,
    MIGRATION_11,
    MIGRATION_12,
    MIGRATION_13,
    MIGRATION_14,
    MIGRATION_15,
    MIGRATION_16,
];

/// Version 16: the places each host keeps for sandboxes leaving a draining
/// host (`HostRow::arriving`). An older build neither reads nor changes it.
const MIGRATION_16: &str = "
alter table compute_hosts add column if not exists arriving jsonb not null default '[]';
";

// Old signals are memory-only and expire after 30 seconds. Old writers
// can still insert without specifying these columns during a rollout.
const MIGRATION_15: &str = "
alter table compute_capacity_requests
    add column if not exists pending_hosts bigint not null default 0,
    add column if not exists host_cpu bigint not null default 0,
    add column if not exists cpu bigint not null default 0,
    add column if not exists host_disk bigint not null default 0,
    add column if not exists disk bigint not null default 0;
";

// One expiring row per distinct waiting sandbox, not per retry or replica.
const MIGRATION_14: &str = "
create table if not exists compute_slot_claims (
    slot text primary key,
    host text not null,
    action text not null,
    operation text,
    started timestamptz not null default now()
);
create table if not exists compute_capacity_requests (
    demand_key text primary key,
    base bigint not null,
    host_mib bigint not null,
    memory_mib bigint not null,
    expires timestamptz not null
);
create index if not exists compute_capacity_expiry on compute_capacity_requests(expires);
";

/// Version 1: the tables, made if missing.
const MIGRATION_1: &str = "
create sequence if not exists compute_changes;
create sequence if not exists compute_host_epochs;
create table if not exists compute_hosts (
    id bigint primary key,
    name text not null unique,
    info jsonb not null,
    epoch bigint not null,
    state text not null check (state in ('live', 'draining', 'lost')),
    renewals bigint not null,
    seq bigint not null,
    attempt bigint not null,
    answer jsonb not null,
    capacity jsonb not null,
    changed bigint not null
);
create sequence if not exists compute_host_ids owned by compute_hosts.id;
create index if not exists compute_hosts_changed on compute_hosts (changed);
create table if not exists compute_sandboxes (
    id text primary key,
    team text not null,
    spec jsonb not null,
    metadata jsonb not null,
    owner bigint,
    epoch bigint not null,
    taken bigint not null,
    unanswered_epoch bigint,
    unanswered_stamp bigint,
    landed_epoch bigint,
    landed_host_epoch bigint,
    landed_seq bigint,
    class text,
    created_ms bigint not null,
    version bigint not null
);
create index if not exists compute_sandboxes_owner on compute_sandboxes (owner)
    where owner is not null;
create index if not exists compute_sandboxes_team on compute_sandboxes (team, created_ms);
create index if not exists compute_sandboxes_metadata on compute_sandboxes
    using gin (metadata jsonb_path_ops);
create table if not exists compute_keys (digest text primary key, team text not null);
create table if not exists compute_lifecycles (
    id text primary key,
    team text not null,
    record jsonb not null,
    due_ms bigint not null,
    version bigint not null
);
create index if not exists compute_lifecycles_team on compute_lifecycles (team);
create index if not exists compute_lifecycles_due on compute_lifecycles (due_ms, id collate \"C\");
create table if not exists compute_create_requests (
    team text not null,
    request_id text not null,
    id text not null,
    digest text not null,
    created_ms bigint not null,
    gone_ms bigint,
    primary key (team, request_id)
);
create index if not exists compute_create_requests_id on compute_create_requests (id);
create index if not exists compute_create_requests_gone_ms on compute_create_requests (gone_ms)
    where gone_ms is not null;
";

/// Version 2: the owner epoch under which a sandbox's stored copy is its
/// whole latest state (`whole_epoch`, see `Ownership::whole`); a host
/// taking the sandbox up under any other epoch starts it from the copy's
/// files.
const MIGRATION_2: &str = "
alter table compute_sandboxes add column if not exists whole_epoch bigint;
";

/// Version 3: when a host was given up on (`gone_ms`), so hosts given up on
/// are forgotten after a while (`Store::prune_hosts`, which also dates the
/// hosts given up on before this, or by an older build, from when it first
/// sees them); and a sandbox's owner must be a host the store has, so no
/// write, from this build or an older one still running during a rollout,
/// can name a host since forgotten. A sandbox naming a host the store does
/// not have (none should) is first given up on, as giving up on its host
/// would. The owner is checked when a transaction commits, not at each
/// statement: a registration (from this build or an older one) may give a
/// new host the sandboxes it holds before it writes the host itself.
const MIGRATION_3: &str = "
alter table compute_hosts add column if not exists gone_ms bigint;
update compute_sandboxes set owner = null, epoch = epoch + 1, version = version + 1
    where owner is not null
    and not exists (select 1 from compute_hosts where id = compute_sandboxes.owner);
alter table compute_sandboxes add constraint compute_sandboxes_owner_host
    foreign key (owner) references compute_hosts (id) deferrable initially deferred;
";

/// Version 4: the stored image built from each OCI image
/// (`Store::record_built`), and which of them each of the fleet's image
/// names used, the latest with the highest `used`.
const MIGRATION_4: &str = "
create table if not exists compute_images (
    source text primary key,
    image text not null,
    built_ms bigint not null
);
create sequence if not exists compute_image_uses;
create table if not exists compute_image_names (
    name text not null,
    source text not null references compute_images (source),
    used bigint not null,
    primary key (name, source)
);
create index if not exists compute_image_names_by_use on compute_image_names (name, used);
";

/// Version 5: whether an operator drained each host and has not undrained
/// it since, which, unlike its state, outlasts its being given up on.
const MIGRATION_5: &str = "
alter table compute_hosts add column if not exists drained boolean not null default false;
update compute_hosts set drained = true where state = 'draining';
";

/// Version 6: templates saved from sandboxes (`Store::insert_template`),
/// and every image captured for one, with since when nothing uses it and
/// which collector claimed it to forget it, when; sandboxes are found by
/// the image their config names, which tells whether one is used.
const MIGRATION_6: &str = "
create table if not exists compute_templates (
    team text not null,
    id text not null,
    name text,
    image text not null,
    source text not null,
    vcpus integer not null,
    memory_mib bigint not null,
    disk_mib bigint not null,
    created_ms bigint not null,
    primary key (team, id)
);
create unique index if not exists compute_templates_name on compute_templates (team, name)
    where name is not null;
create index if not exists compute_templates_image on compute_templates (image);
create table if not exists compute_captured_images (
    image text primary key,
    unused_ms bigint,
    collector text,
    claimed_ms bigint
);
create index if not exists compute_sandboxes_image on compute_sandboxes
    ((spec -> 'config' ->> 'image'));
create index if not exists compute_images_image on compute_images (image);
";

/// Version 7: what the sandbox a template was saved from was guaranteed,
/// which E2B creates from the template are guaranteed too; none for one
/// saved before.
const MIGRATION_7: &str = "
alter table compute_templates add column if not exists memory_request_mib bigint;
alter table compute_templates add column if not exists cpu_request_millis bigint;
";

/// Version 8: the pointers to the fleet's stored copies (ADR 25), each
/// with its owner stamp (both numbers `u64` kept bit for bit, as a
/// tombstone's save is `u64::MAX`) and a version no other write is ever
/// given, and,
/// once they were moved in from the object store, when and from where.
const MIGRATION_8: &str = "
create sequence if not exists compute_pointer_versions;
create table if not exists compute_pointers (
    name text primary key,
    owner_epoch bigint not null,
    owner_save bigint not null,
    pointer bytea not null,
    version bigint not null
);
create table if not exists compute_pointers_imported (
    one boolean primary key default true check (one),
    imported_ms bigint not null,
    from_store text not null
);
";

/// Version 9: the loss a sandbox's row notes once its host's copy was
/// given up for gone (`lost`, see `LostCopy`), and when each pointer last
/// pointed at a new copy (`saved_ms`), which that note tells.
const MIGRATION_9: &str = "
alter table compute_sandboxes add column if not exists lost jsonb;
alter table compute_pointers add column if not exists saved_ms bigint;
";

/// Version 10: every stored image gets the record the collector reads
/// (`Store::record_built`): each image built from an OCI image, and each
/// image a pointer the service keeps still names, which covers the ones
/// whose build was never recorded. The ones nothing uses are then
/// forgotten like any captured image.
const MIGRATION_10: &str = "
insert into compute_captured_images (image)
    select image from compute_images
    union
    select substr(name, 8) from compute_pointers
        where name ~ '^rootfs-[0-9a-f]{64}$' and octet_length(pointer) > 0
    on conflict (image) do nothing;
";

/// Version 11: the latest run of each host's agent it told of, and how
/// many later runs it told of than the one before (`HostRow::run`,
/// `HostRow::restarts`).
const MIGRATION_11: &str = "
alter table compute_hosts add column if not exists run bigint;
alter table compute_hosts add column if not exists restarts bigint not null default 0;
";

/// Version 12: who drained each draining host, `leader` for the leader's
/// drain to remove it, and when (`Store::drain_to_remove`), so that a
/// leader after it goes on with that drain. Nullable and read only by
/// builds that write it, so a build from before keeps working beside it.
const MIGRATION_12: &str = "
alter table compute_hosts add column if not exists drained_by text;
alter table compute_hosts add column if not exists drained_at bigint;
";

/// Version 13: the host that last left each sandbox without an owner, by
/// name, and the owner epoch it left it under (`Left`): only that host
/// gets the sandbox back by listing it. Nullable and written only by
/// builds that read it; a row an older build changed since keeps a note
/// under an earlier epoch, which gives nothing back.
const MIGRATION_13: &str = "
alter table compute_sandboxes add column if not exists left_by text;
alter table compute_sandboxes add column if not exists left_at bigint;
";

/// The transaction-scoped advisory lock replicas starting together take
/// turns migrating by.
const MIGRATION_LOCK: i64 = 7_231_401;

/// How long a migration waits for each lock it needs. Whatever reads or
/// writes a table queues behind a migration that waits to change it, the
/// hosts' renewals too: well under the term they keep their sandboxes for
/// without one ([`compute_fleet::LeaseTerms`]).
const LOCKED_WITHIN: Duration = Duration::from_secs(3);

/// Brings the schema to the latest version, in one transaction: either
/// every migration it lacked is applied, or none is. Replicas starting
/// together take turns.
///
/// A schema at the latest version already is only read: that waits for no
/// lock on another table, nor for a replica that migrates.
///
/// # Errors
///
/// When the database refuses, or a table to change stays locked longer than
/// [`LOCKED_WITHIN`], as by a backup: the service then does not start, and
/// its next start tries again.
pub(super) async fn migrate(client: &mut Object) -> Result<()> {
    let transaction = client.transaction().await.map_err(database)?;
    if is_latest(version(&transaction).await?) {
        return Ok(());
    }
    transaction
        .execute("select pg_advisory_xact_lock($1)", &[&MIGRATION_LOCK])
        .await
        .map_err(database)?;
    // From here on: a replica's turn is waited for as long as it takes.
    transaction
        .batch_execute(&format!(
            "set local lock_timeout = {}; \
             create table if not exists compute_schema ( \
             one boolean primary key default true check (one), \
             version integer not null)",
            LOCKED_WITHIN.as_millis()
        ))
        .await
        .map_err(database)?;
    // Another replica may have migrated it meanwhile.
    let at = version(&transaction).await?;
    if is_latest(at) {
        return Ok(());
    }
    for (before, migration) in MIGRATIONS.iter().enumerate().skip(at) {
        transaction
            .batch_execute(migration)
            .await
            .map_err(|error| {
                if error.code() == Some(&SqlState::LOCK_NOT_AVAILABLE) {
                    still_locked(at, before + 1)
                } else {
                    database(error)
                }
            })?;
    }
    let latest = i32::try_from(MIGRATIONS.len()).map_err(corrupt)?;
    transaction
        .execute(
            "insert into compute_schema (version) values ($1) \
             on conflict (one) do update set version = excluded.version",
            &[&latest],
        )
        .await
        .map_err(database)?;
    transaction.commit().await.map_err(database)?;
    tracing::info!(from = at, to = latest, "migrated the database's schema");
    Ok(())
}

/// The version the schema is at: 0 for a database without one.
async fn version(transaction: &Transaction<'_>) -> Result<usize> {
    let there = transaction
        .query_one("select to_regclass('compute_schema') is not null", &[])
        .await
        .map_err(database)?;
    if !there.get::<_, bool>(0) {
        return Ok(0);
    }
    let version = transaction
        .query_opt("select version from compute_schema", &[])
        .await
        .map_err(database)?
        .map_or(0, |row| row.get::<_, i32>(0));
    usize::try_from(version).map_err(corrupt)
}

/// Whether a schema at `version` needs no migration of this build's.
fn is_latest(version: usize) -> bool {
    if version > MIGRATIONS.len() {
        // A newer build migrated it; its migrations keep what this one
        // reads.
        tracing::warn!(
            version,
            known = MIGRATIONS.len(),
            "the database's schema is newer than this build's"
        );
    }
    version >= MIGRATIONS.len()
}

/// A schema left at version `at`: the migration to version `to` did not get
/// a lock it needs in time.
fn still_locked(at: usize, to: usize) -> StoreError {
    StoreError::Database(format!(
        "the schema stays at version {at}: the migration to version {to} waited {} s for a \
         lock on a table it changes, which another transaction holds, such as a backup's; \
         the next start tries again",
        LOCKED_WITHIN.as_secs()
    ))
}
