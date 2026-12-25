import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  applySkillLifecycle,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  createSession,
  initializeSessionStartAtomically,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { stampActionAuditProvenance } from "../src/http/disconnect-audit-actor";

/* An agent's change to an organization Skill waits for a person who manages
   organization Skills. Only that person's own request approves it: an agent
   acting as them through app actions can't, not even with full access. */

const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("agent-organization-skill-approval");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "organization-skill-approval-auth-secret-32-bytes",
      publicBaseUrl: origin,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

const skillFiles = (body: string) => [
  { path: "SKILL.md", content: `---\nname: shared\ndescription: Shared\n---\n${body}` },
];

/** A signed-in organization owner. */
async function owner() {
  const email = `skill-approval-${randomUUID()}@example.test`;
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name: "Ada Admin", email, password: "password1234" });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signin = await post("/v1/auth/sign-in/email", { email, password: "password1234" });
  const cookie = signin.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<{ id: string }[]>`
    select id from auth_users where email = ${email}`;
  const subjectId = `user:${user!.id}`;
  await createManagedOrganization(client.db, {
    subjectId,
    subjectLabel: email,
    name: "Skills Org",
    operationId: randomUUID(),
  });
  const me = (await (await app.request("/v1/access/me", { headers: { cookie } })).json()) as {
    workspaceGrants: Array<{ workspaceId: string }>;
  };
  const workspaceId = me.workspaceGrants[0]!.workspaceId;
  const [workspace] = await shared.admin<{ account_id: string }[]>`
    select account_id from workspaces where id = ${workspaceId}`;
  const accountId = workspace!.account_id;
  const send = (path: string, input: unknown, asAgent = false) => {
    const body = JSON.stringify(input);
    const request = new Request(`${origin}/v1/workspaces/${workspaceId}/skills/content${path}`, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        // As the runner sends it: without a length the app rebuilds the request.
        "content-length": String(Buffer.byteLength(body)),
      },
      body,
    });
    // What the app-action runner records for an agent acting as this person.
    if (asAgent)
      stampActionAuditProvenance(request, { source: "agent", principalKind: "agent_attempt" });
    return app.request(request);
  };
  return { accountId, workspaceId, subjectId, send };
}

/** The change an agent working for `person` leaves waiting. */
async function agentChange(
  person: Awaited<ReturnType<typeof owner>>,
  skillId: string,
  expectedRevisionId: string,
) {
  const { accountId, workspaceId, subjectId } = person;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Improve the Skill",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: randomUUID(),
    attemptId,
    dispatchId: randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Test attempt was not claimed");
  const receipt = await applySkillLifecycle(
    client.db,
    {
      accountId,
      workspaceId,
      actor: {
        kind: "agent",
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      },
    },
    {
      operation: "save",
      operationId: randomUUID(),
      skillId,
      expectedRevisionId,
      expectedScopeVersion: 1,
      stableKey: "ignored",
      files: skillFiles(`agent ${attemptId}`),
      reason: "Improve it",
    },
  );
  expect(receipt.outcome).toBe("pending");
  return receipt.revisionId;
}

test("only the person approves an agent's change to an organization Skill", async () => {
  const person = await owner();
  const skillId = randomUUID();
  const created = await person.send("/save", {
    operationId: randomUUID(),
    skillId,
    expectedRevisionId: null,
    expectedScopeVersion: 1,
    scope: "organization",
    stableKey: `shared-${skillId}`,
    files: skillFiles("first"),
    reason: "Create",
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const first = ((await created.json()) as { revisionId: string }).revisionId;
  const decision = (revisionId: string, expectedRevisionId: string) => ({
    operationId: randomUUID(),
    revisionId,
    expectedRevisionId,
    expectedScopeVersion: 1,
    reason: "Review",
  });

  const proposed = await agentChange(person, skillId, first);
  for (const operation of ["approve", "restore"]) {
    const refused = await person.send(`/${skillId}/${operation}`, decision(proposed, first), true);
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("An agent can't approve a Skill change");
  }
  const approved = await person.send(`/${skillId}/approve`, decision(proposed, first));
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await approved.json()).toMatchObject({ outcome: "applied" });

  // Bringing back a version that was in use is no approval.
  const restored = await person.send(`/${skillId}/restore`, decision(first, proposed), true);
  expect(restored.status, await restored.clone().text()).toBe(200);
  const current = ((await restored.json()) as { revisionId: string }).revisionId;

  // Without organization administration nobody approves it, on screen either.
  const waiting = await agentChange(person, skillId, current);
  await shared.admin`update organization_memberships set role = 'member'
    where account_id = ${person.accountId} and subject_id = ${person.subjectId}`;
  for (const operation of ["approve", "reject"])
    expect((await person.send(`/${skillId}/${operation}`, decision(waiting, current))).status).toBe(
      403,
    );
}, 120_000);
