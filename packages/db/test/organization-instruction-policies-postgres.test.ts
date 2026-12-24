import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES } from "@opengeni/contracts";
import { sql } from "drizzle-orm";

import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  getOrCreateOrganizationInstructionPolicySnapshot,
  getOrganizationInstructionPolicy,
  getOrganizationInstructionPolicyRevision,
  nestedPostgresSqlState,
  OrganizationInstructionPolicyConflictError,
  OrganizationInstructionPolicyOversizedError,
  rollbackOrganizationInstructionPolicy,
  saveOrganizationInstructionPolicy,
  withAccountRls,
  withSessionRlsActorContext,
  withWorkspaceRls,
  WorkspaceInstructionPolicySnapshotAuthorityError,
  type DbClient,
} from "../src";

// Organization instructions (migration 2077): one text every agent in the
// organization follows. Owners and admins change it; each turn freezes the
// revision its first attempt saw (docs/workspace-instruction-policies.md).
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("organization-instruction-policies");
  if (!shared && requireRealDatabase) {
    throw new Error("[organization-instruction-policies] real PostgreSQL is required");
  }
  if (shared) client = createDb(shared.appUrl, { max: 6 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

type Attempt = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  ownerSubjectId: string;
};

async function organization() {
  if (!shared || !client) throw new Error("test database unavailable");
  const userId = `org-instructions-${crypto.randomUUID()}`;
  const owner = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Organization owner",
  });
  const grant = access.workspaceGrants[0]!;
  const member = async (role: "admin" | "member") => {
    const subject = `user:${crypto.randomUUID()}`;
    const [personal] = await shared!.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
    await shared!.admin`
      insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id)
      values (${grant.accountId}, ${subject}, ${role}, 'active', ${personal!.id})`;
    return subject;
  };
  return {
    organizationId: grant.accountId,
    workspaceId: grant.workspaceId,
    owner,
    admin: await member("admin"),
    member: await member("member"),
  };
}

async function session(org: Awaited<ReturnType<typeof organization>>) {
  await shared!.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${org.organizationId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  return await withSessionRlsActorContext({ subjectId: org.owner }, async () =>
    createSession(client!.db, {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      initialMessage: "organization instructions fixture",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: org.owner },
      createdByContext: {},
    }),
  );
}

/** One running attempt; with `turnId`, closes that turn's attempt as `previousOutcome`. */
async function seedAttempt(input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  ownerSubjectId: string;
  turnId?: string;
  generation?: number;
  previousOutcome?: "interrupted_recoverable" | "waiting_capacity";
}): Promise<Attempt> {
  if (!shared) throw new Error("test database unavailable");
  const turnId = input.turnId ?? crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const generation = input.generation ?? 1;
  await shared.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.session_inference_claim', '1', true)`;
    if (input.turnId) {
      await tx`
        update session_turn_attempts set state = 'closed',
          outcome = ${input.previousOutcome ?? "interrupted_recoverable"}, closed_at = now()
        where workspace_id = ${input.workspaceId} and turn_id = ${turnId}
          and state in ('claimed','running')`;
      await tx`
        update session_turns set execution_generation = ${generation}, active_attempt_id = null,
          status = 'recovering' where workspace_id = ${input.workspaceId} and id = ${turnId}`;
    } else {
      // A new turn first finishes whatever turn the chat is still running.
      await tx`
        update session_turn_attempts set state = 'closed', outcome = 'completed', closed_at = now()
        where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
          and state in ('claimed','running')`;
      await tx`
        update session_turns set status = 'completed', active_attempt_id = null
        where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
          and status in ('running','requires_action','recovering','waiting_capacity')`;
      await tx`
        insert into session_turns (
          id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, source, position, prompt, model,
          reasoning_effort, sandbox_backend, execution_generation,
          initiator_kind, initiator_subject_id, initiator_context,
          initiating_human_subject_id
        ) values (
          ${turnId}, ${input.accountId}, ${input.workspaceId}, ${input.sessionId},
          ${crypto.randomUUID()}, ${`org-instructions-${turnId}`}, 'running', 'user', 1,
          'organization instructions fixture', 'test-model', 'medium', 'none', ${generation},
          'subject', ${input.ownerSubjectId}, '{}'::jsonb, ${input.ownerSubjectId}
        )`;
    }
    await tx`
      update sessions set active_turn_id = ${turnId}, status = 'running'
      where workspace_id = ${input.workspaceId} and id = ${input.sessionId}`;
    await tx`
      update session_turns set active_attempt_id = ${attemptId}, status = 'running'
      where workspace_id = ${input.workspaceId} and id = ${turnId}`;
    await tx`
      insert into session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id,
        temporal_activity_id, verified_control_revision, authority_epoch,
        authority_visibility, authority_owner_organization_membership_id,
        mcp_approval_policies
      ) values (
        ${attemptId}, ${input.accountId}, ${input.workspaceId}, ${input.sessionId},
        ${turnId}, ${generation}, 'running', ${`org-instructions-${turnId}`},
        ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0,
        (select authority_epoch from sessions where id = ${input.sessionId}),
        (select visibility from sessions where id = ${input.sessionId}),
        (select owner_organization_membership_id from sessions where id = ${input.sessionId}),
        '{}'::jsonb
      )`;
  });
  return { ...input, turnId, attemptId, executionGeneration: generation };
}

async function snapshot(attempt: Attempt) {
  return await withSessionRlsActorContext(
    {
      subjectId: "worker:organization-instructions",
      initiatingHumanSubjectId: attempt.ownerSubjectId,
    },
    async () =>
      getOrCreateOrganizationInstructionPolicySnapshot(client!.db, {
        accountId: attempt.accountId,
        workspaceId: attempt.workspaceId,
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        executionGeneration: attempt.executionGeneration,
      }),
  );
}

async function sqlState(action: () => Promise<unknown>): Promise<string | null> {
  try {
    await action();
  } catch (error) {
    return nestedPostgresSqlState(error);
  }
  return null;
}

async function save(
  org: { organizationId: string },
  actorSubjectId: string,
  content: string,
  expectedActivationVersion: number,
) {
  return await saveOrganizationInstructionPolicy(client!.db, {
    organizationId: org.organizationId,
    actorSubjectId,
    content,
    expectedActivationVersion,
  });
}

describe("organization instruction authority", () => {
  test("owners and admins save; members, outsiders and services are refused", async () => {
    if (!client) return;
    const org = await organization();
    const first = await save(org, org.owner, "Never commit secrets.", 0);
    expect(first).toMatchObject({ content: "Never commit secrets.", activationVersion: 1 });
    const second = await save(org, org.admin, "Never commit secrets. Scan every PR.", 1);
    expect(second.activationVersion).toBe(2);
    expect(second.activatedBySubjectId).toBe(org.admin);

    for (const actor of [org.member, `user:${crypto.randomUUID()}`, "worker:agent-turn"]) {
      expect(await sqlState(() => save(org, actor, "Taken over.", 2))).toBe("42501");
      expect(
        await sqlState(() =>
          getOrganizationInstructionPolicy(client!.db, {
            organizationId: org.organizationId,
            actorSubjectId: actor,
          }),
        ),
      ).toBe("42501");
    }
    // An admin of another organization holds nothing here.
    const other = await organization();
    expect(await sqlState(() => save(org, other.admin, "Cross-organization.", 2))).toBe("42501");
    const current = await getOrganizationInstructionPolicy(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: org.owner,
    });
    expect(current.content).toBe("Never commit secrets. Scan every PR.");
  }, 60_000);

  test("a stale version conflicts, and rollback is a new activation that keeps history", async () => {
    if (!client) return;
    const org = await organization();
    const first = await save(org, org.owner, "Rule one.", 0);
    await save(org, org.owner, "Rule two.", 1);
    let conflict: unknown;
    try {
      await save(org, org.owner, "Stale edit.", 1);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(OrganizationInstructionPolicyConflictError);
    expect((conflict as OrganizationInstructionPolicyConflictError).current.content).toBe(
      "Rule two.",
    );

    const rolledBack = await rollbackOrganizationInstructionPolicy(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: org.admin,
      revisionId: first.revisionId!,
      expectedActivationVersion: 2,
      reason: "Back to rule one",
    });
    expect(rolledBack).toMatchObject({
      content: "Rule one.",
      revisionId: first.revisionId,
      activationVersion: 3,
    });
    expect(rolledBack.revisions.map((revision) => revision.revision)).toEqual([2, 1]);
    expect(
      rolledBack.activationEvents.map((event) => [event.type, event.activationVersion]),
    ).toEqual([
      ["rollback", 3],
      ["activate", 2],
      ["activate", 1],
    ]);
    const revision = await getOrganizationInstructionPolicyRevision(client.db, {
      organizationId: org.organizationId,
      actorSubjectId: org.owner,
      revisionId: rolledBack.revisions[0]!.id,
    });
    expect(revision.content).toBe("Rule two.");
  }, 60_000);

  test("text over the byte limit is refused before and inside the database", async () => {
    if (!client || !shared) return;
    const org = await organization();
    const oversized = "é".repeat(ORGANIZATION_INSTRUCTION_POLICY_CONTENT_MAX_UTF8_BYTES / 2 + 1);
    await expect(save(org, org.owner, oversized, 0)).rejects.toBeInstanceOf(
      OrganizationInstructionPolicyOversizedError,
    );
    const hash = new Bun.CryptoHasher("sha256").update(oversized).digest("hex");
    expect(
      await sqlState(() =>
        withAccountRls(client!.db, org.organizationId, async (scoped) => {
          await scoped.execute(sql`select set_config('opengeni.subject_id', ${org.owner}, true)`);
          return await scoped.execute(sql`
            insert into organization_instruction_policy_revisions
              (account_id, revision, content, content_hash, created_by_subject_id)
            values (${org.organizationId}::uuid, 1, ${oversized}, ${hash}, ${org.owner})`);
        }),
      ),
    ).toBe("23514");
  }, 60_000);

  test("PostgreSQL itself refuses a write by anyone but the organization's owner or admin", async () => {
    if (!client) return;
    const org = await organization();
    const content = "Written directly.";
    const hash = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    const insertAs = (subjectId: string | null, author: string) =>
      sqlState(() =>
        withAccountRls(client!.db, org.organizationId, async (scoped) => {
          if (subjectId) {
            await scoped.execute(sql`select set_config('opengeni.subject_id', ${subjectId}, true)`);
          }
          return await scoped.execute(sql`
            insert into organization_instruction_policy_revisions
              (account_id, revision, content, content_hash, created_by_subject_id)
            values (${org.organizationId}::uuid, 1, ${content}, ${hash}, ${author})`);
        }),
      );
    // No subject, a member, an outsider, a service: refused by the write policy.
    expect(await insertAs(null, org.owner)).toBe("42501");
    expect(await insertAs(org.member, org.member)).toBe("42501");
    expect(await insertAs(`user:${crypto.randomUUID()}`, org.owner)).toBe("42501");
    expect(await insertAs("worker:agent-turn", "worker:agent-turn")).toBe("42501");
    // An admin cannot record someone else as the author.
    expect(await insertAs(org.admin, org.owner)).toBe("42501");
    // Another organization's admin holds nothing here.
    const other = await organization();
    expect(await insertAs(other.admin, other.admin)).toBe("42501");
    // The head cannot be moved by a member either.
    const saved = await save(org, org.owner, "Rule.", 0);
    const moved = await withAccountRls(client.db, org.organizationId, async (scoped) => {
      await scoped.execute(sql`select set_config('opengeni.subject_id', ${org.member}, true)`);
      return (await scoped.execute(sql`
        update organization_instruction_policy_heads
        set activated_by_subject_id = ${org.member}
        where account_id = ${org.organizationId}::uuid
        returning account_id`)) as unknown as unknown[];
    });
    expect(moved).toHaveLength(0);
    expect(
      (
        await getOrganizationInstructionPolicy(client.db, {
          organizationId: org.organizationId,
          actorSubjectId: org.owner,
        })
      ).activatedBySubjectId,
    ).toBe(org.owner);
    // The owner, writing as themselves, passes the policy.
    expect(await insertAs(org.owner, org.owner)).toBe("23505");
    expect(saved.activationVersion).toBe(1);
  }, 60_000);
});

describe("organization instruction storage posture", () => {
  test("history is immutable and the runtime role holds exactly its grants", async () => {
    if (!client || !shared) return;
    const org = await organization();
    await save(org, org.owner, "Immutable rule.", 0);
    // The runtime role has no UPDATE or DELETE on history.
    expect(
      await sqlState(() =>
        withAccountRls(client!.db, org.organizationId, (scoped) =>
          scoped.execute(sql`update organization_instruction_policy_revisions set reason = 'x'`),
        ),
      ),
    ).toBe("42501");
    // Even the owner of the tables cannot rewrite it.
    expect(
      await sqlState(
        () => shared!.admin`
          update organization_instruction_policy_activation_events set reason = 'rewritten'
          where account_id = ${org.organizationId}`,
      ),
    ).toBe("55000");
    expect(
      await sqlState(
        () => shared!.admin`
          delete from organization_instruction_policy_revisions
          where account_id = ${org.organizationId}`,
      ),
    ).not.toBeNull();

    const tables = await shared.admin<
      { relname: string; forced: boolean; privileges: string | null }[]
    >`
      select relation.relname, relation.relforcerowsecurity as forced,
        (select string_agg(privilege_type, ',' order by privilege_type)
          from information_schema.role_table_grants grant_row
          where grant_row.table_name = relation.relname and grant_row.grantee = 'opengeni_app'
        ) as privileges
      from pg_class relation
      where relation.relname like 'organization_instruction_policy_%' and relation.relkind = 'r'
      order by relation.relname`;
    expect([...tables]).toEqual([
      {
        relname: "organization_instruction_policy_activation_events",
        forced: true,
        privileges: "INSERT,SELECT",
      },
      {
        relname: "organization_instruction_policy_heads",
        forced: true,
        privileges: "INSERT,SELECT,UPDATE",
      },
      {
        relname: "organization_instruction_policy_revisions",
        forced: true,
        privileges: "INSERT,SELECT",
      },
      {
        relname: "organization_instruction_policy_snapshots",
        forced: true,
        privileges: "INSERT,SELECT",
      },
    ]);
    // Another organization's scope sees none of it.
    const other = await organization();
    const visible = await withAccountRls(client.db, other.organizationId, (scoped) =>
      scoped.execute(sql`select count(*)::int as n from organization_instruction_policy_revisions`),
    );
    expect((visible as unknown as Array<{ n: number }>)[0]!.n).toBe(0);
  }, 60_000);

  test("deleting a chat removes its snapshots", async () => {
    if (!client || !shared) return;
    const org = await organization();
    await save(org, org.owner, "Cascade rule.", 0);
    const chat = await session(org);
    const attempt = await seedAttempt({
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      sessionId: chat.id,
      ownerSubjectId: org.owner,
    });
    await snapshot(attempt);
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_inference_claim', '1', true)`;
      await tx`delete from sessions where id = ${chat.id}`;
    });
    const [left] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from organization_instruction_policy_snapshots
      where session_id = ${chat.id}`;
    expect(left!.n).toBe(0);
  }, 60_000);

  test("deleting the organization removes its whole history", async () => {
    if (!client || !shared) return;
    const org = await organization();
    await save(org, org.owner, "First.", 0);
    await save(org, org.owner, "Second.", 1);
    await shared.admin`delete from managed_accounts where id = ${org.organizationId}::uuid`;
    const [left] = await shared.admin<{ n: number }[]>`
      select (
        (select count(*) from organization_instruction_policy_revisions
          where account_id = ${org.organizationId}::uuid)
        + (select count(*) from organization_instruction_policy_heads
          where account_id = ${org.organizationId}::uuid)
        + (select count(*) from organization_instruction_policy_activation_events
          where account_id = ${org.organizationId}::uuid)
      )::int as n`;
    expect(left!.n).toBe(0);
  }, 60_000);
});

describe("organization instructions frozen per accepted turn", () => {
  test("a turn keeps the text its first attempt saw; the next turn gets the change", async () => {
    if (!client) return;
    const org = await organization();
    await save(org, org.owner, "Version one.", 0);
    const chat = await session(org);
    const base = {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      sessionId: chat.id,
      ownerSubjectId: org.owner,
    };
    const first = await seedAttempt(base);
    const frozen = await snapshot(first);
    expect(frozen.entry?.content).toBe("Version one.");

    await save(org, org.admin, "Version two.", 1);
    // The same attempt replays its row exactly.
    expect(await snapshot(first)).toEqual(frozen);
    // A recovery attempt of the same turn composes the same revision.
    const recovery = await seedAttempt({ ...base, turnId: first.turnId, generation: 2 });
    const recovered = await snapshot(recovery);
    expect(recovered.entry).toEqual(frozen.entry);
    expect(recovered.resolvedAt).toBe(frozen.resolvedAt);
    // A newly accepted turn gets the change.
    const next = await seedAttempt(base);
    expect((await snapshot(next)).entry?.content).toBe("Version two.");
  }, 60_000);

  test("replacing an attempt waits for its uncommitted snapshot, so the turn keeps one revision", async () => {
    if (!client) return;
    const org = await organization();
    await save(org, org.owner, "Version one.", 0);
    const chat = await session(org);
    const base = {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      sessionId: chat.id,
      ownerSubjectId: org.owner,
    };
    const first = await seedAttempt(base);

    // Generation 1 inserts its snapshot of revision 1 and keeps the
    // transaction open.
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => (inserted = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const held = withSessionRlsActorContext(
      {
        subjectId: "worker:organization-instructions",
        initiatingHumanSubjectId: org.owner,
      },
      async () =>
        withWorkspaceRls(client!.db, org.workspaceId, async (scoped) => {
          await scoped.execute(sql`
            insert into organization_instruction_policy_snapshots (
              account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation
            ) values (
              ${first.accountId}::uuid, ${first.workspaceId}::uuid, ${first.sessionId}::uuid,
              ${first.turnId}::uuid, ${first.attemptId}::uuid, ${first.executionGeneration}
            )`);
          inserted();
          await released;
        }),
    );
    await insertedSignal;

    // Revision 2 becomes active and a worker tries to replace the attempt.
    await save(org, org.admin, "Version two.", 1);
    let replacedAt: number | null = null;
    const replacement = seedAttempt({ ...base, turnId: first.turnId, generation: 2 }).then(
      (attempt) => {
        replacedAt = Date.now();
        return attempt;
      },
    );
    await Bun.sleep(500);
    // The replacement waits for generation 1's snapshot transaction.
    expect(replacedAt).toBeNull();
    release();
    await held;
    const second = await replacement;

    // Every later attempt of the turn composes generation 1's revision.
    expect((await snapshot(second)).entry?.content).toBe("Version one.");
    const third = await seedAttempt({ ...base, turnId: first.turnId, generation: 3 });
    expect((await snapshot(third)).entry?.content).toBe("Version one.");
    // The next turn gets revision 2.
    expect((await snapshot(await seedAttempt(base))).entry?.content).toBe("Version two.");
  }, 60_000);

  test("an attempt after waiting for capacity resolves the current text", async () => {
    if (!client) return;
    const org = await organization();
    await save(org, org.owner, "Before the wait.", 0);
    const chat = await session(org);
    const base = {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      sessionId: chat.id,
      ownerSubjectId: org.owner,
    };
    const parked = await seedAttempt(base);
    expect((await snapshot(parked)).entry?.content).toBe("Before the wait.");
    await save(org, org.owner, "After the wait.", 1);
    const resumed = await seedAttempt({
      ...base,
      turnId: parked.turnId,
      generation: 2,
      previousOutcome: "waiting_capacity",
    });
    expect((await snapshot(resumed)).entry?.content).toBe("After the wait.");
  }, 60_000);

  test("a replaced attempt cannot take a snapshot, and cleared text composes nothing", async () => {
    if (!client) return;
    const org = await organization();
    const chat = await session(org);
    const base = {
      accountId: org.organizationId,
      workspaceId: org.workspaceId,
      sessionId: chat.id,
      ownerSubjectId: org.owner,
    };
    // No instructions yet.
    const none = await seedAttempt(base);
    expect((await snapshot(none)).entry).toBeNull();

    await save(org, org.owner, "Some rule.", 0);
    const replaced = await seedAttempt(base);
    await seedAttempt({ ...base, turnId: replaced.turnId, generation: 2 });
    await expect(snapshot(replaced)).rejects.toBeInstanceOf(
      WorkspaceInstructionPolicySnapshotAuthorityError,
    );

    const cleared = await save(org, org.owner, "   ", 1);
    expect(cleared).toMatchObject({ content: "", activationVersion: 2 });
    const after = await seedAttempt(base);
    expect((await snapshot(after)).entry).toBeNull();
  }, 60_000);
});
