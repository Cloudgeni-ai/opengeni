import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  createDb,
  ensureExternalIdentity,
  decidePendingPersonalInstruction,
  getPersonalInstructionChange,
  getPersonalInstructions,
  listPersonalInstructionHistory,
  ownPrivateSubject,
  PersonalInstructionsConflictError,
  readPersonalInstructionsForPrompt,
  readPrivateSubject,
  savePersonalInstructions,
  undoPersonalInstructionChange,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
  type DbClient,
} from "../src/index";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("personal-instructions");
  if (!shared) {
    if (requireRealDatabase)
      throw new Error(
        "[personal-instructions] OPENGENI_REQUIRE_REAL_DB=1 but the real PostgreSQL harness is unavailable",
      );
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[personal-instructions] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function workspace() {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('personal-instructions') returning id`;
  const [row] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name, settings)
    values (${account!.id}, 'personal-instructions', ${admin.json({})}) returning id`;
  return { accountId: account!.id, workspaceId: row!.id };
}

describe("Personal instructions (real PostgreSQL + FORCE RLS)", () => {
  test("are one person's own: nobody else, and no workspace-wide read, sees them", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const ada = { accountId, workspaceId, subjectId: ownPrivateSubject("user:ada") };
    await savePersonalInstructions(db, {
      ...ada,
      content: "Keep replies short.",
      expectedVersion: 0,
      source: "human",
      status: "applied",
    });
    expect(await readPersonalInstructionsForPrompt(db, ada)).toBe("Keep replies short.");
    const bob = { workspaceId, subjectId: ownPrivateSubject("user:bob") };
    expect((await getPersonalInstructions(db, bob)).content).toBe("");
    expect((await listPersonalInstructionHistory(db, bob)).revisions).toEqual([]);
    // Row-level security hides them from another subject and from a
    // workspace-scoped read without a subject (an admin's view).
    const visibleTo = async (run: (fn: (tx: Database) => Promise<number>) => Promise<number>) =>
      await run(async (tx) => {
        const rows = (await tx.execute(
          sql`select count(*)::int as n from personal_instruction_revisions`,
        )) as unknown as Array<{ n: number }>;
        return rows[0]!.n;
      });
    expect(await visibleTo((fn) => withWorkspaceSubjectRls(db, workspaceId, "user:bob", fn))).toBe(
      0,
    );
    expect(await visibleTo((fn) => withWorkspaceRls(db, workspaceId, fn))).toBe(0);
    expect(await visibleTo((fn) => withWorkspaceSubjectRls(db, workspaceId, "user:ada", fn))).toBe(
      1,
    );
    // Another person cannot write into them either.
    await expect(
      withWorkspaceSubjectRls(db, workspaceId, "user:bob", (tx) =>
        tx.execute(sql`update personal_instruction_heads set version = version + 1`),
      ),
    ).resolves.toBeDefined();
    expect((await getPersonalInstructions(db, ada)).version).toBe(1);
  });

  test("reach the prompt only while the person has not lost access; a saved text is kept", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const save = async (subjectId: string, inWorkspace = workspaceId) => {
      const person = {
        accountId,
        workspaceId: inWorkspace,
        subjectId: ownPrivateSubject(subjectId),
      };
      await savePersonalInstructions(db, {
        ...person,
        content: "Keep replies short.",
        expectedVersion: 0,
        source: "human",
        status: "applied",
      });
      return person;
    };
    const join = async (subjectId: string) => {
      await admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role)
        values (${accountId}, ${workspaceId}, ${subjectId}, 'member')`;
      const [own] = await admin<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${accountId}, 'own') returning id`;
      await admin`
        insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
        values (${accountId}, ${subjectId}, 'active', ${own!.id})`;
      return await save(subjectId);
    };
    const setStatus = async (subjectId: string, status: string) =>
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update organization_memberships set status = ${status}
          where account_id = ${accountId} and subject_id = ${subjectId}`;
      });

    // What a turn that works for this person reads.
    const forTurn = async (person: {
      accountId: string;
      workspaceId: string;
      subjectId: string;
    }) => {
      const subjectId = await readPrivateSubject(db, person);
      return subjectId && (await readPersonalInstructionsForPrompt(db, { ...person, subjectId }));
    };

    const suspended = await join("user:suspended");
    expect(await forTurn(suspended)).toBe("Keep replies short.");
    await setStatus(suspended.subjectId, "suspended");
    expect(await forTurn(suspended)).toBeNull();
    // Nothing is deleted: the text applies again when the person is back.
    expect((await getPersonalInstructions(db, suspended)).content).toBe("Keep replies short.");
    await setStatus(suspended.subjectId, "active");
    expect(await forTurn(suspended)).toBe("Keep replies short.");

    const removed = await join("user:removed");
    await admin`delete from workspace_memberships
      where workspace_id = ${workspaceId} and subject_id = ${removed.subjectId}`;
    expect(await forTurn(removed)).toBeNull();

    // Someone known only from a host's signed token has no membership record,
    // so nothing says that person lost access.
    const unrecorded = await save("user:known-from-token");
    expect(await forTurn(unrecorded)).toBe("Keep replies short.");

    // A product's own user, in the workspace that is theirs.
    const external = await ensureExternalIdentity(db, {
      accountId,
      externalId: crypto.randomUUID(),
      source: "product",
    });
    const [home] = await admin<{ id: string }[]>`
      select personal_workspace_id as id from organization_memberships
      where account_id = ${accountId} and subject_id = ${external.subjectId}`;
    const embedded = await save(external.subjectId, home!.id);
    expect(await forTurn(embedded)).toBe("Keep replies short.");
    await setStatus(external.subjectId, "suspended");
    expect(await forTurn(embedded)).toBeNull();
  });

  test("save is compare-and-set; Undo restores the replaced text while the change is current", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const ada = { accountId, workspaceId, subjectId: ownPrivateSubject("user:ada") };
    await savePersonalInstructions(db, {
      ...ada,
      content: "A",
      expectedVersion: 0,
      source: "human",
      status: "applied",
    });
    await expect(
      savePersonalInstructions(db, {
        ...ada,
        content: "stale",
        expectedVersion: 0,
        source: "human",
        status: "applied",
      }),
    ).rejects.toBeInstanceOf(PersonalInstructionsConflictError);
    const operationId = crypto.randomUUID();
    const agent = await savePersonalInstructions(db, {
      ...ada,
      content: "A\n\nB",
      expectedVersion: 1,
      source: "agent",
      status: "applied",
      operationId,
    });
    // An exact retry replays the first receipt.
    const retry = await savePersonalInstructions(db, {
      ...ada,
      content: "A\n\nB\n\nB",
      expectedVersion: 2,
      source: "agent",
      status: "applied",
      operationId,
    });
    expect(retry.replayed).toBe(true);
    expect(retry.revision.id).toBe(agent.revision.id);
    expect(
      (await getPersonalInstructionChange(db, { ...ada, revisionId: agent.revision.id })).state,
    ).toBe("applied");
    const undone = await undoPersonalInstructionChange(db, {
      ...ada,
      revisionId: agent.revision.id,
    });
    expect(undone.state).toBe("undone");
    expect(undone.previousContent).toBe("A");
    expect((await getPersonalInstructions(db, ada)).content).toBe("A");
    // Undo again is refused: the change is no longer current.
    await expect(
      undoPersonalInstructionChange(db, { ...ada, revisionId: agent.revision.id }),
    ).rejects.toBeInstanceOf(PersonalInstructionsConflictError);
  });

  test("a Review-first suggestion waits, then applies or is dismissed", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const ada = { accountId, workspaceId, subjectId: ownPrivateSubject("user:ada") };
    const pending = await savePersonalInstructions(db, {
      ...ada,
      content: "Skip time estimates.",
      expectedVersion: 0,
      source: "agent",
      status: "pending",
      operationId: crypto.randomUUID(),
    });
    expect(await readPersonalInstructionsForPrompt(db, ada)).toBeNull();
    expect((await getPersonalInstructions(db, ada)).pending.map((each) => each.id)).toEqual([
      pending.revision.id,
    ]);
    const applied = await decidePendingPersonalInstruction(db, {
      ...ada,
      revisionId: pending.revision.id,
      decision: "apply",
    });
    expect(applied.state).toBe("applied");
    expect(await readPersonalInstructionsForPrompt(db, ada)).toBe("Skip time estimates.");
    const second = await savePersonalInstructions(db, {
      ...ada,
      content: "Other.",
      expectedVersion: 1,
      source: "agent",
      status: "pending",
      operationId: crypto.randomUUID(),
    });
    const dismissed = await decidePendingPersonalInstruction(db, {
      ...ada,
      revisionId: second.revision.id,
      decision: "dismiss",
    });
    expect(dismissed.state).toBe("dismissed");
    expect(await readPersonalInstructionsForPrompt(db, ada)).toBe("Skip time estimates.");
  });

  test("a suggestion made against text that changed since is superseded, not pending", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const ada = { accountId, workspaceId, subjectId: ownPrivateSubject("user:ada") };
    const suggestion = await savePersonalInstructions(db, {
      ...ada,
      content: "Suggested.",
      expectedVersion: 0,
      source: "agent",
      status: "pending",
      operationId: crypto.randomUUID(),
    });
    await savePersonalInstructions(db, {
      ...ada,
      content: "Edited by hand.",
      expectedVersion: 0,
      source: "human",
      status: "applied",
    });
    expect((await getPersonalInstructions(db, ada)).pending).toEqual([]);
    const change = await getPersonalInstructionChange(db, {
      ...ada,
      revisionId: suggestion.revision.id,
    });
    expect(change.state).toBe("superseded");
    // History lists only versions that were current.
    const history = await listPersonalInstructionHistory(db, ada);
    expect(history.revisions.filter((each) => each.status === "applied")).toHaveLength(1);
  });

  test("two first saves at once: one wins, the other conflicts instead of overwriting it", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await workspace();
    const ada = { accountId, workspaceId, subjectId: ownPrivateSubject("user:ada") };
    const results = await Promise.allSettled(
      ["First.", "Second."].map((content) =>
        savePersonalInstructions(db, {
          ...ada,
          content,
          expectedVersion: 0,
          source: "human",
          status: "applied",
        }),
      ),
    );
    const won = results.filter((each) => each.status === "fulfilled");
    const lost = results.filter((each) => each.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      PersonalInstructionsConflictError,
    );
    const state = await getPersonalInstructions(db, ada);
    expect(state.version).toBe(1);
    expect(state.content).toBe(
      (won[0] as PromiseFulfilledResult<{ revision: { content: string } }>).value.revision.content,
    );
  });
});
