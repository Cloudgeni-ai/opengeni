import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  getOrCreatePreferenceRegistrySnapshot,
  getPreferenceRegistryFullContent,
  getWorkspaceStateAcceptedAttemptGovernance,
  nestedPostgresSqlState,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";

// Preference snapshots store each descriptor list once per initiating human
// (migration 2082). These tests cover the expand release (sets written, rows
// still carry descriptors) and rows without descriptors, the shape the next
// release writes, simulated here by clearing a row's copy as the superuser.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("preference-descriptor-sets");
  if (!shared && requireRealDatabase) {
    throw new Error("[preference-descriptor-sets] real PostgreSQL is required");
  }
  if (shared) client = createDb(shared.appUrl, { max: 4 });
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

async function fixture() {
  if (!shared || !client) throw new Error("test database unavailable");
  const userId = `descriptor-sets-${crypto.randomUUID()}`;
  const ownerSubjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Descriptor set owner",
  });
  const grant = access.workspaceGrants[0]!;
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${grant.accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const session = await withSessionRlsActorContext({ subjectId: ownerSubjectId }, async () =>
    createSession(client!.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "descriptor set task",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: ownerSubjectId },
      createdByContext: {},
    }),
  );
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, ownerSubjectId, session };
}

async function seedAttempt(input: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  ownerSubjectId: string;
  turnId?: string;
  generation?: number;
}): Promise<Attempt> {
  if (!shared) throw new Error("test database unavailable");
  const turnId = input.turnId ?? crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  const generation = input.generation ?? 1;
  await shared.admin.begin(async (sql) => {
    await sql`select set_config('opengeni.session_inference_claim', '1', true)`;
    if (input.turnId) {
      await sql`
        update session_turn_attempts set state = 'closed', outcome = 'interrupted_recoverable',
          closed_at = now()
        where workspace_id = ${input.workspaceId} and turn_id = ${turnId}
          and state in ('claimed','running')`;
      await sql`
        update session_turns set execution_generation = ${generation}, active_attempt_id = null,
          status = 'recovering'
        where workspace_id = ${input.workspaceId} and id = ${turnId}`;
    } else {
      await sql`
        update session_turn_attempts set state = 'closed', outcome = 'interrupted_recoverable',
          closed_at = now()
        where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
          and state in ('claimed','running')`;
      await sql`
        update session_turns set status = 'completed', active_attempt_id = null
        where workspace_id = ${input.workspaceId} and session_id = ${input.sessionId}
          and status in ('running','requires_action','recovering','waiting_capacity')`;
      await sql`
        insert into session_turns (
          id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, source, position, prompt, model,
          reasoning_effort, sandbox_backend, execution_generation,
          initiator_kind, initiator_subject_id, initiator_context,
          initiating_human_subject_id
        ) values (
          ${turnId}, ${input.accountId}, ${input.workspaceId}, ${input.sessionId},
          ${crypto.randomUUID()}, ${`descriptor-sets-${turnId}`}, 'running', 'user', 1,
          'descriptor set fixture', 'test-model', 'medium', 'none', ${generation},
          'subject', ${input.ownerSubjectId}, '{}'::jsonb, ${input.ownerSubjectId}
        )`;
    }
    await sql`
      update sessions set active_turn_id = ${turnId}, status = 'running'
      where workspace_id = ${input.workspaceId} and id = ${input.sessionId}`;
    await sql`
      update session_turns set active_attempt_id = ${attemptId}, status = 'running'
      where workspace_id = ${input.workspaceId} and id = ${turnId}`;
    await sql`
      insert into session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id,
        temporal_activity_id, verified_control_revision, authority_epoch,
        authority_visibility, authority_owner_organization_membership_id,
        mcp_approval_policies
      ) values (
        ${attemptId}, ${input.accountId}, ${input.workspaceId}, ${input.sessionId},
        ${turnId}, ${generation}, 'running', ${`descriptor-sets-${turnId}`},
        ${`run-${attemptId}`}, ${`activity-${attemptId}`}, 0,
        (select authority_epoch from sessions where id = ${input.sessionId}),
        (select visibility from sessions where id = ${input.sessionId}),
        (select owner_organization_membership_id from sessions where id = ${input.sessionId}),
        '{}'::jsonb
      )`;
  });
  return { ...input, turnId, attemptId, executionGeneration: generation };
}

function claims(attempt: Attempt) {
  return {
    accountId: attempt.accountId,
    workspaceId: attempt.workspaceId,
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    executionGeneration: attempt.executionGeneration,
  };
}

async function snapshot(attempt: Attempt) {
  return await withSessionRlsActorContext(
    { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: attempt.ownerSubjectId },
    async () => getOrCreatePreferenceRegistrySnapshot(client!.db, claims(attempt)),
  );
}

async function archiveJson(attempt: Attempt): Promise<string[]> {
  const sql = shared!.admin;
  const [before] = await sql<{ state: string | null }[]>`
    select content_archive_state as state from sessions
    where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
  if (before!.state !== null) throw new Error("fixture session is already archived");
  await sql`
    update sessions set content_archive_state = 'archiving',
      content_archive_started_at = now(), content_archive = '{}'::jsonb
    where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
  try {
    const rows = await sql<{ row_json: string }[]>`
      select row_json from opengeni_private.session_archive_preference_snapshot_rows(
        ${attempt.workspaceId}::uuid, ${attempt.sessionId}::uuid, null, 1000)`;
    return rows.map((row) => row.row_json);
  } finally {
    await sql`
      update sessions set content_archive_state = null, content_archive_started_at = null,
        content_archive = null
      where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
  }
}

/** Rewrites one snapshot to the shape the next release writes: no copy of its descriptors. */
async function clearRowDescriptors(snapshotId: string) {
  await shared!.admin.begin(async (tx) => {
    await tx`alter table preference_registry_snapshots disable trigger preference_registry_snapshots_immutable`;
    await tx`update preference_registry_snapshots set descriptors = null where id = ${snapshotId}`;
    await tx`alter table preference_registry_snapshots enable trigger preference_registry_snapshots_immutable`;
  });
}

async function expectSqlState(action: () => Promise<unknown>, state: string) {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  expect(nestedPostgresSqlState(failure)).toBe(state);
}

describe("preference descriptor sets", () => {
  test("a person's attempts store one descriptor set and every reader returns identical descriptors without the row copy", async () => {
    if (!shared || !client) return;
    const f = await fixture();
    const first = await seedAttempt({ ...f, sessionId: f.session.id });
    const firstSnapshot = await snapshot(first);
    const second = await seedAttempt({ ...f, sessionId: f.session.id });
    const secondSnapshot = await snapshot(second);
    expect(secondSnapshot.descriptorHash).toBe(firstSnapshot.descriptorHash);

    const [sets] = await shared.admin<{ count: number; descriptors: string }[]>`
      select count(*)::int as count, min(descriptors::text) as descriptors
      from preference_registry_descriptor_sets
      where account_id = ${f.accountId} and workspace_id = ${f.workspaceId}
        and initiating_human_subject_id = ${f.ownerSubjectId}`;
    expect(sets!.count).toBe(1);
    // Expand release: the row still carries its own copy as well.
    const rows = await shared.admin<{ copy: string | null }[]>`
      select descriptors::text as copy from preference_registry_snapshots
      where workspace_id = ${f.workspaceId} and session_id = ${f.session.id} order by created_at`;
    expect(rows.map((row) => row.copy)).toEqual([sets!.descriptors, sets!.descriptors]);

    const governanceBefore = await getWorkspaceStateAcceptedAttemptGovernance(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.ownerSubjectId,
      attemptId: second.attemptId,
    });
    const archiveBefore = await archiveJson(second);

    await clearRowDescriptors(secondSnapshot.id);
    const [cleared] = await shared.admin<{ copy: string | null }[]>`
      select descriptors::text as copy from preference_registry_snapshots where id = ${secondSnapshot.id}`;
    expect(cleared!.copy).toBeNull();

    // The definer's existing-winner path hydrates the set.
    expect(await snapshot(second)).toEqual(secondSnapshot);
    // The archive export's row JSON is byte-identical.
    expect(await archiveJson(second)).toEqual(archiveBefore);
    // The governance reader returns the same descriptors.
    expect(
      await getWorkspaceStateAcceptedAttemptGovernance(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        subjectId: f.ownerSubjectId,
        attemptId: second.attemptId,
      }),
    ).toEqual(governanceBefore);
    // Full-content retrieval reads the hydrated list (a handle outside it is not found).
    await expect(
      withSessionRlsActorContext(
        { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: f.ownerSubjectId },
        async () => getPreferenceRegistryFullContent(client!.db, claims(second), "no-such-handle"),
      ),
    ).rejects.toThrow("Preference retrieval handle is not in this attempt snapshot");
  });

  test("a later generation recovers the frozen descriptors of an earlier snapshot without a row copy", async () => {
    if (!shared || !client) return;
    const f = await fixture();
    const first = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(first);
    await clearRowDescriptors(frozen.id);
    const recovered = await seedAttempt({
      ...f,
      sessionId: f.session.id,
      turnId: first.turnId,
      generation: 2,
    });
    const next = await snapshot(recovered);
    expect(next.descriptors).toEqual(frozen.descriptors);
    expect(next.descriptorHash).toBe(frozen.descriptorHash);
  });

  test("direct SQL sees a set only as the initiating human and only with a visible snapshot naming it", async () => {
    if (!shared || !client) return;
    const f = await fixture();
    const attempt = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(attempt);
    const orphanDescriptors = '[{"orphan": "ø"}]';
    const [orphan] = await shared.admin<{ hash: string }[]>`
      select encode(sha256(convert_to(${orphanDescriptors}::text::jsonb::text, 'UTF8')), 'hex') as hash`;
    await shared.admin`
      insert into preference_registry_descriptor_sets (
        account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
      ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${orphan!.hash},
        ${orphanDescriptors}::text::jsonb)`;
    const app = postgres(shared.appUrl, { max: 1 });
    try {
      const visible = async (subjectId: string) =>
        await app.begin(async (tx) => {
          await tx`select set_config('opengeni.account_id', ${f.accountId}, true)`;
          await tx`select set_config('opengeni.workspace_id', ${f.workspaceId}, true)`;
          await tx`select set_config('opengeni.subject_id', ${subjectId}, true)`;
          await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
          const rows = await tx<{ descriptor_hash: string }[]>`
            select descriptor_hash from preference_registry_descriptor_sets order by descriptor_hash`;
          return rows.map((row) => row.descriptor_hash);
        });
      expect(await visible(f.ownerSubjectId)).toEqual([frozen.descriptorHash]);
      expect(await visible(`user:someone-else-${crypto.randomUUID()}`)).toEqual([]);
      await expectSqlState(
        () =>
          app.begin(async (tx) => {
            await tx`select set_config('opengeni.account_id', ${f.accountId}, true)`;
            await tx`select set_config('opengeni.workspace_id', ${f.workspaceId}, true)`;
            await tx`select set_config('opengeni.subject_id', ${f.ownerSubjectId}, true)`;
            await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
            await tx`
              insert into preference_registry_descriptor_sets (
                account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
              ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${"a".repeat(64)}, '[]')`;
          }),
        "42501",
      );
    } finally {
      await app.end();
    }
  });

  test("sets are immutable, self-verifying and required by rows without a copy", async () => {
    if (!shared || !client) return;
    const f = await fixture();
    const attempt = await seedAttempt({ ...f, sessionId: f.session.id });
    const frozen = await snapshot(attempt);
    await expectSqlState(
      () =>
        shared!.admin`
          update preference_registry_descriptor_sets set descriptors = '[]'
          where workspace_id = ${f.workspaceId}`,
      "55000",
    );
    await expectSqlState(
      () =>
        shared!.admin`
          delete from preference_registry_descriptor_sets where workspace_id = ${f.workspaceId}`,
      "55000",
    );
    await expectSqlState(
      () =>
        shared!.admin`
          insert into preference_registry_descriptor_sets (
            account_id, workspace_id, initiating_human_subject_id, descriptor_hash, descriptors
          ) values (${f.accountId}, ${f.workspaceId}, ${f.ownerSubjectId}, ${"b".repeat(64)}, '[]')`,
      "23514",
    );
    const second = await seedAttempt({ ...f, sessionId: f.session.id });
    // A row without its copy still needs the canonical hash (validation trigger) ...
    await expectSqlState(
      () =>
        shared!.admin`
          insert into preference_registry_snapshots (
            account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
            initiating_human_subject_id, descriptors, descriptor_hash, truncated
          ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
            ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${"c".repeat(64)}, false)`,
      "23514",
    );
    // ... and must name an existing set: the foreign key checks every new row.
    await expectSqlState(
      () =>
        shared!.admin.begin(async (tx) => {
          await tx`alter table preference_registry_snapshots disable trigger preference_registry_snapshots_validate`;
          await tx`
            insert into preference_registry_snapshots (
              account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
              initiating_human_subject_id, descriptors, descriptor_hash, truncated
            ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
              ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${"d".repeat(64)}, false)`;
        }),
      "23503",
    );
    // The canonical hash with no copy and an existing set is accepted.
    await shared.admin`
      insert into preference_registry_snapshots (
        account_id, workspace_id, session_id, turn_id, attempt_id, execution_generation,
        initiating_human_subject_id, descriptors, descriptor_hash, truncated
      ) values (${f.accountId}, ${f.workspaceId}, ${f.session.id}, ${second.turnId},
        ${second.attemptId}, 1, ${f.ownerSubjectId}, null, ${frozen.descriptorHash}, false)`;
    expect(await snapshot(second)).toMatchObject({
      descriptorHash: frozen.descriptorHash,
      descriptors: frozen.descriptors,
    });
  });
});
