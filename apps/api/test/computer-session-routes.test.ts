import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import type { ApiRouteDeps } from "@opengeni/core";
import { AttachedBrowserDeviceNotFoundError } from "@opengeni/db";
import { Hono } from "hono";

import { registeredApiRoutes } from "../../../scripts/public-api/action-catalog";
import surface from "../../../scripts/public-api/surface.gen.json";
import { connectedInteractionRouteSession } from "../src/connected-interaction-route";
import { computerRouteError } from "../src/routes/computer-sessions/requests";
import { registerComputerSessionRoutes } from "../src/routes/computer-sessions";

const routeUrl = new URL("../src/routes/computer-sessions.ts", import.meta.url);
const computerSessionRoot = "/v1/workspaces/:workspaceId/computer-sessions";
type Route = { method: string; path: string };

function isComputerSessionRoute(route: Route): boolean {
  return route.path === computerSessionRoot || route.path.startsWith(`${computerSessionRoot}/`);
}

function routeKey(route: Route): string {
  return `${route.method} ${route.path}`;
}

function assertComputerRouteSurface(actual: readonly Route[], expected: readonly Route[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const route of actual) {
    const key = routeKey(route);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  expect(duplicates).toEqual(new Set());
  expect(seen).toEqual(new Set(expected.map(routeKey)));
}

describe("ComputerSession route discipline", () => {
  test("an unknown attached device is a 404 that names the connected-machine placement", () => {
    const error = computerRouteError(
      new AttachedBrowserDeviceNotFoundError("Attached browser not found"),
      "open",
    );
    expect(error.status).toBe(404);
    expect(error.message).toContain("connected_machine");
    expect(error.message).toContain("sandboxId");
  });

  test("registers the entire public ComputerSession contract in the module and composed API", () => {
    const app = new Hono();
    // Registration must not perform resource access or start a controller.
    registerComputerSessionRoutes(app, {} as ApiRouteDeps);
    const expected = surface.routes.filter(isComputerSessionRoute);
    expect(expected).not.toEqual([]);
    assertComputerRouteSurface(app.routes, expected);
    assertComputerRouteSurface(registeredApiRoutes().filter(isComputerSessionRoute), expected);
  });

  test("route coverage rejects missing, wrong-method, uncontracted and duplicate handlers", () => {
    const expected = surface.routes.filter(isComputerSessionRoute);
    expect(expected).not.toEqual([]);
    // Every published operation, including input posture, must be registered;
    // a path with the wrong verb or a shadowed handler is not equivalent.
    for (const removed of expected) {
      expect(() =>
        assertComputerRouteSurface(
          expected.filter((route) => routeKey(route) !== routeKey(removed)),
          expected,
        ),
      ).toThrow();
    }
    const operation = expected[0]!;
    for (const invalid of [
      expected.map((route) => (route === operation ? { ...route, method: "UNSUPPORTED" } : route)),
      [...expected, { method: "POST", path: `${computerSessionRoot}/uncontracted` }],
      [...expected, operation],
    ]) {
      expect(() => assertComputerRouteSurface(invalid, expected)).toThrow();
    }
    // Route registration order is not a public lifecycle or control invariant.
    assertComputerRouteSurface([...expected].reverse(), expected);
  });

  test("unsupported suspend and resume do not become public lifecycle operations", async () => {
    const app = new Hono();
    registerComputerSessionRoutes(app, {} as ApiRouteDeps);
    const resource = computerSessionRoot.replace(":workspaceId", "workspace") + "/computer";
    for (const operation of ["suspend", "resume"]) {
      for (const method of ["GET", "POST"]) {
        expect((await app.request(`${resource}/${operation}`, { method })).status).toBe(404);
      }
    }
  });

  test("authenticates before parsing and derives physical facts only from controller output", async () => {
    const source = await readFile(routeUrl, "utf8");
    const start = source.indexOf('app.post("/v1/workspaces/:workspaceId/computer-sessions"');
    const end = source.indexOf("app.get(", start);
    const create = source.slice(start, end);
    expect(create.indexOf("requireAccessGrant")).toBeGreaterThanOrEqual(0);
    expect(create.indexOf("requireAccessGrant")).toBeLessThan(
      create.indexOf("parseJsonBody(context, CreateComputerSessionRequest)"),
    );
    expect(create.indexOf("createComputerSession")).toBeLessThan(
      create.indexOf("activateComputerSession"),
    );
    for (const field of [
      "physical.platform",
      "physical.adapter",
      "physical.seatId",
      "physical.displayId",
      "physical.capabilities",
    ]) {
      expect(create).toContain(field);
    }
  });

  test("restarts a parked chat sandbox with the object storage holding its archive", async () => {
    // The first computer or browser call after a chat's own sandbox parked
    // starts it again from its workspace archive, which lives in object storage.
    for (const route of ["computer-sessions.ts", "browser-sessions.ts"]) {
      const source = await readFile(new URL(`../src/routes/${route}`, import.meta.url), "utf8");
      const services = source.slice(
        source.indexOf("const channelServices = {"),
        source.indexOf("};", source.indexOf("const channelServices = {")),
      );
      expect(services).toContain("objectStorage: deps.objectStorage");
    }
  });

  test("admits every active operation through the exact durable controller and lease fence", async () => {
    const source = await readFile(routeUrl, "utf8");
    const active = source.slice(source.indexOf("async function withActiveComputerController"));
    expect(active.indexOf("touchComputerSessionController(deps.db")).toBeLessThan(
      active.indexOf("return await withComputerPlacement("),
    );
    expect(source).toContain("holderId: interactionHolderId(computerSessionId)");
    expect(source).toContain("return `computer-session:${computerSessionId}`");
    expect(source).toContain("expectedPlacementInstanceId");
    const holder = source.slice(
      source.indexOf("async function ensureInteractionHolder"),
      source.indexOf("async function releaseInteractionHolder"),
    );
    expect(holder).toContain('imagePolicy: "new_creates_only"');
    expect(holder).toContain("expectedEpoch: placement.lease.leaseEpoch");
    expect(holder).toContain("rigVersionId: sourceSession.rigVersionId");
  });

  test("routes attached-device ComputerSessions through the exact connected agent fence", async () => {
    const source = await readFile(routeUrl, "utf8");
    const placement = source.slice(
      source.indexOf("async function withComputerPlacement"),
      source.indexOf("async function withActiveComputerController"),
    );
    expect(placement).toContain('expectedPlacement?.kind === "attached_device"');
    expect(placement).toContain("getAttachedBrowserDevice(deps.db");
    expect(placement).toContain("getLiveEnrollmentConnection(");
    expect(placement).toContain("enrollment.connectionInstanceId");
    expect(placement).toContain("buildSelfhostedBackendSession({");
    expect(placement).toContain("new NatsControlRpc(");
    expect(placement).toContain("attachedEndPlacementInstanceId(");
    expect(placement).toContain("device.connectionGeneration");
    // A profile or machine that isn't connected refuses with the code that
    // shows the person the Chrome setup card.
    expect(placement).toContain('throw attachedBrowserUnavailableError("disconnected")');
    expect(placement).toContain('throw attachedBrowserUnavailableError("machine_unavailable")');
    expect(source).toContain('operation === "computer.end" && expectedPlacementInstanceId');
  });

  test("keeps a Desktop its task left on another machine, with a final 409 that says where it is", async () => {
    const source = await readFile(routeUrl, "utf8");
    const placement = source.slice(
      source.indexOf("async function withComputerPlacement"),
      source.indexOf("async function withActiveComputerController"),
    );
    const active = source.slice(
      source.indexOf("async function withActiveComputerController"),
      source.indexOf("async function ensureInteractionHolder"),
    );
    // Using it while the task runs elsewhere must not end or retire it: the
    // task gets it back when it returns to that machine.
    expect(placement).toContain("sourcePlacementElsewhereApiError(");
    expect(active).toContain("sourcePlacementElsewhereApiError(");
    expect(source).not.toContain("terminalizeStaleConnectedInteractionPlacement");
    expect(source).toContain('interactionFailureCode: "source_placement_elsewhere"');
    expect(source).toContain("retryable: false");
  });

  test("another agent chat on the Desktop's machine uses it by its own route", async () => {
    const mac = "machine-mac";
    const opener = { id: "opener", activeSandboxId: "elsewhere" };
    const child = { id: "child", activeSandboxId: mac };
    // Both work there: the agent using it goes by its own route, since its
    // per-chat permission for a personal machine belongs to its own chat.
    expect(
      connectedInteractionRouteSession(mac, { ...opener, activeSandboxId: mac }, child)?.id,
    ).toBe("child");
    // The agent works elsewhere: the chat that opened it keeps it.
    expect(
      connectedInteractionRouteSession(
        mac,
        { ...opener, activeSandboxId: mac },
        { ...child, activeSandboxId: "other" },
      )?.id,
    ).toBe("opener");
    expect(
      connectedInteractionRouteSession(mac, { ...opener, activeSandboxId: mac }, null)?.id,
    ).toBe("opener");
    // It moved away: a chat working on that machine now reaches it.
    expect(connectedInteractionRouteSession(mac, opener, child)?.id).toBe("child");
    // Neither works there: the Desktop stays where it is, refused.
    expect(
      connectedInteractionRouteSession(mac, opener, { ...child, activeSandboxId: "other" }),
    ).toBeNull();
    expect(connectedInteractionRouteSession(mac, opener, null)).toBeNull();
    const source = await readFile(routeUrl, "utf8");
    const active = source.slice(
      source.indexOf("async function withActiveComputerControllerReads"),
      source.indexOf("async function ensureInteractionHolder"),
    );
    // The routed chat is authorized for the request and carries it.
    expect(active).toContain("connectedInteractionRouteSession(machineId, sourceSession, caller)");
    // The calling agent chat is read even while the opener works there.
    expect(active).toContain("callerId !== null && callerId !== record.sourceSessionId");
    expect(active).not.toContain("sourceSession?.activeSandboxId !== machineId &&");
    expect(active).toContain(
      "authorizeSourceSession(deps, grant, routed.id, authorizationOperation)",
    );
    expect(active).toContain("sourceSession = routed;");
  });

  test("reports a request for another machine before the routed machine's desktop state", async () => {
    const source = await readFile(routeUrl, "utf8");
    const placement = source.slice(
      source.indexOf("async function withComputerPlacement"),
      source.indexOf("async function withActiveComputerController"),
    );
    const routed = placement.slice(placement.indexOf("handle.routingSession.prime()"));
    // A locked or display-less routed machine must not answer for the machine
    // the request named.
    expect(routed.indexOf("wrongInteractionPlacementMessage(")).toBeGreaterThan(-1);
    expect(routed.indexOf("wrongInteractionPlacementMessage(")).toBeLessThan(
      routed.indexOf("assertConnectedMachineComputerAccess("),
    );
    expect(routed.indexOf("sourcePlacementElsewhereApiError(")).toBeLessThan(
      routed.indexOf("assertConnectedMachineComputerAccess("),
    );
  });

  test("resolves a routed Connected Machine with the turn's machine authority, not the agent grant", async () => {
    const source = await readFile(routeUrl, "utf8");
    const placement = source.slice(
      source.indexOf("async function withComputerPlacement"),
      source.indexOf("async function withActiveComputerController"),
    );
    const routed = placement.slice(placement.indexOf("handle.routingSession.prime()"));
    // The machine this request pinned was already resolved under the turn's
    // machine authority; any other routed machine is looked up the same way.
    expect(routed).toContain("handle.pinnedMachine?.sandboxId === resolved.sandboxId");
    expect(routed).toContain("routedMachineConnection(handle, grant, sourceSession");
    expect(routed.indexOf("routedMachineConnection(")).toBeLessThan(
      routed.indexOf("assertConnectedMachineComputerAccess("),
    );
    const lookup = source.slice(
      source.indexOf("async function routedMachineConnection"),
      source.indexOf("async function withComputerPlacement"),
    );
    // An agent's tool calls carry a worker subject. A personal (Only me)
    // machine is visible only to the person who started the turn, so the
    // routed lookup must use the same authority as routing itself.
    expect(lookup).toContain("await handle.machineAuthority()");
    expect(lookup).toContain("getChannelAMachineSandbox(");
    expect(lookup).toContain("sessionId: sourceSession.id");
    expect(lookup).toContain("resolveChannelAMachineConnection(");
    expect(lookup).not.toContain("getSandbox(deps.db, grant");
  });

  test("dispatches lifecycle authority before physical mutation and preserves unknown outcomes", async () => {
    const source = await readFile(routeUrl, "utf8");
    const create = source.slice(
      source.indexOf('app.post("/v1/workspaces/:workspaceId/computer-sessions"'),
      source.indexOf(
        "app.get(",
        source.indexOf('app.post("/v1/workspaces/:workspaceId/computer-sessions"'),
      ),
    );
    expect(create.indexOf("ensureDispatchedGeneration")).toBeLessThan(
      create.indexOf("client.createComputerSession"),
    );
    expect(create).toContain('state: "outcome_unknown" as const');
    expect(create).toContain("const rethrowAfterFailure =");
    expect(create).toContain("error instanceof BrowserControlTransportError");
    expect(create).toContain("isAbort(error)");
    expect(create.indexOf("failComputerSessionOperation")).toBeLessThan(
      create.indexOf("if (rethrowAfterFailure) throw error"),
    );

    const end = source.slice(
      source.indexOf('"/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/end"'),
      source.indexOf("async function withComputerPlacement"),
    );
    const dispatched = end.slice(end.indexOf("dispatchComputerSessionOperation"));
    expect(dispatched.indexOf("dispatchComputerSessionOperation")).toBeLessThan(
      dispatched.indexOf("client.endComputerSession"),
    );
    expect(dispatched.indexOf("client.endComputerSession")).toBeLessThan(
      dispatched.indexOf("completeComputerSessionEnd"),
    );
  });

  test("ends a computer in a Chrome profile nobody here can reach in the control plane", async () => {
    const source = await readFile(routeUrl, "utf8");
    const route = source.slice(
      source.indexOf('"/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/end"'),
      source.indexOf("async function withComputerPlacement"),
    );
    const gone = route.indexOf("interactionControllerGone(");
    expect(gone).toBeGreaterThan(route.indexOf("const binding = record.session.controller"));
    // Checked before any controller dispatch, pinned to the session's stored
    // profile workspace and bound Chrome generation.
    expect(gone).toBeLessThan(route.indexOf("dispatchComputerSessionOperation"));
    expect(gone).toBeLessThan(route.indexOf("withComputerPlacement("));
    const check = route.slice(gone, route.indexOf("completeComputerSessionEnd", gone));
    expect(check).toContain("deviceWorkspaceId: record.deviceWorkspaceId");
    expect(check).toContain("placementInstanceId: binding.placementInstanceId");
    // Completion keeps the bound generation so that controller stays fenced.
    const completion = route.slice(gone, route.indexOf("requireSourceSession", gone));
    expect(completion).toContain(
      "expectedControllerGeneration: binding?.controllerGeneration ?? null",
    );
    expect(completion).toContain("releaseInteractionHolder");
  });
});
