import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import postgres from "postgres";
import { testSettings } from "@opengeni/testing/settings";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  AgentEvent,
  AgentUpdateStage,
  ControlRequest,
  ControlResponse,
  ErrorCode,
  GoingOfflineReason,
  Hello,
} from "@opengeni/agent-proto";
import { signDelegatedAccessToken, type Permission } from "@opengeni/contracts";
import {
  activateBrowserSession,
  advanceEnrollmentAgentUpdate,
  claimEnrollmentConnection,
  claimSessionWorkForAttempt,
  beginEnrollmentAgentUpdate,
  createDb,
  createEnrollment,
  createSandbox,
  createScheduledTask,
  createSandboxEnrollment,
  createSession,
  getEnrollment,
  initializeSessionStartAtomically,
  listSandboxes,
  prepareBrowserSessionCreate,
  revokeEnrollment,
  recordEnrollmentExpiredCredentials,
  touchEnrollmentLastSeen,
  setActiveSandbox,
  transitionSessionVisibility,
  type Database,
  type DbClient,
  SessionMissingFromWorkspaceError,
} from "@opengeni/db";
import * as opengeniDb from "@opengeni/db";
import { subjectFor } from "@opengeni/runtime";
import { createApp } from "../src/app";
import type { AppDependencies, SessionWorkflowClient } from "@opengeni/core";
import {
  handleAgentEventPayload,
  handleHelloPayload,
  startMetricsIngestion,
} from "../src/sandbox/metrics-ingestion";
import { agentVersionState, machineUpdateBlockedReason } from "../src/sandbox/machines";
import {
  connectedMachineBrowserClosingNotice,
  createAutomaticAgentUpdater,
} from "../src/sandbox/agent-update";
import { createPublishedAgentReleases, sourceTreeAgentVersion } from "../src/sandbox/agent-release";

test("a failed attempt at a release newer than the target no longer reads as a failed update", () => {
  const failed = {
    operationId: "00000000-0000-4000-8000-000000000001",
    status: "failed" as const,
    targetVersion: "0.1.152",
    expectedBinarySha256: null,
    errorCode: "manifest_download_failed",
    blockers: [],
    retryable: true,
    rolledBack: false,
    connectionInstanceId: "current",
    connectionGeneration: 1,
    requestedAt: "2026-11-05T10:41:00.000Z",
    updatedAt: "2026-11-05T10:41:05.000Z",
    completedAt: "2026-11-05T10:41:05.000Z",
  };
  // It tried 0.1.152 before it was published; updates now target 0.1.150.
  expect(agentVersionState("0.1.150", "0.1.150", failed)).toBe("current");
  expect(agentVersionState("0.1.149", "0.1.150", failed)).toBe("outdated");
  // A failure at the release still targeted remains a failure.
  expect(agentVersionState("0.1.150", "0.1.152", failed)).toBe("update_failed");
});

test("whole-app update bootstrap gate admits fixed Mac builds and preserves other platforms", () => {
  const blocked = (os: "macos" | "windows" | "linux", agentVersion: string | null) =>
    machineUpdateBlockedReason({ os, agentVersion, agentCapabilities: {} });
  for (const version of [null, "development", "0.1.27", "0.1.28", "0.1.29-beta.1"]) {
    expect(blocked("macos", version)).toContain("official Mac installer");
  }
  for (const version of ["0.1.29", "0.1.30", "0.2.0", "1.0.0"]) {
    expect(blocked("macos", version)).toBeNull();
  }
  expect(blocked("linux", "0.1.27")).toBeNull();
  expect(blocked("windows", "0.1.27")).toBeNull();
});

// Track started ingestion consumers so afterEach can unsubscribe them (each test
// uses its own bus, but cleaning up keeps subscriptions from leaking).
const ingestionStoppers: Array<() => void> = [];

// M10 — the Machines DASHBOARD + per-machine metrics-series ROUTES, driven
// end-to-end through createApp + the REAL packages/db on a THROWAWAY postgres
// (mirrors enrollment-routes / fleet-tools). The selfhosted control plane is an
// in-memory MemoryEventBus responder (ping → online) + the same bus drives the
// metrics-INGESTION consumer via emitAgentEvent (a heartbeat AgentEvent), so the
// machines endpoint returns the contract shape across states with REAL metrics.
//
// Proves:
//   - GET /machines: the workspace's enrolled selfhosted machine (online, with
//     latest metrics + sharedSessionCount) and, with ?sessionId, the synthetic
//     Modal group entry (isSessionGroup:true) + the active pointer.
//   - state matrix: online (consent + display) vs consent_required vs offline.
//   - metrics ingestion → the latest row surfaces in the response.
//   - GET /metrics/series: the downsampled series.
//   - flag OFF → 404; cross-workspace bearer → 403; unknown machine series → 404.

const DELEGATION_SECRET = "m10-delegation-secret";
const CONNECTION_INSTANCE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

const settings = testSettings({
  productAccessMode: "managed",
  authRequired: false,
  delegationSecret: DELEGATION_SECRET,
  sandboxSelfhostedEnabled: true,
  selfhostedRelayUrl: "wss://relay.example",
});

/** A MemoryEventBus whose responder answers ping → online for the agent subject
 *  (online=false registers no responder → offline). */
function busWithAgent(opts: {
  workspaceId: string;
  agentId: string;
  online: boolean;
  onRequest?: (request: ControlRequest) => void;
  /** Refuse update requests the way the agent does, instead of accepting. */
  updateRefusal?: { failureCode: string; retryable: boolean };
}): MemoryEventBus {
  const bus = new MemoryEventBus();
  if (!opts.online) {
    return bus;
  }
  bus.subscribeRequests(
    subjectFor(opts.workspaceId, opts.agentId, CONNECTION_INSTANCE_ID),
    (payload) => {
      const req = ControlRequest.decode(payload);
      opts.onRequest?.(req);
      const op = req.op;
      const refusal = op?.$case === "agentUpdateApply" ? opts.updateRefusal : undefined;
      const res: ControlResponse = refusal
        ? {
            requestId: req.requestId,
            error: {
              code: refusal.retryable
                ? ErrorCode.ERROR_CODE_DRAINING
                : ErrorCode.ERROR_CODE_PROTOCOL,
              message: `self-update request rejected: ${refusal.failureCode}`,
              retryable: refusal.retryable,
              detail: { failure_code: refusal.failureCode },
            },
          }
        : op?.$case === "ping"
          ? {
              requestId: req.requestId,
              result: {
                $case: "ping",
                ping: { nonce: op.ping.nonce, agentMonotonicMs: "0", controlReplayTokens: [] },
              },
            }
          : op?.$case === "agentUpdateApply"
            ? {
                requestId: req.requestId,
                result: {
                  $case: "agentUpdateApply",
                  agentUpdateApply: {
                    accepted: true,
                    operationId: op.agentUpdateApply.operationId,
                    currentVersion: op.agentUpdateApply.expectedCurrentVersion,
                    currentSha256: op.agentUpdateApply.expectedCurrentSha256,
                    targetVersion: op.agentUpdateApply.targetVersion,
                  },
                },
              }
            : {
                requestId: req.requestId,
                error: { code: 0, message: "unsupported", retryable: false, detail: {} },
              };
      return ControlResponse.encode(res).finish();
    },
  );
  return bus;
}

async function claimConnection(workspaceId: string, enrollmentId: string): Promise<void> {
  const claimed = await claimEnrollmentConnection(db, {
    workspaceId,
    enrollmentId,
    credentialGeneration: 1,
    connectionInstanceId: CONNECTION_INSTANCE_ID,
    leaseMs: 20_000,
  });
  expect(claimed.claimed).toBe(true);
}

async function waitForValue<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await read();
    if (matches(value)) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

class SlowProbeBus extends MemoryEventBus {
  startedSubjects: string[] = [];
  completed = 0;
  maxInFlight = 0;
  private inFlight = 0;

  constructor(private readonly delayMs: number) {
    super();
  }

  getRequestConnection(): ReturnType<MemoryEventBus["getRequestConnection"]> {
    return {
      request: async (subject, payload) => {
        this.startedSubjects.push(subject);
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        const { requestId } = ControlRequest.decode(payload);
        await new Promise<void>((resolve) => setTimeout(resolve, this.delayMs));
        this.inFlight -= 1;
        this.completed += 1;
        return {
          data: ControlResponse.encode({
            requestId,
            error: {
              code: 4,
              message: "probe timed out",
              retryable: true,
              detail: {},
            },
          }).finish(),
        };
      },
    };
  }
}

/** Build + emit a heartbeat AgentEvent carrying a metrics sample, driving the
 *  in-process ingestion consumer (started by createApp). */
async function emitHeartbeat(
  bus: MemoryEventBus,
  workspaceId: string,
  agentId: string,
  cpuPct: number,
): Promise<void> {
  // A reconnect claims authority before publishing its first heartbeat. Repeating
  // the same instance is a lease renewal; after GoingOffline it is a new claim.
  await claimConnection(workspaceId, agentId);
  const event = AgentEvent.encode({
    agentId,
    event: {
      $case: "heartbeat",
      heartbeat: {
        seq: "1",
        uptimeMs: "1000",
        activeSessions: 0,
        draining: false,
        metrics: {
          sampledAtMs: String(Date.now()),
          cpuPercent: cpuPct,
          load1: 0.5,
          load5: 0.4,
          load15: 0.3,
          memUsedBytes: "1024",
          memTotalBytes: "4096",
          diskUsedBytes: "2048",
          diskTotalBytes: "8192",
          runQueue: 1,
          gpus: [],
        },
      },
    },
  }).finish();
  await bus.emitAgentEvent(
    `agent.${workspaceId}.${agentId}.connection.${CONNECTION_INSTANCE_ID}.events`,
    event,
  );
  await waitForValue(
    async () => {
      const [sample] = await admin<Array<{ cpuPercent: string | number | null }>>`
        select cpu_percent as "cpuPercent"
        from machine_metrics_latest
        where enrollment_id = ${agentId}
      `;
      return sample?.cpuPercent ?? null;
    },
    (value) => Number(value) === cpuPct,
    `heartbeat metrics for enrollment ${agentId}`,
  );
}

async function emitHeartbeatWithoutMetrics(
  bus: MemoryEventBus,
  workspaceId: string,
  agentId: string,
): Promise<void> {
  const event = AgentEvent.encode({
    agentId,
    event: {
      $case: "heartbeat",
      heartbeat: {
        seq: "2",
        uptimeMs: "2000",
        activeSessions: 0,
        draining: false,
      },
    },
  }).finish();
  await bus.emitAgentEvent(
    `agent.${workspaceId}.${agentId}.connection.${CONNECTION_INSTANCE_ID}.events`,
    event,
  );
  await waitForValue(
    () => getEnrollment(db, workspaceId, agentId),
    (enrollment) => enrollment?.lastSeenAt != null,
    `heartbeat liveness for enrollment ${agentId}`,
  );
}

/** Emit a clean GoingOffline AgentEvent, driving the ingestion consumer to stamp
 *  the enrollment's clean going-offline marker. */
async function emitGoingOffline(
  bus: MemoryEventBus,
  workspaceId: string,
  agentId: string,
  reason: GoingOfflineReason,
): Promise<void> {
  const event = AgentEvent.encode({
    agentId,
    event: { $case: "goingOffline", goingOffline: { reason } },
  }).finish();
  await bus.emitAgentEvent(
    `agent.${workspaceId}.${agentId}.connection.${CONNECTION_INSTANCE_ID}.events`,
    event,
  );
  await waitForValue(
    () => getEnrollment(db, workspaceId, agentId),
    (enrollment) => enrollment?.wentOfflineAt != null,
    `going-offline marker for enrollment ${agentId}`,
  );
}

function appFor(bus: MemoryEventBus, overrides: Partial<AppDependencies> = {}) {
  const noop = async () => {};
  const workflowClient = {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
  const deps: AppDependencies = {
    settings,
    db,
    bus: bus as never,
    workflowClient,
    managedAuth: null,
    ...overrides,
  };
  // Mirror startApi: start the metrics-ingestion consumer when the flag is on, so
  // emitHeartbeat actually lands rows (the route test exercises ingestion + read).
  const effectiveSettings = overrides.settings ?? settings;
  if (effectiveSettings.sandboxSelfhostedEnabled) {
    ingestionStoppers.push(startMetricsIngestion({ db, bus, observability: undefined }));
  }
  return createApp(deps);
}

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [a] = await admin<
    { id: string }[]
  >`insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<
    { id: string }[]
  >`insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id };
}

async function seedCrossWorkspaceScopedMachine(scope: "organization" | "user") {
  const { accountId, workspaceId: originWorkspaceId } = await freshWorkspace();
  const [target] = await admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${accountId}, ${`${scope} target`}) returning id
  `;
  const targetWorkspaceId = target!.id;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${targetWorkspaceId}, ${accountId})
  `;
  await admin`
    insert into organization_memberships (
      account_id, subject_id, status, personal_workspace_id, authorization_revision
    ) values (${accountId}, 'user-m10', 'active', ${originWorkspaceId}, 1)
  `;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id) values
      (${accountId}, ${originWorkspaceId}, 'user-m10'),
      (${accountId}, ${targetWorkspaceId}, 'user-m10')
  `;
  const machine = await admin.begin(async (tx) => {
    await tx`select
      set_config('opengeni.account_id', ${accountId}, true),
      set_config('opengeni.workspace_id', ${originWorkspaceId}, true),
      set_config('opengeni.subject_id', 'user-m10', true),
      set_config('opengeni.initiating_human_subject_id', 'user-m10', true)`;
    const [row] = await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
      select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
      from finalize_scoped_enrollment(
        ${accountId}::uuid, ${originWorkspaceId}::uuid, ${scope},
        ${`ed25519:${crypto.randomUUID()}`}, true, true, 'linux', 'x86_64',
        ${`${scope} machine`}, ${scope === "organization"}
      )
    `;
    return row!;
  });
  await admin`update enrollments set last_seen_at = now() where id = ${machine.enrollmentId}`;
  await claimConnection(originWorkspaceId, machine.enrollmentId);
  return {
    accountId,
    originWorkspaceId,
    targetWorkspaceId,
    enrollmentId: machine.enrollmentId,
    sandboxId: machine.sandboxId,
  };
}

async function bearer(
  accountId: string,
  workspaceId: string,
  permissions: Permission[],
): Promise<string> {
  return await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId,
    workspaceId,
    subjectId: "user-m10",
    subjectLabel: "M10 User",
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("machines-routes");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[machines-routes] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterEach(() => {
  while (ingestionStoppers.length > 0) {
    ingestionStoppers.pop()?.();
  }
});

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

type SeedOpts = {
  os?: "macos" | "linux" | "windows";
  online?: boolean;
  hasDisplay?: boolean;
  allowScreenControl?: boolean;
  sandboxBackend?: "modal" | "none" | "selfhosted";
};
async function seed(opts: SeedOpts = {}) {
  const { accountId, workspaceId } = await freshWorkspace();
  const session = await createSession(db, {
    accountId,
    workspaceId,
    initialMessage: "hi",
    resources: [],
    metadata: {},
    model: "gpt-test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: opts.sandboxBackend ?? "modal",
  });
  const enrollment = await createEnrollment(db, {
    accountId,
    workspaceId,
    pubkey: `ed25519:${crypto.randomUUID()}`,
    exposure: "whole-machine",
    hasDisplay: opts.hasDisplay ?? true,
    allowScreenControl: opts.allowScreenControl ?? true,
    os: opts.os ?? "linux",
    arch: "x86_64",
  });
  await admin`update enrollments set last_seen_at = now() where id = ${enrollment.id}`;
  const sandbox = await createSandbox(db, {
    accountId,
    workspaceId,
    kind: "selfhosted",
    name: "my-laptop",
    enrollmentId: enrollment.id,
  });
  if (opts.online ?? true) {
    await claimConnection(workspaceId, enrollment.id);
  }
  const bus = busWithAgent({ workspaceId, agentId: enrollment.id, online: opts.online ?? true });
  return { accountId, workspaceId, session, enrollment, sandbox, bus };
}

/** A managed browser bound to its controller on one Connected Machine. */
async function openManagedBrowser(
  scope: { accountId: string; workspaceId: string; sessionId: string },
  sandboxId: string,
): Promise<string> {
  const operationId = crypto.randomUUID();
  const prepared = await prepareBrowserSessionCreate(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    associatedSessionId: scope.sessionId,
    actorSubjectId: "user:test",
    name: "Machine browser",
    initialUrl: "https://example.com/",
    placement: { kind: "connected_machine", sandboxId },
    driverId: "opengeni.cdp.v1",
    engine: "chromium",
    headless: false,
    identityId: null,
    baseRevisionId: null,
  });
  await activateBrowserSession(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    browserSessionId: prepared.session.id,
    controller: {
      controllerId: "browserd:test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: "placement:test",
    },
    engineVersion: "151.0.7922.108",
  });
  return prepared.session.id;
}

describe("M10 GET /machines — dashboard list + states + metrics", () => {
  test("the owner's human move request consents to a running personal-machine route", async () => {
    if (!available) return;
    const {
      accountId,
      originWorkspaceId,
      targetWorkspaceId: workspaceId,
      enrollmentId,
    } = await seedCrossWorkspaceScopedMachine("user");
    await admin`insert into session_tenancy_activations(account_id, activation_version, inventory_digest, parity_digest, activated_by)
      values (${accountId}, 1, ${"a".repeat(64)}, ${"b".repeat(64)}, 'machine-move-test')`;
    await admin`update enrollments set workspace_root = '/srv/build', connection_lease_expires_at = now() + interval '1 hour'
      where id = ${enrollmentId}`;
    const [sandbox] = await admin<
      Array<{ id: string }>
    >`select id from sandboxes where enrollment_id = ${enrollmentId}`;
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "Run the build",
      resources: [],
      metadata: {},
      model: "gpt-test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: "user-m10" },
      subjectId: "user-m10",
      visibility: "workspace_shared",
    });
    await initializeSessionStartAtomically(db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "medium",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claimed.action).toBe("claimed");
    const app = appFor(
      busWithAgent({ workspaceId: originWorkspaceId, agentId: enrollmentId, online: true }),
    );
    const response = await app.request(
      `/v1/workspaces/${workspaceId}/sessions/${session.id}/active-sandbox`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await bearer(accountId, workspaceId, ["sessions:control"])}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: sandbox!.id }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ swapped: true, activeSandboxId: sandbox!.id });
    const receipts = await admin`select consent.consenting_subject_id, binding.attempt_id
      from session_turn_machine_consents consent join session_attempt_machine_consents binding on binding.consent_id = consent.id
      where consent.session_id = ${session.id}`;
    expect([...receipts]).toEqual([{ consenting_subject_id: "user-m10", attempt_id: attemptId }]);
  }, 120_000);
  // An agent may repoint another chat it controls (a child it started, say).
  // That move is made as the caller's own subject, exactly as before; only a
  // move of the agent's own chat acts for the person who started its turn.
  test("an agent's swap of another chat it may control reaches the move", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, sandbox, bus } = await seed({
      sandboxBackend: "none",
    });
    const chat = async (initialMessage: string) => {
      const created = await createSession(db, {
        accountId,
        workspaceId,
        initialMessage,
        resources: [],
        metadata: {},
        model: "gpt-test",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: "user-m10" },
        subjectId: "user-m10",
        visibility: "workspace_shared",
      });
      await initializeSessionStartAtomically(db, {
        accountId,
        workspaceId,
        sessionId: created.id,
        reasoningEffortFallback: "medium",
        createdEventPayload: {},
      });
      return created;
    };
    const caller = await chat("start a helper");
    const other = await chat("helper");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: caller.id,
      workflowId: `session-${caller.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("test attempt was not claimed");
    const agentToken = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "agent_attempt",
      sessionId: caller.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const swapOther = async () => {
      const response = await appFor(bus).request(
        `/v1/workspaces/${workspaceId}/sessions/${other.id}/active-sandbox`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
          body: JSON.stringify({ target: sandbox.id }),
        },
      );
      return { status: response.status, body: (await response.json()) as unknown };
    };
    // Every refusal the move can return is a typed answer, never a 500: this
    // machine has not reported its workspace root yet.
    expect(await swapOther()).toMatchObject({
      status: 200,
      body: { swapped: false, code: "workspace_root_unavailable" },
    });
    await admin`update enrollments set workspace_root = '/home/user/project'
      where id = ${enrollment.id}`;
    expect(await swapOther()).toMatchObject({
      status: 200,
      body: { swapped: true, activeSandboxId: sandbox.id },
    });
  }, 60_000);

  // The route is registered before the session middleware, so it authorizes
  // every caller itself: a person whom the host denies control of the chat is
  // refused before the move.
  test("a person's swap passes session authorization before the move", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox, bus } = await seed({
      sandboxBackend: "none",
    });
    await admin`update enrollments set workspace_root = '/home/user/project'
      where id = ${enrollment.id}`;
    const asked: Array<{ operation: string; actor: unknown; target: unknown }> = [];
    let allowed = false;
    const app = appFor(bus, {
      sessionAuthorization: {
        authorizeSession: async ({ operation, actor, target }) => {
          asked.push({ operation, actor, target });
          return allowed ? { allowed: true } : { allowed: false, reason: "forbidden" };
        },
      },
    });
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["sessions:control"])}`;
    const swap = async () => {
      const response = await app.request(
        `/v1/workspaces/${workspaceId}/sessions/${session.id}/active-sandbox`,
        {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({ target: sandbox.id }),
        },
      );
      return { status: response.status, body: (await response.json()) as unknown };
    };
    expect((await swap()).status).toBe(404);
    expect(asked).toMatchObject([
      {
        operation: "session.control",
        actor: { kind: "subject", subjectId: "user-m10" },
        target: { sessionId: session.id },
      },
    ]);
    const [unmoved] = await admin<Array<{ activeSandboxId: string | null }>>`
      select active_sandbox_id as "activeSandboxId" from sessions where id = ${session.id}`;
    expect(unmoved!.activeSandboxId).not.toBe(sandbox.id);
    allowed = true;
    expect(await swap()).toMatchObject({
      status: 200,
      body: { swapped: true, activeSandboxId: sandbox.id },
    });
  }, 60_000);

  test("a backend:none session exposes its machine fleet without a synthetic home", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, sandbox, bus } = await seed({
      sandboxBackend: "none",
    });
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read", "sessions:read"])}`;

    const response = await app.request(
      `/v1/workspaces/${workspaceId}/machines?sessionId=${session.id}`,
      { headers: { authorization: auth } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      activeSandboxId: string | null;
      machines: Array<{ sandboxId: string; active: boolean; isSessionGroup: boolean }>;
    };
    expect(body.activeSandboxId).toBeNull();
    expect(body.machines).toEqual([
      expect.objectContaining({ sandboxId: sandbox.id, active: false, isSessionGroup: false }),
    ]);
  }, 60_000);

  test("a session deleted while the list reads it is not found, not a server error", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, bus } = await seed({ sandboxBackend: "none" });
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read", "sessions:read"])}`;
    // The session read loads the row, then evaluates its control in a later
    // statement. A deletion that commits in between leaves the control read
    // without the session, which is what this read then throws.
    const read = spyOn(opengeniDb, "getSessionForSubject").mockImplementationOnce(async () => {
      throw new SessionMissingFromWorkspaceError(session.id);
    });
    try {
      const response = await app.request(
        `/v1/workspaces/${workspaceId}/machines?sessionId=${session.id}`,
        { headers: { authorization: auth } },
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { status: 404, code: "not_found", message: "session not found" },
      });
    } finally {
      read.mockRestore();
    }
  }, 60_000);

  test("a machine-home session exposes the deployment-managed fallback group", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, sandbox, bus } = await seed({
      sandboxBackend: "selfhosted",
    });
    const app = appFor(bus, {
      settings: testSettings({ ...settings, sandboxBackend: "modal" }),
    });
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read", "sessions:read"])}`;

    const response = await app.request(
      `/v1/workspaces/${workspaceId}/machines?sessionId=${session.id}`,
      { headers: { authorization: auth } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      activeSandboxId: string | null;
      machines: Array<{
        sandboxId: string;
        kind: string;
        active: boolean;
        isSessionGroup: boolean;
      }>;
    };
    expect(body.activeSandboxId).toBeNull();
    expect(body.machines).toHaveLength(2);
    expect(body.machines).toContainEqual(
      expect.objectContaining({
        sandboxId: session.sandboxGroupId,
        kind: "modal",
        active: true,
        isSessionGroup: true,
      }),
    );
    expect(body.machines).toContainEqual(
      expect.objectContaining({
        sandboxId: sandbox.id,
        kind: "selfhosted",
        active: false,
        isSessionGroup: false,
      }),
    );
  }, 60_000);

  test("a compute session lists its compute group and never its sandbox enrollment", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, sandbox, bus } = await seed({
      sandboxBackend: "compute",
    });
    await createSandboxEnrollment(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      enrollmentId: crypto.randomUUID(),
      hasDisplay: false,
      workspaceRoot: "/workspace",
    });
    const app = appFor(bus, {
      settings: testSettings({
        ...settings,
        sandboxBackend: "compute",
        computeApiUrl: "http://control.test",
        computeApiKey: "control-key",
        computeLinkUrl: "wss://link.test",
      }),
    });
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read", "sessions:read"])}`;
    for (const query of [`?sessionId=${session.id}`, ""]) {
      const response = await app.request(`/v1/workspaces/${workspaceId}/machines${query}`, {
        headers: { authorization: auth },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        machines: Array<{ sandboxId: string; kind: string; isSessionGroup: boolean }>;
      };
      expect(body.machines).toEqual(
        query
          ? [
              expect.objectContaining({
                sandboxId: session.sandboxGroupId,
                kind: "compute",
                isSessionGroup: true,
              }),
              expect.objectContaining({ sandboxId: sandbox.id, kind: "selfhosted" }),
            ]
          : [expect.objectContaining({ sandboxId: sandbox.id, kind: "selfhosted" })],
      );
    }
  }, 60_000);

  test("an online machine returns the contract shape with latest metrics; ?sessionId adds the synthetic group + active pointer", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox, bus } = await seed();
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;

    // Drive a heartbeat → the ingestion consumer upserts the latest metrics row.
    await emitHeartbeat(bus, workspaceId, enrollment.id, 42.5);
    // A second valid daemon is denied and that safety event remains visible in
    // the ordinary inventory without exposing either process id.
    const duplicate = await claimEnrollmentConnection(db, {
      workspaceId,
      enrollmentId: enrollment.id,
      credentialGeneration: enrollment.credentialGeneration,
      connectionInstanceId: crypto.randomUUID(),
      leaseMs: 20_000,
    });
    expect(duplicate.claimed).toBe(false);

    // Workspace dashboard (no session): just the enrolled machine, null active.
    const wsRes = await app.request(`/v1/workspaces/${workspaceId}/machines`, {
      headers: { authorization: auth },
    });
    expect(wsRes.status).toBe(200);
    const wsBody = (await wsRes.json()) as {
      activeSandboxId: string | null;
      activeEpoch: number;
      machines: Array<{
        sandboxId: string;
        isSessionGroup: boolean;
        kind: string;
        state: string;
        metrics: { cpuPct: number } | null;
        sharedSessionCount: number;
        hasDisplay: boolean;
        allowScreenControl: boolean;
        connectionAuthority: {
          state: string;
          generation: number;
          supersededCount: number;
          duplicateRunnerDeniedCount: number;
        };
      }>;
    };
    expect(wsBody.activeSandboxId).toBeNull();
    expect(wsBody.activeEpoch).toBe(0);
    expect(wsBody.machines.length).toBe(1);
    const machine = wsBody.machines[0]!;
    expect(machine.sandboxId).toBe(sandbox.id);
    expect(machine.isSessionGroup).toBe(false);
    expect(machine.kind).toBe("selfhosted");
    expect(machine.state).toBe("online"); // consent acked + display present
    expect(machine.hasDisplay).toBe(true);
    expect(machine.allowScreenControl).toBe(true);
    expect(machine.connectionAuthority).toEqual({
      state: "active",
      generation: 1,
      supersededCount: 0,
      leaseExpiresAt: expect.any(String),
      duplicateRunnerDeniedCount: 1,
      duplicateRunnerDeniedAt: expect.any(String),
    });
    expect(machine.metrics).not.toBeNull();
    expect(machine.metrics!.cpuPct).toBe(42.5);

    // In-session view additionally requires permission to read the chat.
    const sessRes = await app.request(
      `/v1/workspaces/${workspaceId}/machines?sessionId=${session.id}`,
      {
        headers: {
          authorization: `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read", "sessions:read"])}`,
        },
      },
    );
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      machines: Array<{
        isSessionGroup: boolean;
        kind: string;
        active: boolean;
        sandboxId: string;
      }>;
    };
    const group = sessBody.machines.find((m) => m.isSessionGroup);
    expect(group).toBeDefined();
    expect(group!.kind).toBe("modal");
    expect(group!.active).toBe(true); // null active pointer == the group box
    expect(group!.sandboxId).toBe(session.sandboxGroupId);
    // Both the group box + the enrolled machine are present.
    expect(sessBody.machines.length).toBe(2);
  }, 90_000);

  test("clean going-offline round-trip: online → GoingOffline reads OFFLINE immediately (probe still responds) → heartbeat reads ONLINE again", async () => {
    if (!available) return;
    // seed() stamps a fresh last_seen, so WITHOUT a marker the list reads online.
    // This proves the goodbye marker takes precedence over a still-fresh heartbeat
    // — the #348 fix — through the real ingestion consumer + list derivation.
    const { accountId, workspaceId, enrollment, bus } = await seed();
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
    const stateNow = async (): Promise<string> => {
      const body = (await (
        await app.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        })
      ).json()) as { machines: Array<{ state: string }> };
      return body.machines[0]!.state;
    };

    // 1. Online: last_seen fresh (list is heartbeat-only; no live ping).
    await emitHeartbeat(bus, workspaceId, enrollment.id, 10);
    expect(await stateNow()).toBe("online");

    // 2. Clean GoingOffline → OFFLINE immediately, even though last_seen is
    //    still fresh (the marker wins).
    await emitGoingOffline(
      bus,
      workspaceId,
      enrollment.id,
      GoingOfflineReason.GOING_OFFLINE_REASON_HOST_SHUTDOWN,
    );
    expect(await stateNow()).toBe("offline");

    // 3. A fresh heartbeat clears the marker → ONLINE again (round-trip complete).
    await emitHeartbeat(bus, workspaceId, enrollment.id, 12);
    expect(await stateNow()).toBe("online");
  }, 90_000);

  test("a heartbeat renews runner authority even when optional metrics are absent", async () => {
    if (!available) return;
    const { workspaceId, enrollment, bus } = await seed();
    appFor(bus);
    await admin`update enrollments set last_seen_at = null where id = ${enrollment.id}`;

    await emitHeartbeatWithoutMetrics(bus, workspaceId, enrollment.id);

    const after = await getEnrollment(db, workspaceId, enrollment.id);
    expect(after?.connectionInstanceId).toBe(CONNECTION_INSTANCE_ID);
    expect(after?.connectionLeaseExpiresAt).not.toBeNull();
    expect(after?.lastSeenAt).not.toBeNull();
  }, 90_000);

  test("machine status projects verified credential expiration and clears it after recovery", async () => {
    if (!available) throw new Error("authentication status requires PostgreSQL");
    const { accountId, workspaceId, enrollment, bus } = await seed({ online: false });
    await admin`UPDATE enrollments SET last_seen_at = NULL, connection_lease_expires_at = NULL WHERE id = ${enrollment.id}`;
    await recordEnrollmentExpiredCredentials(db, {
      accountId,
      workspaceId,
      enrollmentId: enrollment.id,
      credentialGeneration: enrollment.credentialGeneration,
    });
    const app = appFor(bus);
    const authorization = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
    const read = async () =>
      (
        await (
          await app.request(`/v1/workspaces/${workspaceId}/machines`, {
            headers: { authorization },
          })
        ).json()
      ).machines[0];
    expect((await read()).connectionAuthority.authenticationError).toBe("credentials_expired");
    await touchEnrollmentLastSeen(db, { accountId, workspaceId, enrollmentId: enrollment.id });
    expect((await read()).connectionAuthority.authenticationError).toBeUndefined();
  }, 60_000);

  test("state matrix: displayed-but-unconsented is ONLINE (view/control decoupled); offline when last_seen is missing", async () => {
    if (!available) return;
    // A displayed machine whose SCREEN CONTROL isn't consented is still ONLINE:
    // compute + read-only viewing work; only INPUT is withheld (surfaced via the
    // separate allowScreenControl field, not by degrading the machine state).
    {
      const { accountId, workspaceId, bus } = await seed({
        allowScreenControl: false,
        hasDisplay: true,
      });
      const app = appFor(bus);
      const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
      const body = (await (
        await app.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        })
      ).json()) as { machines: Array<{ state: string; allowScreenControl: boolean }> };
      expect(body.machines[0]!.state).toBe("online");
      expect(body.machines[0]!.allowScreenControl).toBe(false);
    }
    // offline: list has no live ping; a missing lastSeenAt is hard-offline.
    {
      const { accountId, workspaceId, enrollment, bus } = await seed({ online: false });
      await admin`update enrollments set last_seen_at = null where id = ${enrollment.id}`;
      const app = appFor(bus);
      const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
      const body = (await (
        await app.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        })
      ).json()) as { machines: Array<{ state: string; metrics: unknown }> };
      expect(body.machines[0]!.state).toBe("offline");
    }
    // display_unavailable: online + consented but headless (no display).
    {
      const { accountId, workspaceId, bus } = await seed({
        hasDisplay: false,
        allowScreenControl: true,
      });
      const app = appFor(bus);
      const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
      const body = (await (
        await app.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        })
      ).json()) as { machines: Array<{ state: string }> };
      expect(body.machines[0]!.state).toBe("display_unavailable");
    }
  }, 120_000);

  test("lists enrolled machines from durable state without a ControlRpc probe", async () => {
    if (!available) return;
    const { accountId, workspaceId } = await freshWorkspace();
    const enrollments = [];
    for (let i = 0; i < 4; i += 1) {
      const enrollment = await createEnrollment(db, {
        accountId,
        workspaceId,
        pubkey: `ed25519:${crypto.randomUUID()}`,
        exposure: "whole-machine",
        hasDisplay: true,
        allowScreenControl: true,
        os: "linux",
        arch: "x86_64",
      });
      enrollments.push(enrollment);
      await admin`update enrollments set last_seen_at = now() where id = ${enrollment.id}`;
      await claimConnection(workspaceId, enrollment.id);
      await createSandbox(db, {
        accountId,
        workspaceId,
        kind: "selfhosted",
        name: `machine-${i}`,
        enrollmentId: enrollment.id,
      });
    }
    await revokeEnrollment(db, {
      accountId,
      workspaceId,
      enrollmentId: enrollments[3]!.id,
    });

    const expectedOrder = (await listSandboxes(db, workspaceId))
      .filter((sandbox) => sandbox.enrollmentId !== enrollments[3]!.id)
      .map((sandbox) => sandbox.id);
    const bus = new SlowProbeBus(150);
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;

    const res = await app.request(`/v1/workspaces/${workspaceId}/machines`, {
      headers: { authorization: auth },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { machines: Array<{ sandboxId: string }> };
    expect(body.machines.map((machine) => machine.sandboxId)).toEqual(expectedOrder);
    expect(bus.startedSubjects).toEqual([]);
    expect(bus.completed).toBe(0);
    expect(bus.maxInFlight).toBe(0);
  }, 30_000);
});

describe("M10 GET /machines/:enrollmentId/metrics/series", () => {
  test("returns the downsampled series after heartbeats; unknown machine → 404", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, bus } = await seed();
    const app = appFor(bus);
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;

    // Two heartbeats: the first seeds a series row; the dashboard reads it back.
    await emitHeartbeat(bus, workspaceId, enrollment.id, 11);

    const res = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/metrics/series?window=1h`,
      { headers: { authorization: auth } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { samples: Array<{ cpuPct: number; sampledAt: string }> };
    expect(body.samples.length).toBeGreaterThanOrEqual(1);
    expect(body.samples[0]!.cpuPct).toBe(11);

    // Unknown machine id → 404 (not an empty series).
    const unknown = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${crypto.randomUUID()}/metrics/series`,
      { headers: { authorization: auth } },
    );
    expect(unknown.status).toBe(404);
  }, 90_000);
});

describe("Connected Machine command policy", () => {
  test("organization policy mutation requires account admin while personal ownership does not", async () => {
    if (!available) return;
    const policy = {
      memoryMaxBytes: 536_870_912,
      memoryHighBytes: null,
      cpuMaxMillicores: 1_000,
      expectedRevision: 0,
    };
    const patchPolicy = async (
      machine: Awaited<ReturnType<typeof seedCrossWorkspaceScopedMachine>>,
      permissions: Permission[],
    ) =>
      await appFor(new MemoryEventBus()).request(
        `/v1/workspaces/${machine.targetWorkspaceId}/machines/${machine.enrollmentId}/operation-policy`,
        {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${await bearer(
              machine.accountId,
              machine.targetWorkspaceId,
              permissions,
            )}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(policy),
        },
      );

    const organization = await seedCrossWorkspaceScopedMachine("organization");
    expect((await patchPolicy(organization, ["workspace:admin"])).status).toBe(403);
    expect(
      (await getEnrollment(db, organization.originWorkspaceId, organization.enrollmentId))
        ?.operationPolicy.revision,
    ).toBe(0);
    expect((await patchPolicy(organization, ["enrollments:manage", "account:admin"])).status).toBe(
      200,
    );

    const personal = await seedCrossWorkspaceScopedMachine("user");
    expect((await patchPolicy(personal, ["enrollments:manage"])).status).toBe(200);
  }, 90_000);

  test("a personal machine can be the default of its owner's Personal workspace only", async () => {
    if (!available) return;
    const machine = await seedCrossWorkspaceScopedMachine("user");
    const setDefault = async (workspaceId: string) =>
      await appFor(new MemoryEventBus(), {
        settings: { ...settings, sandboxOwnershipEnabled: true },
      }).request(`/v1/workspaces/${workspaceId}/settings`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${await bearer(machine.accountId, workspaceId, [
            "workspace:read",
            "workspace:admin",
          ])}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          defaultExecutionTarget: { kind: "machine", targetSandboxId: machine.sandboxId },
        }),
      });

    const personal = await setDefault(machine.originWorkspaceId);
    expect(personal.status).toBe(200);
    expect(
      ((await personal.json()) as { settings: Record<string, unknown> }).settings
        .defaultExecutionTarget,
    ).toEqual({ kind: "machine", targetSandboxId: machine.sandboxId });

    const sharedResponse = await setDefault(machine.targetWorkspaceId);
    expect(sharedResponse.status).toBe(422);
    expect(await sharedResponse.text()).toContain("shared Connected Machine");
  }, 90_000);

  test("updates exact memory and CPU limits under a revision fence and projects them", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    const app = appFor(new MemoryEventBus());
    const manageAuth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`;

    const updated = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: manageAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: 1_073_741_824,
          memoryHighBytes: 805_306_368,
          cpuMaxMillicores: 1_500,
          expectedRevision: 0,
        }),
      },
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      memoryMaxBytes: 1_073_741_824,
      memoryHighBytes: 805_306_368,
      cpuMaxMillicores: 1_500,
      revision: 1,
    });

    const legacyMemoryOnly = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: manageAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: 536_870_912,
          memoryHighBytes: null,
          expectedRevision: 1,
        }),
      },
    );
    expect(legacyMemoryOnly.status).toBe(200);
    expect(await legacyMemoryOnly.json()).toMatchObject({
      memoryMaxBytes: 536_870_912,
      cpuMaxMillicores: 1_500,
      revision: 2,
    });

    const stale = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: manageAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          expectedRevision: 0,
        }),
      },
    );
    expect(stale.status).toBe(409);

    const readAuth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
    const listed = await app.request(`/v1/workspaces/${workspaceId}/machines`, {
      headers: { authorization: readAuth },
    });
    expect(listed.status).toBe(200);
    const fleet = (await listed.json()) as {
      machines: Array<{
        enrollmentId: string | null;
        operationPolicy: {
          memoryMaxBytes: number | null;
          cpuMaxMillicores: number | null;
          revision: number;
        } | null;
      }>;
    };
    expect(
      fleet.machines.find((machine) => machine.enrollmentId === enrollment.id)?.operationPolicy,
    ).toMatchObject({ memoryMaxBytes: 536_870_912, cpuMaxMillicores: 1_500, revision: 2 });
  }, 90_000);

  test("requires manage permission and rejects invalid resource values", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    const app = appFor(new MemoryEventBus());
    const readAuth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
    const denied = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: readAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: null,
          expectedRevision: 0,
        }),
      },
    );
    expect(denied.status).toBe(403);

    const manageAuth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`;
    const invalid = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: manageAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: 1024,
          memoryHighBytes: 2048,
          cpuMaxMillicores: null,
          expectedRevision: 0,
        }),
      },
    );
    expect(invalid.status).toBe(400);

    const invalidCpu = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/operation-policy`,
      {
        method: "PATCH",
        headers: { authorization: manageAuth, "content-type": "application/json" },
        body: JSON.stringify({
          memoryMaxBytes: null,
          memoryHighBytes: null,
          cpuMaxMillicores: 0,
          expectedRevision: 0,
        }),
      },
    );
    expect(invalidCpu.status).toBe(400);
  }, 90_000);
});

describe("Where an organization machine works", () => {
  test("organization owners and admins pick the workspaces; elsewhere it disappears", async () => {
    if (!available) return;
    const putReach = async (
      machine: Awaited<ReturnType<typeof seedCrossWorkspaceScopedMachine>>,
      permissions: Permission[],
      body: unknown,
    ) =>
      await appFor(new MemoryEventBus()).request(
        `/v1/workspaces/${machine.targetWorkspaceId}/machines/${machine.enrollmentId}/reach`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${await bearer(
              machine.accountId,
              machine.targetWorkspaceId,
              permissions,
            )}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        },
      );
    const reachAdmin = ["enrollments:read", "enrollments:manage", "account:admin"] as Permission[];
    const machine = await seedCrossWorkspaceScopedMachine("organization");

    const listed = await appFor(new MemoryEventBus()).request(
      `/v1/workspaces/${machine.targetWorkspaceId}/machines`,
      {
        headers: {
          authorization: `Bearer ${await bearer(machine.accountId, machine.targetWorkspaceId, [
            "enrollments:read",
          ])}`,
        },
      },
    );
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as {
      machines: Array<{ enrollmentId: string | null; reach: unknown }>;
    };
    expect(
      listedBody.machines.find((candidate) => candidate.enrollmentId === machine.enrollmentId)
        ?.reach,
    ).toEqual({
      homeWorkspaceId: machine.originWorkspaceId,
      allowedWorkspaceIds: null,
      allowPersonalWorkspaces: true,
      allowManagedWorkspaces: false,
    });

    const onlyHome = { allowedWorkspaceIds: [], allowPersonalWorkspaces: false };
    expect(
      (await putReach(machine, ["enrollments:read", "enrollments:manage"], onlyHome)).status,
    ).toBe(403);
    const unknown = await putReach(machine, reachAdmin, {
      allowedWorkspaceIds: [crypto.randomUUID()],
      allowPersonalWorkspaces: true,
    });
    expect(unknown.status).toBe(400);
    expect(
      (
        await putReach(machine, reachAdmin, {
          allowedWorkspaceIds: "all",
          allowPersonalWorkspaces: true,
        })
      ).status,
    ).toBe(400);

    const kept = await putReach(machine, reachAdmin, {
      allowedWorkspaceIds: [machine.targetWorkspaceId],
      allowPersonalWorkspaces: false,
    });
    expect(kept.status).toBe(200);
    expect(await kept.json()).toEqual({
      reach: {
        homeWorkspaceId: machine.originWorkspaceId,
        allowedWorkspaceIds: [machine.targetWorkspaceId],
        allowPersonalWorkspaces: false,
        allowManagedWorkspaces: false,
      },
    });

    const narrowed = await putReach(machine, reachAdmin, onlyHome);
    expect(narrowed.status).toBe(200);
    // It no longer works in the target workspace, so it is not found there.
    expect((await putReach(machine, reachAdmin, onlyHome)).status).toBe(404);

    // Organization owners still find it in the list of every organization
    // machine, from the target workspace, with where it works.
    const listEverywhere = async (permissions: Permission[]) => {
      const response = await appFor(new MemoryEventBus()).request(
        `/v1/workspaces/${machine.targetWorkspaceId}/organization-machines`,
        {
          headers: {
            authorization: `Bearer ${await bearer(
              machine.accountId,
              machine.targetWorkspaceId,
              permissions,
            )}`,
          },
        },
      );
      return {
        status: response.status,
        body: (await response.json()) as {
          machines?: Array<{ id: string }>;
          complete?: boolean;
        },
      };
    };
    expect((await listEverywhere(["enrollments:read", "enrollments:manage"])).status).toBe(403);
    const after = await listEverywhere(["enrollments:read", "account:admin"]);
    expect(after.status).toBe(200);
    expect(after.body).toEqual({
      machines: [
        {
          id: machine.enrollmentId,
          name: "organization machine",
          sandboxId: machine.sandboxId,
          reach: {
            homeWorkspaceId: machine.originWorkspaceId,
            allowedWorkspaceIds: [],
            allowPersonalWorkspaces: false,
            allowManagedWorkspaces: false,
          },
        },
      ],
      complete: true,
    });
  }, 90_000);

  test("only an organization machine works in chosen workspaces", async () => {
    if (!available) return;
    const machine = await seedCrossWorkspaceScopedMachine("user");
    const response = await appFor(new MemoryEventBus()).request(
      `/v1/workspaces/${machine.targetWorkspaceId}/machines/${machine.enrollmentId}/reach`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${await bearer(machine.accountId, machine.targetWorkspaceId, [
            "enrollments:read",
            "enrollments:manage",
            "account:admin",
          ])}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ allowedWorkspaceIds: null, allowPersonalWorkspaces: true }),
      },
    );
    expect(response.status).toBe(409);
  }, 90_000);
});

describe("Connected Machine signed self-update orchestration", () => {
  test("organization update requires account admin before any runner dispatch", async () => {
    if (!available) return;
    const machine = await seedCrossWorkspaceScopedMachine("organization");
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: machine.enrollmentId,
          workspaceId: machine.originWorkspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `agent.${machine.originWorkspaceId}.${machine.enrollmentId}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );
    const requests: ControlRequest[] = [];
    const app = appFor(
      busWithAgent({
        workspaceId: machine.originWorkspaceId,
        agentId: machine.enrollmentId,
        online: true,
        onRequest: (request) => requests.push(request),
      }),
      { settings: { ...settings, agentStableVersion: "0.1.16" } },
    );
    const response = await app.request(
      `/v1/workspaces/${machine.targetWorkspaceId}/machines/${machine.enrollmentId}/update`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await bearer(machine.accountId, machine.targetWorkspaceId, [
            "workspace:admin",
          ])}`,
        },
      },
    );
    expect(response.status).toBe(403);
    expect(requests).toHaveLength(0);
  }, 90_000);

  test.each(["user", "organization"] as const)(
    "cross-workspace %s update advances and completes on the origin row",
    async (scope) => {
      if (!available) return;
      const machine = await seedCrossWorkspaceScopedMachine(scope);
      const currentDigest = "ab".repeat(32);
      const targetDigest = "cd".repeat(32);
      await handleHelloPayload(
        db,
        undefined,
        Hello.encode(
          Hello.fromPartial({
            agentId: machine.enrollmentId,
            workspaceId: machine.originWorkspaceId,
            agentVersion: "0.1.15",
            binarySha256: currentDigest,
            updateChannel: "stable",
          }),
        ).finish(),
        `agent.${machine.originWorkspaceId}.${machine.enrollmentId}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      );
      const bus = busWithAgent({
        workspaceId: machine.originWorkspaceId,
        agentId: machine.enrollmentId,
        online: true,
      });
      const app = appFor(bus, {
        settings: {
          ...settings,
          agentStableVersion: "0.1.16",
          publicBaseUrl: "https://dev.opengeni.example",
        },
      });
      const permissions: Permission[] =
        scope === "organization" ? ["enrollments:manage", "account:admin"] : ["enrollments:manage"];
      const response = await app.request(
        `/v1/workspaces/${machine.targetWorkspaceId}/machines/${machine.enrollmentId}/update`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${await bearer(
              machine.accountId,
              machine.targetWorkspaceId,
              permissions,
            )}`,
          },
        },
      );
      expect(response.status).toBe(202);
      const { operationId } = (await response.json()) as { operationId: string };
      expect(
        (await getEnrollment(db, machine.originWorkspaceId, machine.enrollmentId))?.agentUpdate,
      ).toMatchObject({ operationId, status: "accepted" });

      await bus.emitAgentEvent(
        `agent.${machine.originWorkspaceId}.${machine.enrollmentId}.connection.${CONNECTION_INSTANCE_ID}.events`,
        AgentEvent.encode({
          agentId: machine.enrollmentId,
          event: {
            $case: "agentUpdateProgress",
            agentUpdateProgress: {
              blockers: [],
              operationId,
              targetVersion: "0.1.16",
              expectedBinarySha256: targetDigest,
              stage: AgentUpdateStage.AGENT_UPDATE_STAGE_RESTARTING,
              errorCode: "",
              retryable: false,
              rolledBack: false,
            },
          },
        }).finish(),
      );
      const restarting = await waitForValue(
        async () =>
          (await getEnrollment(db, machine.originWorkspaceId, machine.enrollmentId))?.agentUpdate
            ?.status,
        (status) => status === "restarting",
        `restarting update ${operationId}`,
      );
      expect(restarting).toBe("restarting");
      await handleHelloPayload(
        db,
        undefined,
        Hello.encode(
          Hello.fromPartial({
            agentId: machine.enrollmentId,
            workspaceId: machine.originWorkspaceId,
            agentVersion: "0.1.16",
            binarySha256: targetDigest,
            completedUpdateOperationId: operationId,
            completedUpdateTargetVersion: "0.1.16",
            completedUpdateBinarySha256: targetDigest,
          }),
        ).finish(),
        `agent.${machine.originWorkspaceId}.${machine.enrollmentId}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      );
      expect(
        (await getEnrollment(db, machine.originWorkspaceId, machine.enrollmentId))?.agentUpdate
          ?.status,
      ).toBe("succeeded");
    },
    90_000,
  );

  test.each(["macos", "windows"] as const)(
    "rejects a legacy Mac updater or packaged Windows agent before reservation or RPC dispatch (%s)",
    async (os) => {
      if (!available) return;
      const { accountId, workspaceId, enrollment } = await seed({ os });
      await handleHelloPayload(
        db,
        undefined,
        Hello.encode(
          Hello.fromPartial({
            agentId: enrollment.id,
            workspaceId,
            agentVersion: "0.1.28",
            ...(os === "windows" ? { capabilities: { appManagedUpdate: true } } : {}),
            binarySha256: "ab".repeat(32),
            updateChannel: "stable",
          }),
        ).finish(),
        `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      );
      const requests: ControlRequest[] = [];
      const app = appFor(
        busWithAgent({
          workspaceId,
          agentId: enrollment.id,
          online: true,
          onRequest: (request) => requests.push(request),
        }),
        {
          settings: { ...settings, agentStableVersion: "0.1.29" },
        },
      );
      const response = await app.request(
        `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`,
          },
        },
      );
      expect(response.status).toBe(422);
      expect(await response.text()).toContain(
        os === "windows" ? "Windows app" : "official Mac installer",
      );
      expect(requests).toHaveLength(0);
      expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate).toBeNull();
    },
  );

  test("dispatches to the exact process and completes only after the matching successor Hello", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    const currentDigest = "ab".repeat(32);
    const targetDigest = "cd".repeat(32);
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: currentDigest,
          updateChannel: "stable",
          capabilities: { exec: true, filesystem: true, git: true, pty: true },
        }),
      ).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );

    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    const app = appFor(bus, {
      settings: {
        ...settings,
        agentStableVersion: "0.1.16",
        publicBaseUrl: "https://dev.opengeni.example",
      },
    });
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`;
    const response = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`,
      { method: "POST", headers: { authorization: auth } },
    );
    expect(response.status).toBe(202);
    const body = (await response.json()) as { operationId: string; targetVersion: string };
    expect(body.targetVersion).toBe("0.1.16");
    const updateRequest = requests.find((request) => request.op?.$case === "agentUpdateApply");
    expect(updateRequest?.epoch).toBe(0);
    expect(updateRequest?.op).toEqual({
      $case: "agentUpdateApply",
      agentUpdateApply: {
        operationId: body.operationId,
        targetVersion: "0.1.16",
        channel: "stable",
        expectedCurrentVersion: "0.1.15",
        expectedCurrentSha256: currentDigest,
        releaseBaseUrl: "https://dev.opengeni.example",
      },
    });
    expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status).toBe(
      "accepted",
    );

    const privateSessionId = crypto.randomUUID();
    await bus.emitAgentEvent(
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.events`,
      AgentEvent.encode(
        AgentEvent.fromPartial({
          agentId: enrollment.id,
          event: {
            $case: "agentUpdateProgress",
            agentUpdateProgress: {
              operationId: body.operationId,
              targetVersion: "0.1.16",
              stage: AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE,
              errorCode: "update_busy_interactions",
              blockers: [
                { kind: "browser_action", resourceId: privateSessionId, count: 2 },
                { kind: "browser_action", resourceId: crypto.randomUUID(), count: 1 },
                ...Array.from({ length: 100 }, (_, index) => ({
                  kind: `future_${index}`,
                  count: 1,
                })),
                { kind: "invalid path /private", count: 1 },
              ],
            },
          },
        }),
      ).finish(),
    );
    const waiting = await waitForValue(
      async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate,
      (value) => value?.status === "waiting_for_idle",
      `waiting update ${body.operationId}`,
    );
    expect(waiting?.blockers?.length).toBeLessThanOrEqual(33);
    expect(waiting?.blockers).toContainEqual({ kind: "browser_action", count: 3 });
    expect(waiting?.blockers?.reduce((sum, blocker) => sum + blocker.count, 0)).toBe(103);
    expect(JSON.stringify(waiting)).not.toContain(privateSessionId);
    expect(JSON.stringify(waiting)).not.toContain("resourceId");

    await bus.emitAgentEvent(
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.events`,
      AgentEvent.encode({
        agentId: enrollment.id,
        event: {
          $case: "agentUpdateProgress",
          agentUpdateProgress: {
            blockers: [],
            operationId: body.operationId,
            targetVersion: "0.1.16",
            expectedBinarySha256: targetDigest,
            stage: AgentUpdateStage.AGENT_UPDATE_STAGE_RESTARTING,
            errorCode: "",
            retryable: false,
            rolledBack: false,
          },
        },
      }).finish(),
    );
    const restarting = await waitForValue(
      async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status,
      (status) => status === "restarting",
      `restarting update ${body.operationId}`,
    );
    expect(restarting).toBe("restarting");

    // A reconnect alone is insufficient: the exact signed artifact digest is
    // part of the success proof.
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.16",
          binarySha256: "ef".repeat(32),
          updateChannel: "stable",
          completedUpdateOperationId: body.operationId,
          completedUpdateTargetVersion: "0.1.16",
          completedUpdateBinarySha256: targetDigest,
        }),
      ).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );
    expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status).toBe(
      "restarting",
    );
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.16",
          binarySha256: targetDigest,
          updateChannel: "stable",
          completedUpdateOperationId: body.operationId,
          completedUpdateTargetVersion: "0.1.16",
          completedUpdateBinarySha256: targetDigest,
        }),
      ).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );
    expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status).toBe(
      "succeeded",
    );
  }, 90_000);

  test("a successor without an updater receipt settles the old request and reports the installed version", async () => {
    if (!available) return;
    for (const [installedVersion, state] of [
      ["0.1.16", "current"],
      ["0.1.17", "ahead"],
      ["0.1.15", "update_failed"],
    ] as const) {
      const { accountId, workspaceId, enrollment } = await seed();
      const live = (await getEnrollment(db, workspaceId, enrollment.id))!;
      const operationId = crypto.randomUUID();
      await beginEnrollmentAgentUpdate(db, {
        accountId,
        workspaceId,
        enrollmentId: enrollment.id,
        connectionInstanceId: CONNECTION_INSTANCE_ID,
        connectionGeneration: live.connectionGeneration,
        operationId,
        targetVersion: "0.1.16",
      });
      const hello = (instance: string, version: string) =>
        handleHelloPayload(
          db,
          undefined,
          Hello.encode(
            Hello.fromPartial({
              agentId: enrollment.id,
              workspaceId,
              agentVersion: version,
              binarySha256: "ab".repeat(32),
              updateChannel: "stable",
              // An installer/restart has no managed-update operation receipt.
            }),
          ).finish(),
          `agent.${workspaceId}.${enrollment.id}.connection.${instance}.hello`,
        );
      // A reconnect of the accepting process must not terminate its own update.
      await hello(CONNECTION_INSTANCE_ID, "0.1.15");
      expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status).toBe(
        "requested",
      );
      await admin`update enrollments set connection_lease_expires_at = now() - interval '1 second'
        where id = ${enrollment.id}`;
      const successor = crypto.randomUUID();
      expect(
        (
          await claimEnrollmentConnection(db, {
            workspaceId,
            enrollmentId: enrollment.id,
            credentialGeneration: enrollment.credentialGeneration,
            connectionInstanceId: successor,
            leaseMs: 20_000,
          })
        ).claimed,
      ).toBe(true);
      // Late Hello from the old instance cannot settle anything.
      await hello(CONNECTION_INSTANCE_ID, installedVersion);
      expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.status).toBe(
        "requested",
      );
      await hello(successor, installedVersion);
      const updated = (await getEnrollment(db, workspaceId, enrollment.id))!;
      expect(updated.agentUpdate).toMatchObject({
        operationId,
        status: "failed",
        errorCode: "accepting_process_replaced",
        retryable: true,
        completedAt: expect.any(String),
      });
      expect(updated.agentVersion).toBe(installedVersion);
      expect(agentVersionState(updated.agentVersion, "0.1.16", updated.agentUpdate)).toBe(state);
      // Repeated Hello does not churn the settled operation or invent success.
      await hello(successor, installedVersion);
      expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate).toEqual(
        updated.agentUpdate,
      );
    }
  }, 90_000);

  test("redelivers one unconfirmed operation id instead of reserving a second update", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    const currentDigest = "ab".repeat(32);
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: currentDigest,
          updateChannel: "stable",
        }),
      ).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );
    const live = await getEnrollment(db, workspaceId, enrollment.id);
    const operationId = crypto.randomUUID();
    await beginEnrollmentAgentUpdate(db, {
      accountId,
      workspaceId,
      enrollmentId: enrollment.id,
      connectionInstanceId: CONNECTION_INSTANCE_ID,
      connectionGeneration: live!.connectionGeneration,
      operationId,
      targetVersion: "0.1.16",
    });
    const requests: ControlRequest[] = [];
    const app = appFor(
      busWithAgent({
        workspaceId,
        agentId: enrollment.id,
        online: true,
        onRequest: (request) => requests.push(request),
      }),
      {
        settings: {
          ...settings,
          agentStableVersion: "0.1.16",
          publicBaseUrl: "https://dev.opengeni.example",
        },
      },
    );
    const response = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`,
        },
      },
    );
    expect(response.status).toBe(202);
    expect((await response.json()) as { operationId: string }).toMatchObject({ operationId });
    expect(requests.find((request) => request.op?.$case === "agentUpdateApply")?.requestId).toBe(
      operationId,
    );
    expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate).toMatchObject({
      operationId,
      status: "accepted",
    });
  }, 90_000);

  test("does not re-request the installed promoted version after a failed attempt", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    const hello = (agentVersion: string) =>
      handleHelloPayload(
        db,
        undefined,
        Hello.encode(
          Hello.fromPartial({
            agentId: enrollment.id,
            workspaceId,
            agentVersion,
            binarySha256: "ab".repeat(32),
            updateChannel: "stable",
          }),
        ).finish(),
        `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      );
    await hello("0.1.15");
    const live = await getEnrollment(db, workspaceId, enrollment.id);
    const operationId = crypto.randomUUID();
    const fence = {
      accountId,
      workspaceId,
      enrollmentId: enrollment.id,
      connectionInstanceId: CONNECTION_INSTANCE_ID,
      connectionGeneration: live!.connectionGeneration,
      operationId,
    };
    await beginEnrollmentAgentUpdate(db, { ...fence, targetVersion: "0.1.16" });
    await advanceEnrollmentAgentUpdate(db, {
      ...fence,
      status: "failed",
      errorCode: "update_busy_work",
      retryable: true,
    });
    // The promoted build arrived another way (installer, a later attempt).
    await hello("0.1.16");
    const requests: ControlRequest[] = [];
    const app = appFor(
      busWithAgent({
        workspaceId,
        agentId: enrollment.id,
        online: true,
        onRequest: (request) => requests.push(request),
      }),
      { settings: { ...settings, agentStableVersion: "0.1.16" } },
    );
    const response = await app.request(
      `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage"])}`,
        },
      },
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("already runs the promoted version");
    expect(requests.filter((request) => request.op?.$case === "agentUpdateApply")).toHaveLength(0);
    expect((await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate?.operationId).toBe(
      operationId,
    );
  }, 90_000);

  test("a live machine behind its promoted build updates from its heartbeat, and a busy postponement is retried", async () => {
    if (!available) return;
    const { workspaceId, enrollment } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    let now = Date.now();
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.16",
        publicBaseUrl: "https://dev.opengeni.example",
      },
      now: () => now,
    })!;
    const heartbeat = () =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: { $case: "heartbeat", heartbeat: {} },
          }),
        ).finish(),
        `${subject}.events`,
        bus,
        updates,
      );
    const updateRequests = () =>
      requests.filter((request) => request.op?.$case === "agentUpdateApply");
    const status = async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate;

    await heartbeat();
    const first = await waitForValue(
      status,
      (update) => update?.status === "accepted",
      "the automatic update request",
    );
    expect(updateRequests()).toHaveLength(1);
    expect(updateRequests()[0]!.op).toMatchObject({
      agentUpdateApply: { targetVersion: "0.1.16", expectedCurrentVersion: "0.1.15" },
    });
    // An older agent accepts, then postpones because it is busy.
    await handleAgentEventPayload(
      db,
      undefined,
      AgentEvent.encode(
        AgentEvent.fromPartial({
          agentId: enrollment.id,
          event: {
            $case: "agentUpdateProgress",
            agentUpdateProgress: {
              blockers: [],
              operationId: first!.operationId,
              stage: AgentUpdateStage.AGENT_UPDATE_STAGE_FAILED,
              errorCode: "update_busy_work",
              retryable: true,
              rolledBack: false,
            },
          },
        }),
      ).finish(),
      `${subject}.events`,
      bus,
    );
    expect((await status())?.errorCode).toBe("update_busy_work");
    // Heartbeats keep arriving; the busy machine is left alone for a while...
    await heartbeat();
    await heartbeat();
    await Bun.sleep(50);
    expect(updateRequests()).toHaveLength(1);
    // ...and asked again once the busy backoff has passed.
    now += 11 * 60_000;
    await heartbeat();
    const second = await waitForValue(
      status,
      (update) => update?.status === "accepted" && update.operationId !== first!.operationId,
      "the retried automatic update",
    );
    expect(updateRequests()).toHaveLength(2);
    expect(updateRequests()[1]!.requestId).toBe(second!.operationId);
    // An accepted update is the runner's to finish while it may still be
    // heard from; heartbeats do not re-send it.
    now += 15 * 60_000;
    await heartbeat();
    await Bun.sleep(50);
    expect(updateRequests()).toHaveLength(2);
  }, 90_000);

  // A machine reported waiting for idle, with nothing holding it, and was
  // never heard from about that update again: everything it published later
  // went out on a connection that had already closed. The record must not
  // keep it waiting for good, on the release that was promoted back then.
  async function machineWithLostUpdate() {
    const { accountId, workspaceId, enrollment } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    const live = (await getEnrollment(db, workspaceId, enrollment.id))!;
    const lostOperationId = crypto.randomUUID();
    await beginEnrollmentAgentUpdate(db, {
      accountId,
      workspaceId,
      enrollmentId: enrollment.id,
      connectionInstanceId: CONNECTION_INSTANCE_ID,
      connectionGeneration: live.connectionGeneration,
      operationId: lostOperationId,
      targetVersion: "0.1.16",
    });
    const progress = (operationId: string, stage: AgentUpdateStage, errorCode = "") =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: {
              $case: "agentUpdateProgress",
              agentUpdateProgress: {
                blockers: [],
                operationId,
                targetVersion: "0.1.16",
                stage,
                errorCode,
                retryable: errorCode !== "",
                rolledBack: false,
              },
            },
          }),
        ).finish(),
        `${subject}.events`,
        new MemoryEventBus(),
      );
    await progress(lostOperationId, AgentUpdateStage.AGENT_UPDATE_STAGE_ACCEPTED);
    await progress(lostOperationId, AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE);
    const status = async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate;
    expect(await status()).toMatchObject({
      operationId: lostOperationId,
      status: "waiting_for_idle",
      targetVersion: "0.1.16",
      errorCode: null,
      blockers: [],
    });
    const goQuiet = () =>
      admin`update enrollments set agent_update_updated_at = now() - interval '12 days'
        where id = ${enrollment.id}`;
    return {
      accountId,
      workspaceId,
      enrollment,
      subject,
      lostOperationId,
      progress,
      status,
      goQuiet,
    };
  }

  test("a machine's heartbeat replaces an update it went quiet on with one for the current release", async () => {
    if (!available) return;
    const { workspaceId, enrollment, subject, lostOperationId, progress, status, goQuiet } =
      await machineWithLostUpdate();
    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    // 0.1.17 was promoted since the machine was asked for 0.1.16.
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.17",
        publicBaseUrl: "https://dev.opengeni.example",
      },
    })!;
    const heartbeat = () =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: { $case: "heartbeat", heartbeat: {} },
          }),
        ).finish(),
        `${subject}.events`,
        bus,
        updates,
      );
    const updateRequests = () =>
      requests.filter((request) => request.op?.$case === "agentUpdateApply");

    // Heard from moments ago: the wait is the runner's.
    await heartbeat();
    await Bun.sleep(50);
    expect(updateRequests()).toHaveLength(0);

    await goQuiet();
    await heartbeat();
    const replaced = await waitForValue(
      status,
      (update) => update?.status === "accepted" && update.operationId !== lostOperationId,
      "the replacement of the lost update",
    );
    expect(replaced).toMatchObject({ targetVersion: "0.1.17", errorCode: null, blockers: [] });
    expect(updateRequests()).toHaveLength(1);
    expect(updateRequests()[0]!.op).toMatchObject({
      agentUpdateApply: {
        operationId: replaced!.operationId,
        targetVersion: "0.1.17",
        expectedCurrentVersion: "0.1.15",
      },
    });
    // Late news of the lost operation no longer moves the machine.
    await progress(lostOperationId, AgentUpdateStage.AGENT_UPDATE_STAGE_FAILED, "download_timeout");
    expect(await status()).toMatchObject({
      operationId: replaced!.operationId,
      status: "accepted",
    });
  }, 90_000);

  test("Update now replaces an update the machine went quiet on", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, lostOperationId, status, goQuiet } =
      await machineWithLostUpdate();
    const requests: ControlRequest[] = [];
    const app = appFor(
      busWithAgent({
        workspaceId,
        agentId: enrollment.id,
        online: true,
        onRequest: (request) => requests.push(request),
      }),
      {
        settings: {
          ...settings,
          agentStableVersion: "0.1.17",
          publicBaseUrl: "https://dev.opengeni.example",
        },
      },
    );
    const bearerToken = await bearer(accountId, workspaceId, ["enrollments:manage"]);
    const updateNow = () =>
      app.request(`/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearerToken}` },
      });
    // Still heard from: the machine is busy with that update.
    expect((await updateNow()).status).toBe(409);
    expect(requests).toHaveLength(0);

    await goQuiet();
    const response = await updateNow();
    expect(response.status).toBe(202);
    const body = (await response.json()) as { operationId: string; targetVersion: string };
    expect(body.operationId).not.toBe(lostOperationId);
    expect(body.targetVersion).toBe("0.1.17");
    expect(await status()).toMatchObject({
      operationId: body.operationId,
      status: "accepted",
      targetVersion: "0.1.17",
    });
  }, 90_000);

  test("a compute sandbox's agent follows promotions from its heartbeat, and an agent that cannot update is asked once per promotion", async () => {
    if (!available) return;
    // A compute sandbox's own enrollment. Its disk lives as long as the
    // sandbox, so its agent follows promotions as a machine's does.
    const sandboxAgent = async (updateRefusal?: { failureCode: string; retryable: boolean }) => {
      const { accountId, workspaceId, session } = await seed();
      const agentId = crypto.randomUUID();
      await createSandboxEnrollment(db, {
        accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        enrollmentId: agentId,
        hasDisplay: false,
        workspaceRoot: "/workspace",
      });
      await claimConnection(workspaceId, agentId);
      const subject = `agent.${workspaceId}.${agentId}.connection.${CONNECTION_INSTANCE_ID}`;
      await handleHelloPayload(
        db,
        undefined,
        Hello.encode(
          Hello.fromPartial({
            agentId,
            workspaceId,
            agentVersion: "0.1.15",
            binarySha256: "ab".repeat(32),
            updateChannel: "stable",
            capabilities: { opRelease: true },
          }),
        ).finish(),
        `${subject}.hello`,
      );
      expect((await getEnrollment(db, workspaceId, agentId))?.kind).toBe("sandbox");
      const requests: ControlRequest[] = [];
      const bus = busWithAgent({
        workspaceId,
        agentId,
        online: true,
        onRequest: (request) => requests.push(request),
        ...(updateRefusal ? { updateRefusal } : {}),
      });
      const heartbeat = (promoted: string) =>
        handleAgentEventPayload(
          db,
          undefined,
          AgentEvent.encode(
            AgentEvent.fromPartial({ agentId, event: { $case: "heartbeat", heartbeat: {} } }),
          ).finish(),
          `${subject}.events`,
          bus,
          createAutomaticAgentUpdater({
            db,
            bus,
            settings: {
              ...settings,
              agentAutoUpdate: true,
              agentStableVersion: promoted,
              publicBaseUrl: "https://dev.opengeni.example",
            },
          })!,
        );
      return {
        heartbeat,
        updateRequests: () =>
          requests.filter((request) => request.op?.$case === "agentUpdateApply"),
        status: async () => (await getEnrollment(db, workspaceId, agentId))?.agentUpdate,
      };
    };

    const current = await sandboxAgent();
    await current.heartbeat("0.1.16");
    await waitForValue(
      current.status,
      (update) => update?.status === "accepted",
      "the sandbox agent's automatic update",
    );
    expect(current.updateRequests()).toHaveLength(1);
    expect(current.updateRequests()[0]!.op).toMatchObject({
      agentUpdateApply: {
        targetVersion: "0.1.16",
        expectedCurrentVersion: "0.1.15",
        releaseBaseUrl: "https://dev.opengeni.example",
      },
    });

    // An agent from before compute self-update refuses for good: it is not
    // asked again for the same promotion, and is asked once for the next.
    const old = await sandboxAgent({ failureCode: "update_unsupported", retryable: false });
    await old.heartbeat("0.1.16");
    await waitForValue(
      old.status,
      (update) => update?.status === "failed" && update.targetVersion === "0.1.16",
      "the refused sandbox agent update",
    );
    expect(old.updateRequests()).toHaveLength(1);
    await old.heartbeat("0.1.16");
    await old.heartbeat("0.1.16");
    await Bun.sleep(50);
    expect(old.updateRequests()).toHaveLength(1);
    await old.heartbeat("0.1.17");
    await waitForValue(
      old.status,
      (update) => update?.status === "failed" && update.targetVersion === "0.1.17",
      "the next promotion's request",
    );
    expect(old.updateRequests()).toHaveLength(2);
  }, 90_000);

  test("a compute sandbox's heartbeat short of disk asks for a longer disk; a machine's never does", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment: machine } = await seed();
    const agentId = crypto.randomUUID();
    await createSandboxEnrollment(db, {
      accountId,
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      enrollmentId: agentId,
      hasDisplay: false,
      workspaceRoot: "/workspace",
    });
    await claimConnection(workspaceId, agentId);
    const considered: Array<{ id: string; kind: string | undefined; free: string }> = [];
    const diskGrowth = {
      consider: (
        enrollment: { id: string; kind?: string | undefined },
        heartbeat: { capacity?: { diskFreeBytes: string | number } | undefined },
      ) => {
        considered.push({
          id: enrollment.id,
          kind: enrollment.kind,
          free: String(heartbeat.capacity?.diskFreeBytes),
        });
        throw new Error("a broken growth never fails ingestion");
      },
      whenIdle: async () => {},
    };
    const heartbeat = (id: string) =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: id,
            event: {
              $case: "heartbeat",
              heartbeat: {
                metrics: {
                  sampledAtMs: String(Date.now()),
                  diskUsedBytes: String(7 * 1024 ** 3),
                  diskTotalBytes: String(8 * 1024 ** 3),
                },
                capacity: { diskFreeBytes: String(1024 ** 3) },
              },
            },
          }),
        ).finish(),
        `agent.${workspaceId}.${id}.connection.${CONNECTION_INSTANCE_ID}.events`,
        undefined,
        null,
        undefined,
        undefined,
        diskGrowth,
      );
    await heartbeat(agentId);
    await heartbeat(machine.id);
    expect(considered).toEqual([{ id: agentId, kind: "sandbox", free: String(1024 ** 3) }]);
    // The heartbeat itself was still ingested.
    const [latest] = await admin<Array<{ enrollmentId: string }>>`
      select enrollment_id as "enrollmentId" from machine_metrics_latest
      where enrollment_id = ${agentId}
    `;
    expect(latest?.enrollmentId).toBe(agentId);
  }, 90_000);

  test("a machine whose agent is already installing another update is postponed, not failed", async () => {
    if (!available) return;
    const { workspaceId, enrollment } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    // The same process already accepted an update requested through another
    // enrollment, so its process-global updater refuses this one.
    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
      updateRefusal: { failureCode: "update_already_in_progress", retryable: true },
    });
    let now = Date.now();
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.16",
        publicBaseUrl: "https://dev.opengeni.example",
      },
      now: () => now,
    })!;
    const heartbeat = () =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: { $case: "heartbeat", heartbeat: {} },
          }),
        ).finish(),
        `${subject}.events`,
        bus,
        updates,
      );
    const updateRequests = () =>
      requests.filter((request) => request.op?.$case === "agentUpdateApply");
    const status = async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate;

    await heartbeat();
    const postponed = await waitForValue(
      status,
      (update) => update?.status === "failed",
      "the refused automatic update",
    );
    expect(postponed).toMatchObject({
      errorCode: "update_busy_updating",
      retryable: true,
      targetVersion: "0.1.16",
    });
    expect(agentVersionState("0.1.15", "0.1.16", postponed!)).toBe("outdated");
    // It is asked again after the short busy backoff, not the failure backoff.
    await heartbeat();
    await Bun.sleep(50);
    expect(updateRequests()).toHaveLength(1);
    now += 11 * 60_000;
    await heartbeat();
    await waitForValue(
      async () => updateRequests().length,
      (count) => count === 2,
      "the retried automatic update",
    );
  }, 90_000);

  test("progress of the update an older agent still carries replaces its busy refusal", async () => {
    if (!available) return;
    const { workspaceId, enrollment } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    // The agent still waits with an operation the server gave up as lost (the
    // machine slept past the lost cutoff) and refuses the new one as busy.
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      updateRefusal: { failureCode: "update_already_in_progress", retryable: true },
    });
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.16",
        publicBaseUrl: "https://dev.opengeni.example",
      },
    })!;
    const ingest = (event: AgentEvent, connection = CONNECTION_INSTANCE_ID) =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(event).finish(),
        `agent.${workspaceId}.${enrollment.id}.connection.${connection}.events`,
        bus,
        updates,
      );
    const status = async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate;
    await ingest(
      AgentEvent.fromPartial({
        agentId: enrollment.id,
        event: { $case: "heartbeat", heartbeat: {} },
      }),
    );
    const refused = await waitForValue(
      status,
      (update) => update?.status === "failed",
      "the refused automatic update",
    );
    expect(refused?.errorCode).toBe("update_busy_updating");
    const held = crypto.randomUUID();
    const progress = (stage: AgentUpdateStage, operationId = held) =>
      AgentEvent.fromPartial({
        agentId: enrollment.id,
        event: {
          $case: "agentUpdateProgress",
          agentUpdateProgress: {
            operationId,
            targetVersion: "0.1.16",
            stage,
            errorCode:
              stage === AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE
                ? "update_busy_work"
                : "",
            retryable: true,
            blockers: [{ kind: "native_heavy_running", resourceId: "", count: 2 }],
          },
        },
      });

    // Another process's report and a terminal report never take it over.
    await ingest(
      progress(AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE),
      crypto.randomUUID(),
    );
    await ingest(progress(AgentUpdateStage.AGENT_UPDATE_STAGE_FAILED));
    expect(await status()).toMatchObject({ operationId: refused!.operationId, status: "failed" });

    // The held operation's next report makes it the machine's update again.
    await ingest(progress(AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE));
    expect(await status()).toMatchObject({
      operationId: held,
      status: "waiting_for_idle",
      targetVersion: "0.1.16",
      errorCode: "update_busy_work",
      blockers: [{ kind: "native_heavy_running", count: 2 }],
      completedAt: null,
    });
    // Its later progress flows as usual.
    await ingest(progress(AgentUpdateStage.AGENT_UPDATE_STAGE_DOWNLOADING));
    expect((await status())?.status).toBe("downloading");
    // A report from the operation it replaced does not take it back.
    await ingest(
      progress(AgentUpdateStage.AGENT_UPDATE_STAGE_WAITING_FOR_IDLE, refused!.operationId),
    );
    expect(await status()).toMatchObject({ operationId: held, status: "downloading" });
  }, 90_000);

  test("an older agent with open managed browsers is not updated automatically until they close", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.57",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    // One live managed browser on this machine, and one saved browser whose
    // process is already gone.
    const open = await openManagedBrowser(
      { accountId, workspaceId, sessionId: session.id },
      sandbox.id,
    );
    const saved = await openManagedBrowser(
      { accountId, workspaceId, sessionId: session.id },
      sandbox.id,
    );
    await admin`update browser_sessions set lifecycle = 'suspended', controller_id = null,
      controller_generation = null, placement_instance_id = null, controller_heartbeat_at = null
      where id = ${saved}`;
    // The session that opened them is working, so they may be in use.
    await admin`update sessions set status = 'running' where id = ${session.id}`;

    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    let now = Date.now();
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.58",
        publicBaseUrl: "https://dev.opengeni.example",
      },
      now: () => now,
    })!;
    const heartbeat = () =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: { $case: "heartbeat", heartbeat: {} },
          }),
        ).finish(),
        `${subject}.events`,
        bus,
        updates,
      );
    const updateRequests = () =>
      requests.filter((request) => request.op?.$case === "agentUpdateApply");
    const status = async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate;

    await heartbeat();
    const postponed = await waitForValue(
      status,
      (update) => update?.status === "failed",
      "the postponed automatic update",
    );
    expect(postponed).toMatchObject({
      targetVersion: "0.1.58",
      errorCode: "update_busy_browsers",
      retryable: true,
    });
    expect(updateRequests()).toHaveLength(0);

    // Still open after the busy backoff: postponed again, never requested.
    now += 11 * 60_000;
    await heartbeat();
    // A new operation is recorded before it settles; wait for its postponement.
    const postponedAgain = await waitForValue(
      status,
      (update) => update?.operationId !== postponed!.operationId && update?.status === "failed",
      "the second postponement",
    );
    expect(postponedAgain?.errorCode).toBe("update_busy_browsers");
    expect(updateRequests()).toHaveLength(0);

    // Once the browser has ended, the next look requests the update.
    await admin`update browser_sessions set lifecycle = 'ended', controller_id = null,
      controller_generation = null, placement_instance_id = null, controller_heartbeat_at = null
      where id = ${open}`;
    now += 11 * 60_000;
    await heartbeat();
    await waitForValue(status, (update) => update?.status === "accepted", "the automatic update");
    expect(updateRequests()).toHaveLength(1);
  }, 90_000);

  test("an agent that keeps its browsers across restarts is updated while they are open", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.58",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    await openManagedBrowser({ accountId, workspaceId, sessionId: session.id }, sandbox.id);
    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.59",
        publicBaseUrl: "https://dev.opengeni.example",
      },
    })!;
    await handleAgentEventPayload(
      db,
      undefined,
      AgentEvent.encode(
        AgentEvent.fromPartial({
          agentId: enrollment.id,
          event: { $case: "heartbeat", heartbeat: {} },
        }),
      ).finish(),
      `${subject}.events`,
      bus,
      updates,
    );
    await waitForValue(
      async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate,
      (update) => update?.status === "accepted",
      "the automatic update",
    );
    expect(requests.filter((request) => request.op?.$case === "agentUpdateApply")).toHaveLength(1);
  }, 90_000);
});

describe("automatic updates of an older agent whose browsers stay open", () => {
  async function olderAgentWithBrowser(sessionStatus: string) {
    const seeded = await seed();
    const { accountId, workspaceId, session, enrollment, sandbox } = seeded;
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.55",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    const browser = await openManagedBrowser(
      { accountId, workspaceId, sessionId: session.id },
      sandbox.id,
    );
    await admin`update sessions set status = ${sessionStatus} where id = ${session.id}`;
    const requests: ControlRequest[] = [];
    const agent: { refusal?: { failureCode: string; retryable: boolean } } = {};
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
      get updateRefusal() {
        return agent.refusal;
      },
    });
    const clock = { now: Date.now() };
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: {
        ...settings,
        agentAutoUpdate: true,
        agentStableVersion: "0.1.60",
        publicBaseUrl: "https://dev.opengeni.example",
      },
      now: () => clock.now,
    })!;
    const heartbeat = () =>
      handleAgentEventPayload(
        db,
        undefined,
        AgentEvent.encode(
          AgentEvent.fromPartial({
            agentId: enrollment.id,
            event: { $case: "heartbeat", heartbeat: {} },
          }),
        ).finish(),
        `${subject}.events`,
        bus,
        updates,
      );
    const machine = async () => (await getEnrollment(db, workspaceId, enrollment.id))!;
    /** Run one heartbeat and wait for the machine's next update record. */
    const nextRecord = async (label: string) => {
      const before = (await machine()).agentUpdate;
      await heartbeat();
      return (await waitForValue(
        async () => (await machine()).agentUpdate,
        (update) =>
          update !== null &&
          (update.operationId !== before?.operationId || update.status !== before.status) &&
          update.status !== "requested",
        label,
      ))!;
    };
    return {
      ...seeded,
      browser,
      agent,
      clock,
      heartbeat,
      nextRecord,
      updateRequests: () => requests.filter((request) => request.op?.$case === "agentUpdateApply"),
      machine,
      notice: (at: number) => connectedMachineBrowserClosingNotice(db, workspaceId, sandbox.id, at),
    };
  }

  test("open browsers no working session holds do not hold the update", async () => {
    if (!available) return;
    const { nextRecord, updateRequests } = await olderAgentWithBrowser("idle");
    expect((await nextRecord("the automatic update")).status).toBe("accepted");
    expect(updateRequests()).toHaveLength(1);
  }, 90_000);

  test("a session waiting for input within its turn still holds its browser", async () => {
    if (!available) return;
    const { session, nextRecord, updateRequests } = await olderAgentWithBrowser("idle");
    const turn = await admin<{ id: string }[]>`select gen_random_uuid() as id`;
    await admin`update sessions set input_wait_turn_id = ${turn[0]!.id},
        input_wait_until = now() + interval '1 hour', input_wait_reason = 'waiting',
        input_wait_set_at = now()
      where id = ${session.id}`;
    expect((await nextRecord("the postponement")).errorCode).toBe("update_busy_browsers");
    expect(updateRequests()).toHaveLength(0);
  }, 90_000);

  test("browsers always in use: after a day the update is announced to their agents, then made", async () => {
    if (!available) return;
    const { enrollment, agent, clock, heartbeat, nextRecord, updateRequests, machine, notice } =
      await olderAgentWithBrowser("running");
    const first = await nextRecord("the first postponement");
    expect(first.errorCode).toBe("update_busy_browsers");
    const waitingSince = (await machine()).agentUpdateBrowsersWaitSince;
    expect(waitingSince).not.toBeNull();

    // Each postponement is a new operation, but the machine's wait goes on.
    clock.now += 11 * 60_000;
    await nextRecord("the second postponement");
    expect((await machine()).agentUpdateBrowsersWaitSince).toBe(waitingSince);
    expect((await machine()).agentUpdateBrowsersCloseAt).toBeNull();
    expect(await notice(clock.now)).toBeNull();

    // A day into the wait, the next postponement announces a closing time.
    await admin`update enrollments
      set agent_update_browsers_wait_since = agent_update_browsers_wait_since - interval '1 day'
      where id = ${enrollment.id}`;
    clock.now += 11 * 60_000;
    await nextRecord("the announcement");
    const closingAt = clock.now + 30 * 60_000;
    expect(Date.parse((await machine()).agentUpdateBrowsersCloseAt!)).toBe(closingAt);
    expect(await notice(closingAt - 60_000)).toContain("restarts to update at about");
    expect(updateRequests()).toHaveLength(0);

    // Before that time nothing more is recorded or requested.
    const announced = (await machine()).agentUpdate!;
    clock.now = closingAt - 60_000;
    await heartbeat();
    await Bun.sleep(500);
    expect((await machine()).agentUpdate?.operationId).toBe(announced.operationId);
    expect(updateRequests()).toHaveLength(0);

    // At that time the update is requested although the browser is in use.
    // The agent has work running and refuses it: the announcement holds.
    agent.refusal = { failureCode: "update_busy_work", retryable: true };
    clock.now = closingAt;
    expect((await nextRecord("the refused update")).errorCode).toBe("update_busy_work");
    expect(updateRequests()).toHaveLength(1);
    expect(Date.parse((await machine()).agentUpdateBrowsersCloseAt!)).toBe(closingAt);
    expect((await machine()).agentUpdateBrowsersWaitSince).toBe(
      new Date(Date.parse(waitingSince!) - 24 * 60 * 60_000).toISOString(),
    );
    expect(await notice(closingAt + 60_000)).toContain("as soon as its running work finishes");

    // It is asked again soon, still under the announcement.
    agent.refusal = undefined;
    clock.now = closingAt + 11 * 60_000;
    expect((await nextRecord("the announced update")).status).toBe("accepted");
    expect(updateRequests()).toHaveLength(2);
  }, 90_000);

  test("a closing time that passed without the update ends the announcement, and the wait starts over", async () => {
    if (!available) return;
    const { enrollment, clock, nextRecord, updateRequests, machine, notice } =
      await olderAgentWithBrowser("running");
    await nextRecord("the first postponement");
    // The announced time passed hours ago while the machine was away.
    await admin`update enrollments
      set agent_update_browsers_wait_since = agent_update_browsers_wait_since - interval '2 days',
        agent_update_browsers_close_at = ${new Date(clock.now - 3 * 60 * 60_000)}
      where id = ${enrollment.id}`;
    expect(await notice(clock.now)).toBeNull();
    clock.now += 11 * 60_000;
    expect((await nextRecord("the postponement")).errorCode).toBe("update_busy_browsers");
    const after = await machine();
    expect(after.agentUpdateBrowsersCloseAt).toBeNull();
    // The wait restarted with this postponement.
    expect(after.agentUpdateBrowsersWaitSince).toBe(after.agentUpdate!.requestedAt);
    expect(await notice(clock.now)).toBeNull();
    expect(updateRequests()).toHaveLength(0);
  }, 90_000);

  test("a decision made from an older read of the machine never replaces a newer record", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, nextRecord, machine } =
      await olderAgentWithBrowser("running");
    await nextRecord("the first postponement");
    const snapshot = await machine();
    const fence = {
      accountId,
      workspaceId,
      enrollmentId: enrollment.id,
      connectionInstanceId: snapshot.connectionInstanceId!,
      connectionGeneration: snapshot.connectionGeneration,
      targetVersion: "0.1.60",
      expectedOperationId: snapshot.agentUpdate!.operationId,
    };
    // Two replicas decide from the same read; only the first one records.
    const first = await beginEnrollmentAgentUpdate(db, {
      ...fence,
      operationId: crypto.randomUUID(),
    });
    expect(first?.agentUpdate?.status).toBe("requested");
    await advanceEnrollmentAgentUpdate(db, {
      ...fence,
      operationId: first!.agentUpdate!.operationId,
      status: "failed",
      errorCode: "update_busy_browsers",
      retryable: true,
    });
    const second = await beginEnrollmentAgentUpdate(db, {
      ...fence,
      operationId: crypto.randomUUID(),
    });
    expect(second).toBeNull();
    expect((await machine()).agentUpdate?.operationId).toBe(first!.agentUpdate!.operationId);
  }, 90_000);

  test("a new run starts after a non-retryable failure, and a newer target forgets failed attempts", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, nextRecord, machine } =
      await olderAgentWithBrowser("running");
    await nextRecord("the first postponement");
    const attempt = async (
      targetVersion: string,
      failure: { errorCode: string; retryable: boolean },
      extra: { newerTarget?: boolean } = {},
    ) => {
      const live = await machine();
      const fence = {
        accountId,
        workspaceId,
        enrollmentId: enrollment.id,
        connectionInstanceId: live.connectionInstanceId!,
        connectionGeneration: live.connectionGeneration,
        operationId: crypto.randomUUID(),
      };
      expect(
        await beginEnrollmentAgentUpdate(db, { ...fence, targetVersion, ...extra }),
      ).not.toBeNull();
      await advanceEnrollmentAgentUpdate(db, { ...fence, status: "failed", ...failure });
      return await machine();
    };
    const waitingSince = (await machine()).agentUpdateBrowsersWaitSince;
    expect(waitingSince).not.toBeNull();
    const download = { errorCode: "manifest_download_failed", retryable: true };
    await attempt("0.1.60", download);
    expect((await attempt("0.1.60", download)).agentUpdateFailedAttempts).toBe(1);
    // A retryable failure keeps the browsers' wait.
    expect((await machine()).agentUpdateBrowsersWaitSince).toBe(waitingSince);
    // A newer target starts counting again, and keeps the browsers' wait.
    const newer = await attempt("0.1.61", download, { newerTarget: true });
    expect(newer.agentUpdateFailedAttempts).toBe(0);
    expect(newer.agentUpdateBrowsersWaitSince).toBe(waitingSince);
    // A non-retryable failure ends the run: nothing of it carries over.
    await attempt("0.1.61", { errorCode: "signature_invalid", retryable: false });
    const fresh = await attempt("0.1.62", download);
    expect(fresh.agentUpdateFailedAttempts).toBe(0);
    expect(fresh.agentUpdateBrowsersWaitSince).toBeNull();
  }, 90_000);

  test("failed downloads are retried with a growing wait", async () => {
    if (!available) return;
    const { agent, clock, heartbeat, nextRecord, updateRequests, machine } =
      await olderAgentWithBrowser("idle");
    agent.refusal = { failureCode: "manifest_download_failed", retryable: true };
    expect((await nextRecord("the first failure")).errorCode).toBe("manifest_download_failed");
    expect((await machine()).agentUpdateFailedAttempts).toBe(0);
    clock.now += 11 * 60_000;
    await nextRecord("the second failure");
    expect((await machine()).agentUpdateFailedAttempts).toBe(1);
    expect(updateRequests()).toHaveLength(2);
    // The third attempt waits 20 minutes after the second failure, not 10.
    const secondFailedAt = Date.parse((await machine()).agentUpdate!.updatedAt);
    clock.now = secondFailedAt + 11 * 60_000;
    await heartbeat();
    await Bun.sleep(500);
    expect(updateRequests()).toHaveLength(2);
    clock.now = secondFailedAt + 21 * 60_000;
    await nextRecord("the third failure");
    expect(updateRequests()).toHaveLength(3);
    expect((await machine()).agentUpdateFailedAttempts).toBe(2);
  }, 90_000);

  test('"Update now" and the Machines page name the newest published release while the source tree\'s is unpublished', async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment } = await seed();
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
    );
    const source = sourceTreeAgentVersion()!;
    const [major, minor, patch] = source.split(".");
    const published = `${major}.${minor}.${Number(patch) - 1}`;
    const realFetch = globalThis.fetch;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("/releases/download/")) return await realFetch(input, init);
      return new Response(null, {
        status: url.endsWith(`/agent-v${published}/manifest.json`) ? 200 : 404,
      });
    }) as typeof fetch);
    try {
      const requests: ControlRequest[] = [];
      const bus = busWithAgent({
        workspaceId,
        agentId: enrollment.id,
        online: true,
        onRequest: (request) => requests.push(request),
      });
      const app = appFor(bus, {
        settings: {
          ...settings,
          agentStableVersion: undefined,
          publicBaseUrl: "https://dev.opengeni.example",
        },
      });
      const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:manage", "enrollments:read", "sessions:read"])}`;
      const desiredVersion = async () => {
        const list = await app.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        });
        const machines = (
          (await list.json()) as {
            machines: Array<{ enrollmentId: string; runtime: { desiredVersion: string | null } }>;
          }
        ).machines;
        return machines.find((machine) => machine.enrollmentId === enrollment.id)?.runtime
          .desiredVersion;
      };
      // Nothing checked yet: the page shows the promoted build at once and
      // checks the release host in the background.
      expect(await desiredVersion()).toBe(source);
      await waitForValue(desiredVersion, (version) => version === published, "the check");
      const response = await app.request(
        `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/update`,
        { method: "POST", headers: { authorization: auth } },
      );
      expect(response.status).toBe(202);
      expect(((await response.json()) as { targetVersion: string }).targetVersion).toBe(published);
      expect(
        requests.find((request) => request.op?.$case === "agentUpdateApply")?.op,
      ).toMatchObject({ agentUpdateApply: { targetVersion: published } });
      expect(await desiredVersion()).toBe(published);
    } finally {
      fetchSpy.mockRestore();
    }
  }, 90_000);

  test("an update targets the newest published release, never an unpublished one", async () => {
    if (!available) return;
    const { workspaceId, enrollment } = await seed();
    const subject = `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}`;
    await handleHelloPayload(
      db,
      undefined,
      Hello.encode(
        Hello.fromPartial({
          agentId: enrollment.id,
          workspaceId,
          agentVersion: "0.1.15",
          binarySha256: "ab".repeat(32),
          updateChannel: "stable",
        }),
      ).finish(),
      `${subject}.hello`,
    );
    const requests: ControlRequest[] = [];
    const bus = busWithAgent({
      workspaceId,
      agentId: enrollment.id,
      online: true,
      onRequest: (request) => requests.push(request),
    });
    // The source tree names 0.1.18, which is not published yet.
    const unpinned = {
      ...settings,
      agentAutoUpdate: true,
      agentStableVersion: undefined,
      publicBaseUrl: "https://dev.opengeni.example",
    };
    const updates = createAutomaticAgentUpdater({
      db,
      bus,
      settings: unpinned,
      releases: createPublishedAgentReleases(unpinned, {
        sourceTree: () => "0.1.18",
        probe: async (version) => (version === "0.1.16" ? "published" : "missing"),
      }),
    })!;
    await handleAgentEventPayload(
      db,
      undefined,
      AgentEvent.encode(
        AgentEvent.fromPartial({
          agentId: enrollment.id,
          event: { $case: "heartbeat", heartbeat: {} },
        }),
      ).finish(),
      `${subject}.events`,
      bus,
      updates,
    );
    const accepted = await waitForValue(
      async () => (await getEnrollment(db, workspaceId, enrollment.id))?.agentUpdate,
      (update) => update?.status === "accepted",
      "the automatic update",
    );
    expect(accepted?.targetVersion).toBe("0.1.16");
    const applied = requests.filter((request) => request.op?.$case === "agentUpdateApply");
    expect(applied).toHaveLength(1);
    expect(applied[0]!.op).toMatchObject({ agentUpdateApply: { targetVersion: "0.1.16" } });
  }, 90_000);
});

describe("M10 flag gate + authz", () => {
  test("flag OFF → /machines + /metrics/series 404; cross-workspace bearer → 403", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, bus } = await seed();

    // Flag OFF → 404 (invisible).
    const offApp = appFor(bus, { settings: { ...settings, sandboxSelfhostedEnabled: false } });
    const auth = `Bearer ${await bearer(accountId, workspaceId, ["enrollments:read"])}`;
    expect(
      (
        await offApp.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: auth },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await offApp.request(
          `/v1/workspaces/${workspaceId}/machines/${enrollment.id}/metrics/series`,
          { headers: { authorization: auth } },
        )
      ).status,
    ).toBe(404);

    // Cross-workspace: a bearer for a DIFFERENT workspace cannot read this one (403).
    const other = await freshWorkspace();
    const onApp = appFor(bus);
    const crossAuth = `Bearer ${await bearer(other.accountId, other.workspaceId, ["enrollments:read"])}`;
    expect(
      (
        await onApp.request(`/v1/workspaces/${workspaceId}/machines`, {
          headers: { authorization: crossAuth },
        })
      ).status,
    ).toBe(403);

    // No bearer at all → 401.
    expect((await onApp.request(`/v1/workspaces/${workspaceId}/machines`)).status).toBe(401);
  }, 90_000);
});

describe("machine.link.* fan-out — link-plane session events on going-offline / reconnect", () => {
  // Read the machine-link events a session accumulated (ordered), each with the
  // turn they were stamped on.
  async function machineLinkEvents(
    sessionId: string,
  ): Promise<Array<{ type: string; turn_id: string | null }>> {
    return await admin<{ type: string; turn_id: string | null }[]>`
      select type, turn_id from session_events
      where session_id = ${sessionId}
        and (type like 'machine.link.%' or type = 'machine.runner.restarted')
      order by sequence`;
  }

  // Point a seeded session at its machine's sandbox with a running turn, so the
  // fan-out query counts it as "a session with an active op on the machine".
  async function makeActiveOp(
    accountId: string,
    workspaceId: string,
    sessionId: string,
    sandboxId: string,
    turnId: string,
  ): Promise<void> {
    await setActiveSandbox(db, {
      accountId,
      workspaceId,
      sessionId,
      targetSandboxId: sandboxId,
      expectedEpoch: 0,
    });
    await admin`update sessions set active_turn_id = ${turnId} where id = ${sessionId}`;
  }

  function helloBytes(agentId: string, workspaceId: string): Uint8Array {
    return Hello.encode(
      Hello.fromPartial({ agentId, workspaceId, capabilities: { desktop: true } }),
    ).finish();
  }

  test("a self-update GoingOffline fans out link.lost + runner.restarted to the active-op session, on its running turn", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox, bus } = await seed();
    const turnId = "dddddddd-0000-4000-8000-000000000001";
    await makeActiveOp(accountId, workspaceId, session.id, sandbox.id, turnId);
    appFor(bus); // starts the metrics-ingestion consumer

    await emitGoingOffline(
      bus,
      workspaceId,
      enrollment.id,
      GoingOfflineReason.GOING_OFFLINE_REASON_UPDATE,
    );

    const events = await waitForValue(
      () => machineLinkEvents(session.id),
      (current) => current.length === 2,
      `machine link-loss events for session ${session.id}`,
    );
    expect(events.map((e) => e.type)).toEqual(["machine.link.lost", "machine.runner.restarted"]);
    // Both are stamped on the session's OWN running turn.
    expect(events.every((e) => e.turn_id === turnId)).toBe(true);
  }, 90_000);

  test("a plain (non-update) GoingOffline fans out link.lost ONLY (no runner.restarted)", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox, bus } = await seed();
    const turnId = "dddddddd-0000-4000-8000-000000000002";
    await makeActiveOp(accountId, workspaceId, session.id, sandbox.id, turnId);
    appFor(bus);

    await emitGoingOffline(
      bus,
      workspaceId,
      enrollment.id,
      GoingOfflineReason.GOING_OFFLINE_REASON_HOST_SHUTDOWN,
    );

    const events = await waitForValue(
      () => machineLinkEvents(session.id),
      (current) => current.length === 1,
      `machine link-loss event for session ${session.id}`,
    );
    expect(events.map((e) => e.type)).toEqual(["machine.link.lost"]);
  }, 90_000);

  test("a reconnect Hello after a lost fans out link.restored; a second Hello (marker already cleared) emits nothing more", async () => {
    if (!available) return;
    const { accountId, workspaceId, session, enrollment, sandbox, bus } = await seed();
    const turnId = "dddddddd-0000-4000-8000-000000000003";
    await makeActiveOp(accountId, workspaceId, session.id, sandbox.id, turnId);
    appFor(bus);

    // Lose the link first (sets the marker + emits link.lost).
    await emitGoingOffline(
      bus,
      workspaceId,
      enrollment.id,
      GoingOfflineReason.GOING_OFFLINE_REASON_USER_STOP,
    );
    await waitForValue(
      () => machineLinkEvents(session.id),
      (events) => events.some((event) => event.type === "machine.link.lost"),
      `machine link-loss event for session ${session.id}`,
    );

    // Reconnect: the Hello clears the marker → emits link.restored on the turn.
    await claimConnection(workspaceId, enrollment.id);
    await handleHelloPayload(
      db,
      undefined,
      helloBytes(enrollment.id, workspaceId),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      bus,
    );
    const afterFirst = await machineLinkEvents(session.id);
    const restored = afterFirst.filter((e) => e.type === "machine.link.restored");
    expect(restored).toHaveLength(1);
    expect(restored[0]!.turn_id).toBe(turnId);

    // A second Hello finds no marker to clear → no further restored (a restored only
    // ever pairs a prior lost).
    await handleHelloPayload(
      db,
      undefined,
      helloBytes(enrollment.id, workspaceId),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.hello`,
      bus,
    );
    const afterSecond = await machineLinkEvents(session.id);
    expect(afterSecond.filter((e) => e.type === "machine.link.restored")).toHaveLength(1);
  }, 90_000);

  test("no session with an active op on the machine ⇒ a GoingOffline emits NO session events (idle blip stays silent)", async () => {
    if (!available) return;
    // seed() creates a session but does NOT point it at the machine / give it a
    // running turn, so the fan-out query matches nothing.
    const { workspaceId, session, enrollment, bus } = await seed();
    await handleAgentEventPayload(
      db,
      undefined,
      AgentEvent.encode({
        agentId: enrollment.id,
        event: {
          $case: "goingOffline",
          goingOffline: { reason: GoingOfflineReason.GOING_OFFLINE_REASON_UPDATE },
        },
      }).finish(),
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.events`,
      bus,
    );

    expect(await machineLinkEvents(session.id)).toEqual([]);
    // And nothing leaked onto any other session in the workspace either.
    const [{ count }] = await admin<{ count: number }[]>`
      select count(*)::int as count from session_events
      where workspace_id = ${workspaceId}
        and (type like 'machine.link.%' or type = 'machine.runner.restarted')`;
    expect(count).toBe(0);
  }, 90_000);

  test("a per-session emission failure is ISOLATED: the first session's append rejecting still delivers to the rest + logs the failure", async () => {
    if (!available) return;
    const { accountId, workspaceId, enrollment, sandbox, bus } = await seed();

    // Two sessions with an active op on the machine. sessionA is created first, so
    // the fan-out's stable order (oldest first) processes it FIRST.
    const mk = async (msg: string) =>
      await createSession(db, {
        accountId,
        workspaceId,
        initialMessage: msg,
        resources: [],
        metadata: {},
        model: "gpt-test",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "modal",
      });
    const sessionA = await mk("a");
    const sessionB = await mk("b");
    await makeActiveOp(
      accountId,
      workspaceId,
      sessionA.id,
      sandbox.id,
      "eeeeeeee-0000-4000-8000-000000000001",
    );
    await makeActiveOp(
      accountId,
      workspaceId,
      sessionB.id,
      sandbox.id,
      "eeeeeeee-0000-4000-8000-000000000002",
    );

    // Rig sessionA's NEXT append to REJECT by removing its durable cursor.
    // Cursor-authoritative writers fail closed when the cursor row is missing.
    // sessionB is untouched, so the fan-out must continue after sessionA's
    // isolated error.
    await admin`
      delete from session_event_cursors
      where workspace_id = ${workspaceId}
        and session_id = ${sessionA.id}`;

    // Capture warns; call the handler directly so the per-session log is observable.
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const observability = {
      incrementCounter: () => {},
      warn: (message: string, meta?: Record<string, unknown>) => warns.push({ message, meta }),
    } as unknown as Parameters<typeof handleAgentEventPayload>[1];
    const payload = AgentEvent.encode({
      agentId: enrollment.id,
      event: {
        $case: "goingOffline",
        goingOffline: { reason: GoingOfflineReason.GOING_OFFLINE_REASON_UPDATE },
      },
    }).finish();
    await handleAgentEventPayload(
      db,
      observability,
      payload,
      `agent.${workspaceId}.${enrollment.id}.connection.${CONNECTION_INSTANCE_ID}.events`,
      bus,
    );

    // sessionA's append rejected → it got NO machine-link events...
    expect(await machineLinkEvents(sessionA.id)).toEqual([]);
    // ...but sessionB, processed AFTER the failure, still received its full set.
    expect((await machineLinkEvents(sessionB.id)).map((e) => e.type)).toEqual([
      "machine.link.lost",
      "machine.runner.restarted",
    ]);
    // ...and the failure is visible in the logs, naming the failed sessionId.
    expect(warns.some((w) => w.meta?.sessionId === sessionA.id)).toBe(true);
  }, 90_000);
});

describe("who can use a machine: Workspace or Only me, changed in place", () => {
  async function audienceOrganization() {
    const { accountId, workspaceId } = await freshWorkspace();
    const owner = `user:${crypto.randomUUID()}`;
    const member = `user:${crypto.randomUUID()}`;
    for (const subjectId of [owner, member]) {
      const [personal] = await admin<Array<{ id: string }>>`
        insert into workspaces (account_id, name) values (${accountId}, 'personal') returning id`;
      await admin`
        insert into organization_memberships (
          account_id, subject_id, status, personal_workspace_id, authorization_revision
        ) values (${accountId}, ${subjectId}, 'active', ${personal!.id}, 1)`;
      await admin`
        insert into workspace_memberships (account_id, workspace_id, subject_id)
        values (${accountId}, ${workspaceId}, ${subjectId})`;
    }
    await admin`
      insert into session_tenancy_activations (
        account_id, activation_version, inventory_digest, parity_digest, activated_by
      ) values (${accountId}, 1, ${"3".repeat(64)}, ${"4".repeat(64)}, 'machine-audience-route')`;
    await admin`
      insert into organization_private_session_settings (
        account_id, enabled, version, updated_by_membership_id
      ) values (${accountId}, true, 1, null)
      on conflict (account_id) do update set enabled = true`;
    const machine = await admin.begin(async (tx) => {
      await tx`select
        set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.workspace_id', ${workspaceId}, true),
        set_config('opengeni.subject_id', ${owner}, true)`;
      const [row] = await tx<Array<{ enrollmentId: string; sandboxId: string }>>`
        select enrollment_id as "enrollmentId", sandbox_id as "sandboxId"
        from finalize_scoped_enrollment(
          ${accountId}::uuid, ${workspaceId}::uuid, 'workspace',
          ${`ed25519:${crypto.randomUUID()}`}, true, false, 'linux', 'x86_64',
          'Team build box', false
        )`;
      return row!;
    });
    await admin`update enrollments set last_seen_at = now() where id = ${machine.enrollmentId}`;
    await claimConnection(workspaceId, machine.enrollmentId);
    return { accountId, workspaceId, owner, member, ...machine };
  }

  type AudienceOrg = Awaited<ReturnType<typeof audienceOrganization>>;

  async function bearerFor(org: AudienceOrg, subjectId: string, permissions: Permission[]) {
    return `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      subjectId,
      subjectLabel: "Machine audience test",
      permissions,
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`;
  }

  async function audienceRequest(
    org: AudienceOrg,
    auth: string,
    method: "POST" | "PUT",
    body: Record<string, unknown>,
  ) {
    const suffix = method === "POST" ? "audience/preview" : "audience";
    const response = await appFor(new MemoryEventBus()).request(
      `/v1/workspaces/${org.workspaceId}/machines/${org.enrollmentId}/${suffix}`,
      {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  async function chatOnMachine(org: AudienceOrg, subjectId: string, title: string) {
    const session = await createSession(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      initialMessage: title,
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId },
      subjectId,
      model: "gpt-test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
    } as never);
    const routed = await setActiveSandbox(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      sessionId: session.id,
      targetSandboxId: org.sandboxId,
      expectedEpoch: session.activeEpoch,
    });
    expect(routed.swapped).toBe(true);
    await admin`update sessions set title = ${title}, title_source = 'user' where id = ${session.id}`;
    return session;
  }

  async function machineScope(enrollmentId: string) {
    const [row] = await admin<Array<{ scope: string; generation: number }>>`
      select authority_scope as scope, generation::int as generation
      from enrollments where id = ${enrollmentId}`;
    return row!;
  }

  test("session-scoped explanation names a colleague's machine only for authorized chat readers", async () => {
    if (!available) return;
    const org = await audienceOrganization();
    await admin`insert into auth_users(id, name, email) values (${org.owner.slice(5)}, 'Alex', ${`${crypto.randomUUID()}@example.test`})`;
    const narrowed = await audienceRequest(
      org,
      await bearerFor(org, org.owner, ["workspace:admin"]),
      "PUT",
      {
        audience: "only_me",
        expectedGeneration: (await machineScope(org.enrollmentId)).generation,
      },
    );
    expect(narrowed.status).toBe(200);
    const session = await createSession(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: org.owner },
      model: "gpt-test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    expect(
      await setActiveSandbox(db, {
        ...org,
        sessionId: session.id,
        subjectId: org.owner,
        targetSandboxId: org.sandboxId,
        expectedEpoch: session.activeEpoch,
      }),
    ).toMatchObject({ swapped: true });
    const app = appFor(new MemoryEventBus());
    const request = async (permissions: Permission[], sessionId: string | null = session.id) =>
      app.request(
        `/v1/workspaces/${org.workspaceId}/machines${sessionId ? `?sessionId=${sessionId}` : ""}`,
        { headers: { authorization: await bearerFor(org, org.member, permissions) } },
      );
    const response = await request(["enrollments:read", "sessions:read"]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      machines: [],
      sessionMachineAccess: {
        sandboxId: org.sandboxId,
        machineName: "Team build box",
        ownerName: "Alex",
        isOwner: false,
        queuedTurnBlocked: false,
      },
    });
    expect((await request(["enrollments:read"])).status).toBe(403);
    expect((await request(["enrollments:read", "sessions:read"], "external")).status).toBe(400);
    expect(await (await request(["enrollments:read"], null)).json()).toMatchObject({
      machines: [],
      sessionMachineAccess: null,
    });
    expect((await request(["enrollments:read", "sessions:read"], crypto.randomUUID())).status).toBe(
      404,
    );
    await transitionSessionVisibility(db, {
      workspaceId: org.workspaceId,
      sessionId: session.id,
      actorSubjectId: org.owner,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: crypto.randomUUID(),
    });
    const hidden = await request(["enrollments:read", "sessions:read"]);
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain("Alex");
  }, 90_000);

  test("only the would-be owner, or a workspace admin for them, can narrow; sharing needs admin", async () => {
    if (!available) return;
    const org = await audienceOrganization();
    const memberAuth = await bearerFor(org, org.member, ["enrollments:manage"]);
    const readerAuth = await bearerFor(org, org.member, ["enrollments:read"]);
    const adminAuth = await bearerFor(org, org.owner, ["workspace:admin"]);

    expect((await audienceRequest(org, readerAuth, "POST", { audience: "only_me" })).status).toBe(
      403,
    );
    const self = await audienceRequest(org, memberAuth, "POST", { audience: "only_me" });
    expect(self.status).toBe(200);
    expect(self.body).toMatchObject({
      sandboxId: org.sandboxId,
      currentAudience: "workspace",
      targetAudience: "only_me",
      ownerSubjectId: org.member,
      ready: true,
      items: [],
    });
    // A member can't make the machine someone else's, or share it back.
    expect(
      (
        await audienceRequest(org, memberAuth, "POST", {
          audience: "only_me",
          ownerSubjectId: org.owner,
        })
      ).status,
    ).toBe(403);
    expect(
      (await audienceRequest(org, memberAuth, "POST", { audience: "workspace" })).body,
    ).toMatchObject({ error: { code: "forbidden" } });
    // A workspace admin may act for another member.
    const forMember = await audienceRequest(org, adminAuth, "POST", {
      audience: "only_me",
      ownerSubjectId: org.member,
    });
    expect(forMember.status).toBe(200);
    expect(forMember.body.ownerSubjectId).toBe(org.member);
    // Unknown people can't own it.
    const stranger = await audienceRequest(org, adminAuth, "POST", {
      audience: "only_me",
      ownerSubjectId: `user:${crypto.randomUUID()}`,
    });
    expect(stranger.status).toBe(422);
    expect(stranger.body.error.details).toMatchObject({ refusal: "owner_not_member" });
    // Nothing changed.
    expect(await machineScope(org.enrollmentId)).toMatchObject({ scope: "workspace" });
  }, 90_000);

  test("one confirmation narrows, keeps the same sandbox, then shares it back", async () => {
    if (!available) return;
    const org = await audienceOrganization();
    const memberChat = await chatOnMachine(org, org.member, "Member release");
    const schedule = await createScheduledTask(db, {
      accountId: org.accountId,
      workspaceId: org.workspaceId,
      name: "Nightly build",
      status: "active",
      visibility: "workspace_shared",
      schedule: { type: "manual" },
      temporalScheduleId: `audience-route-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Run the nightly build",
        resources: [],
        tools: [],
        metadata: {},
        sandboxBackend: "selfhosted",
        machineTarget: { targetSandboxId: org.sandboxId },
      },
      metadata: {},
      createdBy: { kind: "subject", subjectId: org.owner },
    } as never);
    const ownerAuth = await bearerFor(org, org.owner, ["workspace:admin"]);
    const before = await machineScope(org.enrollmentId);

    // The preview is the whole plan; nothing needs deciding first.
    const listed = await audienceRequest(org, ownerAuth, "POST", { audience: "only_me" });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({
      ready: true,
      generation: before.generation,
      summary: {
        movedOffChats: 1,
        schedulesMadeOnlyMe: 0,
        schedulesPaused: 0,
        notifiedPeople: 1,
      },
    });
    // The owner's shared schedule runs as the owner, so it keeps running
    // unchanged and is not listed.
    expect(listed.body.items).toEqual([
      expect.objectContaining({
        kind: "chat",
        action: "move_off",
        sessionId: memberChat.id,
        relation: "other_member",
        title: "Member release",
        stopsTurn: false,
        stopsCommands: 0,
      }),
    ]);

    // A stale generation is refused.
    const stale = await audienceRequest(org, ownerAuth, "PUT", {
      audience: "only_me",
      expectedGeneration: before.generation + 5,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toMatchObject({ reason: "stale" });

    const narrowed = await audienceRequest(org, ownerAuth, "PUT", {
      audience: "only_me",
      expectedGeneration: listed.body.generation,
    });
    expect(narrowed.status).toBe(200);
    expect(narrowed.body).toMatchObject({
      sandboxId: org.sandboxId,
      previousAudience: "workspace",
      audience: "only_me",
      ownerSubjectId: org.owner,
      generation: before.generation + 1,
      summary: listed.body.summary,
      detachedSessionIds: [memberChat.id],
    });
    const [scheduleRow] = await admin<Array<{ visibility: string; status: string }>>`
      select visibility, status from scheduled_tasks where id = ${schedule.id}`;
    expect(scheduleRow).toEqual({ visibility: "workspace_shared", status: "active" });

    // The Machines list shows it as the owner's, and hides it from the member.
    const listFor = async (subjectId: string) => {
      const response = await appFor(new MemoryEventBus()).request(
        `/v1/workspaces/${org.workspaceId}/machines`,
        { headers: { authorization: await bearerFor(org, subjectId, ["enrollments:read"]) } },
      );
      return ((await response.json()) as { machines: Array<{ sandboxId: string; scope: string }> })
        .machines;
    };
    expect(await listFor(org.owner)).toEqual([
      expect.objectContaining({ sandboxId: org.sandboxId, scope: "user" }),
    ]);
    expect(await listFor(org.member)).toEqual([]);

    // Share it back: same sandbox again, and the member sees it.
    const widened = await audienceRequest(org, ownerAuth, "PUT", {
      audience: "workspace",
      expectedGeneration: before.generation + 1,
    });
    expect(widened.status).toBe(200);
    expect(widened.body).toMatchObject({
      sandboxId: org.sandboxId,
      previousAudience: "only_me",
      audience: "workspace",
      ownerSubjectId: null,
    });
    expect(await listFor(org.member)).toEqual([
      expect.objectContaining({ sandboxId: org.sandboxId, scope: "workspace" }),
    ]);
    const sandboxes = await admin<Array<{ id: string }>>`
      select id::text as id from sandboxes where enrollment_id = ${org.enrollmentId}`;
    expect(sandboxes.map((row) => row.id)).toEqual([org.sandboxId]);
    const audit = await admin<Array<{ action: string }>>`
      select action from audit_events
      where target_id = ${org.enrollmentId} and action = 'connected_machine.audience_changed'`;
    expect(audit).toHaveLength(2);
  }, 90_000);
});
