import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const sourceUrl = new URL("../src/", import.meta.url);

// A browser or Desktop opened on one Connected Machine stays there when its
// task moves to another. End reaches it on its own machine wherever the task
// works, and also ends one an older server recorded as lost to such a move.
describe("ending a browser or Desktop on a Connected Machine", () => {
  test("one End reaches it on its own machine, wherever its task works now", async () => {
    const directory = await mkdtemp("/tmp/og-api-end-former-placement-");
    const script = join(directory, "synthetic-end-former-placement.ts");
    await writeFile(script, `(${endFormerPlacementFixture.toString()})()`, { mode: 0o600 });
    const child = Bun.spawn([process.execPath, "--no-env-file", script, sourceUrl.href], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const results = JSON.parse(stdout) as Array<Record<string, unknown>>;
      for (const resource of ["computer", "browser"]) {
        expect(results.filter((result) => result.resource === resource)).toEqual([
          ...[
            "task on another machine",
            "task on the same machine",
            "already lost to a move by an older server",
          ].map((scenario) => ({
            resource,
            scenario,
            status: 200,
            lifecycle: "ended",
            calls: ["prepare", "reach its own machine", "dispatch", "end there", "complete"],
          })),
          {
            resource,
            scenario: "its machine is offline",
            status: 503,
            // Not ended: it can be ended once that machine is back.
            lifecycle: "active",
            calls: [
              "prepare",
              "reach its own machine",
              ...(resource === "browser" ? ["restore prepared end"] : []),
            ],
          },
        ]);
      }
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
});

/** Drives both End routes in a separate process against a fake store and a
 * fake machine that records which machine was named and what ended there. */
async function endFormerPlacementFixture() {
  const sourceHref = process.argv[2]!;
  const apiDirectory = new URL("..", sourceHref).pathname;
  const resolveFromApi = (name: string) => Bun.resolveSync(name, apiDirectory);
  const { mock } = await import("bun:test");
  const { randomUUID } = await import("node:crypto");
  const { Hono } = (await import(resolveFromApi("hono"))) as typeof import("hono");
  const { HTTPException } = (await import(
    resolveFromApi("hono/http-exception")
  )) as typeof import("hono/http-exception");
  const db = (await import(resolveFromApi("@opengeni/db"))) as typeof import("@opengeni/db");
  const core = (await import(resolveFromApi("@opengeni/core"))) as typeof import("@opengeni/core");
  const { testSettings } = (await import(
    resolveFromApi("@opengeni/testing")
  )) as typeof import("@opengeni/testing");
  const accountId = randomUUID(),
    workspaceId = randomUUID(),
    resourceId = randomUUID(),
    sourceSessionId = randomUUID(),
    formerMachine = randomUUID(),
    currentMachine = randomUUID(),
    controllerGeneration = randomUUID(),
    at = "2026-10-23T12:00:00.000Z";
  const grant = {
    accountId,
    workspaceId,
    subjectId: "synthetic-user",
    principalKind: "human",
    permissions: ["sessions:read", "sessions:control"],
  };
  const placement = { kind: "connected_machine", sandboxId: formerMachine };
  type State = {
    resource: "computer" | "browser";
    lifecycle: string;
    failureCode: string | null;
    bound: boolean;
    moved: boolean;
    reachable: boolean;
    calls: string[];
  };
  let state: State;
  const session = () => {
    const controller = state.bound
      ? { controllerId: "opengeni-browserd", controllerGeneration, placementInstanceId: "instance" }
      : null;
    const common = {
      id: resourceId,
      accountId,
      workspaceId,
      name: "Synthetic",
      lifecycle: state.lifecycle,
      placement,
      controller,
      associations: [],
      createdBySubjectId: grant.subjectId,
      createdAt: at,
      lastUsedAt: at,
      failureCode: state.failureCode,
    };
    return state.resource === "computer"
      ? {
          ...common,
          platform: null,
          adapter: null,
          seatId: null,
          displayId: null,
          capabilities: null,
        }
      : {
          ...common,
          driverId: "opengeni.cdp.v1",
          engine: "chromium",
          engineVersion: null,
          headless: true,
          identityId: null,
          baseRevisionId: null,
          networkRouteId: null,
          linkedComputerSessionId: null,
          capabilities: db.MANAGED_BROWSER_SESSION_CAPABILITIES,
        };
  };
  const record = () => ({
    sourceSessionId,
    tokenGeneration: 1,
    controllerHostSandboxGroupId: null,
    networkRouteAuthority: null,
    deviceWorkspaceId: null,
    session: session(),
  });
  const receipt = (operationId: string, settled: boolean) => ({
    operationId,
    resourceKind: state.resource === "computer" ? "computer_session" : "browser_session",
    resourceId,
    kind: "end",
    state: settled ? "completed" : "prepared",
    replayed: false,
    error: null,
    createdAt: at,
    dispatchedAt: null,
    settledAt: settled ? at : null,
  });
  const prepare = async (_db: unknown, input: { operationId: string }) => {
    state.calls.push("prepare");
    return { session: session(), operation: receipt(input.operationId, false) };
  };
  const complete = async (_db: unknown, input: { operationId: string }) => {
    state.calls.push("complete");
    state.lifecycle = "ended";
    state.failureCode = null;
    state.bound = false;
    return { session: session(), operation: receipt(input.operationId, true) };
  };
  const dispatch = async () => {
    state.calls.push("dispatch");
  };
  mock.module(resolveFromApi("@opengeni/db"), () => ({
    ...db,
    getComputerSessionControlRecord: async () => record(),
    getBrowserSessionControlRecord: async () => record(),
    getSession: async () => ({
      id: sourceSessionId,
      workspaceId,
      activeSandboxId: state.moved ? currentMachine : formerMachine,
    }),
    interactionControllerGone: async () => false,
    prepareComputerSessionEnd: prepare,
    prepareBrowserSessionEnd: prepare,
    completeComputerSessionEnd: complete,
    completeBrowserSessionEnd: complete,
    dispatchComputerSessionOperation: dispatch,
    dispatchBrowserSessionOperation: dispatch,
    failPreparedBrowserSessionEnd: async () => {
      state.calls.push("restore prepared end");
    },
  }));
  mock.module(resolveFromApi("@opengeni/core"), () => ({
    ...core,
    requireAccessGrant: async () => grant,
    requireSessionAuthorization: async () => ({}),
  }));
  const channelHref = new URL("./sandbox/channel-a.ts", sourceHref).href;
  const channel = await import(channelHref);
  const machineRoute = async (
    _services: unknown,
    context: { machineSandboxId?: string },
    callback: (handle: unknown) => Promise<unknown>,
  ) => {
    state.calls.push(
      context.machineSandboxId === formerMachine
        ? "reach its own machine"
        : "reach another machine",
    );
    if (!state.reachable) {
      throw new HTTPException(503, { message: "synthetic offline machine" });
    }
    return await callback({
      lease: null,
      pinnedMachine: { sandboxId: formerMachine, enrollment: { status: "active" } },
      routingSession: {
        prime: async () => ({
          kind: "selfhosted",
          sandboxId: formerMachine,
          providerInstanceId: "instance",
          session: {},
        }),
      },
    });
  };
  mock.module(channelHref, () => ({
    ...channel,
    withChannelA: machineRoute,
    withChannelARead: machineRoute,
  }));
  const runtime = (await import(
    resolveFromApi("@opengeni/runtime/sandbox")
  )) as typeof import("@opengeni/runtime/sandbox");
  const endThere = async () => {
    state.calls.push("end there");
  };
  mock.module(resolveFromApi("@opengeni/runtime/sandbox"), () => ({
    ...runtime,
    provisionBrowserControlClient: async () => ({
      client: { endSession: endThere, endComputerSession: endThere },
    }),
  }));
  const { registerComputerSessionRoutes } = await import(
    new URL("./routes/computer-sessions.ts", sourceHref).href
  );
  const { registerBrowserSessionRoutes } = await import(
    new URL("./routes/browser-sessions.ts", sourceHref).href
  );
  const app = new Hono();
  app.onError((error, context) =>
    context.json(
      { message: error.message },
      ((error as { status?: number }).status ?? 500) as never,
    ),
  );
  const deps = {
    settings: testSettings({ delegationSecret: "synthetic-controller-authority" }),
    db: {},
    bus: {},
  } as never;
  registerComputerSessionRoutes(app, deps);
  registerBrowserSessionRoutes(app, deps);
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  const results = [];
  try {
    for (const resource of ["computer", "browser"] as const) {
      for (const scenario of [
        "task on another machine",
        "task on the same machine",
        "already lost to a move by an older server",
        "its machine is offline",
      ]) {
        const lost = scenario === "already lost to a move by an older server";
        state = {
          resource,
          lifecycle: lost ? "lost" : "active",
          failureCode: lost ? "source_placement_changed" : null,
          bound: true,
          moved: scenario !== "task on the same machine",
          reachable: scenario !== "its machine is offline",
          calls: [],
        };
        const response = await app.request(
          `https://api.example.test/v1/workspaces/${workspaceId}/${resource}-sessions/${resourceId}/end`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operationId: randomUUID() }),
          },
        );
        await response.text();
        results.push({
          resource,
          scenario,
          status: response.status,
          lifecycle: state.lifecycle,
          calls: state.calls,
        });
      }
    }
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
  console.log(JSON.stringify(results));
}
