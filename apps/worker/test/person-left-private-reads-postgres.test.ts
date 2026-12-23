import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { tool, type ModelRequest } from "@openai/agents";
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
  initializeSessionStartAtomically,
  listSessionEvents,
  materializeGoalContinuation,
  requestSessionCompaction,
  savePersonalInstructions,
  updateOrganizationMember,
  upsertSessionGoal,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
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
import { createActivityTestHarness } from "../src/activities";

// A chat keeps working after the person it works for lost access: a goal goes
// on, a child reports. Those turns read nothing private of theirs any more,
// and what the chat already sent stays as it was. Through the production turn
// on real PostgreSQL, with the real suspension and the real revocation from
// the organization.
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
type Leaving = "suspend" | "offboard";

async function organization(privateNotes = "BODY_OF_private-notes") {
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
        '["sessions:read","sessions:control"]'::jsonb)`;
  const join = async (role: "owner" | "member") => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const [personal] = await shared.admin`insert into workspaces
        (account_id, name, external_source, external_id)
      values (${scope.accountId}, 'Personal', 'opengeni:organization-membership',
        ${`${scope.accountId}:${subjectId}`}) returning id`;
    const [membership] = await shared.admin`insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
      values (${scope.accountId}, ${subjectId}, ${role}, 'active', ${personal!.id}, 1)
      returning id`;
    await addToWorkspace(subjectId, role);
    return { subjectId, membershipId: String(membership!.id) };
  };
  const colleague = await join("owner");
  const person = await join("member");
  const change = async (kind: Leaving | "reactivate") => {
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
  /** Back in the organization, and added to the workspace again. */
  const comeBack = async () => {
    await change("reactivate");
    await addToWorkspace(person.subjectId, "member");
  };
  const saveSkill = async (name: string, options: { personal: boolean; body?: string }) =>
    expect(
      await applySkillLifecycle(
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
      ),
    ).toMatchObject({ outcome: "applied" });
  await saveSkill("private-notes", { personal: true, body: privateNotes });
  await saveSkill("shared-checklist", { personal: false });
  await savePersonalInstructions(client.db, {
    ...scope,
    subjectId: person.subjectId,
    content: "PRIVATE_RULE",
    expectedVersion: 0,
    source: "human",
    status: "applied",
  });
  return { ...scope, colleague, person, change, comeBack, saveSkill };
}

type Organization = Awaited<ReturnType<typeof organization>>;

type Whose = "a colleague's" | "their own";

/** A chat after its first turn. */
async function openChat(o: Organization, whose: Whose, steps: Step[] = []) {
  const { accountId, workspaceId, person } = o;
  const scope = { accountId, workspaceId };
  const model = new RecordingModel([{ output: [assistantMessage("first done")] }, ...steps]);
  let during: () => Promise<void> = async () => {};
  const { id: sessionId } = await createSession(client.db, {
    ...scope,
    createdBy: {
      kind: "subject",
      subjectId: whose === "their own" ? person.subjectId : o.colleague.subjectId,
    },
    initialMessage: "FIRST_QUESTION",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    sessionId,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const attempt = async () => {
    const activities = createActivityTestHarness({
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      objectStorage: storage(),
      runtime: scriptedRuntime(model, () => during()),
    });
    return await activities.runAgentTurn({
      ...scope,
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
  };
  /** One turn; the requests it sent. */
  const run = async () => {
    const before = model.sent.length;
    expect(await attempt()).toMatchObject({ status: "idle" });
    return model.sent.slice(before);
  };
  const [opening] = await run();
  return {
    ...scope,
    sessionId,
    model,
    opening: opening!,
    attempt,
    run,
    during: (work: () => Promise<void>) => {
      during = work;
    },
  };
}

/** An idle chat whose last message, with a file, is the person's own. */
async function chat(o: Organization, whose: Whose, steps: Step[]) {
  const { person } = o;
  const opened = await openChat(o, whose, [
    { output: [assistantMessage("second done")] },
    ...steps,
  ]);
  const { accountId, workspaceId, sessionId, run } = opened;
  const scope = { accountId, workspaceId };
  const attached = await uploadedFile(scope, person.subjectId);
  const resources = [{ kind: "file" as const, fileId: attached }];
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
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "subject", subjectId: person.subjectId },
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
          sandboxBackend: "none",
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

async function uploadedFile(scope: Scope, ownerSubjectId: string) {
  return await withSessionRlsActorContext(
    { subjectId: ownerSubjectId, privateFileOwnerSubjectId: ownerSubjectId },
    async () => {
      const uploaded = await createFileUpload(client.db, {
        ...scope,
        fileId: crypto.randomUUID(),
        privateOwnerSubjectId: ownerSubjectId,
        filename: "attached.txt",
        safeFilename: "attached.txt",
        contentType: "text/plain",
        sizeBytes: attachedBytes.length,
        sha256: createHash("sha256").update(attachedBytes).digest("hex"),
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
  ["a colleague's", "child result", "suspend"],
  ["a colleague's", "child result", "offboard"],
  ["their own", "child result", "suspend"],
  ["their own", "child result", "offboard"],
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
    const compacted = async (leaves: boolean) => {
      const o = await organization();
      const c = await chat(o, "a colleague's", [
        {
          id: "chatcmpl-summary",
          outputText: "SUMMARY_OF_THE_CHAT",
          providerData: { finish_reason: "stop" },
        },
        { output: [assistantMessage("third done")] },
      ]);
      if (leaves) await o.change("suspend");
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
        .input.map((item) => JSON.stringify(item).replaceAll(c.attached, "ATTACHED_FILE"))
        .filter((item) => item.includes("attached line") || item.includes("attached.txt"));
    };
    const kept = await compacted(false);
    expect(kept.join()).toContain(attachedText);
    expect(await compacted(true)).toEqual(kept);
  });
});
