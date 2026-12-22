import { type RestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  applySkillLifecycle,
  createSession,
  ensureManagedAccessForUser,
  getOrCreatePreferenceRegistrySnapshot,
  readSessionArchiveRows,
  SESSION_ARCHIVE_EXPORT_TABLES,
  withSessionRlsActorContext,
  type DbClient,
} from "../../src";

// Preference snapshot fixtures under the restricted runtime posture: the app
// role is NOSUPERUSER and NOBYPASSRLS, the migration owner (and so every
// definer) is NOBYPASSRLS, and RLS is forced. Only seeding that has no runtime
// path (turns, attempts, archive state, clearing a row's copy) uses the
// superuser pool.

export type PreferenceAttempt = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  ownerSubjectId: string;
};

export function preferenceDescriptorSetFixture(
  shared: RestrictedRuntimeTestDatabase,
  client: DbClient,
) {
  async function fixture() {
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
      createSession(client.db, {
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

  /** Saves a personal Skill as its owner through the runtime Skill lifecycle. */
  async function savePersonalSkill(
    f: { accountId: string; workspaceId: string; ownerSubjectId: string },
    body: string,
  ) {
    const stableKey = `descriptor-skill-${crypto.randomUUID().slice(0, 8)}`;
    const receipt = await applySkillLifecycle(
      client.db,
      {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        actor: { kind: "human", subjectId: f.ownerSubjectId, principalKind: "human_session" },
      },
      {
        operation: "save",
        operationId: crypto.randomUUID(),
        skillId: crypto.randomUUID(),
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        scope: "user",
        stableKey,
        title: stableKey,
        description: `${stableKey} description`,
        files: [
          {
            path: "SKILL.md",
            content: `---\nname: ${stableKey}\ndescription: ${stableKey} description\n---\n${body}`,
          },
        ],
        reason: "Descriptor set fixture",
      },
    );
    return { stableKey, receipt };
  }

  async function seedAttempt(input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    ownerSubjectId: string;
    turnId?: string;
    generation?: number;
  }): Promise<PreferenceAttempt> {
    const turnId = input.turnId ?? crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const generation = input.generation ?? 1;
    await shared.admin.begin(async (sql) => {
      await sql`select
        set_config('opengeni.account_id', ${input.accountId}, true),
        set_config('opengeni.workspace_id', ${input.workspaceId}, true),
        set_config('opengeni.subject_id', ${input.ownerSubjectId}, true),
        set_config('opengeni.session_variable_set_attachments_v1', '1', true),
        set_config('opengeni.session_inference_claim', '1', true)`;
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

  function claims(attempt: PreferenceAttempt) {
    return {
      accountId: attempt.accountId,
      workspaceId: attempt.workspaceId,
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      executionGeneration: attempt.executionGeneration,
    };
  }

  /** The worker's snapshot call, as the app role under the worker's actor context. */
  async function snapshot(attempt: PreferenceAttempt) {
    return await withSessionRlsActorContext(
      { subjectId: "worker:descriptor-sets", initiatingHumanSubjectId: attempt.ownerSubjectId },
      async () => getOrCreatePreferenceRegistrySnapshot(client.db, claims(attempt)),
    );
  }

  /**
   * The archive export of a session's preference snapshots, read by the app
   * role through the same reader the archive workflow uses.
   */
  async function whileArchiving<T>(attempt: PreferenceAttempt, read: () => Promise<T>) {
    const [before] = await shared.admin<{ state: string | null }[]>`
      select content_archive_state as state from sessions
      where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
    if (before!.state !== null) throw new Error("fixture session is already archived");
    await shared.admin`
      update sessions set content_archive_state = 'archiving',
        content_archive_started_at = now(), content_archive = '{}'::jsonb
      where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
    try {
      return await read();
    } finally {
      await shared.admin`
        update sessions set content_archive_state = null, content_archive_started_at = null,
          content_archive = null
        where workspace_id = ${attempt.workspaceId} and id = ${attempt.sessionId}`;
    }
  }

  async function archiveRows(attempt: PreferenceAttempt): Promise<string[]> {
    const spec = SESSION_ARCHIVE_EXPORT_TABLES.find(
      (table) => table.table === "preference_registry_snapshots",
    );
    if (!spec) throw new Error("preference snapshots are not exported");
    return await whileArchiving(attempt, async () => {
      const rows: string[] = [];
      let after: string[] | null = null;
      for (;;) {
        const page = await readSessionArchiveRows(
          client.db,
          {
            accountId: attempt.accountId,
            workspaceId: attempt.workspaceId,
            sessionId: attempt.sessionId,
          },
          spec,
          { after, limit: 1 },
        );
        rows.push(...page.rows);
        if (!page.last) return rows;
        after = page.last;
      }
    });
  }

  /**
   * The archive definer's rows read by the app role as the snapshots'
   * initiating human, one row per page so paging is exercised too.
   */
  async function humanArchiveRows(
    f: { accountId: string; workspaceId: string; ownerSubjectId: string },
    attempt: PreferenceAttempt,
  ): Promise<string[]> {
    const app = postgres(shared.appUrl, { max: 1, connection: { search_path: shared.schema } });
    try {
      return await whileArchiving(attempt, async () =>
        app.begin(async (tx) => {
          await tx`select
            set_config('opengeni.account_id', ${f.accountId}, true),
            set_config('opengeni.workspace_id', ${f.workspaceId}, true),
            set_config('opengeni.subject_id', ${f.ownerSubjectId}, true),
            set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
          const rows: string[] = [];
          let after: string | null = null;
          for (;;) {
            const page: { id: string; row_json: string }[] = await tx`
              select id::text as id, row_json
              from opengeni_private.session_archive_preference_snapshot_rows(
                ${attempt.workspaceId}::uuid, ${attempt.sessionId}::uuid, ${after}::uuid, 1)`;
            if (page.length === 0) return rows;
            rows.push(page[0]!.row_json);
            after = page[0]!.id;
          }
        }),
      );
    } finally {
      await app.end();
    }
  }

  /** Rewrites one snapshot to the shape the next release writes: no copy of its descriptors. */
  async function clearRowDescriptors(snapshotId: string) {
    await shared.admin.begin(async (tx) => {
      await tx`alter table preference_registry_snapshots disable trigger preference_registry_snapshots_immutable`;
      await tx`update preference_registry_snapshots set descriptors = null where id = ${snapshotId}`;
      await tx`alter table preference_registry_snapshots enable trigger preference_registry_snapshots_immutable`;
    });
  }

  return {
    fixture,
    savePersonalSkill,
    seedAttempt,
    claims,
    snapshot,
    archiveRows,
    humanArchiveRows,
    clearRowDescriptors,
  };
}
