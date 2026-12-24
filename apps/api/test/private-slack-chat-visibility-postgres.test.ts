/**
 * A direct message with the Slack bot is stored as a workspace-shared session
 * and belongs to one person. End to end through the real app and PostgreSQL:
 * the places that look chats up by another route (Console, usage, browser
 * sign-ins, sandboxes, machine removal) keep it to that person too, while an
 * ordinary shared chat next to it stays visible to everyone.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  type Permission,
  signDelegatedAccessToken,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import {
  createDb,
  createEnrollment,
  createManagedOrganization,
  createSandbox,
  createSession,
  createWorkspace,
  ensureTaskVault,
  getSessionTitles,
  markWorkspaceManagedByApiKey,
  recordModelCallFact,
  setActiveSandbox,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { makePrivateSlackChat } from "@opengeni/testing/private-slack-chat";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

const DELEGATION_SECRET = "private-slack-chat-visibility-delegation-secret";
const noop = async () => undefined;

let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let accountId: string;
let workspaceId: string;
/** The organization's owner, signed in; and the person who wrote to the bot. */
let admin: Caller;
let writer: Caller;
let adminSubjectId: string;
let writerSubjectId: string;
let slackChat: string;
let teamChat: string;

type Caller = (
  method: string,
  path: string,
  body?: unknown,
) => Promise<{ status: number; body: any }>;

function http(headers: Record<string, string>): Caller {
  return async (method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    try {
      return { status: response.status, body: JSON.parse(text) };
    } catch {
      return { status: response.status, body: text };
    }
  };
}

async function chat(title: string, sandboxBackend: "none" | "selfhosted" = "none") {
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: title,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend,
  });
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set title = ${title} where id = ${session.id}`;
  });
  return session.id;
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("private-slack-chat-visibility");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "private-slack-chat-visibility-secret-32-bytes",
      delegationSecret: DELEGATION_SECRET,
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
      publicBaseUrl: "http://opengeni.test",
      sandboxBackend: "none",
      sandboxSelfhostedEnabled: true,
      orgAgentsAccountIds: ["*"],
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
    } as never,
  });
  const email = `slack-chat-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  await http({})("POST", "/v1/auth/sign-up/email", { name: "Maja Berg", email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signedIn = await app.request("/v1/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, rememberMe: true }),
  });
  const cookie = signedIn.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  admin = http({ cookie });
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  adminSubjectId = `user:${user!.id}`;
  await createManagedOrganization(client.db, {
    subjectId: adminSubjectId,
    subjectLabel: email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  accountId = (await admin("GET", "/v1/access/me")).body.accountGrants[0].accountId;
  workspaceId = (await createWorkspace(client.db, { accountId, name: "Team" })).id;
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${accountId}, ${workspaceId}, ${adminSubjectId}, 'Maja Berg', 'admin',
      ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
    ) on conflict (workspace_id, subject_id) do nothing`;
  await markWorkspaceManagedByApiKey(client.db, {
    accountId,
    workspaceId,
    apiKeyId: crypto.randomUUID(),
  });

  writerSubjectId = `user:${crypto.randomUUID()}`;
  writer = http({
    authorization: `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId: writerSubjectId,
      permissions: [...WORKSPACE_ADMIN_ROLE_PERMISSIONS, "billing:read"] as Permission[],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`,
  });
  slackChat = await chat("My salary question");
  teamChat = await chat("Release checklist");
  await makePrivateSlackChat(shared.admin, {
    accountId,
    workspaceId,
    sessionId: slackChat,
    ownerSubjectId: writerSubjectId,
  });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

const session = (id: string) => `/v1/workspaces/${workspaceId}/sessions/${id}`;

describe("somebody's private Slack chat", () => {
  test("opens for its owner only, which is what the other routes follow", async () => {
    expect((await writer("GET", session(slackChat))).status).toBe(200);
    expect((await admin("GET", session(slackChat))).status).toBe(404);
    expect((await admin("GET", session(teamChat))).status).toBe(200);
  });

  test("tells its title to its owner only", async () => {
    const titles = async (viewer: string) => [
      ...(await getSessionTitles(client.db, workspaceId, [slackChat, teamChat], viewer)).values(),
    ];
    expect(await titles(adminSubjectId)).toEqual(["Release checklist"]);
    expect((await titles(writerSubjectId)).sort()).toEqual([
      "My salary question",
      "Release checklist",
    ]);
  });

  test("is not listed or opened in Console", async () => {
    const base = `/v1/organizations/${accountId}/console`;
    const listed = await admin("GET", `${base}/sessions`);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const ids = listed.body.sessions.map((entry: { id: string }) => entry.id);
    expect(ids).toContain(teamChat);
    expect(ids).not.toContain(slackChat);
    const open = (id: string, rest = "") =>
      admin("GET", `${base}/workspaces/${workspaceId}/sessions/${id}${rest}`);
    expect((await open(teamChat)).status).toBe(200);
    expect((await open(slackChat)).status).toBe(404);
    expect((await open(slackChat, "/events")).status).toBe(404);
  });

  test("is counted in usage without its title", async () => {
    for (const sessionId of [slackChat, teamChat]) {
      await recordModelCallFact(client.db, {
        accountId,
        workspaceId,
        sessionId,
        turnId: crypto.randomUUID(),
        sourceKey: crypto.randomUUID(),
        provider: "openai",
        providerApi: "responses",
        model: "scripted-model",
        billingPath: "external",
        pricedCostMicros: 0,
        estimatedProviderCostMicros: 13,
        pricingSource: "configured_list_price",
      });
    }
    const seen = async (caller: Caller, parent: string) => {
      const usage = await caller("GET", `${parent}/insights/usage?range=ytd&groupBy=rootSession`);
      expect(usage.status, JSON.stringify(usage.body)).toBe(200);
      const calls = await caller("GET", `${parent}/insights/calls?range=ytd`);
      expect(calls.status, JSON.stringify(calls.body)).toBe(200);
      const label = (id: string) =>
        usage.body.groups.find((group: { key: string }) => group.key === `item:${id}`)?.label;
      const title = (id: string) =>
        calls.body.calls.find((call: { sessionId: string }) => call.sessionId === id)?.sessionTitle;
      return {
        calls: usage.body.totals.calls,
        slack: [label(slackChat), title(slackChat)],
        team: [label(teamChat), title(teamChat)],
      };
    };
    const team = ["Release checklist", "Release checklist"];
    const workspace = `/v1/workspaces/${workspaceId}`;
    const hidden = { calls: 2, slack: ["Untitled chat", null], team };
    expect(await seen(admin, workspace)).toEqual(hidden);
    expect(await seen(admin, `/v1/organizations/${accountId}`)).toEqual(hidden);
    expect(await seen(writer, workspace)).toEqual({
      calls: 2,
      slack: ["My salary question", "My salary question"],
      team,
    });

    // The workspace overview names chats in its drivers, recent calls and floor.
    const overview = await admin("GET", `${workspace}/insights?range=ytd`);
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    const chatsNamed = JSON.stringify(overview.body);
    expect(chatsNamed).toContain(slackChat);
    expect(chatsNamed.match(/Release checklist/g)?.length).toBeGreaterThanOrEqual(3);
    expect(chatsNamed).not.toContain("My salary question");
  });

  test("shares its browser sign-ins and requests for help with its owner only", async () => {
    const add = async (sourceSessionId: string, askedBy = sourceSessionId) => {
      const browser = crypto.randomUUID();
      const run = crypto.randomUUID();
      const intervention = crypto.randomUUID();
      const expires = new Date(Date.now() + 3_600_000);
      await shared.admin.begin(async (tx) => {
        // Only what these routes read: no live browser, connection or identity.
        await tx`set local session_replication_role = replica`;
        await tx`insert into browser_sessions (
            id, account_id, workspace_id, name, placement_kind, sandbox_group_id,
            controller_host_sandbox_group_id, driver_id, engine, headless, capabilities,
            create_operation_id, created_by_subject_id, lifecycle, controller_id,
            controller_generation, placement_instance_id, controller_heartbeat_at
          ) select ${browser}, account_id, workspace_id, 'Browser', 'sandbox_group',
            sandbox_group_id, sandbox_group_id, 'driver', 'chromium', true, '{}'::jsonb,
            ${crypto.randomUUID()}, ${writerSubjectId}, 'active', 'controller', 'generation',
            'placement', now()
          from sessions where id = ${sourceSessionId}`;
        await tx`insert into browser_session_associations (
            account_id, workspace_id, browser_session_id, session_id, relationship,
            actor_subject_id
          ) values (${accountId}, ${workspaceId}, ${browser}, ${sourceSessionId}, 'created',
            ${writerSubjectId})`;
        await tx`insert into auth_runs (
            id, account_id, workspace_id, site_auth_connection_id, browser_session_id, target_id,
            controller_generation, target_generation, operation_id, created_by_subject_id
          ) values (${run}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, ${browser},
            'target', 'generation', 'target-generation', ${crypto.randomUUID()},
            ${writerSubjectId})`;
        await tx`insert into interaction_interventions (
            id, account_id, workspace_id, resource_kind, resource_id, target_id,
            controller_generation, target_generation, kind, reason, originating_session_id,
            operation_id, expires_at
          ) values (${intervention}, ${accountId}, ${workspaceId}, 'browser_session', ${browser},
            'target', 'generation', 'target-generation', 'manual_login', 'Sign in to the bank',
            ${askedBy}, ${crypto.randomUUID()}, ${expires})`;
      });
      return { run, intervention };
    };
    const slack = await add(slackChat);
    const team = await add(teamChat);
    const base = `/v1/workspaces/${workspaceId}`;
    const listed = async (caller: Caller) => {
      const runs = await caller("GET", `${base}/auth-runs`);
      expect(runs.status, JSON.stringify(runs.body)).toBe(200);
      const interventions = await caller("GET", `${base}/interaction-interventions`);
      expect(interventions.status, JSON.stringify(interventions.body)).toBe(200);
      const ids = (items: { id: string }[]) => items.map((item) => item.id).sort();
      return { runs: ids(runs.body.runs), interventions: ids(interventions.body.interventions) };
    };
    expect(await listed(admin)).toEqual({ runs: [team.run], interventions: [team.intervention] });
    expect(await listed(writer)).toEqual({
      runs: [slack.run, team.run].sort(),
      interventions: [slack.intervention, team.intervention].sort(),
    });

    const statuses = async (caller: Caller, item: typeof slack) => [
      (await caller("GET", `${base}/auth-runs/${item.run}`)).status,
      (await caller("GET", `${base}/interaction-interventions/${item.intervention}`)).status,
    ];
    expect(await statuses(admin, slack)).toEqual([404, 404]);
    expect(await statuses(admin, team)).toEqual([200, 200]);
    expect(await statuses(writer, slack)).toEqual([200, 200]);

    const resolve = (caller: Caller, item: typeof slack) =>
      caller("POST", `${base}/interaction-interventions/${item.intervention}/resolve`, {
        operationId: crypto.randomUUID(),
        expectedVersion: 1,
        outcome: "completed",
      });
    expect((await resolve(admin, slack)).status).toBe(404);
    const own = await resolve(writer, slack);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    const everyones = await resolve(admin, team);
    expect(everyones.status, JSON.stringify(everyones.body)).toBe(200);

    // Asked from the private chat about a browser a shared chat created.
    const borrowed = await add(teamChat, slackChat);
    expect((await listed(admin)).interventions).not.toContain(borrowed.intervention);
    expect((await listed(writer)).interventions).toContain(borrowed.intervention);
    expect(await statuses(admin, borrowed)).toEqual([200, 404]);
    expect((await resolve(admin, borrowed)).status).toBe(404);
    expect((await resolve(writer, borrowed)).status).toBe(200);
  });

  test("lends its sandbox to nobody else's new chat", async () => {
    const [slack] = await shared.admin<
      { group: string }[]
    >`select sandbox_group_id as group from sessions where id = ${slackChat}`;
    const [team] = await shared.admin<
      { group: string }[]
    >`select sandbox_group_id as group from sessions where id = ${teamChat}`;
    const start = (caller: Caller, groupId: string) =>
      caller("POST", `/v1/workspaces/${workspaceId}/sessions`, {
        initialMessage: "Read the files here",
        model: "scripted-model",
        sandbox: { groupId },
      });
    expect((await start(admin, slack!.group)).status).toBe(404);
    const own = await start(writer, slack!.group);
    expect(own.status, JSON.stringify(own.body)).toBeLessThan(300);
    const everyones = await start(admin, team!.group);
    expect(everyones.status, JSON.stringify(everyones.body)).toBeLessThan(300);
  });

  test("keeps the secrets saved for that chat to its owner", async () => {
    const base = `/v1/workspaces/${workspaceId}/vaults`;
    const saved = async (sessionId: string, value: string) => {
      const vault = await ensureTaskVault(
        client.db,
        { kind: "subject", accountId, workspaceId, subjectId: writerSubjectId },
        { workspaceId, sessionId },
      );
      const item = await writer("POST", `${base}/${vault.id}/items`, {
        type: "api_key",
        name: "PAYROLL_KEY",
        fields: [{ name: "value", value }],
      });
      expect(item.status, JSON.stringify(item.body)).toBe(201);
      return {
        vault: vault.id as string,
        path: `${base}/${vault.id}/items/${item.body.id}`,
        field: item.body.fields[0].id as string,
      };
    };
    const slack = await saved(slackChat, "slack-only-value");
    const team = await saved(teamChat, "team-value");

    const listed = async (caller: Caller) =>
      (await caller("GET", base)).body.vaults.map((vault: { id: string }) => vault.id);
    const reveal = (caller: Caller, item: typeof slack) =>
      caller("POST", `${item.path}/fields/${item.field}/reveal`, {});

    expect(await listed(admin)).not.toContain(slack.vault);
    expect(await listed(admin)).toContain(team.vault);
    expect(await listed(writer)).toEqual(expect.arrayContaining([slack.vault, team.vault]));

    expect((await admin("GET", `${base}/${slack.vault}`)).status).toBe(404);
    expect((await admin("GET", `${base}/${slack.vault}/items`)).status).toBe(404);
    expect((await admin("GET", slack.path)).status).toBe(404);
    expect((await reveal(admin, slack)).status).toBe(404);
    expect((await admin("DELETE", slack.path)).status).toBe(404);
    const removed = await admin("DELETE", `${base}/${slack.vault}`, { confirmName: "x" });
    expect(removed.status).toBe(404);

    const own = await reveal(writer, slack);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(JSON.stringify(own.body)).toContain("slack-only-value");
    const everyones = await reveal(admin, team);
    expect(everyones.status, JSON.stringify(everyones.body)).toBe(200);
    expect(JSON.stringify(everyones.body)).toContain("team-value");
  });

  test("is detached from a removed machine without its title being told", async () => {
    const enrollment = await createEnrollment(client.db, {
      accountId,
      workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
    });
    const machine = await createSandbox(client.db, {
      accountId,
      workspaceId,
      kind: "selfhosted",
      name: "Office-Mac.local",
      enrollmentId: enrollment.id,
    });
    const privateChat = await chat("Another private question", "selfhosted");
    const openChat = await chat("Office printer", "selfhosted");
    for (const sessionId of [privateChat, openChat]) {
      const routed = await setActiveSandbox(client.db, {
        accountId,
        workspaceId,
        sessionId,
        targetSandboxId: machine.id,
        expectedEpoch: 0,
      });
      expect(routed.swapped).toBe(true);
    }
    await makePrivateSlackChat(shared.admin, {
      accountId,
      workspaceId,
      sessionId: privateChat,
      ownerSubjectId: writerSubjectId,
    });
    const idempotencyKey = crypto.randomUUID();
    const remove = () =>
      admin("POST", `/v1/workspaces/${workspaceId}/enrollments/${enrollment.id}/revoke`, {
        idempotencyKey,
      });
    const removed = await remove();
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const titles = new Map(
      removed.body.dependentSessions.map((entry: { id: string; title: string | null }) => [
        entry.id,
        entry.title,
      ]),
    );
    expect(titles).toEqual(
      new Map([
        [privateChat, null],
        [openChat, "Office printer"],
      ]),
    );
  });
});
