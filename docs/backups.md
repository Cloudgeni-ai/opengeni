# Database backups

Opengeni's optional backup runner is independent of the API, worker and Temporal.
It streams PostgreSQL dumps into a [restic](https://restic.net) repository, which
deduplicates, compresses and encrypts them. Scheduling belongs to the deployment:
use the Helm CronJobs, systemd or cron. Managed PostgreSQL point-in-time recovery
remains a good primary recovery mechanism; this is a portable logical-dump option,
not a replacement for provider-native backups or a cluster replication controller.

## How it works

Each run dumps every configured database with `pg_dump --format=custom
--compress=0` (plus the cluster roles when `rolesService` is set) and streams each
dump straight into `restic backup --stdin`. Nothing is staged on local disk. While
a dump streams, `pg_restore` parses the same bytes, so a run only counts when every
archive is readable.

The dumps are deliberately uncompressed. restic splits each stream into
content-defined chunks and stores every chunk once, so the parts of a database that
did not change since the last run are not stored or uploaded again. restic then
compresses and encrypts what is new. How much a night adds depends on how much the
database changed and how much its row order moved, not on its total size.

`pg_dump` writes each table's rows in physical order. In a table where many rows
are deleted and new ones reuse the freed space, that order moves throughout the
table every day, so restic stores most of it again even when little of it is new.
For such tables, set `orderedTables` on the database: the runner then stores the
archive without those tables' rows, and the rows in key order in a second file,
`<database>.tables`. Both come from one exported snapshot, held open (with the
tables locked against schema changes) for the whole database. In key order,
unchanged rows stay byte-identical between nights, and a night stores roughly what
changed plus about a chunk around each place it changed.

Every file of a run is a restic snapshot tagged `opengeni-backup` and
`run=<run id>`. Once all of a run's files are stored, they are tagged `complete`
together. Only complete runs are recovery points; a failed run removes what it
stored.

## Quick start

Install Bun (the repository's `.bun-version`), PostgreSQL clients compatible with
your server, restic 0.17 or newer, and `flock`. The independent container image
includes them. It is published as `ghcr.io/cloudgeni-ai/opengeni-backup`, tagged
`sha-<commit>` with the commit it was built from; pick the newest tag on its
[package page](https://github.com/Cloudgeni-ai/opengeni/pkgs/container/opengeni-backup).
Pin the digest that this prints on its `Digest:` line:

```bash
docker buildx imagetools inspect ghcr.io/cloudgeni-ai/opengeni-backup:sha-<commit>
```

The images built from commits `43f408a3ac`, `de5f3ce075`, `b547b72658` and
`6a6751197e` (20 to 24 December 2026) cannot start, so an installation that uses one
makes no backups. Replace it with a newer image, then check that a `run` and a
`verify` succeed.

You can also build `docker/backup.Dockerfile` yourself. Published images currently
target Linux amd64 and PostgreSQL 18 clients, which also dump and restore PostgreSQL 17 and
older servers; a newer server major requires a compatible build using
`--build-arg POSTGRES_MAJOR=<major>`. Do not guess a tag from the application chart
version: the operator image publishes independently.

Use one private, persistent state directory per installation. Every invocation must
share that directory, which holds the OS lock and restic's cache (the Helm jobs
share one PVC). restic's own repository lock also guards against two writers.

Create a private `pg_service.conf` using PostgreSQL's standard libpq service format:

```ini
[application]
host=postgres.example.internal
dbname=opengeni
user=backup_operator
password=<secret>
sslmode=verify-full

[workflow]
host=postgres.example.internal
dbname=temporal
user=backup_operator
password=<secret>
sslmode=verify-full

[workflow_visibility]
host=postgres.example.internal
dbname=temporal_visibility
user=backup_operator
password=<secret>
sslmode=verify-full
```

Use a dedicated backup/admin credential that can read all required rows, including
RLS-protected data. The restricted application runtime login is not sufficient.
Do not give these credentials to the API or ordinary workers. For self-managed
PostgreSQL, optionally configure `rolesService` with privilege to dump cluster
roles; it may not be permitted by managed providers. Preserve role/bootstrap
configuration independently when omitting it.

Choose a repository on any restic backend: S3 or an S3-compatible store
(`s3:https://host/bucket/prefix`), Azure Blob (`azure:container:/prefix`), Google
Cloud Storage (`gs:bucket:/prefix`), a restic REST server, a local path, or any
rclone remote (`rclone:remote:prefix`). Use a dedicated bucket or prefix and
credentials scoped to it. Put the storage credentials in a private environment file
of literal `KEY=VALUE` lines; the runner passes them only to restic:

```sh
AWS_ACCESS_KEY_ID=<key id>
AWS_SECRET_ACCESS_KEY=<secret>
AWS_DEFAULT_REGION=<region>
```

Use the variables restic documents for your backend, for example
`AZURE_ACCOUNT_NAME`/`AZURE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, or
`RCLONE_CONFIG` pointing at a private rclone configuration file. `RESTIC_*`
variables and `PATH` are rejected there: the repository belongs in the config and
the password in its own file.

Generate a long random repository password and store it in a private file. Save an
independent recovery copy in your secret manager, not only next to the database:
without it the repository cannot be read. The scheduled runner needs the password
to deduplicate and verify; this is encryption at rest, not protection against a
compromised runner.

Example `config.json` (secret-free):

```json
{
  "repository": "s3:https://storage.example.internal/database-backups/opengeni",
  "passwordFile": "/etc/opengeni-backup/restic-password",
  "environmentFile": "/etc/opengeni-backup/restic.env",
  "stateDirectory": "/var/lib/opengeni-backup",
  "timeZone": "UTC",
  "retention": { "daily": 7, "weekly": 4 },
  "databases": [
    { "name": "opengeni", "service": "application" },
    { "name": "temporal", "service": "workflow" },
    { "name": "temporal_visibility", "service": "workflow_visibility" }
  ],
  "rolesService": "application"
}
```

`environmentFile` is optional. `host` (default `opengeni`) names this installation's
snapshots; give each installation its own value if several share one repository.

### Ordered tables

```json
{
  "name": "opengeni",
  "service": "application",
  "streams": 6,
  "orderedTables": [
    {
      "table": "public.session_content_blobs",
      "key": ["workspace_id", "session_id", "created_at", "digest"]
    },
    {
      "table": "public.session_events",
      "key": ["workspace_id", "session_id", "sequence"]
    },
    {
      "table": "public.session_history_items",
      "key": ["workspace_id", "session_id", "position", "id"]
    }
  ]
}
```

These are Opengeni's largest tables, and the ones whose rows are added per session
and deleted a whole session at a time when its content is archived. Order a table
only by a key that leads with the columns of an existing btree index and identifies
each row: the rows then stream from the index, sorting at most the rows that share
the index's leading columns. Without such an index PostgreSQL has to sort the
whole table, which spills it to the database server's temporary disk. A key that
does not identify each row lets rows with equal keys come out in a different order
from run to run, so their chunks look new; end such a key with a unique column (the
run says when no unique index lies within the key). Names are
`schema.table` in lower-case identifiers. Reading in index order costs the
database more random reads than a sequential dump, so a run can take longer.

A large table read in index order is limited by the latency of those random reads,
not by the disk's throughput. The database's `streams` (1 to 32, default 1) splits
each ordered table's key range at sampled key values into many ranges and reads up
to `streams` ranges at once, across all its ordered tables, each in its own
connection inside the same exported snapshot, and joins them back in key order.
The stored file is byte for byte what one stream would store, so it changes neither
what a night adds nor how a restore works. Each waiting range holds at most 64 MiB
in the runner before its read is paused. Splitting needs every key column to be
`NOT NULL` (a row with a NULL key would fall outside every range); a table with a
nullable key column is read in one stream, and the run says so. So is a table whose
sampled boundaries would take more than its share of the 64 MiB plan (very long key
values). Key values and column names travel as their bytes in the database's
encoding, through psql's input rather than files, so no sampled value is written to
disk.

The run holds `ACCESS SHARE` on its ordered tables from the snapshot to the end, as
`pg_dump` holds it on every table it dumps. DDL that needs `ACCESS EXCLUSIVE` (most
`ALTER TABLE`s) on an ordered table waits for that, and every later query on the
table queues behind the DDL, so give migrations a `lock_timeout`. A range read that
finds such DDL queued fails the run at once instead of queueing behind it (the DDL
would otherwise wait on the run forever), which ends the held transaction and lets
the DDL proceed; the next run stores the night. The archive's `pg_dump` waits at
most 60 seconds for each table lock for the same reason.

Changing `orderedTables` needs no migration: each run records what it stored. Runs
stored before a table was ordered keep their full archive and stay restorable.

Set `PGSERVICEFILE` to the private service file. Create the repository once, then
schedule `run`:

```sh
bun run deployment:backup init --config /etc/opengeni-backup/config.json
bun run deployment:backup run --config /etc/opengeni-backup/config.json
bun run deployment:backup list --config /etc/opengeni-backup/config.json
bun run deployment:backup check --config /etc/opengeni-backup/config.json
bun run deployment:backup verify --config /etc/opengeni-backup/config.json
```

`run` never creates a repository; a missing repository or a wrong password fails
with a clear message. It prints one JSON line per run with each file's size and
how many new bytes it added. `check` fails when the newest complete run is older
than 36 hours, or when `restic check` finds the repository structure damaged.
`verify` also reads every file of the newest run back in full and parses each
archive with `pg_restore` (and checks the structure of each `.tables` file); restic
authenticates every chunk it reads. Monitor
command/Job failures; the runner does not add a notification receiver or public API
endpoint. `list` works even when a backup is stale. None of these commands require
the application to be up.

When restic fails, the runner reports its message with passwords and storage keys
removed. Other tools' error output can contain connection details, so for them it
reports only the tool and its exit status. Set `OPENGENI_BACKUP_DIAGNOSTICS=1` to see
the tools' own unredacted error output while investigating.

## Retention and safety

After each successful run, the runner keeps the newest complete run of each of the
last `retention.daily` days (default 7) and of each of the last `retention.weekly`
weeks (default 4, weeks starting Monday), in the configured time zone. It forgets
every other run, including incomplete ones, and prunes data no kept run uses,
tolerating up to 20% unused space to avoid rewriting live data on every run.
Retention is decided per run, so a kept recovery point always has every
database file. [Archived chats also need object storage](#archived-chats-need-object-storage).

Because unchanged chunks are shared, keeping more points costs only the data that
differs between them. Remote space is the first full run plus what each later run
added while it is still retained. The local state directory holds restic's cache
(repository metadata), not dumps.

`verify` proves the stored archives are complete and readable. It is not a
database/application recovery drill; rehearse restores separately.

## Metrics

Set `metricsFile` (an absolute path) to have every `run`, `check` and `verify`
rewrite a Prometheus text-format file, for example in a node exporter's
textfile collector directory. It is observation only; leaving it unset changes
nothing. The file is replaced atomically and holds sizes and times, no secrets:

| Metric | Meaning |
| --- | --- |
| `opengeni_backup_last_success_timestamp_seconds{command}` | When `run`, `check` or `verify` last succeeded |
| `opengeni_backup_last_failure_timestamp_seconds{command}` | When it last failed |
| `opengeni_backup_run_duration_seconds` | Wall time of the latest complete run |
| `opengeni_backup_file_bytes{file}` | Size of each stored file before deduplication |
| `opengeni_backup_file_added_bytes{file}` | New, uncompressed bytes each file added |
| `opengeni_backup_file_added_packed_bytes{file}` | What each file added after compression: the run's storage and upload churn |
| `opengeni_backup_repository_bytes` | Bytes the repository holds after the run (restic raw-data statistics) |
| `opengeni_backup_database_bytes{database}` | `pg_database_size` when the run read it |
| `opengeni_backup_relation_bytes{database,relation,part}` | Heap, TOAST and index bytes of each database's 40 largest relations |

A failed run keeps the last complete run's numbers and updates only its failure
time. The sizes are catalog reads by the backup credential after the run;
if one cannot be read, the run still succeeds and the file omits it. A small
`metrics-state.json` in the state directory carries the values between commands.
For example, alert when the newest `run` success is older than a day and a half,
or watch `sum(opengeni_backup_file_added_packed_bytes)` and
`opengeni_backup_database_bytes` for growth.

## Helm

Provision a private PVC for the lock and restic cache, and a Secret with the keys
`config.json`, `pg_service.conf`, `restic-password` and, when used, `restic.env`.
Use the paths from the example above and keep the config timezone equal to the
chart timezone. The Secret mounts under `/etc/opengeni-backup`; state mounts under
`/var/lib/opengeni-backup`. The PVC needs working local POSIX file locks. Run
`init` once before the first scheduled run, for example in a one-off pod using the
same image, Secret and PVC, or from a workstation with the same configuration.

```yaml
backup:
  enabled: true
  existingSecret: opengeni-backup
  existingClaim: opengeni-backup-state
  image:
    digest: sha256:<published-backup-image-digest>
  schedule: "15 3 * * *"
  checkSchedule: "0 12 * * *"
  timeZone: UTC
```

The jobs do not mount application runtime secrets or a Kubernetes service-account
token. No resource caps or additional services are introduced. Concurrency is
blocked per CronJob and across both commands by the shared file lock. Kubernetes
CronJob timezone support is required. For an immediate run, create a Job from
the `<release>-backup-run` CronJob.

## Restore into isolation

Restore never requires the source database to be alive. Provision roles and
install extension binaries required by the source schema on an isolated recovery
PostgreSQL cluster, using the stored `roles.sql` (`restic dump <snapshot>
/roles.sql`) or your provider's normal bootstrap procedure. Review role SQL before
applying it; it can contain privileged roles. Create an empty target database and
add a distinct service, e.g. `recovery`, to the private libpq service file. Never
point it at a running application database.

```sh
bun run deployment:backup restore --config /etc/opengeni-backup/config.json \
  --run latest --database opengeni --target-service recovery --confirm-restore
```

`--run` takes `latest` (the default) or a run id from `list`. Restore rejects
configured source-service names and nonempty targets, streams the archive out of
restic (which authenticates every chunk) and restores it in a single transaction
with `--exit-on-error`. When the run has a `.tables` file, restore feeds one `psql`
transaction the archive's tables and data, then the ordered rows, then the
archive's indexes, constraints, triggers and policies; this reads the archive out
of restic twice. Object ownership, grants, RLS policies and security-definer
function owners are preserved; the recovery login needs permission to restore
objects to the original roles. Missing roles fail the transaction rather than
silently transferring ownership to that login. Let the archive create extensions in
the empty target database. Service aliases are configuration, not proof of
isolation: ensure the target host/database really is separate and has no writers.
Repeat for the other databases into their isolated targets, validate
rows/grants/application behavior, then perform an explicit operational cutover. A
failed restore rolls back its transaction; it does not automatically switch traffic
or start workers.

Extension ownership needs separate attention: PostgreSQL creates extensions and
their member objects under the restore login, rather than restoring their
original owners from the archive. Use the intended original extension-owner role
as the recovery login where supported, and inspect extension-owned
security-definer functions after recovery. Do not assume that reassigning a
bootstrap superuser's objects will work: that role also owns required system
objects. An isolated successful restore proves archive recoverability, not exact
application/security parity without these operator checks.

## Upgrading from the Age format

Earlier versions wrote Age-encrypted dumps through an rclone remote, indexed by
`CURRENT.json`. This version does not read that format. To switch:

1. Keep the Age identity and the old objects for as long as you need their
   recovery points.
2. Create the restic repository under a new prefix, not inside the old one, and
   update the config and secret keys as described above.
3. Run `init`, then `run` and `verify`, before relying on the new points.

An old point can still be restored by hand: stream
`runs/<run id>/<database>.dump.age` from the old prefix (for example with
`rclone cat`), decrypt it with `age --decrypt --identity <identity file>`, and
restore the result with `pg_restore` into an isolated empty database as above.
Delete the old objects once you no longer need them.

## Coverage limits

These are **database-only** backups. Object files, host enrollment identities,
deployment secrets, and sandbox files need their own recovery plan. Old database
references cannot recover an object deleted since the snapshot without storage
versioning or a separate object backup. NATS is reconstructible transport, not
durable conversation truth. Independently captured live PostgreSQL databases
are not a cross-database atomic snapshot. For a coordinated full-system recovery
point, explicitly quiesce writers and use the deployment's recovery procedure.

### Old file versions

With versioning on, a file that Opengeni deletes or replaces leaves an old
version in the bucket. That is what lets a restored database find its files
again. It also means the content of deleted files can still be recovered by
storage administrators, and by anyone holding the app's own storage credential
on Azure and Google Cloud, or on S3 and MinIO if that credential may read object
versions, until the version and any soft-deleted copy of it are gone. Without
versioning, and without the provider's soft delete, a deleted file is gone at
once.

The [AWS](../deploy/terraform/aws/README.md#old-file-versions),
[Azure](../deploy/terraform/azure/README.md#old-file-versions) and
[Google Cloud](../deploy/terraform/gcp/README.md#old-file-versions) Terraform
modules can remove old versions after a recovery window
(`object_storage.old_version_retention_days`). It is unset by default, which
keeps every version. For storage you manage yourself, set the rule on the
bucket. Make the window at least as long as the oldest database copy you may
restore, including manual database snapshots and those this backup runner keeps,
plus the time a recovery takes. On S3, Google Cloud and MinIO the first run
removes every version that is already past it; on Azure existing versions get
the full window.

| Storage | Rule |
| --- | --- |
| Amazon S3 | A lifecycle rule with `NoncurrentVersionExpiration.NoncurrentDays` set to the window, and `Expiration.ExpiredObjectDeleteMarker` |
| Google Cloud Storage | A `Delete` lifecycle rule with `daysSinceNoncurrentTime` set to the window and `isLive: false` |
| Azure Blob | Blob soft delete set to the window, and a management policy that deletes versions one day after creation. Don't put the window in the policy: Azure counts from when the version was written, not from the deletion |
| MinIO | `mc ilm rule add --noncurrent-expire-days 14 --expire-delete-marker <alias>/<bucket>` |

`aws s3api put-bucket-lifecycle-configuration`, `gcloud storage buckets update
--lifecycle-file` and `az storage account management-policy create` replace all
existing rules, so start from the current ones. Limit the rule to Opengeni's
files if the bucket or account holds anything else. The AWS and Google Cloud
modules' rules cover the whole bucket. If you must keep some files for longer,
set a hold or immutability policy on them first.

To recover a file, make its old version the current one again:

```sh
# Amazon S3 and MinIO (add --endpoint-url for MinIO). Lists versions and
# delete markers.
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY"
# Deleted file: remove its latest delete marker, and repeat until a file version
# is the latest. Check the ID: with a version's ID, this command permanently
# deletes that version.
aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id "$DELETE_MARKER_ID"
# Replaced file, up to 5 GB. URL-encode special characters in --copy-source.
aws s3api copy-object --bucket "$BUCKET" --key "$KEY" \
  --copy-source "$BUCKET/$KEY?versionId=$VERSION_ID"
# Replaced file over 5 GB: download the version and upload it again.
aws s3api get-object --bucket "$BUCKET" --key "$KEY" --version-id "$VERSION_ID" ./recovered
aws s3 cp ./recovered "s3://$BUCKET/$KEY"

# Google Cloud Storage. Once the rule has removed the version, find it with
# `ls --soft-deleted` and bring it back with `gcloud storage restore`.
gcloud storage ls --all-versions "gs://$BUCKET/$KEY"
gcloud storage cp "gs://$BUCKET/$KEY#$GENERATION" "gs://$BUCKET/$KEY"

# Azure Blob. Undelete returns the soft-deleted versions; copy the one you need
# the same day, before the policy moves it back.
az storage blob undelete --account-name "$ACCOUNT" --container-name "$CONTAINER" --name "$KEY"
az storage blob list --account-name "$ACCOUNT" --container-name "$CONTAINER" --prefix "$KEY" --include v
az storage blob copy start --account-name "$ACCOUNT" \
  --destination-container "$CONTAINER" --destination-blob "$KEY" \
  --source-uri "https://$ACCOUNT.blob.core.windows.net/$CONTAINER/$KEY?versionid=$VERSION_ID&$READ_SAS"
```

Don't bring back files that were deleted on purpose or had a secret removed.

#### Remove old copies now

A [secret scrub](secrets.md#removing-secrets-from-stored-history) or an urgent deletion removes the current file but
leaves its old versions. Rotate an exposed credential first; that is what makes
the copies harmless. Then remove every old version of the file, but not its
current version if the file still exists:

- **Amazon S3 and MinIO:** delete each old version by its version ID. That is
  permanent.
- **Google Cloud Storage:** a deleted version goes to the bucket's soft delete.
  Set the bucket's soft-delete duration to zero, wait at least 30 seconds,
  delete each old generation, then restore the duration. A copy that is already
  soft-deleted can't be removed early; it goes when its own time runs out.
- **Azure Blob:** a deleted version goes to blob soft delete, for the whole
  window if you set one. Disable the management policy's rule and wait 24 hours
  for any current run to stop, or that run permanently deletes old versions of
  other files too. Undelete the blob if its versions are already soft-deleted,
  turn blob soft delete off, delete each old version by its version ID, then
  turn both settings back on. Don't apply Terraform until you finish: it turns
  them back on. Accounts that allow permanent delete can remove soft-deleted
  versions directly instead.

Then list the file's versions again, including soft-deleted ones, to confirm
what is left.

While soft delete is off, anything else that removes an old version removes it
for good. The Azure module puts both settings back at its next apply. On Google
Cloud, and on storage you manage yourself, restore them by hand: the Google Cloud
module doesn't manage soft delete, so its plan won't show that it is off.

### Archived chats need object storage

An archived chat's database row can point to a bundle and transcript in
object storage instead of holding the chat's history. Bringing it back to live
storage keeps those exact objects for **35 days (840 hours)** from the restore
queue entry. This covers the default daily and weekly recovery points under
normal operation. The window is fixed, not derived from your backup settings.
It applies to new ordinary restores only, not objects already queued or lost.

Protect the object store independently for the full recovery horizon, including
backup failures, longer retention and the time needed to finish a recovery.
A periodic copy can miss short-lived objects. During a drill or point-in-time
recovery, isolate the recovered database and storage from live writers and
cleanup workers. Check that both keys in each recovered chat manifest exist
and match their recorded sizes and SHA-256 digests before resuming service.
Do not let a recovered deletion queue run against the live bucket.

Explicit deletion and applied secret scrubs override this window. Do not
resurrect erased or unredacted data from older backups. Reconcile intervening
deletions and scrubs before allowing access. See the [session storage
lifecycle](session-storage-lifecycle.md#recovery-and-deletion).
