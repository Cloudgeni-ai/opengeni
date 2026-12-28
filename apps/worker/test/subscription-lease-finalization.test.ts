/**
 * A turn attempt must stop renewing and release its subscription lease however
 * its finalization ends. A leaked renewal keeps the lease alive until the
 * worker exits, and the turn's next attempt then fails with
 * `subscription_lease_busy`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  readSubscriptionCoreTurnIdentity,
  SandboxWorkspaceMutationFencedError,
  SUBSCRIPTION_CORE_CLAUDE,
  subscriptionCoreTurnActor,
  subscriptionCoreTurns,
  withSessionRlsActorContext,
  type DbClient,
  type SubscriptionCoreProvider,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createTurnCredentialLeases } from "../src/activities/agent-turn/credential-leases";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";

const providers = ["codex", "xai", "antigravity", "claude"] as const;
type Provider = (typeof providers)[number];

const observability = {
  incrementCounter() {},
  incrementGauge() {},
  setGauge() {},
  observeHistogram() {},
  error() {},
  warn() {},
  info() {},
  recordWorkerActivity() {},
};

/** An attempt that placed `provider` on the subscription core and still holds its lease. */
function attemptHolding(provider: Provider, activityStatus: "idle" | "requires_action" = "idle") {
  const settings = { workspaceCaptureEnabled: false } as Settings;
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.control.activityStatus = activityStatus;
  context.control.turnMetricOutcome = "completed";
  context.attempt.turnId = "turn-1";
  context.attempt.executionGeneration = 1;
  const core = { connectionId: "connection-1", quota: { settled: async () => false } } as never;
  if (provider === "codex") context.providerTurn.codexSubscriptionCore = core;
  if (provider === "xai") context.providerTurn.xaiSubscriptionCore = core;
  if (provider === "antigravity") context.providerTurn.antigravitySubscriptionCore = core;
  if (provider === "claude") context.providerTurn.claudeSubscriptionCore = core;
  const order: string[] = [];
  const lease = (name: Provider) => ({
    held: name === provider,
    holderId: `${name}-holder`,
    generation: 1,
    stopHeartbeat: () => void (name === provider && order.push("stop")),
    releaseCurrent: async () => {
      order.push("release");
      return true;
    },
  });
  const leases = {
    codex: lease("codex"),
    xai: lease("xai"),
    antigravity: lease("antigravity"),
    claude: lease("claude"),
  };
  const deps = {
    ...context,
    db: {},
    input: {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      attemptId: "attempt-1",
    },
    settings,
    activityStarted: performance.now(),
    activitySpan: { end() {} },
    sandboxResumeController: new AbortController(),
    activityContext: { heartbeat() {} },
    observability,
    leases,
    machineOpObserver: { drainEvents: () => [] },
    stopLeaseHeartbeat() {},
    turnCompletionMemoryCollector: { schedule() {} },
    noteCancellationRequested() {},
    requireResolvedSandboxForMutation: () => ({}),
    runWorkspaceMutationForSandbox: async (
      _sandbox: unknown,
      _operation: string,
      mutation: () => Promise<unknown>,
    ) => await mutation(),
  } as unknown as TurnFinalizationDeps;
  return { deps, leases, order };
}

/** Run credentials in the sandbox whose removal the workspace refuses with `error`. */
function refuseCredentialCleanup(deps: TurnFinalizationDeps, error: Error): string[] {
  const commands: string[] = [];
  deps.renewals.runCredentialSession = {
    exec: async ({ cmd }: { cmd: string }) => {
      commands.push(cmd);
      return { exitCode: 0, stdout: "\n__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__\n", stderr: "" };
    },
  } as never;
  deps.runWorkspaceMutationForSandbox = (async () => {
    throw error;
  }) as never;
  return commands;
}

describe("subscription lease release at the end of an attempt", () => {
  for (const provider of providers) {
    test(`${provider}: a normal finish stops renewing, then releases once`, async () => {
      const { deps, leases, order } = attemptHolding(provider);
      await finalizeTurnAttempt(deps);
      expect(order).toEqual(["stop", "release"]);
      expect(leases[provider].held).toBe(false);
    });

    test(`${provider}: a failed credential cleanup still stops renewing and releases once`, async () => {
      const { deps, leases, order } = attemptHolding(provider);
      refuseCredentialCleanup(deps, new Error("sandbox did not answer"));
      await finalizeTurnAttempt(deps).catch(() => undefined);
      expect(order).toEqual(["stop", "release"]);
      expect(leases[provider].held).toBe(false);
    });

    test(`${provider}: a failed writer drain still stops renewing and releases once`, async () => {
      const { deps, leases, order } = attemptHolding(provider);
      deps.renewals.gitCredentialRenewals = [
        {
          stop: async () => {
            throw new Error("renewal did not stop");
          },
        } as never,
      ];
      await finalizeTurnAttempt(deps).catch(() => undefined);
      expect(order).toEqual(["stop", "release"]);
      expect(leases[provider].held).toBe(false);
    });
  }

  test("a turn paused for a person removes its run credentials although its attempt is closed", async () => {
    const { deps, order } = attemptHolding("claude", "requires_action");
    const commands = refuseCredentialCleanup(
      deps,
      new SandboxWorkspaceMutationFencedError("attempt_fenced", "the attempt is closed"),
    );
    await finalizeTurnAttempt(deps);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("attempt-1-1-");
    expect(deps.sandboxState.attemptWritersDrained).toBe(true);
    expect(order).toEqual(["stop", "release"]);
  });
});

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

describe.skipIf(!realDb)("subscription lease of a turn that continues (PostgreSQL)", () => {
  const key = Buffer.alloc(32, 47);
  const CLAUDE = SUBSCRIPTION_CORE_CLAUDE as SubscriptionCoreProvider;
  const model = "organization-claude-subscription/claude-opus-4-6";
  let shared: SharedTestDatabase | null = null;
  let client: DbClient | null = null;

  beforeAll(async () => {
    shared = await acquireSharedTestDatabase("subscription-lease-finalization");
    if (!shared) throw new Error("Real PostgreSQL is required");
    client = createDb(shared.appUrl, { max: 4 });
  }, 180_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 180_000);

  /** A claimed turn of a session whose organization shares one Claude connection. */
  async function claimedTurn() {
    const { db } = client!;
    const { admin } = shared!;
    const userId = `lease-finalization-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "Lease finalization fixture",
    });
    const accountId = access.workspaceGrants[0]!.accountId;
    const [workspace] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${accountId}::uuid, 'Lease finalization') returning id::text as id`;
    const workspaceId = workspace!.id;
    await admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role)
      values (${accountId}::uuid, ${workspaceId}::uuid, ${subjectId}, 'owner')`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}::uuid, ${accountId}::uuid)`;
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const credential = encryptEnvironmentValue(
      key,
      CLAUDE.adapter.credential.encode({
        version: 1,
        token: `sk-ant-oat01-${userId}`,
        identity: { accountUuid: crypto.randomUUID(), deviceId: "d".repeat(64) },
        oauth: { refreshToken: `refresh-${userId}`, expiresAt, scopes: ["user:inference"] },
      }),
    );
    await admin`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        allow_personal_workspaces, provider_account_id, provider_subject_id, label, expires_at
      ) values (
        ${accountId}::uuid, 'claude', 'subscription', ${credential}, 'shared', 'organization',
        true, ${userId}, ${userId}, ${userId}, ${expiresAt}::timestamptz
      )`;
    const { session, turn } = await withSessionRlsActorContext({ subjectId }, async () => {
      const created = await createSession(db, {
        accountId,
        workspaceId,
        initialMessage: "lease finalization fixture",
        resources: [],
        metadata: {},
        model,
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        subjectId,
        createdBy: { kind: "subject", subjectId },
        createdByContext: {},
      });
      const enqueued = await enqueueSessionTurnForTest(db, {
        accountId,
        workspaceId,
        sessionId: created.id,
        triggerEventId: crypto.randomUUID(),
        temporalWorkflowId: `session-${created.id}`,
        source: "user",
        prompt: "lease finalization fixture",
        resources: [],
        tools: [],
        model,
        reasoningEffort: "medium",
        sandboxBackend: "none",
        metadata: {},
        initiator: { kind: "subject", subjectId },
      });
      return { session: created, turn: enqueued };
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
    const identity = await readSubscriptionCoreTurnIdentity(db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      turnId: turn.id,
    });
    if (!identity) throw new Error("accepted turn identity was not readable");
    return { identity, attemptId, executionGeneration: claimed.turn.executionGeneration };
  }

  test("the next attempt gets the account at once after a failed credential cleanup", async () => {
    const { db } = client!;
    const { identity, attemptId, executionGeneration } = await claimedTurn();
    const place = async (generation: number) =>
      await subscriptionCoreTurns(CLAUDE).placeSubscriptionCoreTurn(db, {
        identity,
        attemptId,
        executionGeneration: generation,
        holderId: `claude-turn:${identity.turnId}:${generation}`,
        productModelId: model,
        reasoningLevel: "medium",
        leaseTtlMs: 300_000,
      });
    const placed = await place(executionGeneration);
    if (placed.kind !== "run") throw new Error(`placement did not run: ${placed.kind}`);

    const { deps } = attemptHolding("claude", "requires_action");
    const leases = createTurnCredentialLeases({
      db,
      observability: observability as never,
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      codexWorkspaceKey: identity.workspaceId,
      getTurnId: () => identity.turnId,
      getSessionId: () => identity.sessionId,
    });
    leases.claude.holderId = `claude-turn:${identity.turnId}:${executionGeneration}`;
    leases.claude.useSubscriptionCoreLease(
      placed.connectionId,
      subscriptionCoreTurnActor(identity),
    );
    leases.claude.generation = executionGeneration;
    leases.claude.confirmedUntilMs = performance.now() + 300_000;
    leases.claude.held = true;
    leases.claude.startHeartbeat();
    deps.db = db;
    deps.leases = leases;
    deps.attempt.turnId = identity.turnId;
    deps.attempt.executionGeneration = executionGeneration;
    deps.input = { ...deps.input, ...identity, attemptId } as never;
    refuseCredentialCleanup(deps, new Error("sandbox did not answer"));

    // The person answers, so the turn continues in a new attempt.
    await shared!.admin`
      update session_turns set execution_generation = execution_generation + 1
      where id = ${identity.turnId}::uuid`;
    try {
      expect(await place(executionGeneration + 1)).toMatchObject({ kind: "lease_busy" });
      await finalizeTurnAttempt(deps).catch(() => undefined);
      expect(await place(executionGeneration + 1)).toMatchObject({
        kind: "run",
        connectionId: placed.connectionId,
      });
    } finally {
      leases.claude.stopHeartbeat();
    }
  }, 60_000);
});
