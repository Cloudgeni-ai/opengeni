import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  ATTACHED_BROWSER_SESSION_CAPABILITIES,
  AttachedBrowserInventoryConflictError,
  activateBrowserSession,
  activateComputerSession,
  bootstrapWorkspace,
  createDb,
  createEnrollment,
  createSandbox,
  createSession,
  disconnectAttachedBrowserDevices,
  dispatchBrowserSessionOperation,
  dispatchComputerSessionOperation,
  getAttachedBrowserDevice,
  getBrowserSession,
  getComputerSessionControlRecord,
  listAttachedBrowserDevices,
  mergeAttachedBrowserConnectionHistory,
  prepareBrowserSessionCreate,
  prepareComputerSessionCreate,
  prepareComputerSessionEnd,
  reconcileAttachedBrowserInventory,
  revokeEnrollment,
  touchBrowserSessionController,
  touchComputerSessionController,
} from "../src";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
let admin: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("attached-browser-devices");
  if (!shared) {
    available = false;
    console.warn("[attached-browser-devices] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  admin = postgres(shared.adminUrl, { max: 2, prepare: false });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await admin?.end().catch(() => undefined);
  await shared?.release();
});

/** The machine is connected, as one reporting its Chrome profiles is: a
 *  profile reaches agents only while its machine does. */
async function connect(enrollmentId: string) {
  await admin!`
    update enrollments set connection_instance_id = 'connection-1',
      connection_lease_expires_at = now() + interval '1 hour'
    where id = ${enrollmentId}`;
}

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `attached-browser-account-${suffix}`,
    accountName: "Attached browser test",
    workspaceExternalSource: "test",
    workspaceExternalId: `attached-browser-workspace-${suffix}`,
    workspaceName: "Attached browser test",
    subjectId: `attached-browser-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const enrollment = await createEnrollment(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    pubkey: `ed25519:${suffix}`,
    os: "macos",
    arch: "arm64",
  });
  await connect(enrollment.id);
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
    enrollmentId: enrollment.id,
  };
}

const capabilities = {
  tabInventory: true,
  debuggerAttachment: true,
  semanticObservation: true,
  screenshots: true,
  liveFrames: true,
  humanInput: true,
  diagnostics: true,
  rawCdp: false,
  linkedComputer: true,
} as const;

function device(
  id: string,
  name: string,
  inventoryRevision = 1,
  connectionGeneration = "extension-1",
) {
  return {
    id,
    name,
    profileLabel: name,
    browserName: "Google Chrome",
    browserVersion: "151.0.7922.108",
    extensionVersion: "1.0.0",
    platform: "macos" as const,
    architecture: "arm64" as const,
    connectionGeneration,
    inventoryRevision,
    tabCount: 2,
    capabilities,
  };
}

async function announceDevice(
  scope: Awaited<ReturnType<typeof fixture>>,
  deviceId: string,
  connectionGeneration: string,
  revision: number,
) {
  return await reconcileAttachedBrowserInventory(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    enrollmentId: scope.enrollmentId,
    snapshot: {
      bridgeGeneration: "bridge-1",
      revision,
      devices: [device(deviceId, "Primary Chrome", revision, connectionGeneration)],
    },
  });
}

const computerCapabilities = {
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
} as const;

async function activateAttachedComputer(
  scope: Awaited<ReturnType<typeof fixture>>,
  deviceId: string,
  placementInstanceId: string,
) {
  const operationId = crypto.randomUUID();
  const prepared = await prepareComputerSessionCreate(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    associatedSessionId: scope.sessionId,
    actorSubjectId: scope.subjectId,
    name: "Attached Chrome computer",
    placement: { kind: "attached_device", deviceId },
  });
  const controller = {
    controllerId: "browserd:attached-test",
    controllerGeneration: crypto.randomUUID(),
    placementInstanceId,
  };
  await dispatchComputerSessionOperation(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    computerSessionId: prepared.session.id,
    controllerGeneration: controller.controllerGeneration,
    controller,
  });
  await activateComputerSession(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    computerSessionId: prepared.session.id,
    controller,
    platform: "macos",
    adapter: "opengeni.ax.v1",
    seatId: "console",
    displayId: "main",
    capabilities: computerCapabilities,
  });
  return { computerSessionId: prepared.session.id, controller };
}

async function activateAttachedBrowser(
  scope: Awaited<ReturnType<typeof fixture>>,
  deviceId: string,
  placementInstanceId: string,
  linkedComputerSessionId?: string,
) {
  const operationId = crypto.randomUUID();
  const prepared = await prepareBrowserSessionCreate(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    associatedSessionId: scope.sessionId,
    actorSubjectId: scope.subjectId,
    name: "Attached Chrome",
    initialUrl: null,
    placement: { kind: "attached_device", deviceId },
    driverId: "opengeni.attached-chrome.v1",
    engine: "chrome",
    headless: false,
    identityId: null,
    baseRevisionId: null,
    linkedComputerSessionId: linkedComputerSessionId ?? null,
    capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
  });
  const controller = {
    controllerId: "browserd:attached-test",
    controllerGeneration: crypto.randomUUID(),
    placementInstanceId,
  };
  await dispatchBrowserSessionOperation(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    browserSessionId: prepared.session.id,
    controllerGeneration: controller.controllerGeneration,
    controller,
  });
  await activateBrowserSession(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    operationId,
    browserSessionId: prepared.session.id,
    controller,
    engineVersion: "151.0.7922.108",
  });
  return { browserSessionId: prepared.session.id, controller };
}

describe("attached browser endpoint registry", () => {
  test("each bridge names the Connected Machine it runs on", async () => {
    if (!available) return;
    const scope = await fixture();
    await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 1,
        devices: [device(crypto.randomUUID(), "Primary Chrome")],
      },
    });
    // Before the machine has its sandbox, it has the Machines list's fallback name.
    expect((await listAttachedBrowserDevices(client.db, scope)).bridges).toEqual([
      expect.objectContaining({
        enrollmentId: scope.enrollmentId,
        sandboxId: null,
        machineName: "macos machine",
      }),
    ]);
    const sandbox = await createSandbox(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      kind: "selfhosted",
      name: "Ada's Mac mini",
      enrollmentId: scope.enrollmentId,
    });
    expect((await listAttachedBrowserDevices(client.db, scope)).bridges).toEqual([
      expect.objectContaining({
        enrollmentId: scope.enrollmentId,
        sandboxId: sandbox.id,
        machineName: "Ada's Mac mini",
      }),
    ]);
  });

  test("persists opaque generations beginning with base64url punctuation", async () => {
    if (!available) return;
    const scope = await fixture();
    const id = crypto.randomUUID();
    for (const [revision, generation] of ["-bridge_generation", "_bridge-generation"].entries()) {
      const result = await reconcileAttachedBrowserInventory(client.db, {
        ...scope,
        snapshot: {
          bridgeGeneration: generation,
          revision: revision + 1,
          devices: [device(id, "Primary Chrome", revision + 1, "extension-1")],
        },
      });
      expect(result.accepted).toBe(true);
      const inventory = await listAttachedBrowserDevices(client.db, scope);
      expect(inventory.bridges[0]?.bridgeGeneration).toBe(generation);
      expect(inventory.devices[0]?.connectionGeneration).toBe("extension-1");
      expect(inventory.devices[0]?.state).toBe("connected");
    }
    // Exercise the database fences independently of API parsing.
    for (const invalid of [
      "",
      ".invalid",
      ":invalid",
      "bad generation",
      "bad/path",
      "x".repeat(257),
    ]) {
      // postgres-js queries are lazy Promise subclasses. Assimilate them before
      // Bun's rejection matcher, which otherwise waits without starting SQL.
      await expect(
        Promise.resolve(shared!.admin`
          UPDATE attached_browser_inventories SET bridge_generation = ${invalid}
          WHERE workspace_id = ${scope.workspaceId} AND enrollment_id = ${scope.enrollmentId}
        `),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        Promise.resolve(shared!.admin`
          UPDATE attached_browser_devices SET connection_generation = ${invalid}
          WHERE workspace_id = ${scope.workspaceId} AND id = ${id}
        `),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });

  test("unchanged profiles keep their physical row while cursor liveness advances and freezes on explicit disconnect", async () => {
    if (!available) return;
    const scope = await fixture();
    const id = crypto.randomUUID();
    const snapshot = {
      bridgeGeneration: "bridge-1",
      revision: 1,
      devices: [device(id, "Primary Chrome")],
    };
    await reconcileAttachedBrowserInventory(client.db, { ...scope, snapshot });
    const physical = async () =>
      (
        await admin!`
      select ctid::text as tuple, xmin::text as version, last_seen_at::text as last_seen_at,
        updated_at::text as updated_at from attached_browser_devices
      where workspace_id = ${scope.workspaceId} and id = ${id}`
      )[0]!;
    const before = await physical();
    const observation = new Date(Date.now() + 60_000);
    await admin!`update attached_browser_inventories set observed_at = ${observation}
      where workspace_id = ${scope.workspaceId} and enrollment_id = ${scope.enrollmentId}`;
    const replay = await reconcileAttachedBrowserInventory(client.db, { ...scope, snapshot });
    expect(replay.changed).toBe(false);
    expect(await physical()).toEqual(before);
    // The cursor cannot go backwards when another API replica has an older clock.
    expect((await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id })).lastSeenAt).toBe(
      observation.toISOString(),
    );
    expect((await listAttachedBrowserDevices(client.db, scope)).devices[0]!.lastSeenAt).toBe(
      observation.toISOString(),
    );
    await disconnectAttachedBrowserDevices(client.db, scope);
    const disconnected = await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id });
    expect(disconnected.state).toBe("disconnected");
    expect(disconnected.lastSeenAt).toBe(observation.toISOString());
    const later = new Date(observation.getTime() + 60_000);
    await admin!`update attached_browser_inventories set observed_at = ${later}
      where workspace_id = ${scope.workspaceId} and enrollment_id = ${scope.enrollmentId}`;
    expect((await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id })).lastSeenAt).toBe(
      disconnected.lastSeenAt,
    );
    expect(
      (await listAttachedBrowserDevices(client.db, { ...scope, includeDisconnected: true }))
        .devices[0]!.lastSeenAt,
    ).toBe(disconnected.lastSeenAt);
    // An equal-revision reconnect is still a material state change, not a digest hit.
    expect(
      (await reconcileAttachedBrowserInventory(client.db, { ...scope, snapshot })).changed,
    ).toBe(true);
    const reconnected = await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id });
    expect(reconnected.state).toBe("connected");
    expect(reconnected.lastSeenAt).toBe(later.toISOString());
    expect(
      (
        await reconcileAttachedBrowserInventory(client.db, {
          ...scope,
          snapshot: { ...snapshot, devices: [device(id, "Renamed Chrome")] },
        })
      ).changed,
    ).toBe(true);
    expect((await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id })).name).toBe(
      "Renamed Chrome",
    );
  });

  test("unchanged snapshots do not queue behind controller device locks; changes still take those locks", async () => {
    if (!available) return;
    const scope = await fixture();
    const id = crypto.randomUUID();
    const snapshot = {
      bridgeGeneration: "bridge-1",
      revision: 1,
      devices: [device(id, "Primary Chrome")],
    };
    await reconcileAttachedBrowserInventory(client.db, { ...scope, snapshot });
    let release!: () => void;
    let acquired!: () => void;
    const held = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = admin!.begin(async (tx) => {
      await tx`select id from attached_browser_devices where workspace_id = ${scope.workspaceId} and id = ${id} for update`;
      acquired();
      await finish;
    });
    let unchanged: ReturnType<typeof reconcileAttachedBrowserInventory> | undefined;
    let changed: ReturnType<typeof reconcileAttachedBrowserInventory> | undefined;
    try {
      await held;
      unchanged = reconcileAttachedBrowserInventory(client.db, { ...scope, snapshot });
      expect(
        await Promise.race([unchanged.then(() => true), Bun.sleep(1_000).then(() => false)]),
      ).toBe(true);
      expect((await unchanged).changed).toBe(false);
      let completed = false;
      changed = reconcileAttachedBrowserInventory(client.db, {
        ...scope,
        snapshot: { ...snapshot, revision: 2, devices: [device(id, "New Chrome")] },
      });
      void changed.then(
        () => {
          completed = true;
        },
        () => undefined,
      );
      const deadline = Date.now() + 1_000;
      let waiting = false;
      while (Date.now() < deadline) {
        const [row] = await admin!`select exists(select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%attached_browser_devices%') as waiting`;
        if (row!.waiting) {
          waiting = true;
          break;
        }
        await Bun.sleep(5);
      }
      expect(waiting).toBe(true);
      expect(completed).toBe(false);
      release();
      await controller;
      expect((await changed).changed).toBe(true);
      expect((await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id })).name).toBe(
        "New Chrome",
      );
    } finally {
      release();
      await controller;
      await Promise.allSettled([unchanged, changed]);
    }
  });

  test("disconnect waits for an accepted snapshot before freezing its observation", async () => {
    if (!available) return;
    const scope = await fixture();
    const id = crypto.randomUUID();
    await announceDevice(scope, id, "extension-1", 1);
    const observation = new Date(Date.now() + 60_000);
    let release!: () => void;
    let acquired!: () => void;
    const held = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshot = admin!.begin(async (tx) => {
      await tx`select id from enrollments where id = ${scope.enrollmentId} for update`;
      await tx`update attached_browser_inventories set observed_at = ${observation}
        where workspace_id = ${scope.workspaceId} and enrollment_id = ${scope.enrollmentId}`;
      acquired();
      await finish;
    });
    let disconnect: ReturnType<typeof disconnectAttachedBrowserDevices> | undefined;
    try {
      await held;
      let completed = false;
      disconnect = disconnectAttachedBrowserDevices(client.db, scope);
      void disconnect.then(
        () => {
          completed = true;
        },
        () => undefined,
      );
      let waiting = false;
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        const [row] = await admin!`select exists(select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%enrollments%') as waiting`;
        if (row!.waiting) {
          waiting = true;
          break;
        }
        await Bun.sleep(5);
      }
      expect(waiting).toBe(true);
      expect(completed).toBe(false);
      release();
      await snapshot;
      expect((await disconnect).changed).toBe(true);
      const result = await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id });
      expect(result.state).toBe("disconnected");
      expect(result.lastSeenAt).toBe(observation.toISOString());
    } finally {
      release();
      await snapshot;
      await Promise.allSettled([disconnect]);
    }
  });

  test("a profile omitted from a later snapshot freezes the preceding full-snapshot observation", async () => {
    if (!available) return;
    const scope = await fixture();
    const id = crypto.randomUUID();
    await announceDevice(scope, id, "extension-1", 1);
    const observation = new Date(Date.now() + 60_000);
    await admin!`update attached_browser_inventories set observed_at = ${observation}
      where workspace_id = ${scope.workspaceId} and enrollment_id = ${scope.enrollmentId}`;
    await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: { bridgeGeneration: "bridge-1", revision: 2, devices: [] },
    });
    const disconnected = await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id });
    expect(disconnected.state).toBe("disconnected");
    expect(disconnected.lastSeenAt).toBe(observation.toISOString());
    await admin!`update attached_browser_inventories set observed_at = ${new Date(observation.getTime() + 60_000)}
      where workspace_id = ${scope.workspaceId} and enrollment_id = ${scope.enrollmentId}`;
    expect((await getAttachedBrowserDevice(client.db, { ...scope, deviceId: id })).lastSeenAt).toBe(
      disconnected.lastSeenAt,
    );
  });

  test("reconciles full snapshots, ignores stale revisions, and preserves offline history", async () => {
    if (!available) return;
    const scope = await fixture();
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();

    const created = await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 1,
        devices: [device(firstId, "Primary Chrome"), device(secondId, "Work Chrome")],
      },
    });
    expect(created).toMatchObject({ accepted: true, changed: true });
    const initial = await listAttachedBrowserDevices(client.db, scope);
    expect(initial.bridges).toHaveLength(1);
    expect(initial.bridges[0]).toMatchObject({
      enrollmentId: scope.enrollmentId,
      state: "online",
      bridgeGeneration: "bridge-1",
      inventoryRevision: 1,
      connectedProfileCount: 2,
    });
    expect(initial.devices.map((entry) => entry.id).sort()).toEqual([firstId, secondId].sort());
    expect(initial.devices.every((entry) => entry.state === "connected")).toBe(true);

    const replay = await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 1,
        devices: [device(firstId, "Primary Chrome"), device(secondId, "Work Chrome")],
      },
    });
    expect(replay).toEqual({
      accepted: true,
      changed: false,
      revision: created.revision,
    });

    const stale = await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: { bridgeGeneration: "bridge-1", revision: 0, devices: [] },
    });
    expect(stale).toEqual({
      accepted: false,
      changed: false,
      revision: created.revision,
    });
    expect((await listAttachedBrowserDevices(client.db, scope)).devices).toHaveLength(2);

    const changed = await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-1",
        revision: 2,
        devices: [{ ...device(firstId, "Personal Chrome", 2), tabCount: 3 }],
      },
    });
    expect(changed.changed).toBe(true);
    expect(changed.revision).toBeGreaterThan(created.revision);
    const live = await listAttachedBrowserDevices(client.db, scope);
    expect(live.bridges[0]).toMatchObject({
      bridgeGeneration: "bridge-1",
      inventoryRevision: 2,
      connectedProfileCount: 1,
    });
    expect(live.devices).toHaveLength(1);
    expect(live.devices[0]).toMatchObject({
      id: firstId,
      name: "Personal Chrome",
      state: "connected",
      tabCount: 3,
    });
    const history = await listAttachedBrowserDevices(client.db, {
      ...scope,
      includeDisconnected: true,
    });
    expect(history.devices).toHaveLength(2);
    expect(history.devices.find((entry) => entry.id === secondId)).toMatchObject({
      state: "disconnected",
    });

    const disconnected = await disconnectAttachedBrowserDevices(client.db, scope);
    expect(disconnected.changed).toBe(true);
    expect(
      (
        await getAttachedBrowserDevice(client.db, {
          ...scope,
          deviceId: firstId,
        })
      ).state,
    ).toBe("disconnected");

    const reconnected = await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-2",
        revision: 0,
        devices: [
          {
            ...device(firstId, "Personal Chrome", 0),
            connectionGeneration: "extension-2",
          },
        ],
      },
    });
    expect(reconnected).toMatchObject({ accepted: true, changed: true });
    expect(
      (
        await getAttachedBrowserDevice(client.db, {
          ...scope,
          deviceId: firstId,
        })
      ).state,
    ).toBe("connected");
  });

  test("does not let another machine claim an existing endpoint id", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-a",
        revision: 1,
        devices: [device(deviceId, "First Chrome")],
      },
    });
    const other = await createEnrollment(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      os: "macos",
      arch: "arm64",
    });
    await expect(
      reconcileAttachedBrowserInventory(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        enrollmentId: other.id,
        snapshot: {
          bridgeGeneration: "bridge-b",
          revision: 1,
          devices: [device(deviceId, "Stolen Chrome")],
        },
      }),
    ).rejects.toBeInstanceOf(AttachedBrowserInventoryConflictError);
  });

  test("records why each connection generation ended", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    const snapshot = (
      bridgeGeneration: string,
      revision: number,
      connectionGeneration: string | null,
      connectionEnds: Array<{
        connectionGeneration: string;
        reason: "browser_closed_port" | "native_host_lost";
        endedAt: string;
        connectedMs: number;
      }> = [],
    ) => ({
      ...scope,
      snapshot: {
        bridgeGeneration,
        revision,
        devices: connectionGeneration
          ? [device(deviceId, "Primary Chrome", 1, connectionGeneration)]
          : [],
        connectionEnds: connectionEnds.map((end) => ({ deviceId, detail: null, ...end })),
      },
    });
    const readHistory = async () => {
      const [row] = await admin!<{ connection_history: unknown[]; updated_at: Date }[]>`
        select connection_history, updated_at from attached_browser_devices where id = ${deviceId}
      `;
      return row!;
    };

    await reconcileAttachedBrowserInventory(client.db, snapshot("bridge-1", 1, "extension-1"));
    expect((await readHistory()).connection_history).toEqual([]);

    const closedPort = {
      connectionGeneration: "extension-1",
      reason: "browser_closed_port" as const,
      endedAt: "2026-01-02T03:04:05.000Z",
      connectedMs: 1_200,
    };
    await reconcileAttachedBrowserInventory(
      client.db,
      snapshot("bridge-1", 2, "extension-2", [closedPort]),
    );
    const reported = await readHistory();
    expect(reported.connection_history).toEqual([{ ...closedPort, detail: null, source: "agent" }]);

    // The bridge repeats its recent ends in every snapshot; a repeat is not a change.
    const repeated = await reconcileAttachedBrowserInventory(
      client.db,
      snapshot("bridge-1", 3, "extension-2", [closedPort]),
    );
    expect(repeated.changed).toBe(false);
    expect(await readHistory()).toEqual(reported);

    // An agent too old to report still leaves a server-inferred record.
    await reconcileAttachedBrowserInventory(client.db, snapshot("bridge-1", 4, null));
    expect((await readHistory()).connection_history).toMatchObject([
      { connectionGeneration: "extension-1", source: "agent" },
      { connectionGeneration: "extension-2", reason: "unreported", source: "server" },
    ]);

    // The bridge's own observation replaces the inference for that generation.
    await reconcileAttachedBrowserInventory(
      client.db,
      snapshot("bridge-1", 5, "extension-3", [
        closedPort,
        {
          connectionGeneration: "extension-2",
          reason: "native_host_lost",
          endedAt: new Date().toISOString(),
          connectedMs: 5_000,
        },
      ]),
    );
    expect((await readHistory()).connection_history).toMatchObject([
      { connectionGeneration: "extension-1", reason: "browser_closed_port" },
      { connectionGeneration: "extension-2", reason: "native_host_lost", source: "agent" },
    ]);

    // A replaced bridge forgot its ends; the server attributes them to the restart.
    await reconcileAttachedBrowserInventory(client.db, snapshot("bridge-2", 0, "extension-4"));
    expect((await readHistory()).connection_history).toMatchObject([
      { connectionGeneration: "extension-1" },
      { connectionGeneration: "extension-2" },
      { connectionGeneration: "extension-3", reason: "agent_restarted", source: "server" },
    ]);
  });

  test("keeps connection history bounded and lets agent reports win", () => {
    const entry = (generation: number, source: "agent" | "server") => ({
      connectionGeneration: `extension-${generation}`,
      reason: source === "agent" ? ("native_host_lost" as const) : ("unreported" as const),
      detail: null,
      endedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, generation)).toISOString(),
      connectedMs: source === "agent" ? 10 : null,
      source,
    });
    const full = Array.from({ length: 50 }, (_, index) => entry(index + 10, "server"));
    expect(mergeAttachedBrowserConnectionHistory(full, [entry(1, "agent")])).toBeNull();
    expect(mergeAttachedBrowserConnectionHistory(full, [entry(15, "server")])).toBeNull();
    const upgraded = mergeAttachedBrowserConnectionHistory(full, [entry(15, "agent")]);
    expect(upgraded?.[5]).toEqual(entry(15, "agent"));
    expect(mergeAttachedBrowserConnectionHistory(upgraded!, [entry(15, "server")])).toBeNull();
    const appended = mergeAttachedBrowserConnectionHistory(full, [entry(99, "server")]);
    expect(appended).toHaveLength(50);
    expect(appended?.[0]?.connectionGeneration).toBe("extension-11");
    expect(appended?.at(-1)?.connectionGeneration).toBe("extension-99");
  });

  test("lets a re-enrolled machine reclaim a profile from its revoked enrollment", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await reconcileAttachedBrowserInventory(client.db, {
      ...scope,
      snapshot: {
        bridgeGeneration: "bridge-before-reinstall",
        revision: 1,
        devices: [device(deviceId, "Chrome before reinstall")],
      },
    });
    expect(
      await revokeEnrollment(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        enrollmentId: scope.enrollmentId,
      }),
    ).toEqual({ revoked: true });

    const replacement = await createEnrollment(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      pubkey: `ed25519:${crypto.randomUUID()}`,
      os: "macos",
      arch: "arm64",
    });
    await connect(replacement.id);
    const reclaimed = await reconcileAttachedBrowserInventory(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      enrollmentId: replacement.id,
      snapshot: {
        bridgeGeneration: "bridge-after-reinstall",
        revision: 0,
        devices: [
          {
            ...device(deviceId, "Chrome after reinstall", 0),
            connectionGeneration: "extension-after-reinstall",
          },
        ],
      },
    });

    expect(reclaimed).toMatchObject({ accepted: true, changed: true });
    expect(
      await getAttachedBrowserDevice(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        subjectId: scope.subjectId,
        deviceId,
      }),
    ).toMatchObject({
      enrollmentId: replacement.id,
      name: "Chrome after reinstall",
      state: "connected",
      inventoryRevision: 0,
    });
  });

  test("terminalizes a linked BrowserSession/ComputerSession pair when generation changes", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const computer = await activateAttachedComputer(scope, deviceId, "extension-1");
    const browser = await activateAttachedBrowser(
      scope,
      deviceId,
      "extension-1",
      computer.computerSessionId,
    );
    const pendingOperationId = crypto.randomUUID();
    const pending = await prepareBrowserSessionCreate(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      operationId: pendingOperationId,
      associatedSessionId: scope.sessionId,
      actorSubjectId: scope.subjectId,
      name: "Pending attached Chrome",
      initialUrl: null,
      placement: { kind: "attached_device", deviceId },
      driverId: "opengeni.attached-chrome.v1",
      engine: "chrome",
      headless: false,
      identityId: null,
      baseRevisionId: null,
      linkedComputerSessionId: null,
      capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
    });
    await dispatchBrowserSessionOperation(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      operationId: pendingOperationId,
      browserSessionId: pending.session.id,
      controllerGeneration: crypto.randomUUID(),
    });

    const rotated = await announceDevice(scope, deviceId, "extension-2", 2);
    expect(rotated).toMatchObject({ accepted: true, changed: true });

    expect(
      await prepareBrowserSessionCreate(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        operationId: pendingOperationId,
        associatedSessionId: scope.sessionId,
        actorSubjectId: scope.subjectId,
        name: "Pending attached Chrome",
        initialUrl: null,
        placement: { kind: "attached_device", deviceId },
        driverId: "opengeni.attached-chrome.v1",
        engine: "chrome",
        headless: false,
        identityId: null,
        baseRevisionId: null,
        linkedComputerSessionId: null,
        capabilities: ATTACHED_BROWSER_SESSION_CAPABILITIES,
      }),
    ).toMatchObject({
      operation: {
        state: "outcome_unknown",
        replayed: true,
        error: { code: "outcome_unknown", retryable: false },
      },
    });

    const lostBrowser = await getBrowserSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      browserSessionId: browser.browserSessionId,
    });
    const lostComputer = (
      await getComputerSessionControlRecord(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        computerSessionId: computer.computerSessionId,
      })
    ).session;
    expect(lostBrowser).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
      placement: { kind: "attached_device", deviceId },
      controller: {
        placementInstanceId: "extension-1",
      },
    });
    expect(lostComputer).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
      placement: { kind: "attached_device", deviceId },
      controller: {
        placementInstanceId: "extension-1",
      },
    });
    expect(
      await touchBrowserSessionController(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
        controllerGeneration: browser.controller.controllerGeneration,
      }),
    ).toBe(false);
    expect(
      await touchComputerSessionController(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        computerSessionId: computer.computerSessionId,
        controllerGeneration: computer.controller.controllerGeneration,
      }),
    ).toBe(false);
  });

  test("terminalizes a browser-only attached session when generation changes", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const browser = await activateAttachedBrowser(scope, deviceId, "extension-1");

    await announceDevice(scope, deviceId, "extension-2", 2);
    expect(
      await getBrowserSession(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
      }),
    ).toMatchObject({
      lifecycle: "lost",
      failureCode: "controller_transition_expired",
      controller: { placementInstanceId: "extension-1" },
    });
  });

  test("leaves an in-flight ComputerSession end untouched when generation changes", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const computer = await activateAttachedComputer(scope, deviceId, "extension-1");
    const ending = await prepareComputerSessionEnd(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      computerSessionId: computer.computerSessionId,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
    });
    expect(ending.session.lifecycle).toBe("ending");

    await announceDevice(scope, deviceId, "extension-2", 2);
    expect(
      (
        await getComputerSessionControlRecord(client.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          computerSessionId: computer.computerSessionId,
        })
      ).session,
    ).toMatchObject({
      lifecycle: "ending",
      failureCode: null,
      controller: { placementInstanceId: "extension-1" },
    });
  });

  test("a lost linked BrowserSession does not block ComputerSession end after generation change", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const computer = await activateAttachedComputer(scope, deviceId, "extension-1");
    await activateAttachedBrowser(scope, deviceId, "extension-1", computer.computerSessionId);
    await announceDevice(scope, deviceId, "extension-2", 2);

    const ended = await prepareComputerSessionEnd(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      computerSessionId: computer.computerSessionId,
      operationId: crypto.randomUUID(),
      actorSubjectId: scope.subjectId,
    });
    expect(ended.session).toMatchObject({
      id: computer.computerSessionId,
      lifecycle: "ending",
    });
  });

  test("same-generation inventory refresh leaves live attached sessions untouched", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const computer = await activateAttachedComputer(scope, deviceId, "extension-1");
    const browser = await activateAttachedBrowser(
      scope,
      deviceId,
      "extension-1",
      computer.computerSessionId,
    );

    const refreshed = await announceDevice(scope, deviceId, "extension-1", 1);
    expect(refreshed.accepted).toBe(true);
    expect(
      await getBrowserSession(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
      }),
    ).toMatchObject({
      lifecycle: "active",
      failureCode: null,
      controller: { placementInstanceId: "extension-1" },
    });
    expect(
      (
        await getComputerSessionControlRecord(client.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          computerSessionId: computer.computerSessionId,
        })
      ).session,
    ).toMatchObject({
      lifecycle: "active",
      failureCode: null,
      controller: { placementInstanceId: "extension-1" },
    });
    expect(
      await touchBrowserSessionController(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
        controllerGeneration: browser.controller.controllerGeneration,
      }),
    ).toBe(true);
  });

  test("a controller heartbeat on a stale placement generation is rejected and ends its sessions", async () => {
    if (!available) return;
    const scope = await fixture();
    const deviceId = crypto.randomUUID();
    await announceDevice(scope, deviceId, "extension-1", 1);
    const browser = await activateAttachedBrowser(scope, deviceId, "extension-1");
    const computer = await activateAttachedComputer(scope, deviceId, "extension-1");

    await shared!.admin`
      update attached_browser_devices
      set connection_generation = 'extension-stale'
      where workspace_id = ${scope.workspaceId} and id = ${deviceId}`;

    expect(
      await touchBrowserSessionController(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
        controllerGeneration: browser.controller.controllerGeneration,
      }),
    ).toBe(false);
    expect(
      await touchComputerSessionController(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        computerSessionId: computer.computerSessionId,
        controllerGeneration: computer.controller.controllerGeneration,
      }),
    ).toBe(false);
    expect(
      await getBrowserSession(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        browserSessionId: browser.browserSessionId,
      }),
    ).toMatchObject({ lifecycle: "lost", failureCode: "controller_transition_expired" });
    expect(
      (
        await getComputerSessionControlRecord(client.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          computerSessionId: computer.computerSessionId,
        })
      ).session,
    ).toMatchObject({ lifecycle: "lost", failureCode: "controller_transition_expired" });
  });
});
