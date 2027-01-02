import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { Settings } from "@opengeni/config";
import { metadataWithTurnExecutionPolicyV1 } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  applySessionTurnSettlement,
  armSubscriptionCoreCodexCapacityWait,
  chooseSubscriptionCoreSessionAccount,
  initializeSessionStartAtomically,
  materializeGoalContinuation,
  claimSessionWorkForAttempt,
  claimCodexResetRedemption,
  claimSubscriptionCapacityWakeDeliveries,
  abandonSubscriptionCapacityWakeDelivery,
  codexSubscriptionAuthorityV2ForAcceptanceInTransaction,
  completeSubscriptionCoreCodexResetRedemption,
  countSubscriptionCoreCodexTurnRefusals,
  settleSubscriptionTurnCapacityRefusal,
  SUBSCRIPTION_CORE_CODEX,
  createDb,
  createSession,
  ensureManagedAccessForUser,
  evaluateSubscriptionCoreCodexPlacement,
  fenceCodexResetRedemptionSend,
  getSubscriptionCoreCapacityWaitForSession,
  getSubscriptionCoreCodexCapacityWaitById,
  markSubscriptionCapacityWakeDelivered,
  mutateSessionControlInTransaction,
  peekSessionWork,
  placeSubscriptionCoreCodexTurn,
  quarantineSubscriptionCoreCodexConnection,
  readSubscriptionCoreTurnIdentity,
  readSubscriptionCapacityReleaseState,
  reconcileSubscriptionCoreCodexCapacityWait,
  recordSubscriptionCoreCodexModelCooldown,
  recordSubscriptionCoreCodexTurnFailure,
  recoverSubscriptionCoreCodexConnectionHealth,
  refreshSubscriptionCoreCodexCredential,
  releaseSubscriptionTurnLease,
  retrySubscriptionCapacityWakeDelivery,
  submitHumanPromptInTransaction,
  subscriptionCapacityLine,
  subscriptionCapacityReleaseFromMetadata,
  summarizeCapacityWaitingTurns,
  summarizeQueuedTurnsByHold,
  subscriptionCoreCodexCapacityWaitRef,
  subscriptionCoreCodexResetAuthority,
  subscriptionCoreCodexReselectionPoints,
  subscriptionCoreTurnActor,
  takeCapacityReleaseTicket,
  touchSubscriptionCoreCodexBinding,
  wakeSubscriptionCoreCodexCapacityWaiters,
  withRlsContext,
  withSessionRlsActorContext,
  withSubscriptionCapacityWakeOutboxScope,
  withWorkspaceSubjectSessionActivityRls,
  writeSubscriptionSessionBinding,
  type Database,
  type DbClient,
  type SubscriptionCoreTurnIdentity,
} from "../src";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";
import { rawRows } from "../src/database";
import { encryptEnvironmentValue } from "../src/environment-crypto";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
const key = Buffer.alloc(32, 37);
const settings = { environmentsEncryptionKey: key.toString("base64") } as Settings;
const MODEL = "codex/gpt-5.5";
const TTL = 120_000;

beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("subscription-core-codex-waits-v1");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 6 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function idToken(planType: string): string {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: planType } }),
  ).toString("base64url");
  return `header.${payload}.signature`;
}

function encryptedTokens(label: string): string {
  return encryptEnvironmentValue(
    key,
    JSON.stringify({
      access_token: `access-${label}`,
      refresh_token: `refresh-${label}`,
      id_token: `id-${label}`,
    }),
  );
}

type Org = {
  accountId: string;
  ownerSubjectId: string;
  ownerMembershipId: string;
  personalWorkspaceId: string;
  sharedWorkspaceId: string;
};

async function organization(): Promise<Org> {
  const userId = `core-codex-waits-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Core Codex waits fixture",
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  // The organization's seeded settings row, which the fixture writes itself.
  await shared!.admin`
    delete from subscription_settings
    where account_id = ${accountId}::uuid and workspace_id is null`;
  const ownerSubjectId = `user:${userId}`;
  const [membership] = await shared!.admin<{ id: string; personal_workspace_id: string }[]>`
    select id::text as id, personal_workspace_id::text as personal_workspace_id
    from organization_memberships
    where account_id = ${accountId}::uuid and subject_id = ${ownerSubjectId}
      and status = 'active' and revoked_at is null limit 1`;
  const [sharedWorkspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${accountId}::uuid, 'Core Codex waits shared workspace') returning id::text as id`;
  await shared!.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${accountId}::uuid, ${sharedWorkspace!.id}::uuid, ${ownerSubjectId}, 'owner')`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${sharedWorkspace!.id}::uuid, ${accountId}::uuid)`;
  await shared!.admin`
    insert into subscription_settings (
      account_id, rotation, providers, cross_provider_failover, fallback_order,
      personal_connections_allowed, personal_fallback_allowed
    ) values (
      ${accountId}::uuid, ${shared!.admin.json({ codex: { mode: "spread" } })}::jsonb,
      '{}'::jsonb, false, '{}'::jsonb, true, true
    )`;
  await shared!.admin`
    insert into subscription_person_preferences (
      account_id, organization_membership_id, personal_fallback_opt_in
    ) values (${accountId}::uuid, ${membership!.id}::uuid, true)`;
  return {
    accountId,
    ownerSubjectId,
    ownerMembershipId: membership!.id,
    personalWorkspaceId: membership!.personal_workspace_id,
    sharedWorkspaceId: sharedWorkspace!.id,
  };
}

async function sharedConnection(
  org: Org,
  label: string,
  options: { managedBy?: string } = {},
): Promise<string> {
  // A workspace's own connection reaches only that workspace.
  const managed = options.managedBy ?? null;
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      allow_personal_workspaces, provider_account_id, plan_type, provider_state, expires_at,
      managed_by_workspace_id
    ) values (
      ${org.accountId}::uuid, 'codex', 'subscription', ${encryptedTokens(label)},
      'shared', ${managed ? "workspaces" : "organization"}, ${!managed},
      ${`chatgpt-${label}`}, 'pro',
      ${shared!.admin.json({ isFedramp: false })}::jsonb,
      ${new Date(Date.now() + 86_400_000).toISOString()}::timestamptz,
      ${managed}::uuid
    ) returning id::text as id`;
  if (managed)
    await shared!.admin`
      insert into subscription_connection_workspaces (account_id, connection_id, workspace_id)
      values (${org.accountId}::uuid, ${row!.id}::uuid, ${managed}::uuid)`;
  return row!.id;
}

async function personalConnection(
  org: Org,
  label: string,
  generation = 1,
  options: { provider?: "codex" | "claude"; status?: string } = {},
): Promise<string> {
  const connectionId = crypto.randomUUID();
  const authorityId = crypto.randomUUID();
  await shared!.admin`
    insert into organization_user_resource_authorities (
      id, account_id, organization_membership_id, resource_kind, resource_id, generation, status
    ) values (
      ${authorityId}::uuid, ${org.accountId}::uuid, ${org.ownerMembershipId}::uuid,
      'subscription_connection', ${connectionId}::uuid, ${generation}, 'active'
    )`;
  await shared!.admin`
    insert into subscription_connections (
      id, account_id, provider, credential_encrypted, ownership, scope_kind,
      owner_organization_membership_id, owner_subject_id, authority_id,
      authority_resource_kind, authority_generation, provider_account_id, provider_state,
      expires_at, status
    ) values (
      ${connectionId}::uuid, ${org.accountId}::uuid, ${options.provider ?? "codex"},
      ${encryptedTokens(label)},
      'personal', 'people', ${org.ownerMembershipId}::uuid, ${org.ownerSubjectId},
      ${authorityId}::uuid, 'subscription_connection', ${generation}, ${`chatgpt-${label}`},
      ${shared!.admin.json({ isFedramp: false })}::jsonb,
      ${new Date(Date.now() + 86_400_000).toISOString()}::timestamptz,
      ${options.status ?? "active"}
    )`;
  return connectionId;
}

async function exhaust(org: Org, connectionId: string, until: number | null): Promise<void> {
  await shared!.admin`
    insert into subscription_connection_quota (
      account_id, connection_id, quota, observed_refresh_generation, revision
    ) values (${org.accountId}::uuid, ${connectionId}::uuid, ${shared!.admin.json({
      windows: [],
      modelCooldowns: {},
      exhaustedUntil: until,
      exhaustedKind: until === null ? null : "quota",
      source: "refusal",
    })}::jsonb, 1, 1)
    on conflict (connection_id) do update set quota = excluded.quota,
      revision = subscription_connection_quota.revision + 1`;
}

type TurnFixture = {
  identity: SubscriptionCoreTurnIdentity;
  attemptId: string;
  executionGeneration: number;
  holderId: string;
};

async function ownedSession(
  org: Org,
  workspaceId: string,
  visibility?: "user_private" | "workspace_shared",
): Promise<string> {
  const session = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
    createSession(client!.db, {
      accountId: org.accountId,
      workspaceId,
      initialMessage: "core codex waits fixture",
      resources: [],
      metadata: {},
      model: MODEL,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      ...(visibility ? { visibility } : {}),
      subjectId: org.ownerSubjectId,
      createdBy: { kind: "subject" as const, subjectId: org.ownerSubjectId },
      createdByContext: {},
    }),
  );
  return session.id;
}

/** A claimed, running turn: the exact state the worker places from. */
async function runningTurn(
  org: Org,
  input: { workspaceId: string; sessionId?: string; service?: boolean },
): Promise<TurnFixture> {
  const sessionId = input.sessionId ?? (await ownedSession(org, input.workspaceId));
  // A service turn in the owner's session sees it as the owner's core
  // actor does (owner as effective human); its stored turn human is NULL.
  const actor = input.service
    ? { subjectId: "service:subscription-core", initiatingHumanSubjectId: org.ownerSubjectId }
    : { subjectId: org.ownerSubjectId };
  const turn = await withSessionRlsActorContext(actor, () =>
    enqueueSessionTurnForTest(client!.db, {
      accountId: org.accountId,
      workspaceId: input.workspaceId,
      sessionId,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: `session-${sessionId}`,
      source: "user",
      prompt: "core codex waits fixture",
      resources: [],
      tools: [],
      model: MODEL,
      reasoningEffort: "medium",
      sandboxBackend: "none",
      metadata: {},
      initiator: input.service
        ? { kind: "service", subjectId: "service:subscription-core" }
        : { kind: "subject", subjectId: org.ownerSubjectId },
    }),
  );
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client!.db, input.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  expect(claimed.turn.id).toBe(turn.id);
  const identity = await readSubscriptionCoreTurnIdentity(client!.db, {
    accountId: org.accountId,
    workspaceId: input.workspaceId,
    sessionId,
    turnId: turn.id,
  });
  if (!identity) throw new Error("accepted turn identity was not readable");
  return {
    identity,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    holderId: `codex-turn:${sessionId}:${turn.id}:${attemptId}`,
  };
}

function place(turn: TurnFixture) {
  return placeSubscriptionCoreCodexTurn(client!.db, {
    identity: turn.identity,
    attemptId: turn.attemptId,
    executionGeneration: turn.executionGeneration,
    holderId: turn.holderId,
    productModelId: MODEL,
    reasoningLevel: "medium",
    leaseTtlMs: TTL,
  });
}

function evaluate(turn: TurnFixture) {
  return evaluateSubscriptionCoreCodexPlacement(client!.db, {
    identity: turn.identity,
    productModelId: MODEL,
    reasoningLevel: "medium",
  });
}

function leaseOf(turn: TurnFixture, connectionId: string) {
  return { connectionId, holderId: turn.holderId, generation: turn.executionGeneration };
}

async function arm(turn: TurnFixture, earliestResetAt: Date | null) {
  return await armSubscriptionCoreCodexCapacityWait(client!.db, {
    accountId: turn.identity.accountId,
    workspaceId: turn.identity.workspaceId,
    sessionId: turn.identity.sessionId,
    turnId: turn.identity.turnId,
    attemptId: turn.attemptId,
    waitReason: "no_eligible_capacity",
    earliestResetAt,
    failurePayload: { code: "subscription_capacity_unavailable" },
  });
}

async function rowState(turn: TurnFixture) {
  const [row] = await shared!.admin<
    {
      session_status: string;
      active_turn_id: string | null;
      turn_status: string;
      active_attempt_id: string | null;
      recovery: { resumeGeneration: number | null; falseResumptions: number } | null;
    }[]
  >`
    select session.status as session_status, session.active_turn_id::text as active_turn_id,
      turn.status as turn_status, turn.active_attempt_id::text as active_attempt_id,
      turn.metadata->'codexCapacityRecoveryV1' as recovery
    from sessions session join session_turns turn on turn.session_id = session.id
    where session.id = ${turn.identity.sessionId}::uuid and turn.id = ${turn.identity.turnId}::uuid`;
  return row!;
}

async function waiterRows(
  turn: TurnFixture,
): Promise<
  Array<{ waiter_id: string; generation: string; wake_revision: string; observed: string }>
> {
  const rows = await shared!.admin<
    { waiter_id: string; generation: string; wake_revision: string; observed: string }[]
  >`
    select waiter_id::text as waiter_id, generation::text as generation,
      wake_revision::text as wake_revision, observed_wake_revision::text as observed
    from subscription_capacity_waiters
    where session_id = ${turn.identity.sessionId}::uuid`;
  return rows.map((row) => ({ ...row }));
}

describe.skipIf(!realDb)("Codex chat waits, wakes and health on the shared core", () => {
  test("a chat pinned to an exhausted account names it, tells its person once, and continues once switched back to automatic", async () => {
    const org = await organization();
    const pinned = await sharedConnection(org, "pinned-out");
    const other = await sharedConnection(org, "pinned-other");
    await shared!
      .admin`update subscription_connections set label = 'Team Max' where id = ${pinned}::uuid`;
    const resetAt = Date.now() + 4 * 86_400_000;
    await exhaust(org, pinned, resetAt);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const choose = (connectionId: string | null) =>
      chooseSubscriptionCoreSessionAccount(client!.db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: turn.identity.sessionId,
        subjectId: org.ownerSubjectId,
        provider: "codex",
        connectionId,
      });
    // The person pins the chat to the account that is out of capacity.
    expect(await choose(pinned)).toMatchObject({ outcome: "changed", appliedTo: "next_turn" });

    // The pin is honoured: the other account has room, but the turn waits.
    const waitAccount = { label: "“Team Max”", personal: false };
    const placed = await place(turn);
    expect(placed).toMatchObject({
      kind: "wait",
      reason: "pinned_account_unavailable",
      explicitConnectionId: pinned,
      waitAccount,
    });
    if (placed.kind !== "wait") throw new Error("expected wait");
    expect(placed.earliestResetAt?.getTime()).toBe(resetAt);
    expect(await evaluate(turn)).toMatchObject({
      kind: "wait",
      reason: "pinned_account_unavailable",
      waitAccount,
    });

    const armed = await armSubscriptionCoreCodexCapacityWait(client!.db, {
      ...turn.identity,
      attemptId: turn.attemptId,
      waitReason: placed.reason,
      earliestResetAt: placed.earliestResetAt,
      waitAccount,
      failurePayload: {
        code: "subscription_capacity_unavailable",
        waitReason: placed.reason,
      },
    });
    if (armed.action !== "waiting") throw new Error("expected a parked turn");
    const waiting = armed.events.find((event) => event.type === "codex.capacity.waiting");
    expect(waiting?.payload).toMatchObject({
      waitReason: "pinned_account_unavailable",
      actionRequired: false,
      earliestResetAt: new Date(resetAt).toISOString(),
      error:
        "This chat is pinned to the Codex account “Team Max”, which has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice.",
    });
    const notices = armed.events.filter((event) => event.type === "session.notification.posted");
    expect(notices).toHaveLength(1);
    const reset = `${new Date(resetAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    expect(notices[0]!.payload).toMatchObject({
      key: `capacity-wait:${turn.identity.turnId}`,
      title: "Chat waiting for its pinned Codex account",
      body: `This chat is pinned to the Codex account “Team Max”, which has no capacity until about ${reset}. It continues by itself then, or sooner on another account once the chat is switched back to automatic account choice.`,
    });
    expect(JSON.stringify(notices[0]!.payload)).not.toContain("model");

    // A later check that finds the same wait tells nobody again.
    const recheck = await evaluate(turn);
    if (recheck.kind !== "wait") throw new Error("expected wait");
    const unchanged = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: { ...recheck, waitReason: recheck.reason },
    });
    expect(unchanged).toMatchObject({ action: "waiting", events: [] });

    // Switching the chat back to automatic applies to the waiting turn, which
    // the other account then serves.
    expect(await choose(null)).toMatchObject({ outcome: "changed", appliedTo: "waiting_turn" });
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId: other });
    const current = await getSubscriptionCoreCapacityWaitForSession(
      client!.db,
      org.sharedWorkspaceId,
      turn.identity.sessionId,
    );
    if (!current) throw new Error("expected the waiter");
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: current.waiterId,
      generation: current.generation,
      evaluatedWakeRevision: current.wakeRevision,
      evaluation: { kind: "run" },
    });
    expect(resumed.action).toBe("resumed");
    expect(resumed.events.map((event) => event.type)).toContain("session.notification.withdrawn");
    expect(await rowState(turn)).toMatchObject({
      session_status: "recovering",
      turn_status: "recovering",
    });
  });

  test("a disabled explicit pin needs action and an existing waiter publishes its changed reason once", async () => {
    const org = await organization();
    const pinned = await sharedConnection(org, "disabled-pin");
    await sharedConnection(org, "available-other");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    await withSessionRlsActorContext(subscriptionCoreTurnActor(turn.identity), () =>
      withRlsContext(
        client!.db,
        { accountId: org.accountId, workspaceId: org.sharedWorkspaceId },
        (db) =>
          writeSubscriptionSessionBinding(db, {
            accountId: org.accountId,
            workspaceId: org.sharedWorkspaceId,
            sessionId: turn.identity.sessionId,
            provider: "codex",
            connectionId: pinned,
            modelId: MODEL,
            choice: "explicit",
            onlyThisModel: false,
            lastModelCallAt: null,
            lastSwitchReason: "explicit_choice",
          }),
      ),
    );
    await shared!
      .admin`update subscription_connections set allocator_enabled=false where id=${pinned}::uuid`;
    expect(await place(turn)).toMatchObject({
      kind: "wait",
      reason: "pinned_account_disabled",
      explicitConnectionId: pinned,
      earliestResetAt: null,
    });
    // A waiter written before the clearer classification is already parked.
    const armed = await armSubscriptionCoreCodexCapacityWait(client!.db, {
      ...turn.identity,
      attemptId: turn.attemptId,
      waitReason: "pinned_account_unavailable",
      earliestResetAt: null,
      failurePayload: {
        code: "subscription_capacity_unavailable",
        waitReason: "pinned_account_unavailable",
      },
    });
    if (armed.action !== "waiting") throw new Error("Expected waiter");
    const input = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: {
        kind: "wait" as const,
        waitReason: "pinned_account_disabled",
        earliestResetAt: null,
        healthRetryAt: null,
      },
    };
    const updated = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, input);
    expect(updated).toMatchObject({
      action: "waiting",
      waiter: { waitReason: "pinned_account_disabled" },
    });
    // The timeline's waiting event, and the person's open notification updated
    // in place: it no longer says the account is merely out of capacity.
    expect(updated.events.map((event) => event.type)).toEqual([
      "codex.capacity.waiting",
      "session.notification.posted",
    ]);
    expect(updated.events[0]!.payload).toMatchObject({
      waitReason: "pinned_account_disabled",
      actionRequired: true,
    });
    expect(updated.events[0]!.payload).toHaveProperty(
      "error",
      expect.stringContaining("turned off"),
    );
    expect(updated.events[1]!.payload).toMatchObject({
      replaced: true,
      body: expect.stringContaining("turned off"),
    });
    expect((await reconcileSubscriptionCoreCodexCapacityWait(client!.db, input)).events).toEqual(
      [],
    );
    expect(await rowState(turn)).toMatchObject({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });
    // Time and the other healthy account cannot replace the person's pin.
    expect(await evaluate(turn)).toMatchObject({ kind: "wait", reason: "pinned_account_disabled" });
    await shared!
      .admin`update subscription_connections set allocator_enabled=true where id=${pinned}::uuid`;
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId: pinned });
  });

  test("runs as the non-superuser, non-bypass application role", async () => {
    const [role] = await rawRows<{ currentUser: string; superuser: boolean; bypassRls: boolean }>(
      client!.db,
      sql`select current_user as "currentUser", rolsuper as superuser,
          rolbypassrls as "bypassRls"
        from pg_catalog.pg_roles where rolname = current_user`,
    );
    expect(role).toEqual({ currentUser: "opengeni_app", superuser: false, bypassRls: false });
  });

  test("a placement wait parks the turn on the core waiter and resumes it when capacity returns", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "parked");
    const resetAt = Date.now() + 3_600_000;
    await exhaust(org, connectionId, resetAt);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: new Date(resetAt),
    });

    const armedAt = Date.now();
    const armed = await arm(turn, new Date(resetAt));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    // OpenAI can reset a limit early, so the waiter rechecks on the bounded
    // backoff (its first check a minute out) rather than at the stored reset.
    expect(armed.waiter).toMatchObject({
      blockedTurnId: turn.identity.turnId,
      blockedTurnGeneration: turn.executionGeneration,
      generation: 1,
      wakeRevision: 1,
      observedWakeRevision: 1,
      waitReason: "no_eligible_capacity",
      resetKind: "bounded_refresh",
      earliestResetAt: new Date(resetAt),
    });
    expect(armed.waiter.nextCheckAt.getTime()).toBeGreaterThanOrEqual(armedAt + 60_000);
    expect(armed.waiter.nextCheckAt.getTime()).toBeLessThan(resetAt);
    // An hour-long wait is long, so this top-level chat's person is told at once.
    expect(armed.events.map((event) => event.type)).toEqual([
      "codex.capacity.waiting",
      "session.status.changed",
      "session.notification.posted",
    ]);
    expect(armed.events[0]!.payload).toMatchObject({
      code: "subscription_capacity_unavailable",
      recovery: "codex_capacity",
      waiterId: armed.waiter.waiterId,
      generation: 1,
    });
    expect(await rowState(turn)).toMatchObject({
      session_status: "waiting_capacity",
      active_turn_id: turn.identity.turnId,
      turn_status: "waiting_capacity",
      active_attempt_id: null,
    });
    // Re-arming the same attempt is an idempotent no-op.
    expect(await arm(turn, new Date(resetAt))).toMatchObject({ action: "waiting", events: [] });

    // The workflow peek and the activity lookup see it in the legacy shape.
    const ref = subscriptionCoreCodexCapacityWaitRef(armed.waiter);
    expect(ref).toEqual({
      waiterId: armed.waiter.waiterId,
      generation: 1,
      nextCheckAt: armed.waiter.nextCheckAt.toISOString(),
      wakeRevision: 1,
    });
    expect(
      await peekSessionWork(client!.db, org.sharedWorkspaceId, turn.identity.sessionId),
    ).toEqual({ kind: "capacity-wait", ref });
    expect(
      await getSubscriptionCoreCapacityWaitForSession(
        client!.db,
        org.sharedWorkspaceId,
        turn.identity.sessionId,
      ),
    ).toMatchObject({ waiterId: armed.waiter.waiterId });

    // Still exhausted: waiting, acknowledging the evaluated revision.
    expect(await evaluate(turn)).toMatchObject({ kind: "wait", reason: "no_eligible_capacity" });
    const reconcileInput = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: 1,
      evaluatedWakeRevision: 1,
    };
    const waiting = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      ...reconcileInput,
      evaluation: {
        kind: "wait",
        waitReason: "no_eligible_capacity",
        earliestResetAt: new Date(resetAt),
        healthRetryAt: null,
      },
    });
    // An unchanged wait backs the next recheck off.
    expect(waiting).toMatchObject({
      action: "waiting",
      waiter: { refreshAttempt: 1, resetKind: "bounded_refresh" },
    });

    // Capacity returns: the exact blocked turn becomes recovering, the waiter goes.
    await exhaust(org, connectionId, null);
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId });
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      ...reconcileInput,
      evaluation: { kind: "run" },
    });
    expect(resumed.action).toBe("resumed");
    expect(resumed.events.map((event) => event.type)).toEqual([
      "codex.capacity.resumed",
      "session.status.changed",
      "session.notification.withdrawn",
    ]);
    expect(await waiterRows(turn)).toEqual([]);
    expect(await rowState(turn)).toMatchObject({
      session_status: "recovering",
      turn_status: "recovering",
      recovery: { resumeGeneration: turn.executionGeneration + 1, falseResumptions: 0 },
    });
    // A duplicate timer or signal for the resumed waiter does nothing.
    expect(
      await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
        ...reconcileInput,
        evaluation: { kind: "run" },
      }),
    ).toEqual({ action: "stale", events: [] });
  });

  test("capacity coming back releases a parked turn only once its pool's line admits it", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "paced");
    const resetAt = Date.now() + 3_600_000;
    await exhaust(org, connectionId, resetAt);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const armed = await arm(turn, new Date(resetAt));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    await exhaust(org, connectionId, null);
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId });

    // The pool's other waiters found capacity first: this turn is behind them.
    const line = subscriptionCapacityLine("codex", org.accountId);
    for (let i = 0; i < 20; i += 1) await takeCapacityReleaseTicket(client!.db, { line });
    const taken = await takeCapacityReleaseTicket(client!.db, { line });
    expect(taken).toMatchObject({ ticket: 21, admitted: false });
    const reconcileInput = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: 1,
      evaluatedWakeRevision: 1,
      evaluation: { kind: "run" } as const,
    };
    const before = Date.now();
    const held = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      ...reconcileInput,
      release: { line, ticket: taken.ticket, admitted: false, admitAtMs: taken.admitAtMs },
    });
    // Still waiting, silently: nothing the person was told changed.
    expect(held).toMatchObject({ action: "waiting", events: [] });
    if (held.action !== "waiting") throw new Error("expected waiting");
    // It checks again when the line admits it, with no backoff added.
    expect(held.waiter.nextCheckAt.getTime()).toBe(taken.admitAtMs);
    expect(held.waiter.nextCheckAt.getTime()).toBeLessThan(before + 5 * 60_000);
    expect(held.waiter.refreshAttempt).toBe(armed.waiter.refreshAttempt);
    expect(await rowState(turn)).toMatchObject({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });
    // Its ticket is on the turn, so its next check is one cheap read.
    const ticketQuery = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      turnId: turn.identity.turnId,
      executionGeneration: turn.executionGeneration,
      line,
    };
    expect(await readSubscriptionCapacityReleaseState(client!.db, ticketQuery)).toMatchObject({
      ticket: { line, ticket: 21, admitted: false },
      retryHeldUntilMs: null,
    });
    // Another generation's or another pool's ticket is not this wait's.
    expect(
      await readSubscriptionCapacityReleaseState(client!.db, {
        ...ticketQuery,
        executionGeneration: turn.executionGeneration + 1,
      }),
    ).toBeNull();
    expect(
      await readSubscriptionCapacityReleaseState(client!.db, {
        ...ticketQuery,
        line: subscriptionCapacityLine("claude", org.accountId),
      }),
    ).toMatchObject({ ticket: null });

    // The line reaches it, but the pool ran dry again: the ticket is spent,
    // so the next time capacity returns the turn takes a new place instead
    // of passing an old, long-admitted ticket with everyone else.
    await shared!.admin`update capacity_release_lines
      set admitted_through = issued_through, advance_from = now() - interval '1 day',
        revision = revision + 1
      where line = ${line}`;
    const reached = await readSubscriptionCapacityReleaseState(client!.db, ticketQuery);
    expect(reached?.ticket).toMatchObject({ ticket: 21, admitted: true });
    const dry = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      ...reconcileInput,
      evaluatedWakeRevision: held.waiter.wakeRevision,
      evaluation: {
        kind: "wait",
        waitReason: held.waiter.waitReason,
        earliestResetAt: new Date(resetAt),
        healthRetryAt: null,
      },
    });
    expect(dry.action).toBe("waiting");
    expect(await readSubscriptionCapacityReleaseState(client!.db, ticketQuery)).toMatchObject({
      ticket: null,
    });

    // Capacity returns again: a new ticket on the idle line, and the turn
    // resumes carrying it into the attempt its release starts.
    const again = await takeCapacityReleaseTicket(client!.db, { line });
    expect(again).toMatchObject({ ticket: 22, admitted: true });
    const admitted = {
      line,
      ticket: again.ticket,
      admitted: again.admitted,
      admitAtMs: again.admitAtMs,
    };
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      ...reconcileInput,
      evaluatedWakeRevision: held.waiter.wakeRevision,
      release: admitted,
    });
    expect(resumed.action).toBe("resumed");
    expect(await rowState(turn)).toMatchObject({
      session_status: "recovering",
      turn_status: "recovering",
    });
    const [metadata] = await shared!.admin<{ metadata: Record<string, unknown> }[]>`
      select metadata from session_turns where id = ${turn.identity.turnId}::uuid`;
    expect(subscriptionCapacityReleaseFromMetadata(metadata!.metadata)).toEqual({
      version: 1,
      line,
      ticket: 22,
      executionGeneration: turn.executionGeneration,
    });
  });

  test("a parked turn paused while it holds a place in its pool's line gives the place up", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "paced-paused");
    const resetAt = Date.now() + 3_600_000;
    await exhaust(org, connectionId, resetAt);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const armed = await arm(turn, new Date(resetAt));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    const line = subscriptionCapacityLine("codex", org.accountId);
    for (let i = 0; i < 5; i += 1) await takeCapacityReleaseTicket(client!.db, { line });
    const taken = await takeCapacityReleaseTicket(client!.db, { line });
    expect(taken.admitted).toBe(false);
    const reconcileInput = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: 1,
      evaluatedWakeRevision: 1,
      evaluation: { kind: "run" } as const,
      release: { line, ticket: taken.ticket, admitted: false, admitAtMs: taken.admitAtMs },
    };
    expect(
      (await reconcileSubscriptionCoreCodexCapacityWait(client!.db, reconcileInput)).action,
    ).toBe("waiting");
    const ticketQuery = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      turnId: turn.identity.turnId,
      executionGeneration: turn.executionGeneration,
      line,
    };
    expect(await readSubscriptionCapacityReleaseState(client!.db, ticketQuery)).toMatchObject({
      ticket: { ticket: taken.ticket },
    });
    // The waiter's own lookup knows its turn holds a ticket for this wait,
    // and not one an earlier release of the same turn left behind.
    const lookup = async () =>
      (
        await getSubscriptionCoreCodexCapacityWaitById(client!.db, {
          workspaceId: org.sharedWorkspaceId,
          sessionId: turn.identity.sessionId,
          waiterId: armed.waiter.waiterId,
        })
      )?.blockedTurnHoldsReleaseTicket;
    expect(await lookup()).toBe(true);
    await shared!.admin`update session_turns set metadata = jsonb_set(metadata,
        '{subscriptionCapacityReleaseV1,executionGeneration}',
        to_jsonb(${turn.executionGeneration - 1}::int))
      where id = ${turn.identity.turnId}::uuid`;
    expect(await lookup()).toBe(false);
    await shared!.admin`update session_turns set metadata = jsonb_set(metadata,
        '{subscriptionCapacityReleaseV1,executionGeneration}',
        to_jsonb(${turn.executionGeneration}::int))
      where id = ${turn.identity.turnId}::uuid`;
    expect(await lookup()).toBe(true);
    // A pause that lands while the waiter is being checked: the line moves
    // on without the turn, so it must not keep a ticket that would let it
    // skip the line when it resumes.
    await shared!.admin`update sessions set direct_control_state = 'paused',
        control_version = control_version + 1, direct_pause_revision = control_version + 1
      where id = ${turn.identity.sessionId}::uuid`;
    expect(
      (await reconcileSubscriptionCoreCodexCapacityWait(client!.db, reconcileInput)).action,
    ).toBe("paused");
    expect(await readSubscriptionCapacityReleaseState(client!.db, ticketQuery)).toMatchObject({
      ticket: null,
    });
    expect(await lookup()).toBe(false);
    expect(await rowState(turn)).toMatchObject({ turn_status: "waiting_capacity" });
  });

  test("a parked turn counts as waiting for capacity by provider until it resumes; the queued-turn split never sees it", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "capacity-gauge");
    const resetAt = Date.now() + 3_600_000;
    await exhaust(org, connectionId, resetAt);
    // Other tests in this file leave turns parked, so compare with before.
    const before = await summarizeCapacityWaitingTurns(client!.db);
    const queuedBefore = await summarizeQueuedTurnsByHold(client!.db);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const armed = await arm(turn, new Date(resetAt));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    expect(await rowState(turn)).toMatchObject({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });

    // The parked turn is its session's active turn, not a queued prompt: the
    // queued-turn hold split (opengeni_turns_queued_by_hold) is unchanged.
    const queuedParked = await summarizeQueuedTurnsByHold(client!.db);
    expect(queuedParked.waiting_capacity.count).toBe(queuedBefore.waiting_capacity.count);
    // The capacity summary counts it under the provider it waits on.
    const parked = await summarizeCapacityWaitingTurns(client!.db);
    expect(parked.codex.count).toBe(before.codex.count + 1);
    expect(parked.claude.count).toBe(before.claude.count);
    expect(parked.xai.count).toBe(before.xai.count);

    // Its age runs from the close of the attempt that parked it.
    const [attempt] = await shared!.admin<{ closed_at: Date; outcome: string }[]>`
      select closed_at, outcome from session_turn_attempts
      where id = ${turn.attemptId}::uuid`;
    expect(attempt!.outcome).toBe("waiting_capacity");
    await shared!.admin`update session_turn_attempts
      set closed_at = now() - interval '2 hours'
      where id = ${turn.attemptId}::uuid`;
    const aged = await summarizeCapacityWaitingTurns(client!.db);
    expect(aged.codex.oldestAgeSeconds).toBeGreaterThanOrEqual(7_200);
    expect(aged.codex.oldestAgeSeconds).toBeLessThan(7_200 + 600);

    // Capacity returns: the turn resumes, stops counting, and the reconcile
    // reports when it parked (the worker logs the wait's length from it).
    await exhaust(org, connectionId, null);
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: { kind: "run" },
    });
    if (resumed.action !== "resumed") throw new Error(`reconcile returned ${resumed.action}`);
    expect(Date.now() - resumed.parkedAt!.getTime()).toBeGreaterThanOrEqual(7_200_000);
    const after = await summarizeCapacityWaitingTurns(client!.db);
    expect(after.codex.count).toBe(before.codex.count);

    // A waiter row a transition left behind is not a wait.
    const orphaned = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    await exhaust(org, connectionId, resetAt);
    if ((await arm(orphaned, new Date(resetAt))).action !== "waiting")
      throw new Error("arm failed");
    expect((await summarizeCapacityWaitingTurns(client!.db)).codex.count).toBe(
      before.codex.count + 1,
    );
    await shared!.admin`update session_turns set status = 'superseded', finished_at = now()
      where id = ${orphaned.identity.turnId}::uuid`;
    await shared!.admin`update sessions set status = 'idle', active_turn_id = null
      where id = ${orphaned.identity.sessionId}::uuid`;
    expect(await waiterRows(orphaned)).toHaveLength(1);
    expect((await summarizeCapacityWaitingTurns(client!.db)).codex.count).toBe(before.codex.count);
  });

  test("the person's notification is restated in place when its reset passes or a later limit binds, never for an earlier one", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "restated");
    // A short-window reset an hour out: the wait is announced with it.
    const shortReset = Date.now() + 3_600_000;
    await exhaust(org, connectionId, shortReset);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const armed = await arm(turn, new Date(shortReset));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    const announced = armed.events.find((event) => event.type === "session.notification.posted");
    expect(announced!.payload).toMatchObject({
      key: `capacity-wait:${turn.identity.turnId}`,
      replaced: false,
    });
    const marker = async () => {
      const [row] = await shared!.admin<{ notice: Record<string, unknown> }[]>`
        select metadata->'capacityWaitNoticeV1' as notice from session_turns
        where id = ${turn.identity.turnId}::uuid`;
      return row!.notice;
    };
    expect(await marker()).toEqual({
      key: `capacity-wait:${turn.identity.turnId}`,
      resetsAt: new Date(shortReset).toISOString(),
      shownReason: "no_eligible_capacity",
      shownResetsAt: new Date(shortReset).toISOString(),
    });
    const reconcile = (earliestResetAt: Date | null) =>
      reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: turn.identity.sessionId,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: {
          kind: "wait" as const,
          waitReason: "no_eligible_capacity",
          earliestResetAt,
          healthRetryAt: null,
        },
      });

    // The check finds the weekly limit binding days later: the timeline gets
    // a waiting event naming it, and the same notification now names it,
    // silently (replaced).
    const weeklyReset = new Date(Date.now() + 5 * 86_400_000);
    const restated = await reconcile(weeklyReset);
    expect(restated.action).toBe("waiting");
    expect(restated.events.map((event) => event.type)).toEqual([
      "codex.capacity.waiting",
      "session.notification.posted",
    ]);
    expect(restated.events[0]!.payload).toMatchObject({
      earliestResetAt: weeklyReset.toISOString(),
      waiterId: armed.waiter.waiterId,
    });
    const weeklyText = `${weeklyReset.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    expect(restated.events[1]!.payload).toMatchObject({
      key: `capacity-wait:${turn.identity.turnId}`,
      replaced: true,
      body: expect.stringContaining(weeklyText),
    });
    expect(await marker()).toMatchObject({ resetsAt: weeklyReset.toISOString() });
    // Unchanged, or expected back sooner than it says: nothing more is posted.
    expect((await reconcile(weeklyReset)).events).toEqual([]);
    expect((await reconcile(new Date(weeklyReset.getTime() - 86_400_000))).events).toEqual([]);

    // The time the notification named passes without capacity: the next
    // check restates the reset that now holds, never leaving a past promise.
    const passed = new Date(Date.now() - 60_000).toISOString();
    await shared!.admin`
      update session_turns
      set metadata = jsonb_set(
        jsonb_set(metadata, '{capacityWaitNoticeV1,resetsAt}', to_jsonb(${passed}::text)),
        '{capacityWaitNoticeV1,shownResetsAt}', to_jsonb(${passed}::text))
      where id = ${turn.identity.turnId}::uuid`;
    const afterPass = await reconcile(weeklyReset);
    expect(afterPass.events.map((event) => event.type)).toEqual([
      "codex.capacity.waiting",
      "session.notification.posted",
    ]);
    expect(afterPass.events[1]!.payload).toMatchObject({
      replaced: true,
      body: expect.stringContaining(weeklyText),
    });
    // A check that finds no reset while the one shown still lies ahead
    // changes nothing, for the person as for agents: an account's reset is
    // named only while its model list offers the turn's model, so a list's
    // expiry and re-read can hide and show it between checks.
    for (let check = 0; check < 3; check++) {
      expect((await reconcile(null)).events).toEqual([]);
      expect((await reconcile(weeklyReset)).events).toEqual([]);
    }
    expect(await marker()).toMatchObject({
      resetsAt: weeklyReset.toISOString(),
      shownResetsAt: weeklyReset.toISOString(),
    });
    // Once that reset passes without capacity and none is known, both hear
    // it once: the message is answered when there is room, with no time.
    await shared!.admin`
      update session_turns
      set metadata = jsonb_set(
        jsonb_set(metadata, '{capacityWaitNoticeV1,resetsAt}', to_jsonb(${passed}::text)),
        '{capacityWaitNoticeV1,shownResetsAt}', to_jsonb(${passed}::text))
      where id = ${turn.identity.turnId}::uuid`;
    const unknown = await reconcile(null);
    expect(unknown.events.map((event) => event.type)).toEqual([
      "codex.capacity.waiting",
      "session.notification.posted",
    ]);
    expect(unknown.events[1]!.payload).toMatchObject({
      body: expect.stringContaining(
        "No Codex subscription can serve this turn right now. Your message will be answered as soon as one has room.",
      ),
    });
    expect(String((unknown.events[1]!.payload as { body?: unknown }).body)).not.toMatch(
      /\d{4}-\d{2}-\d{2}|expected/,
    );
    expect(await marker()).toMatchObject({ resetsAt: null, shownResetsAt: null });
    expect((await reconcile(null)).events).toEqual([]);
    expect(await rowState(turn)).toMatchObject({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });
    // The wait's end still withdraws the one notification by its key.
    await exhaust(org, connectionId, null);
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: { kind: "run" },
    });
    expect(resumed.action).toBe("resumed");
    expect(resumed.events.at(-1)).toMatchObject({
      type: "session.notification.withdrawn",
      payload: { key: `capacity-wait:${turn.identity.turnId}` },
    });
  });

  test("a wait only a person can end tells its person once; the notification changes only when what it says does", async () => {
    const org = await organization();
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const noticeKey = `capacity-wait:${turn.identity.turnId}`;
    const minutes = (count: number) => new Date(Date.now() + count * 60_000);
    // The model is not allowed here; the only time anything names is when
    // an account's quarantine or model list is looked at again.
    const armed = await armSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: turn.identity.accountId,
      workspaceId: turn.identity.workspaceId,
      sessionId: turn.identity.sessionId,
      turnId: turn.identity.turnId,
      attemptId: turn.attemptId,
      waitReason: "model_not_allowed",
      earliestResetAt: null,
      healthRetryAt: minutes(2),
      failurePayload: { code: "subscription_capacity_unavailable" },
    });
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    const announced = armed.events.find((event) => event.type === "session.notification.posted");
    expect(announced!.payload).toMatchObject({
      key: noticeKey,
      title: "Chat's model isn't allowed here",
      body: "This model is not allowed for the Codex subscriptions available here. This turn continues if that changes. To continue, switch the chat to another model, or ask a workspace admin to allow this model here; its waiting turn continues on the model it can use.",
    });
    const inbox = async () => {
      const [row] = await shared!.admin<{ content_version: number; title: string; body: string }[]>`
        select content_version, title, body from opengeni_private.inbox_items
        where session_id = ${turn.identity.sessionId}::uuid and source_key = ${noticeKey}`;
      return row!;
    };
    expect(await inbox()).toMatchObject({ content_version: 1 });
    const reconcile = (
      waitReason: string,
      earliestResetAt: Date | null,
      healthRetryAt: Date | null,
    ) =>
      reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: turn.identity.sessionId,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: { kind: "wait" as const, waitReason, earliestResetAt, healthRetryAt },
      });
    const posted = <Event extends { type: string }>(events: Event[]) =>
      events.filter((event) => event.type === "session.notification.posted");
    // Check after check, the recheck time moves later: neither the person's
    // notification nor the timeline hears of it.
    for (let check = 1; check <= 6; check += 1) {
      const result = await reconcile("model_not_allowed", null, minutes(2 + 2 * check));
      expect(result.action).toBe("waiting");
      expect(result.events).toEqual([]);
    }
    expect(await inbox()).toMatchObject({ content_version: 1 });

    // The reason changes to a busy pool with a real reset: updated once,
    // naming that reset; a moving recheck time still changes nothing.
    const reset = minutes(120);
    const busy = await reconcile("no_eligible_capacity", reset, minutes(20));
    expect(posted(busy.events).map((event) => event.payload)).toEqual([
      expect.objectContaining({
        key: noticeKey,
        replaced: true,
        title: "Chat waiting for Codex capacity",
        body: expect.stringContaining(
          `expected around ${reset.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        ),
      }),
    ]);
    expect(posted((await reconcile("no_eligible_capacity", reset, minutes(24))).events)).toEqual(
      [],
    );
    expect(await inbox()).toMatchObject({ content_version: 2 });
    // A later real reset is a change.
    const later = minutes(180);
    expect(
      posted((await reconcile("no_eligible_capacity", later, minutes(26))).events),
    ).toHaveLength(1);
    expect(await inbox()).toMatchObject({ content_version: 3 });

    // A notification written before it recorded what it shows (one that
    // named a recheck time) is updated once, then left alone.
    await shared!.admin`
      update session_turns
      set metadata = jsonb_set(metadata, '{capacityWaitNoticeV1}',
        ${shared!.admin.json({ key: noticeKey, resetsAt: minutes(30).toISOString() })}::jsonb)
      where id = ${turn.identity.turnId}::uuid`;
    expect(posted((await reconcile("model_not_allowed", null, minutes(32))).events)).toHaveLength(
      1,
    );
    expect(posted((await reconcile("model_not_allowed", null, minutes(34))).events)).toEqual([]);
    const settled = await inbox();
    expect(settled.content_version).toBe(4);
    expect(settled.body).not.toMatch(/\d{4}-\d{2}-\d{2}|[Ee]xpected/);
  });

  test("a Free plan refusal, a lost sign-in, and a real rate limit name different wait causes", async () => {
    const org = await organization();
    const free = await sharedConnection(org, "free");
    await shared!
      .admin`update subscription_connections set plan_type = 'free' where id = ${free}::uuid`;
    const probe = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    // Missing quota is not evidence by itself. The normal allocator can still probe it.
    expect(await place(probe)).toMatchObject({ kind: "run", connectionId: free });
    expect(
      await recordSubscriptionCoreCodexModelCooldown(
        client!.db,
        probe.identity,
        leaseOf(probe, free),
        {
          modelId: MODEL,
          until: new Date(Date.now() + 86_400_000),
          refreshGeneration: 1,
          cause: "entitlement",
        },
      ),
    ).toBe(true);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const plan = {
      kind: "wait",
      reason: "codex_plan_no_capacity",
      earliestResetAt: null,
      planRefusedModelId: MODEL,
    };
    expect(await place(turn)).toMatchObject(plan);
    expect(await evaluate(turn)).toMatchObject(plan);

    const paid = await sharedConnection(org, "paid");
    await shared!
      .admin`update subscription_connections set status = 'needs_relogin', label = 'Primary'
      where id = ${paid}::uuid`;
    const login = {
      kind: "wait",
      reason: "codex_relogin_required",
      earliestResetAt: null,
      waitAccount: { label: "“Primary”", personal: false },
    };
    expect(await place(turn)).toMatchObject(login);
    expect(await evaluate(turn)).toMatchObject(login);
    const armed = await arm(turn, null);
    if (armed.action !== "waiting") throw new Error("expected a parked turn");
    const reconcile = async () => {
      const evaluation = await evaluate(turn);
      if (evaluation.kind !== "wait") throw new Error(`expected wait, got ${evaluation.kind}`);
      return reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
        accountId: org.accountId,
        workspaceId: turn.identity.workspaceId,
        sessionId: turn.identity.sessionId,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: armed.waiter.wakeRevision,
        evaluation: { ...evaluation, waitReason: evaluation.reason },
      });
    };
    const relogin = await reconcile();
    expect(relogin.events[0]).toMatchObject({
      type: "codex.capacity.waiting",
      payload: {
        waitReason: login.reason,
        actionRequired: true,
        error: expect.stringContaining("An admin must reconnect it"),
      },
    });
    expect(relogin.events[1]).toMatchObject({
      type: "session.notification.posted",
      payload: {
        replaced: true,
        body: expect.stringContaining("account “Primary” needs a new sign-in"),
      },
    });
    expect((await reconcile()).events).toEqual([]);

    const reset = new Date(Date.now() + 3_600_000);
    await shared!
      .admin`update subscription_connections set status = 'active' where id = ${paid}::uuid`;
    await exhaust(org, paid, reset.getTime());
    await shared!.admin`update subscription_connection_quota
      set quota = quota || '{"exhaustedKind":"rate_limit"}'::jsonb where connection_id = ${paid}::uuid`;
    expect(await evaluate(turn)).toMatchObject({
      kind: "wait",
      reason: "codex_rate_limited",
      earliestResetAt: reset,
    });
    const limited = await reconcile();
    expect(limited.events[0]).toMatchObject({
      type: "codex.capacity.waiting",
      payload: {
        waitReason: "codex_rate_limited",
        earliestResetAt: reset.toISOString(),
        actionRequired: false,
      },
    });
    expect(limited.events[1]).toMatchObject({
      type: "session.notification.posted",
      payload: {
        replaced: true,
        body: expect.stringContaining("Codex is rate-limited."),
      },
    });
  });

  test("only recorded plan refusals across the whole pool justify a terminal failure", async () => {
    const org = await organization();
    const first = await sharedConnection(org, "plan-first");
    const second = await sharedConnection(org, "plan-second");
    const until = new Date(Date.now() + 86_400_000);
    const record = async (
      turn: Awaited<ReturnType<typeof runningTurn>>,
      id: string,
      cause?: "entitlement",
    ) =>
      expect(
        await recordSubscriptionCoreCodexModelCooldown(
          client!.db,
          turn.identity,
          leaseOf(turn, id),
          {
            modelId: MODEL,
            until: cause ? new Date(until.getTime() + 1_000) : until,
            refreshGeneration: 1,
            ...(cause ? { cause } : {}),
          },
        ),
      ).toBe(true);
    const probe = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const placed = await place(probe);
    if (placed.kind !== "run") throw new Error("expected an available account");
    const remaining = placed.connectionId === first ? second : first;
    await record(probe, placed.connectionId, "entitlement");

    const other = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(other)).toMatchObject({ kind: "run", connectionId: remaining });
    await record(other, remaining); // an older, unclassified cooldown
    const next = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(next)).not.toHaveProperty("planRefusedModelId");

    await record(other, remaining, "entitlement");
    expect(await place(next)).toMatchObject({
      reason: "codex_plan_no_capacity",
      planRefusedModelId: MODEL,
    });

    // A third authorized account that can run after a quota reset keeps the turn waiting.
    const third = await sharedConnection(org, "quota-third");
    const reset = Date.now() + 600_000;
    await exhaust(org, third, reset);
    const mixed = await place(next);
    expect(mixed).toMatchObject({ kind: "wait", earliestResetAt: new Date(reset) });
    expect(mixed).not.toHaveProperty("planRefusedModelId");
  });

  test("a redeemed reset credit resumes a turn parked on a stale weekly window without a usage read", async () => {
    const org = await organization();
    // Reset credits are redeemed from the workspace that manages the connection.
    const connectionId = await sharedConnection(org, "reset-weekly", {
      managedBy: org.sharedWorkspaceId,
    });
    // The last usage reading: the five-hour window has room, the weekly one is
    // spent until next week, and a refusal stored the same deadline.
    const weeklyReset = Date.now() + 5 * 86_400_000;
    await shared!.admin`
      insert into subscription_connection_quota (
        account_id, connection_id, quota, observed_refresh_generation, revision
      ) values (${org.accountId}::uuid, ${connectionId}::uuid, ${shared!.admin.json({
        windows: [
          { id: "primary", usedPercent: 12, resetsAt: Date.now() + 3_600_000, status: "ok" },
          { id: "secondary", usedPercent: 100, resetsAt: weeklyReset, status: "exhausted" },
        ],
        modelCooldowns: {},
        exhaustedUntil: weeklyReset,
        exhaustedKind: "quota",
        exhaustedClaim: { until: weeklyReset, observedAt: Date.now(), windowIds: ["secondary"] },
        source: "usage_endpoint",
      })}::jsonb, 1, 1)`;
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: new Date(weeklyReset),
    });
    const armed = await arm(turn, new Date(weeklyReset));
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);

    // The owner redeems a reset credit for the connection.
    const attemptId = crypto.randomUUID();
    const claimed = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
      claimCodexResetRedemption(
        client!.db,
        {
          id: attemptId,
          accountId: org.accountId,
          workspaceId: org.sharedWorkspaceId,
          credentialId: connectionId,
          subjectId: org.ownerSubjectId,
          browserSessionHash: "browser-owner",
          creditId: "credit-weekly",
          confirmationExpiresAt: new Date(Date.now() + 300_000),
          claimHolderId: crypto.randomUUID(),
        },
        subscriptionCoreCodexResetAuthority,
      ),
    );
    if (claimed.kind !== "claimed") throw new Error(`claim returned ${claimed.kind}`);
    const ledger = {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      attemptId,
      claimHolderId: claimed.attempt.claimHolderId!,
    };
    const fenced = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
      fenceCodexResetRedemptionSend(
        client!.db,
        {
          ...ledger,
          credentialId: connectionId,
          subjectId: org.ownerSubjectId,
          browserSessionHash: "browser-owner",
        },
        subscriptionCoreCodexResetAuthority,
      ),
    );
    if (fenced.kind !== "ready") throw new Error(`fence returned ${fenced.kind}`);
    const completed = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
      completeSubscriptionCoreCodexResetRedemption(client!.db, { ...ledger, outcome: "reset" }),
    );
    expect(completed.wake).toEqual({
      accountId: org.accountId,
      reason: "codex_reset_credit_redeemed",
    });

    // The readings taken before the reset no longer describe the account.
    const [stored] = await shared!.admin<{ quota: Record<string, unknown> }[]>`
      select quota from subscription_connection_quota where connection_id = ${connectionId}::uuid`;
    expect(stored!.quota).toMatchObject({
      windows: [
        { id: "primary", usedPercent: null, resetsAt: null, status: "unknown" },
        { id: "secondary", usedPercent: null, resetsAt: null, status: "unknown" },
      ],
      exhaustedUntil: null,
      exhaustedKind: null,
    });
    expect(stored!.quota.exhaustedClaim).toBeUndefined();

    // The wake reaches the waiter, and with no fresh usage reading its
    // re-evaluation places the turn instead of waiting until next week.
    await wakeSubscriptionCoreCodexCapacityWaiters(client!.db, completed.wake!);
    expect(await waiterRows(turn)).toEqual([
      { waiter_id: armed.waiter.waiterId, generation: "1", wake_revision: "2", observed: "1" },
    ]);
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId });
    const resumed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: 1,
      evaluatedWakeRevision: 2,
      evaluation: { kind: "run" },
    });
    expect(resumed.action).toBe("resumed");
    expect(await rowState(turn)).toMatchObject({
      session_status: "recovering",
      turn_status: "recovering",
    });
  });

  test("arming refuses a stale attempt", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "stale-arm");
    await exhaust(org, connectionId, Date.now() + 60_000);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await arm({ ...turn, attemptId: crypto.randomUUID() }, null)).toEqual({
      action: "stale",
      reason: "attempt_mismatch",
      events: [],
    });
    expect(await rowState(turn)).toMatchObject({ turn_status: "running" });
    expect(await waiterRows(turn)).toEqual([]);
  });

  test("a wake fans out across workspaces through the outbox and a wake during evaluation stays pending", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "fanout");
    await exhaust(org, connectionId, Date.now() + 3_600_000);
    const first = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const second = await runningTurn(org, { workspaceId: org.personalWorkspaceId });
    const firstArmed = await arm(first, null);
    const secondArmed = await arm(second, null);
    if (firstArmed.action !== "waiting" || secondArmed.action !== "waiting")
      throw new Error("arm failed");

    // Called from inside a turn's session actor: the wake still runs in the
    // trusted empty-subject outbox scope.
    const scopes = await withSessionRlsActorContext(
      { subjectId: "service:agent-turn", initiatingHumanSubjectId: org.ownerSubjectId },
      () =>
        wakeSubscriptionCoreCodexCapacityWaiters(client!.db, {
          accountId: org.accountId,
          reason: "quota_observed_available",
        }),
    );
    expect(new Set(scopes.map((scope) => scope.workspaceId))).toEqual(
      new Set([org.sharedWorkspaceId, org.personalWorkspaceId]),
    );
    expect(await waiterRows(first)).toEqual([
      { waiter_id: firstArmed.waiter.waiterId, generation: "1", wake_revision: "2", observed: "1" },
    ]);
    const generic = await shared!.admin<{ session_id: string }[]>`
      select session_id::text as session_id from session_workflow_wake_outbox
      where session_id in (${first.identity.sessionId}::uuid, ${second.identity.sessionId}::uuid)
        and wake_revision > delivered_revision`;
    expect(generic).toHaveLength(2);

    // The evaluation saw revision 1; the wake to revision 2 stays pending, so
    // the workflow re-evaluates at once instead of sleeping until the timer.
    const waiting = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: first.identity.sessionId,
      waiterId: firstArmed.waiter.waiterId,
      generation: 1,
      evaluatedWakeRevision: 1,
      evaluation: {
        kind: "wait",
        waitReason: "no_eligible_capacity",
        earliestResetAt: null,
        healthRetryAt: null,
      },
    });
    if (waiting.action !== "waiting") throw new Error("expected waiting");
    expect(subscriptionCoreCodexCapacityWaitRef(waiting.waiter).nextCheckAt).toBe(
      new Date(0).toISOString(),
    );

    const scope = { accountId: org.accountId, workspaceId: org.sharedWorkspaceId };
    // The outbox is invisible to a subject; only the trusted worker scope claims it.
    const asSubject = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
      withRlsContext(client!.db, scope, (db) =>
        claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 60_000 }),
      ),
    );
    expect(asSubject).toEqual([]);

    // Crash between claim and signal: the claim expires and is claimed again
    // under a newer claim generation, which fences the late acknowledgement.
    const [claimed] = await withSubscriptionCapacityWakeOutboxScope(client!.db, scope, (db) =>
      claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 1 }),
    );
    expect(claimed).toMatchObject({
      sessionId: first.identity.sessionId,
      waiterId: firstArmed.waiter.waiterId,
      wakeRevision: 2,
      attemptCount: 1,
    });
    await Bun.sleep(20);
    const [reclaimed] = await withSubscriptionCapacityWakeOutboxScope(client!.db, scope, (db) =>
      claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 60_000 }),
    );
    expect(reclaimed).toMatchObject({ id: claimed!.id, attemptCount: 2 });
    expect(
      await withSubscriptionCapacityWakeOutboxScope(client!.db, scope, (db) =>
        markSubscriptionCapacityWakeDelivered(db, claimed!),
      ),
    ).toBe(false);
    expect(
      await withSubscriptionCapacityWakeOutboxScope(client!.db, scope, (db) =>
        markSubscriptionCapacityWakeDelivered(db, reclaimed!),
      ),
    ).toBe(true);
    expect(
      await withSubscriptionCapacityWakeOutboxScope(client!.db, scope, (db) =>
        claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 60_000 }),
      ),
    ).toEqual([]);

    // Failed signals retry with backoff and are given up after their bound.
    const personalScope = { accountId: org.accountId, workspaceId: org.personalWorkspaceId };
    const [pending] = await withSubscriptionCapacityWakeOutboxScope(
      client!.db,
      personalScope,
      (db) => claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 60_000 }),
    );
    expect(
      await withSubscriptionCapacityWakeOutboxScope(client!.db, personalScope, (db) =>
        retrySubscriptionCapacityWakeDelivery(db, {
          id: pending!.id,
          claimGeneration: pending!.claimGeneration,
          retryInMs: 1,
          failureCode: "signal_failed",
        }),
      ),
    ).toBe(true);
    await Bun.sleep(20);
    const [retried] = await withSubscriptionCapacityWakeOutboxScope(
      client!.db,
      personalScope,
      (db) => claimSubscriptionCapacityWakeDeliveries(db, { limit: 10, claimTtlMs: 60_000 }),
    );
    expect(retried).toMatchObject({ id: pending!.id, attemptCount: 2 });
    expect(
      await withSubscriptionCapacityWakeOutboxScope(client!.db, personalScope, (db) =>
        abandonSubscriptionCapacityWakeDelivery(db, {
          id: retried!.id,
          claimGeneration: retried!.claimGeneration,
          failureCode: "signal_attempts_exhausted",
        }),
      ),
    ).toBe(true);
    const [abandoned] = await shared!.admin<
      { delivered: boolean; last_error: string | null }[]
    >`select delivered_at is not null as delivered, last_error
      from subscription_capacity_wake_outbox where id = ${retried!.id}::uuid`;
    expect(abandoned).toEqual({ delivered: true, last_error: "signal_attempts_exhausted" });
    // The waiter's own revision stays unobserved for the workflow's next peek.
    expect(await waiterRows(second)).toMatchObject([{ wake_revision: "2", observed: "1" }]);
  });

  test("a changed session or revoked authority supersedes the waiter without running the turn", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "supersede");
    await exhaust(org, connectionId, Date.now() + 60_000);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const armed = await arm(turn, null);
    if (armed.action !== "waiting") throw new Error("arm failed");
    const superseded = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: turn.identity.sessionId,
      waiterId: armed.waiter.waiterId,
      generation: armed.waiter.generation,
      evaluatedWakeRevision: armed.waiter.wakeRevision,
      evaluation: { kind: "revoked" },
    });
    expect(superseded.action).toBe("superseded");
    expect(superseded.events[0]).toMatchObject({
      type: "codex.capacity.superseded",
      payload: { reason: "subscription_access_revoked" },
    });
    expect(await waiterRows(turn)).toEqual([]);
    expect(await rowState(turn)).toMatchObject({
      session_status: "idle",
      active_turn_id: null,
      turn_status: "superseded",
    });
  });

  test("Steer and Cancel remove the blocked turn's core waiter; a left-behind row is checked at once", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "steer-cancel");
    const resetAt = new Date(Date.now() + 5 * 3_600_000);
    await exhaust(org, connectionId, resetAt.getTime());
    const asOwner = <T>(fn: Parameters<typeof withWorkspaceSubjectSessionActivityRls<T>>[3]) =>
      withWorkspaceSubjectSessionActivityRls(
        client!.db,
        org.sharedWorkspaceId,
        org.ownerSubjectId,
        fn,
      );
    const outboxRows = async (sessionId: string) =>
      (
        await shared!.admin<{ id: string }[]>`
          select id::text as id from subscription_capacity_wake_outbox
          where session_id = ${sessionId}::uuid`
      ).map((row) => row.id);

    // Steer: the blocked turn is superseded and its core waiter goes with it,
    // so the peek finds the Steer turn instead of sleeping to the reset.
    const steered = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const steeredArm = await arm(steered, resetAt);
    if (steeredArm.action !== "waiting") throw new Error("arm failed");
    await wakeSubscriptionCoreCodexCapacityWaiters(client!.db, {
      accountId: org.accountId,
      reason: "fixture_pending_wake",
    });
    expect(await outboxRows(steered.identity.sessionId)).toHaveLength(1);
    await asOwner((tx) =>
      submitHumanPromptInTransaction(tx, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: steered.identity.sessionId,
        subjectId: org.ownerSubjectId,
        actor: { type: "human", subjectId: org.ownerSubjectId },
        operationKey: crypto.randomUUID(),
        delivery: "steer",
        text: "change of plan",
        resources: [],
        reasoningEffortFallback: "medium",
        source: "user",
      }),
    );
    expect(await waiterRows(steered)).toEqual([]);
    expect(await outboxRows(steered.identity.sessionId)).toEqual([]);
    expect(await rowState(steered)).toMatchObject({ turn_status: "superseded" });
    const afterSteer = await peekSessionWork(
      client!.db,
      org.sharedWorkspaceId,
      steered.identity.sessionId,
    );
    expect(afterSteer.kind).not.toBe("capacity-wait");

    // Cancel: no orphan waiter is left to receive account-wide wakes.
    const cancelled = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    if ((await arm(cancelled, resetAt)).action !== "waiting") throw new Error("arm failed");
    await asOwner((tx) =>
      mutateSessionControlInTransaction(tx, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: cancelled.identity.sessionId,
        actor: { type: "human", subjectId: org.ownerSubjectId },
        operationKey: crypto.randomUUID(),
        action: "cancel",
      }),
    );
    expect(await waiterRows(cancelled)).toEqual([]);
    expect(await rowState(cancelled)).toMatchObject({ turn_status: "cancelled" });
    await wakeSubscriptionCoreCodexCapacityWaiters(client!.db, {
      accountId: org.accountId,
      reason: "quota_observed_available",
    });
    expect(await outboxRows(cancelled.identity.sessionId)).toEqual([]);

    // Any other transition that leaves a row behind: the peek and the lookup
    // report an immediate check, and that reconcile deletes the row.
    const orphaned = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const orphanArm = await arm(orphaned, resetAt);
    if (orphanArm.action !== "waiting") throw new Error("arm failed");
    await shared!.admin`update session_turns set status = 'superseded', finished_at = now()
      where id = ${orphaned.identity.turnId}::uuid`;
    await shared!.admin`update sessions set status = 'idle', active_turn_id = null
      where id = ${orphaned.identity.sessionId}::uuid`;
    const stale = await getSubscriptionCoreCapacityWaitForSession(
      client!.db,
      org.sharedWorkspaceId,
      orphaned.identity.sessionId,
    );
    expect(stale).toMatchObject({ waiterId: orphanArm.waiter.waiterId, blockedTurnLive: false });
    const immediate = {
      kind: "capacity-wait" as const,
      ref: {
        waiterId: orphanArm.waiter.waiterId,
        generation: orphanArm.waiter.generation,
        nextCheckAt: new Date(0).toISOString(),
        wakeRevision: orphanArm.waiter.wakeRevision,
      },
    };
    expect(
      await peekSessionWork(client!.db, org.sharedWorkspaceId, orphaned.identity.sessionId),
    ).toEqual(immediate);
    const removed = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: orphaned.identity.sessionId,
      waiterId: orphanArm.waiter.waiterId,
      generation: orphanArm.waiter.generation,
      evaluatedWakeRevision: orphanArm.waiter.wakeRevision,
      evaluation: { kind: "paused" },
    });
    expect(removed).toMatchObject({
      action: "superseded",
      events: [
        { type: "codex.capacity.superseded", payload: { reason: "active_turn_changed" } },
        { type: "session.notification.withdrawn" },
      ],
    });
    expect(await waiterRows(orphaned)).toEqual([]);
    expect(
      (await peekSessionWork(client!.db, org.sharedWorkspaceId, orphaned.identity.sessionId)).kind,
    ).not.toBe("capacity-wait");
  });

  test("a person's Send takes over a turn parked on a usage limit and starts at once; a paused chat keeps it queued", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "send-after-limit");
    const resetAt = new Date(Date.now() + 5 * 3_600_000);
    await exhaust(org, connectionId, resetAt.getTime());
    const asOwner = <T>(fn: Parameters<typeof withWorkspaceSubjectSessionActivityRls<T>>[3]) =>
      withWorkspaceSubjectSessionActivityRls(
        client!.db,
        org.sharedWorkspaceId,
        org.ownerSubjectId,
        fn,
      );
    const send = (sessionId: string, text: string) =>
      asOwner((tx) =>
        submitHumanPromptInTransaction(tx, {
          accountId: org.accountId,
          workspaceId: org.sharedWorkspaceId,
          sessionId,
          subjectId: org.ownerSubjectId,
          actor: { type: "human", subjectId: org.ownerSubjectId },
          operationKey: crypto.randomUUID(),
          // An ordinary Send, the composer's Enter, not an explicit Steer.
          delivery: "send",
          text,
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      );
    const wake = async (sessionId: string) => {
      const [row] = await shared!.admin<{ wake: string; control: string }[]>`
        select wake_revision::text as wake, control_revision::text as control
        from session_workflow_wake_outbox where session_id = ${sessionId}::uuid`;
      return { wake: Number(row?.wake ?? 0), control: Number(row?.control ?? 0) };
    };

    const parked = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    if ((await arm(parked, resetAt)).action !== "waiting") throw new Error("arm failed");
    expect(await rowState(parked)).toMatchObject({
      session_status: "waiting_capacity",
      turn_status: "waiting_capacity",
    });
    const before = await wake(parked.identity.sessionId);
    const sent = await send(parked.identity.sessionId, "try again");
    // The Send replaced the parked turn: its waiter went with it, so nothing
    // holds the new message until the quota resets.
    expect(sent.turn.metadata).toMatchObject({
      delivery: "steer",
      replacedTurnId: parked.identity.turnId,
    });
    expect(await waiterRows(parked)).toEqual([]);
    expect(await rowState(parked)).toMatchObject({
      session_status: "queued",
      active_turn_id: null,
      turn_status: "superseded",
    });
    // A control wake, which ends the workflow's capacity wait at once instead
    // of after its wake spread.
    const after = await wake(parked.identity.sessionId);
    expect(after.wake).toBeGreaterThan(before.wake);
    expect(after.control).toBe(after.wake);
    const peek = await peekSessionWork(
      client!.db,
      org.sharedWorkspaceId,
      parked.identity.sessionId,
    );
    expect(peek.kind).not.toBe("capacity-wait");
    const claimed = await claimSessionWorkForAttempt(client!.db, org.sharedWorkspaceId, {
      sessionId: parked.identity.sessionId,
      workflowId: `session-${parked.identity.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
    expect(claimed.turn.id).toBe(sent.turnId);

    // A paused chat keeps an ordinary Send inert. Pause already released the
    // parked turn from its wait (no waiter; it stays the active turn, ready for
    // Resume), and the message waits in the queue behind it.
    const paused = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    if ((await arm(paused, resetAt)).action !== "waiting") throw new Error("arm failed");
    await asOwner((tx) =>
      mutateSessionControlInTransaction(tx, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: paused.identity.sessionId,
        actor: { type: "human", subjectId: org.ownerSubjectId },
        operationKey: crypto.randomUUID(),
        action: "pause",
      }),
    );
    const queued = await send(paused.identity.sessionId, "later");
    expect(queued.turn.metadata).not.toMatchObject({ delivery: "steer" });
    expect(queued.turn.status).toBe("queued");
    expect(await waiterRows(paused)).toEqual([]);
    expect(await rowState(paused)).toMatchObject({
      session_status: "idle",
      active_turn_id: paused.identity.turnId,
      turn_status: "recovering",
    });
  });

  test("a 403 quarantines the leased connection until its retry time; a revoked sign-in stays down", async () => {
    const org = await organization();
    const first = await sharedConnection(org, "health-a");
    const second = await sharedConnection(org, "health-b");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const placed = await place(turn);
    if (placed.kind !== "run") throw new Error("expected a placement");
    const refused = placed.connectionId;
    const other = refused === first ? second : first;
    const ref = leaseOf(turn, refused);

    // A refusal seen with an older credential generation, or from a turn
    // without the lease, never quarantines.
    expect(
      await quarantineSubscriptionCoreCodexConnection(client!.db, turn.identity, ref, {
        kind: "forbidden",
        refreshGeneration: 7,
      }),
    ).toBe(false);
    const bystander = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(
      await quarantineSubscriptionCoreCodexConnection(
        client!.db,
        bystander.identity,
        leaseOf(bystander, refused),
        { kind: "forbidden", refreshGeneration: 1 },
      ),
    ).toBe(false);
    expect(
      await quarantineSubscriptionCoreCodexConnection(client!.db, turn.identity, ref, {
        kind: "forbidden",
        refreshGeneration: 1,
      }),
    ).toBe(true);
    const [quarantined] = await shared!.admin<
      { status: string; retry_in_minutes: number; last_error: string }[]
    >`select status, round(extract(epoch from health_retry_at - now()) / 60)::int as retry_in_minutes,
        last_error from subscription_connections where id = ${refused}::uuid`;
    expect(quarantined).toEqual({
      status: "error",
      retry_in_minutes: 60,
      last_error: "model request was forbidden for this credential",
    });

    // Placement no longer returns to it; a waiter learns when it comes back.
    expect(await place(bystander)).toMatchObject({ kind: "run", connectionId: other });
    await exhaust(org, other, null);
    await shared!.admin`update subscription_connections set status = 'needs_relogin'
      where id = ${other}::uuid`;
    const waiter = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const waitPlacement = await place(waiter);
    expect(waitPlacement).toMatchObject({ kind: "wait", reason: "no_eligible_capacity" });
    if (waitPlacement.kind !== "wait") throw new Error("expected wait");
    expect(waitPlacement.healthRetryAt?.getTime()).toBeGreaterThan(Date.now() + 3_000_000);

    // Not yet due: nothing recovers. Due: it serves again.
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, waiter.identity)).toBe(0);
    await shared!.admin`update subscription_connections
      set health_retry_at = now() - interval '1 second' where id = ${refused}::uuid`;
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, waiter.identity)).toBe(1);
    const [recovered] = await shared!.admin<{ status: string; health_retry_at: Date | null }[]>`
      select status, health_retry_at from subscription_connections where id = ${refused}::uuid`;
    expect(recovered).toEqual({ status: "active", health_retry_at: null });
    // The other connection's sign-in failure is never cleared by time.
    const [signIn] = await shared!.admin<{ status: string }[]>`
      select status from subscription_connections where id = ${other}::uuid`;
    expect(signIn!.status).toBe("needs_relogin");
    expect(await place(waiter)).toMatchObject({ kind: "run", connectionId: refused });

    // A 401 that survived refresh marks the connection as needing sign-in.
    expect(
      await quarantineSubscriptionCoreCodexConnection(
        client!.db,
        waiter.identity,
        leaseOf(waiter, refused),
        { kind: "sign_in", refreshGeneration: 1 },
      ),
    ).toBe(true);
    const [relogin] = await shared!.admin<{ status: string; health_retry_at: Date | null }[]>`
      select status, health_retry_at from subscription_connections where id = ${refused}::uuid`;
    expect(relogin).toEqual({ status: "needs_relogin", health_retry_at: null });
  });

  test("health recovery reaches only connections the recovering turn could lease", async () => {
    const org = await organization();
    const personalId = await personalConnection(org, "recover-personal");
    await shared!.admin`update subscription_connections
      set status = 'error', last_error = 'model request was forbidden for this credential',
        health_retry_at = now() - interval '1 second'
      where id = ${personalId}::uuid`;
    const personalStatus = async () => {
      const [row] = await shared!.admin<{ status: string }[]>`
        select status from subscription_connections where id = ${personalId}::uuid`;
      return row!.status;
    };

    // The owner's own turn in a shared session froze no personal authority:
    // it cannot see the owner's personal connection, so it cannot end its
    // quarantine either.
    const sharedTurn = await runningTurn(org, {
      workspaceId: org.sharedWorkspaceId,
      sessionId: await ownedSession(org, org.sharedWorkspaceId, "workspace_shared"),
    });
    expect(
      await recoverSubscriptionCoreCodexConnectionHealth(client!.db, sharedTurn.identity),
    ).toBe(0);
    expect(await personalStatus()).toBe("error");

    const privateSessionId = await ownedSession(org, org.sharedWorkspaceId, "user_private");
    const ownerAuthority = shared!.admin.json({
      version: 2,
      personal: [
        { provider: "codex", ownerMembershipId: org.ownerMembershipId, authorityGeneration: 1 },
      ],
    });

    // A service (no-human) turn in the owner's private session: its session
    // access records the owner as the effective human, but placement never
    // grants it personal capacity, so recovery must not either, even with a
    // (forged) personal entry on the turn.
    const serviceTurn = await runningTurn(org, {
      workspaceId: org.sharedWorkspaceId,
      sessionId: privateSessionId,
      service: true,
    });
    await shared!.admin`update session_turns set subscription_authority = ${ownerAuthority}::jsonb
      where id = ${serviceTurn.identity.turnId}::uuid`;
    const serviceIdentity = await readSubscriptionCoreTurnIdentity(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: privateSessionId,
      turnId: serviceTurn.identity.turnId,
    });
    expect(serviceIdentity).toMatchObject({ initiatingHumanSubjectId: null });
    // The service turn does hold session access (placement evaluates for it).
    expect(
      (
        await evaluateSubscriptionCoreCodexPlacement(client!.db, {
          identity: serviceIdentity!,
          productModelId: MODEL,
          reasoningLevel: "medium",
        })
      ).kind,
    ).not.toBe("not_visible");
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, serviceIdentity!)).toBe(
      0,
    );
    expect(await personalStatus()).toBe("error");

    // The owner's own private turn whose frozen v2 authority names this
    // connection's owner membership and generation recovers it.
    const privateTurn = await runningTurn(org, {
      workspaceId: org.sharedWorkspaceId,
      sessionId: await ownedSession(org, org.sharedWorkspaceId, "user_private"),
    });
    await shared!.admin`update session_turns set subscription_authority = ${ownerAuthority}::jsonb
      where id = ${privateTurn.identity.turnId}::uuid`;
    const privateIdentity = await readSubscriptionCoreTurnIdentity(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: privateTurn.identity.sessionId,
      turnId: privateTurn.identity.turnId,
    });
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, privateIdentity!)).toBe(
      1,
    );
    expect(await personalStatus()).toBe("active");
  });

  test("an error the quarantine did not write is never cleared by health recovery", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "admin-error");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId });
    expect(
      await quarantineSubscriptionCoreCodexConnection(
        client!.db,
        turn.identity,
        leaseOf(turn, connectionId),
        { kind: "forbidden", refreshGeneration: 1 },
      ),
    ).toBe(true);
    const health = async () => {
      const [row] = await shared!.admin<
        { status: string; last_error: string | null; has_retry: boolean }[]
      >`select status, last_error, health_retry_at is not null as has_retry
        from subscription_connections where id = ${connectionId}::uuid`;
      return row!;
    };
    expect(await health()).toMatchObject({ status: "error", has_retry: true });
    // An administrator returns it to service, later marks it failed for an
    // unrelated reason: the old quarantine's retry time does not survive.
    await shared!.admin`update subscription_connections set status = 'active'
      where id = ${connectionId}::uuid`;
    expect(await health()).toMatchObject({ status: "active", has_retry: false });
    await shared!.admin`update subscription_connections
      set status = 'error', last_error = 'disabled by an administrator'
      where id = ${connectionId}::uuid`;
    const bystander = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, bystander.identity)).toBe(
      0,
    );
    expect(await health()).toEqual({
      status: "error",
      last_error: "disabled by an administrator",
      has_retry: false,
    });
    // Rewriting the error of a quarantined row also ends the quarantine's claim.
    await shared!.admin`update subscription_connections
      set health_retry_at = now() - interval '1 second',
        last_error = 'model request was forbidden for this credential'
      where id = ${connectionId}::uuid`;
    await shared!.admin`update subscription_connections set last_error = 'under investigation'
      where id = ${connectionId}::uuid`;
    expect(await health()).toMatchObject({ status: "error", has_retry: false });
    expect(await recoverSubscriptionCoreCodexConnectionHealth(client!.db, bystander.identity)).toBe(
      0,
    );
  });

  test("a model rate limit keeps its reset; an older untyped cooldown keeps its reset without guessing a cause", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "model limit");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId });
    const ref = leaseOf(turn, connectionId);
    const limit = new Date(Date.now() + 600_000);
    expect(
      await recordSubscriptionCoreCodexModelCooldown(client!.db, turn.identity, ref, {
        modelId: MODEL,
        until: limit,
        refreshGeneration: 1,
        cause: "rate_limit",
      }),
    ).toBe(true);
    const next = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(next)).toMatchObject({
      kind: "wait",
      reason: "codex_rate_limited",
      earliestResetAt: limit,
    });
    expect(await evaluate(next)).toMatchObject({
      kind: "wait",
      reason: "codex_rate_limited",
      earliestResetAt: limit,
    });
    const later = new Date(limit.getTime() + 10_000);
    expect(
      await recordSubscriptionCoreCodexModelCooldown(client!.db, turn.identity, ref, {
        modelId: MODEL,
        until: later,
        refreshGeneration: 1,
      }),
    ).toBe(true);
    expect(await evaluate(next)).toMatchObject({
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: later,
    });
  });

  test("a plan-entitlement refusal cools the model down; a rotated id_token with a new plan clears it", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "plan");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId });
    const ref = leaseOf(turn, connectionId);
    const until = new Date(Date.now() + 86_400_000);
    expect(
      await recordSubscriptionCoreCodexModelCooldown(client!.db, turn.identity, ref, {
        modelId: MODEL,
        until,
        refreshGeneration: 2,
        cause: "entitlement",
      }),
    ).toBe(false);
    expect(
      await recordSubscriptionCoreCodexModelCooldown(client!.db, turn.identity, ref, {
        modelId: MODEL,
        until,
        refreshGeneration: 1,
        cause: "entitlement",
      }),
    ).toBe(true);
    const next = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(next)).toMatchObject({
      kind: "wait",
      reason: "codex_plan_no_capacity",
      earliestResetAt: null,
    });

    // The same plan on refresh keeps the cooldown; a new plan clears it.
    const rotate = (label: string, plan: string) => ({
      refresh: async () => ({
        accessToken: `access-${label}`,
        refreshToken: `refresh-${label}`,
        idToken: idToken(plan),
      }),
    });
    expect(
      await refreshSubscriptionCoreCodexCredential(
        client!.db,
        settings,
        turn.identity,
        ref,
        1,
        rotate("same", "pro"),
      ),
    ).toMatchObject({ kind: "refreshed", planType: "pro", refreshGeneration: 2 });
    expect(await place(next)).toMatchObject({ kind: "wait" });
    expect(
      await refreshSubscriptionCoreCodexCredential(
        client!.db,
        settings,
        turn.identity,
        ref,
        2,
        rotate("upgraded", "plus"),
      ),
    ).toMatchObject({ kind: "refreshed", planType: "plus", refreshGeneration: 3 });
    const [stored] = await shared!.admin<{ plan_type: string; cooldowns: unknown }[]>`
      select connection.plan_type, quota.quota->'modelCooldowns' as cooldowns
      from subscription_connections connection
      join subscription_connection_quota quota on quota.connection_id = connection.id
      where connection.id = ${connectionId}::uuid`;
    expect(stored).toEqual({ plan_type: "plus", cooldowns: {} });
    expect(await place(next)).toMatchObject({ kind: "run", connectionId });
  });

  test("a plan cooldown on a connection whose quota row holds only the model catalog still excludes the model", async () => {
    const org = await organization();
    const connectionId = await sharedConnection(org, "plan-catalog-first");
    // The model catalog writer creates the quota row without a quota
    // observation (no observed refresh generation).
    await shared!.admin`insert into subscription_connection_quota (
        account_id, connection_id, model_catalog_slugs, model_catalog_refresh_generation,
        model_catalog_observed_at, model_catalog_expires_at)
      values (${org.accountId}::uuid, ${connectionId}::uuid, ARRAY[${MODEL}]::text[], 1,
        now(), now() + interval '1 hour')`;
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId });
    const until = new Date(Date.now() + 86_400_000);
    expect(
      await recordSubscriptionCoreCodexModelCooldown(
        client!.db,
        turn.identity,
        leaseOf(turn, connectionId),
        { modelId: MODEL, until, refreshGeneration: 1, cause: "entitlement" },
      ),
    ).toBe(true);
    const [stored] = await shared!.admin<{ generation: number | null; catalog: string[] }[]>`
      select observed_refresh_generation::int as generation, model_catalog_slugs as catalog
      from subscription_connection_quota where connection_id = ${connectionId}::uuid`;
    expect(stored).toEqual({ generation: 1, catalog: [MODEL] });
    const next = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(next)).toMatchObject({
      kind: "wait",
      reason: "codex_plan_no_capacity",
      earliestResetAt: null,
    });
  });

  test("SUB-WAIT-02: a wait names only the reset of an account whose live list offers the turn's model, and an expired list re-admits accounts, so a waiter re-reads lists before it judges", async () => {
    const org = await organization();
    const offers = await sharedConnection(org, "lists-model");
    const lacks = await sharedConnection(org, "lacks-model");
    const catalog = async (connectionId: string, slugs: string[], fresh: boolean) =>
      await shared!.admin`
        update subscription_connection_quota
        set model_catalog_slugs = ${slugs}::text[], model_catalog_refresh_generation = 1,
          model_catalog_observed_at = now() - interval '2 minutes',
          model_catalog_expires_at = now() + ${fresh ? "1 hour" : "-1 minute"}::interval
        where connection_id = ${connectionId}::uuid`;
    // The account that can serve the model resets in a day; one whose plan
    // lacks it resets in ten minutes (a Free account's included usage).
    const servesAt = Date.now() + 86_400_000;
    const lacksAt = Date.now() + 600_000;
    await exhaust(org, offers, servesAt);
    await exhaust(org, lacks, lacksAt);
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const accepted = async (latencyMode: "standard" | "ultrafast") =>
      await shared!.admin`
        update session_turns set metadata = ${shared!.admin.json(
          metadataWithTurnExecutionPolicyV1({}, {
            schemaVersion: 1,
            definitionVersion: `sha256:${"a".repeat(64)}`,
            requestedModelId: MODEL,
            productModelId: MODEL,
            modelSource: "explicit",
            providerId: "codex-subscription",
            upstreamModelId: "gpt-5.5",
            wireApi: "responses",
            reasoningEffort: "medium",
            reasoningSource: "explicit",
            latencyMode,
            latencyModeSource: "explicit",
            credentialSource: { kind: "connected_subscription", provider: "codex" },
            billing: { metering: "external", upstreamPayer: "connected_subscription" },
          } as never) as never,
        )}::jsonb
        where id = ${turn.identity.turnId}::uuid`;
    await accepted("standard");
    await catalog(offers, ["gpt-5.5"], true);
    await catalog(lacks, ["gpt-5.5-mini"], true);
    // Fresh lists: the wait ends when the account that serves the model resets.
    expect(await evaluate(turn)).toMatchObject({
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: new Date(servesAt),
    });
    // An expired list counts its account as possibly serving the model: the
    // evaluation then quotes the reset of an account that cannot serve it.
    // This is why a waiter's reconcile re-reads the lists, as the resumed
    // turn does, before it judges.
    await catalog(lacks, ["gpt-5.5-mini"], false);
    expect(await evaluate(turn)).toMatchObject({ earliestResetAt: new Date(lacksAt) });

    // An Ultrafast turn that no account offers at that tier: the account
    // with capacity is not eligible and no reset can end that, so the wait
    // names no time.
    await accepted("ultrafast");
    await exhaust(org, offers, null);
    await catalog(offers, ["gpt-5.5"], true);
    await catalog(lacks, ["gpt-5.5-mini"], true);
    expect(await evaluate(turn)).toMatchObject({
      kind: "wait",
      reason: "no_eligible_capacity",
      earliestResetAt: null,
    });
    // With every list expired, the same pool looks runnable: a reconcile
    // judging these stored lists resumed the turn, and the turn, after
    // reading the lists, parked again at once.
    await catalog(offers, ["gpt-5.5"], false);
    await catalog(lacks, ["gpt-5.5-mini"], false);
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId: offers });
    await catalog(offers, ["gpt-5.5", "gpt-5.5@ultrafast"], true);
    await catalog(lacks, ["gpt-5.5-mini"], true);
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId: offers });
  });

  test("a waiter backs its rechecks off while fresh model lists renew, and rechecks at a list's expiry only when that list alone blocks an account", async () => {
    const org = await organization();
    const usedUp = await sharedConnection(org, "used-up");
    // A used-up limit the provider reported without a reset time.
    await shared!.admin`
      insert into subscription_connection_quota (
        account_id, connection_id, quota, observed_refresh_generation, revision
      ) values (${org.accountId}::uuid, ${usedUp}::uuid, ${shared!.admin.json({
        windows: [{ id: "primary", usedPercent: 100, resetsAt: null, status: "exhausted" }],
        modelCooldowns: {},
        exhaustedUntil: null,
        exhaustedKind: null,
        source: "usage_endpoint",
      })}::jsonb, 1, 1)
      on conflict (connection_id) do update set quota = excluded.quota,
        revision = subscription_connection_quota.revision + 1`;
    // What the reconcile's own read of the account's model list stores: a
    // 60-second lifetime that starts again at every check.
    const listRead = async (connectionId: string, slugs: string[]) =>
      await shared!.admin`
        update subscription_connection_quota
        set model_catalog_slugs = ${slugs}::text[], model_catalog_refresh_generation = 1,
          model_catalog_observed_at = now() - interval '1 second',
          model_catalog_expires_at = now() + interval '59 seconds'
        where connection_id = ${connectionId}::uuid`;
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    await shared!.admin`
      update session_turns set metadata = ${shared!.admin.json(
        metadataWithTurnExecutionPolicyV1({}, {
          schemaVersion: 1,
          definitionVersion: `sha256:${"a".repeat(64)}`,
          requestedModelId: MODEL,
          productModelId: MODEL,
          modelSource: "explicit",
          providerId: "codex-subscription",
          upstreamModelId: "gpt-5.5",
          wireApi: "responses",
          reasoningEffort: "medium",
          reasoningSource: "explicit",
          latencyMode: "standard",
          latencyModeSource: "explicit",
          credentialSource: { kind: "connected_subscription", provider: "codex" },
          billing: { metering: "external", upstreamPayer: "connected_subscription" },
        } as never) as never,
      )}::jsonb
      where id = ${turn.identity.turnId}::uuid`;
    await listRead(usedUp, ["gpt-5.5"]);
    const armed = await arm(turn, null);
    if (armed.action !== "waiting") throw new Error(`arm returned ${armed.action}`);
    const reconcile = async () => {
      await listRead(usedUp, ["gpt-5.5"]);
      const evaluation = await evaluate(turn);
      if (evaluation.kind !== "wait") throw new Error(`evaluation returned ${evaluation.kind}`);
      const [evaluatedWaiter] = await shared!.admin<
        { wake_revision: number }[]
      >`select wake_revision::int from subscription_capacity_waiters
        where waiter_id = ${armed.waiter.waiterId}::uuid`;
      const evaluatedWakeRevision = evaluatedWaiter!.wake_revision;
      const checkedAt = Date.now();
      const result = await reconcileSubscriptionCoreCodexCapacityWait(client!.db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: turn.identity.sessionId,
        waiterId: armed.waiter.waiterId,
        generation: armed.waiter.generation,
        evaluatedWakeRevision: evaluatedWakeRevision!,
        evaluation: {
          kind: "wait",
          waitReason: evaluation.reason,
          earliestResetAt: evaluation.earliestResetAt,
          healthRetryAt: evaluation.healthRetryAt,
        },
      });
      if (result.action !== "waiting") throw new Error(`reconcile returned ${result.action}`);
      return { evaluation, waitMs: result.waiter.nextCheckAt.getTime() - checkedAt };
    };
    // The list lists the model; the account is just used up. Its expiry
    // cannot end the wait, so the rechecks back off (2, 4, 8, then every 15
    // minutes) instead of following the list's 60-second lifetime.
    const waits: number[] = [];
    for (let check = 0; check < 5; check += 1) {
      const { evaluation, waitMs } = await reconcile();
      expect(evaluation).toMatchObject({ reason: "no_eligible_capacity", healthRetryAt: null });
      waits.push(waitMs);
    }
    const expected = [2, 4, 8, 15, 15].map((minutes) => minutes * 60_000);
    for (const [index, waitMs] of waits.entries()) {
      expect(waitMs).toBeGreaterThan(expected[index]! - 10_000);
      expect(waitMs).toBeLessThan(expected[index]! + 1_000);
    }

    // An account with capacity whose list lacks the model is blocked by its
    // list alone: a new list may admit it, so the waiter rechecks when that
    // list expires, as before.
    const lacks = await sharedConnection(org, "lacks-model");
    await exhaust(org, lacks, null);
    await listRead(lacks, ["gpt-5.5-mini"]);
    const lacking = await reconcile();
    expect(lacking.evaluation.healthRetryAt).toBeInstanceOf(Date);
    expect(lacking.waitMs).toBeLessThan(61_000);
  });

  test("an explicit pin refused mid-turn waits on the pinned account instead of failing over", async () => {
    const org = await organization();
    const pinned = await sharedConnection(org, "pin-refused");
    const other = await sharedConnection(org, "pin-other");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    const asTurn = <T>(fn: (db: Database) => Promise<T>) =>
      withSessionRlsActorContext(subscriptionCoreTurnActor(turn.identity), () =>
        withRlsContext(
          client!.db,
          { accountId: org.accountId, workspaceId: org.sharedWorkspaceId },
          fn,
        ),
      );
    await asTurn((db) =>
      writeSubscriptionSessionBinding(db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        sessionId: turn.identity.sessionId,
        provider: "codex",
        connectionId: pinned,
        modelId: MODEL,
        choice: "explicit",
        onlyThisModel: false,
        lastModelCallAt: null,
        lastSwitchReason: "explicit_choice",
      }),
    );
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId: pinned, explicit: true });
    // The pinned account refuses (a 403): recorded and quarantined as on any
    // core turn, then the same turn is placed again.
    const ref = leaseOf(turn, pinned);
    expect(
      await recordSubscriptionCoreCodexTurnFailure(client!.db, turn.identity, ref, {
        kind: "forbidden",
      }),
    ).toBe(true);
    expect(
      await quarantineSubscriptionCoreCodexConnection(client!.db, turn.identity, ref, {
        kind: "forbidden",
        refreshGeneration: 1,
      }),
    ).toBe(true);
    await asTurn((db) =>
      releaseSubscriptionTurnLease(db, { ...turn.identity, provider: "codex", ...ref }),
    );
    const replaced = await place(turn);
    expect(replaced).toMatchObject({
      kind: "wait",
      reason: "pinned_account_unavailable",
      explicitConnectionId: pinned,
    });
    if (replaced.kind !== "wait") throw new Error("expected wait");
    expect(replaced.healthRetryAt?.getTime()).toBeGreaterThan(Date.now());
    // It parks on the core waiter with the quarantine's end as its next check.
    const armed = await arm(turn, null);
    expect(armed).toMatchObject({ action: "waiting" });
    const [lease] = await shared!.admin<{ connection_id: string }[]>`
      select connection_id::text as connection_id from subscription_leases
      where turn_id = ${turn.identity.turnId}::uuid`;
    expect(lease).toBeUndefined();
    void other;
  });

  test("a refusal of an account held back for capacity does not count toward the turn's failover bound", async () => {
    const org = await organization();
    const first = await sharedConnection(org, "count-a");
    const second = await sharedConnection(org, "count-b");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await countSubscriptionCoreCodexTurnRefusals(client!.db, turn.identity)).toBe(0);
    const placed = await place(turn);
    if (placed.kind !== "run") throw new Error("expected placement");
    const ref = leaseOf(turn, placed.connectionId);
    const settle = async (connectionId: string) =>
      await settleSubscriptionTurnCapacityRefusal(
        client!.db,
        SUBSCRIPTION_CORE_CODEX,
        turn.identity,
        connectionId,
        undefined,
      );
    // Not held back yet: each quota refusal counts.
    for (const repeats of [1, 2]) {
      expect(
        await recordSubscriptionCoreCodexTurnFailure(client!.db, turn.identity, ref, {
          kind: "quota",
        }),
      ).toBe(true);
      expect(await settle(placed.connectionId)).toEqual({ heldBack: false, repeats });
    }
    expect(await countSubscriptionCoreCodexTurnRefusals(client!.db, turn.identity)).toBe(2);
    // Re-place the same attempt on the other connection and refuse there too.
    const other = placed.connectionId === first ? second : first;
    await exhaust(org, placed.connectionId, Date.now() + 60_000);
    await shared!
      .admin`delete from subscription_leases where turn_id = ${turn.identity.turnId}::uuid`;
    expect(await place(turn)).toMatchObject({ kind: "run", connectionId: other });
    expect(
      await recordSubscriptionCoreCodexTurnFailure(
        client!.db,
        turn.identity,
        leaseOf(turn, other),
        {
          kind: "forbidden",
        },
      ),
    ).toBe(true);
    expect(await countSubscriptionCoreCodexTurnRefusals(client!.db, turn.identity)).toBe(3);
    // A quota refusal by that same connection leaves its earlier one counted.
    expect(
      await recordSubscriptionCoreCodexTurnFailure(
        client!.db,
        turn.identity,
        leaseOf(turn, other),
        { kind: "quota" },
      ),
    ).toBe(true);
    await exhaust(org, other, Date.now() + 60_000);
    expect(await settle(other)).toEqual({ heldBack: true, repeats: 1 });
    expect(await countSubscriptionCoreCodexTurnRefusals(client!.db, turn.identity)).toBe(3);
  });

  test("compaction since the last model call releases a warm automatic binding", async () => {
    expect(
      subscriptionCoreCodexReselectionPoints({
        binding: { modelId: MODEL, lastModelCallAt: 1 },
        productModelId: MODEL,
        lastContextReplacedAt: 2,
      }),
    ).toEqual(["compaction_completed"]);
    // A compaction before the last model call is already part of the warm prefix.
    expect(
      subscriptionCoreCodexReselectionPoints({
        binding: { modelId: MODEL, lastModelCallAt: 2 },
        productModelId: MODEL,
        lastContextReplacedAt: 1,
      }),
    ).toEqual([]);
    expect(
      subscriptionCoreCodexReselectionPoints({
        binding: { modelId: "codex/other", lastModelCallAt: 0 },
        productModelId: MODEL,
        lastContextReplacedAt: null,
      }),
    ).toEqual(["model_changed"]);
    expect(
      subscriptionCoreCodexReselectionPoints({
        binding: null,
        productModelId: MODEL,
        lastContextReplacedAt: 5,
      }),
    ).toEqual([]);

    const org = await organization();
    const bound = await sharedConnection(org, "bound");
    const turn = await runningTurn(org, { workspaceId: org.sharedWorkspaceId });
    expect(await place(turn)).toMatchObject({
      kind: "run",
      connectionId: bound,
      switch: "initial",
    });
    expect(
      await touchSubscriptionCoreCodexBinding(
        client!.db,
        turn.identity,
        leaseOf(turn, bound),
        new Date(),
      ),
    ).toBe(true);
    const primary = await sharedConnection(org, "primary");
    await shared!.admin`update subscription_settings
      set rotation = ${shared!.admin.json({ codex: { mode: "primary_first" } })}::jsonb,
        codex_primary_connection_id = ${primary}::uuid
      where account_id = ${org.accountId}::uuid and workspace_id is null`;
    await shared!.admin`update sessions set last_input_tokens = 1234
      where id = ${turn.identity.sessionId}::uuid`;
    // Warm and no re-selection point: the session stays where it is.
    expect(await evaluate(turn)).toMatchObject({
      kind: "run",
      connectionId: bound,
      switch: "sticky",
    });
    // An unknown input-token count (aggregate-usage fallback, no usage
    // reported) is not a compaction: the binding stays warm.
    await shared!.admin`update sessions set last_input_tokens = null
      where id = ${turn.identity.sessionId}::uuid`;
    expect(await evaluate(turn)).toMatchObject({
      kind: "run",
      connectionId: bound,
      switch: "sticky",
    });
    // The durable compaction event after the last model call is the marker.
    await shared!.admin`with bumped as (
        select account_id, workspace_id, session_id as id, last_sequence + 1 as last_sequence
        from session_event_cursors
        where session_id = ${turn.identity.sessionId}::uuid
      )
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload,
        occurred_at)
      select account_id, workspace_id, id, last_sequence, 'session.context.compacted',
        '{}'::jsonb, clock_timestamp() + interval '1 second'
      from bumped`;
    expect(await evaluate(turn)).toMatchObject({ kind: "run", connectionId: primary });
  });

  test("acceptance freezes Codex personal authority only for the owner's own private work", async () => {
    const org = await organization();
    await personalConnection(org, "owner-personal");
    const privateSession = await ownedSession(org, org.sharedWorkspaceId, "user_private");
    const sharedSession = await ownedSession(org, org.sharedWorkspaceId, "workspace_shared");
    const personalWorkspaceSession = await ownedSession(
      org,
      org.personalWorkspaceId,
      "workspace_shared",
    );
    const resolve = (
      workspaceId: string,
      sessionId: string,
      acceptingSubjectId: string | null,
      requestSubject = org.ownerSubjectId,
    ) =>
      withSessionRlsActorContext({ subjectId: requestSubject }, () =>
        withRlsContext(client!.db, { accountId: org.accountId, workspaceId }, (db) =>
          codexSubscriptionAuthorityV2ForAcceptanceInTransaction(db, {
            accountId: org.accountId,
            workspaceId,
            sessionId,
            acceptingSubjectId,
          }),
        ),
      );
    const personal = {
      version: 2 as const,
      personal: [
        {
          provider: "codex" as const,
          ownerMembershipId: org.ownerMembershipId,
          authorityGeneration: 1,
        },
      ],
    };
    const empty = { version: 2 as const, personal: [] };

    expect(await resolve(org.sharedWorkspaceId, privateSession, org.ownerSubjectId)).toEqual(
      personal,
    );
    expect(
      await resolve(org.personalWorkspaceId, personalWorkspaceSession, org.ownerSubjectId),
    ).toEqual(personal);
    // Shared work, non-human acceptance, a different accepting human, or a
    // request subject that is not the accepting human freeze no personal authority.
    expect(await resolve(org.sharedWorkspaceId, sharedSession, org.ownerSubjectId)).toEqual(empty);
    expect(await resolve(org.sharedWorkspaceId, privateSession, null)).toEqual(empty);
    expect(await resolve(org.sharedWorkspaceId, privateSession, "user:someone-else")).toEqual(
      empty,
    );
    expect(
      await resolve(
        org.sharedWorkspaceId,
        privateSession,
        org.ownerSubjectId,
        "service:api-key-actor",
      ),
    ).toEqual(empty);

    // The real human-prompt path writes the same value on the accepted turn,
    // and non-human acceptance writes the empty value.
    const submit = (sessionId: string, actor: { type: "human" | "service"; subjectId: string }) =>
      withWorkspaceSubjectSessionActivityRls(
        client!.db,
        org.sharedWorkspaceId,
        actor.subjectId,
        (scoped) =>
          submitHumanPromptInTransaction(scoped, {
            accountId: org.accountId,
            workspaceId: org.sharedWorkspaceId,
            sessionId,
            subjectId: actor.subjectId,
            actor,
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "accepted authority fixture",
            resources: [],
            reasoningEffortFallback: "medium",
            source: actor.type === "human" ? "user" : "api",
          }),
      );
    await submit(privateSession, { type: "human", subjectId: org.ownerSubjectId });
    await submit(sharedSession, { type: "human", subjectId: org.ownerSubjectId });
    await submit(sharedSession, { type: "service", subjectId: "service:api-key-actor" });
    const accepted = await shared!.admin<
      { session_id: string; source: string; authority: unknown }[]
    >`
      select session_id::text as session_id, source, subscription_authority as authority
      from session_turns
      where session_id in (${privateSession}::uuid, ${sharedSession}::uuid) order by created_at`;
    expect(accepted.map((row) => [row.session_id, row.source, row.authority])).toEqual([
      [privateSession, "user", personal],
      [sharedSession, "user", empty],
      [sharedSession, "api", empty],
    ]);

    // Only the owner's serviceable personal Codex connections count: another
    // provider's re-grant or a connection waiting for a new sign-in cannot
    // make the Codex generation ambiguous.
    await personalConnection(org, "owner-claude", 2, { provider: "claude" });
    await personalConnection(org, "owner-relogin", 3, { status: "needs_relogin" });
    expect(await resolve(org.sharedWorkspaceId, privateSession, org.ownerSubjectId)).toEqual(
      personal,
    );
    // Codex connections with different current generations freeze nothing personal.
    await personalConnection(org, "owner-personal-2", 2);
    expect(await resolve(org.sharedWorkspaceId, privateSession, org.ownerSubjectId)).toEqual(empty);
  });

  test("the owner's initial message and its goal continuation carry the same frozen authority", async () => {
    const org = await organization();
    await personalConnection(org, "goal-personal");
    const sessionId = await ownedSession(org, org.sharedWorkspaceId, "user_private");
    await initializeSessionStartAtomically(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId,
      clientEventId: `initial:${sessionId}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: { text: "Prove the frozen authority", mutationPolicy: "preserve_intent" },
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client!.db, org.sharedWorkspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("initial turn not claimed");
    const personal = {
      version: 2,
      personal: [
        { provider: "codex", ownerMembershipId: org.ownerMembershipId, authorityGeneration: 1 },
      ],
    };
    const authorityOf = async (turnId: string) => {
      const [row] = await shared!.admin<{ authority: unknown }[]>`
        select subscription_authority as authority from session_turns where id = ${turnId}::uuid`;
      return row!.authority;
    };
    expect(await authorityOf(claimed.turn.id)).toEqual(personal);
    const settled = await applySessionTurnSettlement(client!.db, org.sharedWorkspaceId, {
      sessionId,
      turnId: claimed.turn.id,
      triggerEventId: claimed.turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    });
    expect(settled.action).toBe("settled");
    await materializeGoalContinuation(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId,
      workflowId: `session-${sessionId}`,
      defaultMaxAutoContinuations: null,
      budgetBlocked: null,
      policy: {
        model: MODEL,
        reasoningEffort: "low",
        latencyMode: "standard" as const,
        tools: [],
        sandboxBackend: "none",
      },
      prompt: (goal, count) => `continue ${goal.text} (${count})`,
    });
    const continuationAttemptId = crypto.randomUUID();
    const continuation = await claimSessionWorkForAttempt(client!.db, org.sharedWorkspaceId, {
      sessionId,
      workflowId: `session-${sessionId}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId: continuationAttemptId,
      trigger: { kind: "next" },
    });
    if (continuation.action !== "claimed") throw new Error("continuation not claimed");
    expect(continuation.turn.source).toBe("goal");
    expect(await authorityOf(continuation.turn.id)).toEqual(personal);

    // M3 PR 3: a child agent's first turn takes its exact causal parent
    // turn's frozen value, never a fresh computation for the child.
    const child = await withSessionRlsActorContext({ subjectId: org.ownerSubjectId }, () =>
      createSession(client!.db, {
        accountId: org.accountId,
        workspaceId: org.sharedWorkspaceId,
        initialMessage: "child of the frozen authority",
        resources: [],
        metadata: {},
        model: MODEL,
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        visibility: "user_private",
        subjectId: org.ownerSubjectId,
        parentSessionId: sessionId,
        createdByActor: {
          type: "agent_attempt",
          sessionId,
          turnId: continuation.turn.id,
          attemptId: continuationAttemptId,
          executionGeneration: continuation.turn.executionGeneration,
        },
      }),
    );
    await initializeSessionStartAtomically(client!.db, {
      accountId: org.accountId,
      workspaceId: org.sharedWorkspaceId,
      sessionId: child.id,
      clientEventId: `initial:${child.id}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const [childTurn] = await shared!.admin<{ id: string }[]>`
      select id::text as id from session_turns where session_id = ${child.id}::uuid`;
    expect(await authorityOf(childTurn!.id)).toEqual(personal);
  });
});
