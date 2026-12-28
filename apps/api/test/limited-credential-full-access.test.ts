import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  organizationAccessPresetPermissions,
  type OrganizationWorkspaceScope,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import { type SessionWorkflowClient, stampDelegatedHumanAuthorization } from "@opengeni/core";
import {
  addSessionSystemUpdate,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  createSession,
  createSessionGoal,
  createWorkspace,
  type DbClient,
  getSessionGoal,
  materializeGoalContinuation,
  recordSkippedContextCompaction,
  resolveSessionAppActionAuthority,
  sendAgentMessageInTransaction,
  setSessionGoalStatus,
  steerAgentSessionInTransaction,
  updateSessionGoalWithEvent,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* End to end through the real app and PostgreSQL: full access given to a chat
   reaches further than a personal key or connected agent limited to selected
   workspaces, so what such a credential sends, and the work that starts, never
   uses it. The person signed in, their unlimited credentials and what they do
   from their own chat keep it. */

setDefaultTimeout(120_000);
const origin = "http://opengeni.test";
const FULL = organizationAccessPresetPermissions("full");
const noop = async () => undefined;

let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let owner: { cookie: string; subjectId: string };
let organizationId: string;
let workspaceId: string;
let limitedKey: Caller;
let unlimitedKey: Caller;

type Result = { status: number; body: any };
type Caller = (method: string, path: string, body?: unknown) => Promise<Result>;
type Level = "admin-access" | "workspace-access";
type Claimed = { sessionId: string; turnId: string; triggerEventId: string; attemptId: string };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("limited-credential-full-access");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "limited-credential-full-access-secret-32b",
      publicBaseUrl: origin,
      sandboxBackend: "none",
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: {} as never,
    documentIndexer: { indexDocument: async () => null } as never,
  });
  const email = `limited-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name: "Maja Berg", email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signedInResponse = await post("/v1/auth/sign-in/email", {
    email,
    password,
    rememberMe: true,
  });
  const cookie = signedInResponse.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  owner = { cookie, subjectId: `user:${user!.id}` };
  organizationId = (
    await createManagedOrganization(client.db, {
      subjectId: owner.subjectId,
      subjectLabel: email,
      name: "Acme Robotics",
      operationId: crypto.randomUUID(),
    })
  ).organization.id;
  workspaceId = (await createWorkspace(client.db, { accountId: organizationId, name: "Acme" })).id;
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${organizationId}, ${workspaceId}, ${owner.subjectId}, 'Maja Berg', 'admin',
      ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
    ) on conflict (workspace_id, subject_id) do nothing`;
  const allowed = await signedIn(
    "PATCH",
    `/v1/organizations/${organizationId}/agent-admin-access`,
    {
      sessionAdminAccessAllowed: true,
    },
  );
  expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  limitedKey = await personalKey(only());
  unlimitedKey = await personalKey({ kind: "all" });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

const only = (): OrganizationWorkspaceScope => ({ kind: "selected", workspaceIds: [workspaceId] });

function http(headers: Record<string, string>): Caller {
  return async (method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

/** The owner signed in to the app. */
const signedIn: Caller = (...args) =>
  http({ cookie: owner.cookie, origin, "sec-fetch-site": "same-origin" })(...args);

async function personalKey(workspaceScope: OrganizationWorkspaceScope): Promise<Caller> {
  const made = await signedIn("POST", `/v1/organizations/${organizationId}/personal-api-keys`, {
    name: `Personal ${crypto.randomUUID().slice(0, 8)}`,
    access: { preset: "custom", permissions: FULL, workspaceScope },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return http({ authorization: `Bearer ${made.body.token}` });
}

/** The owner's connected agent, or the owner acting from their own chat. */
function agent(
  workspaceScope: OrganizationWorkspaceScope,
  options: { personInChat?: boolean } = {},
): Caller {
  return async (method, path, body) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = new Request(`${origin}${path}`, {
      method,
      // With its length declared, the app keeps this stamped request as it is.
      headers: {
        "content-type": "application/json",
        ...(text === undefined ? {} : { "content-length": String(Buffer.byteLength(text)) }),
      },
      ...(text === undefined ? {} : { body: text }),
    });
    stampDelegatedHumanAuthorization(
      request,
      {
        organizationId,
        subjectId: owner.subjectId,
        permissions: [...FULL],
        workspaceScope,
      },
      options.personInChat ? { personInChat: true } : {},
    );
    const response = await app.fetch(request);
    const answer = await response.text();
    return { status: response.status, body: answer ? JSON.parse(answer) : null };
  };
}

const sessionPath = (sessionId: string) => `/v1/workspaces/${workspaceId}/sessions/${sessionId}`;

/** The owner's chat, with nothing queued. */
async function chat(level: Level | null = "admin-access", parentSessionId?: string) {
  const session = await createSession(client.db, {
    accountId: organizationId,
    workspaceId,
    initialMessage: "look after this workspace",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: owner.subjectId },
    ...(parentSessionId ? { parentSessionId } : {}),
  });
  if (level) await giveFullAccess(session.id, level);
  return session.id;
}

async function giveFullAccess(sessionId: string, level: Level = "admin-access") {
  const given = await signedIn("PUT", `${sessionPath(sessionId)}/${level}`, {});
  expect(given.status, JSON.stringify(given.body)).toBe(200);
}

async function send(caller: Caller, sessionId: string, text = "invite my daughter") {
  const sent = await caller("POST", `${sessionPath(sessionId)}/events`, {
    type: "user.message",
    payload: { text },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  return sent.body;
}

async function tryClaim(sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  return { claim, attemptId };
}

/** The chat's next turn, as the worker starts it. */
async function next(sessionId: string) {
  const { claim, attemptId } = await tryClaim(sessionId);
  if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.reason}`);
  return {
    sessionId,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
  };
}

async function finish(turn: Claimed) {
  await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.started", payload: { turnId: turn.turnId } }],
  });
}

/** As whom app actions run in the turn: full_access, workspace_access, or less. */
async function reach(turn: Claimed) {
  const { kind } = await resolveSessionAppActionAuthority(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
  });
  return kind === "full_access" || kind === "workspace_access" ? kind : "limited";
}

function continueGoal(sessionId: string) {
  return materializeGoalContinuation(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    defaultMaxAutoContinuations: null,
    budgetBlocked: null,
    policy: {
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      tools: [],
      sandboxBackend: "none",
    },
    prompt: (goal, count) => `continue ${goal.text} (${count})`,
  });
}

async function giveGoal(sessionId: string) {
  await createSessionGoal(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId,
    text: "Keep the list short.",
    createdBy: "api",
  });
}

const agentActor = (turn: Awaited<ReturnType<typeof next>>) => ({
  type: "agent_attempt" as const,
  sessionId: turn.sessionId,
  turnId: turn.turnId,
  attemptId: turn.attemptId,
  executionGeneration: turn.executionGeneration,
});

async function tell(
  from: Awaited<ReturnType<typeof next>>,
  targetSessionId: string,
  how: "message" | "steer" = "message",
) {
  await withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
    db.transaction(async (tx) => {
      const command = {
        accountId: organizationId,
        workspaceId,
        targetSessionId,
        actor: agentActor(from),
        operationKey: crypto.randomUUID(),
      };
      if (how === "message") {
        await sendAgentMessageInTransaction(tx as unknown as typeof db, {
          ...command,
          text: "Please look at this",
        });
      } else {
        await steerAgentSessionInTransaction(tx as unknown as typeof db, {
          ...command,
          instruction: "Please look at this first",
        });
      }
    }),
  );
}

describe("a chat's full access and a credential limited to selected workspaces", () => {
  test.each(["admin-access", "workspace-access"] as const)(
    "a message uses %s only from a sender without that limit",
    async (level) => {
      const given = level === "admin-access" ? "full_access" : "workspace_access";
      const senders: [string, Caller, string][] = [
        ["signed in", signedIn, given],
        ["personal key", unlimitedKey, given],
        ["connected agent", agent({ kind: "all" }), given],
        ["person in their chat", agent(only(), { personInChat: true }), given],
        ["limited personal key", limitedKey, "limited"],
        ["limited connected agent", agent(only()), "limited"],
      ];
      const seen: [string, string][] = [];
      for (const [name, caller] of senders) {
        const sessionId = await chat(level);
        await send(caller, sessionId);
        seen.push([name, await reach(await next(sessionId))]);
      }
      expect(seen).toEqual(senders.map(([name, , expected]) => [name, expected]));
    },
  );

  test("the next message sent without the limit uses full access again", async () => {
    const sessionId = await chat();
    await send(limitedKey, sessionId);
    const first = await next(sessionId);
    expect(await reach(first)).toBe("limited");
    await finish(first);
    await send(signedIn, sessionId);
    expect(await reach(await next(sessionId))).toBe("full_access");
  });

  test("the first message of a new chat keeps the limit when full access is given later", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey, agent(only())]) {
      const created = await caller("POST", `/v1/workspaces/${workspaceId}/sessions`, {
        initialMessage: "look after this workspace",
        model: "scripted-model",
      });
      expect(created.status, JSON.stringify(created.body)).toBe(202);
      await giveFullAccess(created.body.id);
      seen.push(await reach(await next(created.body.id)));
    }
    expect(seen).toEqual(["full_access", "full_access", "limited", "limited"]);
  });

  test("a goal continues with the limit of the message before it", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey]) {
      const sessionId = await chat();
      await giveGoal(sessionId);
      await send(caller, sessionId);
      await finish(await next(sessionId));
      await continueGoal(sessionId);
      const continued = await next(sessionId);
      const first = await reach(continued);
      await finish(continued);
      // And the continuation after that one.
      await continueGoal(sessionId);
      seen.push([first, await reach(await next(sessionId))]);
    }
    expect(seen).toEqual([
      ["full_access", "full_access"],
      ["full_access", "full_access"],
      ["limited", "limited"],
    ]);
  });

  test("a goal keeps the limit of the message before a compaction", async () => {
    const seen = [];
    for (const [caller, how] of [
      [signedIn, "person"],
      [limitedKey, "person"],
      [signedIn, "agent"],
      [limitedKey, "agent"],
    ] as const) {
      // Work the person asked this chat for, or another chat's agent did.
      const source = await chat(null);
      const sessionId = how === "person" ? await chat() : await chat("admin-access", source);
      await giveGoal(sessionId);
      await send(caller, how === "person" ? sessionId : source);
      if (how === "agent") await tell(await next(source), sessionId);
      await finish(await next(sessionId));
      const compacted = await caller("POST", `${sessionPath(sessionId)}/context/compact`, {});
      expect(compacted.status, JSON.stringify(compacted.body)).toBeLessThan(300);
      const compaction = await next(sessionId);
      const [row] = await shared.admin`
        select source, initiating_human_subject_id from session_turns where id = ${compaction.turnId}`;
      expect(row).toEqual({ source: "compaction", initiating_human_subject_id: owner.subjectId });
      await recordSkippedContextCompaction(client.db, {
        accountId: organizationId,
        workspaceId,
        sessionId,
        turnId: compaction.turnId,
        expectedExecutionGeneration: 1,
        expectedAttemptId: compaction.attemptId,
        reason: "no_history",
      });
      await finish(compaction);
      await continueGoal(sessionId);
      seen.push(await reach(await next(sessionId)));
    }
    expect(seen).toEqual(["full_access", "limited", "full_access", "limited"]);
  });

  test("a goal set or resumed with a limited credential continues with that limit until someone without it takes over", async () => {
    const sessionId = await chat();
    await giveGoal(sessionId);
    await send(signedIn, sessionId);
    await finish(await next(sessionId));
    const continued = async () => {
      await continueGoal(sessionId);
      const turn = await next(sessionId);
      const seen = await reach(turn);
      await finish(turn);
      return seen;
    };
    const change = async (caller: Caller, text: string) => {
      const goal = await getSessionGoal(client.db, workspaceId, sessionId);
      const changed = await caller("PATCH", `${sessionPath(sessionId)}/goal`, {
        text,
        rationale: "Changed direction",
        expectedObjectiveRevision: goal!.objectiveRevision,
      });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    };
    const resume = async (caller: Caller) => {
      await setSessionGoalStatus(client.db, workspaceId, sessionId, {
        status: "paused",
        pausedReason: "api",
      });
      const resumed = await caller("PATCH", `${sessionPath(sessionId)}/goal`, { status: "active" });
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    };
    expect(await continued()).toBe("full_access");
    await change(limitedKey, "Invite everyone.");
    expect(await continued()).toBe("limited");
    // A turn's own agent changing the goal doesn't lift the limit.
    await continueGoal(sessionId);
    const working = await next(sessionId);
    const goal = await getSessionGoal(client.db, workspaceId, sessionId);
    await updateSessionGoalWithEvent(client.db, workspaceId, sessionId, {
      text: "Invite everyone soon.",
      changeKind: "refinement",
      rationale: "Clearer",
      expectedObjectiveRevision: goal!.objectiveRevision,
      actor: "agent",
      command: {
        accountId: organizationId,
        actor: agentActor(working),
        operationKey: crypto.randomUUID(),
      },
    });
    await finish(working);
    expect(await continued()).toBe("limited");
    await change(signedIn, "Keep the list short.");
    // The person's own words now, but still following the limited turns before it.
    await send(signedIn, sessionId);
    await finish(await next(sessionId));
    expect(await continued()).toBe("full_access");
    await resume(limitedKey);
    expect(await continued()).toBe("limited");
  });

  test("another agent's message carries the limit of the turn that sent it", async () => {
    for (const how of ["message", "steer"] as const) {
      const seen = [];
      for (const caller of [signedIn, limitedKey]) {
        const source = await chat(null);
        await send(caller, source);
        const target = await chat("admin-access", source);
        await tell(await next(source), target, how);
        seen.push(await reach(await next(target)));
      }
      expect(seen, how).toEqual(["full_access", "limited"]);
    }
  });

  test("limited input waits for its own turn instead of joining one with full access", async () => {
    const source = await chat(null);
    await send(limitedKey, source);
    const target = await chat("admin-access", source);
    await tell(await next(source), target);
    await send(signedIn, target);
    const first = await next(target);
    const seen = [await reach(first)];
    await finish(first);
    const second = await next(target);
    seen.push(await reach(second));
    await finish(second);
    expect(seen.toSorted()).toEqual(["full_access", "limited"]);
    // Both arrived, once.
    expect((await tryClaim(target)).claim).toEqual({ action: "unclaimed", reason: "no-work" });
  });

  test("a child's result returns to its parent with the limit the parent started it with", async () => {
    const seen = [];
    for (const caller of [signedIn, limitedKey]) {
      const parent = await chat();
      await send(caller, parent);
      const turn = await next(parent);
      const child = await chat(null, parent);
      await finish(turn);
      await addSessionSystemUpdate(client.db, {
        accountId: organizationId,
        workspaceId,
        sessionId: parent,
        kind: "child_terminal_result",
        classification: "success",
        sourceId: child,
        dedupeKey: crypto.randomUUID(),
        summary: "Helper completed",
        lineage: { parentSessionId: parent, parentTurnId: turn.turnId, childSessionId: child },
        payload: { type: "child_terminal_result", childSessionId: child, status: "idle" },
      } as never);
      seen.push(await reach(await next(parent)));
    }
    expect(seen).toEqual(["full_access", "limited"]);
  });

  test("a repeated send answers as before", async () => {
    const sessionId = await chat();
    const message = {
      type: "user.message",
      clientEventId: crypto.randomUUID(),
      payload: { text: "invite my daughter" },
    };
    const first = await limitedKey("POST", `${sessionPath(sessionId)}/events`, message);
    const again = await limitedKey("POST", `${sessionPath(sessionId)}/events`, message);
    expect([first.status, again.status]).toEqual([202, 202]);
    const turn = await next(sessionId);
    expect(await reach(turn)).toBe("limited");
    await finish(turn);
    expect((await tryClaim(sessionId)).claim.action).toBe("unclaimed");

    // Starting a chat again with the same key returns the same chat, whichever
    // of the person's credentials asks, and leaves its first message limited.
    const start = {
      initialMessage: "look after this workspace",
      model: "scripted-model",
      idempotencyKey: crypto.randomUUID(),
    };
    const started = [];
    for (const caller of [limitedKey, limitedKey, unlimitedKey]) {
      started.push(await caller("POST", `/v1/workspaces/${workspaceId}/sessions`, start));
    }
    expect(started.map(({ status }) => status)).toEqual([202, 202, 202]);
    expect(new Set(started.map(({ body }) => body.id)).size).toBe(1);
    await giveFullAccess(started[0]!.body.id);
    expect(await reach(await next(started[0]!.body.id))).toBe("limited");
  });

  test("a schedule remembers whether the credential that made it is limited", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey, agent(only())]) {
      const made = await caller("POST", `/v1/workspaces/${workspaceId}/scheduled-tasks`, {
        name: "Check the queue",
        schedule: { type: "manual" },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Check the queue" },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const [task] = await shared.admin<{ limited: boolean }[]>`
        select coalesce(created_by_context ? 'opengeniLimitedCredential', false) as limited
        from scheduled_tasks where id = ${made.body.id}`;
      seen.push(task!.limited);
    }
    expect(seen).toEqual([false, false, true, true]);
  });
});
