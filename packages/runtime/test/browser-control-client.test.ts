import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_PROFILE_ARTIFACT_FORMAT,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  browserActionDeadlineMs,
  computerActionDeadlineMs,
  type BrowserObservation,
  type BrowserTarget,
  type ComputerActionReceipt,
  type ComputerObservation,
  type ComputerTarget,
} from "@opengeni/contracts";
import {
  BrowserControlActionDeadlineError,
  BrowserControlDeadlineError,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  BrowserControlTransportError,
  BrowserControlUnsupportedError,
} from "../src/sandbox/browser-control-client/errors";
import {
  BrowserControlClient,
  provisionBrowserControlClient,
} from "../src/sandbox/browser-control-client";
import { privateFileDecoderCommand } from "../src/sandbox/browser-control-client/private-files";
import { type BrowserControlPlacementSession } from "../src/sandbox/browser-control-client/types";
import { DirectSandboxOperationBudget } from "../src/sandbox/direct-operation-budget";

const adminToken = `admin.${"a".repeat(48)}`;
const controlToken = `control.${"c".repeat(48)}`;
const viewToken = `view.${"v".repeat(48)}`;
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })),
  );
});

describe("BrowserControlClient", () => {
  for (const modern of [false, true]) {
    test(`opts into passkey backup flags with legacy-compatible responses (${modern})`, async () => {
      const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const url = new URL(request.url);
          expect(url.pathname).toBe(
            `/v1/browser-sessions/${reference.browserSessionId}/passkeys/sync`,
          );
          expect(url.searchParams.get("backupFlags")).toBe("1");
          expect(url.searchParams.get("credentialsTag")).toBe("1");
          expect(await request.json()).toEqual({
            protocolVersion: 1,
            ...reference,
            credentials: null,
            acknowledgeEventIds: [],
          });
          return success({
            ...reference,
            authenticators: 0,
            events: [],
            ...(modern ? { supportsBackupFlags: true, credentialsTag: null } : {}),
          });
        },
      });
      const placement = await localPlacement();
      try {
        const client = new BrowserControlClient(placement.session, {
          adminToken,
          port: server.port,
        });
        const response = await client
          .sessionClient({ reference, controlToken, viewToken })
          .passkeySync({
            protocolVersion: 1,
            ...reference,
            credentials: null,
            acknowledgeEventIds: [],
          });
        expect(response.supportsBackupFlags).toBe(modern ? true : undefined);
        expect(response.credentialsTag).toBe(modern ? null : undefined);
      } finally {
        server.stop(true);
      }
    });
  }
  test("sends the tag of a passkey set in the body, never in the URL", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.url).not.toContain("set-1");
        const { credentialsTag } = (await request.json()) as { credentialsTag: string };
        return success({ ...reference, authenticators: 0, events: [], credentialsTag });
      },
    });
    const placement = await localPlacement();
    try {
      const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
      const response = await client
        .sessionClient({ reference, controlToken, viewToken })
        .passkeySync({
          protocolVersion: 1,
          ...reference,
          credentials: [],
          acknowledgeEventIds: [],
          credentialsTag: "set-1",
        });
      expect(response.credentialsTag).toBe("set-1");
    } finally {
      server.stop(true);
    }
  });
  test("names the passkey owner in the query, which older controllers ignore", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const owner = randomUUID();
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        expect(url.searchParams.get("backupFlags")).toBe("1");
        expect(url.searchParams.get("owner")).toBe(owner);
        // The body keeps the shape a strict older controller accepts.
        expect(await request.json()).toEqual({
          protocolVersion: 1,
          ...reference,
          credentials: [],
          acknowledgeEventIds: [],
        });
        return success({ ...reference, authenticators: 0, events: [], supportsOwners: true });
      },
    });
    const placement = await localPlacement();
    try {
      const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
      const response = await client
        .sessionClient({ reference, controlToken, viewToken })
        .passkeySync({
          protocolVersion: 1,
          ...reference,
          credentials: [],
          acknowledgeEventIds: [],
          owner,
        });
      expect(response.supportsOwners).toBe(true);
    } finally {
      server.stop(true);
    }
  });
  test.each([
    "exact",
    "session",
    "controller",
    "target",
    "extra",
    "legacy",
    "legacy-foreign",
    "legacy-lost",
    "unknown",
  ] as const)(
    "metadata-only tab opening validates binding and never replays (%s)",
    async (scenario) => {
      const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
      const target = browserTarget(reference.browserSessionId, reference.controllerGeneration);
      const routes: string[] = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const route = `${request.method} ${new URL(request.url).pathname}`;
          routes.push(route);
          const sessionPath = `/v1/browser-sessions/${reference.browserSessionId}`;
          const legacy =
            scenario === "legacy" || scenario === "legacy-foreign" || scenario === "legacy-lost";
          if (route === `GET ${sessionPath}/targets`) {
            expect(request.headers.get("authorization")).toBe(`Bearer ${viewToken}`);
            return scenario === "legacy"
              ? success([target])
              : failure(404, "resource_not_found", "browser session not found");
          }
          expect(request.headers.get("authorization")).toBe(`Bearer ${controlToken}`);
          expect(await request.json()).toEqual({ url: "https://new.example.test/" });
          if (legacy && route === `POST ${sessionPath}/targets`)
            return success(
              browserObservation(
                scenario === "legacy-foreign"
                  ? { ...target, controllerGeneration: "other-controller" }
                  : target,
              ),
            );
          if (legacy || scenario === "unknown")
            return Response.json(
              {
                protocolVersion: 1,
                ok: false,
                error: {
                  code: legacy ? "resource_not_found" : "outcome_unknown",
                  message: legacy ? "route not found" : "synthetic uncertain open",
                  retryable: false,
                },
              },
              { status: legacy ? 404 : 409 },
            );
          return success({
            browserSessionId: scenario === "session" ? randomUUID() : reference.browserSessionId,
            controllerGeneration:
              scenario === "controller" ? "other-controller" : reference.controllerGeneration,
            targets: [
              {
                ...target,
                controllerGeneration:
                  scenario === "target" ? "other-controller" : target.controllerGeneration,
              },
            ],
            ...(scenario === "extra" ? { observation: {} } : {}),
          });
        },
      });
      const placement = await localPlacement();
      try {
        const client = new BrowserControlClient(placement.session, {
          adminToken,
          port: server.port,
        });
        const browser = client.sessionClient({ reference, controlToken, viewToken });
        const pending = browser.openTargetWithInventory("https://new.example.test/");
        if (scenario === "exact" || scenario === "legacy")
          expect(await pending).toEqual({ ...reference, targets: [target] });
        else if (scenario === "unknown" || scenario === "legacy-lost")
          await expect(pending).rejects.toMatchObject({
            status: 409,
            error: { code: "outcome_unknown", retryable: false },
          });
        else await expect(pending).rejects.toThrow();
        const sessionPath = `/v1/browser-sessions/${reference.browserSessionId}`;
        expect(routes).toEqual([
          `POST ${sessionPath}/targets/open-with-inventory`,
          // An older controller image rejects the route before dispatch, so the
          // original open route runs once; nothing else is ever re-sent.
          ...(scenario === "legacy" || scenario === "legacy-lost"
            ? [`POST ${sessionPath}/targets`, `GET ${sessionPath}/targets`]
            : scenario === "legacy-foreign"
              ? [`POST ${sessionPath}/targets`]
              : []),
        ]);
      } finally {
        await server.stop(true);
      }
    },
  );

  test.each([undefined, false, true, "true"])(
    "negotiates explicit server-enforced RFB scope capability (%p)",
    async (capability) => {
      const requests: Array<Record<string, unknown>> = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as Record<string, unknown>;
          requests.push(body);
          return success({
            grantId: body.grantId,
            expiresAt: body.expiresAt,
            ...(capability === undefined ? {} : { scopedRfbInput: capability }),
          });
        },
      });
      const placement = await localPlacement();
      try {
        const client = new BrowserControlClient(placement.session, {
          adminToken,
          port: server.port,
        });
        const reference = { computerSessionId: randomUUID(), controllerGeneration: "controller-1" };
        const input = {
          grantId: randomUUID(),
          token: viewToken,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        const pending = client.createComputerViewGrant(reference, input);
        if (typeof capability === "string")
          await expect(pending).rejects.toBeInstanceOf(BrowserControlProtocolError);
        else
          expect(await pending).toEqual({
            grantId: input.grantId,
            expiresAt: input.expiresAt,
            scopedRfbInput: capability === true,
          });
        expect(Object.keys(requests[0]!).sort()).toEqual([
          "controllerGeneration",
          "expiresAt",
          "grantId",
          "token",
        ]);
      } finally {
        await server.stop(true);
      }
    },
  );

  test.each(["exact", "missing", "target", "generation", "input"])(
    "requires an exact RFB scope binding receipt (%s)",
    async (receipt) => {
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as Record<string, unknown>;
          return success({
            grantId: body.grantId,
            expiresAt: body.expiresAt,
            ...(receipt === "missing" ? {} : { scopedRfbInput: true }),
            targetId: receipt === "target" ? "another-screen" : body.targetId,
            targetGeneration: receipt === "generation" ? "target-2" : body.targetGeneration,
            inputAllowed: receipt === "input" ? false : body.inputAllowed,
          });
        },
      });
      const placement = await localPlacement();
      try {
        const client = new BrowserControlClient(placement.session, {
          adminToken,
          port: server.port,
        });
        const input = {
          grantId: randomUUID(),
          token: viewToken,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          rfbScope: { targetId: "screen-1", targetGeneration: "target-1", inputAllowed: true },
        };
        const pending = client.createComputerViewGrant(
          { computerSessionId: randomUUID(), controllerGeneration: "controller-1" },
          input,
        );
        if (receipt === "exact") expect(await pending).toMatchObject({ scopedRfbInput: true });
        else await expect(pending).rejects.toBeInstanceOf(BrowserControlProtocolError);
      } finally {
        await server.stop(true);
      }
    },
  );

  for (const field of ["fencedInputBatches", "focusedInputObservations"])
    for (const capability of [undefined, true, false, "true"]) {
      test(`validates optional ${field} capability (${capability})`, async () => {
        const server = Bun.serve({
          port: 0,
          async fetch(request) {
            const body = (await request.json()) as { grantId: string; expiresAt: string };
            return success({
              grantId: body.grantId,
              expiresAt: body.expiresAt,
              ...(capability !== undefined ? { [field]: capability } : {}),
            });
          },
        });
        const placement = await localPlacement();
        try {
          const client = new BrowserControlClient(placement.session, {
            adminToken,
            port: server.port,
          });
          const grant = {
            grantId: randomUUID(),
            token: viewToken,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
          const pending = client.createViewGrant(
            { browserSessionId: randomUUID(), controllerGeneration: "controller-1" },
            grant,
          );
          if (capability === undefined || capability === true) {
            expect(await pending).toEqual({
              grantId: grant.grantId,
              expiresAt: grant.expiresAt,
              ...(capability === true ? { [field]: true } : {}),
            });
          } else await expect(pending).rejects.toBeInstanceOf(BrowserControlProtocolError);
        } finally {
          await server.stop(true);
        }
      });
    }

  for (const failureStage of ["fetch", "body"] as const) {
    test(`does not replay dispatched mutations after a ${failureStage} disconnect`, async () => {
      const controller = await disconnectingController(failureStage);
      let fallbackExecs = 0;
      const client = new BrowserControlClient(
        {
          resolveExposedPort: async () => ({
            host: "127.0.0.1",
            port: controller.port,
            tls: false,
          }),
          exec: async () => {
            fallbackExecs += 1;
            throw new Error("in-box fallback must not replay dispatched requests");
          },
        },
        { adminToken, timeoutMs: 1_000 },
      );
      try {
        const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
        const browser = client.sessionClient({ reference, controlToken, viewToken });
        for (const invoke of [
          () => client.addAllowedOrigins(["https://example.test"]),
          () => client.createSession({ ...reference, tokenGeneration: 1, controlToken, viewToken }),
          () => browser.openTarget("https://example.test/"),
        ]) {
          const before = controller.requests.length;
          await expect(invoke()).rejects.toMatchObject({
            name: "BrowserControlTransportError",
            retryable: true,
            cause: expect.any(Error),
          });
          expect(controller.requests.length - before).toBe(1);
          expect(controller.requests.at(-1)?.body.length).toBeGreaterThan(0);
          expect(fallbackExecs).toBe(0);
        }

        for (const read of [() => browser.listTargets(), () => browser.capture("tab-1")]) {
          const before = controller.requests.length;
          await expect(read()).rejects.toBeInstanceOf(BrowserControlTransportError);
          expect(controller.requests.length - before).toBe(2);
          expect(fallbackExecs).toBe(0);
        }
      } finally {
        await controller.close();
      }
    });
  }

  test("native endpoint recovery does not replay an uncertain mutation", async () => {
    const controller = await disconnectingController("body");
    const placement = await localPlacement();
    let ensures = 0;
    placement.session.ensureBrowserControl = async () => {
      ensures += 1;
      return { port: controller.port, sidecarGeneration: "sidecar-1" };
    };
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        timeoutMs: 1_000,
        nativeAuthority: { scopeId: randomUUID(), scopeGeneration: "connection-1" },
      });
      await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toBeInstanceOf(
        BrowserControlTransportError,
      );
      expect(controller.requests).toHaveLength(1);
      expect(ensures).toBe(1);
    } finally {
      await controller.close();
    }
  });

  test("a timeout after consuming a mutation never falls back to in-box exec", async () => {
    let mutations = 0;
    let fallbackExecs = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        await request.text();
        mutations += 1;
        await new Promise((resolve) => setTimeout(resolve, 500));
        return success({ origins: ["https://example.test"] });
      },
    });
    try {
      const client = new BrowserControlClient(
        {
          resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
          exec: async () => {
            fallbackExecs += 1;
            throw new Error("in-box fallback must not replay timed-out mutations");
          },
        },
        { adminToken, timeoutMs: 100 },
      );
      await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toMatchObject({
        name: "BrowserControlTransportError",
        cause: { name: "TimeoutError" },
      });
      expect(mutations).toBe(1);
      expect(fallbackExecs).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("endpoint discovery failure can fall back before a mutation is dispatched", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        return success({ origins: ((await request.json()) as { origins: string[] }).origins });
      },
    });
    const placement = await localPlacement();
    placement.session.resolveExposedPort = async () => {
      throw new Error("provider endpoint discovery unavailable");
    };
    try {
      const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
      expect(await client.addAllowedOrigins(["https://example.test"])).toEqual([
        "https://example.test",
      ]);
      expect(placement.commands.some((command) => command.includes("curl --disable"))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  for (const status of [502, 503, 504]) {
    test(`classifies provider HTTP ${status} as transport uncertainty without replaying mutations`, async () => {
      const requests: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          requests.push(`${request.method} ${new URL(request.url).pathname}`);
          return new Response("upstream connect error", { status });
        },
      });
      try {
        const client = hostFetchClient(server.port);
        const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
        const browser = client.sessionClient({ reference, controlToken, viewToken });
        await expect(
          client.createSession({ ...reference, tokenGeneration: 1, controlToken, viewToken }),
        ).rejects.toMatchObject({ name: "BrowserControlTransportError", retryable: true });
        expect(requests.splice(0)).toEqual(["POST /v1/browser-sessions"]);

        await expect(browser.openTarget("https://example.test/")).rejects.toBeInstanceOf(
          BrowserControlTransportError,
        );
        expect(requests.splice(0)).toEqual([
          `POST /v1/browser-sessions/${reference.browserSessionId}/targets`,
        ]);

        await expect(browser.listTargets()).rejects.toBeInstanceOf(BrowserControlTransportError);
        expect(requests.splice(0)).toEqual(
          Array(2).fill(`GET /v1/browser-sessions/${reference.browserSessionId}/targets`),
        );

        await expect(browser.capture("tab-1")).rejects.toBeInstanceOf(BrowserControlTransportError);
        expect(requests.splice(0)).toEqual(
          Array(2).fill(
            `GET /v1/browser-sessions/${reference.browserSessionId}/targets/tab-1/screenshot`,
          ),
        );
      } finally {
        server.stop(true);
      }
    });
  }

  test("recovers a controller read after one provider gateway failure", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests += 1;
        return requests === 1 ? new Response("Bad Gateway", { status: 502 }) : success([]);
      },
    });
    try {
      const browser = hostFetchClient(server.port).sessionClient({
        reference: { browserSessionId: randomUUID(), controllerGeneration: "controller-1" },
        controlToken,
        viewToken,
      });
      expect(await browser.listTargets()).toEqual([]);
      expect(requests).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("preserves browserd semantic errors and malformed successful responses on JSON and images", async () => {
    let requests = 0;
    let semantic = true;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests += 1;
        return semantic
          ? failure(503, "resource_unavailable", "browser session cannot recover")
          : new Response("malformed successful response");
      },
    });
    try {
      const browser = hostFetchClient(server.port).sessionClient({
        reference: { browserSessionId: randomUUID(), controllerGeneration: "controller-1" },
        controlToken,
        viewToken,
      });
      for (const invoke of [() => browser.listTargets(), () => browser.capture("tab-1")]) {
        semantic = true;
        const beforeSemantic = requests;
        await expect(invoke()).rejects.toMatchObject({
          name: "BrowserControlRequestError",
          status: 503,
          retryable: false,
          error: { code: "resource_unavailable", message: "browser session cannot recover" },
        });
        expect(requests - beforeSemantic).toBe(1);

        semantic = false;
        const beforeMalformed = requests;
        await expect(invoke()).rejects.toBeInstanceOf(BrowserControlProtocolError);
        expect(requests - beforeMalformed).toBe(1);
      }
    } finally {
      server.stop(true);
    }
  });

  test("asks the controller for resolved targets and accepts receipts with or without them", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const requests: string[] = [];
    let includeTargets = true;
    const resolved = {
      actionIndex: 0,
      ref: "e1",
      role: "button",
      name: "Close",
      container: { role: "banner", name: null },
    };
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}${url.search}`);
        const body = (await request.json()) as { operationId: string };
        return success({
          protocolVersion: 1,
          operationId: body.operationId,
          ...reference,
          targetId: "target-1",
          state: "completed",
          dispatchedAt: "2026-08-10T12:00:00.000Z",
          settledAt: "2026-08-10T12:00:01.000Z",
          observation: null,
          error: null,
          ...(includeTargets ? { targets: [resolved] } : {}),
        });
      },
    });
    const browser = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    ).sessionClient({ reference, controlToken, viewToken });
    const command = () => ({
      protocolVersion: 1 as const,
      operationId: randomUUID(),
      ...reference,
      targetId: "target-1",
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
      actor: { kind: "system" as const, subjectId: "test" },
      observationMode: "none" as const,
      action: {
        type: "click" as const,
        locator: { kind: "role" as const, role: "button", name: "Close", exact: true },
      },
    });
    try {
      expect((await browser.action(command())).targets).toEqual([resolved]);
      // A controller that predates resolved targets ignores the parameter.
      includeTargets = false;
      expect(await browser.action(command())).not.toHaveProperty("targets");
      expect(requests).toEqual(
        Array(2).fill(
          `POST /v1/browser-sessions/${reference.browserSessionId}/actions?receiptTargets=1&receiptNotes=2&receiptFailureReason=1`,
        ),
      );
    } finally {
      server.stop(true);
    }
  });

  test("keeps the controller's failure reason beside the receipt or error, never in it", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    let sent: unknown = "destination_not_answered";
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/targets")) {
          return Response.json(
            {
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              ok: false,
              error: { code: "timeout", message: "server did not respond", retryable: false },
              failureReason: sent,
            },
            { status: 504 },
          );
        }
        const body = (await request.json()) as { operationId: string };
        return success({
          protocolVersion: 1,
          operationId: body.operationId,
          ...reference,
          targetId: "target-1",
          state: "outcome_unknown",
          dispatchedAt: "2026-08-10T12:00:00.000Z",
          settledAt: "2026-08-10T12:00:01.000Z",
          observation: null,
          error: { code: "outcome_unknown", message: "server did not respond", retryable: false },
          ...(sent === undefined ? {} : { failureReason: sent }),
        });
      },
    });
    const browser = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    ).sessionClient({ reference, controlToken, viewToken });
    const command = () => ({
      protocolVersion: 1 as const,
      operationId: randomUUID(),
      ...reference,
      targetId: "target-1",
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
      actor: { kind: "system" as const, subjectId: "test" },
      observationMode: "none" as const,
      action: { type: "navigate" as const, url: "https://down.example.test/" },
    });
    try {
      const receipt = await browser.action(command());
      expect(receipt.failureReason).toBe("destination_not_answered");
      expect(receipt.error).toEqual({
        code: "outcome_unknown",
        message: "server did not respond",
        retryable: false,
      });
      await expect(browser.openTarget("https://down.example.test/")).rejects.toMatchObject<
        Partial<BrowserControlRequestError>
      >({
        status: 504,
        error: { code: "timeout", message: "server did not respond", retryable: false },
        failureReason: "destination_not_answered",
      });
      // Anything outside the closed set is dropped, and the receipt still parses.
      sent = "https://down.example.test/";
      expect(await browser.action(command())).not.toHaveProperty("failureReason");
      await expect(browser.openTarget("https://down.example.test/")).rejects.toMatchObject({
        failureReason: null,
      });
      // A controller that predates the field sends none.
      sent = undefined;
      expect(await browser.action(command())).not.toHaveProperty("failureReason");
    } finally {
      server.stop(true);
    }
  });

  test("asks the controller for a tab's notices only when the caller is the one to be told", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const requests: string[] = [];
    const observation = browserObservation(
      browserTarget(reference.browserSessionId, reference.controllerGeneration),
    );
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}${url.search}`);
        if (url.pathname.endsWith("/actions")) {
          const body = (await request.json()) as { operationId: string };
          return success({
            protocolVersion: 1,
            operationId: body.operationId,
            ...reference,
            targetId: "target-1",
            state: "completed",
            dispatchedAt: "2026-08-10T12:00:00.000Z",
            settledAt: "2026-08-10T12:00:01.000Z",
            observation: null,
            error: null,
          });
        }
        return success(observation);
      },
    });
    const browser = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    ).sessionClient({ reference, controlToken, viewToken });
    const command = () => ({
      protocolVersion: 1 as const,
      operationId: randomUUID(),
      ...reference,
      targetId: "target-1",
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
      actor: { kind: "system" as const, subjectId: "test" },
      observationMode: "none" as const,
      action: { type: "press" as const, key: "Enter" },
    });
    try {
      await browser.observe("target-1");
      await browser.observe("target-1", { notices: true });
      await browser.selectTarget("target-1");
      await browser.selectTarget("target-1", { notices: true });
      await browser.action(command());
      await browser.action(command(), { notices: true });
      const base = `/v1/browser-sessions/${reference.browserSessionId}`;
      expect(requests).toEqual([
        `GET ${base}/targets/target-1/observation`,
        `GET ${base}/targets/target-1/observation?notices=1`,
        `POST ${base}/targets/target-1/select`,
        `POST ${base}/targets/target-1/select?notices=1`,
        `POST ${base}/actions?receiptTargets=1&receiptNotes=2&receiptFailureReason=1`,
        `POST ${base}/actions?receiptTargets=1&receiptNotes=2&receiptFailureReason=1&notices=1`,
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("reports legacy controller schema and DOM routes without replaying or restarting", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const requests: string[] = [];
    let rejected = { status: 400, code: "invalid_action", message: "browser action is invalid" };
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return failure(rejected.status, rejected.code, rejected.message);
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
        exec: async () => {
          throw new Error("must preserve the existing controller");
        },
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const command = {
      protocolVersion: 1 as const,
      operationId: randomUUID(),
      ...reference,
      targetId: "target-1",
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
      actor: { kind: "system" as const, subjectId: "test" },
      action: { type: "viewport" as const, width: 390, height: 844, mobile: true },
    };
    const read = {
      kind: "element" as const,
      locator: { kind: "css" as const, selector: "#name" },
      expectedTargetGeneration: command.expectedTargetGeneration,
      expectedDocumentGeneration: command.expectedDocumentGeneration,
      expectedFrameId: command.expectedFrameId,
    };
    try {
      await expect(browser.action(command)).rejects.toMatchObject({
        status: 409,
        error: {
          code: "unsupported",
          retryable: false,
          message: expect.stringContaining("controller image"),
        },
      });
      // An option added after the controller's release is named, with what to do instead.
      await expect(
        browser.action({
          ...command,
          operationId: randomUUID(),
          action: {
            type: "batch" as const,
            actions: [{ type: "viewport_reset" as const }],
          },
        }),
      ).rejects.toMatchObject({
        status: 409,
        error: {
          code: "unsupported",
          retryable: false,
          message:
            "This browser's controller image is older than this server and does not accept " +
            'type "viewport_reset" on an action. Nothing ran. Retry without type "viewport_reset", ' +
            "or set type viewport with the window's own width and height. Updating the " +
            "controller image adds support.",
        },
      });
      rejected = { status: 404, code: "resource_not_found", message: "route not found" };
      await expect(browser.readDom(command.targetId, read)).rejects.toMatchObject({
        status: 409,
        error: {
          code: "unsupported",
          retryable: false,
          message: expect.stringContaining("focused DOM reads"),
        },
      });
      expect(requests).toHaveLength(3);
      for (const error of [
        { status: 404, code: "target_not_found", message: "browser target not found" },
        { status: 404, code: "resource_not_found", message: "browser session not found" },
        { status: 403, code: "permission_denied", message: "browser action denied" },
      ]) {
        rejected = error;
        await expect(browser.readDom(command.targetId, read)).rejects.toMatchObject({
          status: error.status,
          error: { code: error.code, message: error.message },
        });
      }
      rejected = { status: 400, code: "invalid_action", message: "browser element is covered" };
      await expect(browser.action(command)).rejects.toMatchObject({
        status: 400,
        error: { code: rejected.code, message: rejected.message },
      });
      rejected = { status: 404, code: "resource_not_found", message: "route not found" };
      await expect(browser.startRecording(command.targetId)).rejects.toMatchObject({
        status: 409,
        error: {
          code: "unsupported",
          retryable: false,
          message: expect.stringContaining("browser recording"),
        },
      });
      expect(requests).toHaveLength(8);
    } finally {
      server.stop(true);
    }
  });

  test("joins bounded download uploads and falls back only for an absent route", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const downloadId = randomUUID(),
      operationId = randomUUID();
    let mode: "uploading" | "completed" | "legacy" | "mismatch" | "missing" = "uploading";
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe(
          `/v1/browser-sessions/${reference.browserSessionId}/downloads/${downloadId}/uploads`,
        );
        expect(request.headers.get("authorization")).toBe(`Bearer ${controlToken}`);
        expect(await request.json()).toMatchObject({ downloadId, operationId, waitMs: 10 });
        if (mode === "legacy") return failure(404, "resource_not_found", "route not found");
        if (mode === "missing") return failure(404, "resource_not_found", "download not found");
        return success({
          operationId,
          downloadId,
          receipt:
            mode === "uploading"
              ? null
              : {
                  operationId: mode === "mismatch" ? randomUUID() : operationId,
                  downloadId,
                  sizeBytes: 294 * 1024 * 1024,
                  sha256: "a".repeat(64),
                  replayed: false,
                },
        });
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const request = {
      downloadId,
      operationId,
      waitMs: 10,
      upload: {
        url: "https://storage.example/file?signature=synthetic",
        requiredHeaders: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    try {
      expect(await browser.uploadDownload(request)).toEqual({
        operationId,
        downloadId,
        receipt: null,
      });
      mode = "completed";
      expect((await browser.uploadDownload(request))?.receipt?.sizeBytes).toBe(294 * 1024 * 1024);
      mode = "mismatch";
      await expect(browser.uploadDownload(request)).rejects.toBeInstanceOf(
        BrowserControlProtocolError,
      );
      mode = "legacy";
      expect(await browser.uploadDownload(request)).toBeNull();
      mode = "missing";
      await expect(browser.uploadDownload(request)).rejects.toMatchObject({ status: 404 });
    } finally {
      server.stop(true);
    }
  });

  test("exports a download by joining its upload until it finishes, or through an older controller's export route", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const downloadId = randomUUID(),
      operationId = randomUUID();
    const receipt = {
      operationId,
      downloadId,
      sizeBytes: 7 * 1024 ** 3,
      sha256: "b".repeat(64),
      replayed: false,
    };
    const paths: string[] = [];
    let uploadingReplies = 2;
    let legacy = false;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        paths.push(path.slice(path.lastIndexOf("/") + 1));
        await request.json();
        if (path.endsWith("/uploads")) {
          if (legacy) return failure(404, "resource_not_found", "route not found");
          if (uploadingReplies > 0) {
            uploadingReplies -= 1;
            return success({ operationId, downloadId, receipt: null });
          }
          return success({ operationId, downloadId, receipt });
        }
        return success(receipt);
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const request = {
      downloadId,
      operationId,
      upload: {
        url: "https://storage.example/file?signature=synthetic",
        requiredHeaders: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    try {
      expect(await browser.exportDownload(downloadId, request)).toEqual(receipt);
      expect(paths).toEqual(["uploads", "uploads", "uploads"]);
      paths.length = 0;
      legacy = true;
      expect(await browser.exportDownload(downloadId, request)).toEqual(receipt);
      expect(paths).toEqual(["uploads", "exports"]);
    } finally {
      server.stop(true);
    }
  });

  test("asks whether the controller uploads parts, and treats an older one as single-PUT", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const downloadId = randomUUID();
    const download = {
      id: downloadId,
      browserSessionId: reference.browserSessionId,
      controllerGeneration: reference.controllerGeneration,
      targetId: "target-1",
      filename: "big.bin",
      status: "completed",
      receivedBytes: 2 * 1024 ** 3,
      totalBytes: 2 * 1024 ** 3,
      sha256: "a".repeat(64),
      version: 2,
      startedAt: "2026-12-20T00:00:00.000Z",
      settledAt: "2026-12-20T00:01:00.000Z",
      failureCode: null,
    };
    let current = true;
    let reply: unknown = null;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        expect(url.pathname).toBe(
          `/v1/browser-sessions/${reference.browserSessionId}/downloads/${downloadId}`,
        );
        expect(url.searchParams.get("uploadParts")).toBe("1");
        // An older controller ignores the question.
        return success(reply ?? (current ? { ...download, uploadParts: true } : download));
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    try {
      expect(await browser.downloadForUpload(downloadId)).toEqual({
        download: download as never,
        uploadParts: true,
      });
      current = false;
      expect(await browser.downloadForUpload(downloadId)).toEqual({
        download: download as never,
        uploadParts: false,
      });
      reply = { ...download, uploadParts: "yes" };
      await expect(browser.downloadForUpload(downloadId)).rejects.toBeInstanceOf(
        BrowserControlProtocolError,
      );
    } finally {
      server.stop(true);
    }
  });

  test("keeps joining an export while its bytes move, and stops on a stall or the deadline", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const downloadId = randomUUID(),
      operationId = randomUUID();
    let uploaded = 0;
    let moving = true;
    const asked: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        asked.push(url.searchParams.get("progress") ?? "");
        await request.json();
        if (moving) uploaded += 1024;
        return success({ operationId, downloadId, receipt: null, uploadedBytes: uploaded });
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const request = {
      downloadId,
      operationId,
      upload: {
        url: "https://storage.example/file?signature=synthetic",
        requiredHeaders: {},
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    try {
      // Moving bytes keep it going until the deadline, which ends it with a
      // deadline error (the export keeps its operation for a later join).
      const started = Date.now();
      await expect(
        browser.exportDownload(downloadId, request, { deadlineAt: started + 300, stallMs: 50 }),
      ).rejects.toBeInstanceOf(BrowserControlDeadlineError);
      expect(asked.length).toBeGreaterThan(1);
      expect(asked.every((value) => value === "1")).toBe(true);
      // Bytes that stop moving end it as a stalled upload.
      moving = false;
      await expect(browser.exportDownload(downloadId, request, { stallMs: 50 })).rejects.toThrow(
        "the download stopped uploading from the browser",
      );
    } finally {
      server.stop(true);
    }
  });

  test("asks for a bounded recording upload and reports a controller without it", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const recordingId = randomUUID();
    const sha256 = "a".repeat(64);
    const bodies: unknown[] = [];
    let legacy = false;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        expect(request.headers.get("authorization")).toBe(`Bearer ${controlToken}`);
        expect(path).toBe(
          `/v1/browser-sessions/${reference.browserSessionId}/recordings/${recordingId}/uploads`,
        );
        if (legacy) return failure(404, "resource_not_found", "route not found");
        bodies.push(await request.json());
        return success({ recordingId, state: "uploading", sizeBytes: 42, sha256 });
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
        exec: async () => {
          throw new Error("must preserve the existing controller");
        },
      },
      { adminToken },
    );
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const upload = {
      url: "https://storage.example/bundle?X-Signature=1",
      requiredHeaders: { "content-type": "application/octet-stream" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    try {
      expect(await browser.uploadRecording({ recordingId, upload, waitMs: 1_000 })).toEqual({
        recordingId,
        state: "uploading",
        sizeBytes: 42,
        sha256,
      });
      expect(bodies).toEqual([{ recordingId, upload, waitMs: 1_000 }]);
      // A controller that predates resumable uploads: the caller falls back.
      legacy = true;
      expect(
        await browser.uploadRecording({ recordingId, upload, waitMs: 1_000, replace: true }),
      ).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("tells the controller about a wait's deadline, and treats a controller without holds as not holding", async () => {
    const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
    const until = new Date("2030-01-01T00:30:00.000Z");
    const bodies: unknown[] = [];
    let reply: Response | null = null;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe(
          `/v1/browser-sessions/${reference.browserSessionId}/wait-hold`,
        );
        expect(request.headers.get("authorization")).toBe(`Bearer ${adminToken}`);
        bodies.push(await request.json());
        return reply ?? success({ held: true });
      },
    });
    const client = new BrowserControlClient(
      {
        resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port, tls: false }),
        exec: async () => {
          throw new Error("must preserve the existing controller");
        },
      },
      { adminToken },
    );
    try {
      expect(await client.holdForWait(reference, until)).toBe(true);
      expect(bodies).toEqual([
        { controllerGeneration: "controller-1", until: "2030-01-01T00:30:00.000Z" },
      ]);
      reply = success({ held: false });
      expect(await client.holdForWait(reference, until)).toBe(false);
      // An older controller has no such route; it keeps its plain idle release.
      reply = failure(404, "resource_not_found", "route not found");
      expect(await client.holdForWait(reference, until)).toBe(false);
      reply = failure(403, "permission_denied", "admin token rejected");
      await expect(client.holdForWait(reference, until)).rejects.toMatchObject({ status: 403 });
    } finally {
      server.stop(true);
    }
  });

  test("uses the old observation route only when an active controller lacks target state", async () => {
    const browserSessionId = randomUUID();
    const controllerGeneration = "controller-1";
    const target = browserTarget(browserSessionId, controllerGeneration);
    const observation = browserObservation(target);
    const routes: string[] = [];
    let stateFailure = { code: "resource_not_found", message: "route not found" };
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        routes.push(path);
        expect(request.headers.get("authorization")).toBe(`Bearer ${viewToken}`);
        if (path.endsWith("/state")) {
          return failure(404, stateFailure.code, stateFailure.message);
        }
        if (path.endsWith("/observation")) return success(observation);
        return failure(404, "resource_not_found", "route not found");
      },
    });
    try {
      const placement: BrowserControlPlacementSession = {
        resolveExposedPort: async () => ({
          host: "127.0.0.1",
          port: server.port,
          tls: false,
          path: "/",
          query: "",
        }),
      };
      const browser = new BrowserControlClient(placement, { adminToken }).sessionClient({
        reference: { browserSessionId, controllerGeneration },
        controlToken,
        viewToken,
      });
      expect(await browser.targetState(target.id)).toEqual({
        browserSessionId,
        controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration,
        frameId: observation.frameId,
      });
      expect(routes).toEqual([
        `/v1/browser-sessions/${browserSessionId}/targets/${target.id}/state`,
        `/v1/browser-sessions/${browserSessionId}/targets/${target.id}/observation`,
      ]);
      for (const failureCase of [
        { code: "target_not_found", message: "browser target not found" },
        { code: "resource_not_found", message: "browser session not found" },
      ]) {
        stateFailure = failureCase;
        const priorRouteCount = routes.length;
        await expect(browser.targetState(target.id)).rejects.toMatchObject({
          name: "BrowserControlRequestError",
          status: 404,
          error: failureCase,
        });
        expect(routes.slice(priorRouteCount)).toEqual([
          `/v1/browser-sessions/${browserSessionId}/targets/${target.id}/state`,
        ]);
      }
    } finally {
      server.stop(true);
    }
  });

  test("focused reads use view authority and reject foreign or stale responses", async () => {
    const browserSessionId = randomUUID();
    const targetId = "tab-1";
    const state = {
      browserSessionId,
      controllerGeneration: "controller-1",
      targetId,
      targetGeneration: "target-1",
      documentGeneration: "document-1",
      frameId: "frame-1",
    };
    const request = {
      kind: "element" as const,
      locator: { kind: "css" as const, selector: "#secret" },
      attributes: ["type" as const],
      expectedTargetGeneration: state.targetGeneration,
      expectedDocumentGeneration: state.documentGeneration,
      expectedFrameId: state.frameId,
    };
    let responseState = state;
    let denyRead = false;
    const routes: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(httpRequest) {
        expect(httpRequest.headers.get("authorization")).toBe(`Bearer ${viewToken}`);
        const url = new URL(httpRequest.url);
        routes.push(`${httpRequest.method} ${url.pathname}`);
        if (url.pathname.endsWith("/state")) return success(responseState);
        expect(await httpRequest.json()).toEqual(request);
        if (denyRead) return failure(403, "permission_denied", "browser action denied");
        return success({
          ...responseState,
          kind: "element",
          count: 1,
          text: null,
          value: null,
          attributes: {},
          redacted: "private",
          truncated: false,
        });
      },
    });
    try {
      const placement: BrowserControlPlacementSession = {
        resolveExposedPort: async () => ({
          host: "127.0.0.1",
          port: server.port,
          tls: false,
          path: "/",
          query: "",
        }),
      };
      const browser = new BrowserControlClient(placement, { adminToken }).sessionClient({
        reference: { browserSessionId, controllerGeneration: state.controllerGeneration },
        controlToken,
        viewToken,
      });
      expect(await browser.targetState(targetId)).toEqual(state);
      const result = await browser.readDom(targetId, request);
      expect(result).toMatchObject({
        redacted: "private",
        text: null,
        value: null,
        attributes: {},
      });
      expect(routes).toEqual([
        `GET /v1/browser-sessions/${browserSessionId}/targets/${targetId}/state`,
        `POST /v1/browser-sessions/${browserSessionId}/targets/${targetId}/dom-read`,
      ]);
      responseState = { ...state, browserSessionId: randomUUID() };
      await expect(browser.targetState(targetId)).rejects.toBeInstanceOf(
        BrowserControlProtocolError,
      );
      await expect(browser.readDom(targetId, request)).rejects.toBeInstanceOf(
        BrowserControlProtocolError,
      );
      responseState = { ...state, targetGeneration: "target-2" };
      await expect(browser.readDom(targetId, request)).rejects.toBeInstanceOf(
        BrowserControlProtocolError,
      );
      denyRead = true;
      await expect(browser.readDom(targetId, request)).rejects.toBeInstanceOf(
        BrowserControlRequestError,
      );
    } finally {
      server.stop(true);
    }
  });

  test("forwards browser screenshot options through the authenticated image route", async () => {
    const browserSessionId = randomUUID();
    const targetId = "tab-1";
    const routes: string[] = [];
    const image = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const metadata = {
      frameId: "frame-1",
      browserSessionId,
      controllerGeneration: "controller-1",
      targetId,
      targetGeneration: "target-1",
      documentGeneration: "document-1",
      sequence: 0,
      mediaType: "image/jpeg",
      width: 1,
      height: 1,
      deviceScaleFactor: 1,
      scrollX: 0,
      scrollY: 0,
      capturedAt: "2026-09-23T12:00:00.000Z",
    };
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${viewToken}`);
        routes.push(request.url);
        return new Response(image.slice().buffer, {
          headers: {
            "content-type": "image/jpeg",
            "x-opengeni-browser-frame": Buffer.from(JSON.stringify(metadata)).toString("base64url"),
            ...(new URL(request.url).searchParams.has("fullPage")
              ? {
                  "x-opengeni-browser-frame-note": "inexact-scrollbars",
                  "x-opengeni-browser-frame-hidden-scrolled-height": "1604",
                }
              : {}),
          },
        });
      },
    });
    try {
      const session: BrowserControlPlacementSession = {
        resolveExposedPort: async () => ({
          host: "127.0.0.1",
          port: server.port,
          tls: false,
          path: "/",
          query: "",
        }),
      };
      const browser = new BrowserControlClient(session, { adminToken }).sessionClient({
        reference: { browserSessionId, controllerGeneration: "controller-1" },
        controlToken,
        viewToken,
      });
      const viewportFrame = await browser.capture(targetId);
      expect(viewportFrame.data).toEqual(image);
      expect(viewportFrame.inexactScrollbars).toBeUndefined();
      const fullPageFrame = await browser.capture(targetId, { fullPage: true, quality: 80 });
      expect(fullPageFrame.data).toEqual(image);
      expect(fullPageFrame.inexactScrollbars).toBe(true);
      expect(fullPageFrame.hiddenScrolledHeight).toBe(1604);
      expect(viewportFrame.hiddenScrolledHeight).toBeUndefined();
      expect(new URL(routes[0]!).searchParams.toString()).toBe("format=jpeg&quality=55");
      expect(new URL(routes[1]!).searchParams.toString()).toBe(
        "format=jpeg&quality=80&fullPage=true",
      );
    } finally {
      server.stop(true);
    }
  });

  test("reads a Computer screenshot through the private transport with its 32 MiB bound", async () => {
    const computerSessionId = randomUUID();
    const controllerGeneration = "controller-1";
    const targetId = "screen-1";
    const image = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const metadata = {
      frameId: "frame-1",
      computerSessionId,
      controllerGeneration,
      targetId,
      targetGeneration: "target-1",
      sequence: 1,
      mediaType: "image/jpeg",
      width: 1024,
      height: 640,
      capturedAt: "2026-09-23T12:00:00.000Z",
      sha256: createHash("sha256").update(image).digest("hex"),
    };
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${viewToken}`);
        expect(new URL(request.url).searchParams.toString()).toBe(
          "format=jpeg&quality=55&maxWidth=1024&maxHeight=768",
        );
        return new Response(image.slice().buffer, {
          headers: {
            "content-type": "image/jpeg",
            "x-opengeni-computer-frame": Buffer.from(JSON.stringify(metadata)).toString(
              "base64url",
            ),
          },
        });
      },
    });
    const placement = await localPlacement();
    delete placement.session.resolveExposedPort;
    try {
      const session = new BrowserControlClient(placement.session, {
        adminToken,
        port: server.port,
      }).computerSessionClient({
        reference: { computerSessionId, controllerGeneration },
        controlToken,
        viewToken,
      });
      const frame = await session.capture(targetId, {
        format: "jpeg",
        quality: 55,
        maxWidth: 1024,
        maxHeight: 768,
      });
      expect(frame.data).toEqual(image);
      expect(frame.metadata).toEqual(metadata);
      expect(placement.commands.some((command) => command.includes("curl --disable"))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("uses a cached controller endpoint without requiring provider exec", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        expect(request.headers.get("authorization")).toBe(`Bearer ${adminToken}`);
        return success({ origins: ["https://app.opengeni.test"] });
      },
    });
    const session: BrowserControlPlacementSession = {
      resolveExposedPort: async () => ({
        host: "127.0.0.1",
        port: server.port,
        tls: false,
        path: "/",
        query: "",
      }),
    };
    try {
      const client = new BrowserControlClient(session, { adminToken });
      expect(await client.addAllowedOrigins(["https://app.opengeni.test"])).toEqual([
        "https://app.opengeni.test",
      ]);
      await expect(provisionBrowserControlClient(session, { adminToken })).rejects.toBeInstanceOf(
        BrowserControlUnsupportedError,
      );
    } finally {
      server.stop(true);
    }
  });

  test("joins a prefixed provider proxy path and forwards non-Authorization headers", async () => {
    const sandboxId = randomUUID();
    const prefix = `/v1/sandboxes/${sandboxId}/proxy/7682`;
    let hostFetches = 0;
    const browserSessionId = randomUUID();
    const server = Bun.serve({
      port: 0,
      fetch() {
        hostFetches += 1;
        return success({ origins: ["https://app.opengeni.test"] });
      },
    });
    const session: BrowserControlPlacementSession = {
      resolveExposedPort: async () => ({
        host: "127.0.0.1",
        port: server.port,
        tls: false,
        path: prefix,
        query: "",
        headers: {
          "OPEN-SANDBOX-API-KEY": "preview-key",
          authorization: "Bearer must-not-win",
        },
      }),
    };
    try {
      const client = new BrowserControlClient(session, { adminToken });
      await expect(client.addAllowedOrigins(["https://app.opengeni.test"])).rejects.toBeInstanceOf(
        BrowserControlTransportError,
      );
      expect(hostFetches).toBe(0);
      expect(
        await client.frameStreamUrl({ browserSessionId, controllerGeneration: "g1" }, "target-1"),
      ).toBe(
        `ws://127.0.0.1:${server.port}${prefix}/v1/browser-sessions/${browserSessionId}/targets/target-1/frames`,
      );
      expect(
        await client.computerRfbStreamUrl(
          { computerSessionId: browserSessionId, controllerGeneration: "g1" },
          "screen-1",
        ),
      ).toBe(
        `ws://127.0.0.1:${server.port}${prefix}/v1/computer-sessions/${browserSessionId}/targets/screen-1/rfb`,
      );
    } finally {
      server.stop(true);
    }
  });

  test("uses in-box exec for prefixed proxy JSON instead of host-fetch", async () => {
    let hostFetches = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hostFetches += 1;
        return success({ origins: ["https://app.opengeni.test"] });
      },
    });
    const session: BrowserControlPlacementSession = {
      resolveExposedPort: async () => ({
        host: "127.0.0.1",
        port: server.port,
        tls: false,
        path: `/v1/sandboxes/${randomUUID()}/proxy/7682`,
        query: "",
      }),
      exec: async () => {
        throw new Error("in-box curl path");
      },
    };
    try {
      const client = new BrowserControlClient(session, { adminToken });
      await expect(client.addAllowedOrigins(["https://app.opengeni.test"])).rejects.toThrow(
        "browser controller request transport failed",
      );
      expect(hostFetches).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("serializes bounded remote-provider launch authority without returning it", async () => {
    const browserSessionId = randomUUID();
    const controllerGeneration = "provider-controller-1";
    let wire: Record<string, unknown> | null = null;
    const target = browserTarget(browserSessionId, controllerGeneration);
    const observation = browserObservation(target);
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        wire = (await request.json()) as Record<string, unknown>;
        return success({ browserSessionId, controllerGeneration, observation }, 201);
      },
    });
    const placement = await localPlacement({ placementPrivateWrites: true });
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        port: server.port,
      });
      const created = await client.createSession({
        browserSessionId,
        controllerGeneration,
        tokenGeneration: 1,
        controlToken,
        viewToken,
        headed: false,
        transport: {
          kind: "external_provider",
          providerId: "browserbase",
          placementId: "default",
          authority: { apiKey: "browserbase-private-key" },
        },
        networkRoute: {
          routeId: "22222222-2222-4222-8222-222222222222",
          routeVersion: 4,
          authorityDigest: `ogr.${"m".repeat(43)}`,
          kind: "managed",
          consistency: {
            dns: "provider",
            expectedPublicIp: null,
            expectedRegion: "NO",
            locale: "nb-NO",
            timezone: "Europe/Oslo",
            geolocation: {
              latitude: 59.9139,
              longitude: 10.7522,
              accuracyMeters: 25,
            },
            webRtc: "disable_non_proxied_udp",
            stability: "session",
          },
          providerRoute: {
            providerId: "browserbase",
            routeId: "default",
            egressClass: "residential",
            region: "NO",
          },
        },
      });
      expect(wire).toMatchObject({
        transport: {
          kind: "external_provider",
          providerId: "browserbase",
          placementId: "default",
          authority: { apiKey: "browserbase-private-key" },
        },
        networkRoute: {
          routeVersion: 4,
          kind: "managed",
          consistency: { dns: "provider", expectedRegion: "NO" },
          providerRoute: {
            providerId: "browserbase",
            routeId: "default",
            egressClass: "residential",
            region: "NO",
          },
        },
      });
      expect(JSON.stringify(created)).not.toContain("browserbase-private-key");
    } finally {
      server.stop(true);
    }
  });

  test("returns the display the controller launched a headed browser with, dropping unknown values", async () => {
    const browserSessionId = randomUUID();
    const controllerGeneration = "controller-1";
    const observation = browserObservation(browserTarget(browserSessionId, controllerGeneration));
    let display: unknown;
    const server = Bun.serve({
      port: 0,
      async fetch() {
        return success(
          {
            browserSessionId,
            controllerGeneration,
            observation,
            ...(display === undefined ? {} : { display }),
          },
          201,
        );
      },
    });
    const placement = await localPlacement({ placementPrivateWrites: true });
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        port: server.port,
      });
      const create = async () =>
        await client.createSession({
          browserSessionId,
          controllerGeneration,
          tokenGeneration: 1,
          controlToken,
          viewToken,
          headed: true,
        });
      display = "offscreen";
      expect((await create()).display).toBe("offscreen");
      display = "window";
      expect((await create()).display).toBe("window");
      // An older controller reports nothing; anything else is not trusted.
      for (const value of [undefined, "headless", 1, null]) {
        display = value;
        expect("display" in (await create())).toBe(false);
      }
    } finally {
      server.stop(true);
    }
  });

  test("drives the typed placement protocol without putting credentials in shell commands", async () => {
    const browserSessionId = randomUUID();
    const workspaceId = randomUUID();
    const stateOperationId = randomUUID();
    const workspaceFileOperationId = randomUUID();
    const workspaceFileId = randomUUID();
    const externalAuthOperationId = randomUUID();
    const authRunId = randomUUID();
    const controllerGeneration = "controller-1";
    const linkedComputerSessionId = randomUUID();
    const restoreKey = Buffer.alloc(32, 9);
    const restoreAad = Buffer.from("restore-authority", "utf8");
    let createRequest: Record<string, unknown> | null = null;
    const target = browserTarget(browserSessionId, controllerGeneration);
    const observation = browserObservation(target);
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (
          request.headers.get("authorization") !== `Bearer ${adminToken}` &&
          request.headers.get("authorization") !== `Bearer ${controlToken}` &&
          request.headers.get("authorization") !== `Bearer ${viewToken}`
        ) {
          return failure(401, "permission_denied", "no authority");
        }
        const url = new URL(request.url);
        if (url.pathname === "/v1/origins" && request.method === "PUT") {
          const body = (await request.json()) as { origins: string[] };
          return success({ origins: body.origins });
        }
        if (url.pathname === "/v1/browser-sessions" && request.method === "POST") {
          createRequest = (await request.json()) as Record<string, unknown>;
          return success({ browserSessionId, controllerGeneration, observation }, 201);
        }
        if (url.pathname.endsWith("/state-captures") && request.method === "POST") {
          const body = (await request.json()) as {
            operationId: string;
            objectKey: string;
          };
          return success({
            operationId: body.operationId,
            browserSessionId,
            controllerGeneration,
            objectKey: body.objectKey,
            format: BROWSER_PROFILE_ARTIFACT_FORMAT,
            artifactDigest: "a".repeat(64),
            contentDigest: "b".repeat(64),
            sizeBytes: 1_024,
            fileCount: 4,
            profileBytes: 512,
            manifest: {
              schemaVersion: 1,
              browserSessionId,
              controllerGeneration,
              capturedAt: "2026-08-10T12:00:00.000Z",
              engine: "chromium",
              engineVersion: "140.0.0.0",
              driverId: "opengeni.cdp.v1",
              driverSchemaVersion: 1,
              profileCrypto: "chromium_basic",
              platform: "linux",
              architecture: "x64",
              tabs: [{ url: "https://example.test/", selected: true }],
            },
          });
        }
        if (url.pathname.endsWith("/targets") && request.method === "GET") {
          return success([target]);
        }
        if (url.pathname.endsWith("/clipboard") && request.method === "GET") {
          return success({
            browserSessionId,
            controllerGeneration,
            revision: 1,
            text: "private browser clipboard",
            source: "copy",
            sourceTargetId: target.id,
            updatedAt: "2026-08-10T12:00:00.000Z",
          });
        }
        if (url.pathname.endsWith("/external-auth") && request.method === "POST") {
          const body = (await request.json()) as {
            operationId: string;
            authRunId: string;
          };
          expect(body).toMatchObject({
            operationId: externalAuthOperationId,
            authRunId,
          });
          return success({
            state: "needs_human",
            externalAction: {
              kind: "human",
              label: "Complete sign-in securely",
              expiresAt: null,
            },
            interactiveUrl: null,
            failureCode: null,
            profileLoaded: false,
          });
        }
        if (url.pathname.endsWith("/workspace-files/stagings") && request.method === "POST") {
          const { stage } = (await request.json()) as {
            stage: { operationId: string; files: Array<{ fileId: string; sizeBytes: number }> };
          };
          const totalBytes = stage.files.reduce((sum, file) => sum + file.sizeBytes, 0);
          return success({
            operationId: stage.operationId,
            state: "staged",
            receivedBytes: totalBytes,
            totalBytes,
            response: {
              operationId: stage.operationId,
              fileIds: stage.files.map((file) => file.fileId),
              replayed: false,
            },
          });
        }
        if (url.pathname.endsWith("/workspace-files") && request.method === "POST") {
          const body = (await request.json()) as {
            operationId: string;
            files: Array<{ fileId: string }>;
          };
          return success({
            operationId: body.operationId,
            fileIds: body.files.map((file) => file.fileId),
            replayed: false,
          });
        }
        if (url.pathname === "/v1/failure") {
          return failure(409, "controller_stale", "controller moved");
        }
        if (url.pathname === "/v1/driver-failure") {
          return Response.json(
            {
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              ok: false,
              error: { code: "driver_failed", message: "driver broke", retryable: false },
              diagnostic: { errorClass: "TypeError", frame: "Backend.observe", extra: "x" },
            },
            { status: 500 },
          );
        }
        if (url.pathname === "/v1/read-unavailable") {
          return Response.json(
            {
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              ok: false,
              error: {
                code: "resource_unavailable",
                message: "browser observation unavailable",
                retryable: true,
              },
              diagnostic: { errorClass: "Error", frame: "AgentBrowserDriver.refreshAccessibility" },
            },
            { status: 503 },
          );
        }
        if (url.pathname === "/v1/malformed") {
          return Response.json({ nope: true });
        }
        return failure(404, "resource_not_found", "missing");
      },
    });
    const placement = await localPlacement();
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        port: server.port,
      });
      expect(await client.addAllowedOrigins(["https://app.opengeni.test/"])).toEqual([
        "https://app.opengeni.test",
      ]);
      const created = await client.createSession({
        browserSessionId,
        controllerGeneration,
        tokenGeneration: 1,
        controlToken,
        viewToken,
        headed: true,
        transport: { kind: "managed", engine: "chromium" },
        linkedComputer: {
          computerSessionId: linkedComputerSessionId,
          controllerGeneration: "computer-controller-1",
        },
        networkRoute: {
          routeId: randomUUID(),
          routeVersion: 3,
          authorityDigest: `ogr.${"r".repeat(43)}`,
          kind: "proxy",
          consistency: {
            dns: "proxy",
            expectedPublicIp: null,
            expectedRegion: "NO",
            locale: "nb-NO",
            timezone: "Europe/Oslo",
            geolocation: {
              latitude: 59.9139,
              longitude: 10.7522,
              accuracyMeters: 25,
            },
            webRtc: "disable_non_proxied_udp",
            stability: "session",
          },
          proxyUrl: "http://route-user:route-password@proxy.test:8443/",
        },
        initialUrl: "https://example.test/",
        restore: {
          objectKey: `workspaces/${workspaceId}/browser-state/revisions/${stateOperationId}/chromium-profile.ogbs`,
          format: BROWSER_PROFILE_ARTIFACT_FORMAT,
          artifactDigest: "a".repeat(64),
          contentDigest: "b".repeat(64),
          manifestDigest: "c".repeat(64),
          sizeBytes: 1_024,
          dataKey: restoreKey,
          aad: restoreAad,
          materialization: {
            portability: "portable",
            reason: null,
            platform: "linux",
            architecture: "x64",
            engine: "chromium",
            engineVersion: "140.0.0.0",
            driverId: "opengeni.cdp.v1",
            driverSchemaVersion: 1,
            profileCrypto: "chromium_basic",
            providerId: null,
            placement: null,
          },
          download: {
            url: "https://state.example.test/object?signature=read-private",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
      expect(created).toEqual({
        browserSessionId,
        controllerGeneration,
        observation,
      });
      expect(createRequest).toMatchObject({
        transport: { kind: "managed", engine: "chromium" },
        linkedComputer: {
          computerSessionId: linkedComputerSessionId,
          controllerGeneration: "computer-controller-1",
        },
        restore: {
          dataKeyBase64: restoreKey.toString("base64"),
          aadBase64: restoreAad.toString("base64"),
          manifestDigest: "c".repeat(64),
        },
        networkRoute: {
          routeVersion: 3,
          authorityDigest: `ogr.${"r".repeat(43)}`,
          kind: "proxy",
          proxyUrl: "http://route-user:route-password@proxy.test:8443/",
          consistency: {
            dns: "proxy",
            expectedRegion: "NO",
            locale: "nb-NO",
            timezone: "Europe/Oslo",
          },
        },
      });
      const stateKey = Buffer.alloc(32, 7);
      const stateAad = Buffer.from("state-aad", "utf8");
      const stateReceipt = await client.captureState({
        browserSessionId,
        controllerGeneration,
        operationId: stateOperationId,
        afterCapture: "restart",
        objectKey: `workspaces/${workspaceId}/browser-state/${stateOperationId}.ogbs`,
        dataKey: stateKey,
        aad: stateAad,
        upload: {
          url: "https://state.example.test/object?signature=private",
          requiredHeaders: {
            "content-type": BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
          },
          expiresAt: "2026-08-10T12:05:00.000Z",
        },
      });
      expect(stateReceipt).toMatchObject({
        operationId: stateOperationId,
        browserSessionId,
        controllerGeneration,
        artifactDigest: "a".repeat(64),
      });
      const browserSession = client.sessionClient({
        reference: { browserSessionId, controllerGeneration },
        controlToken,
        viewToken,
      });
      expect(await browserSession.listTargets()).toEqual([target]);
      expect(await browserSession.readClipboard()).toMatchObject({
        browserSessionId,
        revision: 1,
        text: "private browser clipboard",
        source: "copy",
      });
      expect(
        await browserSession.stageWorkspaceFiles({
          operationId: workspaceFileOperationId,
          files: [
            {
              fileId: workspaceFileId,
              safeFilename: "fixture.txt",
              sizeBytes: 12,
              sha256: "d".repeat(64),
              download: {
                url: "https://files.example.test/object?signature=private",
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
              },
            },
          ],
        }),
      ).toEqual({
        operationId: workspaceFileOperationId,
        fileIds: [workspaceFileId],
        replayed: false,
      });
      expect(
        await browserSession.externalAuth({
          browserSessionId,
          controllerGeneration,
          operationId: externalAuthOperationId,
          authRunId,
          adapterId: "kernel",
          connectionId: "managed-auth-1",
          action: "start",
        }),
      ).toMatchObject({
        state: "needs_human",
        interactiveUrl: null,
      });
      expect(
        await client.frameStreamUrl({ browserSessionId, controllerGeneration }, target.id),
      ).toBe(
        `ws://127.0.0.1:${server.port}/v1/browser-sessions/${browserSessionId}/targets/${target.id}/frames?provider=fixture`,
      );
      expect(
        await client.frameStreamUrl({ browserSessionId, controllerGeneration }, target.id, {
          format: "jpeg",
          quality: 76,
          maxWidth: 1_280,
          maxHeight: 720,
          everyNthFrame: 2,
        }),
      ).toBe(
        `ws://127.0.0.1:${server.port}/v1/browser-sessions/${browserSessionId}/targets/${target.id}/frames?provider=fixture&format=jpeg&quality=76&maxWidth=1280&maxHeight=720&everyNthFrame=2`,
      );
      await expect(
        client.requestForSession({
          method: "GET",
          path: "/v1/failure",
          token: controlToken,
        }),
      ).rejects.toMatchObject<Partial<BrowserControlRequestError>>({
        name: "BrowserControlRequestError",
        status: 409,
        error: {
          code: "controller_stale",
          message: "controller moved",
          retryable: false,
        },
        diagnostic: null,
      });
      // A driver failure's operator diagnostic is kept beside the unchanged error.
      await expect(
        client.requestForSession({
          method: "GET",
          path: "/v1/driver-failure",
          token: controlToken,
        }),
      ).rejects.toMatchObject<Partial<BrowserControlRequestError>>({
        status: 500,
        error: { code: "driver_failed", message: "driver broke", retryable: false },
        diagnostic: { errorClass: "TypeError", frame: "Backend.observe" },
      });
      // A read the controller gave up retrying keeps the driver's cause too.
      await expect(
        client.requestForSession({
          method: "GET",
          path: "/v1/read-unavailable",
          token: controlToken,
        }),
      ).rejects.toMatchObject<Partial<BrowserControlRequestError>>({
        status: 503,
        error: {
          code: "resource_unavailable",
          message: "browser observation unavailable",
          retryable: true,
        },
        diagnostic: { errorClass: "Error", frame: "AgentBrowserDriver.refreshAccessibility" },
      });
      await expect(
        client.requestForSession({
          method: "GET",
          path: "/v1/malformed",
          token: controlToken,
        }),
      ).rejects.toBeInstanceOf(BrowserControlProtocolError);

      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
      expect(placement.commands.every((command) => !command.includes(controlToken))).toBe(true);
      expect(placement.commands.every((command) => !command.includes(viewToken))).toBe(true);
      expect(placement.commands.every((command) => !command.includes("route-password"))).toBe(true);
      expect(
        placement.commands.every((command) => !command.includes(restoreKey.toString("base64"))),
      ).toBe(true);
      expect(
        placement.commands.every((command) => !command.includes(restoreAad.toString("base64"))),
      ).toBe(true);
      expect(placement.writes.every((entry) => !entry.content.includes(adminToken))).toBe(true);
      expect(placement.writes.every((entry) => !entry.content.includes("route-password"))).toBe(
        true,
      );
      expect(placement.finalizations).toBe(0);
      for (const path of placement.writes.map((entry) => dirname(entry.path))) {
        if (!path.includes("opengeni-private/browser-control-client")) continue;
        await expect(stat(path)).rejects.toThrow();
      }
    } finally {
      server.stop(true);
    }
  });

  test.each([true, false])(
    "cursor metadata retries only an old agent's definite parser rejection (%s)",
    async (oldAgent) => {
      const computerSessionId = randomUUID();
      const controllerGeneration = "cursor-compatibility";
      const bodies: Record<string, unknown>[] = [];
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          bodies.push((await request.json()) as Record<string, unknown>);
          if (bodies.length === 1)
            return failure(
              400,
              "invalid_action",
              oldAgent ? "request contains unknown fields" : "other invalid input",
            );
          return success({
            computerSessionId,
            controllerGeneration,
            platform: "linux",
            adapter: "fixture",
            seatId: "seat-1",
            displayId: ":101",
            capabilities: computerCapabilities(),
            targets: [],
          });
        },
      });
      const placement = await localPlacement();
      try {
        const client = new BrowserControlClient(placement.session, {
          adminToken,
          port: server.port,
        });
        const pending = client.createComputerSession({
          computerSessionId,
          controllerGeneration,
          tokenGeneration: 1,
          controlToken,
          viewToken,
          cursorIdentity: { label: "Research" },
        });
        if (oldAgent) await pending;
        else await expect(pending).rejects.toBeInstanceOf(BrowserControlRequestError);
        expect(bodies).toHaveLength(oldAgent ? 2 : 1);
        expect(bodies[0]?.cursorIdentity).toEqual({ label: "Research" });
        if (oldAgent) expect(bodies[1]?.cursorIdentity).toBeUndefined();
      } finally {
        server.stop(true);
      }
    },
  );

  test("drives ComputerSessions through the same placement controller", async () => {
    const computerSessionId = randomUUID();
    const operationId = randomUUID();
    const controllerGeneration = "computer-controller-1";
    const target = computerTarget(computerSessionId, controllerGeneration);
    const observation = computerObservation(target);
    const receipt = computerReceipt(operationId, observation);
    const clipboard = {
      computerSessionId,
      controllerGeneration,
      text: "fixture clipboard",
      truncated: false,
      observedAt: "2026-08-10T12:00:00.000Z",
    };
    const requests: Array<{ path: string; authorization: string | null }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        requests.push({
          path: `${request.method} ${url.pathname}`,
          authorization: request.headers.get("authorization"),
        });
        if (url.pathname === "/v1/computer-sessions" && request.method === "POST") {
          expect((await request.json()).cursorIdentity).toEqual({
            label: "Research",
            avatarPng: "aWNvbg==",
          });
          return success(
            {
              computerSessionId,
              controllerGeneration,
              platform: "linux",
              adapter: "opengeni.linux.atspi-x11.v1",
              seatId: "seat-1",
              displayId: ":101",
              capabilities: computerCapabilities(),
              targets: [target],
            },
            201,
          );
        }
        if (url.pathname.endsWith("/view-grants") && request.method === "POST") {
          const body = (await request.json()) as {
            grantId: string;
            expiresAt: string;
          };
          return success(body, 201);
        }
        if (url.pathname.endsWith("/targets") && request.method === "GET") {
          return success([target]);
        }
        if (url.pathname.endsWith("/observation") && request.method === "GET") {
          return success(observation);
        }
        if (url.pathname.endsWith("/clipboard") && request.method === "GET") {
          return success(clipboard);
        }
        if (url.pathname.endsWith("/actions") && request.method === "POST") {
          return success(receipt);
        }
        if (url.pathname.endsWith(`/operations/${operationId}`) && request.method === "GET") {
          return success(receipt);
        }
        if (url.pathname.endsWith("/heartbeat") && request.method === "POST") {
          return success({ alive: true });
        }
        if (url.pathname.endsWith("/end") && request.method === "POST") {
          return success({ ended: true });
        }
        return failure(404, "resource_not_found", "missing");
      },
    });
    const placement = await localPlacement();
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        port: server.port,
      });
      const reference = { computerSessionId, controllerGeneration };
      expect(
        await client.createComputerSession({
          ...reference,
          cursorIdentity: { label: "Research", avatarPng: "aWNvbg==" },
          tokenGeneration: 1,
          controlToken,
          viewToken,
        }),
      ).toEqual({
        ...reference,
        platform: "linux",
        adapter: "opengeni.linux.atspi-x11.v1",
        seatId: "seat-1",
        displayId: ":101",
        capabilities: computerCapabilities(),
        targets: [target],
      });
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const grantId = randomUUID();
      expect(
        await client.createComputerViewGrant(reference, {
          grantId,
          token: viewToken,
          expiresAt,
        }),
      ).toEqual({ grantId, expiresAt, scopedRfbInput: false });
      const session = client.computerSessionClient({
        reference,
        controlToken,
        viewToken,
      });
      expect(await session.listTargets()).toEqual([target]);
      expect(await session.observe(target.id)).toEqual(observation);
      expect(await session.readClipboard()).toEqual(clipboard);
      expect(
        await session.action({
          protocolVersion: 1,
          operationId,
          ...reference,
          targetId: target.id,
          expectedTargetGeneration: target.targetGeneration,
          expectedObservationId: null,
          expectedFrameId: null,
          actor: { kind: "human", subjectId: "user-1" },
          action: { type: "keyboard", action: "type", value: "hello" },
        }),
      ).toEqual(receipt);
      expect(await session.receipt(operationId)).toEqual(receipt);
      await session.heartbeat();
      expect(await client.computerFrameStreamUrl(reference, target.id)).toBe(
        `ws://127.0.0.1:${server.port}/v1/computer-sessions/${computerSessionId}/targets/${target.id}/frames?provider=fixture`,
      );
      expect(
        await client.computerFrameStreamUrl(reference, target.id, {
          format: "png",
          maxWidth: 640,
          maxHeight: 360,
          everyNthFrame: 3,
        }),
      ).toBe(
        `ws://127.0.0.1:${server.port}/v1/computer-sessions/${computerSessionId}/targets/${target.id}/frames?provider=fixture&format=png&maxWidth=640&maxHeight=360&everyNthFrame=3`,
      );
      await client.endComputerSession(reference, { removeState: true });

      expect(requests).toEqual(
        expect.arrayContaining([
          {
            path: "POST /v1/computer-sessions",
            authorization: `Bearer ${adminToken}`,
          },
          {
            path: `GET /v1/computer-sessions/${computerSessionId}/targets`,
            authorization: `Bearer ${viewToken}`,
          },
          {
            path: `GET /v1/computer-sessions/${computerSessionId}/clipboard`,
            authorization: `Bearer ${viewToken}`,
          },
          {
            path: `POST /v1/computer-sessions/${computerSessionId}/actions`,
            authorization: `Bearer ${controlToken}`,
          },
        ]),
      );
      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
      expect(placement.commands.every((command) => !command.includes(controlToken))).toBe(true);
      expect(placement.commands.every((command) => !command.includes(viewToken))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("atomically installs the placement credential before controller startup", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
          return failure(401, "permission_denied", "no authority");
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const placement = await localPlacement({ fakeControllerStartup: true });
    const root = join(placement.root, "authority");
    const tokenFile = join(root, "admin-token");
    try {
      const provisioned = await provisionBrowserControlClient(placement.session, {
        adminToken,
        adminTokenFile: tokenFile,
        allowedOrigins: ["https://app.opengeni.test"],
        port: server.port,
      });
      expect(provisioned.server.port).toBe(server.port);
      expect((await readFile(tokenFile, "utf8")).trim()).toBe(adminToken);
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
      expect(placement.commands.some((command) => command.includes("opengeni-browserd-up"))).toBe(
        true,
      );
      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
      expect(placement.finalizations).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("uses the standard exec and writeStdin surface when writeFile is unavailable", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
          return failure(401, "permission_denied", "no authority");
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const placement = await localPlacement({
      confinePrivateReads: true,
      fakeControllerStartup: true,
      streamWrites: true,
    });
    const tokenFile = join(placement.root, "streamed-authority", "admin-token");
    try {
      await provisionBrowserControlClient(placement.session, {
        adminToken,
        adminTokenFile: tokenFile,
        allowedOrigins: ["https://app.opengeni.test"],
        port: server.port,
      });

      expect(placement.session.writeFile).toBeUndefined();
      expect((await readFile(tokenFile, "utf8")).trim()).toBe(adminToken);
      expect((await stat(tokenFile)).mode & 0o777).toBe(0o600);
      expect(placement.stdinWrites).toHaveLength(1);
      expect(
        placement.stdinWrites.some((value) =>
          Buffer.from(value, "base64").toString("utf8").includes(adminToken),
        ),
      ).toBe(true);
      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("falls back to streamed private writes for the Modal workspace-escape diagnostic", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
          return failure(401, "permission_denied", "no authority");
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const placement = await localPlacement({
      fakeControllerStartup: true,
      streamWrites: true,
    });
    placement.session.writeFile = async () => {
      throw new Error('Sandbox path "/tmp" escapes the workspace root.');
    };
    const tokenFile = join(placement.root, "modal-authority", "admin-token");
    try {
      await provisionBrowserControlClient(placement.session, {
        adminToken,
        adminTokenFile: tokenFile,
        allowedOrigins: ["https://app.opengeni.test"],
        port: server.port,
      });

      expect((await readFile(tokenFile, "utf8")).trim()).toBe(adminToken);
      expect(placement.stdinWrites).toHaveLength(1);
      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("uses the SDK execCommand banner and writeStdin surface when exec is unavailable", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
          return failure(401, "permission_denied", "no authority");
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const placement = await localPlacement({
      confinePrivateReads: true,
      fakeControllerStartup: true,
      streamWrites: true,
    });
    const exec = placement.session.exec!;
    const writeStdin = placement.session.writeStdin!;
    placement.session.execCommand = async (args) => execBanner(await exec(args));
    placement.session.writeStdin = async (args) =>
      execBanner({ output: await writeStdin(args), exitCode: 0 });
    delete placement.session.exec;
    const tokenFile = join(placement.root, "exec-command-authority", "admin-token");
    try {
      await provisionBrowserControlClient(placement.session, {
        adminToken,
        adminTokenFile: tokenFile,
        allowedOrigins: ["https://app.opengeni.test"],
        port: server.port,
      });

      expect(placement.session.exec).toBeUndefined();
      expect((await readFile(tokenFile, "utf8")).trim()).toBe(adminToken);
      expect(placement.stdinWrites).toHaveLength(1);
      expect(placement.commands.every((command) => !command.includes(adminToken))).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("managed placement controller execs use the provider-valid workspace root", async () => {
    const workdirs: Array<string | undefined> = [];
    const placement = await localPlacement({ fakeControllerStartup: true });
    const inner = placement.session.exec!;
    placement.session.exec = async (args) => {
      workdirs.push(args.workdir);
      return inner(args);
    };
    await provisionBrowserControlClient(placement.session, {
      adminToken: `ogb_${"a".repeat(48)}`,
    });
    expect(workdirs.length).toBeGreaterThan(0);
    expect(workdirs.every((workdir) => workdir === "/workspace")).toBe(true);
  });

  test("connected placement controller execs retain the native tmp cwd", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== `Bearer ${adminToken}`) {
          return failure(401, "permission_denied", "no authority");
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const workdirs: Array<string | undefined> = [];
    const placement = await localPlacement();
    const inner = placement.session.exec!;
    placement.session.exec = async (args) => {
      workdirs.push(args.workdir);
      return await inner(args);
    };
    placement.session.ensureBrowserControl = async () => ({
      port: server.port,
      sidecarGeneration: "native-sidecar-1",
    });
    try {
      const provisioned = await provisionBrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: {
          scopeId: `workspace:attached:${randomUUID()}`,
          scopeGeneration: "connection-1",
        },
      });
      expect(await provisioned.client.addAllowedOrigins(["https://app.opengeni.test"])).toEqual([
        "https://app.opengeni.test",
      ]);
      expect(workdirs.length).toBeGreaterThan(0);
      expect(workdirs.every((workdir) => workdir === "/tmp")).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("uses agent-supervised sidecar and typed browser relay on connected machines", async () => {
    const ensured: unknown[] = [];
    const opened: unknown[] = [];
    const openedComputers: unknown[] = [];
    const session: BrowserControlPlacementSession = {
      async exec() {
        throw new Error("native provisioning must not shell out");
      },
      async writeFile() {
        throw new Error("native provisioning must not install credentials through files");
      },
      async ensureBrowserControl(request) {
        ensured.push(request);
        return { port: 31_337, sidecarGeneration: "sidecar-1" };
      },
      async openBrowserFrames(request) {
        opened.push(request);
        return {
          channel: {
            channelId: "browser-channel-1",
            workspaceId: "11111111-1111-1111-1111-111111111111",
            agentId: "agent-1",
            kind: 3,
            port: 20_001,
          },
          endpoint: {
            host: "relay.example.test",
            port: 443,
            tls: true,
            path: "/stream",
            query: "ws=1&agent=agent-1&port=20001&channel=browser-channel-1",
          },
        };
      },
      async openComputerFrames(request) {
        openedComputers.push(request);
        return {
          channel: {
            channelId: "computer-channel-1",
            workspaceId: "11111111-1111-1111-1111-111111111111",
            agentId: "agent-1",
            kind: 3,
            port: 20_002,
          },
          endpoint: {
            host: "relay.example.test",
            port: 443,
            tls: true,
            path: "/stream",
            query: "ws=1&agent=agent-1&port=20002&channel=computer-channel-1",
          },
        };
      },
    };
    const nativeAuthority = {
      scopeId: "workspace:attached:device-1",
      scopeGeneration: "connection-1",
    };
    const provisioned = await provisionBrowserControlClient(session, {
      adminToken,
      nativeAuthority,
      allowedOrigins: ["https://app.opengeni.test"],
    });
    expect(provisioned.server).toEqual({
      port: 31_337,
      marker: "agent:sidecar-1",
    });
    expect(ensured).toEqual([
      {
        ...nativeAuthority,
        adminToken,
        allowedOrigins: ["https://app.opengeni.test"],
      },
    ]);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const relay = await provisioned.client.openRelayedFrameStream({
      reference: {
        browserSessionId: randomUUID(),
        controllerGeneration: "controller-1",
      },
      targetId: "target-1",
      viewToken,
      expiresAt,
      stream: { quality: 55, everyNthFrame: 2 },
    });
    expect(relay?.channel).toMatchObject({
      channelId: "browser-channel-1",
      kind: 3,
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      ...nativeAuthority,
      targetId: "target-1",
      viewToken,
      format: "jpeg",
      quality: 55,
      maxWidth: 1_440,
      maxHeight: 900,
      everyNthFrame: 2,
    });

    const computerSessionId = randomUUID();
    const computerRelay = await provisioned.client.openRelayedComputerFrameStream({
      reference: { computerSessionId, controllerGeneration: "controller-2" },
      targetId: "window-1",
      viewToken,
      expiresAt,
      stream: { format: "png", maxWidth: 1_200 },
    });
    expect(computerRelay?.channel).toMatchObject({
      channelId: "computer-channel-1",
      kind: 3,
    });
    expect(openedComputers).toEqual([
      expect.objectContaining({
        ...nativeAuthority,
        computerSessionId,
        controllerGeneration: "controller-2",
        targetId: "window-1",
        viewToken,
        format: "png",
        quality: 70,
        maxWidth: 1_200,
        maxHeight: 4_096,
        everyNthFrame: 1,
      }),
    ]);
  });
});

function execBanner(result: {
  output?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  sessionId?: number;
}): string {
  const output =
    result.output ??
    [result.stdout, result.stderr]
      .filter((value): value is string => typeof value === "string")
      .join("\n");
  return [
    "Chunk ID: fixture",
    result.sessionId === undefined
      ? `Process exited with code ${result.exitCode ?? 0}`
      : `Process running with session ID ${result.sessionId}`,
    "Wall time: 0.1 seconds",
    "Process output:",
    "Output:",
    output,
  ].join("\n");
}

async function localPlacement(
  options: {
    confinePrivateReads?: boolean;
    fakeControllerStartup?: boolean;
    placementPrivateWrites?: boolean;
    streamWrites?: boolean;
  } = {},
): Promise<{
  root: string;
  session: BrowserControlPlacementSession;
  commands: string[];
  writes: Array<{ path: string; content: string }>;
  stdinWrites: string[];
  finalizations: number;
}> {
  const root = `/tmp/og-browser-client-test-${randomUUID()}`;
  roots.push(root);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const fixture = {
    root,
    commands: [] as string[],
    writes: [] as Array<{ path: string; content: string }>,
    stdinWrites: [] as string[],
    finalizations: 0,
    session: {} as BrowserControlPlacementSession,
  };
  let nextStreamId = 1;
  const streams = new Map<number, ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>>();
  fixture.session = {
    async exec({ cmd }) {
      fixture.commands.push(cmd);
      if (options.fakeControllerStartup && cmd.includes("opengeni-browserd-up")) {
        return {
          output: "OPENGENI_BROWSERD_UP port=fixture",
          stdout: "OPENGENI_BROWSERD_UP port=fixture",
          stderr: "",
          exitCode: 0,
        };
      }
      const child = Bun.spawn(["bash", "-lc", cmd], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (options.streamWrites && cmd.includes("dd bs=1 count=")) {
        const sessionId = nextStreamId++;
        streams.set(sessionId, child);
        return { output: "", stdout: "", stderr: "", sessionId };
      }
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { output: `${stdout}${stderr}`, stdout, stderr, exitCode };
    },
    ...(options.streamWrites
      ? {
          async writeStdin({ sessionId, chars = "" }) {
            const child = streams.get(sessionId);
            if (!child) return `write_stdin failed: session not found: ${sessionId}`;
            fixture.stdinWrites.push(chars);
            child.stdin.write(chars);
            await child.stdin.flush();
            const [stdout, stderr] = await Promise.all([
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
              child.exited,
            ]);
            streams.delete(sessionId);
            return `${stdout}${stderr}`;
          },
        }
      : {
          async writeFile({ path, content, createParents }) {
            if (createParents) await mkdir(dirname(path), { recursive: true });
            const value = typeof content === "string" ? content : new TextDecoder().decode(content);
            fixture.writes.push({ path, content: value });
            await writeFile(path, content);
            return typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
          },
        }),
    ...(options.placementPrivateWrites
      ? {
          async writePlacementPrivate({ path, content, createParents }) {
            if (!path.startsWith("/tmp/opengeni-private/")) {
              throw new TypeError("placement-private path is invalid");
            }
            if (createParents) await mkdir(dirname(path), { recursive: true });
            const value = typeof content === "string" ? content : new TextDecoder().decode(content);
            fixture.writes.push({ path, content: value });
            await writeFile(path, content, { mode: 0o600 });
            return typeof content === "string" ? Buffer.byteLength(content) : content.byteLength;
          },
        }
      : {}),
    async readFile({ path, maxBytes }) {
      if (options.confinePrivateReads && path.includes("opengeni-private/browser-control-client")) {
        throw new Error("fixture confines native reads to its workspace");
      }
      const value = await readFile(path);
      return maxBytes === undefined ? value : value.subarray(0, maxBytes);
    },
    async resolveExposedPort(port) {
      return { host: "127.0.0.1", port, path: "/", query: "provider=fixture" };
    },
    async finalizeOpStreamOps() {
      fixture.finalizations += 1;
    },
  };
  return fixture;
}

function browserTarget(browserSessionId: string, controllerGeneration: string): BrowserTarget {
  return {
    id: "target-1",
    browserSessionId,
    controllerGeneration,
    targetGeneration: "target-1",
    documentGeneration: "document-1",
    kind: "page",
    title: "Fixture",
    url: "https://example.test/",
    selected: true,
    attached: true,
    createdAt: "2026-08-09T12:00:00.000Z",
  };
}

function browserObservation(target: BrowserTarget): BrowserObservation {
  return {
    protocolVersion: 1,
    observationId: "observation-1",
    browserSessionId: target.browserSessionId,
    target,
    frameId: "frame-1",
    semantic: { kind: "snapshot", roots: [], nodeCount: 0 },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    diagnostics: {
      consoleErrorCount: 0,
      failedRequestCount: 0,
      downloadCount: 0,
      pageErrorCount: 0,
    },
    dialog: null,
    observedAt: "2026-08-09T12:00:00.000Z",
  };
}

function computerCapabilities() {
  return {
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
}

function computerTarget(computerSessionId: string, controllerGeneration: string): ComputerTarget {
  return {
    id: "window-1",
    computerSessionId,
    controllerGeneration,
    targetGeneration: "target-generation-1",
    kind: "window",
    applicationId: "org.opengeni.Fixture",
    processId: 42,
    title: "Fixture",
    bounds: { x: 10, y: 20, width: 640, height: 480 },
    focused: true,
  };
}

function computerObservation(target: ComputerTarget): ComputerObservation {
  return {
    protocolVersion: 1,
    observationId: "computer-observation-1",
    computerSessionId: target.computerSessionId,
    target,
    frameId: "computer-frame-1",
    semantic: { kind: "snapshot", roots: [], nodeCount: 0 },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    observedAt: "2026-08-10T12:00:00.000Z",
  };
}

function computerReceipt(
  operationId: string,
  observation: ComputerObservation,
): ComputerActionReceipt {
  return {
    protocolVersion: 1,
    operationId,
    computerSessionId: observation.computerSessionId,
    controllerGeneration: observation.target.controllerGeneration,
    targetId: observation.target.id,
    state: "completed",
    dispatchedAt: "2026-08-10T12:00:00.000Z",
    settledAt: "2026-08-10T12:00:01.000Z",
    observation,
    error: null,
  };
}

async function disconnectingController(failureStage: "fetch" | "body") {
  const requests: Array<{ method: string; body: string }> = [];
  const server = createServer((socket) => {
    let data = Buffer.alloc(0);
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) return;
      data = Buffer.concat([data, chunk]);
      const headerEnd = data.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headers = data.subarray(0, headerEnd).toString();
      const length = Number(headers.match(/\r\ncontent-length:\s*(\d+)/i)?.[1] ?? 0);
      const bodyStart = headerEnd + 4;
      if (data.length < bodyStart + length) return;
      handled = true;
      requests.push({
        method: headers.split(" ")[0]!,
        body: data.subarray(bodyStart, bodyStart + length).toString(),
      });
      if (failureStage === "fetch") socket.destroy();
      else {
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\npartial",
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind loopback");
  return {
    port: address.port,
    requests,
    close: async () => await new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function hostFetchClient(port: number): BrowserControlClient {
  return new BrowserControlClient(
    { resolveExposedPort: async () => ({ host: "127.0.0.1", port, tls: false }) },
    { adminToken },
  );
}

function success(data: unknown, status = 200): Response {
  return Response.json(
    { protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION, ok: true, data },
    { status },
  );
}

function failure(status: number, code: string, message: string): Response {
  return Response.json(
    {
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      ok: false,
      error: { code, message, retryable: false },
    },
    { status },
  );
}

test("an older agent's controller refusal names the newer option without replaying", async () => {
  const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
  let calls = 0;
  let rejected = { status: 400, code: "invalid_action", message: "browser action is invalid" };
  const session: BrowserControlPlacementSession = {
    async exec() {
      throw new Error("the native transport must not start a process");
    },
    async execWithInput() {
      throw new Error("the native transport must not start a process");
    },
    async ensureBrowserControl() {
      return { port: 9, sidecarGeneration: "sidecar-1" };
    },
    async browserControlHttp() {
      calls += 1;
      return {
        kind: "response",
        status: rejected.status,
        headers: new Map([["content-type", "application/json"]]),
        body: new TextEncoder().encode(
          JSON.stringify({
            protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
            ok: false,
            error: { code: rejected.code, message: rejected.message, retryable: false },
          }),
        ),
      };
    },
  };
  const client = new BrowserControlClient(session, {
    adminToken,
    nativeAuthority: { scopeId: randomUUID(), scopeGeneration: "connection-1" },
  });
  const browser = client.sessionClient({ reference, controlToken, viewToken });
  expect(client.controllerRunsInAgent()).toBe(true);
  await expect(
    browser.action({
      protocolVersion: 1,
      operationId: randomUUID(),
      ...reference,
      targetId: "target-1",
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
      actor: { kind: "system", subjectId: "test" },
      action: { type: "viewport_reset" },
    }),
  ).rejects.toMatchObject({
    status: 409,
    error: {
      code: "unsupported",
      retryable: false,
      message:
        "This browser's controller runs in an older Opengeni agent that does not accept " +
        'type "viewport_reset" on an action. Nothing ran. Retry without type "viewport_reset", ' +
        "or set type viewport with the window's own width and height. Updating the agent " +
        "adds support.",
    },
  });
  rejected = { status: 404, code: "resource_not_found", message: "route not found" };
  await expect(
    browser.readDom("target-1", {
      kind: "element",
      locator: { kind: "css", selector: "#name" },
      expectedTargetGeneration: "target-1",
      expectedDocumentGeneration: "document-1",
      expectedFrameId: "frame-1",
    }),
  ).rejects.toMatchObject({
    status: 409,
    error: {
      code: "unsupported",
      message:
        "browser controller does not support focused DOM reads; it runs in an older Opengeni " +
        "agent, and updating the agent adds support",
    },
  });
  expect(calls).toBe(2);
});

test("serializes only explicit internal directory recovery and refuses navigation/restore combinations before I/O", async () => {
  const reference = { browserSessionId: randomUUID(), controllerGeneration: "synthetic-recovery" };
  const target = browserTarget(reference.browserSessionId, reference.controllerGeneration);
  const requests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      requests.push(await request.json());
      return success({ ...reference, observation: browserObservation(target) });
    },
  });
  const placement = await localPlacement();
  const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
  const input = { ...reference, tokenGeneration: 1, controlToken, viewToken, headed: false };
  try {
    await client.createSession(input);
    await client.createSession({ ...input, recoverExistingWorkingDirectory: true });
    expect(requests[0]?.recoverExistingWorkingDirectory).toBeUndefined();
    expect(requests[1]?.recoverExistingWorkingDirectory).toBe(true);
    expect(requests[1]?.restore).toBeUndefined();
    expect(requests[1]?.initialUrl).toBeUndefined();
    for (const extra of [{ initialUrl: "https://example.test/" }, { restore: {} }]) {
      await expect(
        client.createSession({
          ...input,
          recoverExistingWorkingDirectory: true,
          ...extra,
        } as Parameters<BrowserControlClient["createSession"]>[0]),
      ).rejects.toBeInstanceOf(BrowserControlProtocolError);
    }
    expect(requests.length).toBe(2);
  } finally {
    await server.stop(true);
  }
});

test("keeps a create's tab inventory only when it validates for the same binding", async () => {
  const reference = { browserSessionId: randomUUID(), controllerGeneration: "synthetic-launch" };
  const target = browserTarget(reference.browserSessionId, reference.controllerGeneration);
  const foreign = browserTarget(randomUUID(), reference.controllerGeneration);
  let targets: unknown;
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      success({
        ...reference,
        observation: browserObservation(target),
        ...(targets === undefined ? {} : { targets }),
      }),
  });
  const placement = await localPlacement();
  const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
  const input = { ...reference, tokenGeneration: 1, controlToken, viewToken, headed: false };
  try {
    targets = [target];
    expect((await client.createSession(input)).targets).toEqual([target]);
    // An older controller sends none; a malformed or foreign inventory is
    // dropped without failing the browser that did launch.
    for (const value of [undefined, [{ id: "x" }], [target, foreign], "not-a-list"]) {
      targets = value;
      const created = await client.createSession(input);
      expect(created.observation?.target.id).toBe(target.id);
      expect(created).not.toHaveProperty("targets");
    }
  } finally {
    await server.stop(true);
  }
});

test("accepts a continued session that has no tab, and still rejects a malformed observation", async () => {
  const reference = { browserSessionId: randomUUID(), controllerGeneration: "synthetic-resume" };
  let observation: unknown = null;
  const searches: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      searches.push(new URL(request.url).searchParams.get("acceptsNoObservation") ?? "absent");
      return success({ ...reference, observation });
    },
  });
  const placement = await localPlacement();
  const client = new BrowserControlClient(placement.session, { adminToken, port: server.port });
  const input = { ...reference, tokenGeneration: 1, controlToken, viewToken, headed: true };
  try {
    expect((await client.createSession(input)).observation).toBeNull();
    // It tells the controller it can take that, so a controller can tell it
    // apart from a caller that predates such sessions.
    expect(searches).toEqual(["1"]);
    for (const value of [undefined, { target: { id: "x" } }]) {
      observation = value;
      await expect(client.createSession(input)).rejects.toThrow();
    }
  } finally {
    await server.stop(true);
  }
});

describe("agent-native controller transport", () => {
  type NativeCall = Parameters<
    NonNullable<BrowserControlPlacementSession["browserControlHttp"]>
  >[0];

  function nativeSession(
    port: () => number,
    behavior: (call: NativeCall, attempt: number) => "forward" | "absent" | "unsupported" | "throw",
  ) {
    const calls: NativeCall[] = [];
    const ensures: unknown[] = [];
    let execs = 0;
    const session: BrowserControlPlacementSession = {
      async exec() {
        execs += 1;
        throw new Error("the native transport must not start a process");
      },
      async execWithInput() {
        execs += 1;
        throw new Error("the native transport must not start a process");
      },
      async ensureBrowserControl(request) {
        ensures.push(request);
        return { port: port(), sidecarGeneration: `sidecar-${ensures.length}` };
      },
      async browserControlHttp(call) {
        calls.push(call);
        const action = behavior(call, calls.length);
        if (action === "unsupported") return { kind: "unsupported" };
        if (action === "absent") return { kind: "controller_absent" };
        if (action === "throw") throw new Error("synthetic transport loss");
        const response = await fetch(`http://127.0.0.1:${port()}${call.path}`, {
          method: call.method,
          headers: {
            authorization: `Bearer ${call.bearerToken}`,
            ...(call.body ? { "content-type": "application/json" } : {}),
          },
          ...(call.body ? { body: call.body } : {}),
        });
        const headers = new Map<string, string>();
        response.headers.forEach((value, name) => headers.set(name.toLowerCase(), value));
        return {
          kind: "response",
          status: response.status,
          headers,
          body: new Uint8Array(await response.arrayBuffer()),
        };
      },
    };
    return { session, calls, ensures, execs: () => execs };
  }

  const authority = () => ({ scopeId: randomUUID(), scopeGeneration: "connection-1" });

  test("sends JSON and image requests in-process, addressed by scope, without exec", async () => {
    const browserSessionId = randomUUID();
    const image = Uint8Array.of(0xff, 0xd8, 0xff, 0xd9);
    const metadata = {
      frameId: "frame-1",
      browserSessionId,
      controllerGeneration: "controller-1",
      targetId: "tab-1",
      targetGeneration: "target-1",
      documentGeneration: "document-1",
      sequence: 0,
      mediaType: "image/jpeg",
      width: 1,
      height: 1,
      deviceScaleFactor: 1,
      scrollX: 0,
      scrollY: 0,
      capturedAt: "2026-09-23T12:00:00.000Z",
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          return new Response(image.slice().buffer, {
            headers: {
              "content-type": "image/jpeg",
              "x-opengeni-browser-frame": Buffer.from(JSON.stringify(metadata)).toString(
                "base64url",
              ),
            },
          });
        }
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const native = nativeSession(
      () => server.port,
      () => "forward",
    );
    const scope = authority();
    try {
      const client = new BrowserControlClient(native.session, {
        adminToken,
        nativeAuthority: scope,
      });
      expect(await client.addAllowedOrigins(["https://example.test"])).toEqual([
        "https://example.test",
      ]);
      const browser = client.sessionClient({
        reference: { browserSessionId, controllerGeneration: "controller-1" },
        controlToken,
        viewToken,
      });
      expect((await browser.capture("tab-1")).data).toEqual(image);
      expect(native.execs()).toBe(0);
      expect(native.calls).toHaveLength(2);
      expect(native.calls[0]).toMatchObject({
        ...scope,
        method: "PUT",
        bearerToken: adminToken,
      });
      expect(JSON.parse(new TextDecoder().decode(native.calls[0]!.body))).toEqual({
        origins: ["https://example.test"],
      });
      expect(native.calls[1]).toMatchObject({ ...scope, method: "GET", bearerToken: viewToken });
      expect(native.calls[1]!.body).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });

  test("keeps the command transport when the runner does not serve it", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const placement = await localPlacement();
    let nativeCalls = 0;
    placement.session.ensureBrowserControl = async () => ({
      port: server.port,
      sidecarGeneration: "sidecar-1",
    });
    placement.session.browserControlHttp = async () => {
      nativeCalls += 1;
      return { kind: "unsupported" };
    };
    try {
      const client = new BrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: authority(),
      });
      expect(await client.addAllowedOrigins(["https://example.test"])).toEqual([
        "https://example.test",
      ]);
      expect(nativeCalls).toBe(1);
      expect(placement.commands.length).toBeGreaterThan(0);
    } finally {
      server.stop(true);
    }
  });

  test("an absent controller is ensured again and the undelivered request sent once more", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    const native = nativeSession(
      () => server.port,
      (_call, attempt) => (attempt === 1 ? "absent" : "forward"),
    );
    try {
      const client = new BrowserControlClient(native.session, {
        adminToken,
        nativeAuthority: authority(),
      });
      expect(await client.addAllowedOrigins(["https://example.test"])).toEqual([
        "https://example.test",
      ]);
      expect(native.calls).toHaveLength(2);
      expect(native.ensures).toHaveLength(1);

      const stillAbsent = nativeSession(
        () => server.port,
        () => "absent",
      );
      const absent = new BrowserControlClient(stillAbsent.session, {
        adminToken,
        nativeAuthority: authority(),
      });
      await expect(absent.addAllowedOrigins(["https://example.test"])).rejects.toBeInstanceOf(
        BrowserControlTransportError,
      );
      expect(stillAbsent.calls).toHaveLength(2);
      expect(stillAbsent.execs()).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("an uncertain transport loss retries reads once and never replays a mutation", async () => {
    const browserSessionId = randomUUID();
    const native = nativeSession(
      () => 1,
      () => "throw",
    );
    const client = new BrowserControlClient(native.session, {
      adminToken,
      nativeAuthority: authority(),
    });
    await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toBeInstanceOf(
      BrowserControlTransportError,
    );
    expect(native.calls).toHaveLength(1);
    const browser = client.sessionClient({
      reference: { browserSessionId, controllerGeneration: "controller-1" },
      controlToken,
      viewToken,
    });
    await expect(browser.listTargets()).rejects.toBeInstanceOf(BrowserControlTransportError);
    expect(native.calls).toHaveLength(3);
    expect(native.calls.slice(1).every((call) => call.method === "GET")).toBe(true);
    expect(native.execs()).toBe(0);
  });

  test("a request stopped while a send is in flight starts no controller and sends no retry", async () => {
    const native = nativeSession(
      () => 1,
      () => "absent",
    );
    const send = native.session.browserControlHttp!;
    let stopped = false;
    native.session.browserControlHttp = async (call) => {
      const outcome = await send(call);
      // The owner stops (its deadline passes) before the receipt arrives.
      stopped = true;
      return outcome;
    };
    const client = new BrowserControlClient(native.session, {
      adminToken,
      nativeAuthority: authority(),
      trackRequest: async (request) =>
        await request(() => {
          if (stopped) throw new Error("direct operation stopped");
        }),
    });
    await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
      "direct operation stopped",
    );
    // Before: the controller was started and the PUT sent again.
    expect(native.ensures).toHaveLength(0);
    expect(native.calls).toHaveLength(1);
  });

  test("provisioning runs as a tracked request: it keeps its owner busy and starts nothing once stopped", async () => {
    let releaseEnsure!: () => void;
    const ensureHeld = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    const native = nativeSession(
      () => 1,
      () => "forward",
    );
    const ensure = native.session.ensureBrowserControl!;
    native.session.ensureBrowserControl = async (request) => {
      await ensureHeld;
      return await ensure(request);
    };
    native.session.writeFile = async () => undefined as never;
    const budget = new DirectSandboxOperationBudget({ deadlineMs: 30, settleGraceMs: 10 });
    const caught = await budget
      .run(
        async () =>
          await provisionBrowserControlClient(native.session, {
            adminToken,
            nativeAuthority: authority(),
            trackRequest: budget.trackControllerRequest,
          }),
      )
      .catch((error: unknown) => error);
    expect(caught).toMatchObject({ reason: "deadline" });
    // Before: provisioning was not tracked, so a controller start still
    // running looked like an idle request and its holder was released.
    const unsettled = budget.unsettledOperation;
    expect(unsettled).not.toBeNull();
    releaseEnsure();
    await unsettled;
    budget.dispose();

    // Stopped before it starts: no controller start at all.
    const stopped = nativeSession(
      () => 1,
      () => "forward",
    );
    stopped.session.writeFile = async () => undefined as never;
    await expect(
      provisionBrowserControlClient(stopped.session, {
        adminToken,
        nativeAuthority: authority(),
        trackRequest: async (request) =>
          await request(() => {
            throw new Error("direct operation stopped");
          }),
      }),
    ).rejects.toThrow("direct operation stopped");
    expect(stopped.ensures).toHaveLength(0);
  });
});

test("inspects and adopts a preserved working copy with its exact authority, never replaying", async () => {
  const browserSessionId = randomUUID();
  const controllerGeneration = "synthetic-adoption";
  const operationId = randomUUID();
  const digest = "d".repeat(64);
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let refuse = false;
  const adoption = {
    operationId,
    browserSessionId,
    controllerGeneration,
    manifestDigest: digest,
    phase: "adopted",
    failureCode: null,
    retainedDirectories: [`${browserSessionId}.preserved-${operationId}`],
    createdAt: "2026-10-16T10:00:00.000Z",
    updatedAt: "2026-10-16T10:00:01.000Z",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({
        method: request.method,
        path,
        body: request.method === "POST" ? await request.json() : null,
      });
      if (path.endsWith("/working-copy/inspection")) {
        return success({
          browserSessionId,
          controllerGeneration,
          platformSupported: true,
          manifest: { digest, entries: 12, bytes: 4096, excluded: ["chrome-launch"] },
          currentProfile: { device: 1, inode: 2 },
          receipt: {
            operationId: randomUUID(),
            intent: "launch",
            state: "completed",
            recordedProfile: { device: 1, inode: 3 },
            restoreAuthorityDigest: "e".repeat(64),
            directoryLaunchAllowed: true,
            authorityMatches: true,
            adoption: null,
          },
          profileIdentityMatches: false,
          profileInUse: false,
          activeAdoption: null,
          refusal: null,
        });
      }
      if (path.endsWith("/working-copy/adoptions") && refuse) {
        return Response.json(
          {
            protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
            ok: false,
            error: {
              code: "resource_unavailable",
              message: "the copy changed after it was inspected",
              retryable: false,
              details: { reason: "digest_mismatch" },
            },
          },
          { status: 409 },
        );
      }
      if (path.endsWith("/working-copy/adoptions")) return success(adoption);
      if (path.endsWith("/revert"))
        return success({ inFlight: false, adoption: { ...adoption, phase: "reverted" } });
      return success({ inFlight: false, adoption: null });
    },
  });
  try {
    const client = hostFetchClient(server.port);
    const authority = {
      browserSessionId,
      controllerGeneration,
      tokenGeneration: 3,
      controlToken,
      viewToken,
    };
    const inspection = await client.inspectWorkingCopy(authority);
    expect(inspection).toEqual({
      browserSessionId,
      controllerGeneration,
      platformSupported: true,
      refusal: null,
      manifest: { digest, entries: 12, bytes: 4096, excluded: ["chrome-launch"] },
      profileIdentityMatches: false,
      profileInUse: false,
      receipt: expect.objectContaining({ launchedFromCheckpoint: true, adoption: null }),
      activeAdoption: null,
    });
    // Device and inode numbers stay inside the controller.
    expect(JSON.stringify(inspection)).not.toContain("inode");
    expect(requests[0]).toEqual({
      method: "POST",
      path: `/v1/browser-sessions/${browserSessionId}/working-copy/inspection`,
      body: { controllerGeneration, tokenGeneration: 3, controlToken, viewToken },
    });

    expect(
      await client.adoptWorkingCopy({ ...authority, operationId, manifestDigest: digest }),
    ).toEqual(adoption);
    expect(requests[1]!.body).toEqual({
      controllerGeneration,
      tokenGeneration: 3,
      controlToken,
      viewToken,
      operationId,
      manifestDigest: digest,
    });
    // A refusal keeps its typed reason; it is sent once and not retried.
    refuse = true;
    const before = requests.length;
    await expect(
      client.adoptWorkingCopy({ ...authority, operationId: randomUUID(), manifestDigest: digest }),
    ).rejects.toMatchObject({
      name: "BrowserControlRequestError",
      status: 409,
      error: { details: { reason: "digest_mismatch" } },
    });
    expect(requests.length - before).toBe(1);
    // Another operation's record is never accepted as this one.
    refuse = false;
    await expect(
      client.adoptWorkingCopy({ ...authority, operationId: randomUUID(), manifestDigest: digest }),
    ).rejects.toBeInstanceOf(BrowserControlProtocolError);

    expect(await client.workingCopyAdoption(authority, operationId)).toEqual({
      inFlight: false,
      adoption: null,
    });
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      path: `/v1/browser-sessions/${browserSessionId}/working-copy/adoptions/${operationId}`,
    });

    // A revert carries only the current authority, never a digest.
    expect(await client.revertWorkingCopyAdoption({ ...authority, operationId })).toEqual({
      inFlight: false,
      adoption: { ...adoption, phase: "reverted" },
    });
    expect(requests.at(-1)).toEqual({
      method: "POST",
      path: `/v1/browser-sessions/${browserSessionId}/working-copy/adoptions/${operationId}/revert`,
      body: { controllerGeneration, tokenGeneration: 3, controlToken, viewToken },
    });
  } finally {
    await server.stop(true);
  }
});

test("reads and reverts an adoption recorded by an earlier controller generation", async () => {
  const browserSessionId = randomUUID();
  const operationId = randomUUID();
  const current = "synthetic-adoption-restarted";
  const recorded = {
    operationId,
    browserSessionId,
    controllerGeneration: "synthetic-adoption-before-restart",
    manifestDigest: "d".repeat(64),
    phase: "receipt",
    failureCode: null,
    retainedDirectories: [],
    createdAt: "2026-10-16T10:00:00.000Z",
    updatedAt: "2026-10-16T10:00:01.000Z",
  };
  let served: Record<string, unknown> = recorded;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/revert")) {
        return success({ inFlight: false, adoption: { ...served, phase: "reverted" } });
      }
      if (path.endsWith("/working-copy/adoptions")) return success(served);
      if (path.endsWith("/working-copy/inspection")) {
        return success({
          browserSessionId,
          controllerGeneration: current,
          platformSupported: true,
          manifest: null,
          currentProfile: { device: 1, inode: 2 },
          receipt: null,
          profileIdentityMatches: true,
          profileInUse: false,
          activeAdoption: served,
          refusal: "adoption_unresolved",
        });
      }
      return success({ inFlight: false, adoption: served });
    },
  });
  try {
    const client = hostFetchClient(server.port);
    const authority = {
      browserSessionId,
      controllerGeneration: current,
      tokenGeneration: 4,
      controlToken,
      viewToken,
    };
    // Recovery after a restart reads the record as it was recorded.
    expect(await client.workingCopyAdoption(authority, operationId)).toEqual({
      inFlight: false,
      adoption: recorded,
    });
    expect((await client.inspectWorkingCopy(authority)).activeAdoption).toEqual(recorded);
    expect(await client.revertWorkingCopyAdoption({ ...authority, operationId })).toEqual({
      inFlight: false,
      adoption: { ...recorded, phase: "reverted" },
    });
    // A new adoption must still be this generation's own.
    await expect(
      client.adoptWorkingCopy({
        ...authority,
        operationId,
        manifestDigest: recorded.manifestDigest,
      }),
    ).rejects.toBeInstanceOf(BrowserControlProtocolError);
    // Another browser's or another operation's record is never accepted.
    served = { ...recorded, browserSessionId: randomUUID() };
    await expect(client.workingCopyAdoption(authority, operationId)).rejects.toBeInstanceOf(
      BrowserControlProtocolError,
    );
    await expect(
      client.revertWorkingCopyAdoption({ ...authority, operationId }),
    ).rejects.toBeInstanceOf(BrowserControlProtocolError);
    served = { ...recorded, operationId: randomUUID() };
    await expect(client.workingCopyAdoption(authority, operationId)).rejects.toBeInstanceOf(
      BrowserControlProtocolError,
    );
    served = { ...recorded, controllerGeneration: "not a generation" };
    await expect(client.workingCopyAdoption(authority, operationId)).rejects.toBeInstanceOf(
      BrowserControlProtocolError,
    );
  } finally {
    await server.stop(true);
  }
});

describe("action request deadlines", () => {
  type NativeCall = Parameters<
    NonNullable<BrowserControlPlacementSession["browserControlHttp"]>
  >[0];

  afterEach(() => {
    setSystemTime();
  });

  /** A runner whose controller takes `runMs` to answer; like the real runner,
   * it gives up once the request's own timeoutMs has passed. Time advances
   * through the system clock, so the test does not actually wait. */
  function slowController(
    runMs: number,
    respond: (call: NativeCall) => unknown,
    runnerMaxMs = Number.POSITIVE_INFINITY,
  ) {
    const calls: NativeCall[] = [];
    const session: BrowserControlPlacementSession = {
      async exec() {
        throw new Error("the native transport must not start a process");
      },
      async execWithInput() {
        throw new Error("the native transport must not start a process");
      },
      async ensureBrowserControl() {
        return { port: 9, sidecarGeneration: "sidecar-1" };
      },
      async browserControlHttp(call) {
        calls.push(call);
        const timeoutMs = Math.min(call.timeoutMs, runnerMaxMs);
        setSystemTime(new Date(Date.now() + Math.min(runMs, timeoutMs)));
        if (timeoutMs < runMs) throw new Error("browser controller request timed out");
        return {
          kind: "response",
          status: 200,
          headers: new Map([["content-type", "application/json"]]),
          body: new TextEncoder().encode(
            JSON.stringify({
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              ok: true,
              data: respond(call),
            }),
          ),
        };
      },
    };
    const client = new BrowserControlClient(session, {
      adminToken,
      nativeAuthority: { scopeId: randomUUID(), scopeGeneration: "connection-1" },
    });
    return { client, calls };
  }

  const reference = { browserSessionId: randomUUID(), controllerGeneration: "controller-1" };
  const uploadThenAsk = {
    type: "batch" as const,
    actions: [
      {
        type: "wait" as const,
        condition: "visible" as const,
        locator: { kind: "text" as const, text: "Uploaded" },
      },
      {
        type: "fill" as const,
        locator: { kind: "label" as const, text: "Message" },
        value: "Summarize it",
      },
      { type: "press" as const, key: "Enter" },
      {
        type: "wait" as const,
        condition: "visible" as const,
        locator: { kind: "text" as const, text: "Summary" },
        timeoutMs: 90_000,
      },
    ],
  };
  const command = () => ({
    protocolVersion: 1 as const,
    operationId: randomUUID(),
    ...reference,
    targetId: "target-1",
    expectedTargetGeneration: "target-1",
    expectedDocumentGeneration: "document-1",
    expectedFrameId: "frame-1",
    actor: { kind: "system" as const, subjectId: "test" },
    observationMode: "none" as const,
    action: uploadThenAsk,
  });
  const receipt = (call: NativeCall) => {
    const body = JSON.parse(new TextDecoder().decode(call.body)) as { operationId: string };
    return {
      protocolVersion: 1,
      operationId: body.operationId,
      ...reference,
      targetId: "target-1",
      state: "completed",
      dispatchedAt: "2026-08-10T12:00:00.000Z",
      settledAt: "2026-08-10T12:01:10.000Z",
      observation: null,
      error: null,
    };
  };

  test("a 70-second batch within its declared waits completes with its receipt", async () => {
    setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    const { client, calls } = slowController(70_000, receipt);
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const sent = command();
    const result = await browser.action(sent);
    expect(result).toMatchObject({ operationId: sent.operationId, state: "completed" });
    expect(calls).toHaveLength(1);
    // The request carried the batch's own deadline, not the 60-second default.
    expect(calls[0]!.timeoutMs).toBe(browserActionDeadlineMs(uploadThenAsk));
    expect(calls[0]!.timeoutMs).toBeGreaterThan(70_000);
  });

  test("a single action without waits keeps the one-minute request budget", async () => {
    const { client, calls } = slowController(1_000, receipt);
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    await browser.action({
      ...command(),
      action: { type: "press", key: "Enter" },
    });
    expect(calls[0]!.timeoutMs).toBe(60_000);
  });

  test("a known upload size sets the request deadline from its bytes", async () => {
    const { client, calls } = slowController(1_000, receipt);
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const uploadBytes = 256 * 1024 * 1024;
    const upload = {
      type: "upload" as const,
      locator: { kind: "label" as const, text: "Attachment" },
      workspaceFileIds: [randomUUID()],
    };
    await browser.action({ ...command(), action: upload }, {}, { uploadBytes });
    expect(calls[0]!.timeoutMs).toBe(browserActionDeadlineMs(upload, { uploadBytes }));
    // Shorter than the deadline for files of unknown size, so a stuck small
    // upload is reported well before the controller request maximum.
    expect(calls[0]!.timeoutMs).toBeLessThan(browserActionDeadlineMs(upload));
    expect(browserActionDeadlineMs(upload)).toBe(20 * 60_000);
  });

  test("a batch that outlives its deadline reports the deadline and is sent once", async () => {
    setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    const { client, calls } = slowController(10 * 60_000, receipt);
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const error = await browser.action(command()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserControlActionDeadlineError);
    expect(error).toMatchObject({
      surface: "browser",
      deadlineMs: browserActionDeadlineMs(uploadThenAsk),
      retryable: false,
    });
    expect((error as Error).cause).toBeInstanceOf(BrowserControlTransportError);
    expect(calls).toHaveLength(1);
  });

  test("an older runner's 15-minute clamp is reported as the deadline it reached", async () => {
    setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    const longBatch = {
      type: "batch" as const,
      actions: Array.from({ length: 10 }, () => ({
        type: "wait" as const,
        condition: "visible" as const,
        locator: { kind: "text" as const, text: "Done" },
        timeoutMs: 120_000,
      })),
    };
    expect(browserActionDeadlineMs(longBatch)).toBe(20 * 60_000);
    const { client, calls } = slowController(18 * 60_000, receipt, 15 * 60_000);
    const browser = client.sessionClient({ reference, controlToken, viewToken });
    const error = await browser
      .action({ ...command(), action: longBatch })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserControlActionDeadlineError);
    expect(error).toMatchObject({ deadlineMs: 15 * 60_000 });
    expect(calls).toHaveLength(1);
  });

  test("an early transport failure stays a transport failure", async () => {
    const session: BrowserControlPlacementSession = {
      async exec() {
        throw new Error("unused");
      },
      async execWithInput() {
        throw new Error("unused");
      },
      async ensureBrowserControl() {
        return { port: 9, sidecarGeneration: "sidecar-1" };
      },
      async browserControlHttp() {
        throw new Error("synthetic transport loss");
      },
    };
    const browser = new BrowserControlClient(session, {
      adminToken,
      nativeAuthority: { scopeId: randomUUID(), scopeGeneration: "connection-1" },
    }).sessionClient({ reference, controlToken, viewToken });
    const error = await browser.action(command()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserControlTransportError);
    expect(error).not.toBeInstanceOf(BrowserControlActionDeadlineError);
  });

  test("a computer batch carries its own deadline and reports it when exceeded", async () => {
    setSystemTime(new Date("2026-08-10T12:00:00.000Z"));
    const computerSessionId = randomUUID();
    const target = computerTarget(computerSessionId, "controller-1");
    const actions = Array.from({ length: 5 }, () => ({
      type: "semantic" as const,
      locator: { kind: "role" as const, role: "button", name: "Next" },
      action: "invoke" as const,
    }));
    const computerCommand = () => ({
      protocolVersion: 1 as const,
      operationId: randomUUID(),
      computerSessionId,
      controllerGeneration: "controller-1",
      targetId: target.id,
      expectedTargetGeneration: target.targetGeneration,
      expectedObservationId: "computer-observation-1",
      expectedFrameId: null,
      actor: { kind: "system" as const, subjectId: "test" },
      action: { type: "batch" as const, actions },
    });
    const respond = (call: NativeCall) =>
      computerReceipt(
        (JSON.parse(new TextDecoder().decode(call.body)) as { operationId: string }).operationId,
        computerObservation(target),
      );
    const fast = slowController(65_000, respond);
    const computer = fast.client.computerSessionClient({
      reference: { computerSessionId, controllerGeneration: "controller-1" },
      controlToken,
      viewToken,
    });
    expect((await computer.action(computerCommand())).state).toBe("completed");
    expect(fast.calls[0]!.timeoutMs).toBe(computerActionDeadlineMs({ type: "batch", actions }));

    const stuck = slowController(10 * 60_000, respond);
    const error = await stuck.client
      .computerSessionClient({
        reference: { computerSessionId, controllerGeneration: "controller-1" },
        controlToken,
        viewToken,
      })
      .action(computerCommand())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserControlActionDeadlineError);
    expect(error).toMatchObject({ surface: "computer" });
  });
});

describe("a long controller request inside an API-direct request", () => {
  test("tells its owner before it starts, so the owner's deadline covers it", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => failure(503, "unavailable", "controller unavailable"),
    });
    try {
      const longRequests: number[] = [];
      const client = new BrowserControlClient(
        {
          resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port!, tls: false }),
        },
        { adminToken, beforeLongRequest: (timeoutMs) => longRequests.push(timeoutMs) },
      );
      // An ordinary request keeps the default timeout and says nothing.
      await client.addAllowedOrigins(["https://example.test"]).catch(() => undefined);
      expect(longRequests).toEqual([]);
      // A state transfer has its own 20-minute limit.
      await client
        .captureState({
          browserSessionId: randomUUID(),
          controllerGeneration: "controller-1",
          operationId: randomUUID(),
          afterCapture: "restart",
          objectKey: `workspaces/${randomUUID()}/browser-state/state.ogbs`,
          dataKey: Buffer.alloc(32, 7),
          aad: Buffer.from("aad", "utf8"),
          upload: {
            url: "https://state.example.test/object?signature=private",
            requiredHeaders: { "content-type": BROWSER_STATE_ARTIFACT_CONTENT_TYPE },
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          },
        })
        .catch(() => undefined);
      expect(longRequests).toEqual([20 * 60_000]);
    } finally {
      server.stop(true);
    }
  });

  test("a client that provisions its own controller tells its owner too", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => failure(503, "unavailable", "controller unavailable"),
    });
    const placement = await localPlacement();
    placement.session.ensureBrowserControl = async () => ({
      port: server.port!,
      sidecarGeneration: "native-sidecar-1",
    });
    try {
      const longRequests: number[] = [];
      const { client } = await provisionBrowserControlClient(placement.session, {
        adminToken,
        nativeAuthority: {
          scopeId: `workspace:attached:${randomUUID()}`,
          scopeGeneration: "connection-1",
        },
        beforeLongRequest: (timeoutMs) => longRequests.push(timeoutMs),
      });
      await client
        .captureState({
          browserSessionId: randomUUID(),
          controllerGeneration: "controller-1",
          operationId: randomUUID(),
          afterCapture: "restart",
          objectKey: `workspaces/${randomUUID()}/browser-state/state.ogbs`,
          dataKey: Buffer.alloc(32, 7),
          aad: Buffer.from("aad", "utf8"),
          upload: {
            url: "https://state.example.test/object?signature=private",
            requiredHeaders: { "content-type": BROWSER_STATE_ARTIFACT_CONTENT_TYPE },
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
          },
        })
        .catch(() => undefined);
      expect(longRequests).toEqual([20 * 60_000]);
    } finally {
      server.stop(true);
    }
  });

  test("each controller request runs under its owner, which can refuse it", async () => {
    let served = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        served += 1;
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    try {
      let tracked = 0;
      let refuse = false;
      const client = new BrowserControlClient(
        {
          resolveExposedPort: async () => ({ host: "127.0.0.1", port: server.port!, tls: false }),
        },
        {
          adminToken,
          trackRequest: async (request) => {
            if (refuse) throw new Error("direct operation stopped");
            tracked += 1;
            return await request(() => undefined);
          },
        },
      );
      expect(await client.addAllowedOrigins(["https://example.test"])).toEqual([
        "https://example.test",
      ]);
      expect(tracked).toBe(1);
      expect(served).toBe(1);
      refuse = true;
      await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
        "direct operation stopped",
      );
      // A refused request never reaches the controller.
      expect(served).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("a request stopped while its endpoint lookup is pending sends nothing", async () => {
    let served = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        served += 1;
        const body = (await request.json()) as { origins: string[] };
        return success({ origins: body.origins });
      },
    });
    try {
      let stopped = false;
      const client = new BrowserControlClient(
        {
          resolveExposedPort: async () => {
            // The owner stops (its deadline passes) before the lookup resolves.
            await Bun.sleep(5);
            stopped = true;
            return { host: "127.0.0.1", port: server.port!, tls: false };
          },
        },
        {
          adminToken,
          trackRequest: async (request) =>
            await request(() => {
              if (stopped) throw new Error("direct operation stopped");
            }),
        },
      );
      await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
        "direct operation stopped",
      );
      // Before: the PUT reached the controller after the request had stopped.
      expect(served).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test("a request stopped during the curl fallback's setup starts no further writes", async () => {
    const writes: string[] = [];
    const commands: string[] = [];
    let stopped = false;
    const client = new BrowserControlClient(
      {
        async exec(args) {
          commands.push(args.cmd);
          if (args.cmd.includes("install -d")) {
            // The owner stops while the directory is being created.
            await Bun.sleep(5);
            stopped = true;
            return { exitCode: 0, output: "OPENGENI_BROWSER_CONTROL_CLIENT_OK" };
          }
          return { exitCode: 0, output: "" };
        },
        async writeFile(input) {
          writes.push(input.path);
          return undefined as never;
        },
      },
      {
        adminToken,
        trackRequest: async (request) =>
          await request(() => {
            if (stopped) throw new Error("direct operation stopped");
          }),
      },
    );
    await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
      "direct operation stopped",
    );
    // Before: the request body and the curl config were still written.
    expect(writes).toEqual([]);
    expect(commands.filter((cmd) => cmd.includes("curl --disable"))).toEqual([]);
  });

  test("a request stopped while the curl fallback reads its result starts no further reads", async () => {
    const commands: string[] = [];
    let stopped = false;
    const ok = { exitCode: 0, output: "OPENGENI_BROWSER_CONTROL_CLIENT_OK" };
    const client = new BrowserControlClient(
      {
        async exec(args) {
          if (stopped) commands.push(args.cmd);
          const marker = /OPENGENI_BROWSER_PRIVATE_SIZE_[0-9a-f-]+/.exec(args.cmd)?.[0];
          if (marker) {
            // The owner stops while the result's size is being read.
            await Bun.sleep(5);
            stopped = true;
            return { exitCode: 0, stdout: `${marker}1${marker}` };
          }
          return ok;
        },
        async writeFile() {
          return undefined as never;
        },
      },
      {
        adminToken,
        trackRequest: async (request) =>
          await request(() => {
            if (stopped) throw new Error("direct operation stopped");
          }),
      },
    );
    await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
      "direct operation stopped",
    );
    // Only the cleanup runs after the stop. Before: the chunk read went out.
    expect(commands.filter((cmd) => !cmd.startsWith("rm "))).toEqual([]);
  });

  test("a decoder that starts after its request stopped never gets the payload", async () => {
    const stdinWrites: string[] = [];
    let stopped = false;
    const client = new BrowserControlClient(
      {
        async exec(args) {
          if (args.cmd.includes("base64")) {
            // The decoder yields only after the owner stopped.
            await Bun.sleep(5);
            stopped = true;
            return { sessionId: 7 };
          }
          return { exitCode: 0, output: "OPENGENI_BROWSER_CONTROL_CLIENT_OK" };
        },
        async writeStdin(args) {
          expect(args.sessionId).toBe(7);
          stdinWrites.push(args.chars);
          return "";
        },
      },
      {
        adminToken,
        trackRequest: async (request) =>
          await request(() => {
            if (stopped) throw new Error("direct operation stopped");
          }),
      },
    );
    await expect(client.addAllowedOrigins(["https://example.test"])).rejects.toThrow(
      "direct operation stopped",
    );
    // Before: the payload was still streamed to the decoder. Now it only gets
    // filler of the same length, so its exact-byte read ends.
    expect(stdinWrites).toHaveLength(1);
    expect(stdinWrites[0]).toMatch(/^A+$/);
    expect(stdinWrites[0]!.length % 4).toBe(0);
  });
});

describe("the private file decoder in a real shell", () => {
  const shells = ["sh", "bash"].filter((shell) => Bun.which(shell) !== null);

  async function decoderDir(): Promise<string> {
    const dir = join(process.env.TMPDIR ?? "/tmp", `opengeni-decoder-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  for (const shell of shells) {
    test(`${shell}: a target whose name is near the 255-byte limit still decodes`, async () => {
      const dir = await decoderDir();
      try {
        // Before: staging appended a 41-byte suffix to this name, past the limit.
        const path = join(dir, "t".repeat(215));
        const payload = Buffer.from("secret-token\n").toString("base64");
        const child = Bun.spawn(
          [
            shell,
            "-c",
            privateFileDecoderCommand({
              path,
              encodedLength: payload.length,
              readLimitSeconds: 30,
            }),
          ],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        );
        child.stdin.write(payload);
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
        expect(await readFile(path, "utf8")).toBe("secret-token\n");
        expect(await readdir(dir)).toEqual(["t".repeat(215)]);
        child.stdin.end();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test(`${shell}: a neighbouring <path>.b64 file is never staged into or removed`, async () => {
      const dir = await decoderDir();
      try {
        const path = join(dir, "token");
        await writeFile(`${path}.b64`, "neighbouring private file");
        const payload = Buffer.from("secret-token\n").toString("base64");
        const child = Bun.spawn(
          [
            shell,
            "-c",
            privateFileDecoderCommand({
              path,
              encodedLength: payload.length,
              readLimitSeconds: 30,
            }),
          ],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        );
        child.stdin.write(payload);
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
        expect(await readFile(path, "utf8")).toBe("secret-token\n");
        // Before: the decoder staged into `<path>.b64`, then removed it.
        expect(await readFile(`${path}.b64`, "utf8")).toBe("neighbouring private file");
        expect((await readdir(dir)).sort()).toEqual(["token", "token.b64"]);
        child.stdin.end();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test(`${shell}: a full payload is decoded into the private file`, async () => {
      const dir = await decoderDir();
      try {
        const path = join(dir, "token");
        const payload = Buffer.from("secret-token\n").toString("base64");
        const child = Bun.spawn(
          [
            shell,
            "-c",
            privateFileDecoderCommand({
              path,
              encodedLength: payload.length,
              readLimitSeconds: 30,
            }),
          ],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        );
        child.stdin.write(payload);
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
        expect(await new Response(child.stdout).text()).toContain(
          "OPENGENI_BROWSER_CONTROL_CLIENT_OK",
        );
        expect(await readFile(path, "utf8")).toBe("secret-token\n");
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        // The staging directory is removed.
        expect(await readdir(dir)).toEqual(["token"]);
        child.stdin.end();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test(`${shell}: a decoder that never gets its input ends on its own`, async () => {
      const dir = await decoderDir();
      // An unusual length makes this decoder's reader findable by its argv.
      const encodedLength = 4 * 7919;
      try {
        const path = join(dir, "token");
        const child = Bun.spawn(
          [shell, "-c", privateFileDecoderCommand({ path, encodedLength, readLimitSeconds: 1 })],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        );
        // stdin stays open and nothing is written, as when the writer stopped
        // or its write failed.
        const exited = await Promise.race([
          child.exited,
          Bun.sleep(10_000).then(() => "still waiting" as const),
        ]);
        // Before: the reader waited on stdin until the box stopped.
        expect(exited).not.toBe("still waiting");
        expect(exited).not.toBe(0);
        expect(await new Response(child.stdout).text()).not.toContain(
          "OPENGENI_BROWSER_CONTROL_CLIENT_OK",
        );
        await Bun.sleep(1_500);
        const processes = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
        expect(processes).not.toContain(`count=${encodedLength}`);
        // Nothing is left: no target and no staging directory.
        expect(await readdir(dir)).toEqual([]);
        child.stdin.end();
        child.kill();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 20_000);
  }
});
