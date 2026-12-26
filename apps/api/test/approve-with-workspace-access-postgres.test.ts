import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { organizationAccessPresetPermissions, type SessionAdminAccess } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  createOrganizationInvitation,
  prepareConnectorActionApproval,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* "Allow, and don't ask again in this chat" through the real app and PostgreSQL:
   the approval and the chat's full access in its workspace are recorded
   together, or neither is, and only for the person themselves. */

setDefaultTimeout(120_000);
const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("approve-with-workspace-access");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function application() {
  const noop = async () => undefined;
  return createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "approve-with-workspace-access-secret-32b",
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
    } as unknown as SessionWorkflowClient,
  } as unknown as ApiRouteDeps);
}

type App = ReturnType<typeof createApp>;
type Headers = Record<string, string>;

async function signUp(app: App, name: string) {
  const email = `approve-with-access-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const post = (path: string, body: object) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name, email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signedIn = await post("/v1/auth/sign-in/email", { email, password, rememberMe: true });
  const cookie = signedIn.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  const headers: Headers = { cookie, origin, "sec-fetch-site": "same-origin" };
  return { email, subjectId: `user:${user!.id}`, headers };
}

/** The phone app's own credential, from the native sign-in its person approved in a browser. */
async function phoneHeaders(app: App, headers: Headers): Promise<Headers> {
  const codeVerifier = randomBytes(48).toString("base64url");
  const redirectUri = "opengeni://auth/callback";
  const send = async (path: string, extra: Headers, body: object) => {
    const answer = await app.request(path, {
      method: "POST",
      headers: { ...extra, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(answer.status, await answer.clone().text()).toBe(200);
    return (await answer.json()) as { redirectUrl: string; accessToken: string };
  };
  const { redirectUrl } = await send("/v1/native-app/authorize", headers, {
    redirectUri,
    codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    codeChallengeMethod: "S256",
    platform: "ios",
    deviceName: "Maja's iPhone",
  });
  const code = new URL(redirectUrl).searchParams.get("code");
  const token = await send("/v1/native-app/token", {}, { code, codeVerifier, redirectUri });
  return { authorization: `Bearer ${token.accessToken}` };
}

async function setUp() {
  const app = application();
  const maja = await signUp(app, "Maja Berg");
  const ola = await signUp(app, "Ola Nordmann");
  const { organization } = await createManagedOrganization(client.db, {
    subjectId: maja.subjectId,
    subjectLabel: maja.email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const accountId = organization.id;
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: maja.subjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId: ola.subjectId,
    targetEmail: ola.email,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: accountId,
    actorSubjectId: ola.subjectId,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  const workspaceId = crypto.randomUUID();
  await shared.admin`
    insert into workspaces (id, account_id, name) values (${workspaceId}, ${accountId}, 'Acme')`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  for (const { subjectId, email } of [maja, ola])
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, subject_label, role, permissions)
      values (${accountId}, ${workspaceId}, ${subjectId}, ${email}, 'admin',
        ${shared.admin.json(["workspace:admin"])})`;

  const send = async (method: string, path: string, body?: object, headers = maja.headers) =>
    await app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const allow = async (sessionAdminAccessAllowed: boolean) => {
    const path = `/v1/organizations/${accountId}/agent-admin-access`;
    expect((await send("PATCH", path, { sessionAdminAccessAllowed })).status).toBe(200);
  };

  /** A chat Maja started, whose agent waits for a yes to one action. */
  const waitingChat = async (covered = true) => {
    const created = await send("POST", `/v1/workspaces/${workspaceId}/sessions`, {
      initialMessage: "look after this workspace",
      model: "scripted-model",
      visibility: "workspace",
    });
    expect(created.status, await created.clone().text()).toBe(202);
    const sessionId = ((await created.json()) as { id: string }).id;
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.reason}`);
    const { turn } = claimed;
    const approvalId = `call-${crypto.randomUUID()}`;
    await prepareConnectorActionApproval(
      client.db,
      {
        accountId,
        workspaceId,
        sessionId,
        turnId: turn.id,
        attemptId,
        executionGeneration: turn.executionGeneration,
        initiator: turn.initiator,
      },
      {
        approvalId,
        connectionId: `session-mcp:opengeni:${"0".repeat(64)}`,
        serverId: "opengeni",
        toolName: "admin_action_call",
        arguments: { id: "updateWorkspace", body: { name: "Acme HQ" } },
        approvalMode: "session_mcp",
        defaultDecision: "ask",
        reviewContext: { kind: "generic", title: "Rename this workspace?" },
      },
    );
    const approvals = [
      {
        id: approvalId,
        name: "opengeni__admin_action_call",
        ...(covered ? { coveredByWorkspaceAccess: true } : {}),
      },
    ];
    const settled = await applySessionTurnSettlement(client.db, workspaceId, {
      sessionId,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: turn.id,
      runState: { serializedRunState: "{}", pendingApprovals: approvals, humanInputRequests: [] },
      events: [{ type: "session.requiresAction", payload: { approvals } }],
    });
    expect(settled.action).toBe("settled");
    const path = `/v1/workspaces/${workspaceId}/sessions/${sessionId}`;
    return {
      sessionId,
      path,
      approve: async (
        headers: Headers = maja.headers,
        clientEventId: string = crypto.randomUUID(),
      ) =>
        await send(
          "POST",
          `${path}/workspace-access/approvals`,
          { approvalId, clientEventId },
          headers,
        ),
      decide: async (decision: "approve" | "reject") => {
        const answer = await send("POST", `${path}/events`, {
          type: "user.approvalDecision",
          payload: { approvalId, decision },
        });
        expect(answer.status, await answer.clone().text()).toBeLessThan(300);
      },
      read: async (headers?: Headers) =>
        (await (
          await send("GET", `${path}/admin-access`, undefined, headers)
        ).json()) as SessionAdminAccess,
      /** What is stored: who gave the access, and the decisions on the action. */
      stored: async () => {
        const access = await shared.admin<{ by: string }[]>`
          select granted_by_subject_id as by from session_workspace_access
          where session_id = ${sessionId}`;
        const events = await shared.admin<{ decision: string }[]>`
          select payload->>'decision' as decision from session_events
          where session_id = ${sessionId} and type = 'user.approvalDecision'`;
        const [request] = await shared.admin<{ status: string; person: boolean }[]>`
          select status, decision_by_signed_in_person as person from connector_action_requests
          where session_id = ${sessionId} and approval_id = ${approvalId}`;
        return {
          access: access.map(({ by }) => by),
          decisions: events.map(({ decision }) => decision),
          request: { ...request! },
        };
      },
    };
  };
  return { app, maja, ola, accountId, send, allow, waitingChat };
}

const eventId = async (answer: Response) => {
  expect(answer.status, await answer.clone().text()).toBe(200);
  return ((await answer.json()) as { event: { id: string } }).event.id;
};
const NOTHING = { access: [], decisions: [], request: { status: "pending", person: false } };

test("the approval and the access are recorded together, once, or neither is", async () => {
  const { maja, send, allow, waitingChat } = await setUp();
  const both = {
    access: [maja.subjectId],
    decisions: ["approve"],
    request: { status: "approved", person: true },
  };

  // The organization doesn't allow it: not offered, refused, and nothing is recorded.
  const chat = await waitingChat();
  expect((await chat.read()).workspaceAccess).not.toHaveProperty("withApproval");
  expect((await chat.approve()).status).toBe(409);
  expect(await chat.stored()).toEqual(NOTHING);

  await allow(true);
  expect((await chat.read()).workspaceAccess).toMatchObject({ active: false, withApproval: true });
  const press = crypto.randomUUID();
  const done = await chat.approve(maja.headers, press);
  expect(await done.clone().json()).toMatchObject({
    event: { type: "user.approvalDecision" },
    access: {
      active: false,
      workspaceAccess: {
        active: true,
        expiresAt: null,
        grantedBy: { subjectId: maja.subjectId },
      },
    },
  });
  const event = await eventId(done);
  expect(await chat.stored()).toEqual(both);
  // Its answer was lost: the same press again gets the same one.
  expect(await eventId(await chat.approve(maja.headers, press))).toBe(event);
  expect(await chat.stored()).toEqual(both);
  // Also after the access was turned off, which stays as it is.
  expect((await send("DELETE", `${chat.path}/admin-access`)).status).toBe(200);
  expect(await eventId(await chat.approve(maja.headers, press))).toBe(event);
  expect(await chat.stored()).toEqual({ ...both, access: [] });

  // Two windows at once: one decision and one access.
  const twice = await waitingChat();
  const answers = await Promise.all([twice.approve(), twice.approve()]);
  const [first, second] = await Promise.all(answers.map(eventId));
  expect(second).toBe(first!);
  expect(await twice.stored()).toEqual(both);

  // Approved in another window first: this press still gives the access.
  const approved = await waitingChat();
  await approved.decide("approve");
  expect((await approved.stored()).access).toEqual([]);
  await eventId(await approved.approve());
  expect(await approved.stored()).toEqual(both);

  // Declined first: neither.
  const declined = await waitingChat();
  await declined.decide("reject");
  expect((await declined.approve()).status).toBe(409);
  expect(await declined.stored()).toMatchObject({ access: [], decisions: ["reject"] });

  // The access would not have let this action run: neither, and it still waits.
  const uncovered = await waitingChat(false);
  expect((await uncovered.approve()).status).toBe(422);
  expect(await uncovered.stored()).toEqual(NOTHING);
  await uncovered.decide("approve");

  // Access everywhere that is on already covers it, and stays as it was given.
  const everywhere = await waitingChat();
  expect((await send("PUT", `${everywhere.path}/admin-access`, {})).status).toBe(200);
  await eventId(await everywhere.approve());
  expect(await everywhere.read()).toMatchObject({
    active: true,
    workspaceAccess: { active: false },
  });
  expect(await everywhere.stored()).toEqual({ ...both, access: [] });

  // Turned off for the organization after the card was drawn: neither.
  const late = await waitingChat();
  await allow(false);
  expect((await late.approve()).status).toBe(409);
  expect(await late.stored()).toEqual(NOTHING);
});

test("only the person themselves, for a chat they started", async () => {
  const { app, maja, ola, accountId, send, allow, waitingChat } = await setUp();
  await allow(true);
  const chat = await waitingChat();

  // A colleague in the workspace, who may answer the card but not lend Maja's access.
  expect((await chat.read(ola.headers)).workspaceAccess).not.toHaveProperty("withApproval");
  expect((await chat.approve(ola.headers)).status).toBe(403);
  // A page's code in her browser, and another site.
  const frame = { "x-opengeni-site-frame": "1", "x-opengeni-site-frame-id": crypto.randomUUID() };
  expect((await chat.approve({ ...maja.headers, ...frame })).status).toBe(404);
  const elsewhere = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
  expect((await chat.approve({ ...maja.headers, ...elsewhere })).status).toBe(403);
  // A key with everything she can do is still not her.
  const made = await send("POST", `/v1/organizations/${accountId}/personal-api-keys`, {
    name: "Scripts",
    access: {
      preset: "full",
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    },
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const key = { authorization: `Bearer ${((await made.json()) as { token: string }).token}` };
  expect((await chat.read(key)).workspaceAccess).not.toHaveProperty("withApproval");
  expect((await chat.approve(key)).status).toBe(403);
  expect(await chat.stored()).toEqual(NOTHING);

  // Her phone is, once she allowed sharing with AI providers there.
  const phone = await phoneHeaders(app, maja.headers);
  expect((await chat.read(phone)).workspaceAccess).toMatchObject({ withApproval: true });
  expect((await chat.approve(phone)).status).toBe(403);
  expect(await chat.stored()).toEqual(NOTHING);
  const consentPath = "/v1/me/ai-processing-consent";
  const consent = await send("GET", consentPath, undefined, phone);
  const { version } = ((await consent.json()) as { disclosure: { version: string } }).disclosure;
  expect((await send("POST", consentPath, { version }, phone)).status).toBe(200);
  await eventId(await chat.approve(phone));
  expect(await chat.stored()).toMatchObject({
    access: [maja.subjectId],
    request: { status: "approved", person: true },
  });
});
