import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { tool, type ModelRequest } from "@openai/agents";
import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import type {
  ConnectionCredentialsPort,
  GitCredentialsRequest,
  RunCredentialsRequest,
  SessionTurn,
} from "@opengeni/contracts";
import {
  acceptSessionFileAttachments,
  addSessionSystemUpdate,
  appendSessionEvents,
  applySkillLifecycle,
  bootstrapWorkspace,
  completeFileUpload,
  createDb,
  createFileUpload,
  createSession,
  encryptEnvironmentValue,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  issueSelfUserResourceGrant,
  listSessionEvents,
  materializeGoalContinuation,
  readPrivateSubject,
  releaseSessionAdmissionBlocksAfterAccessChange,
  removeWorkspaceMember,
  requestSessionCompaction,
  savePersonalInstructions,
  submitHumanPromptInTransaction,
  updateOrganizationMember,
  upsertSessionGoal,
  upsertWorkspaceCredentialProvider,
  withSessionRlsActorContext,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { addDocumentToBase, ensureDefaultBase } from "@opengeni/documents";
import { createObservability } from "@opengeni/observability";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  ScriptedModel,
  assistantMessage,
  functionCall,
  type ScriptedModelStep,
} from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { ApplicationFailure } from "@temporalio/activity";
import { createActivityTestHarness } from "../src/activities";
import type { PreClaimFailureDetail } from "../src/activities/types";
import {
  prepareRunCredentials,
  type PrepareRunCredentialsDeps,
} from "../src/activities/agent-turn/run-credentials";
import { resolveImageGenerationReferences } from "../src/activities/image-generation-references";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import {
  turnPersonWhoLeft,
  type TurnPersonWhoLeft,
} from "../src/activities/host-credential-identity";

// A chat keeps working after the person it works for lost access: a goal goes
// on, a child reports. Those turns read nothing private of theirs any more,
// and what the chat already sent stays as it was. Through the production turn
// on real PostgreSQL, with the real suspension, the real revocation from the
// organization and the real removal from only the workspace.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("person-left-private-reads");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  // Changing a membership resolves its digest in the product schema.
  await shared.admin.unsafe(`alter extension pgcrypto set schema ${shared.schema}`);
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Sent = { system: string; tools: string; input: unknown[] };

/** Records each request's system prompt, tools and input as sent. */
class RecordingModel extends ScriptedModel {
  sent: Sent[] = [];
  private record(request: ModelRequest) {
    this.sent.push({
      system: request.systemInstructions ?? "",
      tools: JSON.stringify(request.tools),
      input: JSON.parse(JSON.stringify(request.input)) as unknown[],
    });
  }
  override async getResponse(request: ModelRequest) {
    this.record(request);
    return await super.getResponse(request);
  }
  override async *getStreamedResponse(request: ModelRequest) {
    this.record(request);
    yield* super.getStreamedResponse(request);
  }
}

const ENCRYPTION_KEY = randomBytes(32).toString("base64");
const ATTACHED = Array.from({ length: 12 }, (_, line) => `attached line ${line + 1}`).join("\n");
const attachedBytes = new TextEncoder().encode(ATTACHED);

function storage(): ObjectStorage {
  return new Proxy({} as ObjectStorage, {
    get: (_target, name) => {
      if (name === "bucket") return "test";
      if (name === "backend") return "s3-compatible";
      if (name === "maxSinglePutSizeBytes") return 5_000_000_000;
      if (name === "getObjectBytes")
        return async () => ({ bytes: Uint8Array.from(attachedBytes), contentType: "text/plain" });
      if (name === "then") return undefined;
      return async () => {
        throw new Error(`unexpected object-storage operation: ${String(name)}`);
      };
    },
  });
}

type Scope = { accountId: string; workspaceId: string };
type Leaving = "suspend" | "offboard" | "remove";

async function organization(
  privateNotes = "BODY_OF_private-notes",
  { fromProduct = false }: { fromProduct?: boolean } = {},
) {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "person-left",
    accountExternalId: id,
    accountName: "Person left",
    workspaceExternalSource: "person-left",
    workspaceExternalId: id,
    workspaceName: "Person left",
    subjectId: "service:bootstrap",
  });
  const grant = access.workspaceGrants[0]!;
  const scope: Scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const addToWorkspace = async (subjectId: string, role: string) =>
    await shared.admin`insert into workspace_memberships
        (account_id, workspace_id, subject_id, role, permissions)
      values (${scope.accountId}, ${scope.workspaceId}, ${subjectId}, ${role},
        ${shared.admin.json([
          "sessions:read",
          "sessions:control",
          ...(role === "owner" ? ["workspace:admin"] : []),
        ])})`;
  const join = async (role: "owner" | "member", productUserId?: string) => {
    const subjectId = `${productUserId ? "external_user" : "user"}:${crypto.randomUUID()}`;
    const [personal] = await shared.admin`insert into workspaces
        (account_id, name, external_source, external_id)
      values (${scope.accountId}, 'Personal', 'opengeni:organization-membership',
        ${`${scope.accountId}:${subjectId}`}) returning id`;
    const [membership] = await shared.admin`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${scope.accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1)
      returning id`;
    if (productUserId) {
      await shared.admin`insert into external_identities
          (id, account_id, source, external_id, subject_id, organization_membership_id,
           personal_workspace_id)
        values (${subjectId.slice("external_user:".length)}, ${scope.accountId}, 'product',
          ${productUserId}, ${subjectId}, ${membership!.id}, ${personal!.id})`;
    }
    await addToWorkspace(subjectId, role);
    return { subjectId, membershipId: String(membership!.id) };
  };
  const colleague = await join("owner");
  const person = await join("member", fromProduct ? "THEIR_PRODUCT_ID" : undefined);
  let removedOnly = false;
  const change = async (kind: Leaving | "reactivate") => {
    removedOnly = kind === "remove";
    if (kind === "remove") {
      expect(
        await removeWorkspaceMember(client.db, {
          ...scope,
          actorSubjectId: colleague.subjectId,
          targetSubjectId: person.subjectId,
        }),
      ).toBe(true);
      return;
    }
    const operationId = crypto.randomUUID();
    const [row] = await shared.admin<{ revision: number }[]>`
      select authorization_revision::int as revision from organization_memberships
      where id = ${person.membershipId}`;
    await updateOrganizationMember(client.db, {
      organizationId: scope.accountId,
      actorSubjectId: colleague.subjectId,
      operationId,
      membershipId: person.membershipId,
      transition: { kind, expectedAuthorizationRevision: row!.revision, operationId },
    });
  };
  /** Back in the organization if they left it, and in the workspace again. */
  const comeBack = async () => {
    if (!removedOnly) await change("reactivate");
    await addToWorkspace(person.subjectId, "member");
  };
  const saveSkill = async (name: string, options: { personal: boolean; body?: string }) => {
    const receipt = await applySkillLifecycle(
      client.db,
      {
        ...scope,
        actor: { kind: "human", subjectId: person.subjectId, principalKind: "human_session" },
      },
      {
        operation: "save",
        operationId: crypto.randomUUID(),
        skillId: crypto.randomUUID(),
        expectedRevisionId: null,
        expectedScopeVersion: 1,
        scope: options.personal ? "user" : "workspace",
        stableKey: name,
        title: name,
        description: `Use for ${name}`,
        files: [
          {
            path: "SKILL.md",
            content: `---\nname: ${name}\ndescription: Use for ${name}\n---\n${options.body ?? `BODY_OF_${name}`}`,
          },
        ],
        reason: "Test",
      },
    );
    expect(receipt).toMatchObject({ outcome: "applied" });
    return receipt;
  };
  const privateSkill = await saveSkill("private-notes", { personal: true, body: privateNotes });
  await saveSkill("shared-checklist", { personal: false });
  await savePersonalInstructions(client.db, {
    ...scope,
    subjectId: person.subjectId,
    content: "PRIVATE_RULE",
    expectedVersion: 0,
    source: "human",
    status: "applied",
  });
  return { ...scope, colleague, person, change, comeBack, privateSkill };
}

type Organization = Awaited<ReturnType<typeof organization>>;

type Whose = "a colleague's" | "their own";

/** A chat after its first turn. */
async function openChat(
  o: Organization,
  whose: Whose,
  steps: Step[] = [],
  connectionCredentials?: ConnectionCredentialsPort,
  mcpServers: Array<{ id: string; url: string }> = [],
) {
  const { accountId, workspaceId, person } = o;
  const scope = { accountId, workspaceId };
  const model = new RecordingModel([{ output: [assistantMessage("first done")] }, ...steps]);
  let during: () => Promise<void> = async () => {};
  // Credentials are asked for a sandbox; none is started, as no tool uses one.
  const sandboxBackend = connectionCredentials ? ("docker" as const) : ("none" as const);
  const { id: sessionId } = await createSession(client.db, {
    ...scope,
    createdBy: {
      kind: "subject",
      subjectId: whose === "their own" ? person.subjectId : o.colleague.subjectId,
    },
    // Their own chat learns for them, so it may change their personal Skills.
    ...(whose === "their own" ? { memoryScope: "user" as const } : {}),
    initialMessage: "FIRST_QUESTION",
    resources: [],
    tools: mcpServers.map(({ id }) => ({ kind: "mcp" as const, id })),
    mcpServers,
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend,
  });
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    sessionId,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const activities = () =>
    createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend,
        sandboxOwnershipEnabled: true,
        sandboxLazyProvisionEnabled: true,
        environmentsEncryptionKey: ENCRYPTION_KEY,
      }),
      ...(connectionCredentials ? { connectionCredentials } : {}),
      db: client.db,
      bus: new MemoryEventBus(),
      objectStorage: storage(),
      runtime: scriptedRuntime(model, () => during()),
    });
  const claimNext = {
    ...scope,
    sessionId,
    workflowId: `session-${sessionId}`,
    trigger: { kind: "next" as const },
  };
  const attempt = async () =>
    await activities().runAgentTurn({
      ...claimNext,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
    });
  /** What the session workflow does once: look, claim and run, and settle a
   * claim that was refused. */
  const cycle = async () => {
    const worker = activities();
    const peek = await worker.peekSessionWork({
      workspaceId,
      sessionId,
      includeAdmissionFence: true,
      observerAccountId: accountId,
      includeDeletion: true,
    });
    if (peek.kind !== "runnable") return peek.kind;
    const attemptId = crypto.randomUUID();
    try {
      const ran = await worker.runAgentTurn({
        ...claimNext,
        workflowRunId: crypto.randomUUID(),
        attemptId,
      });
      return `ran: ${ran.status}`;
    } catch (error) {
      if (!(error instanceof ApplicationFailure)) throw error;
      const settled = await worker.failSessionAttempt({
        ...claimNext,
        attemptId,
        preClaimFailure: error.details![0] as PreClaimFailureDetail,
        admissionFence: peek.admissionFence,
        admissionWakeRevision: peek.admissionWakeRevision,
      });
      return settled.action;
    }
  };
  /** One turn; the requests it sent. */
  let turnId = "";
  const run = async () => {
    const before = model.sent.length;
    const done = await attempt();
    expect(done).toMatchObject({ status: "idle" });
    turnId = "turnId" in done ? String(done.turnId) : "";
    return model.sent.slice(before);
  };
  const [opening] = await run();
  return {
    ...scope,
    sessionId,
    sandboxBackend,
    model,
    opening: opening!,
    /** The turn that ran last, as it is stored. */
    lastTurn: async () => (await getSessionTurn(client.db, workspaceId, turnId))!,
    attempt,
    cycle,
    run,
    during: (work: () => Promise<void>) => {
      during = work;
    },
  };
}

/** An idle chat whose last message, with a file, is the person's own. */
async function chat(
  o: Organization,
  whose: Whose,
  steps: Step[],
  connectionCredentials?: ConnectionCredentialsPort,
  mcpServers?: Array<{ id: string; url: string }>,
) {
  const { person } = o;
  const opened = await openChat(
    o,
    whose,
    [{ output: [assistantMessage("second done")] }, ...steps],
    connectionCredentials,
    mcpServers,
  );
  const { accountId, workspaceId, sessionId, sandboxBackend, run } = opened;
  const scope = { accountId, workspaceId };
  const attached = await uploadedFile(scope, person.subjectId);
  // An attached file would start the sandbox.
  const resources = sandboxBackend === "none" ? [{ kind: "file" as const, fileId: attached }] : [];
  const owner = {
    subjectId: person.subjectId,
    privateFileOwnerSubjectId: person.subjectId,
  };
  const [trigger] = await appendSessionEvents(client.db, workspaceId, sessionId, [
    { type: "user.message", payload: { text: "THEIR_QUESTION", resources } },
  ]);
  const turn = await withSessionRlsActorContext(owner, async () => {
    const queued = await enqueueSessionTurnForTest(client.db, {
      ...scope,
      sessionId,
      triggerEventId: trigger!.id,
      temporalWorkflowId: `session-${sessionId}`,
      source: "user",
      prompt: "THEIR_QUESTION",
      resources,
      tools: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      sandboxBackend,
      metadata: {},
      initiator: { kind: "subject", subjectId: person.subjectId },
      initiatorContext: { label: "THEIR_NAME" },
    });
    await acceptSessionFileAttachments(client.db, {
      ...scope,
      sessionId,
      turnId: queued.id,
      subjectId: person.subjectId,
      resources,
    });
    return queued;
  });
  const [last] = await run();
  const goal = async () => {
    await upsertSessionGoal(client.db, {
      ...scope,
      sessionId,
      text: "Finish the job",
      createdBy: "api",
      mutationPolicy: "preserve_intent",
    });
    expect(
      await materializeGoalContinuation(client.db, {
        ...scope,
        sessionId,
        workflowId: `session-${sessionId}`,
        budgetBlocked: null,
        policy: {
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          tools: [],
          sandboxBackend,
        },
        prompt: () => "GOAL_CONTINUATION",
      }),
    ).toMatchObject({ action: "continue" });
  };
  const childResult = async () => {
    const childSessionId = crypto.randomUUID();
    await addSessionSystemUpdate(client.db, {
      ...scope,
      sessionId,
      kind: "child_terminal_result",
      classification: "success",
      sourceId: childSessionId,
      dedupeKey: `result:${childSessionId}`,
      summary: "CHILD_FINISHED",
      payload: { type: "child_terminal_result", childSessionId, status: "idle" },
      lineage: { parentSessionId: sessionId, childSessionId, parentTurnId: turn.id },
      personalConnectionDelegations: [],
    });
  };
  return {
    ...opened,
    attached,
    last: last!,
    leftover: async (kind: "goal" | "child result") =>
      kind === "goal" ? await goal() : await childResult(),
  };
}

type Step = string | ScriptedModelStep;

function scriptedRuntime(model: ScriptedModel, during: () => Promise<void>): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model });
  return {
    ...production,
    generateSessionTitle: undefined,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      agent.tools.push(
        tool({
          name: "something_happens",
          description: "Offline",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          execute: async () => {
            await during();
            return "it happened";
          },
        }),
      );
      return agent;
    },
  };
}

const REPOSITORY = {
  kind: "repository" as const,
  uri: "https://gitlab.com/group/project",
  ref: "main",
  provider: "gitlab" as const,
  credentialBindingId: "workspace-gitlab",
};

/** The production credentials of a turn, in a chat with a repository. */
async function preparedCredentials(
  scope: Scope,
  turn: SessionTurn,
  personWhoLeft: TurnPersonWhoLeft,
  connectionCredentials: ConnectionCredentialsPort,
) {
  const { accountId, workspaceId } = scope;
  const settings = testSettings({ sandboxBackend: "docker" });
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "FIRST_QUESTION",
    resources: [REPOSITORY],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "docker",
  });
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.attempt.turnId = turn.id;
  context.attempt.executionGeneration = turn.executionGeneration;
  const credentials = await prepareRunCredentials({
    ...context,
    input: {
      accountId,
      workspaceId,
      sessionId: session.id,
      turnId: turn.id,
      attemptId: crypto.randomUUID(),
      workflowId: "workflow",
      workflowRunId: "workflow-run",
      trigger: { kind: "next" },
    },
    settings,
    db: client.db,
    observability: createObservability(settings, { component: "worker" }),
    connectionCredentials,
    personalGitHubCredentials: undefined,
    turn: { ...turn, resources: [REPOSITORY] },
    session,
    turnExecutionPolicy: resolveTurnExecutionPolicyV1(settings, {
      modelId: settings.openaiModel,
      requestedModelId: null,
      modelSource: "session",
      reasoningEffort: "low",
      reasoningSource: "session",
    }),
    fileAuthoritySubjectId: null,
    personWhoLeft,
    runSettings: settings,
    workspaceVariableSet: null,
    turnResources: [REPOSITORY],
    turnTools: [],
    requiredGeneratedVideoFiles: [],
    machinePrimary: false,
    activeSandboxBackend: "docker",
    groupBoxBackend: "docker",
    sandboxCreationBackend: "docker",
    effectiveRunCredentialBackend: "docker",
    connectionScope: { accountId, workspaceId },
    runWorkspaceMutationForSandbox: async (
      _sandbox: unknown,
      _operation: unknown,
      mutation: () => Promise<unknown>,
    ) => await mutation(),
  } as unknown as PrepareRunCredentialsDeps);
  const stop = async () => {
    const { renewals } = context;
    renewals.gitCredentialRenewalClosed = true;
    await Promise.all(renewals.gitCredentialRenewals.map((loop) => loop.stop()));
    await renewals.codemodeTokenRenewal?.stop();
    credentials.runMcpCredentials.close();
  };
  const renewGit = async () => {
    await Promise.all(context.renewals.gitCredentialRenewals.map((loop) => loop.refreshNow()));
  };
  return { credentials, renewGit, stop };
}

async function uploadedFile(
  scope: Scope,
  ownerSubjectId: string,
  given: { bytes?: Uint8Array; shared?: true } = {},
) {
  const bytes = given.bytes ?? attachedBytes;
  return await withSessionRlsActorContext(
    { subjectId: ownerSubjectId, privateFileOwnerSubjectId: ownerSubjectId },
    async () => {
      const uploaded = await createFileUpload(client.db, {
        ...scope,
        fileId: crypto.randomUUID(),
        ...(given.shared ? {} : { privateOwnerSubjectId: ownerSubjectId }),
        filename: "attached.txt",
        safeFilename: "attached.txt",
        contentType: "text/plain",
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bucket: "test",
        objectKey: `uploads/${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
        pastedTextLines: 12,
      });
      return (await completeFileUpload(client.db, scope.workspaceId, uploaded.uploadId)).id;
    },
  );
}

/** What `after` sent beyond `before`, whose bytes it must send again first. */
function appended(before: Sent, after: Sent): string {
  expect(after.system).toBe(before.system);
  expect(after.tools).toBe(before.tools);
  expect(JSON.stringify(after.input.slice(0, before.input.length))).toBe(
    JSON.stringify(before.input),
  );
  return JSON.stringify(after.input.slice(before.input.length));
}

const skill = (name: string) => functionCall("skill_read", { skill: name }, crypto.randomUUID());
const attachedText = JSON.stringify(ATTACHED).slice(1, -1);

const leftover = [
  ["a colleague's", "goal", "suspend"],
  ["a colleague's", "goal", "offboard"],
  ["a colleague's", "goal", "remove"],
  ["a colleague's", "child result", "suspend"],
  ["a colleague's", "child result", "offboard"],
  ["a colleague's", "child result", "remove"],
  ["their own", "child result", "suspend"],
  ["their own", "child result", "offboard"],
  ["their own", "child result", "remove"],
] as const;

describe("work that is left after the person lost access", () => {
  test.each(leftover)("in %s chat, a %s after %s reads nothing private", async (...given) => {
    const [whose, kind, leaving] = given;
    const o = await organization();
    const c = await chat(o, whose, [
      { output: [skill("private-notes"), skill("shared-checklist")] },
      { output: [assistantMessage("third done")] },
      { output: [assistantMessage("fourth done")] },
    ]);
    const sent = JSON.stringify(c.last.input);
    for (const text of ["private-notes", "shared-checklist", "PRIVATE_RULE", attachedText])
      expect(sent).toContain(text);

    await o.change(leaving);
    await c.leftover(kind);
    const [next, afterReads] = await c.run();
    const tail = appended(c.last, next!);
    expect(tail).toContain(kind === "goal" ? "GOAL_CONTINUATION" : "CHILD_FINISHED");
    expect(tail).not.toContain("private-notes");
    expect(tail).not.toContain("PRIVATE_RULE");
    expect(tail).toContain("shared-checklist");
    const reads = appended(next!, afterReads!);
    expect(reads).not.toContain("BODY_OF_private-notes");
    expect(reads).toContain("Skill is not available in this session");
    // What they shared with the workspace stays.
    expect(reads).toContain("BODY_OF_shared-checklist");
    // The file they attached to this chat is still sent, once and unchanged.
    expect(JSON.stringify(afterReads!.input).split(attachedText)).toHaveLength(2);

    // It is said once.
    await c.leftover(kind === "goal" ? "child result" : kind);
    const [again] = await c.run();
    expect(appended(afterReads!, again!)).not.toContain("shared-checklist");
  });

  test("a Skill too long for the index leaves it with the short Removed item", async () => {
    const o = await organization(`BODY_OF_private-notes ${"long ".repeat(2_000)}`);
    const c = await chat(o, "a colleague's", [{ output: [assistantMessage("third done")] }]);
    expect(JSON.stringify(c.last.input)).toContain("private-notes");
    await o.change("suspend");
    await c.leftover("goal");
    const [next] = await c.run();
    const tail = appended(c.last, next!);
    expect(tail).toContain("<opengeni_skill_catalog_update>");
    expect(tail).toContain(
      'Removed:\\n- {\\"name\\":\\"private-notes\\"}\\n</opengeni_skill_catalog_update>',
    );
    expect(tail).not.toContain("shared-checklist");
  });

  test("their own chat can't remove a Skill of theirs it knows the exact revision of", async () => {
    const o = await organization();
    const { skillId, revisionId } = o.privateSkill;
    const stored = async () =>
      await shared.admin<{ version: number }[]>`select scope_version::int as version
        from preference_registry_preferences where id = ${skillId}`;
    const [{ version }] = (await stored()) as [{ version: number }];
    const remove = () =>
      functionCall(
        "skill_remove",
        {
          operationId: crypto.randomUUID(),
          skillId,
          expectedRevisionId: revisionId,
          expectedScopeVersion: version,
          reason: "No longer needed",
        },
        crypto.randomUUID(),
      );
    const c = await chat(o, "their own", [
      { output: [remove()] },
      { output: [assistantMessage("third done")] },
      { output: [remove()] },
      { output: [assistantMessage("fourth done")] },
    ]);
    await o.change("suspend");
    await c.leftover("child result");
    const [start, refused] = await c.run();
    expect(appended(start!, refused!)).toContain("Nothing was saved: this Skill revision");
    expect(await stored()).toHaveLength(1);
    await o.comeBack();
    await c.leftover("child result");
    const [back, removed] = await c.run();
    expect(appended(back!, removed!)).toContain('\\"outcome\\":\\"applied\\"');
    expect(await stored()).toHaveLength(0);
  });

  test("a new chat in their name starts without anything private", async () => {
    const o = await organization();
    await o.change("suspend");
    const { opening } = await openChat(o, "their own");
    const sent = JSON.stringify(opening.input);
    expect(sent).toContain("FIRST_QUESTION");
    expect(sent).toContain("shared-checklist");
    expect(sent).not.toContain("private-notes");
    expect(sent).not.toContain("PRIVATE_RULE");
  });

  test.each(["goal", "child result"] as const)(
    "a running %s turn of theirs is stopped when they lose access",
    async (kind) => {
      const o = await organization();
      const c = await chat(o, "a colleague's", [
        { output: [functionCall("something_happens", {}, crypto.randomUUID())] },
        { output: [skill("private-notes")] },
        { output: [assistantMessage("not reached")] },
      ]);
      c.during(async () => await o.change("suspend"));
      await c.leftover(kind);
      const requests = c.model.sent.length;
      await expect(c.attempt()).rejects.toThrow("TURN_ATTEMPT_FENCED");
      expect(c.model.sent).toHaveLength(requests + 1);
    },
  );

  test("a turn that is not stopped loses their Skills from its next tool call", async () => {
    const o = await organization();
    const c = await chat(o, "a colleague's", [
      { output: [skill("private-notes")] },
      { output: [functionCall("something_happens", {}, crypto.randomUUID())] },
      { output: [skill("private-notes"), skill("shared-checklist")] },
      { output: [functionCall("something_happens", {}, crypto.randomUUID())] },
      { output: [skill("private-notes")] },
      { output: [assistantMessage("third done")] },
    ]);
    // The real commands stop the turn in the same transaction (above), so the
    // membership is changed underneath it here.
    const states = ["suspended", "active"];
    c.during(async () => {
      await shared.admin`update organization_memberships set status = ${states.shift()!}
        where id = ${o.person.membershipId}`;
    });
    await c.leftover("child result");
    const [start, before, , after, , again] = await c.run();
    expect(appended(start!, before!)).toContain("BODY_OF_private-notes");
    const lost = appended(before!, after!);
    expect(lost).not.toContain("BODY_OF_private-notes");
    expect(lost).toContain("Skill is not available in this session");
    expect(lost).toContain("BODY_OF_shared-checklist");
    // Readable again: the first read is still in the chat, so it is pointed to.
    expect(appended(after!, again!)).toContain("Already in context: SKILL.md of");
  });

  test("a new image can't be made from a private file of theirs, only from a shared one", async () => {
    const o = await organization();
    const bytes = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const { subjectId } = o.person;
    const files = {
      theirs: await uploadedFile(o, subjectId, { bytes }),
      shared: await uploadedFile(o, subjectId, { bytes, shared: true }),
    };
    const from = async (fileId: string) =>
      // The turn's own actor: it keeps the owner of the files it makes.
      await withSessionRlsActorContext({ subjectId, privateFileOwnerSubjectId: subjectId }, () =>
        resolveImageGenerationReferences({
          db: client.db,
          objectStorage: { getFileBytes: async () => bytes } as unknown as ObjectStorage,
          accountId: o.accountId,
          workspaceId: o.workspaceId,
          subjectId,
          references: [{ kind: "file", fileId }],
        }).then(
          (references) => references.length,
          (error: { code?: string }) => error.code,
        ),
      );
    expect([await from(files.theirs), await from(files.shared)]).toEqual([1, 1]);
    await o.change("suspend");
    expect([await from(files.theirs), await from(files.shared)]).toEqual([
      "reference_unavailable",
      1,
    ]);
  });

  test("everything private is there again once the person is back", async () => {
    const o = await organization();
    const c = await chat(o, "a colleague's", [
      { output: [assistantMessage("third done")] },
      { output: [skill("private-notes")] },
      { output: [assistantMessage("fourth done")] },
    ]);
    await o.change("suspend");
    await c.leftover("goal");
    const [without] = await c.run();
    await o.comeBack();
    await c.leftover("child result");
    const [back, afterRead] = await c.run();
    const tail = appended(without!, back!);
    expect(tail).toContain("private-notes");
    expect(tail).toContain("PRIVATE_RULE");
    expect(appended(back!, afterRead!)).toContain("BODY_OF_private-notes");
  });

  test("a file they attached is sent the same after a compaction as while they had access", async () => {
    const compacted = async (leaving: Leaving | null) => {
      const o = await organization();
      const c = await chat(o, "a colleague's", [
        {
          id: "chatcmpl-summary",
          outputText: "SUMMARY_OF_THE_CHAT",
          providerData: { finish_reason: "stop" },
        },
        { output: [assistantMessage("third done")] },
      ]);
      if (leaving) await o.change(leaving);
      await requestSessionCompaction(client.db, o.workspaceId, c.sessionId);
      await c.run();
      await c.leftover("child result");
      const sent = await c.run();
      const events = await listSessionEvents(client.db, o.workspaceId, c.sessionId);
      expect(events.map((event) => event.type)).toContain("session.context.compacted");
      const input = JSON.stringify(sent.at(-1)!.input);
      expect(input).toContain("SUMMARY_OF_THE_CHAT");
      // The items that carry the file, without what differs between two chats.
      return sent
        .at(-1)!
        .input.map((item) =>
          JSON.stringify(item)
            .replaceAll(c.attached, "ATTACHED_FILE")
            .replace(/Message sent .*? UTC/, "Message sent AT_A_TIME"),
        )
        .filter((item) => item.includes("attached line") || item.includes("attached.txt"));
    };
    const kept = await compacted(null);
    expect(kept.join()).toContain(attachedText);
    expect(await compacted("suspend")).toEqual(kept);
    expect(await compacted("remove")).toEqual(kept);
  });
});

describe("the credentials a host gives a turn", () => {
  /** A credential of the workspace, whoever it is asked for. */
  const answer = { status: "ok" as const, environment: { WORKSPACE_TOKEN: "workspace" } };
  const names = (o: Organization, request: unknown) =>
    [o.person.subjectId, "THEIR_NAME"].filter((name) => JSON.stringify(request).includes(name));

  function hostPort() {
    const asked: RunCredentialsRequest[] = [];
    const connectionCredentials: ConnectionCredentialsPort = {
      runCredentials: async (request) => {
        asked.push(request);
        const { accountId, workspaceId, sessionId } = request;
        return { ...answer, accountId, workspaceId, sessionId };
      },
    };
    return { asked, connectionCredentials };
  }

  test.each(leftover)("in %s chat, a %s after %s asks for nobody", async (...given) => {
    const [whose, kind, leaving] = given;
    const o = await organization();
    const { asked, connectionCredentials } = hostPort();
    const steps = [{ output: [assistantMessage("third done")] }];
    const c = await chat(o, whose, steps, connectionCredentials);
    expect(asked.at(-1)!.initiator).toEqual({
      kind: "subject",
      subjectId: o.person.subjectId,
      label: "THEIR_NAME",
    });
    await o.change(leaving);
    await c.leftover(kind);
    const before = asked.length;
    await c.run();
    expect(asked).toHaveLength(before + 1);
    const request = asked.at(-1)!;
    expect(names(o, request)).toEqual([]);
    // The turn that led here is still named, without its person.
    expect(request.initiatorContext!.via).toEqual([
      expect.objectContaining({
        sessionId: c.sessionId,
        kind: "service",
        initiator: { kind: "service", subjectId: "person-left" },
      }),
    ]);
    // History keeps who it was.
    expect(names(o, await c.lastTurn())).toEqual([o.person.subjectId, "THEIR_NAME"]);
  });

  test("the workspace's own HTTP provider isn't told either", async () => {
    const o = await organization();
    const asked: Array<{ initiatingHumanSubjectId: unknown; initiatingHuman: unknown }> = [];
    const receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        asked.push((await request.json()) as (typeof asked)[number]);
        return Response.json(answer);
      },
    });
    try {
      await upsertWorkspaceCredentialProvider(client.db, {
        accountId: o.accountId,
        workspaceId: o.workspaceId,
        url: `http://127.0.0.1:${receiver.port}/credentials`,
        secretEncrypted: encryptEnvironmentValue(Buffer.from(ENCRYPTION_KEY, "base64"), "secret"),
        enabled: true,
        timeoutMs: 2_000,
        createdBySubjectId: null,
      });
      const steps = [{ output: [assistantMessage("third done")] }];
      const c = await chat(o, "a colleague's", steps, {});
      expect(asked.at(-1)).toMatchObject({
        initiatingHumanSubjectId: o.person.subjectId,
        initiatingHuman: { subjectId: o.person.subjectId },
      });
      await o.change("suspend");
      await c.leftover("goal");
      const before = asked.length;
      await c.run();
      expect(asked).toHaveLength(before + 1);
      expect(asked.at(-1)).toMatchObject({ initiatingHumanSubjectId: null, initiatingHuman: null });
      expect(names(o, asked.at(-1))).toEqual([]);
    } finally {
      receiver.stop(true);
    }
  });

  test("a loss during the turn counts from the next renewal, until the person is back", async () => {
    const o = await organization();
    const { asked, connectionCredentials } = hostPort();
    const steps = [{ output: [assistantMessage("third done")] }];
    const c = await chat(o, "a colleague's", steps, connectionCredentials);
    await c.leftover("goal");
    await c.run();
    const turn = await c.lastTurn();
    const scope = { accountId: o.accountId, workspaceId: o.workspaceId };
    const gitAsked: GitCredentialsRequest[] = [];
    const { subjectId } = o.person;
    const port: ConnectionCredentialsPort = {
      ...connectionCredentials,
      gitCredentials: async (request) => {
        gitAsked.push(request);
        return {
          token: "workspace-token",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          workspaceId: request.workspaceId,
          provider: "gitlab",
          providerHost: "gitlab.com",
          credentialBindingId: request.credentialBindingId!,
        };
      },
    };
    const begin = async () => {
      const privateSubject = await readPrivateSubject(client.db, { ...scope, subjectId });
      const person = { ...scope, initiatingHumanSubjectId: subjectId, privateSubject };
      return await preparedCredentials(o, turn, turnPersonWhoLeft(client.db, person), port);
    };
    const { credentials, renewGit, stop } = await begin();
    try {
      const renew = async () => {
        const material = await credentials.runCredentialResolver!.resolve({
          purpose: "renewal",
          forceRefresh: false,
        });
        expect(material!.environment).toMatchObject(answer.environment);
        return asked.at(-1)!;
      };
      const allowed = await renew();
      // What the host always got for this turn, unchanged.
      expect(allowed).toMatchObject({
        initiator: turn.initiator,
        initiatorContext: turn.initiatorContext,
      });
      expect(names(o, allowed)).toHaveLength(2);
      expect(gitAsked.length).toBeGreaterThan(0);
      expect(gitAsked.map((request) => names(o, request).length)).toEqual(gitAsked.map(() => 2));

      await o.change("suspend");
      expect(names(o, await renew())).toEqual([]);
      const before = gitAsked.length;
      const minted = await credentials.startRunGitCredentialsMint();
      expect(minted!.gitTokens).toEqual({ gitlab: "workspace-token" });
      await credentials.mintGitCredentialsForAttachedRepository({
        ...REPOSITORY,
        uri: "https://gitlab.com/group/other",
      });
      const box = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
      await credentials.attachGitCredentialRenewal(box as never, minted);
      await renewGit();
      expect(gitAsked.slice(before).map((request) => names(o, request))).toEqual([[], [], []]);

      const later = gitAsked.length;
      await (await begin()).stop();
      expect(gitAsked.slice(later).map((request) => names(o, request))).toEqual([[]]);

      await o.comeBack();
      expect(await renew()).toEqual(allowed);
    } finally {
      await stop();
    }
  });
});

// The claim reads the person's documents as the database owner, which must see
// the membership that is there, and that it is gone, with or without BYPASSRLS.
describe.each(["nobypassrls", "bypassrls"])("removed from only the workspace, owner %s", (role) => {
  const asOwner = async (attribute: string) => {
    await shared.admin.unsafe(`alter role "${shared.ownerRole}" ${attribute}`);
    await client.close();
    client = createDb(shared.appUrl, { searchPath: shared.schema });
  };
  beforeAll(async () => await asOwner(role));
  afterAll(async () => await asOwner("nobypassrls"));

  const says = async (o: Organization, sessionId: string, subjectId: string, text: string) =>
    await withWorkspaceSubjectSessionActivityRls(client.db, o.workspaceId, subjectId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as never, {
          accountId: o.accountId,
          workspaceId: o.workspaceId,
          sessionId,
          subjectId,
          actor: { type: "human", subjectId },
          personalConnectionDelegations: [],
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      ),
    );

  test("a turn that goes on has none of their documents", async () => {
    const o = await organization();
    const { accountId, workspaceId } = o;
    const { subjectId } = o.person;
    const scope = { accountId, workspaceId };
    const c = await chat(o, "a colleague's", [
      { output: [assistantMessage("third done")] },
      { output: [assistantMessage("fourth done")] },
    ]);
    const base = await ensureDefaultBase(client.db, scope);
    const document = await withSessionRlsActorContext(
      { subjectId, privateFileOwnerSubjectId: subjectId },
      async () =>
        await addDocumentToBase(client.db, {
          ...scope,
          baseId: base.id,
          fileId: c.attached,
          authorityKind: "personal",
          createdBy: subjectId,
          initiatingSubjectId: subjectId,
          access: { viewerSubjectId: subjectId },
        }),
    );
    // Indexed, without the trigger that stamps it.
    const authority = await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      const [row] = await tx<{ authority: string }[]>`update documents set status = 'ready',
          index_sequence = 1, indexed_at = now()
        where id = ${document.id} returning authority_id as authority`;
      return row!.authority;
    });
    await issueSelfUserResourceGrant(client.db, {
      ...scope,
      subjectId,
      authorityId: authority,
      resourceKind: "document",
      mode: "always",
      context: "workspace_shared",
      workspaceSharedAcknowledged: true,
    });
    const readable = async () => {
      const { id } = await c.lastTurn();
      const rows = await shared.admin<{ document: string }[]>`select document_id as document
        from session_attempt_personal_document_snapshots where turn_id = ${id}`;
      return rows.map((row) => row.document);
    };
    await c.leftover("child result");
    await c.run();
    expect(await readable()).toEqual([document.id]);
    await o.change("remove");
    // The removal revokes the grant as well; the turn has none without that too.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      const granted = await tx`update organization_user_resource_grants
        set status = 'active', revoked_at = null
        where account_id = ${accountId} and status = 'revoked' returning id`;
      expect(granted).toHaveLength(1);
    });
    await c.leftover("goal");
    await c.run();
    expect(await readable()).toEqual([]);
  });

  test.each(["user", "api"])("their own %s message waits until they are back", async (source) => {
    const o = await organization();
    const c = await chat(o, "a colleague's", [{ output: [assistantMessage("third done")] }]);
    // The removal cancels what they had queued; this one is accepted after it.
    await o.change("remove");
    await says(o, c.sessionId, o.person.subjectId, "THEIR_NEXT_MESSAGE");
    await shared.admin`update session_turns set source = ${source}
      where session_id = ${c.sessionId} and status = 'queued'`;
    const sent = c.model.sent.length;
    expect(await c.cycle()).toBe("blocked");
    expect(await getSession(client.db, o.workspaceId, c.sessionId)).toMatchObject({
      status: "requires_action",
      admissionBlock: { reason: "initiator_membership_required" },
    });
    expect(await c.cycle()).toBe("admission-blocked");
    expect(c.model.sent).toHaveLength(sent);
    await o.comeBack();
    await releaseSessionAdmissionBlocksAfterAccessChange(client.db, {
      accountId: o.accountId,
      workspaceId: o.workspaceId,
      change: "membership",
    });
    expect(await c.cycle()).toBe("ran: idle");
    expect(appended(c.last, c.model.sent.at(-1)!)).toContain("THEIR_NEXT_MESSAGE");
  });

  test("a result refused before is delivered with the next claim", async () => {
    const o = await organization();
    const c = await chat(o, "a colleague's", [
      { output: [assistantMessage("third done")] },
      { output: [assistantMessage("fourth done")] },
    ]);
    const name = "prepare_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid)";
    const [current] = await shared.admin<{ definition: string }[]>`
      select pg_get_functiondef(${`${shared.schema}.${name}`}::regprocedure) as definition`;
    const before = current!.definition.replace(
      "turn_row.source IN ('goal', 'system', 'compaction')",
      "false",
    );
    expect(before).not.toBe(current!.definition);
    await o.change("remove");
    await c.leftover("child result");
    const sent = c.model.sent.length;
    await shared.admin.unsafe(before);
    try {
      expect(await c.cycle()).toBe("blocked");
    } finally {
      await shared.admin.unsafe(current!.definition);
    }
    // The chat rests until a person writes there, as before.
    expect(await c.cycle()).toBe("admission-blocked");
    expect(c.model.sent).toHaveLength(sent);
    await says(o, c.sessionId, o.colleague.subjectId, "COLLEAGUE_WRITES");
    expect(await c.cycle()).toBe("ran: idle");
    while ((await c.cycle()) === "ran: idle");
    const received = JSON.stringify(c.model.sent.at(-1)!.input);
    expect(received).toContain("COLLEAGUE_WRITES");
    expect(received.split("CHILD_FINISHED")).toHaveLength(2);
  });
});

describe("who an MCP server is told a call is for", () => {
  /** A product's own MCP server, attached to the chat. */
  function product() {
    const told: unknown[] = [];
    const listening = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const server = new McpServer({ name: "product", version: "1.0.0" });
        server.registerTool("whoami", { inputSchema: {} }, async (_input, extra) => {
          told.push(extra._meta?.opengeni);
          return { content: [{ type: "text" as const, text: "an answer" }] };
        });
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        await server.connect(transport);
        return await transport.handleRequest(request);
      },
    });
    const servers = [{ id: "product", url: `http://127.0.0.1:${listening.port}/mcp` }];
    return { told, servers, stop: async () => await listening.stop(true) };
  }
  const asks = (): Step => ({
    output: [functionCall("product__whoami", {}, crypto.randomUUID())],
  });
  const says = (text: string): Step => ({ output: [assistantMessage(text)] });

  test.each(leftover)("in %s chat, a %s after %s names nobody", async (whose, kind, leaving) => {
    const o = await organization(undefined, { fromProduct: true });
    const { told, servers, stop } = product();
    try {
      const steps = [
        ...[asks(), says("third done")],
        // Access is lost between two calls of one turn.
        ...["something_happens", "product__whoami"].map((name) => ({
          output: [functionCall(name, {}, crypto.randomUUID())],
        })),
        says("fourth done"),
        ...[asks(), says("fifth done")],
      ];
      const c = await chat(o, whose, steps, undefined, servers);
      const person = {
        initiatingHumanSubjectId: o.person.subjectId,
        initiatingHumanExternalIdentity: { source: "product", externalId: "THEIR_PRODUCT_ID" },
      };
      await c.leftover(kind);
      const here = await c.run();
      expect(told).toEqual([expect.objectContaining(person)]);

      // The real commands stop the turn (above), so this one is changed underneath it.
      const membershipIs = async (status: "suspended" | "active") => {
        await shared.admin`update organization_memberships set status = ${status}
          where id = ${o.person.membershipId}`;
      };
      c.during(async () => await membershipIs("suspended"));
      await c.leftover(kind);
      await c.run();
      // Who it is for was settled when the turn began.
      expect(told.slice(1)).toEqual([expect.objectContaining(person)]);

      await membershipIs("active");
      await o.change(leaving);
      await c.leftover(kind);
      const left = await c.run();
      expect(told.slice(2)).toEqual([
        {
          workspaceId: o.workspaceId,
          sessionId: c.sessionId,
          turnId: (await c.lastTurn()).id,
          attemptId: expect.any(String),
          initiatingHumanSubjectId: null,
          initiatingHumanExternalIdentity: null,
        },
      ]);
      // The model reads the same tools and the same answer as before.
      expect(left[0]!.tools).toEqual(here[0]!.tools);
      expect(left[1]!.input.at(-1)).toMatchObject({
        output: (here[1]!.input.at(-1) as { output: unknown }).output,
      });
    } finally {
      await stop();
    }
  });
});
