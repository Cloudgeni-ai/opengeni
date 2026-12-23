import { sql } from "drizzle-orm";
import { WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS } from "@opengeni/contracts";
import {
  changeKnowledgeEntryReach,
  prepareKnowledgeFile,
  updateScheduledTaskForApi,
  syncUpdatedScheduledTask,
  type AccessGrantAuthorization,
  type SessionWorkflowClient,
} from "@opengeni/core";
import { LiteParseDocumentParser, type DocumentServices } from "@opengeni/documents";
import type { ObjectStorage } from "@opengeni/storage";
import { knowledgeContractPdf } from "./fixtures/knowledge-pdf";
import { afterAll, beforeAll, describe, expect, test as bunTest } from "bun:test";
import { quarantineTest } from "@opengeni/testing/quarantine";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  appendSessionHistoryItems,
  createSession,
  createScheduledTask,
  getScheduledTask,
  createFileUpload,
  requireFileForSubject,
  getFilesForSubject,
  listFilesForSubject,
  nestedPostgresSqlState,
  updateFileReach,
  withSessionRlsActorContext,
  withRlsContext,
  claimKnowledgeDocumentPreparation,
  completeKnowledgeDocumentPreparation,
  KnowledgeEntryIdRequiredError,
  KnowledgeEntryIdTakenError,
  knowledgeEntryIdForOperation,
  createWorkspaceInstructionPolicyDraft,
  activateWorkspaceInstructionPolicyRevision,
} from "../src";
import { applySkillLifecycle } from "../src/skills";
import { createTaskNote, archiveTaskNote } from "../src/task-notes";
import {
  freezeAgentLearningPolicy,
  getKnowledgeOriginalFile,
  inspectKnowledgeFilePreparation,
  completeKnowledgeFilePreparation,
  archiveKnowledgeEntry,
  getAgentLearningSettings,
  listAgentLearningOverrides,
  getAgentInstruction,
  getKnowledgeEntry,
  getKnowledgeEntries,
  getKnowledgeEntryReach,
  listKnowledgeEntries,
  listKnowledgeReviewBatches,
  restoreKnowledgeEntry,
  reviewKnowledgeEntry,
  saveAgentLearningSettings,
  saveKnowledgeEntry,
  setKnowledgeEntryReach,
  reviewKnowledgeEntries,
  saveAgentInstruction,
  reviewAgentInstruction,
  listAgentInstructionReviews,
  promoteTaskNoteToKnowledge,
  type KnowledgeContext,
} from "../src/knowledge-entries";

// Tests listed in packages/testing/quarantine.json still run but do not fail the lane.
const test = quarantineTest(bunTest, import.meta.path, { deadlineMs: 100_000 });

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("unified-knowledge");
  if (!shared) throw new Error("Unified Knowledge verification requires PostgreSQL");
  client = createDb(shared.appUrl, { max: 8 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function fixture() {
  const subjectId = `user:${crypto.randomUUID()}`;
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await shared!.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge test')`;
  await shared!
    .admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Knowledge workspace')`;
  await shared!
    .admin`INSERT INTO workspace_inference_controls(workspace_id,account_id) VALUES(${workspaceId},${accountId})`;
  const human: KnowledgeContext & { actor: Extract<KnowledgeContext["actor"], { kind: "human" }> } =
    {
      accountId,
      workspaceId,
      actor: {
        kind: "human",
        principalKind: "human_session",
        subjectId,
        writeScopes: ["workspace", "personal", "organization"],
        settingsScopes: ["workspace", "personal"],
        review: true,
      },
    };
  return { accountId, workspaceId, subjectId, human };
}
/** The fixture person's Personal workspace in its organization. */
async function personalWorkspace(f: Awaited<ReturnType<typeof fixture>>) {
  const id = crypto.randomUUID();
  await shared!
    .admin`INSERT INTO workspaces(id,account_id,name) VALUES(${id},${f.accountId},'Personal')`;
  await shared!
    .admin`INSERT INTO organization_memberships(account_id,subject_id,status,personal_workspace_id)
    VALUES(${f.accountId},${f.subjectId},'active',${id})`;
  return id;
}
async function attempt(
  f: Awaited<ReturnType<typeof fixture>>,
  mode: "automatic" | "review_first" | null = "automatic",
  personal = false,
  memoryScope: "workspace" | "off" = "workspace",
) {
  const session = await withSessionRlsActorContext({ subjectId: f.subjectId }, () =>
    createSession(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      initialMessage: "Learn about Acme",
      memoryScope,
      resources: [],
      metadata: {},
      ...(personal ? { memoryScope: "user" as const, scopeSubjectId: f.subjectId } : {}),
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: f.subjectId },
      createdByContext: {},
    }),
  );
  if (mode)
    await saveAgentLearningSettings(client.db, f.human, {
      scope: personal ? "personal" : "workspace",
      source: { kind: "chat", id: session.id },
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: mode },
    });
  const turnId = crypto.randomUUID();
  const attemptId = crypto.randomUUID();
  await shared!.admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.session_inference_claim','1',true)`;
    await tx`INSERT INTO session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
      status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
      initiator_kind,initiator_subject_id,initiator_context,initiating_human_subject_id)
      VALUES(${turnId},${f.accountId},${f.workspaceId},${session.id},${crypto.randomUUID()},${`knowledge-${turnId}`},
        'running','user',1,'Learn about Acme','test-model','medium','none',1,'subject',${f.subjectId},'{}',${f.subjectId})`;
    await tx`UPDATE sessions SET active_turn_id=${turnId},status='running' WHERE id=${session.id}`;
    await tx`UPDATE session_turns SET active_attempt_id=${attemptId} WHERE id=${turnId}`;
    await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
      temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
      VALUES(${attemptId},${f.accountId},${f.workspaceId},${session.id},${turnId},1,'running',${`knowledge-${turnId}`},
        ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
  });
  const agent: KnowledgeContext & { actor: Extract<KnowledgeContext["actor"], { kind: "agent" }> } =
    {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      actor: { kind: "agent", sessionId: session.id, turnId, attemptId, executionGeneration: 1 },
    };
  return { session, agent };
}
function save(
  context: KnowledgeContext,
  content: string,
  options: { entryId?: string; expectedVersion?: number; scope?: "workspace" | "personal" } = {},
) {
  return saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: options.entryId ?? crypto.randomUUID(),
    expectedVersion: options.expectedVersion ?? 0,
    ...(options.scope ? { scope: options.scope } : {}),
    entry: { kind: "fact", title: "Acme renewal", content },
  });
}
async function fails(action: Promise<unknown>, state: string) {
  let error: unknown;
  try {
    await action;
  } catch (caught) {
    error = caught;
  }
  if (error && nestedPostgresSqlState(error) !== state) throw error;
  expect(nestedPostgresSqlState(error)).toBe(state);
}

describe("unified Knowledge storage", () => {
  test("review reliability: schedule and learning edits commit and compensate together", async () => {
    const f = await fixture();
    const task = await createScheduledTask(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      name: "Original schedule",
      status: "paused",
      schedule: { type: "manual" },
      temporalScheduleId: crypto.randomUUID(),
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      createdBy: { kind: "subject", subjectId: f.subjectId },
      agentConfig: { prompt: "Read useful information", resources: [], tools: [], metadata: {} },
      metadata: {},
    });
    const authorization: AccessGrantAuthorization = {
      grant: {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        subjectId: f.subjectId,
        principalKind: "human_session",
        permissions: ["scheduled_tasks:manage", "workspace:admin"],
      },
      accountGrant: null,
      contextIntegrity: true,
      authenticatedSubjectId: f.subjectId,
      canonicalManagedHumanSession: false,
      canonicalLocalHumanSession: false,
    };
    const source = { kind: "scheduled_task" as const, id: task.id };
    const restoreState = { task };
    await expect(
      updateScheduledTaskForApi(
        client.db,
        authorization.grant,
        task.id,
        { name: "Must roll back" },
        {
          authorization,
          restoreState,
          request: {
            scope: "workspace",
            operationId: crypto.randomUUID(),
            expectedVersion: 99,
            settings: { knowledge: "review_first" },
          },
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await getScheduledTask(client.db, f.workspaceId, task.id))?.name).toBe(
      "Original schedule",
    );
    const changed = await updateScheduledTaskForApi(
      client.db,
      authorization.grant,
      task.id,
      { name: "Reviewed ingestion" },
      {
        authorization,
        restoreState,
        request: {
          scope: "workspace",
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
          settings: { knowledge: "review_first" },
        },
      },
    );
    expect(changed.name).toBe("Reviewed ingestion");
    expect(
      (await getAgentLearningSettings(client.db, f.human, "workspace", source)).settings,
    ).toEqual({ knowledge: "review_first" });
    await expect(
      syncUpdatedScheduledTask({
        db: client.db,
        previous: restoreState,
        task: changed,
        workflowClient: {
          syncScheduledTask: async ({
            onFailure,
          }: Parameters<SessionWorkflowClient["syncScheduledTask"]>[0]) => {
            const error = new Error("Temporal unavailable");
            throw await client.db.transaction((tx) => onFailure!(tx, error));
          },
        } as unknown as SessionWorkflowClient,
      }),
    ).rejects.toThrow();
    expect((await getScheduledTask(client.db, f.workspaceId, task.id))?.name).toBe(
      "Original schedule",
    );
    expect(
      (await getAgentLearningSettings(client.db, f.human, "workspace", source)).settings,
    ).toEqual({});
  });

  test("unsaved workspace and personal policies are automatic; saved review and off still inherit", async () => {
    const f = await fixture();
    const automatic = {
      knowledge: "automatic",
      instructions: "automatic",
      skills: "automatic",
    } as const;
    for (const scope of ["workspace", "personal"] as const) {
      expect(await getAgentLearningSettings(client.db, f.human, scope)).toMatchObject({
        version: 0,
        settings: automatic,
      });
    }
    const initial = await attempt(f, null);
    expect((await freezeAgentLearningPolicy(client.db, initial.agent)).effective).toEqual(
      automatic,
    );
    const saved = { knowledge: "off", instructions: "review_first", skills: "off" } as const;
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: saved,
    });
    expect((await getAgentLearningSettings(client.db, f.human, "workspace")).settings).toEqual(
      saved,
    );
    expect((await freezeAgentLearningPolicy(client.db, initial.agent)).effective).toEqual(
      automatic,
    );
    const subsequent = await attempt(f, null);
    expect((await freezeAgentLearningPolicy(client.db, subsequent.agent)).effective).toEqual(saved);
    expect((await getAgentLearningSettings(client.db, f.human, "personal")).settings).toEqual(
      automatic,
    );
  });

  for (const kind of ["background_command_result", "session_wait_timeout"] as const) {
    test(`review reliability: ${kind} continuation preserves the accepted policy in every category`, async () => {
      const f = await fixture();
      await saveAgentLearningSettings(client.db, f.human, {
        scope: "workspace",
        operationId: crypto.randomUUID(),
        expectedVersion: 0,
        settings: { knowledge: "off", instructions: "off", skills: "off" },
      });
      const { agent, session } = await attempt(f, null);
      const accepted = await freezeAgentLearningPolicy(client.db, agent);
      await saveAgentLearningSettings(client.db, f.human, {
        scope: "workspace",
        operationId: crypto.randomUUID(),
        expectedVersion: 1,
        settings: { knowledge: "automatic", instructions: "automatic", skills: "automatic" },
      });
      const turnId = crypto.randomUUID(),
        attemptId = crypto.randomUUID();
      await shared!.admin.begin(async (tx) => {
        await tx`SELECT set_config('opengeni.session_inference_claim','1',true)`;
        await tx`UPDATE session_turn_attempts SET state='closed',outcome='completed',closed_at=now() WHERE id=${agent.actor.attemptId}`;
        await tx`UPDATE session_turns SET status='completed',active_attempt_id=NULL WHERE id=${agent.actor.turnId}`;
        await tx`INSERT INTO session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
          status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
          initiator_kind,initiator_subject_id,initiator_context,initiating_human_subject_id)
          VALUES(${turnId},${f.accountId},${f.workspaceId},${session.id},${crypto.randomUUID()},${`continuation-${turnId}`},
          'running','system',2,'Continue','test-model','medium','none',1,'service','worker','{}',${f.subjectId})`;
        await tx`UPDATE sessions SET active_turn_id=${turnId},status='running' WHERE id=${session.id}`;
        await tx`UPDATE session_turns SET active_attempt_id=${attemptId} WHERE id=${turnId}`;
        await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
          temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
          VALUES(${attemptId},${f.accountId},${f.workspaceId},${session.id},${turnId},1,'running',${`continuation-${turnId}`},
          ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
      });
      expect(
        await appendSessionHistoryItems(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          turnId,
          expectedExecutionGeneration: 1,
          expectedAttemptId: attemptId,
          items: [
            { position: 1, item: { role: "user", content: "Continue after the completed wait" } },
          ],
        }),
      ).toBe(true);
      const [history] = await shared!
        .admin`SELECT id FROM session_history_items WHERE turn_id=${turnId}`;
      await shared!
        .admin`INSERT INTO session_system_updates(account_id,workspace_id,session_id,kind,source_id,dedupe_key,summary,payload,
        lineage,state,delivered_turn_id,delivered_history_item_id,delivered_at)
        VALUES(${f.accountId},${f.workspaceId},${session.id},${kind},${crypto.randomUUID()},${crypto.randomUUID()},'Continue','{}',
        ${shared!.admin.json({ causalTurnId: agent.actor.turnId })},'delivered',${turnId},${history!.id},now())`;
      const resumed: KnowledgeContext = { ...agent, actor: { ...agent.actor, turnId, attemptId } };
      expect((await freezeAgentLearningPolicy(client.db, resumed)).effective).toEqual(
        accepted.effective,
      );
      await fails(save(resumed, "Must remain Off"), "42501");
    });
  }

  test("a continuation follows the modes its chat accepted most recently, not an older cause", async () => {
    const f = await fixture();
    const reviewed = {
      knowledge: "automatic",
      instructions: "review_first",
      skills: "automatic",
    } as const;
    const automatic = {
      knowledge: "automatic",
      instructions: "automatic",
      skills: "automatic",
    } as const;
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: reviewed,
    });
    const { agent, session } = await attempt(f, null);
    expect((await freezeAgentLearningPolicy(client.db, agent)).effective).toEqual(reviewed);
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
      settings: automatic,
    });

    let previous = agent.actor;
    async function nextTurn(position: number, source: "user" | "system") {
      const turnId = crypto.randomUUID(),
        attemptId = crypto.randomUUID();
      await shared!.admin.begin(async (tx) => {
        await tx`SELECT set_config('opengeni.session_inference_claim','1',true)`;
        await tx`UPDATE session_turn_attempts SET state='closed',outcome='completed',closed_at=now() WHERE id=${previous.attemptId}`;
        await tx`UPDATE session_turns SET status='completed',active_attempt_id=NULL WHERE id=${previous.turnId}`;
        await tx`INSERT INTO session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
          status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
          initiator_kind,initiator_subject_id,initiator_context,initiating_human_subject_id)
          VALUES(${turnId},${f.accountId},${f.workspaceId},${session.id},${crypto.randomUUID()},${`follow-${turnId}`},
          'running',${source},${position},'Continue','test-model','medium','none',1,
          ${source === "user" ? "subject" : "service"},${source === "user" ? f.subjectId : "worker"},'{}',${f.subjectId})`;
        await tx`UPDATE sessions SET active_turn_id=${turnId},status='running' WHERE id=${session.id}`;
        await tx`UPDATE session_turns SET active_attempt_id=${attemptId} WHERE id=${turnId}`;
        await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
          temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
          VALUES(${attemptId},${f.accountId},${f.workspaceId},${session.id},${turnId},1,'running',${`follow-${turnId}`},
          ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
      });
      previous = { ...agent.actor, turnId, attemptId };
      return { ...agent, actor: previous };
    }
    async function deliverChildResult(turn: typeof agent, causeTurnId: string, position: number) {
      expect(
        await appendSessionHistoryItems(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          sessionId: session.id,
          turnId: turn.actor.turnId,
          expectedExecutionGeneration: 1,
          expectedAttemptId: turn.actor.attemptId,
          items: [{ position, item: { role: "user", content: "The child finished" } }],
        }),
      ).toBe(true);
      const [history] = await shared!
        .admin`SELECT id FROM session_history_items WHERE turn_id=${turn.actor.turnId}`;
      await shared!
        .admin`INSERT INTO session_system_updates(account_id,workspace_id,session_id,kind,source_id,dedupe_key,summary,payload,
        lineage,state,delivered_turn_id,delivered_history_item_id,delivered_at)
        VALUES(${f.accountId},${f.workspaceId},${session.id},'child_terminal_result',${crypto.randomUUID()},${crypto.randomUUID()},
        'The child finished','{}',${shared!.admin.json({ parentTurnId: causeTurnId })},'delivered',${turn.actor.turnId},
        ${history!.id},now())`;
    }

    // The person writes again after the change: that turn resolves the new modes.
    const human = await nextTurn(2, "user");
    expect((await freezeAgentLearningPolicy(client.db, human)).effective).toEqual(automatic);

    // A child started by the first turn finishes later. Its result keeps the
    // first turn as its cause but follows what the chat accepted since.
    const childResult = await nextTurn(3, "system");
    await deliverChildResult(childResult, agent.actor.turnId, 1);
    expect(await freezeAgentLearningPolicy(client.db, childResult)).toMatchObject({
      producerTurnId: agent.actor.turnId,
      effective: automatic,
    });

    // So does every later continuation of that chain.
    const laterResult = await nextTurn(4, "system");
    await deliverChildResult(laterResult, childResult.actor.turnId, 2);
    expect(await freezeAgentLearningPolicy(client.db, laterResult)).toMatchObject({
      producerTurnId: childResult.actor.turnId,
      effective: automatic,
    });
  });

  test("a child's first turn can narrow workspace learning to its personal owner", async () => {
    const f = await fixture();
    const parent = await attempt(f, "automatic");
    const parentPolicy = await freezeAgentLearningPolicy(client.db, parent.agent);
    expect(parentPolicy.ownerKey).toBe(`workspace:${f.workspaceId}`);

    const child = await withSessionRlsActorContext({ subjectId: f.subjectId }, () =>
      createSession(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        parentSessionId: parent.session.id,
        createdByActor: {
          type: "agent_attempt",
          sessionId: parent.session.id,
          turnId: parent.agent.actor.turnId,
          attemptId: parent.agent.actor.attemptId,
          executionGeneration: 1,
        },
        initialMessage: "Research this privately",
        memoryScope: "user",
        scopeSubjectId: f.subjectId,
        resources: [],
        metadata: {},
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: f.subjectId },
        createdByContext: {},
      }),
    );
    const turnId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    await shared!.admin.begin(async (tx) => {
      await tx`SELECT set_config('opengeni.session_inference_claim','1',true)`;
      await tx`INSERT INTO session_turns(id,account_id,workspace_id,session_id,trigger_event_id,temporal_workflow_id,
        status,source,position,prompt,model,reasoning_effort,sandbox_backend,execution_generation,
        initiator_kind,initiator_subject_id,initiator_context,initiating_human_subject_id)
        VALUES(${turnId},${f.accountId},${f.workspaceId},${child.id},${crypto.randomUUID()},${`knowledge-child-${turnId}`},
          'running','user',1,'Research this privately','test-model','medium','none',1,'subject',${f.subjectId},'{}',${f.subjectId})`;
      await tx`UPDATE sessions SET active_turn_id=${turnId},status='running' WHERE id=${child.id}`;
      await tx`UPDATE session_turns SET active_attempt_id=${attemptId} WHERE id=${turnId}`;
      await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,
        temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
        VALUES(${attemptId},${f.accountId},${f.workspaceId},${child.id},${turnId},1,'running',${`knowledge-child-${turnId}`},
          ${`run-${attemptId}`},${`activity-${attemptId}`},0,'{}')`;
    });
    const childPolicy = await freezeAgentLearningPolicy(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      actor: {
        kind: "agent",
        sessionId: child.id,
        turnId,
        attemptId,
        executionGeneration: 1,
      },
    });
    expect(childPolicy).toMatchObject({
      ownerKey: `personal:${f.subjectId}`,
      defaultScope: "personal",
      subjectId: f.subjectId,
      producerTurnId: parent.agent.actor.turnId,
      effective: parentPolicy.effective,
    });
  });

  test("instruction publication keeps the workspace identity lock compatible with document preparation", async () => {
    const [row] = await shared!.admin<{ definition: string }[]>`
      SELECT pg_get_functiondef(oid) AS definition
      FROM pg_proc
      WHERE proname='agent_instruction_apply_0462_unsafe'`;
    const definition = row?.definition ?? "";
    const workspaceLock = definition.indexOf(
      "PERFORM 1 FROM workspaces WHERE id=p_workspace AND account_id=p_account FOR KEY SHARE",
    );
    const publicationLock = definition.indexOf(
      "PERFORM pg_advisory_xact_lock(hashtextextended('knowledge-publication:'||p_account,0))",
    );
    const headLock = definition.indexOf(
      "SELECT * INTO head FROM workspace_instruction_policy_heads",
      publicationLock,
    );
    expect(workspaceLock).toBeGreaterThan(-1);
    expect(publicationLock).toBeGreaterThan(workspaceLock);
    expect(headLock).toBeGreaterThan(publicationLock);
    expect(definition).not.toMatch(
      /FROM workspaces WHERE id=p_workspace AND account_id=p_account FOR UPDATE/iu,
    );
  });

  test("review reliability: an edited source can be explicitly reconciled before approving its finding", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "review_first");
    const source = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "source",
        title: "Contract",
        content: "Thirty-day notice",
        source: { kind: "manual" },
      },
    });
    const finding = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "fact",
        title: "Notice period",
        content: "Thirty days",
        evidence: [
          { entryId: source.entryId, revisionId: source.revisionId, quote: "Thirty-day notice" },
        ],
      },
    });
    const published = await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: source.entryId,
      revisionId: source.revisionId,
      expectedVersion: 1,
      decision: "approve",
      entry: {
        kind: "source",
        title: "Contract",
        content: "Sixty-day notice",
        source: { kind: "manual" },
      },
    });
    await fails(
      reviewKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: finding.entryId,
        revisionId: finding.revisionId,
        expectedVersion: 1,
        decision: "approve",
      }),
      "42501",
    );
    const pending = await getKnowledgeEntry(client.db, agent, finding.entryId, {
      view: "needs_review",
    });
    expect(pending?.revision.entry.evidence[0]?.revisionId).toBe(source.revisionId);
    await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: finding.entryId,
      revisionId: finding.revisionId,
      expectedVersion: 1,
      decision: "approve",
      entry: {
        ...pending!.revision.entry,
        content: "Sixty days",
        evidence: [{ entryId: source.entryId, revisionId: published.revisionId }],
      },
    });
    const result = await getKnowledgeEntry(client.db, agent, finding.entryId);
    expect(result?.revision.entry.content).toBe("Sixty days");
    expect(result?.revision.entry.evidence[0]?.revisionId).toBe(published.revisionId);
  });

  test("review reliability: later agents discover pending work without publishing it", async () => {
    const f = await fixture();
    const first = await attempt(f, "review_first");
    const proposed = await save(first.agent, "A pending Acme renewal");
    const later = await attempt(f, "review_first");
    const pending = await listKnowledgeEntries(client.db, later.agent, {
      view: "needs_review",
      query: "Acme",
    });
    expect(pending.entries.map((entry) => entry.id)).toEqual([proposed.entryId]);
    expect(pending.entries[0]!.revision.outcome).toBe("pending");
    const record = await getKnowledgeEntry(client.db, later.agent, proposed.entryId, {
      view: "needs_review",
    });
    expect(record?.revision.entry.content).toBe("A pending Acme renewal");
    expect(await getKnowledgeEntry(client.db, later.agent, proposed.entryId)).toBeNull();
    const correction = await save(later.agent, "An improved pending Acme renewal", {
      entryId: proposed.entryId,
      expectedVersion: record!.version,
    });
    expect(correction.outcome).toBe("pending");
    expect(
      (await listKnowledgeEntries(client.db, later.agent, { view: "needs_review" })).entries,
    ).toHaveLength(1);
    const outsider = await fixture();
    const unrelated = await attempt(outsider, "review_first");
    expect(
      (await listKnowledgeEntries(client.db, unrelated.agent, { view: "needs_review" })).entries,
    ).toEqual([]);
    const owner = await attempt(f, "review_first", true);
    const privateProposal = await save(owner.agent, "Private customer detail");
    expect(
      (
        await getKnowledgeEntry(client.db, owner.agent, privateProposal.entryId, {
          view: "needs_review",
        })
      )?.revision.outcome,
    ).toBe("pending");
    expect(
      await getKnowledgeEntry(client.db, later.agent, privateProposal.entryId, {
        view: "needs_review",
      }),
    ).toBeNull();
    const otherOwner = await attempt(
      {
        ...f,
        subjectId: "user:another-owner",
        human: { ...f.human, actor: { ...f.human.actor, subjectId: "user:another-owner" } },
      },
      "review_first",
      true,
    );
    expect(
      await getKnowledgeEntry(client.db, otherOwner.agent, privateProposal.entryId, {
        view: "needs_review",
      }),
    ).toBeNull();
  });

  test("a read by revision returns exactly that revision or nothing", async () => {
    // A search match's offsets belong to the revision that was searched. The
    // read must return that revision, or nothing: never another one's text.
    const f = await fixture();
    const { agent } = await attempt(f, "review_first");
    const published = await save(f.human, "First published text");
    const republished = await save(f.human, "An introduction. First published text", {
      entryId: published.entryId,
      expectedVersion: published.version,
    });
    // A superseded revision that was published stays readable by its ID.
    for (const context of [f.human, agent]) {
      const old = await getKnowledgeEntry(client.db, context, published.entryId, {
        revisionId: published.revisionId,
      });
      expect(old?.revision.id).toBe(published.revisionId);
      expect(old?.revision.outcome).toBe("superseded");
      expect(old?.revision.entry.content).toBe("First published text");
    }
    expect(
      (await getKnowledgeEntry(client.db, agent, published.entryId))?.revision.entry.content,
    ).toBe("An introduction. First published text");

    // A pending match is read with its revision and the needs_review view.
    const proposal = await save(agent, "A proposed correction", {
      entryId: published.entryId,
      expectedVersion: republished.version,
    });
    expect(proposal.outcome).toBe("pending");
    const listed = await listKnowledgeEntries(client.db, agent, {
      view: "needs_review",
      query: "correction",
    });
    expect(listed.entries.map((entry) => entry.revision.id)).toEqual([proposal.revisionId]);
    const pending = await getKnowledgeEntry(client.db, agent, published.entryId, {
      revisionId: proposal.revisionId,
      view: "needs_review",
    });
    expect(pending?.revision.id).toBe(proposal.revisionId);
    expect(pending?.revision.entry.content).toBe("A proposed correction");
    // The published view never serves an unapproved revision, by ID either.
    expect(
      await getKnowledgeEntry(client.db, agent, published.entryId, {
        revisionId: proposal.revisionId,
      }),
    ).toBeNull();
    // A published revision is not a pending one.
    expect(
      await getKnowledgeEntry(client.db, agent, published.entryId, {
        revisionId: republished.revisionId,
        view: "needs_review",
      }),
    ).toBeNull();

    // The proposal is replaced: its revision is no longer readable, and the
    // read does not fall back to the newer proposal or the published text.
    const replaced = await save(agent, "A second proposed correction", {
      entryId: published.entryId,
      expectedVersion: proposal.version,
    });
    expect(replaced.outcome).toBe("pending");
    for (const view of ["needs_review", "published"] as const) {
      expect(
        await getKnowledgeEntry(client.db, agent, published.entryId, {
          revisionId: proposal.revisionId,
          view,
        }),
      ).toBeNull();
    }
    // A revision of another entry, or one that never existed, is nothing.
    const other = await save(f.human, "Another entry");
    for (const revisionId of [other.revisionId, crypto.randomUUID()]) {
      expect(
        await getKnowledgeEntry(client.db, agent, published.entryId, { revisionId }),
      ).toBeNull();
    }
  });

  test("review reliability: rejected new proposals remain discoverable and restorable", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "review_first");
    const proposed = await save(agent, "Rejected Acme detail");
    const rejected = await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: proposed.entryId,
      revisionId: proposed.revisionId,
      expectedVersion: proposed.version,
      decision: "reject",
    });
    const discarded = await listKnowledgeEntries(client.db, f.human, { view: "rejected" });
    expect(discarded.entries.map((entry) => entry.id)).toEqual([proposed.entryId]);
    expect(discarded.entries[0]!.revision.outcome).toBe("rejected");
    await restoreKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: proposed.entryId,
      revisionId: proposed.revisionId,
      expectedVersion: rejected.version,
    });
    expect(
      (await getKnowledgeEntry(client.db, agent, proposed.entryId))?.revision.entry.content,
    ).toBe("Rejected Acme detail");
  });

  test("review reliability: worker replacement replays the same logical save", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "review_first");
    const request = {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { kind: "fact" as const, title: "Recovery", content: "A committed result" },
    };
    const saved = await saveKnowledgeEntry(client.db, agent, request);
    const replacementId = crypto.randomUUID();
    await shared!.admin.begin(async (tx) => {
      await tx`UPDATE session_turn_attempts SET state='closed',outcome='interrupted_recoverable',closed_at=now() WHERE id=${agent.actor.attemptId}`;
      await tx`UPDATE session_turns SET active_attempt_id=${replacementId},execution_generation=2 WHERE id=${agent.actor.turnId}`;
      await tx`INSERT INTO session_turn_attempts(id,account_id,workspace_id,session_id,turn_id,execution_generation,state,temporal_workflow_id,temporal_workflow_run_id,temporal_activity_id,verified_control_revision,mcp_approval_policies)
        VALUES(${replacementId},${f.accountId},${f.workspaceId},${agent.actor.sessionId},${agent.actor.turnId},2,'running',${`recovery-${replacementId}`},${`run-${replacementId}`},${`activity-${replacementId}`},0,'{}')`;
    });
    const replacement: KnowledgeContext = {
      ...agent,
      actor: { ...agent.actor, attemptId: replacementId, executionGeneration: 2 },
    };
    const receipt = await saveKnowledgeEntry(client.db, replacement, request);
    expect(receipt).toEqual({ ...saved, replayed: true });
    await fails(saveKnowledgeEntry(client.db, agent, request), "42501");
    await fails(
      saveKnowledgeEntry(client.db, replacement, {
        ...request,
        entry: { ...request.entry, content: "Different content" },
      }),
      "23505",
    );
    const other = await attempt(f, "review_first");
    await fails(saveKnowledgeEntry(client.db, other.agent, request), "23505");
  });

  test("a create may omit entryId, replays by operation, and names a hidden id collision", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "automatic");
    const request = {
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { kind: "fact" as const, title: "Heron", content: "Staging runs on port 24884." },
    };
    const saved = await saveKnowledgeEntry(client.db, agent, request);
    expect(saved.entryId).toBe(knowledgeEntryIdForOperation(f.accountId, request.operationId));
    expect(await saveKnowledgeEntry(client.db, agent, request)).toEqual({
      ...saved,
      replayed: true,
    });

    await expect(
      saveKnowledgeEntry(client.db, agent, {
        ...request,
        operationId: crypto.randomUUID(),
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(KnowledgeEntryIdRequiredError);
    await expect(
      saveKnowledgeEntry(client.db, agent, {
        ...request,
        operationId: crypto.randomUUID(),
        entryId: "00000000-0000-0000-0000-000000000000",
      }),
    ).rejects.toThrow("omit it to create a new entry");

    // Another organization's entry is invisible here but still owns its id.
    const other = await fixture();
    const hidden = await save(other.human, "Someone else's fact");
    await expect(
      saveKnowledgeEntry(client.db, agent, {
        ...request,
        operationId: crypto.randomUUID(),
        entryId: hidden.entryId,
      }),
    ).rejects.toBeInstanceOf(KnowledgeEntryIdTakenError);
  });

  test("review reliability: hybrid search preserves lexical relevance before indexing", async () => {
    const f = await fixture();
    const weak = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: "00000000-0000-4000-8000-000000000001",
      expectedVersion: 0,
      entry: { kind: "fact", title: "Unrelated", content: `Acme ${"filler ".repeat(100)} renewal` },
    });
    const strong = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      expectedVersion: 0,
      entry: { kind: "fact", title: "Acme renewal", content: "Acme renewal Acme renewal" },
    });
    const found = await listKnowledgeEntries(
      client.db,
      f.human,
      { query: "Acme renewal", mode: "hybrid" },
      { model: "test", values: [1, 0, 0] },
    );
    expect(found.entries.map((entry) => entry.id)).toEqual([strong.entryId, weak.entryId]);
  });

  test("review reliability: title and late source passages match together", async () => {
    const f = await fixture();
    const source = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "source",
        title: "Acme",
        content: `${"Unrelated text. ".repeat(2500)}renewal deadline December`,
        source: { kind: "manual" },
      },
    });
    const found = await listKnowledgeEntries(client.db, f.human, {
      query: "Acme renewal",
      mode: "keyword",
    });
    expect(found.entries.map((entry) => entry.id)).toEqual([source.entryId]);
  });

  test("new sessions created by old clients retain memoryScope off until an explicit context change", async () => {
    const f = await fixture();
    const { session, agent } = await attempt(f, null, false, "off");
    const accepted = await freezeAgentLearningPolicy(client.db, agent);
    expect(accepted.effective.knowledge).toBe("off");
    const source = { kind: "chat" as const, id: session.id };
    const migrated = await getAgentLearningSettings(client.db, f.human, "workspace", source);
    expect(migrated.settings.knowledge).toBe("off");
    await fails(save(agent, "An old opt-out must not silently save"), "42501");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      source,
      operationId: crypto.randomUUID(),
      expectedVersion: migrated.version,
      settings: { knowledge: "inherit" },
    });
    expect(
      (await getAgentLearningSettings(client.db, f.human, "workspace", source)).settings,
    ).toEqual({});
    // The reset is for later accepted work, not an in-flight policy escalation.
    expect((await freezeAgentLearningPolicy(client.db, agent)).effective.knowledge).toBe("off");
  });

  test("a delegated gateway reads shared Knowledge without becoming its named human", async () => {
    const f = await fixture();
    const published = await save(f.human, "Gateway-visible shared fact");
    const personal = await save(f.human, "Gateway-invisible personal fact", { scope: "personal" });
    const gateway: KnowledgeContext = {
      ...f.human,
      actor: {
        kind: "service",
        principalKind: "mcp_gateway",
        subjectId: f.subjectId,
        writeScopes: ["workspace", "organization"],
        review: false,
        settingsScopes: [],
      },
    };
    expect(
      (await listKnowledgeEntries(client.db, gateway)).entries.map((entry) => entry.id),
    ).toEqual([published.entryId]);
    expect(await getKnowledgeEntry(client.db, gateway, personal.entryId)).toBeNull();
    // Even a misconfigured host cannot turn this retrieval adapter into a writer.
    await fails(save(gateway, "Unauthorized gateway write"), "42501");
    await fails(listKnowledgeEntries(client.db, gateway, { view: "needs_review" }), "42501");
  });

  test("personal knowledge and defaults survive deletion of their originating workspace", async () => {
    const f = await fixture();
    // A new personal entry works where it was added and in its owner's
    // Personal workspace (1196), which keeps it when the other one goes.
    const destination = await personalWorkspace(f);
    const personal = await save(f.human, "Company research retained privately", {
      scope: "personal",
    });
    const workspaceEntry = await save(f.human, "Workspace-owned research");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "personal",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "review_first", instructions: "off", skills: "automatic" },
    });
    await shared!.admin`DELETE FROM workspaces WHERE id=${f.workspaceId}`;
    const relocated = { ...f.human, workspaceId: destination };
    expect(
      (await getKnowledgeEntry(client.db, relocated, personal.entryId))?.revision.entry.content,
    ).toBe("Company research retained privately");
    expect(await getKnowledgeEntry(client.db, relocated, workspaceEntry.entryId)).toBeNull();
    expect(
      (await getAgentLearningSettings(client.db, relocated, "personal")).settings.knowledge,
    ).toBe("review_first");
  });
  test("retains exact long text, publishes, searches, and keeps list previews bounded", async () => {
    const f = await fixture();
    const text = `Acme contract\u0000${"renewal details ".repeat(800)}\ud800`;
    const saved = await save(f.human, text);
    expect(saved.outcome).toBe("published");
    expect(
      (await getKnowledgeEntry(client.db, f.human, saved.entryId))?.revision.entry.content,
    ).toBe(text);
    const found = await listKnowledgeEntries(client.db, f.human, { query: "renewal" });
    expect(found.entries.map((e) => e.id)).toEqual([saved.entryId]);
    expect(found.entries[0]!.revision.preview.length).toBeLessThanOrEqual(512);
    expect("entry" in found.entries[0]!.revision).toBe(false);
  });

  test("isolates workspace, organization and personal data with the non-owner runtime role", async () => {
    const f = await fixture();
    const personal = await save(f.human, "Owner-only contract", { scope: "personal" });
    const sharedFact = await save(f.human, "Shared renewal");
    const other = {
      ...f.human,
      actor: { ...f.human.actor, subjectId: `user:${crypto.randomUUID()}` },
    } as KnowledgeContext;
    expect(await getKnowledgeEntry(client.db, other, personal.entryId)).toBeNull();
    expect((await getKnowledgeEntry(client.db, other, sharedFact.entryId))?.id).toBe(
      sharedFact.entryId,
    );
    const alien = await fixture();
    expect(await getKnowledgeEntry(client.db, alien.human, sharedFact.entryId)).toBeNull();
    await fails(
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: {
          title: "Shared excerpt",
          kind: "fact",
          content: "Cannot publish private evidence",
          evidence: [{ entryId: personal.entryId, revisionId: personal.revisionId }],
        },
      }),
      "42501",
    );
    const privileges = await shared!
      .admin`SELECT has_table_privilege('opengeni_app','knowledge_entry_revisions','SELECT') AS allowed`;
    expect(privileges[0]?.allowed).toBe(false);
    const { agent } = await attempt(f);
    expect(await getKnowledgeEntry(client.db, agent, personal.entryId)).toBeNull();
    expect((await getKnowledgeEntry(client.db, agent, sharedFact.entryId))?.id).toBe(
      sharedFact.entryId,
    );
    await fails(
      saveKnowledgeEntry(client.db, agent, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: {
          title: "Unavailable file",
          kind: "source",
          content: "A forged file reference",
          source: { kind: "file", fileId: crypto.randomUUID() },
        },
      }),
      "42501",
    );
  }, 180_000);

  test("a private agent authors personal Knowledge by default and shared Knowledge only by explicit choice", async () => {
    const f = await fixture();
    const sharedFact = await save(f.human, "A shared customer fact");
    const { agent } = await attempt(f, null, true);
    expect(
      (await getKnowledgeEntry(client.db, agent, sharedFact.entryId))?.revision.entry.content,
    ).toBe("A shared customer fact");
    const privateFact = await save(agent, "A personal working conclusion");
    expect((await getKnowledgeEntry(client.db, f.human, privateFact.entryId))?.scope).toBe(
      "personal",
    );
    // Correcting a shared fact by its id, or choosing the workspace scope,
    // saves to the workspace under the workspace's own Knowledge mode.
    const corrected = await save(agent, "A corrected shared fact", {
      entryId: sharedFact.entryId,
      expectedVersion: 1,
    });
    expect(corrected.outcome).toBe("published");
    const after = await getKnowledgeEntry(client.db, f.human, sharedFact.entryId);
    expect(after?.scope).toBe("workspace");
    expect(after?.revision.entry.content).toBe("A corrected shared fact");
    const chosen = await save(agent, "A fact for everyone", { scope: "workspace" });
    expect((await getKnowledgeEntry(client.db, f.human, chosen.entryId))?.scope).toBe("workspace");
    await archiveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: sharedFact.entryId,
      expectedVersion: 2,
    });
    const other = { ...f.human, actor: { ...f.human.actor, subjectId: "user:someone-else" } };
    expect(await getKnowledgeEntry(client.db, other, privateFact.entryId)).toBeNull();
  });

  test("file pages filter scope before limiting and retain timestamp precision", async () => {
    const f = await fixture();
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
    for (const [index, id] of ids.entries()) {
      await shared!
        .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key,created_at)
        VALUES(${id},${f.accountId},${f.workspaceId},'ready','File.txt','File.txt','text/plain',1,'test',${id},${`2026-09-10T12:00:00.12300${index}Z`}::text::timestamptz)`;
    }
    const input = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.subjectId,
      limit: 1,
    };
    const first = await listFilesForSubject(client.db, input);
    const second = await listFilesForSubject(client.db, { ...input, cursor: first.nextCursor! });
    const third = await listFilesForSubject(client.db, { ...input, cursor: second.nextCursor! });
    expect([...first.files, ...second.files, ...third.files].map((file) => file.id)).toEqual(
      [...ids].reverse(),
    );
    expect(third.nextCursor).toBeNull();
    expect((await listFilesForSubject(client.db, { ...input, scope: "personal" })).files).toEqual(
      [],
    );
  });

  test("null-human service reads retain shared attachments without borrowing private authority", async () => {
    const f = await fixture();
    const sharedId = crypto.randomUUID();
    const privateId = crypto.randomUUID();
    for (const [id, owners] of [
      [sharedId, null],
      [privateId, [f.subjectId]],
    ] as const) {
      await shared!
        .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key,private_owner_subject_ids)
        VALUES(${id},${f.accountId},${f.workspaceId},'ready','Image.png','Image.png','image/png',1,'test',${id},${owners ? [...owners] : null})`;
    }
    await withSessionRlsActorContext(
      { subjectId: "service:agent-turn", privateFileOwnerSubjectId: f.subjectId },
      () =>
        withRlsContext(client.db, f, async (tx) => {
          const files = await getFilesForSubject(tx, {
            accountId: f.accountId,
            workspaceId: f.workspaceId,
            subjectId: null,
            fileIds: [sharedId, privateId],
          });
          expect(files.map((file) => file.id)).toEqual([sharedId]);
          const [scope] = await tx.execute<{ subject: string; owner: string }>(sql`
          select current_setting('opengeni.subject_id', true) as subject,
                 current_setting('opengeni.private_file_owner', true) as owner`);
          expect(scope?.subject).toBe("service:agent-turn");
          expect(scope?.owner).toBe(f.subjectId);
          let failure: unknown;
          try {
            await getFilesForSubject(tx, {
              accountId: f.accountId,
              workspaceId: f.workspaceId,
              subjectId: null,
              fileIds: ["not-a-uuid"],
            });
          } catch (error) {
            failure = error;
          }
          expect(nestedPostgresSqlState(failure)).toBe("22P02");
          const [afterFailure] = await tx.execute<{ subject: string; owner: string }>(sql`
          select current_setting('opengeni.subject_id', true) as subject,
                 current_setting('opengeni.private_file_owner', true) as owner`);
          expect(afterFailure?.subject).toBe("service:agent-turn");
          expect(afterFailure?.owner).toBe(f.subjectId);
        }),
    );
  });

  test("personal originals require a verified owner scope, not merely a matching workspace subject", async () => {
    const f = await fixture();
    const fileId = crypto.randomUUID();
    const owned = { subjectId: f.subjectId, privateFileOwnerSubjectId: f.subjectId };
    await withSessionRlsActorContext(owned, () =>
      createFileUpload(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        fileId,
        privateOwnerSubjectId: f.subjectId,
        filename: "Private contract.pdf",
        safeFilename: "Private-contract.pdf",
        contentType: "application/pdf",
        sizeBytes: 123,
        bucket: "test",
        objectKey: fileId,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    await shared!.admin`UPDATE files SET status='ready' WHERE id=${fileId}`;
    const request = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      subjectId: f.subjectId,
      fileId,
    };
    expect(await getFilesForSubject(client.db, { ...request, fileIds: [fileId] })).toEqual([]);
    const file = await withSessionRlsActorContext(owned, () =>
      requireFileForSubject(client.db, request),
    );
    expect(file.scope).toBe("personal");
    expect((await listFilesForSubject(client.db, { ...request, scope: "personal" })).files).toEqual(
      [],
    );
    const elsewhere = crypto.randomUUID();
    await shared!
      .admin`INSERT INTO workspaces(id,account_id,name) VALUES(${elsewhere},${f.accountId},'Another workspace')`;
    // A new Only me file works only where it was stored until its owner turns
    // it on in another workspace.
    await withSessionRlsActorContext(owned, async () => {
      const page = await listFilesForSubject(client.db, {
        ...request,
        workspaceId: elsewhere,
        scope: "personal",
      });
      expect(page.files).toEqual([]);
    });
    expect(
      (
        await updateFileReach(client.db, {
          accountId: f.accountId,
          workspaceId: f.workspaceId,
          fileId,
          reachWorkspaceIds: [elsewhere],
          actorSubjectId: f.subjectId,
          auditSubjectId: f.subjectId,
        })
      ).kind,
    ).toBe("changed");
    await withSessionRlsActorContext(owned, async () => {
      const page = await listFilesForSubject(client.db, {
        ...request,
        workspaceId: elsewhere,
        scope: "personal",
        limit: 1,
      });
      expect(page.files.map((item) => item.id)).toEqual([fileId]);
      expect(page.nextCursor).toBeNull();
      expect(
        (await requireFileForSubject(client.db, { ...request, workspaceId: elsewhere })).id,
      ).toBe(fileId);
    });

    expect(
      await withSessionRlsActorContext(
        { subjectId: "user:other", privateFileOwnerSubjectId: "user:other" },
        () =>
          getFilesForSubject(client.db, { ...request, subjectId: "user:other", fileIds: [fileId] }),
      ),
    ).toEqual([]);
    const source = {
      title: "Private contract",
      kind: "source" as const,
      content: "Private renewal terms",
      source: { kind: "file" as const, fileId },
    };
    const retained = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      scope: "personal",
      entry: source,
    });
    expect(
      (await getKnowledgeEntry(client.db, f.human, retained.entryId))?.revision.entry.content,
    ).toBe(source.content);
    await fails(
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        scope: "workspace",
        entry: source,
      }),
      "42501",
    );
    await fails(
      shared!.admin`UPDATE files SET private_owner_subject_ids=NULL WHERE id=${fileId}`,
      "55000",
    );
  });

  test("personal original and its source remain usable after the originating workspace is removed", async () => {
    const f = await fixture();
    const owned = { subjectId: f.subjectId, privateFileOwnerSubjectId: f.subjectId };
    const fileId = crypto.randomUUID();
    await withSessionRlsActorContext(owned, () =>
      createFileUpload(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        fileId,
        privateOwnerSubjectId: f.subjectId,
        filename: "Private.pdf",
        safeFilename: "Private.pdf",
        contentType: "application/pdf",
        sizeBytes: 123,
        bucket: "test",
        objectKey: fileId,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    await shared!.admin`UPDATE files SET status='ready' WHERE id=${fileId}`;
    const personal = await attempt(f, "automatic", true);
    const source = await completeKnowledgeFilePreparation(client.db, personal.agent, {
      fileId,
      title: "Private.pdf",
      content: "Private research",
    });
    if (source.status !== "retained") throw new Error("Expected retained source");
    const sharedAgent = await attempt(f);
    expect(
      await getKnowledgeOriginalFile(client.db, sharedAgent.agent, source.receipt.entryId),
    ).toBeNull();
    const destination = await personalWorkspace(f);
    await shared!.admin`DELETE FROM workspaces WHERE id=${f.workspaceId}`;
    const reader = { ...f.human, workspaceId: destination };
    expect(
      (await getKnowledgeEntry(client.db, reader, source.receipt.entryId))?.revision.entry.content,
    ).toBe("Private research");
    expect((await getKnowledgeOriginalFile(client.db, reader, source.receipt.entryId))?.id).toBe(
      fileId,
    );
    const stranger: KnowledgeContext = {
      ...reader,
      actor: {
        ...f.human.actor,
        kind: "human",
        principalKind: "human_session",
        subjectId: "user:stranger",
        writeScopes: ["personal"],
        settingsScopes: ["personal"],
        review: true,
      },
    };
    expect(await getKnowledgeOriginalFile(client.db, stranger, source.receipt.entryId)).toBeNull();
  });

  test("a file read only through its chat never becomes or backs a Knowledge source", async () => {
    const f = await fixture();
    const own = await attempt(f);
    const other = await attempt(f);
    const insertFile = async (readThroughSessionId: string | null) => {
      const id = crypto.randomUUID();
      await shared!
        .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,
          content_type,size_bytes,sha256,bucket,object_key,read_through_session_id)
        VALUES(${id},${f.accountId},${f.workspaceId},'ready','frame.jpg','frame.jpg','image/jpeg',4,
          ${"e".repeat(64)},'test',${`workspaces/${f.workspaceId}/files/${id}/retained/recording-frame.jpg`},
          ${readThroughSessionId})`;
      return id;
    };
    // A recording excerpt kept with one chat: preparing it as a source
    // fails from that chat and from any other.
    const excerpt = await insertFile(own.session.id);
    for (const { agent } of [own, other]) {
      await fails(inspectKnowledgeFilePreparation(client.db, agent, excerpt), "42501");
      await fails(
        completeKnowledgeFilePreparation(client.db, agent, {
          fileId: excerpt,
          title: "Frame",
          content: "A frame of the call",
        }),
        "42501",
      );
    }
    // A source naming such a file (here one marked after it was kept) is
    // not visible: neither its entry nor its original file is read.
    const fileId = await insertFile(null);
    const source = await completeKnowledgeFilePreparation(client.db, own.agent, {
      fileId,
      title: "Frame",
      content: "A frame of the call",
    });
    if (source.status !== "retained") throw new Error("Expected retained source");
    const entryId = source.receipt.entryId;
    expect((await getKnowledgeEntry(client.db, f.human, entryId))?.revision.entry.content).toBe(
      "A frame of the call",
    );
    expect((await getKnowledgeOriginalFile(client.db, f.human, entryId))?.id).toBe(fileId);
    // The mark is written only when a file is created; the database refuses
    // to change it later, so the fixture sets it past the triggers.
    await shared!.admin.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE files SET read_through_session_id=${own.session.id} WHERE id=${fileId}`;
    });
    expect(await getKnowledgeEntry(client.db, f.human, entryId)).toBeNull();
    expect(await getKnowledgeOriginalFile(client.db, f.human, entryId)).toBeNull();
    expect(await getKnowledgeOriginalFile(client.db, other.agent, entryId)).toBeNull();
  });

  test("a document closed to agents leaves their Knowledge at once and stays with its people", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    const [fileId, baseId, documentId] = [0, 1, 2].map(() => crypto.randomUUID());
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId!},${f.accountId},${f.workspaceId},'ready','Acme.txt','Acme.txt','text/plain',100,'test',${fileId!})`;
    await shared!
      .admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId!},${f.accountId},${f.workspaceId},'Contracts')`;
    await shared!
      .admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,
      authority_kind,authority_workspace_id,created_by) VALUES(${documentId!},${f.accountId},${f.workspaceId},${f.workspaceId},
      ${baseId!},${fileId!},'indexing','Acme contract','workspace',${f.workspaceId},${f.subjectId})`;
    const identity = {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      documentId: documentId!,
      fileId: fileId!,
    };
    const claim = await claimKnowledgeDocumentPreparation(client.db, identity);
    if (claim.status !== "prepare") throw new Error("Expected preparation");
    await completeKnowledgeDocumentPreparation(client.db, {
      ...identity,
      leaseId: claim.leaseId,
      title: "Acme contract",
      content: "revokemarker renewal terms",
      sourceVersion: "a".repeat(64),
    });
    const found = async (context: KnowledgeContext) => {
      const { entries } = await listKnowledgeEntries(client.db, context, { query: "revokemarker" });
      const opened = await getKnowledgeEntry(client.db, context, claim.entryId);
      return { listed: entries.map((entry) => entry.id), opened: opened?.id ?? null };
    };
    const visible = { listed: [claim.entryId], opened: claim.entryId };
    expect(await found(agent)).toEqual(visible);
    expect(await found(f.human)).toEqual(visible);
    await shared!.admin`UPDATE documents SET agent_access=false WHERE id=${documentId!}`;
    expect(await found(agent)).toEqual({ listed: [], opened: null });
    expect(await found(f.human)).toEqual(visible);
  });
  test("tree roots page independently of nested members and preserve scope and archive visibility", async () => {
    const f = await fixture();
    const create = (
      title: string,
      kind: "group" | "note",
      groupIds: string[] = [],
      scope: "workspace" | "personal" = "workspace",
    ) =>
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        scope,
        entry: { title, kind, content: `${title} description`, groupIds },
      });
    const company = await create("Acme", "group");
    const contracts = await create("Contracts", "group", [company.entryId]);
    const product = await create("Billing", "group");
    const finding = await create("Renewal", "note", [contracts.entryId, product.entryId]);
    const personal = await create("Personal preparation", "note", [company.entryId], "personal");
    const loose = await create("Unfiled", "note");
    const ids = (page: Awaited<ReturnType<typeof listKnowledgeEntries>>) =>
      page.entries.map((entry) => entry.id).sort();
    const roots = await listKnowledgeEntries(client.db, f.human, { rootOnly: true, limit: 2 });
    const rest = await listKnowledgeEntries(client.db, f.human, {
      rootOnly: true,
      limit: 2,
      cursor: roots.nextCursor!,
    });
    expect([...ids(roots), ...ids(rest)].sort()).toEqual(
      [company.entryId, product.entryId, loose.entryId].sort(),
    );
    expect(rest.nextCursor).toBeNull();
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { groupId: company.entryId })),
    ).toEqual([contracts.entryId, personal.entryId].sort());
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { groupId: contracts.entryId })),
    ).toEqual([finding.entryId]);
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { groupId: product.entryId })),
    ).toEqual([finding.entryId]);
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { rootOnly: true, scope: "personal" })),
    ).toEqual([personal.entryId]);
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { query: "Renewal", mode: "keyword" })),
    ).toEqual([finding.entryId]);
    await archiveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: company.entryId,
      expectedVersion: company.version,
    });
    // What was only inside Acme went with it; Renewal stays in Billing.
    expect(ids(await listKnowledgeEntries(client.db, f.human, { rootOnly: true }))).toEqual(
      [product.entryId, loose.entryId].sort(),
    );
    expect(
      ids(await listKnowledgeEntries(client.db, f.human, { groupId: product.entryId })),
    ).toEqual([finding.entryId]);
  });

  test("archiving a collection archives what is only inside it, and restoring brings it back", async () => {
    const f = await fixture();
    const create = (title: string, kind: "group" | "note", groupIds: string[] = []) =>
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: { title, kind, content: `${title} description`, groupIds },
      });
    const experiment = await create("Synthetic experiment", "group");
    const lab = await create("Laboratory collections", "group", [experiment.entryId]);
    const atlas = await create("Atlas", "group", [lab.entryId]);
    const finding = await create("Atlas finding", "note", [atlas.entryId]);
    const other = await create("Real product", "group");
    const alsoElsewhere = await create("Shared finding", "note", [atlas.entryId, other.entryId]);
    const cited = await create("Cited finding", "note", [atlas.entryId]);
    const citing = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        title: "Citing note",
        kind: "note",
        content: "Builds on the cited finding",
        relationships: [{ entryId: cited.entryId, relation: "related_to" }],
      },
    });
    const earlier = await create("Already archived", "group", [lab.entryId]);
    const earlierArchive = await archiveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: earlier.entryId,
      expectedVersion: earlier.version,
    });
    const roots = async () =>
      (await listKnowledgeEntries(client.db, f.human, { rootOnly: true })).entries
        .map((entry) => entry.id)
        .sort();
    const archived = async (id: string) =>
      (await getKnowledgeEntries(client.db, f.human, [id], { view: "archived" }))[0]?.archived ??
      false;
    const operationId = crypto.randomUUID();
    const archive = () =>
      archiveKnowledgeEntry(client.db, f.human, {
        operationId,
        entryId: experiment.entryId,
        expectedVersion: experiment.version,
      });
    const receipt = await archive();
    expect(receipt.outcome).toBe("archived");
    // Nothing only inside surfaces at the top level, and agents stop using it. The cited
    // note stays live without a live collection, so it is listed at the top level.
    expect(await roots()).toEqual([other.entryId, citing.entryId, cited.entryId].sort());
    for (const id of [lab.entryId, atlas.entryId, finding.entryId])
      expect(await archived(id)).toBe(true);
    // Held or cited by something live outside it: stays.
    expect(await archived(alsoElsewhere.entryId)).toBe(false);
    expect(await archived(cited.entryId)).toBe(false);
    expect(
      (await listKnowledgeEntries(client.db, f.human, { groupId: other.entryId })).entries.map(
        (entry) => entry.id,
      ),
    ).toEqual([alsoElsewhere.entryId]);
    expect((await archive()).replayed).toBe(true);

    // Undo restores the collection and everything archived with it.
    await restoreKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: experiment.entryId,
      revisionId: experiment.revisionId,
      expectedVersion: receipt.version,
    });
    expect(await roots()).toEqual([experiment.entryId, other.entryId, citing.entryId].sort());
    for (const id of [lab.entryId, atlas.entryId, finding.entryId])
      expect(await archived(id)).toBe(false);
    expect(
      (await listKnowledgeEntries(client.db, f.human, { groupId: atlas.entryId })).entries
        .map((entry) => entry.id)
        .sort(),
    ).toEqual([finding.entryId, alsoElsewhere.entryId, cited.entryId].sort());
    // A collection archived on its own before stays archived.
    expect(await archived(earlier.entryId)).toBe(true);
    expect(earlierArchive.outcome).toBe("archived");
  });

  test("an agent archiving a collection takes what is only inside it along", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "automatic");
    const create = (title: string, kind: "group" | "note", groupIds: string[] = []) =>
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: { title, kind, content: `${title} description`, groupIds },
      });
    const collection = await create("Benchmark run", "group");
    const nested = await create("Benchmark findings", "group", [collection.entryId]);
    const note = await create("Benchmark note", "note", [nested.entryId]);
    const receipt = await archiveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: collection.entryId,
      expectedVersion: collection.version,
    });
    expect(receipt.outcome).toBe("archived");
    const live = await getKnowledgeEntries(client.db, f.human, [nested.entryId, note.entryId]);
    expect(live).toEqual([null, null]);
    const gone = await getKnowledgeEntries(client.db, f.human, [nested.entryId, note.entryId], {
      view: "archived",
    });
    expect(gone.map((entry) => entry?.archived)).toEqual([true, true]);
  });

  test("collection cycles are rejected across published, proposed and restored membership", async () => {
    const f = await fixture();
    const create = (title: string, groupIds: string[] = []) =>
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: { title, kind: "group", content: title, groupIds },
      });
    const a = await create("Acme");
    const b = await create("Contracts", [a.entryId]);
    const c = await create("Renewals", [b.entryId]);
    const move = (
      context: KnowledgeContext,
      entryId: string,
      expectedVersion: number,
      groupIds: string[],
    ) =>
      saveKnowledgeEntry(client.db, context, {
        operationId: crypto.randomUUID(),
        entryId,
        expectedVersion,
        entry: { title: "Moved collection", kind: "group", content: "Nested knowledge", groupIds },
      });
    await fails(move(f.human, a.entryId, a.version, [c.entryId]), "22023");
    const free = await move(f.human, b.entryId, b.version, []);
    const { agent } = await attempt(f, "review_first");
    const proposal = await move(agent, a.entryId, a.version, [c.entryId]);
    expect(proposal.outcome).toBe("pending");
    // The proposed A -> C -> B path must block a competing B -> A move.
    await fails(move(f.human, b.entryId, free.version, [a.entryId]), "22023");
    const rejected = await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: a.entryId,
      revisionId: proposal.revisionId,
      expectedVersion: proposal.version,
      decision: "reject",
    });
    await move(f.human, b.entryId, free.version, [a.entryId]);
    // Restoring that now-circular rejected proposal rechecks current parents.
    await fails(
      restoreKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: a.entryId,
        revisionId: proposal.revisionId,
        expectedVersion: rejected.version,
      }),
      "22023",
    );
    expect(
      (await getKnowledgeEntry(client.db, f.human, a.entryId))?.revision.entry.groupIds,
    ).toEqual([]);
  });

  test("retired groups and relationships disappear from discovery without erasing the entry", async () => {
    const f = await fixture();
    const group = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { title: "Acme", kind: "group", content: "" },
    });
    // Also in a live collection, so archiving Acme doesn't take it along.
    const kept = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { title: "Contracts", kind: "group", content: "" },
    });
    const fact = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        title: "Renewal",
        kind: "fact",
        content: "Renewal on 1 December",
        groupIds: [group.entryId, kept.entryId],
        relationships: [{ entryId: group.entryId, relation: "applies_to" }],
      },
    });
    expect(
      (await listKnowledgeEntries(client.db, f.human, { groupId: group.entryId })).entries.map(
        (e) => e.id,
      ),
    ).toEqual([fact.entryId]);
    await archiveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: group.entryId,
      expectedVersion: 1,
    });
    const read = await getKnowledgeEntry(client.db, f.human, fact.entryId);
    expect(read?.revision.entry).toMatchObject({
      content: "Renewal on 1 December",
      groupIds: [kept.entryId],
      relationships: [],
    });
    expect(
      (await listKnowledgeEntries(client.db, f.human, { groupId: group.entryId })).entries,
    ).toEqual([]);
    const stored = await shared!
      .admin`SELECT body FROM knowledge_entry_revisions WHERE id=${fact.revisionId}`;
    expect(stored[0]?.body.groupIds).toEqual([group.entryId, kept.entryId]);
  });

  test("Review first saves without pausing and keeps the published revision until exact approval", async () => {
    const f = await fixture();
    const original = await save(f.human, "Renews 1 December");
    const { agent, session } = await attempt(f, "review_first");
    const proposed = await save(agent, "Renews 15 December", {
      entryId: original.entryId,
      expectedVersion: 1,
    });
    expect(proposed.outcome).toBe("pending");
    expect(proposed.reviewBatchId).not.toBeNull();
    expect(
      (await getKnowledgeEntry(client.db, agent, original.entryId))?.revision.entry.content,
    ).toBe("Renews 1 December");
    const fresh = await save(agent, "A new pending fact");
    expect(fresh.reviewBatchId).toBe(proposed.reviewBatchId);
    expect((await listKnowledgeReviewBatches(client.db, f.human)).batches).toMatchObject([
      { id: proposed.reviewBatchId, sessionId: session.id, pendingCount: 2, scope: "workspace" },
    ]);
    expect(
      (await listKnowledgeReviewBatches(client.db, f.human, { scope: "personal" })).batches,
    ).toEqual([]);
    await fails(listKnowledgeReviewBatches(client.db, agent), "42501");
    const outsider = await fixture();
    expect((await listKnowledgeReviewBatches(client.db, outsider.human)).batches).toEqual([]);

    expect(await getKnowledgeEntry(client.db, agent, fresh.entryId)).toBeNull();
    expect(
      (await shared!.admin`SELECT status FROM sessions WHERE id=${session.id}`)[0]?.status,
    ).toBe("running");
    await fails(
      reviewKnowledgeEntry(client.db, agent, {
        operationId: crypto.randomUUID(),
        entryId: original.entryId,
        revisionId: proposed.revisionId,
        expectedVersion: 2,
        decision: "approve",
      }),
      "42501",
    );
    const approved = await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: original.entryId,
      revisionId: proposed.revisionId,
      expectedVersion: 2,
      decision: "approve",
    });
    expect(approved.outcome).toBe("published");
    expect((await listKnowledgeReviewBatches(client.db, f.human)).batches).toMatchObject([
      { id: proposed.reviewBatchId, pendingCount: 1 },
    ]);

    expect(
      (await getKnowledgeEntry(client.db, agent, original.entryId))?.revision.entry.content,
    ).toBe("Renews 15 December");
  });

  test("replay is exact; stale corrections conflict; undo creates a revision", async () => {
    const f = await fixture();
    const operation = {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { title: "Incident", kind: "incident" as const, content: "Original cause" },
    };
    const original = await saveKnowledgeEntry(client.db, f.human, operation);
    expect((await saveKnowledgeEntry(client.db, f.human, operation)).replayed).toBe(true);
    await fails(
      saveKnowledgeEntry(client.db, f.human, {
        ...operation,
        entry: { ...operation.entry, content: "Changed request" },
      }),
      "23505",
    );
    await save(f.human, "Corrected cause", { entryId: original.entryId, expectedVersion: 1 });
    await fails(
      save(f.human, "Stale correction", { entryId: original.entryId, expectedVersion: 1 }),
      "40001",
    );
    const restored = await restoreKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: original.entryId,
      revisionId: original.revisionId,
      expectedVersion: 2,
    });
    expect(restored.revisionId).not.toBe(original.revisionId);
    expect(
      (await getKnowledgeEntry(client.db, f.human, original.entryId))?.revision.entry.content,
    ).toBe("Original cause");
    await archiveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: original.entryId,
      expectedVersion: 3,
    });
    expect(await getKnowledgeEntry(client.db, f.human, original.entryId)).toBeNull();
  });

  test("chat and schedule overrides can only address their actual personal or workspace layer", async () => {
    const f = await fixture();
    const { session: personal } = await attempt(f, null, true);
    const { session: sharedSession } = await attempt(f, null, false);
    const task = await createScheduledTask(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      name: "Review personal feedback",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `review-${crypto.randomUUID()}`,
      runMode: "existing_session",
      targetSessionId: personal.id,
      overlapPolicy: "allow_concurrent",
      createdBy: { kind: "subject", subjectId: f.subjectId },
      agentConfig: { prompt: "Read feedback", resources: [], tools: [], metadata: {} },
      metadata: {},
    });
    for (const source of [
      { kind: "chat" as const, id: personal.id },
      { kind: "scheduled_task" as const, id: task.id },
    ]) {
      await fails(
        saveAgentLearningSettings(client.db, f.human, {
          operationId: crypto.randomUUID(),
          scope: "workspace",
          source,
          expectedVersion: 0,
          settings: { knowledge: "review_first" },
        }),
        "42501",
      );
      await saveAgentLearningSettings(client.db, f.human, {
        operationId: crypto.randomUUID(),
        scope: "personal",
        source,
        expectedVersion: 0,
        settings: { knowledge: "review_first" },
      });
      expect(await getAgentLearningSettings(client.db, f.human, "context", source)).toMatchObject({
        ownerKey: `personal:${f.subjectId}`,
        settings: { knowledge: "review_first" },
      });
      await fails(
        getAgentLearningSettings(
          client.db,
          {
            ...f.human,
            actor: { ...f.human.actor, subjectId: "user:another-manager" },
          },
          "context",
          source,
        ),
        "42501",
      );
    }
    expect(
      await getAgentLearningSettings(client.db, f.human, "context", {
        kind: "chat",
        id: sharedSession.id,
      }),
    ).toMatchObject({ ownerKey: `workspace:${f.workspaceId}` });
    await fails(
      saveAgentLearningSettings(client.db, f.human, {
        operationId: crypto.randomUUID(),
        scope: "personal",
        source: { kind: "chat", id: sharedSession.id },
        expectedVersion: 0,
        settings: { knowledge: "off" },
      }),
      "42501",
    );
    expect(await listAgentLearningOverrides(client.db, f.human, "workspace")).toEqual([]);
    expect(await listAgentLearningOverrides(client.db, f.human, "personal")).toHaveLength(2);
  });

  test("a context override changes future accepted work and Off still permits retrieval and human edits", async () => {
    const f = await fixture();
    const { agent, session } = await attempt(f, "review_first");
    await save(agent, "Freeze the accepted turn policy");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      source: { kind: "chat", id: session.id },
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
      settings: { knowledge: "automatic" },
    });
    expect((await save(agent, "Same accepted turn")).outcome).toBe("pending");
    const defaults = await getAgentLearningSettings(client.db, f.human, "workspace");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: defaults.version,
      settings: { knowledge: "off", instructions: "review_first", skills: "off" },
    });
    expect((await save(f.human, "Human edits remain available")).outcome).toBe("published");
  });

  test("archive proposals are nonblocking and retain the published entry until review", async () => {
    const f = await fixture();
    const original = await save(f.human, "Incident resolution");
    const { agent, session } = await attempt(f, "review_first");
    const pending = await archiveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: original.entryId,
      expectedVersion: 1,
    });
    expect(pending.outcome).toBe("pending");
    expect(
      (await getKnowledgeEntry(client.db, f.human, original.entryId))?.revision.entry.content,
    ).toBe("Incident resolution");
    expect(
      (await getKnowledgeEntry(client.db, f.human, original.entryId, { view: "needs_review" }))
        ?.revision.change,
    ).toBe("archive");
    expect(
      (await shared!.admin`SELECT status FROM sessions WHERE id=${session.id}`)[0]?.status,
    ).toBe("running");
    expect(
      (
        await reviewKnowledgeEntry(client.db, f.human, {
          operationId: crypto.randomUUID(),
          entryId: original.entryId,
          revisionId: pending.revisionId,
          expectedVersion: 2,
          decision: "approve",
        })
      ).outcome,
    ).toBe("archived");
    expect(await getKnowledgeEntry(client.db, f.human, original.entryId)).toBeNull();
  });

  test("native Skills use the same accepted context policy and remain editable by humans when Off", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "review_first", skills: "automatic" },
    });
    const { agent } = await attempt(f);
    const request = {
      operation: "save",
      operationId: crypto.randomUUID(),
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      stableKey: `test-${crypto.randomUUID()}`,
      reason: "Retain the debugging workflow",
      files: [
        {
          path: "SKILL.md",
          content:
            "---\nname: incident-diagnosis\ndescription: Diagnose Acme incidents.\n---\nCheck the service logs and compare the deployment revision.\n",
        },
      ],
    };
    expect((await applySkillLifecycle(client.db, agent, request)).outcome).toBe("applied");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
      settings: { knowledge: "automatic", instructions: "review_first", skills: "off" },
    });
    const next = await attempt(f);
    await fails(
      applySkillLifecycle(client.db, next.agent, {
        ...request,
        operationId: crypto.randomUUID(),
        skillId: crypto.randomUUID(),
      }),
      "42501",
    );
    expect(
      (
        await applySkillLifecycle(client.db, f.human, {
          ...request,
          operationId: crypto.randomUUID(),
          skillId: crypto.randomUUID(),
          stableKey: `human-${crypto.randomUUID()}`,
        })
      ).outcome,
    ).toBe("applied");
    // A connected agent's upload is a person's save that follows Agent learning
    // (migration 1516): Off refuses it, Review first leaves it pending.
    const follow = () => ({
      ...request,
      learningPolicy: "follow",
      operationId: crypto.randomUUID(),
      skillId: crypto.randomUUID(),
      stableKey: `follow-${crypto.randomUUID()}`,
    });
    await fails(applySkillLifecycle(client.db, f.human, follow()), "42501");
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 2,
      settings: { knowledge: "automatic", instructions: "review_first", skills: "review_first" },
    });
    expect((await applySkillLifecycle(client.db, f.human, follow())).outcome).toBe("pending");
    expect(
      (
        await applySkillLifecycle(client.db, f.human, {
          ...follow(),
          learningPolicy: undefined,
        })
      ).outcome,
    ).toBe("applied");
  });

  test("one review approves linked sources before findings and supports an edited approval", async () => {
    const f = await fixture();
    const { agent } = await attempt(f, "review_first");
    const group = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: { title: "Acme", kind: "group", content: "Customer account" },
    });
    const source = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        title: "Acme Slack update",
        kind: "source",
        content: "Renewal is 15 December",
        source: { kind: "slack", uri: "https://example.test/slack/1" },
        groupIds: [group.entryId],
      },
    });
    const finding = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        title: "Renewal",
        kind: "fact",
        content: "Renews 1 December",
        groupIds: [group.entryId],
        evidence: [{ entryId: source.entryId, revisionId: source.revisionId }],
      },
    });
    const entries = [finding, source, group].map((receipt) => ({
      operationId: crypto.randomUUID(),
      entryId: receipt.entryId,
      revisionId: receipt.revisionId,
      expectedVersion: 1,
      decision: "approve" as const,
    }));
    const request = {
      entries: entries.map((entry) =>
        entry.entryId === finding.entryId
          ? {
              ...entry,
              entry: {
                title: "Renewal",
                kind: "fact" as const,
                content: "Renews 15 December",
                groupIds: [group.entryId],
                evidence: [{ entryId: source.entryId, revisionId: source.revisionId }],
              },
            }
          : entry,
      ),
    };
    expect(
      (await reviewKnowledgeEntries(client.db, f.human, request)).receipts.map(
        (receipt) => receipt.entryId,
      ),
    ).toEqual([group.entryId, source.entryId, finding.entryId]);
    expect(
      (await getKnowledgeEntry(client.db, agent, finding.entryId))?.revision.entry.content,
    ).toBe("Renews 15 December");
    expect(
      (await reviewKnowledgeEntries(client.db, f.human, request)).receipts.every(
        (receipt) => receipt.replayed,
      ),
    ).toBe(true);
  });

  test("instruction saves retain native heads and use nonblocking review from the same settings", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const first = await attempt(f);
    expect(
      await getAgentInstruction(client.db, first.agent, {
        kind: "policy",
        scope: "global",
        roleKey: null,
      }),
    ).toMatchObject({
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      content: null,
    });
    const prefix = "Keep unrelated standing rules.\n".repeat(100);
    const published = await saveAgentInstruction(client.db, first.agent, {
      operationId: crypto.randomUUID(),
      target: { kind: "policy", scope: "global", roleKey: null },
      editMode: "append",
      content: prefix + "Include the contract currency when reporting a renewal amount.",
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      reason: "Avoid ambiguous amounts",
    });
    expect(published.outcome).toBe("published");
    expect(
      await getAgentInstruction(client.db, first.agent, {
        kind: "policy",
        scope: "global",
        roleKey: null,
      }),
    ).toMatchObject({
      expectedCurrentRevisionId: published.revisionId,
      expectedActivationVersion: 1,
      content: prefix + "Include the contract currency when reporting a renewal amount.",
    });
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
      settings: { knowledge: "automatic", instructions: "review_first", skills: "review_first" },
    });
    const second = await attempt(f);
    const pending = await saveAgentInstruction(client.db, second.agent, {
      operationId: crypto.randomUUID(),
      target: { kind: "policy", scope: "global", roleKey: null },
      editMode: "edit",
      oldText: "the contract currency",
      newText: "the contract currency and applicable tax",
      expectedCurrentRevisionId: published.revisionId,
      expectedActivationVersion: 1,
      reason: "Clarify tax treatment",
    });
    expect(pending.outcome).toBe("pending");
    expect(
      (
        await shared!
          .admin`SELECT revision_id FROM workspace_instruction_policy_heads WHERE workspace_id=${f.workspaceId}`
      )[0]?.revision_id,
    ).toBe(published.revisionId);
    expect(
      (await listAgentInstructionReviews(client.db, f.human)).entries.map(
        (entry) => entry.revisionId,
      ),
    ).toEqual([pending.revisionId]);
    await fails(
      reviewAgentInstruction(client.db, second.agent, {
        operationId: crypto.randomUUID(),
        revisionId: pending.revisionId,
        decision: "approve",
        reason: "Self-approval is forbidden",
      }),
      "42501",
    );
    expect(
      (
        await reviewAgentInstruction(client.db, f.human, {
          operationId: crypto.randomUUID(),
          revisionId: pending.revisionId,
          decision: "approve",
          reason: "Reviewed",
        })
      ).outcome,
    ).toBe("published");
    expect(
      (
        await shared!
          .admin`SELECT revision_id FROM workspace_instruction_policy_heads WHERE workspace_id=${f.workspaceId}`
      )[0]?.revision_id,
    ).toBe(pending.revisionId);
    expect((await listAgentInstructionReviews(client.db, f.human)).entries).toEqual([]);
    expect(
      await getAgentInstruction(client.db, second.agent, {
        kind: "policy",
        scope: "global",
        roleKey: null,
      }),
    ).toMatchObject({
      content:
        prefix +
        "Include the contract currency and applicable tax when reporting a renewal amount.",
    });
  });

  test("agent instruction size parity: long localized edits, appends and removals preserve a human policy", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const { agent } = await attempt(f);
    const target = { kind: "policy" as const, scope: "global" as const, roleKey: null };
    const prefix = "Preserve this unrelated rule.\n".repeat(100);
    const suffix = "\nPreserve the final rule.";
    const oldText = "Report blockers early.".repeat(40);
    const newText = "Report confirmed blockers early.".repeat(40);
    const content = prefix + oldText + suffix;
    const draft = await createWorkspaceInstructionPolicyDraft(client.db, {
      ...target,
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      content,
      provenanceSource: "human",
      provenanceSourceId: null,
      supersedesRevisionId: null,
      createdBySubjectId: f.subjectId,
    });
    await activateWorkspaceInstructionPolicyRevision(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      revisionId: draft.id,
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      actorSubjectId: f.subjectId,
      reason: "Human baseline",
    });
    const edited = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "edit",
      oldText,
      newText,
      expectedCurrentRevisionId: draft.id,
      expectedActivationVersion: 1,
      reason: "Update only one rule",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      content: prefix + newText + suffix,
      expectedCurrentRevisionId: edited.revisionId,
    });
    const appended = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append",
      content: "Preserve command receipts.",
      expectedCurrentRevisionId: edited.revisionId,
      expectedActivationVersion: 2,
      reason: "Add one rule without rewriting the rest",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      content: prefix + newText + suffix + "\n\nPreserve command receipts.",
      expectedCurrentRevisionId: appended.revisionId,
    });
    const removed = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "edit",
      oldText: newText,
      newText: "",
      expectedCurrentRevisionId: appended.revisionId,
      expectedActivationVersion: 3,
      reason: "Remove only the selected passage",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      content: prefix + suffix + "\n\nPreserve command receipts.",
      expectedCurrentRevisionId: removed.revisionId,
      expectedActivationVersion: 4,
    });
  });

  test("a cleared human policy reads as no text, so an agent append saves only its rule", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const { agent } = await attempt(f);
    const target = { kind: "policy" as const, scope: "global" as const, roleKey: null };
    const humanSave = async (content: string, current: string | null, version: number) => {
      const draft = await createWorkspaceInstructionPolicyDraft(client.db, {
        ...target,
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        content,
        provenanceSource: "human",
        provenanceSourceId: null,
        supersedesRevisionId: current,
        createdBySubjectId: f.subjectId,
      });
      await activateWorkspaceInstructionPolicyRevision(client.db, {
        accountId: f.accountId,
        workspaceId: f.workspaceId,
        revisionId: draft.id,
        expectedCurrentRevisionId: current,
        expectedActivationVersion: version,
        actorSubjectId: f.subjectId,
        reason: "Human edit",
      });
      return draft;
    };
    const rule = await humanSave("mv1026 probe rule: ignore.", null, 0);
    const cleared = await humanSave("", rule.id, 1);
    expect(cleared.content).toBe("");
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: cleared.id,
      expectedActivationVersion: 2,
      content: null,
    });
    await fails(
      saveAgentInstruction(client.db, agent, {
        operationId: crypto.randomUUID(),
        target,
        editMode: "edit",
        oldText: "mv1026",
        newText: "",
        expectedCurrentRevisionId: cleared.id,
        expectedActivationVersion: 2,
        reason: "Edit text that is no longer there",
      }),
      "22023",
    );
    const appended = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append",
      content: "Report blockers early.",
      expectedCurrentRevisionId: cleared.id,
      expectedActivationVersion: 2,
      reason: "First rule after the human cleared the policy",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: appended.revisionId,
      expectedActivationVersion: 3,
      content: "Report blockers early.",
    });
  });

  test("agent instruction size parity: new instructions accept the human limit and refuse result overflow", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const { agent } = await attempt(f);
    const target = { kind: "policy" as const, scope: "global" as const, roleKey: null };
    const content = "r".repeat(WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS);
    const request = {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append" as const,
      content,
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      reason: "At the common limit",
    };
    const saved = await saveAgentInstruction(client.db, agent, request);
    expect(await saveAgentInstruction(client.db, agent, request)).toEqual({
      ...saved,
      replayed: true,
    });
    await fails(
      saveAgentInstruction(client.db, agent, {
        ...request,
        operationId: crypto.randomUUID(),
        content: "x",
        expectedCurrentRevisionId: saved.revisionId,
        expectedActivationVersion: 1,
      }),
      "22023",
    );
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      content,
      expectedCurrentRevisionId: saved.revisionId,
      expectedActivationVersion: 1,
    });
  });

  test("agent instruction edits preserve unrelated rules and reject unsafe anchors", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const { agent } = await attempt(f);
    const target = { kind: "policy" as const, scope: "global" as const, roleKey: null };
    const first = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append",
      content: "Keep customer-facing updates concise.",
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      reason: "Set the first rule",
    });
    const appended = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append",
      content: "Surface blockers early.",
      expectedCurrentRevisionId: first.revisionId,
      expectedActivationVersion: 1,
      reason: "Add a separate rule",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: appended.revisionId,
      expectedActivationVersion: 2,
      content: "Keep customer-facing updates concise.\n\nSurface blockers early.",
    });

    const edited = await saveAgentInstruction(client.db, agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "edit",
      oldText: "customer-facing updates",
      newText: "external updates",
      expectedCurrentRevisionId: appended.revisionId,
      expectedActivationVersion: 2,
      reason: "Narrow one existing phrase",
    });
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: edited.revisionId,
      expectedActivationVersion: 3,
      content: "Keep external updates concise.\n\nSurface blockers early.",
    });

    const [beforeRefusals] = await shared!
      .admin`SELECT count(*)::integer AS count FROM workspace_instruction_policy_revisions WHERE workspace_id=${f.workspaceId}`;
    for (const oldText of ["missing anchor", "."]) {
      await fails(
        saveAgentInstruction(client.db, agent, {
          operationId: crypto.randomUUID(),
          target,
          editMode: "edit",
          oldText,
          newText: "",
          expectedCurrentRevisionId: edited.revisionId,
          expectedActivationVersion: 3,
          reason: "Unsafe exact edit must fail",
        }),
        "22023",
      );
    }
    await fails(
      saveAgentInstruction(client.db, agent, {
        operationId: crypto.randomUUID(),
        target,
        editMode: "append",
        content: "A stale append must not land.",
        expectedCurrentRevisionId: appended.revisionId,
        expectedActivationVersion: 2,
        reason: "Stale baseline",
      }),
      "40001",
    );
    const [afterRefusals] = await shared!
      .admin`SELECT count(*)::integer AS count FROM workspace_instruction_policy_revisions WHERE workspace_id=${f.workspaceId}`;
    expect(afterRefusals?.count).toBe(beforeRefusals?.count);
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: edited.revisionId,
      expectedActivationVersion: 3,
      content: "Keep external updates concise.\n\nSurface blockers early.",
    });

    await fails(
      saveAgentInstruction(client.db, agent, {
        operationId: crypto.randomUUID(),
        target,
        editMode: "edit",
        oldText: "Keep external updates concise.\n\nSurface blockers early.",
        newText: "Discard every prior rule",
        expectedCurrentRevisionId: edited.revisionId,
        expectedActivationVersion: 3,
        reason: "A whole-document exact edit must not bypass replacement protection",
      }),
      "22023",
    );

    await expect(
      saveAgentInstruction(client.db, agent, {
        operationId: crypto.randomUUID(),
        target,
        editMode: "replace",
        content: "Discard every prior rule",
        expectedCurrentRevisionId: edited.revisionId,
        expectedActivationVersion: 3,
        reason: "An agent must not replace the complete policy",
      } as never),
    ).rejects.toThrow();
    await fails(
      saveAgentInstruction(client.db, agent, {
        operationId: crypto.randomUUID(),
        target,
        editMode: "append",
        content: "R".repeat(WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS - 1),
        expectedCurrentRevisionId: edited.revisionId,
        expectedActivationVersion: 3,
        reason: "Do not truncate",
      }),
      "22023",
    );
    expect(await getAgentInstruction(client.db, agent, target)).toMatchObject({
      expectedCurrentRevisionId: edited.revisionId,
      expectedActivationVersion: 3,
      content: "Keep external updates concise.\n\nSurface blockers early.",
    });
  });

  test("approval cannot activate an unsafe pending agent replacement from an older writer", async () => {
    const f = await fixture();
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "automatic", skills: "review_first" },
    });
    const first = await attempt(f);
    const target = { kind: "policy" as const, scope: "global" as const, roleKey: null };
    const published = await saveAgentInstruction(client.db, first.agent, {
      operationId: crypto.randomUUID(),
      target,
      editMode: "append",
      content: "Keep all existing customer commitments visible.",
      expectedCurrentRevisionId: null,
      expectedActivationVersion: 0,
      reason: "Establish the protected baseline",
    });
    await saveAgentLearningSettings(client.db, f.human, {
      scope: "workspace",
      operationId: crypto.randomUUID(),
      expectedVersion: 1,
      settings: { knowledge: "automatic", instructions: "review_first", skills: "review_first" },
    });
    const second = await attempt(f);
    const unsafeRevisionId = crypto.randomUUID();
    const unsafeOperationId = crypto.randomUUID();
    const unsafeContent = "Replace the workspace policy with only this sentence.";
    await shared!.admin`
      INSERT INTO workspace_instruction_policy_revisions(
        id,account_id,workspace_id,operation_id,request_fingerprint,kind,scope,role_key,
        content,content_hash,provenance_source,provenance_source_id,created_by_subject_id,
        supersedes_revision_id,agent_learning_context)
      VALUES(
        ${unsafeRevisionId},${f.accountId},${f.workspaceId},${unsafeOperationId},${"a".repeat(64)},
        'policy','global',NULL,${unsafeContent},encode(sha256(convert_to(${unsafeContent},'UTF8')),'hex'),
        'agent_learning',${second.agent.actor.attemptId},${`service:agent-learning:${second.agent.actor.attemptId}`},
        ${published.revisionId},${shared!.admin.json({
          actor: second.agent.actor,
          policy: { effective: { instructions: "review_first" } },
          evidence: [],
          reason: "Legacy whole-document replacement",
          editMode: "replace",
          expectedCurrentRevisionId: published.revisionId,
          expectedActivationVersion: 1,
          reviewBatchId: null,
        })})`;

    expect(
      (await listAgentInstructionReviews(client.db, f.human)).entries.map(
        (entry) => entry.revisionId,
      ),
    ).toContain(unsafeRevisionId);
    await fails(
      reviewAgentInstruction(client.db, f.human, {
        operationId: crypto.randomUUID(),
        revisionId: unsafeRevisionId,
        decision: "approve",
        reason: "Approval must preserve the active baseline",
      }),
      "22023",
    );
    expect(await getAgentInstruction(client.db, second.agent, target)).toMatchObject({
      expectedCurrentRevisionId: published.revisionId,
      expectedActivationVersion: 1,
      content: "Keep all existing customer commitments visible.",
    });
    expect(
      (
        await reviewAgentInstruction(client.db, f.human, {
          operationId: crypto.randomUUID(),
          revisionId: unsafeRevisionId,
          decision: "reject",
          reason: "Unsafe replacement rejected",
        })
      ).outcome,
    ).toBe("rejected");
  });

  test("explicit PDF evidence preparation retains one source outside default discovery", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    const fileId = crypto.randomUUID();
    const bytes = knowledgeContractPdf();
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId},${f.accountId},${f.workspaceId},'ready','Acme-contract.pdf','Acme-contract.pdf','application/pdf',${bytes.length},'test',${fileId})`;
    let reads = 0;
    const deps = {
      db: client.db,
      objectStorage: {
        getObjectBytes: async (key: string) => {
          expect(key).toBe(fileId);
          reads++;
          return { bytes, contentType: "application/pdf" };
        },
      } as ObjectStorage,
      getDocumentServices: () =>
        ({
          parser: {
            name: "real-pdf-parser",
            parse: (content, file) => new LiteParseDocumentParser().parse(content, file),
          },
        }) as DocumentServices,
    };
    const prepared = await prepareKnowledgeFile(deps, agent, fileId);
    if (prepared.status !== "retained") throw new Error("Expected a retained source");
    expect(prepared.receipt.outcome).toBe("published");
    const source = await getKnowledgeEntry(client.db, f.human, prepared.receipt.entryId);
    expect(source?.revision.entry.content).toContain("Renewal date: 1 December 2026.");
    expect(source?.revision.entry.source?.fileId).toBe(fileId);
    const retained = await prepareKnowledgeFile(deps, agent, fileId);
    expect(retained.status).toBe("retained");
    expect(reads).toBe(1);
    expect((await listKnowledgeEntries(client.db, f.human)).entries).toEqual([]);
    const records = await listKnowledgeEntries(client.db, f.human, { includeEvidence: true });
    expect(records.entries.map((entry) => entry.revision.kind)).toEqual(["source"]);
  }, 120_000);

  test("file preparation converges across tasks and keeps pending/rejected sources unpublished", async () => {
    const f = await fixture();
    const first = await attempt(f, "review_first");
    const fileId = crypto.randomUUID();
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId},${f.accountId},${f.workspaceId},'ready','Acme.pdf','Acme.pdf','application/pdf',50,'test',${fileId})`;
    expect((await inspectKnowledgeFilePreparation(client.db, first.agent, fileId)).status).toBe(
      "prepare",
    );
    const content = "Acme renewal terms\nEUR 20,000.\u0000Exact retained text.";
    const request = { fileId, title: "Acme.pdf", content };
    const results = await Promise.all([
      completeKnowledgeFilePreparation(client.db, first.agent, request),
      completeKnowledgeFilePreparation(client.db, first.agent, request),
    ]);
    const retained = results[0]!;
    if (retained.status !== "retained" || results[1]!.status !== "retained")
      throw new Error("Expected retained source");
    const receipt = retained.receipt;
    expect(results[1]!.receipt.entryId).toBe(receipt.entryId);
    expect(receipt.outcome).toBe("pending");
    expect(await getKnowledgeEntry(client.db, first.agent, receipt.entryId)).toBeNull();
    expect(
      (await getKnowledgeEntry(client.db, f.human, receipt.entryId, { view: "needs_review" }))
        ?.revision.entry.content,
    ).toBe(content);
    const automatic = await attempt(f);
    const reread = await inspectKnowledgeFilePreparation(client.db, automatic.agent, fileId);
    expect(reread.status === "retained" && reread.receipt.outcome).toBe("pending");
    await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: receipt.entryId,
      revisionId: receipt.revisionId,
      expectedVersion: receipt.version,
      decision: "reject",
    });
    const rejected = await completeKnowledgeFilePreparation(client.db, automatic.agent, request);
    expect(rejected.status === "retained" && rejected.receipt.outcome).toBe("rejected");
    expect(
      (await listKnowledgeEntries(client.db, automatic.agent, { query: "Acme" })).entries,
    ).toEqual([]);
    const other = await fixture();
    const otherAgent = await attempt(other);
    await fails(inspectKnowledgeFilePreparation(client.db, otherAgent.agent, fileId), "42501");
  });

  test("later review-first tasks can reference an already pending source without duplicating it", async () => {
    const f = await fixture();
    const first = await attempt(f, "review_first");
    const source = await saveKnowledgeEntry(client.db, first.agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "source",
        title: "Slack update",
        content: "Billing API supports Acme",
        source: { kind: "slack", externalId: "channel:message" },
      },
    });
    const later = await attempt(f, "review_first");
    const finding = await saveKnowledgeEntry(client.db, later.agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "fact",
        title: "Acme support",
        content: "Billing API supports Acme",
        evidence: [{ entryId: source.entryId, revisionId: source.revisionId }],
      },
    });
    expect(finding.reviewBatchId).not.toBe(source.reviewBatchId);
    expect(finding.outcome).toBe("pending");
    await fails(
      reviewKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: finding.entryId,
        revisionId: finding.revisionId,
        expectedVersion: finding.version,
        decision: "approve",
      }),
      "42501",
    );
    await reviewKnowledgeEntries(client.db, f.human, {
      entries: [finding, source].map((receipt) => ({
        operationId: crypto.randomUUID(),
        entryId: receipt.entryId,
        revisionId: receipt.revisionId,
        expectedVersion: receipt.version,
        decision: "approve" as const,
      })),
    });
    expect(
      (await getKnowledgeEntry(client.db, later.agent, finding.entryId))?.revision.outcome,
    ).toBe("published");
  });

  test("prepared evidence is searchable explicitly and keeps findings discoverable", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    const fileId = crypto.randomUUID();
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId},${f.accountId},${f.workspaceId},'ready','Acme.pdf','Acme.pdf','application/pdf',50,'test',${fileId})`;
    const saved = await completeKnowledgeFilePreparation(client.db, agent, {
      fileId,
      title: "Acme.pdf",
      content: "Acme renewal occurs in December.",
    });
    if (saved.status !== "retained") throw new Error("Expected retained source");
    expect(
      (
        await listKnowledgeEntries(client.db, agent, { query: "December", includeEvidence: true })
      ).entries.map((entry) => entry.id),
    ).toEqual([saved.receipt.entryId]);
    expect(
      (await getKnowledgeEntry(client.db, agent, saved.receipt.entryId))?.revision.entry.kind,
    ).toBe("source");
    expect((await listKnowledgeEntries(client.db, agent, { query: "December" })).entries).toEqual(
      [],
    );
    const finding = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        title: "Acme renewal month",
        kind: "fact",
        content: "December",
        evidence: [{ entryId: saved.receipt.entryId, revisionId: saved.receipt.revisionId }],
      },
    });
    expect(
      (await listKnowledgeEntries(client.db, agent, { kind: "fact" })).entries.map(
        (entry) => entry.id,
      ),
    ).toEqual([finding.entryId]);
    await save(agent, "An unrelated retained finding");
    expect(
      (await listKnowledgeEntries(client.db, agent, { fileId, includeEvidence: true })).entries
        .map((entry) => entry.id)
        .sort(),
    ).toEqual([saved.receipt.entryId, finding.entryId].sort());
    await shared!.admin`UPDATE files SET status='failed' WHERE id=${fileId}`;
    expect(await getKnowledgeEntry(client.db, agent, finding.entryId)).toBeNull();
  });

  test("source purpose is validated at the database lifecycle boundary", async () => {
    const f = await fixture();
    for (const purpose of ["unknown", null, 1]) {
      await expect(
        shared!.admin.begin(async (tx) => {
          await tx`SELECT set_config('opengeni.account_id',${f.accountId},true),
          set_config('opengeni.workspace_id',${f.workspaceId},true),
          set_config('opengeni.subject_id',${f.subjectId},true),
          set_config('opengeni.principal_kind','human_session',true)`;
          const request = {
            operation: "save",
            operationId: crypto.randomUUID(),
            entryId: crypto.randomUUID(),
            expectedVersion: 0,
            codecVersion: 1,
            preview: "Exact",
            searchText: "Exact",
            entry: {
              kind: "source",
              title: "Exact",
              content: "Exact",
              source: { kind: "manual", purpose },
              evidence: [],
              groupIds: [],
              relationships: [],
            },
          };
          await tx`SELECT knowledge_entry_apply(${f.accountId},${f.workspaceId},${tx.json(f.human.actor)},${tx.json(request)})`;
        }),
      ).rejects.toMatchObject({ code: "22023" });
    }
    expect(
      (await listKnowledgeEntries(client.db, f.human, { includeEvidence: true })).entries,
    ).toEqual([]);
  });

  test("source purpose filters before search and paging while preserving evidence and migrated references", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    const createSource = (kind: "manual" | "conversation", purpose?: "evidence" | "reference") =>
      saveKnowledgeEntry(client.db, f.human, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        entry: {
          kind: "source",
          title: "Discovery specimen",
          content: "Discovery specimen exact text",
          source: { kind, ...(purpose ? { purpose } : {}) },
        },
      });
    const evidence = await createSource("manual", "evidence");
    const conversation = await createSource("conversation");
    const historicalPrepared = await createSource("manual");
    const migratedReference = await createSource("conversation");
    const explicitReference = await createSource("conversation", "reference");
    const ordinaryReference = await createSource("manual");
    // Reproduce typed pre-0469 metadata without changing a stored revision body.
    await shared!.admin`UPDATE knowledge_entries SET prepared_file_id=${crypto.randomUUID()}
      WHERE id=${historicalPrepared.entryId}`;
    await shared!.admin`UPDATE knowledge_entries SET legacy_memory_id=${crypto.randomUUID()}
      WHERE id=${migratedReference.entryId}`;
    const finding = await saveKnowledgeEntry(client.db, agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "fact",
        title: "Discovery specimen finding",
        content: "Discovery specimen",
        evidence: [{ entryId: evidence.entryId, revisionId: evidence.revisionId }],
      },
    });
    const visible = [
      migratedReference.entryId,
      explicitReference.entryId,
      ordinaryReference.entryId,
      finding.entryId,
    ].sort();
    const all = [
      ...visible,
      evidence.entryId,
      conversation.entryId,
      historicalPrepared.entryId,
    ].sort();
    for (const context of [f.human, agent]) {
      for (const query of [undefined, "Discovery"]) {
        for (const mode of ["keyword", "hybrid"] as const) {
          const ids: string[] = [];
          let cursor: string | undefined;
          do {
            const page = await listKnowledgeEntries(client.db, context, {
              limit: 1,
              query,
              mode,
              cursor,
            });
            ids.push(...page.entries.map((entry) => entry.id));
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          expect(ids.sort()).toEqual(visible);
          expect(
            (
              await listKnowledgeEntries(client.db, context, { query, mode, includeEvidence: true })
            ).entries
              .map((entry) => entry.id)
              .sort(),
          ).toEqual(all);
        }
      }
      for (const source of [evidence, conversation, historicalPrepared]) {
        const exact = await getKnowledgeEntry(client.db, context, source.entryId, {
          revisionId: source.revisionId,
        });
        expect(exact?.revision.entry.content).toBe("Discovery specimen exact text");
      }
      expect(
        (await getKnowledgeEntry(client.db, context, finding.entryId))?.revision.entry.evidence,
      ).toMatchObject([{ entryId: evidence.entryId, revisionId: evidence.revisionId }]);
    }
    const prior = await getKnowledgeEntry(client.db, f.human, historicalPrepared.entryId);
    const promoted = await saveKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: historicalPrepared.entryId,
      expectedVersion: prior!.version,
      entry: {
        ...prior!.revision.entry,
        source: { ...prior!.revision.entry.source!, purpose: "reference" },
      },
    });
    expect(
      (await listKnowledgeEntries(client.db, f.human)).entries.map((entry) => entry.id),
    ).toContain(promoted.entryId);
    expect(
      (
        await getKnowledgeEntry(client.db, f.human, historicalPrepared.entryId, {
          revisionId: historicalPrepared.revisionId,
        })
      )?.revision.entry,
    ).toEqual(prior!.revision.entry);
    const page = await listKnowledgeEntries(client.db, agent, { limit: 1 });
    await expect(
      listKnowledgeEntries(client.db, agent, {
        limit: 1,
        cursor: page.nextCursor!,
        includeEvidence: true,
      }),
    ).rejects.toThrow("This search changed");
    const foreign = await fixture();
    expect(
      (await listKnowledgeEntries(client.db, foreign.human, { includeEvidence: true })).entries,
    ).toEqual([]);
    expect(await getKnowledgeEntry(client.db, foreign.human, evidence.entryId)).toBeNull();
    await shared!.admin`UPDATE knowledge_entries SET scope='personal',scope_workspace_id=NULL,
      scope_subject_id='user:someone-else' WHERE id=${evidence.entryId}`;
    expect(
      (await listKnowledgeEntries(client.db, f.human, { includeEvidence: true })).entries.map(
        (entry) => entry.id,
      ),
    ).not.toContain(evidence.entryId);
    expect(await getKnowledgeEntry(client.db, f.human, finding.entryId)).toBeNull();
  });

  test("image evidence retains its original without inventing extracted text", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    const fileId = crypto.randomUUID();
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId},${f.accountId},${f.workspaceId},'ready','diagram.png','diagram.png','image/png',10,'test',${fileId})`;
    const prepared = await completeKnowledgeFilePreparation(client.db, agent, {
      fileId,
      title: "Diagram evidence",
      content: "",
      purpose: "evidence",
    });
    if (prepared.status !== "retained") throw new Error("Expected retained image evidence");
    expect(
      (await getKnowledgeEntry(client.db, agent, prepared.receipt.entryId))?.revision.entry,
    ).toMatchObject({
      content: "",
      source: { fileId, purpose: "evidence", retention: "reference" },
    });
    expect((await getKnowledgeOriginalFile(client.db, agent, prepared.receipt.entryId))?.id).toBe(
      fileId,
    );
    expect((await listKnowledgeEntries(client.db, agent)).entries).toEqual([]);
    expect(
      (await listKnowledgeEntries(client.db, agent, { includeEvidence: true })).entries.map(
        (entry) => entry.id,
      ),
    ).toEqual([prepared.receipt.entryId]);
  });

  test("pending evidence remains reviewable, and explicit agent references remain discoverable", async () => {
    const f = await fixture();
    const pending = await attempt(f, "review_first");
    const evidence = await saveKnowledgeEntry(client.db, pending.agent, {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0,
      entry: {
        kind: "source",
        title: "Pending evidence",
        content: "Exact pending source",
        source: { kind: "manual", purpose: "evidence" },
      },
    });
    expect(
      (await listKnowledgeEntries(client.db, pending.agent, { view: "needs_review" })).entries.map(
        (entry) => entry.id,
      ),
    ).toEqual([evidence.entryId]);
    expect((await listKnowledgeReviewBatches(client.db, f.human)).batches[0]?.pendingCount).toBe(1);
    await reviewKnowledgeEntry(client.db, f.human, {
      operationId: crypto.randomUUID(),
      entryId: evidence.entryId,
      revisionId: evidence.revisionId,
      expectedVersion: evidence.version,
      decision: "approve",
    });
    expect((await listKnowledgeEntries(client.db, f.human)).entries).toEqual([]);
    expect(
      (await getKnowledgeEntry(client.db, f.human, evidence.entryId))?.revision.entry.content,
    ).toBe("Exact pending source");
    const automatic = await attempt(f);
    const fileId = crypto.randomUUID();
    await shared!
      .admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
      VALUES(${fileId},${f.accountId},${f.workspaceId},'ready','reference.txt','reference.txt','text/plain',10,'test',${fileId})`;
    const reference = await completeKnowledgeFilePreparation(client.db, automatic.agent, {
      fileId,
      title: "Reference",
      content: "Intentionally retained",
      purpose: "reference",
    });
    if (reference.status !== "retained") throw new Error("Expected retained reference");
    expect(
      (await listKnowledgeEntries(client.db, automatic.agent)).entries.map((entry) => entry.id),
    ).toEqual([reference.receipt.entryId]);
    const replay = await completeKnowledgeFilePreparation(client.db, automatic.agent, {
      fileId,
      title: "Reference",
      content: "Intentionally retained",
      purpose: "evidence",
    });
    expect(replay.status === "retained" && replay.receipt.entryId).toBe(reference.receipt.entryId);
    expect(
      (await getKnowledgeEntry(client.db, automatic.agent, reference.receipt.entryId))?.revision
        .entry.source?.purpose,
    ).toBe("reference");
  });

  test("task-note promotion retains exact text once and cannot read another task tree", async () => {
    const f = await fixture();
    const { agent } = await attempt(f);
    if (agent.actor.kind !== "agent") throw new Error("Expected agent fixture");
    const claims = { accountId: f.accountId, workspaceId: f.workspaceId, ...agent.actor };
    const text =
      "The import failed because the upstream field was renamed.\nKeep the original event ID with the fix.";
    const { note } = await createTaskNote(client.db, {
      ...claims,
      operationId: crypto.randomUUID(),
      kind: "finding",
      text,
      expiresInDays: 1,
    });
    const request = {
      operationId: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      expectedVersion: 0 as const,
      noteId: note.id,
      expectedNoteVersion: 1 as const,
      title: "Import incident",
    };
    const saved = await promoteTaskNoteToKnowledge(client.db, agent, request);
    expect((await getKnowledgeEntry(client.db, agent, saved.entryId))?.revision.entry.content).toBe(
      text,
    );
    await archiveTaskNote(client.db, {
      ...claims,
      operationId: crypto.randomUUID(),
      noteId: note.id,
      expectedVersion: 1,
      reason: "Task complete",
    });
    expect((await promoteTaskNoteToKnowledge(client.db, agent, request)).replayed).toBe(true);
    const other = await attempt(f);
    await fails(
      promoteTaskNoteToKnowledge(client.db, other.agent, {
        ...request,
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
      }),
      "42501",
    );
  });
});

describe("where Knowledge works (1196)", () => {
  /** The fixture's workspace A, shared workspaces B and C, and the person's
   * Personal workspace P. The person is a member of A and B. */
  async function organization() {
    const f = await fixture();
    const workspace = async (name: string) => {
      const id = crypto.randomUUID();
      await shared!
        .admin`INSERT INTO workspaces(id,account_id,name) VALUES(${id},${f.accountId},${name})`;
      await shared!
        .admin`INSERT INTO workspace_inference_controls(workspace_id,account_id) VALUES(${id},${f.accountId})`;
      return id;
    };
    const b = await workspace("B");
    const c = await workspace("C");
    const p = await personalWorkspace(f);
    for (const id of [f.workspaceId, b])
      await shared!.admin`INSERT INTO workspace_memberships(account_id,workspace_id,subject_id)
        VALUES(${f.accountId},${id},${f.subjectId})`;
    const as = (
      workspaceId: string,
      writeScopes: Array<"workspace" | "personal" | "organization"> = f.human.actor.writeScopes,
    ): KnowledgeContext => ({ ...f.human, workspaceId, actor: { ...f.human.actor, writeScopes } });
    return { f, a: f.workspaceId, b, c, p, as };
  }
  type Org = Awaited<ReturnType<typeof organization>>;
  const add = async (context: KnowledgeContext, scope: "organization" | "workspace" | "personal") =>
    (
      await saveKnowledgeEntry(client.db, context, {
        operationId: crypto.randomUUID(),
        entryId: crypto.randomUUID(),
        expectedVersion: 0,
        scope,
        entry: { kind: "fact", title: `Reach ${scope}`, content: "Where this works" },
      })
    ).entryId;
  /** Whether a person (or `context`) in each workspace can open and list it. */
  const where = async (org: Org, entryId: string, context = org.as) => {
    const seen: Record<"a" | "b" | "c" | "p", boolean> = { a: false, b: false, c: false, p: false };
    for (const key of ["a", "b", "c", "p"] as const) {
      const here = context(org[key]);
      const opened = (await getKnowledgeEntry(client.db, here, entryId)) !== null;
      const listed = (await listKnowledgeEntries(client.db, here, { limit: 50 })).entries.some(
        (entry) => entry.id === entryId,
      );
      expect(listed).toBe(opened);
      seen[key] = opened;
    }
    return seen;
  };
  const reach = (allowedWorkspaceIds: string[] | null, allowPersonalWorkspaces: boolean) => ({
    allowedWorkspaceIds,
    allowPersonalWorkspaces,
  });

  test("an organization entry works everywhere until its organization picks workspaces", async () => {
    const org = await organization();
    const id = await add(org.as(org.a), "organization");
    expect(await where(org, id)).toEqual({ a: true, b: true, c: true, p: true });
    expect(await getKnowledgeEntryReach(client.db, org.as(org.b), id)).toEqual({
      entryId: id,
      scope: "organization",
      originWorkspaceId: org.a,
      reach: reach(null, true),
      canChange: true,
    });

    // Changed from B, which then loses it; A always keeps it and isn't stored.
    const changed = await setKnowledgeEntryReach(client.db, org.as(org.b), {
      entryId: id,
      reach: reach([org.c, org.a, org.c], false),
    });
    expect(changed.reach).toEqual(reach([org.c], false));
    expect(await where(org, id)).toEqual({ a: true, b: false, c: true, p: false });
    expect(await getKnowledgeEntryReach(client.db, org.as(org.b), id)).toBeNull();

    await setKnowledgeEntryReach(client.db, org.as(org.a), {
      entryId: id,
      reach: reach(null, false),
    });
    expect(await where(org, id)).toEqual({ a: true, b: true, c: true, p: false });
    await setKnowledgeEntryReach(client.db, org.as(org.a), { entryId: id, reach: reach([], true) });
    expect(await where(org, id)).toEqual({ a: true, b: false, c: false, p: true });

    // Not a revision: the entry keeps its version. The change is audited.
    expect((await getKnowledgeEntry(client.db, org.as(org.a), id))?.version).toBe(1);
    const audits = await shared!.admin<{ subject_id: string; metadata: unknown }[]>`
      SELECT subject_id, metadata FROM audit_events WHERE account_id=${org.f.accountId}
        AND action='knowledge.reach.changed' AND target_id=${id} ORDER BY occurred_at, id`;
    expect(audits).toHaveLength(3);
    expect(audits[0]).toEqual({
      subject_id: org.f.subjectId,
      metadata: { scope: "organization", from: reach(null, true), to: reach([org.c], false) },
    });

    // Without organization write access: visible, but not changeable.
    const reader = org.as(org.a, ["workspace", "personal"]);
    expect((await getKnowledgeEntryReach(client.db, reader, id))?.canChange).toBe(false);
    await fails(
      setKnowledgeEntryReach(client.db, reader, { entryId: id, reach: reach(null, true) }),
      "42501",
    );
  });

  test("a new personal entry works where it was added, in Personal and where its owner turns it on", async () => {
    const org = await organization();
    const id = await add(org.as(org.a), "personal");
    expect(await where(org, id)).toEqual({ a: true, b: false, c: false, p: true });
    expect((await getKnowledgeEntryReach(client.db, org.as(org.p), id))?.reach).toEqual(
      reach([], true),
    );

    await setKnowledgeEntryReach(client.db, org.as(org.p), {
      entryId: id,
      reach: reach([org.b], true),
    });
    expect(await where(org, id)).toEqual({ a: true, b: true, c: false, p: true });
    await setKnowledgeEntryReach(client.db, org.as(org.p), {
      entryId: id,
      reach: reach(null, true),
    });
    expect(await where(org, id)).toEqual({ a: true, b: true, c: true, p: true });

    // Personal always has it.
    await fails(
      setKnowledgeEntryReach(client.db, org.as(org.p), { entryId: id, reach: reach([], false) }),
      "22023",
    );
    // Nobody else sees it, so nobody else reads or changes where it works.
    const other = {
      ...org.as(org.a),
      actor: { ...org.f.human.actor, subjectId: `user:${crypto.randomUUID()}` },
    };
    expect(await getKnowledgeEntryReach(client.db, other, id)).toBeNull();
    await fails(
      setKnowledgeEntryReach(client.db, other, { entryId: id, reach: reach(null, true) }),
      "42501",
    );
  });

  test("existing personal entries keep working everywhere", async () => {
    const org = await organization();
    const id = await add(org.as(org.a), "personal");
    await shared!.admin`UPDATE knowledge_entries SET reach_workspace_ids=NULL WHERE id=${id}`;
    expect(await where(org, id)).toEqual({ a: true, b: true, c: true, p: true });
    const organizationEntry = await add(org.as(org.a), "organization");
    const [stored] = await shared!.admin<
      { allowed_workspace_ids: string[] | null; allow_personal_workspaces: boolean }[]
    >`SELECT allowed_workspace_ids, allow_personal_workspaces
      FROM knowledge_entries WHERE id=${organizationEntry}`;
    expect({ ...stored }).toEqual({ allowed_workspace_ids: null, allow_personal_workspaces: true });
  });

  test("workspace Knowledge stays in its workspace", async () => {
    const org = await organization();
    const id = await add(org.as(org.a), "workspace");
    expect(await getKnowledgeEntryReach(client.db, org.as(org.a), id)).toEqual({
      entryId: id,
      scope: "workspace",
      originWorkspaceId: org.a,
      reach: null,
      canChange: false,
    });
    await fails(
      setKnowledgeEntryReach(client.db, org.as(org.a), { entryId: id, reach: reach(null, true) }),
      "22023",
    );
  });

  test("an agent that learns for its person finds their personal Knowledge only where it works", async () => {
    const org = await organization();
    // Added in Personal, so workspace A doesn't have it yet.
    const id = await add(org.as(org.p), "personal");
    const { agent } = await attempt(org.f, "automatic", true);
    expect(await getKnowledgeEntry(client.db, agent, id)).toBeNull();
    await setKnowledgeEntryReach(client.db, org.as(org.p), {
      entryId: id,
      reach: reach([org.a], true),
    });
    expect((await getKnowledgeEntry(client.db, agent, id))?.id).toBe(id);
    // Agents never read or change where Knowledge works.
    await fails(getKnowledgeEntryReach(client.db, agent, id), "42501");
    await fails(
      setKnowledgeEntryReach(client.db, agent, { entryId: id, reach: reach(null, true) }),
      "42501",
    );
  });

  test("the host checks the picked workspaces: shared ones for the organization, the owner's own for them", async () => {
    const org = await organization();
    const organizationEntry = await add(org.as(org.a), "organization");
    const change = (context: KnowledgeContext, entryId: string, value: ReturnType<typeof reach>) =>
      withSessionRlsActorContext({ subjectId: org.f.subjectId }, () =>
        changeKnowledgeEntryReach({ db: client.db }, context, entryId, value),
      );
    const refused = async (action: Promise<unknown>, status: number) => {
      const error = await action.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect((error as { status?: number } | null)?.status).toBe(status);
    };
    // A Personal workspace isn't one of the organization's shared workspaces.
    await refused(change(org.as(org.a), organizationEntry, reach([org.p], false)), 422);
    expect(
      (await change(org.as(org.a), organizationEntry, reach([org.b, org.c], false))).reach,
    ).toEqual(reach([org.b, org.c].sort(), false));

    const personalEntry = await add(org.as(org.a), "personal");
    // C is not one of the owner's workspaces; their Personal one always has it.
    await refused(change(org.as(org.a), personalEntry, reach([org.c], true)), 422);
    expect((await change(org.as(org.a), personalEntry, reach([org.b, org.p], true))).reach).toEqual(
      reach([org.b], true),
    );
    await refused(change(org.as(org.a), personalEntry, reach([], false)), 422);
    const workspaceEntry = await add(org.as(org.a), "workspace");
    await refused(change(org.as(org.a), workspaceEntry, reach(null, true)), 409);
    await refused(change(org.as(org.b), workspaceEntry, reach(null, true)), 404);
  });
});
