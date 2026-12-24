import { afterAll, beforeAll, expect, test } from "bun:test";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ExternalLinkWorkSnapshot } from "@opengeni/contracts/external-identities";
import {
  beginExternalIdentityLink,
  bootstrapWorkspace,
  captureExternalLinkTurnAuthority,
  claimSessionWorkForAttempt,
  confirmExternalIdentityLink,
  createDb,
  createSession,
  createWorkspace,
  ensureExternalIdentity,
  getActiveSessionTurnForExecution,
  getSessionTurnForAttempt,
  grantWorkspaceAccess,
  initializeSessionStartAtomically,
  revokeExternalIdentityLink,
  withWorkspaceRls,
} from "../src";
import { assertAgentCommandAuthorityInTransaction } from "../src/session-control/agent-authority";

// A running turn is checked before nearly every tool call and MCP request, so
// each statement here is multiplied by every running agent.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let proxy: PgWireProxy;
let traced: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("live-attempt-read");
  if (!acquired) throw new Error("These tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  traced = createDb(proxy.url, { max: 1 });
}, 180_000);

afterAll(async () => {
  await traced?.close();
  await proxy?.close();
  await client?.close();
  await shared?.release();
}, 60_000);

test("a running attempt and its external link are read in one statement", async () => {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "live-attempt",
    accountExternalId: `account-${suffix}`,
    accountName: "Live attempt",
    workspaceExternalSource: "live-attempt",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Live attempt",
    subjectId: `user:${suffix}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "go",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("the attempt was not claimed");

  const { db } = traced;
  const oneRead = ["begin read", "with parent", 'select "session_turns"."id",', "commit"];
  // What a read sends, with its COMMIT, which the answer doesn't wait for.
  const sentBy = async (read: () => Promise<unknown>) => {
    proxy.reset();
    await read();
    const sent = () =>
      proxy
        .statements()
        .map((text) => text.trim().split(/\s+/).slice(0, 2).join(" ").toLowerCase());
    for (let wait = 0; sent().at(-1) !== "commit" && wait < 400; wait += 1) await Bun.sleep(5);
    return sent();
  };
  // The first use of a connection also sends what the driver asks for itself.
  await sentBy(() => getActiveSessionTurnForExecution(db, workspaceId, crypto.randomUUID()));
  for (const read of [
    () => getSessionTurnForAttempt(db, workspaceId, session.id, attemptId),
    () => getActiveSessionTurnForExecution(db, workspaceId, session.id),
  ]) {
    expect(await sentBy(async () => expect((await read())?.id).toBe(claimed.turn.id))).toEqual(
      oneRead,
    );
  }
  expect(
    await getSessionTurnForAttempt(db, workspaceId, session.id, crypto.randomUUID()),
  ).toBeNull();
});

test("every live attempt check accepts an active external link and refuses it once revoked", async () => {
  const [account] =
    await shared.admin`insert into managed_accounts(name) values ('Linked live attempt') returning id`;
  const accountId = account!.id as string;
  const workspace = await createWorkspace(client.db, { accountId, name: "Linked attempt" });
  const personal = await createWorkspace(client.db, { accountId, name: "Native owner" });
  const scope = { accountId, workspaceId: workspace.id };
  const nativeSubjectId = `user:${crypto.randomUUID()}`;
  await shared.admin`insert into organization_memberships(account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
    values (${accountId}, ${nativeSubjectId}, 'member', 'active', ${personal.id}, 1)`;
  await grantWorkspaceAccess(client.db, {
    ...scope,
    subjectId: nativeSubjectId,
    permissions: ["workspace:admin"],
  });
  const identity = await ensureExternalIdentity(client.db, {
    accountId,
    externalId: "product-user",
  });
  const pending = await beginExternalIdentityLink(client.db, identity, {
    permissions: ["workspace:admin"],
  });
  const link = await confirmExternalIdentityLink(client.db, {
    accountId,
    linkId: pending.link.id,
    nativeSubjectId,
    request: {
      challenge: pending.challenge,
      expectedRevision: 1,
      permissions: ["workspace:admin"],
    },
  });
  const session = await createSession(client.db, {
    ...scope,
    createdBy: { kind: "subject", subjectId: nativeSubjectId },
    initialMessage: "go",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    ...scope,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const [queued] =
    await shared.admin`select id from session_turns where session_id = ${session.id}`;
  await captureExternalLinkTurnAuthority(client.db, {
    ...scope,
    sessionId: session.id,
    turnId: queued!.id,
    snapshot: ExternalLinkWorkSnapshot.parse({
      permissionMode: "explicit",
      identity: { externalId: identity.externalId, source: identity.source },
      actor: {
        accountId,
        authenticatingApiKeyId: crypto.randomUUID(),
        externalIdentityId: identity.id,
        externalSubjectId: identity.subjectId,
        externalAuthorizationRevision: identity.authorizationRevision,
        effectiveSubjectId: nativeSubjectId,
        actingMode: "linked_native",
        linkId: link.id,
        linkRevision: link.revision,
      },
      permissions: ["sessions:read", "sessions:control"],
    }),
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspace.id, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("the attempt was not claimed");
  expect(claimed.turn.id).toBe(queued!.id);

  const byAttempt = () => getSessionTurnForAttempt(client.db, workspace.id, session.id, attemptId);
  const byExecution = () => getActiveSessionTurnForExecution(client.db, workspace.id, session.id);
  const command = () =>
    withWorkspaceRls(client.db, workspace.id, (tx) =>
      assertAgentCommandAuthorityInTransaction(tx, {
        workspaceId: workspace.id,
        actor: {
          type: "agent_attempt",
          sessionId: session.id,
          turnId: claimed.turn.id,
          attemptId,
          executionGeneration: claimed.turn.executionGeneration,
        },
        targetSessionId: session.id,
        action: "goal",
      }),
    );

  expect((await byAttempt())?.id).toBe(claimed.turn.id);
  expect((await byExecution())?.id).toBe(claimed.turn.id);
  await command();

  await revokeExternalIdentityLink(client.db, {
    accountId,
    linkId: link.id,
    subjectId: identity.subjectId,
    expectedRevision: link.revision,
  });
  expect(await byAttempt()).toBeNull();
  expect(await byExecution()).toBeNull();
  await expect(command()).rejects.toMatchObject({ code: "CALLER_STALE" });
});
