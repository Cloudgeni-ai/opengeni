import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionSkills } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, createSession, getSession, type DbClient } from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 2035-2039: the contract step of session Skill sets (1860). The database
// stops before 2035 holding what earlier releases wrote: rows with only
// inline folders (before 1860) and rows with a set plus the same folders
// inline (1860 onwards). After migrating, every row names a set and holds no
// inline copy, every reader returns the folders it returned before, and a
// previous-release write leaves no inline copy behind.
const firstMigration = "2035_session_skills_inline_contract.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("session-skills-inline-contract");
  if (!owned) throw new Error("Real PostgreSQL is required for the inline Skill contract");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-skills-inline-contract-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < firstMigration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

function folders(name: string) {
  return [
    {
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n${"Step. ".repeat(2_000)}`,
        },
        { path: "notes/ü.md", content: `Non-ASCII stays exact: æøå 🚀 ${name}` },
      ],
    },
  ];
}

describe.skipIf(!realDatabase)("2035-2039 session Skill folders leave sessions", () => {
  test("moves every inline copy to its set in batches, losslessly, and keeps later writes clean", async () => {
    const admin = owned!.admin;
    const grant = async (label: string) => {
      const access = await bootstrapWorkspace(client!.db, {
        accountExternalSource: "skills-inline-contract-test",
        accountExternalId: crypto.randomUUID(),
        accountName: label,
        workspaceExternalSource: "skills-inline-contract-test",
        workspaceExternalId: crypto.randomUUID(),
        workspaceName: label,
        subjectId: `user:${label}`,
      });
      return { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
    };
    const first = await grant("first");
    const second = await grant("second");
    // Raw SQL: the schema describes head, and this database stops before 2035.
    const insertSessions = async (
      scope: { accountId: string; workspaceId: string },
      count: number,
      skills: unknown[],
      withSet: boolean,
    ) =>
      await admin.begin(async (tx) => {
        await tx`
          select set_config('opengeni.account_id', ${scope.accountId}, true),
            set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
        const ids = await tx<{ id: string }[]>`
          insert into sessions (
            account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
            sandbox_backend, sandbox_group_id, tool_policy, metadata, skills
          )
          select ${scope.accountId}, ${scope.workspaceId}, 'chat ' || n, 'test-model', 'medium',
            'standard', 'none', gen_random_uuid(),
            jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
            '{}'::jsonb, ${tx.json(skills as never)}
          from generate_series(1, ${count}::integer) n
          returning id`;
        if (withSet && skills.length > 0) {
          // What 1860 onwards writes: the set, then the digest with the copy.
          await tx`
            insert into session_skill_sets (account_id, workspace_id, digest, skills)
            select ${scope.accountId}, ${scope.workspaceId},
              encode(sha256(convert_to(value.skills::text, 'UTF8')), 'hex'), value.skills
            from (select ${tx.json(skills as never)}::jsonb as skills) value
            on conflict do nothing`;
          await tx`
            update sessions
            set skill_set_digest = encode(sha256(convert_to(skills::text, 'UTF8')), 'hex')
            where id = any(${ids.map((row) => row.id)}::uuid[])`;
        }
        return ids.map((row) => row.id);
      });

    const legacy = folders("legacy");
    const shared = folders("shared");
    // More rows than one batch of 2037, in both workspaces, so the fill loops
    // and creates one set per workspace for the same folders.
    const legacyFirst = await insertSessions(first, 260, legacy, false);
    const legacySecond = await insertSessions(second, 3, legacy, false);
    const dualWritten = await insertSessions(first, 150, shared, true);
    const empty = await insertSessions(first, 2, [], false);
    const expected = new Map<string, unknown[]>();
    for (const id of [...legacyFirst, ...legacySecond]) expected.set(id, legacy);
    for (const id of dualWritten) expected.set(id, shared);
    for (const id of empty) expected.set(id, []);
    const textBefore = new Map(
      (
        await admin<{ id: string; text: string }[]>`
          select id, skills::text as text from sessions
          where id = any(${[...expected.keys()]}::uuid[])`
      ).map((row) => [row.id, row.text]),
    );

    await migrate(owned!.ownerUrl);

    const rows = await admin<
      {
        id: string;
        workspace_id: string;
        inline: string;
        digest: string | null;
        set_text: string | null;
      }[]
    >`
      select s.id, s.workspace_id, s.skills::text as inline, s.skill_set_digest as digest,
        set.skills::text as set_text
      from sessions s
      left join session_skill_sets set
        on set.workspace_id = s.workspace_id and set.digest = s.skill_set_digest
      where s.id = any(${[...expected.keys()]}::uuid[])`;
    expect(rows).toHaveLength(expected.size);
    for (const row of rows) {
      expect(row.inline).toBe("[]");
      if ((expected.get(row.id) ?? []).length === 0) {
        expect(row.digest).toBeNull();
        continue;
      }
      // The set holds byte for byte the jsonb the row held inline.
      expect(row.set_text).toBe(textBefore.get(row.id)!);
      expect(row.digest).toBe(createHash("sha256").update(row.set_text!, "utf8").digest("hex"));
    }
    const sets = await admin<{ workspace_id: string; count: number }[]>`
      select workspace_id, count(*)::integer as count from session_skill_sets
      where workspace_id in (${first.workspaceId}, ${second.workspaceId})
      group by workspace_id order by count desc`;
    expect([...sets]).toEqual([
      { workspace_id: first.workspaceId, count: 2 },
      { workspace_id: second.workspaceId, count: 1 },
    ]);
    for (const [id, skills] of expected) {
      const workspaceId = legacySecond.includes(id) ? second.workspaceId : first.workspaceId;
      expect((await getSession(client!.db, workspaceId, id))?.skills).toEqual(
        SessionSkills.parse(skills),
      );
    }
    const policies = await admin<{ policyname: string }[]>`
      select policyname from pg_policies where policyname like '%inline_skills_backfill'`;
    expect(policies.map((row) => row.policyname)).toEqual([]);

    // A previous release still writes the copy with its set; it is dropped as written.
    const [renamed] = dualWritten;
    const replacement = folders("replacement");
    await admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${first.accountId}, true),
          set_config('opengeni.workspace_id', ${first.workspaceId}, true)`;
      await tx`
        insert into session_skill_sets (account_id, workspace_id, digest, skills)
        select ${first.accountId}, ${first.workspaceId},
          encode(sha256(convert_to(value.skills::text, 'UTF8')), 'hex'), value.skills
        from (select ${tx.json(replacement as never)}::jsonb as skills) value
        on conflict do nothing`;
      await tx`
        update sessions set skills = value.skills,
          skill_set_digest = encode(sha256(convert_to(value.skills::text, 'UTF8')), 'hex')
        from (select ${tx.json(replacement as never)}::jsonb as skills) value
        where id = ${renamed!}`;
    });
    const [afterPrevious] = await admin<{ inline: string }[]>`
      select skills::text as inline from sessions where id = ${renamed!}`;
    expect(afterPrevious!.inline).toBe("[]");
    expect((await getSession(client!.db, first.workspaceId, renamed!))?.skills).toEqual(
      SessionSkills.parse(replacement),
    );

    // This release writes no copy at all.
    const created = await createSession(client!.db, {
      accountId: first.accountId,
      workspaceId: first.workspaceId,
      initialMessage: "new chat",
      metadata: {},
      resources: [],
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      skills: shared as never,
    });
    expect(created.skills).toEqual(SessionSkills.parse(shared));
    const [stored] = await admin<{ inline: string; digest: string | null }[]>`
      select skills::text as inline, skill_set_digest as digest from sessions where id = ${created.id}`;
    expect(stored).toEqual({
      inline: "[]",
      digest: rows.find((row) => row.id === renamed)!.digest,
    });
  }, 600_000);
});
