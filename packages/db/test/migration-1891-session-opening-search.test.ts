import { expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createSession, updateSessionTitle } from "@opengeni/db";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { executeMigrationFile, parseBatchedBackfillMigration } from "../src/migrate";

test("the restricted migration owner backfills earlier openings without overwriting live mirrors", async () => {
  const fixture = await acquireRestrictedRuntimeTestDatabase("opening-backfill");
  if (!fixture) throw new Error("Opening-search migration requires real PostgreSQL");
  const runtime = createDb(fixture.appUrl, { searchPath: fixture.schema });
  const owner = postgres(fixture.ownerUrl, { max: 1, connection: { search_path: fixture.schema } });
  try {
    const subjectId = `user:${crypto.randomUUID()}`;
    const { workspaceGrants } = await bootstrapWorkspace(runtime.db, {
      accountExternalSource: "test",
      accountExternalId: subjectId,
      accountName: "Search migration",
      workspaceExternalSource: "test",
      workspaceExternalId: subjectId,
      workspaceName: "Search migration",
      subjectId,
    });
    const { accountId, workspaceId } = workspaceGrants[0]!;
    const create = (initialMessage: string) =>
      createSession(runtime.db, {
        accountId,
        workspaceId,
        initialMessage,
        resources: [],
        metadata: {},
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
    const old = await create("Created before the mirror");
    const live = await create("Created after the mirror");
    await fixture.admin`delete from session_opening_search where session_id=${old.id}::uuid`;
    expect(
      await updateSessionTitle(runtime.db, {
        workspaceId,
        sessionId: live.id,
        title: "Edited title",
        source: "user",
      }),
    ).toMatchObject({ updated: true });
    const documents = async (id: string) => [
      ...(await fixture.admin<
        { document: string }[]
      >`select document from session_opening_search where session_id=${id}::uuid`),
    ];
    expect(await documents(old.id)).toEqual([]);

    const migration = "1891_session_opening_search_backfill.sql";
    const source = await Bun.file(new URL(`../drizzle/${migration}`, import.meta.url)).text();
    const parsed = parseBatchedBackfillMigration(migration, source);
    expect(parsed?.batchSize).toBe(200);
    const [role] =
      await owner`select rolbypassrls,rolsuper from pg_roles where rolname=current_user`;
    expect(role).toMatchObject({ rolbypassrls: false, rolsuper: false });
    await owner.begin(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true)`;
      expect(await tx.unsafe(parsed!.statement)).toHaveLength(0);
    });
    await owner`select set_config('opengeni.session_opening_search_resume',
      md5('other_schema') || 'ffffffff-ffff-ffff-ffff-ffffffffffff', false)`;
    await executeMigrationFile(owner, migration, source);
    await executeMigrationFile(owner, migration, source);

    expect(await documents(old.id)).toEqual([
      { document: `${old.title ?? ""}\nCreated before the mirror` },
    ]);
    expect(await documents(live.id)).toEqual([
      { document: "Edited title\nCreated after the mirror" },
    ]);
  } finally {
    await owner.end();
    await runtime.close();
    await fixture.release();
  }
}, 180_000);

test("the opening mirror pins the actual data schema before temporary relations", async () => {
  const fixture = await acquireRestrictedRuntimeTestDatabase("opening-mirror-path", "search_data");
  if (!fixture) throw new Error("Opening-search migration requires real PostgreSQL");
  try {
    const [routine] = await fixture.admin<{ pinned: boolean }[]>`
      select pg_catalog.format('search_path=pg_catalog, %I, pg_temp', n.nspname)
        = any(p.proconfig) as pinned
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = ${fixture.schema} and p.proname = 'mirror_session_opening_search'
    `;
    expect(routine).toEqual({ pinned: true });
  } finally {
    await fixture.release();
  }
}, 180_000);
