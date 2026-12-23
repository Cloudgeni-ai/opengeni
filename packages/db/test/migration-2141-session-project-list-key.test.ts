import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createChannel,
  createDb,
  createSession,
  type DbClient,
  deleteChannel,
  ensureManagedAccessForUser,
  listSessionProjectPreviewsForSubject,
  transitionSessionVisibility,
  withSessionRlsActorContext,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const source = join(import.meta.dir, "../drizzle");
const prefixes: string[] = [];
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;

/** Migrates through the files before `end`, as a deployment stopped there would. */
async function migrateBefore(end: string) {
  const prefix = await mkdtemp(join(tmpdir(), "opengeni-project-list-key-"));
  prefixes.push(prefix);
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < end) await copyFile(join(source, name), join(prefix, name));
  }
  await migrate(owned!.ownerUrl, undefined, { migrationsDirectory: prefix });
}

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("project-list-key");
  if (!owned) throw new Error("Real PostgreSQL is required for the project list key fill");
  await migrateBefore("2141_");
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  for (const prefix of prefixes) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("2141-2146 session_event_cursors.project_list_key", () => {
  test("fills existing chats while writers continue, then follows every change of a session", async () => {
    const admin = owned!.admin;
    const db = client!.db;
    const userId = crypto.randomUUID();
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "Project list key",
    });
    const grant = access.workspaceGrants.find(
      (item) => item.workspaceId === access.defaultWorkspaceId,
    )!;
    const { accountId, workspaceId, subjectId } = grant;
    const project = async (name: string) =>
      (await createChannel(db, { accountId, workspaceId, name })).id;
    const first = await project("First");
    const second = await project("Second");

    const write = async <T>(run: (tx: postgres.TransactionSql) => Promise<T>) =>
      await admin.begin(async (tx) => {
        await tx`
          select set_config('opengeni.session_variable_set_attachments_v1', '1', true),
            set_config('opengeni.account_id', ${accountId}, true),
            set_config('opengeni.workspace_id', ${workspaceId}, true),
            pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspaceId}, 0))`;
        return await run(tx);
      });
    const chat = async (
      options: { channelId?: string; parentSessionId?: string; onlyMe?: boolean } = {},
    ) => {
      const create = async () =>
        await createSession(db, {
          accountId,
          workspaceId,
          initialMessage: "chat",
          resources: [],
          metadata: {},
          model: "test-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          ...(options.channelId ? { channelId: options.channelId } : {}),
          ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
          ...(options.onlyMe
            ? {
                visibility: "user_private" as const,
                subjectId,
                createdBy: { kind: "subject" as const, subjectId },
              }
            : {}),
        });
      const created = options.onlyMe
        ? await withSessionRlsActorContext({ subjectId }, create)
        : await create();
      return created.id;
    };
    const archive = async (id: string) =>
      await write((tx) => tx`update sessions set archived_at = now() where id = ${id}`);

    /** Every stored key next to the one its session's columns call for. */
    const keys = async () => {
      const rows = await admin<
        {
          id: string;
          key: string | null;
          channel_id: string | null;
          listed: boolean;
          visibility: string;
          owner: string | null;
        }[]
      >`
        select s.id, c.project_list_key as key, s.channel_id, s.visibility,
          s.owner_organization_membership_id::text || ':' || s.owner_subject_id as owner,
          s.parent_session_id is null and s.archived_at is null
            and s.content_archive_state is null and s.site_access_root_id is null as listed
        from sessions s join session_event_cursors c on c.session_id = s.id
        where s.workspace_id = ${workspaceId}`;
      for (const row of rows) {
        const expected =
          !row.channel_id || !row.listed
            ? null
            : row.visibility === "workspace_shared"
              ? row.channel_id
              : `${row.channel_id}:${row.owner}`;
        expect({ id: row.id, key: row.key }).toEqual({ id: row.id, key: expected });
      }
      return new Map(rows.map((row) => [row.id, row.key]));
    };
    const previews = async () =>
      await listSessionProjectPreviewsForSubject(db, workspaceId, {
        subjectId,
        channelIds: [first, second],
        limit: 5,
      });

    // Written by the release before the key.
    const shared = await chat({ channelId: first });
    const onlyMe = await chat({ channelId: first, onlyMe: true });
    const noProject = await chat();
    const child = await chat({ channelId: first, parentSessionId: shared });
    const archived = await chat({ channelId: first });
    await archive(archived);
    const moving = await chat({ channelId: first });
    // More than two of the fill's batches.
    await write(
      (tx) => tx`
        insert into sessions (
          account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
          sandbox_backend, sandbox_group_id, tool_policy, metadata, channel_id
        )
        select ${accountId}, ${workspaceId}, 'bulk ' || n, 'test-model', 'medium', 'standard',
          'none', gen_random_uuid(),
          jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null), '{}'::jsonb,
          ${second}
        from generate_series(1, 1100) n`,
    );
    expect(await previews()).toEqual({ available: false, projects: [] });

    // Both policies are in place before a write is held open: adding one waits
    // for writers and gives up after its lock timeout.
    await migrateBefore("2143_");
    // The key follows writes at once, before the fill has reached older chats.
    const between = await chat({ channelId: second });
    const read = async (id: string) =>
      (
        await admin<{ key: string | null }[]>`
          select project_list_key as key from session_event_cursors where session_id = ${id}`
      )[0]!.key;
    expect(await read(between)).toBe(second);
    expect(await read(shared)).toBeNull();
    expect(await previews()).toEqual({ available: false, projects: [] });

    const activity = async () =>
      (
        await admin<{ activity: string }[]>`
          select string_agg(
            s.id::text || ':' || s.activity_xid::text || ':' || c.activity_xid::text
              || ':' || c.activity_at::text,
            ',' order by s.id) as activity
          from sessions s join session_event_cursors c on c.session_id = s.id
          where s.workspace_id = ${workspaceId} and s.id <> ${moving}`
      )[0]!.activity;
    const before = await activity();
    // A move still open while the fill reaches that chat: the fill must wait
    // for it, and the moved chat must end under its new project.
    let commitMove = () => {};
    const moveMayCommit = new Promise<void>((resolve) => {
      commitMove = resolve;
    });
    let moved = () => {};
    const moveWritten = new Promise<void>((resolve) => {
      moved = resolve;
    });
    const move = write(async (tx) => {
      await tx`update sessions set channel_id = ${second} where id = ${moving}`;
      moved();
      await moveMayCommit;
    });
    await moveWritten;
    const filling = migrateBefore("2144_");
    let fillWaited = false;
    for (let attempt = 0; attempt < 400 && !fillWaited; attempt += 1) {
      const [waiting] = await admin<{ waiting: boolean }[]>`
        select exists (select from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%session_project_list_key_resume%') as waiting`;
      fillWaited = waiting!.waiting;
      if (!fillWaited) await Bun.sleep(10);
    }
    commitMove();
    await move;
    await filling;
    expect(fillWaited).toBe(true);
    expect(await previews()).toEqual({ available: false, projects: [] });
    // Each batch seeks to where the last one stopped, as the owner row security
    // applies to, rather than filtering every chat before it.
    const [fill] = (await readdir(source)).filter((name) => name.startsWith("2143_"));
    const batch = await readFile(join(source, fill!), "utf8");
    const ownerSql = postgres(owned!.ownerUrl, { max: 1 });
    try {
      const plan = await ownerSql.begin(async (tx) => {
        await tx`set local enable_seqscan = off`;
        await tx`set local enable_bitmapscan = off`;
        await tx`set local enable_sort = off`;
        return await tx.unsafe(`explain (costs off) ${batch}`);
      });
      const lines = plan.map((row) => String(row["QUERY PLAN"]));
      const seek = lines.find((line) => line.includes("Index Cond: (id >="));
      expect({ seek: seek !== undefined, plan: seek ? [] : lines }).toEqual({
        seek: true,
        plan: [],
      });
    } finally {
      await ownerSql.end();
    }
    await migrate(owned!.ownerUrl);

    const filled = await keys();
    expect(filled.get(shared)).toBe(first);
    expect(filled.get(onlyMe)).toStartWith(`${first}:`);
    expect(filled.get(onlyMe)).toEndWith(`:${subjectId}`);
    expect(filled.get(moving)).toBe(second);
    expect(filled.get(noProject)).toBeNull();
    expect(filled.get(child)).toBeNull();
    expect(filled.get(archived)).toBeNull();
    expect([...filled.values()].filter((key) => key === second)).toHaveLength(1102);
    // The fill moves no chat in any list.
    expect(await activity()).toBe(before);

    const [state] = await admin<{ policies: number; forced: boolean; valid: boolean }[]>`
      select (select count(*)::int from pg_policy
          where polname = 'session_project_list_key_backfill') as policies,
        (select bool_and(relforcerowsecurity) from pg_class
          where oid in ('sessions'::regclass, 'session_event_cursors'::regclass)) as forced,
        (select indisvalid from pg_index
          where indexrelid = 'session_event_cursors_project_list_idx'::regclass) as valid`;
    expect(state).toEqual({ policies: 0, forced: true, valid: true });
    const ready = await previews();
    expect(ready.available).toBe(true);
    expect(ready.projects[0]!.sessions.map((session) => session.id)).toEqual([onlyMe, shared]);
    expect(ready.projects[1]!.sessions).toHaveLength(5);

    // Each column the key is derived from, changed alone and then back. Rolled
    // back, with the table's other triggers and owner references out of the way.
    const mirrored = async (id: string, change: string, back: string) => {
      const seen: (string | null)[] = [];
      const undo = new Error("undo");
      await write(async (tx) => {
        await tx.unsafe(`
          alter table sessions disable trigger user;
          alter table sessions enable trigger sessions_mirror_project_list_key_to_event_cursor;
          alter table sessions drop constraint sessions_owner_organization_membership_fk;
          alter table sessions drop constraint sessions_owner_subject_account_fk`);
        for (const values of [change, back]) {
          await tx.unsafe(`update sessions set ${values} where id = '${id}'`);
          const [row] = await tx<{ key: string | null }[]>`
            select project_list_key as key from session_event_cursors where session_id = ${id}`;
          seen.push(row!.key);
        }
        throw undo;
      }).catch((error: unknown) => {
        if (error !== undo) throw error;
      });
      return seen;
    };
    for (const [change, back] of [
      ["channel_id = null", `channel_id = '${first}'`],
      [`parent_session_id = '${between}'`, "parent_session_id = null"],
      ["archived_at = now()", "archived_at = null"],
      [
        "content_archive_state = 'archiving', content_archive_started_at = now(), content_archive = '{}'",
        "content_archive_state = null, content_archive_started_at = null, content_archive = null",
      ],
      [`site_access_root_id = '${between}'`, "site_access_root_id = null"],
    ] as const)
      expect([change, ...(await mirrored(shared, change, back))]).toEqual([change, null, first]);
    const [, membershipId, owner] = /^[^:]+:([^:]+):(.+)$/.exec(filled.get(onlyMe)!)!;
    const otherId = crypto.randomUUID();
    expect(
      await mirrored(
        onlyMe,
        `owner_organization_membership_id = '${otherId}'`,
        `owner_organization_membership_id = '${membershipId}'`,
      ),
    ).toEqual([`${first}:${otherId}:${owner}`, filled.get(onlyMe)!]);
    expect(
      await mirrored(onlyMe, "owner_subject_id = 'user:other'", `owner_subject_id = '${owner}'`),
    ).toEqual([`${first}:${membershipId}:user:other`, filled.get(onlyMe)!]);
    expect(
      await mirrored(onlyMe, "visibility = 'workspace_shared'", "visibility = 'user_private'"),
    ).toEqual([first, filled.get(onlyMe)!]);
    await write(async (tx) => {
      await tx`update sessions set channel_id = ${second} where id = ${shared}`;
      await tx`update sessions set archived_at = null where id = ${archived}`;
      await tx`update sessions set channel_id = ${first} where id = ${noProject}`;
    });
    const written = await keys();
    expect(written.get(shared)).toBe(second);
    expect(written.get(archived)).toBe(first);
    expect(written.get(noProject)).toBe(first);
    await archive(shared);
    expect((await keys()).get(shared)).toBeNull();
    const [authority] = await admin<{ epoch: number }[]>`
      select authority_epoch::int as epoch from sessions where id = ${onlyMe}`;
    await transitionSessionVisibility(db, {
      workspaceId,
      sessionId: onlyMe,
      actorSubjectId: subjectId,
      targetVisibility: "workspace_shared",
      expectedAuthorityEpoch: authority!.epoch,
      operationKey: "share-only-me",
    });
    expect((await keys()).get(onlyMe)).toBe(first);
    await deleteChannel(db, workspaceId, first);
    const detached = await keys();
    expect(detached.get(archived)).toBeNull();
    expect(detached.get(onlyMe)).toBeNull();

    // Only a write with triggers off can leave a differing key. The next
    // change of one of those columns repairs that chat, and the statement in
    // docs/run-lifecycle.md repairs all.
    const spoil = () =>
      write(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update session_event_cursors set project_list_key = 'stale' where session_id = ${between}`;
      });
    const correct = await keys();
    await spoil();
    const docs = await readFile(join(import.meta.dir, "../../../docs/run-lifecycle.md"), "utf8");
    const repair = [...docs.matchAll(/```sql\n([\s\S]*?)```/g)]
      .map((block) => block[1]!)
      .find((sql) => sql.includes("SET project_list_key"))!;
    expect((await admin.unsafe(repair)).count).toBe(1);
    expect(await keys()).toEqual(correct);
    await spoil();
    expect(await read(between)).toBe("stale");
    await archive(between);
    expect(await read(between)).toBeNull();
  }, 600_000);
});
