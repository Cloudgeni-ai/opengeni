import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { SessionSkills } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  withWorkspaceRls,
  type DbClient,
} from "../src";
import { executeMigrationFile, migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import * as schema from "../src/schema";

// 1863-1865 finish moving session Skill folders to shared sets: sessions
// written before 1860 (inline only) and by the release with 1860 (inline and
// a set) end with no inline copy, every session names its workspace's set,
// and every reader returns exactly the folders it returned before. Run as the
// NOSUPERUSER NOBYPASSRLS owner, as production migrates, so FORCE row-level
// security binds the backfill.

const FIRST = "1863_session_skill_sets_contract.sql";
const BACKFILL = "1865_session_skill_sets_backfill.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const subjectId = "user:session-skill-sets-backfill";

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let before: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("session-skill-sets-backfill");
  if (!owned) {
    if (requireRealDatabase) throw new Error("1865 PostgreSQL fixture is unavailable");
    return;
  }
  const source = join(import.meta.dir, "../drizzle");
  before = await mkdtemp(join(tmpdir(), "opengeni-before-1863-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < FIRST)
      await copyFile(join(source, name), join(before, name));
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production.
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: before });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

function skillFolders(...names: string[]) {
  return SessionSkills.parse(
    names.map((name) => ({
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n# ${name}\n\n${"Step. ".repeat(800)}`,
        },
        { path: "notes.md", content: `æøå ü 🚀 ${name}` },
      ],
    })),
  );
}

async function workspace(name: string) {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "session-skill-sets-backfill",
    accountExternalId: crypto.randomUUID(),
    accountName: name,
    workspaceExternalSource: "session-skill-sets-backfill",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: name,
    subjectId,
  });
  return { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

async function session(target: Workspace, skills: unknown[] = []) {
  return await createSession(client!.db, {
    ...target,
    initialMessage: "Skill sets backfill",
    metadata: {},
    resources: [],
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    skills: skills as never,
  });
}

/** Write folders inline only, as binaries that predate 1860 did (same column, same driver). */
async function writeInline(target: { workspaceId: string; id: string }, skills: unknown[]) {
  await withWorkspaceRls(client!.db, target.workspaceId, (db) =>
    db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${target.workspaceId}::text, 0))`,
      );
      const updated = await tx
        .update(schema.sessionSkillColumns)
        .set({ skills: skills as never })
        .where(
          and(
            eq(schema.sessionSkillColumns.workspaceId, target.workspaceId),
            eq(schema.sessionSkillColumns.id, target.id),
          ),
        )
        .returning({ id: schema.sessionSkillColumns.id });
      if (updated.length !== 1) throw new Error("inline write matched no session");
    }),
  );
}

describe("1863-1865 session Skill sets", () => {
  test("moves every inline copy to its workspace's shared set without changing what readers return", async () => {
    if (!owned || !client) return;
    const first = skillFolders("first", "second");
    const other = skillFolders("other");
    const a = await workspace("Backfill A");
    const b = await workspace("Backfill B");
    const legacy = [await session(a), await session(a), await session(a), await session(b)];
    await writeInline(legacy[0]!, first);
    await writeInline(legacy[1]!, first);
    await writeInline(legacy[2]!, other);
    await writeInline(legacy[3]!, first);
    // A row the release with 1860 wrote: a set and the same folders inline.
    const dual = await session(a, first);
    await writeInline(dual, first);
    const empty = await session(b);
    const all = [...legacy, dual, empty];
    const read = async () =>
      await Promise.all(
        all.map(async (row) =>
          JSON.stringify((await getSession(client!.db, row.workspaceId, row.id))?.skills),
        ),
      );
    const beforeMove = await read();
    expect(beforeMove.map((value) => JSON.parse(value))).toEqual([
      first,
      first,
      other,
      first,
      first,
      [],
    ]);

    await migrate(owned.ownerUrl);

    const rows = await owned.admin<
      { id: string; workspace_id: string; digest: string | null; inline: unknown[] }[]
    >`select id, workspace_id, skill_set_digest as digest, skills as inline from sessions
      where id = any(${all.map((row) => row.id)}::uuid[])`;
    expect(rows.every((row) => row.inline.length === 0)).toBe(true);
    const digest = new Map(rows.map((row) => [row.id, row.digest]));
    expect(digest.get(legacy[0]!.id)).toBe(digest.get(dual.id)!);
    expect(digest.get(legacy[1]!.id)).toBe(digest.get(dual.id)!);
    expect(digest.get(legacy[2]!.id)).not.toBe(digest.get(dual.id)!);
    expect(digest.get(legacy[3]!.id)).toBe(digest.get(dual.id)!);
    expect(digest.get(empty.id)).toBeNull();
    const sets = await owned.admin<{ workspace_id: string; count: number }[]>`
      select workspace_id, count(*)::int as count from session_skill_sets
      where workspace_id = any(${[a.workspaceId, b.workspaceId]}::uuid[]) group by workspace_id`;
    expect(Object.fromEntries(sets.map((row) => [row.workspace_id, row.count]))).toEqual({
      [a.workspaceId]: 2,
      [b.workspaceId]: 1,
    });
    // Byte for byte what readers returned before the move.
    expect(await read()).toEqual(beforeMove);

    // Running it again finds nothing left to move.
    const backfillText = await readFile(join(import.meta.dir, "../drizzle", BACKFILL), "utf8");
    const ownerSql = (await import("postgres")).default(owned.ownerUrl, { max: 1 });
    try {
      await executeMigrationFile(ownerSql, BACKFILL, backfillText);
    } finally {
      await ownerSql.end();
    }
    expect(await read()).toEqual(beforeMove);
  }, 300_000);

  test("the scheduled-run fence and the meeting summary guard read sets", async () => {
    if (!owned) return;
    const [definitions] = await owned.admin<
      { fence: string; meeting: string; authority: string }[]
    >`
      select pg_get_functiondef('fence_scheduled_task_run_connection_session_identity()'::regprocedure) as fence,
        pg_get_functiondef('guard_meeting_summary_session_shape()'::regprocedure) as meeting,
        pg_get_functiondef('guard_session_authority_write()'::regprocedure) as authority`;
    expect(definitions!.fence).toContain("session_row.skill_set_digest IS NULL");
    expect(definitions!.meeting).toContain("NEW.skills, NEW.skill_set_digest,");
    expect(definitions!.meeting).toContain("OLD.skills, OLD.skill_set_digest,");
    expect(definitions!.authority).toContain(
      "AND NEW.skills='[]'::jsonb AND NEW.skill_set_digest IS NULL",
    );
    const [trigger] = await owned.admin<{ present: boolean }[]>`
      select exists (select from pg_trigger where tgrelid = 'sessions'::regclass
        and tgname = 'sessions_skill_set_stale_v1') as present`;
    expect(trigger).toEqual({ present: false });
  });
});
