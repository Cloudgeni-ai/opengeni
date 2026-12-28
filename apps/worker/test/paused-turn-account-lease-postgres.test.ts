// A turn that pauses for a person, or ends another way, keeps its model account
// lease only until its last usage writes. Its answer starts a new attempt that
// needs that lease, so neither sandbox cleanup that waits nor one that fails may
// hold it. Real PostgreSQL in the production RLS posture and the production
// finalizer.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  acceptSessionHumanInputResponse,
  acquireSubscriptionTurnLease,
  advanceWorkspaceGeneration,
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  connectSubscriptionCoreAntigravityConnection,
  createDb,
  createSession,
  ensureManagedAccessForUser,
  expireSessionHumanInputRequest,
  initializeSessionStartAtomically,
  readSubscriptionCoreTurnIdentity,
  requestSessionTurnRecovery,
  subscriptionCoreTurnActor,
  withRlsContext,
  withSessionRlsActorContext,
} from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import {
  createSandboxClientForBackend,
  normalizeRunCredentialsResolution,
  runCredentialRoot,
} from "@opengeni/runtime";
import { materializeRunCredentials } from "@opengeni/runtime/sandbox";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createTurnCredentialLeases,
  type TurnCredentialLeases,
} from "../src/activities/agent-turn/credential-leases";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { subscriptionTurnLeaseHolderId } from "../src/activities/agent-turn/subscription-lease";
import {
  createTurnContext,
  type SubscriptionCoreTurn,
} from "../src/activities/agent-turn/turn-context";
import type { RunAgentTurnResult } from "../src/activities/types";

setDefaultTimeout(120_000);
let fixture: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
const sessionIds: string[] = [];

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("paused-turn-lease");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  fixture = acquired;
  app = createDb(fixture.appUrl, { searchPath: fixture.schema });
}, 180_000);

afterAll(async () => {
  for (const id of sessionIds) rmSync(runCredentialRoot(id), { recursive: true, force: true });
  await app?.close();
  await fixture?.release();
}, 60_000);

const PROVIDERS = ["codex", "xai", "antigravity", "claude"] as const;
type Provider = (typeof PROVIDERS)[number];
type Turn = Awaited<ReturnType<typeof runningTurn>>;

/** A person's session whose only turn is running, with their `provider` account. */
async function runningTurn(provider: Provider) {
  const userId = `paused-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const accountId = (
    await ensureManagedAccessForUser(app.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Paused turn",
    })
  ).defaultAccountId!;
  const [membership] = await fixture.admin<{ id: string }[]>`
    select personal_workspace_id::text as id from organization_memberships
    where account_id = ${accountId}::uuid and subject_id = ${subjectId}`;
  const workspaceId = membership!.id;
  const connectionId = await connect({ accountId, workspaceId, subjectId }, provider);
  const session = await withSessionRlsActorContext({ subjectId }, async () => {
    const created = await createSession(app.db, {
      accountId,
      workspaceId,
      subjectId,
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      initialMessage: "Deploy the release",
      visibility: "user_private",
    });
    await initializeSessionStartAtomically(app.db, {
      accountId,
      workspaceId,
      sessionId: created.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    return created;
  });
  sessionIds.push(session.id);
  const attemptId = crypto.randomUUID();
  const workflowRunId = crypto.randomUUID();
  const dispatchId = `dispatch-${crypto.randomUUID()}`;
  const claim = await claimSessionWorkForAttempt(app.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId,
    attemptId,
    dispatchId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.action}`);
  return {
    accountId,
    workspaceId,
    subjectId,
    connectionId,
    sessionId: session.id,
    sandboxGroupId: session.sandboxGroupId,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
    workflowRunId,
    dispatchId,
  };
}

/** The turn ends asking a person a question (request_human_input). Returns
 * a function that answers it, as the person does, and gives the answer's event. */
async function askPerson(
  turn: Turn,
  expiresAt: Date | null = null,
): Promise<() => Promise<string>> {
  const requestId = crypto.randomUUID();
  const questions = [
    {
      id: "environment",
      kind: "single_select" as const,
      prompt: "Which environment should I deploy to?",
      options: [
        { id: "staging", label: "Staging" },
        { id: "production", label: "Production" },
      ],
      required: true,
      allowOther: false,
    },
  ];
  const settled = await applySessionTurnSettlement(app.db, turn.workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: turn.turnId,
    runState: {
      serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
      pendingApprovals: [],
      humanInputRequests: [
        {
          id: requestId,
          toolCallId: "human-call-1",
          questions,
          allowSkip: false,
          expiresAt,
        },
      ],
    },
    events: [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: requestId,
            questions,
            allowSkip: false,
            expiresAt: expiresAt?.toISOString() ?? null,
          },
        },
      },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
  return async () => {
    const answered = await acceptSessionHumanInputResponse(app.db, {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      requestId,
      response: {
        outcome: "answered",
        answers: [{ questionId: "environment", values: ["staging"] }],
      },
      respondedBy: turn.subjectId,
      clientEventId: crypto.randomUUID(),
    });
    if (answered.action !== "accepted") throw new Error(`answer not accepted: ${answered.action}`);
    return answered.event.id;
  };
}

/** The question of the paused turn runs out, as the session workflow has it. */
async function expireQuestion(turn: Turn): Promise<string> {
  const [request] = await fixture.admin<{ id: string }[]>`
    select id::text as id from session_human_input_requests
    where session_id = ${turn.sessionId}::uuid`;
  const expired = await expireSessionHumanInputRequest(app.db, {
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    sessionId: turn.sessionId,
    requestId: request!.id,
  });
  if (expired.action !== "accepted") throw new Error(`question not expired: ${expired.action}`);
  return expired.event.id;
}

type LocalBox = {
  exec: (args: { cmd: string }) => Promise<{ stdout: string }>;
  close: () => Promise<void>;
};

/** Runs `use` on a real box of the local backend. */
async function withLocalBox(use: (box: LocalBox) => Promise<void>): Promise<void> {
  const client = createSandboxClientForBackend(
    "local",
    testSettings({ sandboxBackend: "local" }),
  ) as unknown as { create: (manifest: object) => Promise<LocalBox> };
  const box = await client.create({});
  try {
    await use(box);
  } finally {
    await box.close();
  }
}

/** Writes a turn's run credentials as its setup does: the first write of an
 * attempt removes every earlier attempt's. */
async function writeCredentials(box: LocalBox, turn: Turn, token: string): Promise<void> {
  const owner = {
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    sessionId: turn.sessionId,
  };
  await materializeRunCredentials(
    box as never,
    normalizeRunCredentialsResolution(
      {
        status: "ok",
        ...owner,
        environment: { TOKEN: token },
        files: [{ path: "cloud/token", content: token, mode: "0400" }],
        fileEnvironment: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      owner,
    ),
    {
      sessionId: turn.sessionId,
      attemptId: turn.attemptId,
      executionGeneration: turn.executionGeneration,
      pruneOtherAttempts: true,
    },
  );
}

/** The tokens in the files of every run credential version a chat has. */
async function credentialTokens(box: LocalBox, turn: Turn): Promise<string[]> {
  const { stdout } = await box.exec({
    cmd: `find ${runCredentialRoot(turn.sessionId)}/versions -path '*/files/cloud/token' -exec sh -c 'cat "$1"; echo' _ {} \\; 2>/dev/null || :`,
  });
  return stdout.split("\n").filter(Boolean).sort();
}

/** The answer starts the turn's next attempt. */
async function claimResumed(previous: Turn, answerEventId: string): Promise<Turn> {
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(app.db, previous.workspaceId, {
    sessionId: previous.sessionId,
    workflowId: `session-${previous.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "approval", triggerEventId: answerEventId },
  });
  if (claim.action !== "claimed") throw new Error(`turn was not resumed: ${claim.action}`);
  expect(claim.turn.id).toBe(previous.turnId);
  return {
    ...previous,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
  };
}

async function connect(
  owner: { accountId: string; workspaceId: string; subjectId: string },
  provider: Provider,
): Promise<string> {
  const label = `${provider}-${crypto.randomUUID()}`;
  if (provider === "antigravity") {
    // This provider has only personal accounts.
    const connected = await connectSubscriptionCoreAntigravityConnection(app.db, {
      ...owner,
      encryptionKey: Buffer.alloc(32, 77),
      signIn: {
        subject: label,
        email: `${label}@example.test`,
        expiresAt: new Date(Date.now() + 3_600_000),
        plan: "standard",
        tokens: { accessToken: "access", refreshToken: "refresh", projectId: "project" },
        modelIds: ["antigravity/gemini-3-pro"],
      },
    });
    if (connected.kind !== "connected") throw new Error(`not connected: ${connected.reason}`);
    return connected.id;
  }
  const [row] = await fixture.admin<{ id: string }[]>`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      allow_personal_workspaces, provider_account_id, provider_subject_id, label, expires_at
    ) values (
      ${owner.accountId}::uuid, ${provider}, 'subscription', 'unused', 'shared', 'organization',
      true, ${label}, ${label}, ${label}, now() + interval '1 day'
    ) returning id::text as id`;
  return row!.id;
}

function holderOf(turn: Turn, provider: Provider): string {
  return subscriptionTurnLeaseHolderId(
    provider,
    provider,
    { workflowId: `session-${turn.sessionId}`, attemptId: turn.attemptId },
    turn.turnId,
  );
}

async function turnIdentity(turn: Turn) {
  const identity = await readSubscriptionCoreTurnIdentity(app.db, turn);
  if (!identity) throw new Error("turn identity is missing");
  return identity;
}

async function acquireLease(turn: Turn, provider: Provider) {
  const actor = subscriptionCoreTurnActor(await turnIdentity(turn));
  return await withSessionRlsActorContext(actor, () =>
    withRlsContext(
      app.db,
      { accountId: turn.accountId, workspaceId: turn.workspaceId },
      async (db) =>
        await acquireSubscriptionTurnLease(db, {
          accountId: turn.accountId,
          workspaceId: turn.workspaceId,
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          provider,
          connectionId: turn.connectionId,
          holderId: holderOf(turn, provider),
          generation: turn.executionGeneration,
          ttlMs: 60_000,
        }),
    ),
  );
}

/** Generations of the attempts holding the turn's lease (at most one row). */
async function leaseGenerations(turn: Turn): Promise<number[]> {
  const rows = await fixture.admin<{ generation: string }[]>`
    select generation::text as generation from subscription_leases
    where turn_id = ${turn.turnId}::uuid`;
  return rows.map((row) => Number(row.generation));
}

/** The usage observations of the turn's account, with the write that made each. */
async function quotaWrites(turn: Turn) {
  return (
    await fixture.admin`
      select xmin::text as write, to_jsonb(quota) as observation
      from subscription_connection_quota quota
      where connection_id = ${turn.connectionId}::uuid order by 2::text`
  ).map((row) => ({ ...row }));
}

function heartbeats(leases: TurnCredentialLeases, provider: Provider): boolean {
  return (leases[provider] as unknown as { heartbeatTimer?: unknown }).heartbeatTimer !== undefined;
}

/** The production finalizer of an attempt that holds its model account and has
 * run credentials on `box`. `renewalStops` holds the sandbox writer drain. */
async function finalizer(
  turn: Turn,
  options: {
    provider: Provider;
    status: RunAgentTurnResult["status"];
    box?: LocalBox;
    renewalStops?: () => Promise<void>;
    clear?: () => Promise<void>;
    /** Replaces any other part of the finalizer's input. */
    deps?: (context: ReturnType<typeof createTurnContext>) => Partial<TurnFinalizationDeps>;
  },
) {
  const { provider } = options;
  const { connectionId } = turn;
  const settings = { ...testSettings(), workspaceCaptureEnabled: false };
  const context = createTurnContext({ settings, cancellationRequestedAt: null });
  context.attempt.turnId = turn.turnId;
  context.attempt.executionGeneration = turn.executionGeneration;
  const activities: string[] = [];
  const observability = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    incrementCounter: () => undefined,
    incrementGauge: () => undefined,
    setGauge: () => undefined,
    observeHistogram: () => undefined,
    recordWorkerActivity: (activity: { status: string }) => activities.push(activity.status),
  } as unknown as TurnFinalizationDeps["observability"];
  const leases = createTurnCredentialLeases({
    db: app.db,
    observability,
    accountId: turn.accountId,
    workspaceId: turn.workspaceId,
    codexWorkspaceKey: turn.workspaceId,
    getTurnId: () => turn.turnId,
    getSessionId: () => turn.sessionId,
  });
  if (!(await acquireLease(turn, provider))) throw new Error("lease not acquired");
  const identity = await turnIdentity(turn);
  const lease = leases[provider];
  lease.held = true;
  lease.holderId = holderOf(turn, provider);
  lease.generation = turn.executionGeneration;
  lease.confirmedUntilMs = performance.now() + 60_000;
  lease.useSubscriptionCoreLease(connectionId, subscriptionCoreTurnActor(identity));
  lease.startHeartbeat();
  const core: SubscriptionCoreTurn = {
    identity,
    connectionId,
    placedRefreshGeneration: 1,
    personal: provider === "antigravity",
  };
  context.providerTurn[`${provider}SubscriptionCore`] = core;
  if (provider === "codex") {
    context.providerTurn.effectiveCodexCredentialVersion = 1;
    context.providerTurn.latestCodexUsage = {
      primaryUsedPercent: 42,
      primaryResetAt: new Date(Date.now() + 3_600_000),
      secondaryUsedPercent: 7,
      secondaryResetAt: new Date(Date.now() + 86_400_000),
      checkedAt: new Date(),
    } as typeof context.providerTurn.latestCodexUsage;
  }
  context.renewals.runCredentialSession = options.box ?? null;
  if (options.renewalStops) {
    context.renewals.runCredentialRenewal = {
      stop: options.renewalStops,
    } as unknown as typeof context.renewals.runCredentialRenewal;
  }
  const run = async () => {
    context.control.activityStatus = options.status;
    context.control.acknowledgeQuiescence = options.status === "recovering";
    await finalizeTurnAttempt({
      ...context,
      db: app.db,
      bus: { publish: async () => undefined } as unknown as EventBus,
      objectStorage: null,
      wakeSessionWorkflow: null,
      observability,
      settings,
      input: {
        accountId: turn.accountId,
        workspaceId: turn.workspaceId,
        sessionId: turn.sessionId,
        attemptId: turn.attemptId,
        workflowId: `session-${turn.sessionId}`,
        workflowRunId: turn.workflowRunId,
      },
      dispatchId: turn.dispatchId,
      activityStarted: performance.now(),
      activitySpan: { end: () => undefined },
      sandboxResumeController: new AbortController(),
      cancellationSignal: new AbortController().signal,
      activityContext: { heartbeat: () => undefined },
      requestWorkerDrain: () => undefined,
      leases,
      machineOpObserver: { drainEvents: () => [] },
      stopLeaseHeartbeat: () => undefined,
      turnCompletionMemoryCollector: { schedule: () => undefined },
      noteCancellationRequested: () => undefined,
      requireResolvedSandboxForMutation: () => ({}),
      // The production admission: it refuses an attempt that is no longer the
      // turn's active one before it looks at any sandbox lease.
      runWorkspaceMutationForSandbox: async (
        _sandbox: unknown,
        operation: string,
        write: () => Promise<unknown>,
      ) => {
        if (options.clear) return await options.clear();
        await advanceWorkspaceGeneration(app.db, {
          accountId: turn.accountId,
          workspaceId: turn.workspaceId,
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          executionGeneration: turn.executionGeneration,
          attemptId: turn.attemptId,
          holderId: `turn:${turn.attemptId}`,
          sandboxGroupId: turn.sandboxGroupId,
          expectedEpoch: 1,
          expectedInstanceId: "box",
          operation,
        });
        return await write();
      },
      ...options.deps?.(context),
    } as unknown as TurnFinalizationDeps);
  };
  return { run, leases, activities };
}

/** The attempt's tools, which have stopped once `stopped` resolves. */
function withToolFence(
  context: ReturnType<typeof createTurnContext>,
  stopped: () => Promise<void>,
): Partial<TurnFinalizationDeps> {
  return {
    eventing: {
      ...context.eventing,
      toolCancellationFenceRef: {
        current: { cancel: () => undefined, waitForQuiescence: stopped } as never,
      },
    },
  };
}

describe("a turn paused for a person gives its model account to the resumed attempt", () => {
  for (const provider of PROVIDERS) {
    test(`${provider}: after a cleanup the workspace admission refuses`, async () => {
      await withLocalBox(async (box) => {
        const turn = await runningTurn(provider);
        await writeCredentials(box, turn, "paused-token");
        const finalization = await finalizer(turn, { provider, status: "requires_action", box });
        const answer = await askPerson(turn);
        await finalization.run();

        expect(heartbeats(finalization.leases, provider)).toBe(false);
        expect(await leaseGenerations(turn)).toEqual([]);
        expect(await credentialTokens(box, turn)).toEqual([]);
        expect(finalization.activities).toEqual(["requires_action"]);
        if (provider === "codex") {
          // The last usage of the paused attempt is still recorded.
          const quota = await fixture.admin`
            select 1 from subscription_connection_quota
            where connection_id = ${turn.connectionId}::uuid`;
          expect(quota).toHaveLength(1);
        }

        const resumed = await claimResumed(turn, await answer());
        expect(await acquireLease(resumed, provider)).not.toBeNull();
      });
    });

    for (const waitsFor of ["a tool", "its sandbox cleanup"] as const) {
      test(`${provider}: while ${waitsFor} has not stopped`, async () => {
        const turn = await runningTurn(provider);
        let release!: () => void;
        let reach!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const reached = new Promise<void>((resolve) => (reach = resolve));
        const hold = async () => {
          reach();
          await released;
        };
        const finalization = await finalizer(turn, {
          provider,
          status: "requires_action",
          ...(waitsFor === "a tool"
            ? { deps: (context) => withToolFence(context, hold) }
            : { renewalStops: hold }),
        });
        const answer = await askPerson(turn);
        const finished = finalization.run();
        try {
          await reached;
          const resumed = await claimResumed(turn, await answer());
          expect(heartbeats(finalization.leases, provider)).toBe(false);
          expect(await acquireLease(resumed, provider)).not.toBeNull();
          release();
          await finished;
          // The paused attempt's late cleanup leaves the resumed one's lease.
          expect(await leaseGenerations(turn)).toEqual([resumed.executionGeneration]);
        } finally {
          release();
          await finished;
        }
      });
    }
  }
});

test("the resumed attempt keeps its credentials and account while the paused one still cleans up", async () => {
  await withLocalBox(async (box) => {
    const turn = await runningTurn("codex");
    await writeCredentials(box, turn, "paused-token");
    let release!: () => void;
    let reach!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (reach = resolve));
    const finalization = await finalizer(turn, {
      provider: "codex",
      status: "requires_action",
      box,
      renewalStops: async () => {
        reach();
        await released;
      },
    });
    const answer = await askPerson(turn);
    const finished = finalization.run();
    try {
      await reached;
      const usage = await quotaWrites(turn);
      expect(usage).toHaveLength(1);
      const resumed = await claimResumed(turn, await answer());
      expect(await acquireLease(resumed, "codex")).not.toBeNull();
      await writeCredentials(box, resumed, "resumed-token");
      release();
      await finished;

      expect(finalization.activities).toEqual(["requires_action"]);
      expect(await credentialTokens(box, turn)).toEqual(["resumed-token"]);
      const { stdout } = await box.exec({
        cmd: `cd ${runCredentialRoot(turn.sessionId)} && cat "versions/$(cat current)/files/cloud/token"`,
      });
      expect(stdout).toBe("resumed-token");
      expect(await leaseGenerations(turn)).toEqual([resumed.executionGeneration]);
      // The paused attempt wrote its usage once, before it gave the account up.
      expect(await quotaWrites(turn)).toEqual(usage);
    } finally {
      release();
      await finished;
    }
  });
});

test("a question that expires resumes the turn with its model account", async () => {
  await withLocalBox(async (box) => {
    const turn = await runningTurn("codex");
    await writeCredentials(box, turn, "paused-token");
    const finalization = await finalizer(turn, {
      provider: "codex",
      status: "requires_action",
      box,
    });
    await askPerson(turn, new Date(Date.now() + 1_000));
    await finalization.run();
    await Bun.sleep(1_100);
    const expired = await expireQuestion(turn);
    const resumed = await claimResumed(turn, expired);
    expect(await acquireLease(resumed, "codex")).not.toBeNull();
  });
});

describe("a finalization that fails anywhere stops renewing the lease", () => {
  const failures: Record<string, NonNullable<Parameters<typeof finalizer>[1]["deps"]>> = {
    "before its cleanup": (context) => ({
      eventing: {
        ...context.eventing,
        backgroundEventsSettled: async () => {
          throw new Error("events failed");
        },
      },
    }),
    "before its monitor": (context) => ({
      eventing: {
        ...context.eventing,
        heartbeat: {
          run: () => {
            throw new Error("heartbeat failed");
          },
          close: () => undefined,
        },
      } as never,
    }),
    "in its last steps": () => ({
      stopLeaseHeartbeat: () => {
        throw new Error("sandbox heartbeat failed");
      },
    }),
  };
  for (const [name, deps] of Object.entries(failures)) {
    for (const status of ["idle", "requires_action"] as const) {
      test(`${name}, ${status}`, async () => {
        const turn = await runningTurn("codex");
        const finalization = await finalizer(turn, { provider: "codex", status, deps });
        await finalization.run().catch(() => undefined);
        expect(heartbeats(finalization.leases, "codex")).toBe(false);
      });
    }
  }

  test("and keeps the lease to its expiry while a tool may still call the provider", async () => {
    const turn = await runningTurn("codex");
    const finalization = await finalizer(turn, {
      provider: "codex",
      status: "failed",
      deps: (context) =>
        withToolFence(context, async () => {
          throw new Error("a tool did not stop");
        }),
    });
    await finalization.run().catch(() => undefined);
    expect(heartbeats(finalization.leases, "codex")).toBe(false);
    expect(await leaseGenerations(turn)).toEqual([turn.executionGeneration]);
  });
});

test("a recovering turn clears its credentials and confirms it stopped", async () => {
  await withLocalBox(async (box) => {
    const turn = await runningTurn("codex");
    await writeCredentials(box, turn, "recovering-token");
    const finalization = await finalizer(turn, { provider: "codex", status: "recovering", box });
    const recovery = await requestSessionTurnRecovery(app.db, turn.workspaceId, {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      triggerEventId: turn.triggerEventId,
      attemptId: turn.attemptId,
      reason: "test",
    } as never);
    expect(recovery.action).toBe("recovering");
    await finalization.run();

    expect(await credentialTokens(box, turn)).toEqual([]);
    expect(heartbeats(finalization.leases, "codex")).toBe(false);
    expect(await leaseGenerations(turn)).toEqual([]);
    const [attempt] = await fixture.admin<{ quiesced: boolean }[]>`
      select quiesced_at is not null as quiesced from session_turn_attempts
      where id = ${turn.attemptId}::uuid`;
    expect(attempt?.quiesced).toBe(true);
    expect(finalization.activities).toEqual(["recovering"]);
  });
});

for (const provider of PROVIDERS) {
  // A paused turn has given its account up by then; an idle one does it after.
  for (const status of ["requires_action", "idle"] as const) {
    test(`${provider}: a failed cleanup gives the lease up, ${status}`, async () => {
      const turn = await runningTurn(provider);
      const finalization = await finalizer(turn, {
        provider,
        status,
        box: {} as LocalBox,
        clear: async () => {
          throw new Error("sandbox is gone");
        },
      });
      if (status === "requires_action") await askPerson(turn);
      await finalization.run();
      expect(heartbeats(finalization.leases, provider)).toBe(false);
      expect(await leaseGenerations(turn)).toEqual([]);
      expect(finalization.activities).toEqual(["cleanup_failed"]);
    });
  }
}
