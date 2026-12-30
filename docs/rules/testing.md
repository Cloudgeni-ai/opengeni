# Tests: rules

Read this before you change this area. Background: `packages/testing/src/shared-pg.ts` (header) and `scripts/ci/README.md`.

## Running tests

Unit tests and typechecks do not require Temporal, NATS, Postgres, a sandbox backend, or live model credentials:

The full unit command uses the same test discovery and process isolation as CI.
`bun run test:unit` is fail-fast like CI: after the first failing file it stops
starting new files, and its closing summary states how many planned files were
skipped. Such a run is not full coverage. To cover every file locally, run
`bun run test:unit:all` (the same as `bun run test:unit -- --keep-going`): it
runs every planned file, then lists all failing files with files run versus
planned and exits non-zero if any failed.
For focused checks, use `bun test ./path/to/file.test.ts`; do not run the entire
unit corpus in one shared test process. Prepared-runtime tests, including native
report delivery, remain separate package-contract checks with their required
runtime configuration.

Bun services launched by the test harness ignore implicit checkout `.env` files.
Supply fixture settings through the service environment, or use an explicit
`--env-file` argument when testing dotenv behavior itself.

End-to-end agent runs require the full stack plus valid model and sandbox credentials.

## Changes to the agent loop

A change to the agent loop that must not change behaviour is checked with
`bun scripts/verify-turn-transcripts.ts <baseline checkout>`. It plays the same
scripted chats through both source trees and compares every model request, turn
outcome, event and stored row. Add a scenario in
`scripts/turn-transcripts/scenarios.ts` when a behaviour you touch has none.

## PostgreSQL tests

PostgreSQL tests using `acquireSharedTestDatabase` can use a prestarted disposable
native PostgreSQL with pgvector via `OPENGENI_TEST_PG_NATIVE=1`. It must listen on
`127.0.0.1:61440` with the fixture's `postgres` login/password `x`; the harness
creates its non-superuser app role and isolated migrated database clones. This
opt-in never starts, stops, or removes the server through Docker.
For native PostgreSQL test fixtures, set `OPENGENI_REQUIRE_REAL_DB=1` and
`OPENGENI_TEST_PG_URL` to an isolated pgvector-enabled test cluster's superuser
maintenance URL. The shared harness retains full migrations, restricted app
roles and FORCE-RLS checks; it never starts or stops that external server.
The harness also cleans up after killed or crashed test runs, as part of every
run: each test process's acquisition runs one cleanup pass inside that process
(one at a time per machine), and its last release lets the pass finish for up
to two seconds before stopping it; the next run carries on. Nothing runs as a
separate process, which `bun test --no-orphans` (as in `test:unit`) would kill
when the file ends. A pass drops per-test `og_<label>_<12 hex>` databases whose
recorded owner process is gone (on the Docker fixture also owners from before
the last reboot), unowned ones that stayed idle with no connections for 15
minutes, and migrated templates no run has used for 6 hours beyond the 10 most
recently used (7 days for those), never with FORCE and never failing a test.
`OPENGENI_TEST_PG_PRUNE_TEMPLATES=0` leaves templates alone. Call
`retainTestDatabase` for a database you keep on purpose. Scratch login roles a
test creates on the shared cluster must be named
`opengeni_bypass_<32 hex>` or `migration_<4 digits>_<32 hex>` and recorded with
`recordTestRoleOwner`; the reaper revokes their grants and drops them (and
their memberships) the same way once their test is gone, and template builds
strip grants to them that migrations copy to every privileged role. Each test
process also removes, when it first acquires the cluster, the memberships of
scratch roles whose owner provably died, so a leftover cannot block other
runs' `opengeni_app` provisioning until the reaper gets to it.
Template names depend only on the contents of the migrations and the
files the migration runner and role provisioning load, so worktrees with the
same inputs share one. Notes
go to `reaper.log` beside the harness lock state; `OPENGENI_TEST_PG_REAP=0`
turns it off (it is off under `CI`), and
`bun packages/testing/src/shared-pg.ts --reap [--dry-run]` runs a pass by hand.
See the header of `packages/testing/src/shared-pg.ts`.

`OPENGENI_TEST_PG_PORT` (61000 to 65535, default 61440) selects another shared
Docker server, with its own container, lock and state. It works with a direct
`bun test`; the unit shard runner ignores a caller's value and sets the port
itself, to run role-changing files beside the others.

**When a test file runs alone.** Unit shards run files in parallel, except
those `scripts/ci/run-unit-shard.ts` recognizes as sensitive. A file that reads
a clock and has a `toBeLessThan` bound runs alone, because the bound may be a
duration; a bound on `.status`, a byte length or `indexOf` does not count.
Running alone is costly: it leaves the shard's other CPUs idle. When every
other bound in the file is a count or a size, or a time far above what the file
needs while other tests run, start the file with
`// opengeni:test-bounds-tolerate-load: <reason>`. Remove that line when you add
a tight time bound. `opengeni:test-wall-clock-sensitive` forces a file to run
alone.

**A test that replays the migration ledger needs an explicit timeout.** Calling `migrate()` - or any `acquire*TestDatabase` helper, which builds the shared template through `ensureTemplateBuilt` -> `migrate()` - rebuilds the whole schema against a fresh database. That cost grows with every migration that lands and is unrelated to the size of the file it lives in. CI packs unit shards by measured file time (`scripts/ci/README.md`), but a new or changed file is only estimated, so costly ledger replays can still meet on one shard. Declare a budget above the 30 s shard default (`180_000` is the convention); `bun run check:migration-test-budgets` (a CI guard, always on) fails otherwise and names each site.
