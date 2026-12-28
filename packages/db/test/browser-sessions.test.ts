import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acquireLease,
  activateBrowserSession,
  recordBrowserSessionDisplay,
  activateComputerSession,
  ATTACHED_BROWSER_SESSION_CAPABILITIES,
  bindBrowserSessionNetworkRouteAuthority,
  bootstrapWorkspace,
  BrowserSessionNotFoundError,
  BrowserCapacitySuspendClaimRejectedError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  ComputerSessionStateError,
  clearSuspendedBrowserSessionController,
  commitBrowserSessionSuspension,
  commitWarmingToWarm,
  completeBrowserSessionEnd,
  createDb,
  createEnrollment,
  createNetworkRoute,
  createSession,
  dispatchBrowserSessionOperation,
  dispatchComputerSessionOperation,
  failBrowserSessionResumePreparation,
  failBrowserSessionSuspension,
  failBrowserSessionOperation,
  failPreparedBrowserSessionEnd,
  failPreparedBrowserSessionSuspend,
  findBrowserSessionControlRecordByOperation,
  getBrowserSession,
  getBrowserSessionControlRecord,
  getBrowserPrivateCheckpointAuthority,
  continueExpiredBrowserSessionResume,
  getExpiredBrowserSessionResume,
  listBrowserCapacitySuspendCandidates,
  listFinishedMachineBrowserSessions,
  listBrowserSessions,
  LIGHTPANDA_BROWSER_SESSION_CAPABILITIES,
  MANAGED_BROWSER_SESSION_CAPABILITIES,
  prepareBrowserSessionCreate,
  prepareBrowserSessionEnd,
  prepareBrowserSessionResume,
  prepareBrowserSessionSuspend,
  prepareComputerSessionCreate,
  prepareComputerSessionEnd,
  reconcileAttachedBrowserInventory,
  reapStaleLeaseHolders,
  reapStaleLeaseHoldersGlobal,
  settleExpiredBrowserSessionResume,
  touchBrowserSessionController,
  touchExpiredBrowserSessionResume,
  touchInteractionOperation,
} from "../src";
import type { BrowserStateArtifactCommitInput } from "../src";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("browser-sessions");
  if (!shared) {
    available = false;
    console.warn("[browser-sessions] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `browser-account-${suffix}`,
    accountName: "BrowserSession test",
    workspaceExternalSource: "test",
    workspaceExternalId: `browser-workspace-${suffix}`,
    workspaceName: "BrowserSession test",
    subjectId: `browser-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
    sessionId: session.id,
    sandboxGroupId: session.sandboxGroupId,
  };
}

function createInput(
  scope: Awaited<ReturnType<typeof fixture>>,
  operationId = crypto.randomUUID(),
) {
  return {
    ...scope,
    operationId,
    associatedSessionId: scope.sessionId,
    actorSubjectId: scope.subjectId,
    name: "Research browser",
    initialUrl: "https://example.com/",
    placement: { kind: "sandbox_group" as const, sandboxGroupId: scope.sandboxGroupId },
    driverId: "opengeni.cdp.v1",
    engine: "chromium" as const,
    headless: true,
    identityId: null,
    baseRevisionId: null,
  };
}

/** Apply the transition reaper's settlement of an expired lifecycle transition:
 * outcome unknown, lifecycle lost, exact controller binding retained. */
async function expireBrowserTransition(
  workspaceId: string,
  browserSessionId: string,
  operationId: string,
) {
  await shared!.admin`
    update interaction_operations
    set state = 'outcome_unknown',
        error_code = 'outcome_unknown',
        error_message = 'Interaction controller transition heartbeat expired',
        error_retryable = false,
        error_details = jsonb_build_object('reason', 'transition_heartbeat_expired'),
        settled_at = now(),
        updated_at = now()
    where workspace_id = ${workspaceId}
      and operation_id = ${operationId}
      and state = 'dispatched'`;
  await shared!.admin`
    update browser_sessions
    set lifecycle = 'lost',
        failure_code = 'controller_transition_expired',
        updated_at = now()
    where workspace_id = ${workspaceId}
      and id = ${browserSessionId}
      and lifecycle in ('starting', 'suspending', 'restoring', 'ending')`;
}

async function activeBrowser(scope: Awaited<ReturnType<typeof fixture>>) {
  const operationId = crypto.randomUUID();
  const prepared = await prepareBrowserSessionCreate(client.db, createInput(scope, operationId));
  const controllerGeneration = crypto.randomUUID();
  await dispatchBrowserSessionOperation(client.db, {
    ...scope,
    operationId,
    browserSessionId: prepared.session.id,
    controllerGeneration,
  });
  const active = await activateBrowserSession(client.db, {
    ...scope,
    operationId,
    browserSessionId: prepared.session.id,
    controller: {
      controllerId: "browserd:test",
      controllerGeneration,
      placementInstanceId: "placement:test",
    },
    engineVersion: "151.0.7922.108",
  });
  return { ...active, controllerGeneration };
}

/** An active browser suspended to a committed private checkpoint, with its
 * controller already cleaned up: the state any resume starts from. */
async function suspendedBrowserWithCheckpoint(
  scope: Awaited<ReturnType<typeof fixture>>,
): Promise<string> {
  const active = await activeBrowser(scope);
  const browserSessionId = active.session.id;
  const operationId = crypto.randomUUID();
  await prepareBrowserSessionSuspend(client.db, {
    ...scope,
    browserSessionId,
    operationId,
    actorSubjectId: scope.subjectId,
  });
  await dispatchBrowserSessionOperation(client.db, {
    ...scope,
    operationId,
    browserSessionId,
    controllerGeneration: active.controllerGeneration,
    stateUpload: {
      objectKey: checkpointArtifact(scope, operationId).objectKey,
      cleanupAfter: new Date(Date.now() + 60_000),
    },
  });
  await commitBrowserSessionSuspension(client.db, {
    ...scope,
    operationId,
    browserSessionId,
    controllerGeneration: active.controllerGeneration,
    artifact: checkpointArtifact(scope, operationId),
  });
  await clearSuspendedBrowserSessionController(client.db, {
    ...scope,
    browserSessionId,
    expectedControllerGeneration: active.controllerGeneration,
  });
  return browserSessionId;
}

function checkpointArtifact(
  scope: Awaited<ReturnType<typeof fixture>>,
  operationId: string,
): BrowserStateArtifactCommitInput {
  return {
    kind: "chromium_profile",
    format: "application/vnd.opengeni.browser-profile.v1+tar+gzip+aes256gcm",
    artifactDigest: "a".repeat(64),
    contentDigest: "b".repeat(64),
    manifestDigest: "c".repeat(64),
    objectKey: `workspaces/${scope.workspaceId}/browser-state/checkpoints/${operationId}.ogbp`,
    encryptedDataKey: `wrapped-data-key-${operationId}`,
    sizeBytes: 4_096,
    materialization: {
      portability: "portable",
      reason: null,
      platform: "linux",
      architecture: "x64",
      engine: "chromium",
      engineVersion: "151.0.7922.108",
      driverId: "opengeni.cdp.v1",
      driverSchemaVersion: 1,
      profileCrypto: "chromium_basic",
      providerId: null,
      placement: null,
    },
  };
}

describe("durable BrowserSession lifecycle", () => {
  test("records the display the controller launched a headed browser with", async () => {
    if (!available) return;
    const scope = await fixture();
    const activate = async (display?: "window" | "offscreen" | null) => {
      const operationId = crypto.randomUUID();
      const prepared = await prepareBrowserSessionCreate(client.db, {
        ...createInput(scope, operationId),
        headless: false,
      });
      const controllerGeneration = crypto.randomUUID();
      await dispatchBrowserSessionOperation(client.db, {
        ...scope,
        operationId,
        browserSessionId: prepared.session.id,
        controllerGeneration,
      });
      const input = {
        ...scope,
        operationId,
        browserSessionId: prepared.session.id,
        controller: {
          controllerId: "browserd:test",
          controllerGeneration,
          placementInstanceId: "placement:test",
        },
        engineVersion: null,
        ...(display === undefined ? {} : { display }),
      };
      const activated = await activateBrowserSession(client.db, input);
      // A replayed activation answers with the same recorded display.
      const replayed = await activateBrowserSession(client.db, input);
      expect(replayed.operation.replayed).toBe(true);
      expect(replayed.session).toEqual(activated.session);
      const read = await getBrowserSession(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
      });
      expect(read).toEqual(activated.session);
      return activated.session;
    };

    const offscreen = await activate("offscreen");
    expect(offscreen).toMatchObject({ headless: false, display: "offscreen" });
    expect((await activate("window")).display).toBe("window");
    // A controller that does not report it leaves the display unknown, not
    // a claimed window.
    for (const display of [undefined, null] as const) {
      expect("display" in (await activate(display))).toBe(false);
    }
  });

  test("a recovered controller's relaunch replaces the display, only for its own generation", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope, operationId),
      headless: false,
    });
    const browserSessionId = prepared.session.id;
    const controllerGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId,
      controllerGeneration,
    });
    await activateBrowserSession(client.db, {
      ...scope,
      operationId,
      browserSessionId,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration,
        placementInstanceId: "placement:test",
      },
      engineVersion: null,
      display: "window",
    });
    const record = (display: "window" | "offscreen" | null, generation = controllerGeneration) =>
      recordBrowserSessionDisplay(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: generation,
        display,
      });
    const stored = async () =>
      (await getBrowserSession(client.db, { ...scope, browserSessionId })).display;

    // Another generation never overwrites the active one's report.
    expect(await record("offscreen", crypto.randomUUID())).toBe(false);
    expect(await stored()).toBe("window");
    // The same generation's relaunch landed offscreen this time.
    expect(await record("offscreen")).toBe(true);
    expect(await stored()).toBe("offscreen");
    expect(await record("offscreen")).toBe(false);
    // A relaunch that reports nothing leaves it unknown, not the old value.
    expect(await record(null)).toBe(true);
    expect(await stored()).toBeUndefined();
  });

  test("lists idle saveable browsers on one controller instance, least recently used first", async () => {
    if (!available) return;
    const scope = await fixture();
    const browsers = [];
    for (let index = 0; index < 4; index += 1) browsers.push(await activeBrowser(scope));
    const [recent, older, oldest, busy] = browsers.map((browser) => browser.session.id) as [
      string,
      string,
      string,
      string,
    ];
    const minutesAgo = async (id: string, minutes: number) => {
      await shared!.admin`
        update browser_sessions
        set last_used_at = now() - make_interval(mins => ${minutes})
        where workspace_id = ${scope.workspaceId} and id = ${id}`;
    };
    await minutesAgo(recent, 1);
    await minutesAgo(older, 10);
    await minutesAgo(oldest, 20);
    await minutesAgo(busy, 30);
    // A browser with a lifecycle operation in flight is never a candidate.
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: busy,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
    });
    const input = {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      placement: { kind: "sandbox_group" as const, sandboxGroupId: scope.sandboxGroupId },
      placementInstanceId: "placement:test",
      excludeBrowserSessionId: crypto.randomUUID(),
      idleBefore: new Date(Date.now() - 5 * 60_000),
      limit: 3,
    };
    expect(await listBrowserCapacitySuspendCandidates(client.db, input)).toEqual([oldest, older]);
    expect(
      await listBrowserCapacitySuspendCandidates(client.db, {
        ...input,
        excludeBrowserSessionId: oldest,
        limit: 1,
      }),
    ).toEqual([older]);
    // Browsers on another controller instance or placement are not this
    // controller's to save.
    expect(
      await listBrowserCapacitySuspendCandidates(client.db, {
        ...input,
        placementInstanceId: "placement:other",
      }),
    ).toEqual([]);
    expect(
      await listBrowserCapacitySuspendCandidates(client.db, {
        ...input,
        placement: { kind: "connected_machine", sandboxId: crypto.randomUUID() },
      }),
    ).toEqual([]);
  });

  test("names only a machine's browsers that can never be used again as finished", async () => {
    if (!available) return;
    const scope = await fixture();
    const connectedSandboxId = crypto.randomUUID();
    const states = {
      ended: ["ended", null, null],
      failed: ["failed", "create_failed", null],
      movedAway: ["lost", "source_placement_changed", null],
      // Names the controller it had, which reports holding no browser for it.
      movedStillBound: ["lost", "source_placement_changed", crypto.randomUUID()],
      // May be continued from its files.
      resumable: ["lost", "controller_transition_expired", null],
      active: ["active", null, crypto.randomUUID()],
      suspended: ["suspended", null, null],
    } as const;
    const ids: Record<string, string> = {};
    const place = async (id: string, sandboxId: string, state: readonly (string | null)[]) => {
      await shared!.admin.begin(async (tx) => {
        // Only the record matters here, not an enrolled machine.
        await tx`set local session_replication_role = replica`;
        await tx`
          update browser_sessions
          set placement_kind = 'connected_machine', connected_sandbox_id = ${sandboxId},
            sandbox_group_id = null, controller_host_sandbox_group_id = null,
            lifecycle = ${state[0]!}, failure_code = ${state[1]!},
            controller_generation = ${state[2]!},
            controller_id = ${state[2] ? "opengeni-browserd" : null},
            placement_instance_id = ${state[2] ? "placement:test" : null},
            controller_heartbeat_at = ${state[2] ? new Date() : null}
          where id = ${id}`;
      });
    };
    for (const [name, state] of Object.entries(states)) {
      ids[name] = (await activeBrowser(scope)).session.id;
      await place(ids[name]!, connectedSandboxId, state);
    }
    const elsewhere = (await activeBrowser(scope)).session.id;
    await place(elsewhere, crypto.randomUUID(), states.ended);
    const finished = async (browserSessionIds: string[]) =>
      (
        await listFinishedMachineBrowserSessions(client.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          connectedSandboxId,
          browserSessionIds,
        })
      ).sort();
    // An id with no record is never named.
    expect(await finished([...Object.values(ids), elsewhere, crypto.randomUUID()])).toEqual(
      [ids.ended!, ids.failed!, ids.movedAway!, ids.movedStillBound!].sort(),
    );
    expect(await finished([ids.failed!])).toEqual([ids.failed!]);
    expect(await finished([])).toEqual([]);

    // The query names the workspace itself: a connection row security does not
    // restrict still never gets another workspace's browser.
    const other = await fixture();
    const foreign = (await activeBrowser(other)).session.id;
    await place(foreign, connectedSandboxId, states.ended);
    const unrestricted = createDb(shared!.adminUrl);
    try {
      expect(
        await listFinishedMachineBrowserSessions(unrestricted.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          connectedSandboxId,
          browserSessionIds: [ids.failed!, foreign],
        }),
      ).toEqual([ids.failed!]);
    } finally {
      await unrestricted.close();
    }
  });

  test("a capacity save claims a browser only while it is still idle on the same controller", async () => {
    if (!available) return;
    const scope = await fixture();
    const idle = await activeBrowser(scope);
    const used = await activeBrowser(scope);
    const moved = await activeBrowser(scope);
    for (const browser of [idle, used, moved]) {
      await shared!.admin`
        update browser_sessions set last_used_at = now() - interval '20 minutes'
        where workspace_id = ${scope.workspaceId} and id = ${browser.session.id}`;
    }
    const claimFor = (browser: typeof idle) => ({
      idleBefore: new Date(Date.now() - 5 * 60_000),
      placementInstanceId: "placement:test",
      controllerGeneration: browser.session.controller!.controllerGeneration,
    });
    const suspend = (browser: typeof idle, claim = claimFor(browser)) =>
      prepareBrowserSessionSuspend(client.db, {
        ...scope,
        browserSessionId: browser.session.id,
        operationId: crypto.randomUUID(),
        actorSubjectId: "system:browser-capacity",
        capacityClaim: claim,
      });

    // Used again after it was picked: refused, nothing written.
    const usedClaim = claimFor(used);
    await shared!.admin`
      update browser_sessions set last_used_at = now()
      where workspace_id = ${scope.workspaceId} and id = ${used.session.id}`;
    await expect(suspend(used, usedClaim)).rejects.toBeInstanceOf(
      BrowserCapacitySuspendClaimRejectedError,
    );
    // Rebound to another controller generation since it was picked: refused.
    await expect(
      suspend(moved, { ...claimFor(moved), controllerGeneration: crypto.randomUUID() }),
    ).rejects.toBeInstanceOf(BrowserCapacitySuspendClaimRejectedError);
    for (const browser of [used, moved]) {
      const current = await getBrowserSessionControlRecord(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.session.id,
      });
      expect(current.session.lifecycle).toBe("active");
    }

    // Still idle: claimed. A second concurrent claim does not count it again.
    const claimed = await suspend(idle);
    expect(claimed.operation.state).toBe("prepared");
    expect(claimed.session.lifecycle).toBe("suspending");
    await expect(suspend(idle)).rejects.toBeInstanceOf(BrowserCapacitySuspendClaimRejectedError);
  });

  test("replays a legacy Lightpanda create with corrected screenshot capabilities", async () => {
    if (!available) return;
    const scope = await fixture();
    const input = {
      ...createInput(scope),
      driverId: "opengeni.lightpanda.cdp.v1",
      engine: "lightpanda" as const,
      capabilities: { ...LIGHTPANDA_BROWSER_SESSION_CAPABILITIES, screenshots: true },
    };
    const original = await prepareBrowserSessionCreate(client.db, input);
    const replay = await prepareBrowserSessionCreate(client.db, {
      ...input,
      capabilities: LIGHTPANDA_BROWSER_SESSION_CAPABILITIES,
    });
    expect(replay.session.id).toBe(original.session.id);
    expect(replay.operation.replayed).toBe(true);
    expect(replay.session.capabilities.screenshots).toBe(false);
    await expect(
      prepareBrowserSessionCreate(client.db, { ...input, name: "Changed request" }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
  });

  test("settles an undispatched browser create failure and replays its durable receipt", async () => {
    if (!available) return;
    const scope = await fixture();
    const input = createInput(scope);
    const prepared = await prepareBrowserSessionCreate(client.db, input);
    const failed = await failBrowserSessionOperation(client.db, {
      ...scope,
      operationId: input.operationId,
      browserSessionId: prepared.session.id,
      onlyIfPreparedCreate: true,
      error: { code: "driver_failed", message: "Placement unavailable", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "failed", controller: null, failureCode: "driver_failed" },
      operation: { state: "failed", dispatchedAt: null },
    });
    expect(
      await getBrowserSessionControlRecord(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        operationId: input.operationId,
      }),
    ).toMatchObject({ operation: { state: "failed", controllerGeneration: null } });
    const replay = await prepareBrowserSessionCreate(client.db, input);
    expect(replay.session.id).toBe(prepared.session.id);
    expect(replay.operation).toMatchObject({ state: "failed", replayed: true });
  });

  test("a late browser placement failure cannot erase a dispatched or accepted binding", async () => {
    if (!available) return;
    const scope = await fixture();
    const input = createInput(scope);
    const prepared = await prepareBrowserSessionCreate(client.db, input);
    const controller = {
      controllerId: "browserd:test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: "placement:test",
    };
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: input.operationId,
      browserSessionId: prepared.session.id,
      controllerGeneration: controller.controllerGeneration,
      controller,
    });
    const failure = {
      ...scope,
      operationId: input.operationId,
      browserSessionId: prepared.session.id,
      onlyIfPreparedCreate: true,
      error: { code: "driver_failed" as const, message: "Placement unavailable", retryable: true },
    };
    expect(await failBrowserSessionOperation(client.db, failure)).toMatchObject({
      session: { lifecycle: "starting", controller, failureCode: null },
      operation: { state: "dispatched", settledAt: null, error: null, replayed: true },
    });
    expect(
      await getBrowserSessionControlRecord(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        operationId: input.operationId,
      }),
    ).toMatchObject({
      operation: { state: "dispatched", controllerGeneration: controller.controllerGeneration },
    });
    await activateBrowserSession(client.db, {
      ...scope,
      operationId: input.operationId,
      browserSessionId: prepared.session.id,
      controller,
      engineVersion: null,
    });
    expect(await failBrowserSessionOperation(client.db, failure)).toMatchObject({
      session: { lifecycle: "active", controller, failureCode: null },
      operation: { state: "completed", error: null, replayed: true },
    });
  });

  test("restores a browser when end placement fails before dispatch", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const input = {
      ...scope,
      browserSessionId: active.session.id,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
      expectedLifecycle: active.session.lifecycle,
      expectedFailureCode: active.session.failureCode,
      expectedControllerGeneration: active.controllerGeneration,
    };
    const prepared = await prepareBrowserSessionEnd(client.db, input);
    expect(prepared).toMatchObject({
      session: { lifecycle: "ending" },
      operation: { state: "prepared" },
    });
    const failed = await failPreparedBrowserSessionEnd(client.db, {
      ...input,
      restoreLifecycle: "active",
      restoreFailureCode: null,
      error: { code: "driver_failed", message: "Placement unavailable", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "active", controller: active.session.controller },
      operation: { state: "failed", error: { message: "Placement unavailable" } },
    });
    expect((await prepareBrowserSessionEnd(client.db, input)).operation.state).toBe("failed");

    const nextOperationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, { ...input, operationId: nextOperationId });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: nextOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
    });
    expect(
      await failPreparedBrowserSessionEnd(client.db, {
        ...input,
        operationId: nextOperationId,
        restoreLifecycle: "active",
        restoreFailureCode: null,
        error: { code: "driver_failed", message: "Too late", retryable: true },
      }),
    ).toBeNull();
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: active.session.id,
          operationId: nextOperationId,
        })
      ).operation?.state,
    ).toBe("dispatched");
  });

  test("preserves a suspended checkpoint when end fails before dispatch", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      stateUpload: {
        objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
        cleanupAfter: new Date(Date.now() + 60_000),
      },
    });
    await commitBrowserSessionSuspension(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      artifact: checkpointArtifact(scope, suspendOperationId),
    });
    await clearSuspendedBrowserSessionController(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      expectedControllerGeneration: active.controllerGeneration,
    });

    const operationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
      expectedLifecycle: "suspended",
      expectedFailureCode: null,
      expectedControllerGeneration: null,
    });
    const failed = await failPreparedBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      restoreLifecycle: "suspended",
      restoreFailureCode: null,
      expectedControllerGeneration: null,
      error: { code: "driver_failed", message: "Placement unavailable", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "suspended", controller: null },
      operation: { state: "failed" },
    });
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, {
        ...scope,
        browserSessionId: active.session.id,
      }),
    ).not.toBeNull();
  });

  test("preserves a lost browser's failure reason when end fails before dispatch", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
    });
    const lost = await failBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      state: "outcome_unknown",
      error: { code: "driver_failed", message: "Controller stopped responding", retryable: false },
    });
    expect(lost.session).toMatchObject({ lifecycle: "lost", failureCode: "driver_failed" });

    const operationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
      expectedLifecycle: "lost",
      expectedFailureCode: "driver_failed",
      expectedControllerGeneration: active.controllerGeneration,
    });
    const failed = await failPreparedBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      restoreLifecycle: "lost",
      restoreFailureCode: "driver_failed",
      expectedControllerGeneration: active.controllerGeneration,
      error: { code: "driver_failed", message: "Placement unavailable", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "lost", failureCode: "driver_failed" },
      operation: { state: "failed" },
    });
  });

  test("restores an active browser after a pre-dispatch suspend failure", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const operationId = crypto.randomUUID();
    const input = {
      ...scope,
      operationId,
      browserSessionId: active.session.id,
      actorSubjectId: scope.subjectId,
    };
    const prepared = await prepareBrowserSessionSuspend(client.db, input);
    expect(prepared.operation.state).toBe("prepared");
    expect(prepared.session.lifecycle).toBe("suspending");

    const failed = await failPreparedBrowserSessionSuspend(client.db, {
      ...input,
      error: { code: "driver_failed", message: "Placement unavailable", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "active", controller: active.session.controller },
      operation: { state: "failed", error: { message: "Placement unavailable" } },
    });
    expect((await prepareBrowserSessionSuspend(client.db, input)).operation.state).toBe("failed");

    const nextOperationId = crypto.randomUUID();
    const next = await prepareBrowserSessionSuspend(client.db, {
      ...input,
      operationId: nextOperationId,
    });
    expect(next.operation.state).toBe("prepared");
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: nextOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
    });
    expect(
      await failPreparedBrowserSessionSuspend(client.db, {
        ...input,
        operationId: nextOperationId,
        error: { code: "driver_failed", message: "Too late", retryable: true },
      }),
    ).toBeNull();
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: active.session.id,
          operationId: nextOperationId,
        })
      ).operation?.state,
    ).toBe("dispatched");
  });

  test("advertises proven managed transfer capabilities without overclaiming attached Chrome", () => {
    expect(MANAGED_BROWSER_SESSION_CAPABILITIES).toMatchObject({
      downloads: true,
      uploads: true,
    });
    expect(ATTACHED_BROWSER_SESSION_CAPABILITIES).toMatchObject({
      downloads: false,
      uploads: false,
    });
    expect(LIGHTPANDA_BROWSER_SESSION_CAPABILITIES).toMatchObject({
      semanticObservation: true,
      screenshots: false,
      liveFrames: false,
      downloads: false,
      privateCheckpoint: false,
      identityPublication: false,
    });
  });

  test("binds a headed browser to one active same-placement ComputerSession", async () => {
    if (!available) return;
    const scope = await fixture();
    const computerOperationId = crypto.randomUUID();
    const computer = await prepareComputerSessionCreate(client.db, {
      ...scope,
      operationId: computerOperationId,
      associatedSessionId: scope.sessionId,
      actorSubjectId: scope.subjectId,
      name: "Browser computer",
      placement: { kind: "sandbox_group", sandboxGroupId: scope.sandboxGroupId },
    });
    const computerController = {
      controllerId: "browserd:test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: "placement:test",
    };
    await dispatchComputerSessionOperation(client.db, {
      ...scope,
      operationId: computerOperationId,
      computerSessionId: computer.session.id,
      controllerGeneration: computerController.controllerGeneration,
      controller: computerController,
    });
    await activateComputerSession(client.db, {
      ...scope,
      operationId: computerOperationId,
      computerSessionId: computer.session.id,
      controller: computerController,
      platform: "linux",
      adapter: "opengeni.atspi-x11.v1",
      seatId: "seat:browser",
      displayId: ":101",
      capabilities: {
        semanticObservation: true,
        appDiscovery: true,
        appLaunch: true,
        windowCapture: true,
        screenCapture: true,
        semanticActions: true,
        pointerInput: true,
        keyboardInput: true,
        clipboard: true,
        backgroundActions: true,
        parallelApps: true,
      },
    });

    const browser = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope),
      headless: false,
      linkedComputerSessionId: computer.session.id,
    });
    expect(browser.session).toMatchObject({
      headless: false,
      linkedComputerSessionId: computer.session.id,
      capabilities: { linkedComputer: true },
    });
    const browserController = {
      controllerId: "browserd:test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: computerController.placementInstanceId,
    };
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: browser.operation.operationId,
      browserSessionId: browser.session.id,
      controllerGeneration: browserController.controllerGeneration,
      controller: browserController,
    });
    await activateBrowserSession(client.db, {
      ...scope,
      operationId: browser.operation.operationId,
      browserSessionId: browser.session.id,
      controller: browserController,
      engineVersion: "151.0.7922.108",
    });
    await expect(
      prepareComputerSessionEnd(client.db, {
        ...scope,
        computerSessionId: computer.session.id,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(ComputerSessionStateError);
    await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: browser.session.id,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
    });
    await expect(
      prepareComputerSessionEnd(client.db, {
        ...scope,
        computerSessionId: computer.session.id,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(ComputerSessionStateError);
    await expect(
      prepareBrowserSessionCreate(client.db, {
        ...createInput(scope),
        placement: { kind: "connected_machine", sandboxId: crypto.randomUUID() },
        headless: false,
        linkedComputerSessionId: computer.session.id,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
  });

  test("binds attached Chrome to the exact active device ComputerSession", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    const enrollment = await createEnrollment(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      os: "macos",
      arch: "arm64",
    });
    await reconcileAttachedBrowserInventory(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      enrollmentId: enrollment.id,
      snapshot: {
        bridgeGeneration: "bridge:test",
        revision: 1,
        devices: [
          {
            id: deviceId,
            name: "Attached Chrome",
            profileLabel: "Work",
            browserName: "Google Chrome",
            browserVersion: "151.0.7922.108",
            extensionVersion: "1.0.0",
            platform: "macos",
            architecture: "arm64",
            connectionGeneration: "chrome-generation:test",
            inventoryRevision: 1,
            tabCount: 1,
            capabilities: {
              tabInventory: true,
              debuggerAttachment: true,
              semanticObservation: true,
              screenshots: true,
              liveFrames: true,
              humanInput: true,
              diagnostics: true,
              rawCdp: false,
              linkedComputer: true,
            },
          },
        ],
      },
    });
    const computerOperationId = crypto.randomUUID();
    const computer = await prepareComputerSessionCreate(client.db, {
      ...scope,
      operationId: computerOperationId,
      associatedSessionId: scope.sessionId,
      actorSubjectId: scope.subjectId,
      name: "Attached Chrome computer",
      placement: { kind: "attached_device", deviceId },
    });
    const controller = {
      controllerId: "browserd:attached-test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: "chrome-generation:test",
    };
    await dispatchComputerSessionOperation(client.db, {
      ...scope,
      operationId: computerOperationId,
      computerSessionId: computer.session.id,
      controllerGeneration: controller.controllerGeneration,
      controller,
    });
    await activateComputerSession(client.db, {
      ...scope,
      operationId: computerOperationId,
      computerSessionId: computer.session.id,
      controller,
      platform: "macos",
      adapter: "opengeni.ax.v1",
      seatId: "console",
      displayId: "main",
      capabilities: {
        semanticObservation: true,
        appDiscovery: true,
        appLaunch: true,
        windowCapture: true,
        screenCapture: true,
        semanticActions: true,
        pointerInput: true,
        keyboardInput: true,
        clipboard: true,
        backgroundActions: true,
        parallelApps: true,
      },
    });

    const browser = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope),
      placement: { kind: "attached_device", deviceId },
      driverId: "opengeni.attached-chrome.v1",
      engine: "chrome",
      headless: false,
      capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
      linkedComputerSessionId: computer.session.id,
    });
    expect(browser.session).toMatchObject({
      placement: { kind: "attached_device", deviceId },
      headless: false,
      linkedComputerSessionId: computer.session.id,
      capabilities: { linkedComputer: true },
    });

    await expect(
      prepareBrowserSessionCreate(client.db, {
        ...createInput(scope),
        placement: { kind: "attached_device", deviceId: crypto.randomUUID() },
        driverId: "opengeni.attached-chrome.v1",
        engine: "chrome",
        headless: false,
        capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
        linkedComputerSessionId: computer.session.id,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
  });

  test("rejects checkpoint suspension when the BrowserSession lacks that capability", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope, operationId),
      capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
    });
    const controllerGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controllerGeneration,
    });
    await activateBrowserSession(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration,
        placementInstanceId: "chrome-generation:test",
      },
      engineVersion: "151.0.7922.108",
    });

    await expect(
      prepareBrowserSessionSuspend(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
  });

  test("collapses concurrent create retries into one immutable resource", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const input = createInput(scope, operationId);
    const [first, second] = await Promise.all([
      prepareBrowserSessionCreate(client.db, input),
      prepareBrowserSessionCreate(client.db, input),
    ]);

    expect(first.session.id).toBe(second.session.id);
    expect(new Set([first.operation.replayed, second.operation.replayed])).toEqual(
      new Set([false, true]),
    );
    expect(first.session.lifecycle).toBe("starting");
    expect(
      (
        await findBrowserSessionControlRecordByOperation(client.db, {
          ...scope,
          operationId,
        })
      )?.session.id,
    ).toBe(first.session.id);
    expect((await listBrowserSessions(client.db, scope)).sessions).toHaveLength(1);

    await expect(
      prepareBrowserSessionCreate(client.db, { ...input, name: "Different request" }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
  });

  test("concurrent operation inserts arbitrate every unique index before replay", async () => {
    if (!available) return;
    const scope = await fixture();
    // Racing retries can pass the operation primary-key check together and
    // then collide on the workspace/operation index instead. Line them up:
    // an open transaction holds the operation id, every retry waits on it
    // inside its insert, and its rollback releases them at once.
    for (let round = 0; round < 12; round++) {
      const input = createInput(scope);
      const held = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const rollback = new Error("release held operation");
      const holder = shared!.admin
        .begin(async (tx) => {
          const [backend] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          await tx`
            insert into interaction_operations
              (operation_id, account_id, workspace_id, resource_kind, resource_id, kind,
               request_digest, actor_subject_id)
            values
              (${input.operationId}, ${scope.accountId}, ${scope.workspaceId}, 'browser_session',
               ${crypto.randomUUID()}, 'create', ${"0".repeat(64)}, ${scope.subjectId})`;
          held.resolve(backend!.pid);
          await release.promise;
          throw rollback;
        })
        .catch((error: unknown) => {
          if (error !== rollback) throw error;
        });
      const holderEnded = holder.then(() => -1);
      holderEnded.catch(() => undefined);
      const holderPid = await Promise.race([held.promise, holderEnded]);
      const settled = Promise.allSettled(
        Array.from({ length: 8 }, () => prepareBrowserSessionCreate(client.db, input)),
      );
      try {
        for (let attempt = 0; ; attempt++) {
          const [waiting] = await shared!.admin<{ count: number }[]>`
            select count(*)::int as count from pg_stat_activity
            where ${holderPid}::int = any(pg_blocking_pids(pid))`;
          if (waiting!.count === 8) break;
          if (attempt >= 500) throw new Error("retries never lined up on the held operation");
          await Bun.sleep(10);
        }
      } finally {
        release.resolve();
        await holder;
      }
      const attempts = await settled;
      expect(attempts.filter((attempt) => attempt.status === "rejected")).toEqual([]);
      const results = attempts.map((attempt) => {
        if (attempt.status !== "fulfilled") throw attempt.reason;
        return attempt.value;
      });
      expect(new Set(results.map((result) => result.session.id)).size).toBe(1);
      expect(results.filter((result) => !result.operation.replayed)).toHaveLength(1);
    }
    expect((await listBrowserSessions(client.db, scope)).sessions).toHaveLength(12);
  }, 180_000);

  test("operation deduplication never adopts another workspace's browser", async () => {
    if (!available) return;
    const owner = await fixture();
    const other = await fixture();
    const operationId = crypto.randomUUID();
    const created = await prepareBrowserSessionCreate(client.db, createInput(owner, operationId));
    await expect(
      prepareBrowserSessionCreate(client.db, createInput(other, operationId)),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    expect((await listBrowserSessions(client.db, other)).sessions).toEqual([]);
    expect(
      (await prepareBrowserSessionCreate(client.db, createInput(owner, operationId))).session.id,
    ).toBe(created.session.id);
  });

  test("arbitrates operation inserts only on the unique indexes replay can explain", async () => {
    if (!available) return;
    // Browser and computer session creates let every unique index stop the
    // operation insert, then read a missing scoped row as another workspace's
    // operation. A new unique or exclusion index, or a deferrable one (not
    // allowed as an arbiter), must revisit them.
    const indexes = await shared!.admin<{ name: string; immediate: boolean }[]>`
      select c.relname as name, i.indimmediate as immediate
      from pg_index i join pg_class c on c.oid = i.indexrelid
      where i.indrelid = 'interaction_operations'::regclass
        and (i.indisunique or i.indisexclusion)
      order by c.relname`;
    expect([...indexes]).toEqual([
      { name: "interaction_operations_active_resource_uq", immediate: true },
      { name: "interaction_operations_pkey", immediate: true },
      { name: "interaction_operations_workspace_operation_uq", immediate: true },
    ]);
  });

  test("persists dispatch and activation under the exact controller fence", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, createInput(scope, operationId));
    expect(
      await getBrowserSessionControlRecord(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        operationId,
      }),
    ).toMatchObject({
      tokenGeneration: 1,
      sourceSessionId: scope.sessionId,
      createOperationId: operationId,
      operation: {
        operationId,
        kind: "create",
        state: "prepared",
        controllerGeneration: null,
        actorSubjectId: scope.subjectId,
      },
    });
    const controllerGeneration = crypto.randomUUID();
    const controller = {
      controllerId: "browserd:test",
      controllerGeneration,
      placementInstanceId: "placement:test",
    };
    const dispatched = await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controllerGeneration,
      controller,
    });
    expect(dispatched.state).toBe("dispatched");
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: prepared.session.id,
          operationId,
        })
      ).operation,
    ).toMatchObject({ state: "dispatched", controllerGeneration });
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: prepared.session.id,
        })
      ).session.controller,
    ).toEqual(controller);

    const activated = await activateBrowserSession(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controller,
      engineVersion: "151.0.7922.108",
    });
    expect(activated.operation.state).toBe("completed");
    expect(activated.session).toMatchObject({
      lifecycle: "active",
      controller: { controllerGeneration },
      engineVersion: "151.0.7922.108",
    });
    const replay = await activateBrowserSession(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controller: activated.session.controller!,
      engineVersion: "151.0.7922.108",
    });
    expect(replay.operation.replayed).toBe(true);
    expect((await listBrowserSessions(client.db, scope)).revision).toBe(2);

    await expect(
      dispatchBrowserSessionOperation(client.db, {
        ...scope,
        operationId,
        browserSessionId: prepared.session.id,
        controllerGeneration: crypto.randomUUID(),
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
  });

  test("settles failure once with a durable structured error", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, createInput(scope, operationId));
    const failed = await failBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      error: { code: "driver_failed", message: "Chromium exited", retryable: true },
    });
    expect(failed.session).toMatchObject({ lifecycle: "failed", failureCode: "driver_failed" });
    expect(failed.operation).toMatchObject({
      state: "failed",
      error: { code: "driver_failed", retryable: true },
    });
    const replay = await failBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      error: { code: "timeout", message: "different retry", retryable: true },
    });
    expect(replay.operation).toMatchObject({
      replayed: true,
      error: { code: "driver_failed", message: "Chromium exited" },
    });
  });

  test("preserves an uncertain dispatched controller binding for exact cleanup", async () => {
    if (!available) return;
    const scope = await fixture();
    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, createInput(scope, operationId));
    const controller = {
      controllerId: "browserd:test",
      controllerGeneration: crypto.randomUUID(),
      placementInstanceId: "placement:test",
    };
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controllerGeneration: controller.controllerGeneration,
      controller,
    });
    const failed = await failBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      state: "outcome_unknown",
      error: { code: "driver_failed", message: "malformed receipt", retryable: false },
    });
    expect(failed.session).toMatchObject({ lifecycle: "lost", controller });
  });

  test("narrows the inventory by associated session and terminal lifecycle", async () => {
    if (!available) return;
    const scope = await fixture();
    const live = await activeBrowser(scope);
    const ending = await activeBrowser(scope);
    const endOperationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: ending.session.id,
      operationId: endOperationId,
      actorSubjectId: scope.subjectId,
    });
    await completeBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: ending.session.id,
      operationId: endOperationId,
      expectedControllerGeneration: ending.controllerGeneration,
    });
    const peer = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "peer",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const peerBrowser = await prepareBrowserSessionCreate(client.db, {
      ...createInput({ ...scope, sessionId: peer.id, sandboxGroupId: peer.sandboxGroupId }),
    });
    const ids = async (filter: { associatedSessionId?: string; includeTerminal?: boolean }) =>
      (await listBrowserSessions(client.db, { ...scope, ...filter })).sessions
        .map((session) => session.id)
        .sort();

    expect(await ids({})).toEqual(
      [live.session.id, ending.session.id, peerBrowser.session.id].sort(),
    );
    expect(await ids({ includeTerminal: false })).toEqual(
      [live.session.id, peerBrowser.session.id].sort(),
    );
    expect(await ids({ associatedSessionId: scope.sessionId })).toEqual(
      [live.session.id, ending.session.id].sort(),
    );
    expect(await ids({ associatedSessionId: scope.sessionId, includeTerminal: false })).toEqual([
      live.session.id,
    ]);
    expect(await ids({ associatedSessionId: peer.id, includeTerminal: false })).toEqual([
      peerBrowser.session.id,
    ]);
  });

  test("serializes end and rejects a second active lifecycle operation", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const operationId = crypto.randomUUID();
    const ending = await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    expect(ending.session.lifecycle).toBe("ending");
    await expect(
      prepareBrowserSessionEnd(client.db, {
        ...scope,
        browserSessionId: active.session.id,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);

    const ended = await completeBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      expectedControllerGeneration: active.controllerGeneration,
    });
    expect(ended.session).toMatchObject({ lifecycle: "ended", controller: null });
    expect(ended.operation.state).toBe("completed");
    expect(
      (
        await completeBrowserSessionEnd(client.db, {
          ...scope,
          browserSessionId: active.session.id,
          operationId,
          expectedControllerGeneration: active.controllerGeneration,
        })
      ).operation.replayed,
    ).toBe(true);
  });

  test("never resurrects a failed terminal end operation", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const operationId = crypto.randomUUID();
    await prepareBrowserSessionEnd(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    const failed = await failBrowserSessionOperation(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      error: { code: "driver_failed", message: "end rejected", retryable: false },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "failed" },
      operation: { state: "failed" },
    });

    await expect(
      completeBrowserSessionEnd(client.db, {
        ...scope,
        browserSessionId: active.session.id,
        operationId,
        expectedControllerGeneration: null,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
    expect(
      (
        await failBrowserSessionOperation(client.db, {
          ...scope,
          browserSessionId: active.session.id,
          operationId,
          error: { code: "driver_failed", message: "replay", retryable: false },
        })
      ).operation,
    ).toMatchObject({ state: "failed", replayed: true });
  });

  test("resumes routed private state under fresh controller and route authority fences", async () => {
    if (!available) return;
    const scope = await fixture();
    const route = await createNetworkRoute(client.db, {
      ...scope,
      actorSubjectId: scope.subjectId,
      operationId: crypto.randomUUID(),
      name: `Resume route ${crypto.randomUUID()}`,
      configuration: { kind: "direct" },
      consistency: {
        dns: "placement",
        expectedPublicIp: null,
        expectedRegion: null,
        locale: null,
        timezone: null,
        geolocation: null,
        webRtc: "default",
        stability: "session",
      },
    });
    const createOperationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope, createOperationId),
      networkRouteId: route.route.id,
    });
    const initialRouteDigest = `route.${"a".repeat(43)}`;
    await bindBrowserSessionNetworkRouteAuthority(client.db, {
      ...scope,
      browserSessionId: prepared.session.id,
      operationId: createOperationId,
      routeVersion: route.route.version,
      credentialVersion: null,
      authorityDigest: initialRouteDigest,
    });
    const controllerGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: createOperationId,
      browserSessionId: prepared.session.id,
      controllerGeneration,
    });
    const activated = await activateBrowserSession(client.db, {
      ...scope,
      operationId: createOperationId,
      browserSessionId: prepared.session.id,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration,
        placementInstanceId: "placement:test",
      },
      engineVersion: "151.0.7922.108",
    });
    const active = { ...activated, controllerGeneration };
    const suspendOperationId = crypto.randomUUID();
    const suspending = await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    expect(suspending.session.lifecycle).toBe("suspending");
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      stateUpload: {
        objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
        cleanupAfter: new Date(Date.now() + 60_000),
      },
    });
    const suspended = await commitBrowserSessionSuspension(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      artifact: checkpointArtifact(scope, suspendOperationId),
    });
    expect(suspended.session).toMatchObject({
      lifecycle: "suspended",
      controller: { controllerGeneration: active.controllerGeneration },
    });
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, {
        ...scope,
        browserSessionId: active.session.id,
      }),
    ).toMatchObject({
      objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
      manifestDigest: "c".repeat(64),
    });

    expect(
      await clearSuspendedBrowserSessionController(client.db, {
        ...scope,
        browserSessionId: active.session.id,
        expectedControllerGeneration: active.controllerGeneration,
      }),
    ).toBe(true);
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: active.session.id,
        })
      ).session.controller,
    ).toBeNull();

    const resumeOperationId = crypto.randomUUID();
    const restoring = await prepareBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId: resumeOperationId,
      actorSubjectId: scope.subjectId,
    });
    expect(restoring.session.lifecycle).toBe("restoring");
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: active.session.id,
          operationId: resumeOperationId,
        })
      ).networkRouteAuthority,
    ).toMatchObject({
      routeId: route.route.id,
      routeVersion: route.route.version,
      authorityDigest: null,
    });
    const resumedRouteDigest = `route.${"b".repeat(43)}`;
    await bindBrowserSessionNetworkRouteAuthority(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId: resumeOperationId,
      routeVersion: route.route.version,
      credentialVersion: null,
      authorityDigest: resumedRouteDigest,
    });
    const resumedGeneration = crypto.randomUUID();
    const resumedController = {
      controllerId: "browserd:test",
      controllerGeneration: resumedGeneration,
      placementInstanceId: "placement:resumed",
    };
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: resumeOperationId,
      browserSessionId: active.session.id,
      controllerGeneration: resumedGeneration,
      controller: resumedController,
    });
    await expect(
      bindBrowserSessionNetworkRouteAuthority(client.db, {
        ...scope,
        browserSessionId: active.session.id,
        operationId: resumeOperationId,
        routeVersion: route.route.version,
        credentialVersion: null,
        authorityDigest: `route.${"c".repeat(43)}`,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    const resumed = await activateBrowserSession(client.db, {
      ...scope,
      operationId: resumeOperationId,
      browserSessionId: active.session.id,
      controller: resumedController,
      engineVersion: "151.0.7922.108",
    });
    expect(resumed.session).toMatchObject({
      lifecycle: "active",
      controller: resumedController,
    });
    expect(resumedGeneration).not.toBe(active.controllerGeneration);
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: active.session.id,
        })
      ).networkRouteAuthority,
    ).toMatchObject({ authorityDigest: resumedRouteDigest });
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, {
        ...scope,
        browserSessionId: active.session.id,
      }),
    ).not.toBeNull();
  });

  test("a resume that fails before dispatch returns to suspended", async () => {
    if (!available) return;
    const scope = await fixture();
    const browserSessionId = await suspendedBrowserWithCheckpoint(scope);
    const operationId = crypto.randomUUID();
    const input = { ...scope, browserSessionId, operationId, actorSubjectId: scope.subjectId };
    // The resume is prepared, then its placement turns out to be offline
    // before the controller is ever dispatched.
    expect((await prepareBrowserSessionResume(client.db, input)).session.lifecycle).toBe(
      "restoring",
    );
    const failed = await failBrowserSessionResumePreparation(client.db, {
      ...input,
      error: { code: "resource_unavailable", message: "Placement is offline", retryable: true },
    });
    expect(failed).toMatchObject({
      session: { lifecycle: "suspended", controller: null },
      operation: { state: "failed", error: { message: "Placement is offline" } },
    });
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, { ...scope, browserSessionId }),
    ).not.toBeNull();

    // A fresh resume starts over; once dispatched, a late failure is a no-op.
    const nextOperationId = crypto.randomUUID();
    const next = await prepareBrowserSessionResume(client.db, {
      ...input,
      operationId: nextOperationId,
    });
    expect(next.operation.state).toBe("prepared");
    const generation = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: nextOperationId,
      browserSessionId,
      controllerGeneration: generation,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: generation,
        placementInstanceId: "placement:resumed",
      },
    });
    expect(
      await failBrowserSessionResumePreparation(client.db, {
        ...input,
        operationId: nextOperationId,
        error: { code: "driver_failed", message: "Too late", retryable: true },
      }),
    ).toBeNull();
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "restoring",
    });
  });

  test("an expired resume returns to suspended and resumes from the same private checkpoint", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const browserSessionId = active.session.id;
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      stateUpload: {
        objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
        cleanupAfter: new Date(Date.now() + 60_000),
      },
    });
    await commitBrowserSessionSuspension(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      artifact: checkpointArtifact(scope, suspendOperationId),
    });
    await clearSuspendedBrowserSessionController(client.db, {
      ...scope,
      browserSessionId,
      expectedControllerGeneration: active.controllerGeneration,
    });
    const checkpoint = await getBrowserPrivateCheckpointAuthority(client.db, {
      ...scope,
      browserSessionId,
    });
    expect(checkpoint).not.toBeNull();

    // The resume dispatches, its launch never completes, and the transition
    // reaper settles it exactly as the global reaper does.
    const expiredOperationId = crypto.randomUUID();
    await prepareBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId,
      operationId: expiredOperationId,
      actorSubjectId: scope.subjectId,
    });
    const expiredGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: expiredOperationId,
      browserSessionId,
      controllerGeneration: expiredGeneration,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: expiredGeneration,
        placementInstanceId: "placement:expired",
      },
    });
    await expireBrowserTransition(scope.workspaceId, browserSessionId, expiredOperationId);
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
      controller: { controllerGeneration: expiredGeneration },
    });
    await expect(
      prepareBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);

    expect(await getExpiredBrowserSessionResume(client.db, { ...scope, browserSessionId })).toEqual(
      { controllerGeneration: expiredGeneration, settleable: true },
    );
    await expect(
      settleExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        expectedControllerGeneration: crypto.randomUUID(),
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    expect(
      await settleExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        expectedControllerGeneration: expiredGeneration,
      }),
    ).toBe(true);
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "suspended",
      failureCode: null,
      controller: null,
    });
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, { ...scope, browserSessionId }),
    ).toEqual(checkpoint);
    const [expiredOperation] = await shared!.admin<{ state: string }[]>`
      select state from interaction_operations
      where workspace_id = ${scope.workspaceId} and operation_id = ${expiredOperationId}`;
    expect(expiredOperation?.state).toBe("outcome_unknown");

    const resumed = await prepareBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
    });
    expect(resumed.session.lifecycle).toBe("restoring");
  });

  test("only an expired resume is returned to suspended", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const browserSessionId = active.session.id;
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      stateUpload: {
        objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
        cleanupAfter: new Date(Date.now() + 60_000),
      },
    });
    // An expired suspension may hold newer live state than any checkpoint.
    await expireBrowserTransition(scope.workspaceId, browserSessionId, suspendOperationId);
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
    });
    expect(
      await getExpiredBrowserSessionResume(client.db, { ...scope, browserSessionId }),
    ).toBeNull();
    await expect(
      settleExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        expectedControllerGeneration: active.controllerGeneration,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
    await expect(
      continueExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
        controller: {
          controllerId: "browserd:test",
          controllerGeneration: active.controllerGeneration,
          placementInstanceId: "placement:test",
        },
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "lost",
      controller: { controllerGeneration: active.controllerGeneration },
    });
  });

  test("an expired resume continues on its retained generation without restoring over it", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const browserSessionId = active.session.id;
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      stateUpload: {
        objectKey: checkpointArtifact(scope, suspendOperationId).objectKey,
        cleanupAfter: new Date(Date.now() + 60_000),
      },
    });
    await commitBrowserSessionSuspension(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      artifact: checkpointArtifact(scope, suspendOperationId),
    });
    await clearSuspendedBrowserSessionController(client.db, {
      ...scope,
      browserSessionId,
      expectedControllerGeneration: active.controllerGeneration,
    });
    const checkpoint = await getBrowserPrivateCheckpointAuthority(client.db, {
      ...scope,
      browserSessionId,
    });

    const expiredOperationId = crypto.randomUUID();
    await prepareBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId,
      operationId: expiredOperationId,
      actorSubjectId: scope.subjectId,
    });
    const expiredGeneration = crypto.randomUUID();
    const controller = {
      controllerId: "browserd:test",
      controllerGeneration: expiredGeneration,
      placementInstanceId: "placement:expired",
    };
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: expiredOperationId,
      browserSessionId,
      controllerGeneration: expiredGeneration,
      controller,
    });
    await expireBrowserTransition(scope.workspaceId, browserSessionId, expiredOperationId);

    // A different generation or controller instance cannot claim the record.
    for (const stale of [
      { ...controller, controllerGeneration: crypto.randomUUID() },
      { ...controller, placementInstanceId: "placement:other" },
    ]) {
      await expect(
        continueExpiredBrowserSessionResume(client.db, {
          ...scope,
          browserSessionId,
          operationId: crypto.randomUUID(),
          actorSubjectId: scope.subjectId,
          controller: stale,
        }),
      ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    }
    expect(await getBrowserSession(client.db, { ...scope, browserSessionId })).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
    });

    const operationId = crypto.randomUUID();
    // While the controller adopts the working copy, the continuation has no
    // dispatched operation of its own; the expired resume is its authority.
    expect(
      await touchInteractionOperation(client.db, {
        ...scope,
        operationId,
        resourceId: browserSessionId,
        controllerGeneration: expiredGeneration,
      }),
    ).toBe(false);
    expect(
      await touchExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: expiredGeneration,
      }),
    ).toBe(true);
    expect(
      await touchExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: crypto.randomUUID(),
      }),
    ).toBe(false);
    const continued = await continueExpiredBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId,
      operationId,
      actorSubjectId: scope.subjectId,
      controller,
    });
    expect(continued.session).toMatchObject({
      id: browserSessionId,
      lifecycle: "active",
      failureCode: null,
      controller: { controllerGeneration: expiredGeneration },
    });
    // Once continued it is an ordinary active browser, no longer an expired resume.
    expect(
      await touchExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: expiredGeneration,
      }),
    ).toBe(false);
    expect(continued.operation).toMatchObject({ operationId, kind: "resume", state: "completed" });
    // Same record, same durable checkpoint; the expired attempt stays settled.
    expect(
      await getBrowserPrivateCheckpointAuthority(client.db, { ...scope, browserSessionId }),
    ).toEqual(checkpoint);
    const operations = await shared!.admin<{ operation_id: string; state: string }[]>`
      select operation_id, state from interaction_operations
      where workspace_id = ${scope.workspaceId}
        and operation_id in (${expiredOperationId}, ${operationId})`;
    expect(Object.fromEntries(operations.map((row) => [row.operation_id, row.state]))).toEqual({
      [expiredOperationId]: "outcome_unknown",
      [operationId]: "completed",
    });

    // A retried request replays; a new one finds nothing left to continue.
    expect(
      (
        await continueExpiredBrowserSessionResume(client.db, {
          ...scope,
          browserSessionId,
          operationId,
          actorSubjectId: scope.subjectId,
          controller,
        })
      ).operation,
    ).toMatchObject({ operationId, state: "completed" });
    await expect(
      continueExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
        controller,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
  });

  test("returns a failed suspension to the same active controller", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const operationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
    });
    const failed = await failBrowserSessionSuspension(client.db, {
      ...scope,
      operationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      error: { code: "driver_failed", message: "capture failed", retryable: false },
    });
    expect(failed.session).toMatchObject({
      lifecycle: "active",
      controller: { controllerGeneration: active.controllerGeneration },
    });
    expect(failed.operation.state).toBe("failed");
    const replay = await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    expect(replay.operation).toMatchObject({ state: "failed", replayed: true });
    expect(replay.session).toMatchObject({
      lifecycle: "active",
      controller: { controllerGeneration: active.controllerGeneration },
    });
  });

  test("retires a browser whose controller confirms its session is missing", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const operationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
    });
    const failed = await failBrowserSessionSuspension(client.db, {
      ...scope,
      operationId,
      browserSessionId: active.session.id,
      controllerGeneration: active.controllerGeneration,
      missingControllerSession: true,
      error: {
        code: "resource_not_found",
        message: "browser session is not active",
        retryable: false,
      },
    });
    expect(failed.session).toMatchObject({
      lifecycle: "lost",
      controller: null,
      failureCode: "controller_resource_missing",
    });
    expect(failed.operation.state).toBe("failed");
    const replay = await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId: active.session.id,
      operationId,
      actorSubjectId: scope.subjectId,
    });
    expect(replay.operation).toMatchObject({ state: "failed", replayed: true });
    expect(replay.session.lifecycle).toBe("lost");
  });

  test("a browser lost to a restarted controller continues from its working copy", async () => {
    if (!available) return;
    const scope = await fixture();
    const active = await activeBrowser(scope);
    const browserSessionId = active.session.id;
    const suspendOperationId = crypto.randomUUID();
    await prepareBrowserSessionSuspend(client.db, {
      ...scope,
      browserSessionId,
      operationId: suspendOperationId,
      actorSubjectId: scope.subjectId,
    });
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
    });
    await failBrowserSessionSuspension(client.db, {
      ...scope,
      operationId: suspendOperationId,
      browserSessionId,
      controllerGeneration: active.controllerGeneration,
      missingControllerSession: true,
      error: {
        code: "resource_not_found",
        message: "browser session is not active",
        retryable: false,
      },
    });

    // The failed suspension's generation owns the working copy, which ran past
    // any checkpoint, so it is never settled back to suspended.
    expect(await getExpiredBrowserSessionResume(client.db, { ...scope, browserSessionId })).toEqual(
      { controllerGeneration: active.controllerGeneration, settleable: false },
    );
    await expect(
      settleExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        expectedControllerGeneration: null,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
    await expect(
      prepareBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionStateError);
    expect(
      await touchExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: active.controllerGeneration,
      }),
    ).toBe(true);
    expect(
      await touchExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        controllerGeneration: crypto.randomUUID(),
      }),
    ).toBe(false);

    const controller = {
      controllerId: "browserd:test",
      controllerGeneration: active.controllerGeneration,
      placementInstanceId: "placement:restarted",
    };
    await expect(
      continueExpiredBrowserSessionResume(client.db, {
        ...scope,
        browserSessionId,
        operationId: crypto.randomUUID(),
        actorSubjectId: scope.subjectId,
        controller: { ...controller, controllerGeneration: crypto.randomUUID() },
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    const operationId = crypto.randomUUID();
    const continued = await continueExpiredBrowserSessionResume(client.db, {
      ...scope,
      browserSessionId,
      operationId,
      actorSubjectId: scope.subjectId,
      controller,
      display: "offscreen",
    });
    expect(continued.session).toMatchObject({
      id: browserSessionId,
      lifecycle: "active",
      failureCode: null,
      controller: {
        controllerGeneration: active.controllerGeneration,
        placementInstanceId: "placement:restarted",
      },
      // The continuing controller's relaunch decides the display.
      display: "offscreen",
    });
    expect(continued.operation).toMatchObject({ operationId, kind: "resume", state: "completed" });
    expect(
      await getExpiredBrowserSessionResume(client.db, { ...scope, browserSessionId }),
    ).toBeNull();
  });

  test("enforces workspace RLS for reads", async () => {
    if (!available) return;
    const owner = await fixture();
    const outsider = await fixture();
    const browser = await prepareBrowserSessionCreate(client.db, createInput(owner));
    expect((await listBrowserSessions(client.db, outsider)).sessions).toHaveLength(0);
    await expect(
      getBrowserSession(client.db, {
        ...outsider,
        browserSessionId: browser.session.id,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionNotFoundError);
    await expect(
      getBrowserSessionControlRecord(client.db, {
        ...outsider,
        browserSessionId: browser.session.id,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionNotFoundError);
  });

  test("pins remote browserd authority to the immutable source sandbox", async () => {
    if (!available) return;
    const scope = await fixture();
    const prepared = await prepareBrowserSessionCreate(client.db, {
      ...createInput(scope),
      placement: {
        kind: "external_provider",
        providerId: "kernel",
        placementId: "default",
      },
      driverId: "opengeni.external.cdp.v1",
      engine: "external",
      capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
    });
    expect(prepared.session.placement).toEqual({
      kind: "external_provider",
      providerId: "kernel",
      placementId: "default",
    });
    expect(
      (
        await getBrowserSessionControlRecord(client.db, {
          ...scope,
          browserSessionId: prepared.session.id,
        })
      ).controllerHostSandboxGroupId,
    ).toBe(scope.sandboxGroupId);
  });

  test("rejects a control operation bound to another BrowserSession", async () => {
    if (!available) return;
    const scope = await fixture();
    const first = await prepareBrowserSessionCreate(client.db, createInput(scope));
    const second = await prepareBrowserSessionCreate(client.db, createInput(scope));
    await expect(
      getBrowserSessionControlRecord(client.db, {
        ...scope,
        browserSessionId: first.session.id,
        operationId: second.operation.operationId,
      }),
    ).rejects.toBeInstanceOf(BrowserSessionOperationConflictError);
    expect(
      await findBrowserSessionControlRecordByOperation(client.db, {
        ...scope,
        operationId: crypto.randomUUID(),
      }),
    ).toBeNull();
  });

  test("heartbeats resource and placement holder without inferring loss from viewer inactivity", async () => {
    if (!available) return;
    const scope = await fixture();
    const holderId = `browser-session:pending`;
    const acquired = await acquireLease(client.db, {
      computePolicy: "unbounded_test_fixture",
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sandboxGroupId: scope.sandboxGroupId,
      kind: "interaction",
      holderId,
      subjectId: scope.sessionId,
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(acquired.role).toBe("spawner");
    const warm = await commitWarmingToWarm(client.db, {
      ...scope,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "placement:test",
      leaseTtlMs: 45_000,
    });
    expect(warm.committed).toBe(true);

    const operationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(client.db, createInput(scope, operationId));
    await shared!.admin`
      update sandbox_lease_holders
      set holder_id = ${`browser-session:${prepared.session.id}`}
      where workspace_id = ${scope.workspaceId} and holder_id = ${holderId}`;
    const controllerGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controllerGeneration,
    });
    await activateBrowserSession(client.db, {
      ...scope,
      operationId,
      browserSessionId: prepared.session.id,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration,
        placementInstanceId: "placement:test",
      },
      engineVersion: "151.0.7922.108",
    });
    expect(
      await touchBrowserSessionController(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        controllerGeneration,
      }),
    ).toBe(true);
    expect(
      await touchBrowserSessionController(client.db, {
        ...scope,
        browserSessionId: prepared.session.id,
        controllerGeneration: crypto.randomUUID(),
      }),
    ).toBe(false);

    await shared!.admin`
      update sandbox_lease_holders
      set last_heartbeat_at = now() - interval '10 minutes'
      where workspace_id = ${scope.workspaceId} and holder_id = ${`browser-session:${prepared.session.id}`}`;
    const reaped = await reapStaleLeaseHolders(client.db, {
      workspaceId: scope.workspaceId,
      viewerHolderTtlMs: 90_000,
      interactionHolderTtlMs: 90_000,
      idleGraceMs: 45_000,
    });
    expect(reaped.reapedInteractions).toBe(0);
    expect(
      await getBrowserSession(client.db, { ...scope, browserSessionId: prepared.session.id }),
    ).toMatchObject({
      lifecycle: "active",
      failureCode: null,
    });
  }, 60_000);

  test("global reaper settles abandoned transitions but preserves stale active controllers", async () => {
    if (!available) return;

    const abandoned = await fixture();
    const abandonedSeedHolder = `browser-session:pending-${crypto.randomUUID()}`;
    const acquired = await acquireLease(client.db, {
      computePolicy: "unbounded_test_fixture",
      ...abandoned,
      kind: "interaction",
      holderId: abandonedSeedHolder,
      subjectId: abandoned.sessionId,
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(acquired.role).toBe("spawner");
    await commitWarmingToWarm(client.db, {
      ...abandoned,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "placement:abandoned",
      leaseTtlMs: 45_000,
    });
    const abandonedOperationId = crypto.randomUUID();
    const prepared = await prepareBrowserSessionCreate(
      client.db,
      createInput(abandoned, abandonedOperationId),
    );
    const abandonedHolder = `browser-session:${prepared.session.id}`;
    await shared!.admin`
      update sandbox_lease_holders
      set holder_id = ${abandonedHolder},
          last_heartbeat_at = now() - interval '10 minutes'
      where workspace_id = ${abandoned.workspaceId}
        and holder_id = ${abandonedSeedHolder}`;
    const abandonedGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...abandoned,
      operationId: abandonedOperationId,
      browserSessionId: prepared.session.id,
      controllerGeneration: abandonedGeneration,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: abandonedGeneration,
        placementInstanceId: "placement:abandoned",
      },
    });
    await shared!.admin`
      update interaction_operations
      set updated_at = now() - interval '10 minutes'
      where workspace_id = ${abandoned.workspaceId}
        and operation_id = ${abandonedOperationId}`;

    const active = await fixture();
    const activeSeedHolder = `browser-session:pending-${crypto.randomUUID()}`;
    const activeLease = await acquireLease(client.db, {
      computePolicy: "unbounded_test_fixture",
      ...active,
      kind: "interaction",
      holderId: activeSeedHolder,
      subjectId: active.sessionId,
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(activeLease.role).toBe("spawner");
    await commitWarmingToWarm(client.db, {
      ...active,
      expectedEpoch: activeLease.lease.leaseEpoch,
      instanceId: "placement:active",
      leaseTtlMs: 45_000,
    });
    const activeOperationId = crypto.randomUUID();
    const activePrepared = await prepareBrowserSessionCreate(
      client.db,
      createInput(active, activeOperationId),
    );
    const activeHolder = `browser-session:${activePrepared.session.id}`;
    await shared!.admin`
      update sandbox_lease_holders
      set holder_id = ${activeHolder}
      where workspace_id = ${active.workspaceId}
        and holder_id = ${activeSeedHolder}`;
    const activeGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...active,
      operationId: activeOperationId,
      browserSessionId: activePrepared.session.id,
      controllerGeneration: activeGeneration,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: activeGeneration,
        placementInstanceId: "placement:active",
      },
    });
    await activateBrowserSession(client.db, {
      ...active,
      operationId: activeOperationId,
      browserSessionId: activePrepared.session.id,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: activeGeneration,
        placementInstanceId: "placement:active",
      },
      engineVersion: "151.0.7922.108",
    });
    await shared!.admin`
      update sandbox_lease_holders
      set last_heartbeat_at = now() - interval '10 minutes'
      where workspace_id = ${active.workspaceId}
        and holder_id = ${activeHolder}`;

    // A dispatched operation with no sandbox holder models connected-machine
    // placement. Its durable operation pulse alone must protect a live request.
    const pulsed = await fixture();
    const pulsedOperationId = crypto.randomUUID();
    const pulsedPrepared = await prepareBrowserSessionCreate(
      client.db,
      createInput(pulsed, pulsedOperationId),
    );
    const pulsedGeneration = crypto.randomUUID();
    await dispatchBrowserSessionOperation(client.db, {
      ...pulsed,
      operationId: pulsedOperationId,
      browserSessionId: pulsedPrepared.session.id,
      controllerGeneration: pulsedGeneration,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: pulsedGeneration,
        placementInstanceId: "placement:pulsed",
      },
    });
    await shared!.admin`
      update interaction_operations
      set updated_at = now() - interval '10 minutes'
      where workspace_id = ${pulsed.workspaceId}
        and operation_id = ${pulsedOperationId}`;
    expect(
      await touchInteractionOperation(client.db, {
        ...pulsed,
        operationId: pulsedOperationId,
        resourceId: pulsedPrepared.session.id,
        controllerGeneration: pulsedGeneration,
      }),
    ).toBe(true);

    const abandonedComputer = await fixture();
    const computerSeedHolder = `computer-session:pending-${crypto.randomUUID()}`;
    const computerLease = await acquireLease(client.db, {
      computePolicy: "unbounded_test_fixture",
      ...abandonedComputer,
      kind: "interaction",
      holderId: computerSeedHolder,
      subjectId: abandonedComputer.sessionId,
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(computerLease.role).toBe("spawner");
    await commitWarmingToWarm(client.db, {
      ...abandonedComputer,
      expectedEpoch: computerLease.lease.leaseEpoch,
      instanceId: "placement:abandoned-computer",
      leaseTtlMs: 45_000,
    });
    const computerOperationId = crypto.randomUUID();
    const computerPrepared = await prepareComputerSessionCreate(client.db, {
      ...abandonedComputer,
      operationId: computerOperationId,
      associatedSessionId: abandonedComputer.sessionId,
      actorSubjectId: abandonedComputer.subjectId,
      name: "Abandoned computer transition",
      placement: {
        kind: "sandbox_group",
        sandboxGroupId: abandonedComputer.sandboxGroupId,
      },
    });
    const computerHolder = `computer-session:${computerPrepared.session.id}`;
    await shared!.admin`
      update sandbox_lease_holders
      set holder_id = ${computerHolder},
          last_heartbeat_at = now() - interval '10 minutes'
      where workspace_id = ${abandonedComputer.workspaceId}
        and holder_id = ${computerSeedHolder}`;
    const computerGeneration = crypto.randomUUID();
    await dispatchComputerSessionOperation(client.db, {
      ...abandonedComputer,
      operationId: computerOperationId,
      computerSessionId: computerPrepared.session.id,
      controllerGeneration: computerGeneration,
      controller: {
        controllerId: "browserd:test",
        controllerGeneration: computerGeneration,
        placementInstanceId: "placement:abandoned-computer",
      },
    });
    await shared!.admin`
      update interaction_operations
      set updated_at = now() - interval '10 minutes'
      where workspace_id = ${abandonedComputer.workspaceId}
        and operation_id = ${computerOperationId}`;

    await reapStaleLeaseHoldersGlobal(client.db, {
      viewerHolderTtlMs: 90_000,
      turnHolderTtlMs: 90_000,
      interactionHolderTtlMs: 90_000,
      idleGraceMs: 0,
    });
    const abandonedRecord = await getBrowserSessionControlRecord(client.db, {
      ...abandoned,
      browserSessionId: prepared.session.id,
      operationId: abandonedOperationId,
    });
    expect(abandonedRecord).toMatchObject({
      session: {
        lifecycle: "lost",
        failureCode: "controller_transition_expired",
        controller: {
          controllerGeneration: abandonedGeneration,
          placementInstanceId: "placement:abandoned",
        },
      },
      operation: {
        state: "outcome_unknown",
      },
    });
    const [settledOperation] = await shared!.admin<
      { state: string; error_code: string; error_retryable: boolean }[]
    >`
      select state, error_code, error_retryable
      from interaction_operations
      where workspace_id = ${abandoned.workspaceId}
        and operation_id = ${abandonedOperationId}`;
    expect(settledOperation).toEqual({
      state: "outcome_unknown",
      error_code: "outcome_unknown",
      error_retryable: false,
    });
    const [abandonedHolderCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sandbox_lease_holders
      where workspace_id = ${abandoned.workspaceId}
        and holder_id = ${abandonedHolder}`;
    expect(abandonedHolderCount?.count).toBe(0);
    const [abandonedLease] = await shared!.admin<{ liveness: string; refcount: number }[]>`
      select liveness, refcount
      from sandbox_leases
      where workspace_id = ${abandoned.workspaceId}
        and sandbox_group_id = ${abandoned.sandboxGroupId}`;
    expect(abandonedLease).toMatchObject({ liveness: "draining", refcount: 0 });

    expect(
      await getBrowserSession(client.db, {
        ...active,
        browserSessionId: activePrepared.session.id,
      }),
    ).toMatchObject({ lifecycle: "active", failureCode: null });
    const [activeHolderCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sandbox_lease_holders
      where workspace_id = ${active.workspaceId}
        and holder_id = ${activeHolder}`;
    expect(activeHolderCount?.count).toBe(1);
    expect(
      await getBrowserSession(client.db, {
        ...pulsed,
        browserSessionId: pulsedPrepared.session.id,
      }),
    ).toMatchObject({ lifecycle: "starting", failureCode: null });
    const [computerSession] = await shared!.admin<
      {
        lifecycle: string;
        failure_code: string;
        controller_generation: string;
        placement_instance_id: string;
      }[]
    >`
      select lifecycle, failure_code, controller_generation, placement_instance_id
      from computer_sessions
      where workspace_id = ${abandonedComputer.workspaceId}
        and id = ${computerPrepared.session.id}`;
    expect(computerSession).toEqual({
      lifecycle: "lost",
      failure_code: "controller_transition_expired",
      controller_generation: computerGeneration,
      placement_instance_id: "placement:abandoned-computer",
    });
    const [computerOperation] = await shared!.admin<
      { state: string; error_code: string; error_retryable: boolean }[]
    >`
      select state, error_code, error_retryable
      from interaction_operations
      where workspace_id = ${abandonedComputer.workspaceId}
        and operation_id = ${computerOperationId}`;
    expect(computerOperation).toEqual({
      state: "outcome_unknown",
      error_code: "outcome_unknown",
      error_retryable: false,
    });
    const [computerHolderCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sandbox_lease_holders
      where workspace_id = ${abandonedComputer.workspaceId}
        and holder_id = ${computerHolder}`;
    expect(computerHolderCount?.count).toBe(0);
    // A missed best-effort release is cleaned even when no transition expires
    // in that reaper pass; otherwise it could pin a sandbox indefinitely.
    const orphan = await fixture();
    const orphanHolder = `browser-session:${crypto.randomUUID()}`;
    const orphanLease = await acquireLease(client.db, {
      computePolicy: "unbounded_test_fixture",
      ...orphan,
      kind: "interaction",
      holderId: orphanHolder,
      subjectId: orphan.sessionId,
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(orphanLease.role).toBe("spawner");
    await commitWarmingToWarm(client.db, {
      ...orphan,
      expectedEpoch: orphanLease.lease.leaseEpoch,
      instanceId: "placement:orphan-holder",
      leaseTtlMs: 45_000,
    });
    await reapStaleLeaseHoldersGlobal(client.db, {
      viewerHolderTtlMs: 90_000,
      turnHolderTtlMs: 90_000,
      interactionHolderTtlMs: 90_000,
      idleGraceMs: 0,
    });
    const [orphanHolderCount] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count
      from sandbox_lease_holders
      where workspace_id = ${orphan.workspaceId}
        and holder_id = ${orphanHolder}`;
    expect(orphanHolderCount?.count).toBe(0);
  }, 60_000);
});
