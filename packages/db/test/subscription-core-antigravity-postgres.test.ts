import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS,
  buildSubscriptionCoreAntigravityTokenResolver,
  claimSessionWorkForAttempt,
  connectSubscriptionCoreAntigravityConnection,
  createDb,
  createSession,
  ensureManagedAccessForUser,
  readSubscriptionCoreFunding,
  subscriptionCoreProvider,
  subscriptionCoreTurns,
  withSessionRlsActorContext,
} from "../src";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";
import { readSubscriptionCoreTurnIdentity } from "../src/subscription-core/turns";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const key = Buffer.alloc(32, 77);
const model = "antigravity/gemini-3-pro";
const other = "antigravity/gemini-3-flash";
const settings = testSettings({
  environmentsEncryptionKey: key.toString("base64"),
  antigravitySubscriptionEnabled: true,
  antigravitySubscriptionModels: ["gemini-3-pro", "gemini-3-flash"],
  antigravityOAuthClientId: "operator",
  antigravityOAuthClientSecret: "operator-secret",
  antigravityOAuthRedirectUri: "https://auth.example.test/oauth-callback",
  antigravityClientVersion: "1.2.3",
  antigravityClientBuild: "1000000001",
});
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;
let accountId = "";
let workspaceId = "";
const userId = `antigravity-${crypto.randomUUID()}`;
const subjectId = `user:${userId}`;
beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("antigravity-custody");
  if (!shared) throw new Error("PostgreSQL required");
  client = createDb(shared.appUrl);
  accountId = (
    await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Owner",
    })
  ).defaultAccountId!;
  const [membership] = await shared.admin<
    { id: string }[]
  >`select personal_workspace_id::text as id from organization_memberships
    where account_id=${accountId}::uuid and subject_id=${subjectId}`;
  workspaceId = membership!.id;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function accepted(workspace = workspaceId, service = false) {
  const session = await withSessionRlsActorContext({ subjectId }, () =>
    createSession(client!.db, {
      accountId,
      workspaceId: workspace,
      subjectId,
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
      model,
      initialMessage: "test",
      metadata: {},
      resources: [],
      sandboxBackend: "none",
      reasoningEffort: "medium",
      latencyMode: "standard",
      visibility: workspace === workspaceId ? "user_private" : "workspace_shared",
    }),
  );
  const turn = await withSessionRlsActorContext({ subjectId }, () =>
    enqueueSessionTurnForTest(client!.db, {
      accountId,
      workspaceId: workspace,
      sessionId: session.id,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: `session-${session.id}`,
      source: "user",
      prompt: "test",
      model,
      metadata: {},
      resources: [],
      tools: [],
      reasoningEffort: "medium",
      sandboxBackend: "none",
      initiator: service
        ? { kind: "service", subjectId: "service:fixture" }
        : { kind: "subject", subjectId },
    }),
  );
  const identity = await readSubscriptionCoreTurnIdentity(client!.db, {
    accountId,
    workspaceId: workspace,
    sessionId: session.id,
    turnId: turn.id,
  });
  if (!identity) throw new Error("Missing accepted identity");
  return identity;
}

describe.skipIf(!realDb)("Antigravity accepted-turn authority and credential custody", () => {
  test("no retroactive grants, shared pooling, unverified models or credentials outside the exact lease", async () => {
    const db = client!.db;
    const before = await accepted();
    const connection = await connectSubscriptionCoreAntigravityConnection(db, {
      accountId,
      workspaceId,
      subjectId,
      encryptionKey: key,
      signIn: {
        subject: "google-user",
        email: "owner@example.test",
        expiresAt: new Date(Date.now() + 3600_000),
        plan: "standard",
        tokens: { accessToken: "access", refreshToken: "refresh", projectId: "project-id" },
        modelIds: [model],
      },
    });
    if (connection.kind !== "connected") throw new Error(connection.reason);
    const [workspace] = await shared!.admin<
      { id: string }[]
    >`insert into workspaces (account_id,name) values (${accountId}::uuid,'Shared') returning id::text as id`;
    await shared!
      .admin`insert into workspace_memberships (account_id,workspace_id,subject_id,role) values (${accountId}::uuid,${workspace!.id}::uuid,${subjectId},'owner')`;
    await shared!
      .admin`insert into workspace_inference_controls (account_id,workspace_id) values (${accountId}::uuid,${workspace!.id}::uuid) on conflict do nothing`;
    const sharedTurn = await accepted(workspace!.id);
    const service = await accepted(workspace!.id, true);
    const identity = await accepted();
    const funded = (turn: typeof identity, productModelId = model) =>
      readSubscriptionCoreFunding(db, {
        provider: "antigravity",
        accountId,
        workspaceId: turn.workspaceId,
        subjectId,
        productModelId,
        acceptedTurn: { sessionId: turn.sessionId, turnId: turn.turnId },
      });
    for (const turn of [before, sharedTurn, service]) {
      expect(turn.acceptedAuthorityV2.personal).toEqual([]);
      expect(await funded(turn)).toBe(false);
    }
    expect(identity.acceptedAuthorityV2.personal).toMatchObject([
      { provider: "antigravity", ownerMembershipId: identity.sessionOwnerMembershipId },
    ]);
    expect(await funded(identity)).toBe(true);
    expect(await funded(identity, other)).toBe(false);
    await shared!.admin`insert into organization_user_resource_grants (
      account_id,authority_id,owner_organization_membership_id,workspace_id,action,mode,context)
      select account_id,authority_id,owner_organization_membership_id,${workspace!.id}::uuid,'subscription_connection.use','always','workspace_shared'
      from subscription_connections where id=${connection.id}::uuid`;
    const consented = await accepted(workspace!.id);
    expect(consented.acceptedAuthorityV2.personal).toMatchObject([
      {
        provider: "antigravity",
        sharedSessionChoice: { sessionId: consented.sessionId, connectionId: connection.id },
      },
    ]);
    expect(await funded(consented)).toBe(true);
    expect(await funded(sharedTurn)).toBe(false);
    expect(await funded(await accepted(workspace!.id, true))).toBe(false);
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: identity.sessionId,
      workflowId: `session-${identity.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("Turn claim failed");
    const generation = claimed.turn.executionGeneration;
    const holderId = `antigravity:${attemptId}`;
    const runtime = subscriptionCoreTurns(subscriptionCoreProvider("antigravity"));
    expect(
      await runtime.placeSubscriptionCoreTurn(db, {
        identity,
        attemptId,
        executionGeneration: generation,
        holderId,
        productModelId: model,
        reasoningLevel: "medium",
        leaseTtlMs: ANTIGRAVITY_CREDENTIAL_LEASE_TTL_MS,
      }),
    ).toMatchObject({ kind: "run", connectionId: connection.id });
    const lease = { connectionId: connection.id, holderId, generation };
    const resolver = buildSubscriptionCoreAntigravityTokenResolver(db, settings, identity, lease, {
      modelId: model,
      fetch: async (url, init) => {
        expect(url).toBe("https://oauth2.googleapis.com/token");
        expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("refresh");
        return Response.json({ access_token: "rotated", expires_in: 3600 });
      },
    });
    const first = await resolver.getToken();
    expect(first).toMatchObject({ accessToken: "access", projectId: "project-id" });
    expect(await resolver.refresh()).toEqual({
      accessToken: "rotated",
      projectId: "project-id",
      credentialVersion: first.credentialVersion + 1,
    });
    await expect(
      buildSubscriptionCoreAntigravityTokenResolver(
        db,
        settings,
        identity,
        { ...lease, holderId: "another-holder" },
        { modelId: model },
      ).getToken(),
    ).rejects.toThrow();
    await expect(
      buildSubscriptionCoreAntigravityTokenResolver(db, settings, identity, lease, {
        modelId: other,
      }).getToken(),
    ).rejects.toThrow();
    expect(() =>
      buildSubscriptionCoreAntigravityTokenResolver(
        db,
        { ...settings, antigravitySubscriptionEnabled: false },
        identity,
        lease,
        { modelId: model },
      ),
    ).toThrow();
  });
});
