import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { SessionSkills } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEventsWithLockedSessionUpdate,
  bootstrapWorkspace,
  createDb,
  createSession,
  deleteSessionTreeIfQuiescent,
  discardUninitializedSessionShell,
  getSession,
  getSessionLineage,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../src/index";
import * as schema from "../src/schema";
import { collectSessionSkillSets, storeSessionSkillSet } from "../src/session-skill-sets";

// Session Skill sets (migration 1860): a session's Skill folders are stored
// once per workspace and named by digest, so sessions, children and repeated
// chats with the same folders share one row, and every reader still returns
// exactly the folders the session was given, in order.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-skill-sets");
  if (!acquired) throw new Error("Real PostgreSQL required");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

function skillFolders(...names: string[]) {
  return SessionSkills.parse(
    names.map((name) => ({
      files: [
        {
          path: "SKILL.md",
          content: `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n# ${name}\n\n${"Step. ".repeat(1_000)}`,
        },
        { path: "notes/ü-and-emoji.md", content: `Non-ASCII stays exact: æøå ü 🚀 ${name}` },
      ],
    })),
  );
}

async function workspace() {
  const id = crypto.randomUUID();
  return (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: id,
      accountName: "Skill sets",
      workspaceExternalSource: "test",
      workspaceExternalId: id,
      workspaceName: "Skill sets",
      subjectId: `test:${id}`,
    })
  ).workspaceGrants[0]!;
}

type Grant = Awaited<ReturnType<typeof workspace>>;

function sessionInput(grant: Grant, skills: unknown[]) {
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Skill sets",
    metadata: {},
    resources: [],
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    skills: skills as never,
    ownerSubjectId: grant.subjectId,
  };
}

/** Write folders inline only, as the code before sets did (same column, same driver). */
async function writeInline(workspaceId: string, sessionId: string, skills: unknown[]) {
  await withWorkspaceRls(client.db, workspaceId, (db) =>
    db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspaceId}::text, 0))`,
      );
      const updated = await tx
        .update(schema.sessionSkillColumns)
        .set({ skills: skills as never })
        .where(
          and(
            eq(schema.sessionSkillColumns.workspaceId, workspaceId),
            eq(schema.sessionSkillColumns.id, sessionId),
          ),
        )
        .returning({ id: schema.sessionSkillColumns.id });
      if (updated.length !== 1) throw new Error("inline write matched no session");
    }),
  );
}

/** The SQLSTATE `run` fails with, or null when it succeeds. */
async function errorCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? null;
  }
}

async function storedRows(workspaceId: string) {
  const sets = await shared.admin<{ digest: string; skills: unknown[] }[]>`
    select digest, skills from session_skill_sets where workspace_id = ${workspaceId}
    order by created_at, digest`;
  const sessions = await shared.admin<
    { id: string; skill_set_digest: string | null; inline: unknown[] }[]
  >`select id, skill_set_digest, skills as inline from sessions where workspace_id = ${workspaceId}`;
  return { sets, sessions: new Map(sessions.map((row) => [row.id, row])) };
}

test("sessions, children and repeated chats with the same folders share one set", async () => {
  const grant = await workspace();
  const skills = skillFolders("release-notes", "incident-review");
  const parent = await createSession(client.db, sessionInput(grant, skills));
  const child = await createSession(client.db, {
    ...sessionInput(grant, skills),
    parentSessionId: parent.id,
  });
  const again = await createSession(client.db, sessionInput(grant, skills));
  const reordered = await createSession(client.db, sessionInput(grant, [...skills].reverse()));
  const none = await createSession(client.db, sessionInput(grant, []));

  for (const session of [parent, child, again]) expect(session.skills).toEqual(skills);
  expect(reordered.skills).toEqual([...skills].reverse());
  expect(none.skills).toEqual([]);
  for (const session of [parent, child, again, reordered, none]) {
    expect((await getSession(client.db, grant.workspaceId, session.id))?.skills).toEqual(
      session.skills,
    );
  }
  const lineage = await getSessionLineage(client.db, grant.workspaceId, parent.id);
  expect(lineage?.children.map((node) => node.session.skills)).toEqual([skills]);

  const { sets, sessions } = await storedRows(grant.workspaceId);
  // Order is part of the value: the reordered chat has its own set.
  expect(sets).toHaveLength(2);
  const [shared_, reversed] = [sessions.get(parent.id)!, sessions.get(reordered.id)!];
  expect(sessions.get(child.id)!.skill_set_digest).toBe(shared_.skill_set_digest);
  expect(sessions.get(again.id)!.skill_set_digest).toBe(shared_.skill_set_digest);
  expect(reversed.skill_set_digest).not.toBe(shared_.skill_set_digest);
  expect(sessions.get(none.id)!.skill_set_digest).toBeNull();
  // No session keeps an inline copy.
  for (const row of sessions.values()) expect(row.inline).toEqual([]);
  // The set holds exactly the jsonb the session held inline before sets:
  // write the same folders inline the way that code did and compare the text.
  await writeInline(grant.workspaceId, none.id, skills);
  const [byteCheck] = await shared.admin<{ same: boolean }[]>`
    select inline_row.skills::text = set.skills::text as same
    from sessions session
    join session_skill_sets set
      on set.workspace_id = session.workspace_id and set.digest = session.skill_set_digest
    join sessions inline_row on inline_row.id = ${none.id}
    where session.id = ${parent.id}`;
  expect(byteCheck).toEqual({ same: true });
});

test("a session written before sets reads its inline folders", async () => {
  const grant = await workspace();
  const skills = skillFolders("legacy");
  const session = await createSession(client.db, sessionInput(grant, []));
  // What a binary that predates migration 1860 writes.
  await shared.admin`update sessions set skills = ${shared.admin.json(skills as never)}
    where id = ${session.id}`;
  expect((await getSession(client.db, grant.workspaceId, session.id))?.skills).toEqual(skills);
});

test("replacing a session's folders collects the set nothing else names", async () => {
  const grant = await workspace();
  const first = skillFolders("first");
  const second = skillFolders("second");
  const kept = await createSession(client.db, sessionInput(grant, first));
  const moving = await createSession(client.db, sessionInput(grant, first));
  const alone = await createSession(client.db, sessionInput(grant, second));
  const replace = (sessionId: string, skills: unknown[]) =>
    appendSessionEventsWithLockedSessionUpdate(
      client.db,
      grant.workspaceId,
      sessionId,
      (session) => ({
        events: [
          {
            type: "session.skills.updated" as const,
            payload: {
              before: session.skills.map((skill) => skill.name),
              after: (skills as { name: string }[]).map((skill) => skill.name),
              version: (session.toolPolicyVersion ?? 1) + 1,
              effectiveFrom: "next_attempt",
            },
          },
        ],
        update: {
          skills: skills as never,
          toolPolicyVersion: (session.toolPolicyVersion ?? 1) + 1,
          expectedToolPolicyVersion: session.toolPolicyVersion ?? 1,
        },
      }),
      { activity: "semantic" },
    );

  await replace(moving.id, second);
  // `first` stays for `kept`; `second` is now shared.
  expect((await storedRows(grant.workspaceId)).sets).toHaveLength(2);
  await replace(alone.id, []);
  await replace(moving.id, []);
  const after = await storedRows(grant.workspaceId);
  expect(after.sets.map((set) => set.skills)).toEqual([first]);
  expect(after.sessions.get(moving.id)).toMatchObject({ skill_set_digest: null, inline: [] });
  expect((await getSession(client.db, grant.workspaceId, kept.id))?.skills).toEqual(first);
  expect((await getSession(client.db, grant.workspaceId, moving.id))?.skills).toEqual([]);
});

test("deleting chats collects their sets once no other chat names them", async () => {
  const grant = await workspace();
  const skills = skillFolders("shared");
  const own = skillFolders("own");
  const root = await createSession(client.db, sessionInput(grant, skills));
  await createSession(client.db, { ...sessionInput(grant, own), parentSessionId: root.id });
  const other = await createSession(client.db, sessionInput(grant, skills));
  const shell = await createSession(client.db, sessionInput(grant, skillFolders("shell")));
  await shared.admin`update sessions set status = 'idle', last_sequence = 1
    where workspace_id = ${grant.workspaceId} and id <> ${shell.id}`;
  await shared.admin`update sessions set last_sequence = 0 where id = ${shell.id}`;
  await shared.admin`delete from session_events where session_id = ${shell.id}`;
  await shared.admin`delete from session_turns where session_id = ${shell.id}`;

  const discarded = await discardUninitializedSessionShell(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: shell.id,
  });
  expect(discarded).toBe("discarded");
  expect((await storedRows(grant.workspaceId)).sets).toHaveLength(2);

  const deleted = await deleteSessionTreeIfQuiescent(client.db, {
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    sessionId: root.id,
  });
  expect(deleted).toEqual({ status: "deleted", deletedSessionCount: 2 });
  // The child's own set left; the set the other chat still names stayed.
  const after = await storedRows(grant.workspaceId);
  expect(after.sets.map((set) => set.skills)).toEqual([skills]);
  expect((await getSession(client.db, grant.workspaceId, other.id))?.skills).toEqual(skills);

  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: other.id,
    }),
  ).toEqual({ status: "deleted", deletedSessionCount: 1 });
  expect((await storedRows(grant.workspaceId)).sets).toHaveLength(0);
});

test("a set a writer is storing, or a session still names, is never collected", async () => {
  const grant = await workspace();
  const skills = skillFolders("in-flight");
  const named = await createSession(client.db, sessionInput(grant, skills));
  const [namedRow] = await shared.admin<{ digest: string }[]>`
    select skill_set_digest as digest from sessions where id = ${named.id}`;
  const digest = namedRow!.digest;

  // The foreign key keeps a set some session names, whatever the caller sees.
  const refused = await errorCode(
    () => shared.admin`delete from session_skill_sets
      where workspace_id = ${grant.workspaceId} and digest = ${digest}`,
  );
  expect(refused).toBe("23503");
  expect(
    await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) => collectSessionSkillSets(tx as never, grant.workspaceId, [digest])),
    ),
  ).toBe(0);

  // A writer that stored a set and has not yet committed the session naming
  // it holds the set's lock; a collector meanwhile leaves the set alone, even
  // when the set itself was committed earlier and nothing names it yet.
  const fresh = skillFolders("fresh");
  const [freshRow] = await shared.admin<{ digest: string }[]>`
    insert into session_skill_sets (account_id, workspace_id, digest, skills)
    select ${grant.accountId}, ${grant.workspaceId},
      encode(sha256(convert_to(value::text, 'UTF8')), 'hex'), value
    from (select ${shared.admin.json(fresh as never)}::jsonb as value) fresh
    returning digest`;
  const freshDigest = freshRow!.digest;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let stored!: (digest: string | null) => void;
  const storedDigest = new Promise<string | null>((resolve) => (stored = resolve));
  const writer = withWorkspaceRls(client.db, grant.workspaceId, (db) =>
    db.transaction(async (tx) => {
      stored(
        await storeSessionSkillSet(tx as never, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          skills: fresh,
        }),
      );
      await held;
    }),
  );
  expect(await storedDigest).toBe(freshDigest);
  expect(
    await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        collectSessionSkillSets(tx as never, grant.workspaceId, [freshDigest]),
      ),
    ),
  ).toBe(0);
  release();
  await writer;
  expect(
    await withWorkspaceRls(client.db, grant.workspaceId, (db) =>
      db.transaction((tx) =>
        collectSessionSkillSets(tx as never, grant.workspaceId, [freshDigest]),
      ),
    ),
  ).toBe(1);
});

test("deleting a chat whose set another member's private chat names keeps the set", async () => {
  const grant = await workspace();
  const colleague = `test:${crypto.randomUUID()}`;
  const personal = crypto.randomUUID();
  await shared.admin`insert into workspaces (id, account_id, name)
    values (${personal}, ${grant.accountId}, 'Personal')`;
  const [membership] = await shared.admin<{ id: string }[]>`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}, ${colleague}, 'member', 'active', ${personal}) returning id`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${grant.accountId}, ${grant.workspaceId}, ${colleague}, 'member',
      opengeni_private.workspace_member_role_permissions('member'))`;
  const skills = skillFolders("shared-with-a-colleague");
  const mine = await createSession(client.db, sessionInput(grant, skills));
  const theirs = await createSession(client.db, sessionInput(grant, skills));
  // The colleague's chat is Only me, so the deleter's row security hides it.
  // Set directly: the visibility transition itself is not under test here.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set owner_subject_id = ${colleague},
        owner_organization_membership_id = ${membership!.id}, visibility = 'user_private'
      where id = ${theirs.id}`;
  });
  await shared.admin`update sessions set status = 'idle', last_sequence = 1
    where workspace_id = ${grant.workspaceId}`;
  const visible = await withWorkspaceSubjectRls(
    client.db,
    grant.workspaceId,
    grant.subjectId,
    (db) => getSession(db, grant.workspaceId, theirs.id),
  );
  expect(visible).toBeNull();

  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      sessionId: mine.id,
    }),
  ).toEqual({ status: "deleted", deletedSessionCount: 1 });
  const kept = await storedRows(grant.workspaceId);
  expect(kept.sessions.has(mine.id)).toBe(false);
  expect(kept.sets.map((set) => set.skills)).toEqual([skills]);
  expect((await getSession(client.db, grant.workspaceId, theirs.id))?.skills).toEqual(skills);

  // Once the colleague deletes theirs, nothing names the set and it goes.
  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: grant.workspaceId,
      subjectId: colleague,
      sessionId: theirs.id,
    }),
  ).toEqual({ status: "deleted", deletedSessionCount: 1 });
  expect((await storedRows(grant.workspaceId)).sets).toHaveLength(0);
});

test("deleting a workspace removes its sessions and sets together", async () => {
  const grant = await workspace();
  await createSession(client.db, sessionInput(grant, skillFolders("gone")));
  await shared.admin`delete from workspaces where id = ${grant.workspaceId}`;
  const [countRow] = await shared.admin<{ count: number }[]>`
    select count(*)::int as count from session_skill_sets where workspace_id = ${grant.workspaceId}`;
  expect(countRow!.count).toBe(0);
});

test("a set's digest must match its folders", async () => {
  const grant = await workspace();
  const failure = await errorCode(
    () => shared.admin`insert into session_skill_sets
      (account_id, workspace_id, digest, skills)
      values (${grant.accountId}, ${grant.workspaceId}, ${"0".repeat(64)},
        ${shared.admin.json(skillFolders("forged") as never)})`,
  );
  expect(failure).toBe("23514");
});
