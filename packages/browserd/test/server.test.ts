import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserActionCommand, BrowserObservation, BrowserTarget } from "@opengeni/contracts";
import {
  InteractionDefiniteDriverError,
  InteractionControllerError,
  InteractionOutcomeUnknownDriverError,
} from "@opengeni/interaction";
import {
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  BrowserControlServer,
  CdpCommandTimeoutError,
  CdpTransportError,
  CdpSessionDetachedError,
  CdpProtocolError,
  CdpResponseRefusedError,
  BrowserSupervisor,
  ComputerSupervisor,
  LatestBrowserFrameSubscription,
  decodeBrowserFrameMessage,
  type BrowserImageFrame,
  type BrowserStateUploadAuthority,
  type BrowserSupervisorDriver,
  type BrowserSupervisorDriverContext,
  type BrowserSupervisorOptions,
  type ControllerFailureContext,
} from "../src";
import { decodeBrowserFrameMetadataHeader } from "./frame-metadata-header";

const adminToken = `admin.${"a".repeat(48)}`;
const controlToken = `control.${"c".repeat(48)}`;
const viewToken = `view.${"v".repeat(48)}`;
const rotatedControlToken = `control.${"d".repeat(48)}`;
const rotatedViewToken = `view.${"w".repeat(48)}`;
const grantedViewToken = `grant.${"g".repeat(48)}`;
const allowedOrigin = "https://app.opengeni.test";

describe("BrowserControlServer", () => {
  test("tells the supervisor whether a create's caller can take a session with no observation", async () => {
    await withServer(async ({ server, reference }) => {
      const supervisor = (server as unknown as { supervisor: BrowserSupervisor }).supervisor;
      const create = supervisor.createSession.bind(supervisor);
      const creations: unknown[] = [];
      supervisor.createSession = (async (options: never, creation?: unknown) => {
        creations.push(creation);
        return await create(options, creation as never);
      }) as typeof supervisor.createSession;
      for (const path of ["/v1/browser-sessions?acceptsNoObservation=1", "/v1/browser-sessions"]) {
        const created = await request(server, path, {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBeLessThan(300);
      }
      // An older caller, which sends no parameter, is told apart.
      expect(creations).toEqual([{ acceptsNoObservation: true }, { acceptsNoObservation: false }]);
    });
  });

  test("lists browsers left on disk and removes only the named ones it does not hold", async () => {
    await withServer(async ({ server, supervisor, reference }) => {
      const call = async (path: string, method: string, body?: unknown, token = adminToken) =>
        await request(server, `/v1/stored-browser-sessions${path}`, {
          method,
          token,
          ...(body ? { body } : {}),
        });
      const stored = async () =>
        ((await json(await call("", "GET"))).data.browserSessionIds as string[]).sort();
      expect((await call("", "GET", undefined, controlToken)).status).toBe(401);
      expect(await stored()).toEqual([]);

      const { rootDirectory } = supervisor as unknown as { rootDirectory: string };
      const [finished, continued] = [randomUUID(), randomUUID()].sort() as [string, string];
      for (const id of [finished, continued]) {
        await mkdir(join(rootDirectory, "sessions", id, "profile"), { recursive: true });
        await writeFile(join(rootDirectory, "sessions", id, "profile", "Cookies"), "kept");
      }
      await mkdir(join(rootDirectory, "set-aside", finished, "generation"), { recursive: true });
      // Not a browser session's directory: never listed or touched.
      await mkdir(join(rootDirectory, "sessions", "notes"), { recursive: true });
      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      expect(created.status).toBe(201);

      // The browser this controller runs is not listed, and stays when named.
      expect(await stored()).toEqual([finished, continued]);
      const removal = await call("/remove", "POST", {
        browserSessionIds: [finished, reference.browserSessionId],
      });
      expect((await json(removal)).data).toEqual({ removed: [finished] });
      expect((await readdir(join(rootDirectory, "sessions"))).sort()).toEqual(
        [continued, reference.browserSessionId, "notes"].sort(),
      );
      expect(await readdir(join(rootDirectory, "set-aside"))).toEqual([]);
      expect(await stored()).toEqual([continued]);
      for (const browserSessionIds of [[], ["../notes"], Array(17).fill(finished)])
        expect((await call("/remove", "POST", { browserSessionIds })).status).toBe(400);
    });
  });

  test("fences new controller work atomically and releases only the owning update", async () => {
    await withServer(async ({ server, reference }) => {
      const operationId = randomUUID();
      const update = async (method: string, id = operationId, token = adminToken) =>
        await request(server, "/v1/runtime/update", { method, token, body: { operationId: id } });
      for (const token of [controlToken, viewToken])
        expect((await update("POST", operationId, token)).status).toBe(401);
      const proof = await json(await update("POST"));
      expect(proof.data).toEqual({ idle: true, operationId });
      const create = async () =>
        await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
      expect((await create()).status).toBe(503);
      expect((await json(await update("POST", randomUUID()))).data).toMatchObject({
        idle: false,
        blockers: [{ kind: "controller_previous_update", count: 1 }],
      });
      expect((await update("DELETE", randomUUID())).status).toBe(409);
      expect((await create()).status).toBe(503);
      expect((await json(await update("DELETE"))).data).toMatchObject({
        operationId,
        released: true,
      });
      expect((await create()).status).toBe(201);
      expect((await json(await update("POST"))).data.idle).toBe(false);
      // A failed idle proof must not prevent accepted work from closing normally.
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/end`, {
            method: "POST",
            token: adminToken,
            body: { controllerGeneration: reference.controllerGeneration, removeState: false },
          })
        ).status,
      ).toBe(200);
      expect((await json(await update("POST"))).data.idle).toBe(true);
      await update("DELETE");
    });
  });

  test("a create still reading JSON blocks controller update admission", async () => {
    await withServer(async ({ server, reference }) => {
      let finishBody: (() => void) | undefined;
      let beginBody: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        beginBody = resolve;
      });
      const body = JSON.stringify(createBody(reference));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
          finishBody = () => {
            controller.enqueue(new TextEncoder().encode(body.slice(10)));
            controller.close();
          };
          beginBody!();
        },
      });
      const create = fetch(`${server.url}/v1/browser-sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
        body: stream,
      });
      try {
        await started;
        let queued = false;
        for (let attempt = 0; attempt < 20 && !queued; attempt += 1) {
          queued = !(await json(await request(server, "/v1/runtime", { token: adminToken }))).data
            .idle;
        }
        expect(queued).toBe(true);
        // The query shares the same real HTTP server: native in-flight requests
        // include bodies queued before the supervisor starts constructing a runtime.
        const operationId = randomUUID();
        const proof = await json(
          await request(server, "/v1/runtime/update", {
            method: "POST",
            token: adminToken,
            body: { operationId },
          }),
        );
        expect(proof.data.idle).toBe(false);
        expect(proof.data.blockers).toContainEqual({ kind: "controller_request", count: 1 });
      } finally {
        finishBody!();
      }
      expect((await create).status).toBe(201);
    });
  });

  test("keeps update idle proof private and includes open browser lifetimes", async () => {
    // `empty` additionally requires that no session exists at all; only then
    // may the parent agent stop this controller to reclaim its memory.
    await withServer(async ({ server, reference }) => {
      for (const token of [undefined, viewToken, controlToken]) {
        expect((await request(server, "/v1/runtime", token ? { token } : {})).status).toBe(401);
      }
      expect(
        (await request(server, "/v1/runtime", { token: adminToken, method: "POST" })).status,
      ).toBe(405);
      const idle = async () =>
        await json(await request(server, "/v1/runtime", { token: adminToken }));
      expect((await idle()).data).toEqual({ idle: true, empty: true });
      expect(
        (
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          })
        ).status,
      ).toBe(201);
      expect((await idle()).data).toEqual({ idle: false, empty: false });
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/end`, {
            method: "POST",
            token: adminToken,
            body: { controllerGeneration: reference.controllerGeneration, removeState: false },
          })
        ).status,
      ).toBe(200);
      expect((await idle()).data).toEqual({ idle: true, empty: true });
    });
  });

  test.each([
    {
      operation: "observe" as const,
      label: "observation",
      suffix: "/observation",
      code: "resource_unavailable",
      status: 503,
      error: new CdpProtocolError("Page.getFrameTree", -32_000, "synthetic debugger rejection"),
    },
    {
      operation: "observe" as const,
      label: "observation",
      suffix: "/observation",
      code: "resource_unavailable",
      status: 503,
      error: new CdpSessionDetachedError("Page.getFrameTree"),
    },
    {
      // The target state route is as read-only as an observation.
      operation: "targetState" as const,
      label: "observation",
      suffix: "/state",
      code: "resource_unavailable",
      status: 503,
      error: new CdpSessionDetachedError("Page.getFrameTree"),
    },
    {
      operation: "listTargets" as const,
      label: "target inventory",
      suffix: "",
      code: "timeout",
      status: 504,
      error: new CdpCommandTimeoutError("Target.getTargets"),
    },
    {
      operation: "observe" as const,
      label: "observation",
      suffix: "/observation",
      code: "timeout",
      status: 504,
      error: new CdpCommandTimeoutError("Accessibility.getFullAXTree"),
    },
    {
      operation: "listTargets" as const,
      label: "target inventory",
      suffix: "",
      code: "resource_unavailable",
      status: 503,
      error: new CdpTransportError("private transport endpoint"),
    },
    {
      operation: "observe" as const,
      label: "observation",
      suffix: "/observation",
      code: "resource_unavailable",
      status: 503,
      error: new CdpTransportError("private transport endpoint"),
    },
  ])(
    "classifies read-only browser $label $code without replay",
    async ({ operation, label, suffix, code, status, error }) => {
      let failing = false;
      let attempts = 0;
      await withServer(
        async ({ server, reference }) => {
          const created = await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          });
          expect(created.status).toBe(201);
          const path = `/v1/browser-sessions/${reference.browserSessionId}/targets${suffix ? `/target-${reference.browserSessionId}${suffix}` : ""}`;
          failing = true;
          const failed = await request(server, path, { token: viewToken });
          expect(failed.status).toBe(status);
          expect(((await failed.json()) as { error: unknown }).error).toEqual({
            code,
            message: `browser ${label} ${code === "timeout" ? "timed out" : "unavailable"}`,
            retryable: true,
          });
          expect(attempts).toBe(1);
          failing = false;
          expect((await request(server, path, { token: viewToken })).status).toBe(200);
        },
        {
          beforeDriverOperation(name) {
            if (failing && name === operation) {
              attempts++;
              throw error;
            }
          },
        },
      );
    },
  );

  test("classifies a page read whose tab debugging ended as a retryable observation failure", async () => {
    let failing = false;
    let attempts = 0;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const path = `/v1/browser-sessions/${reference.browserSessionId}/targets/target-${reference.browserSessionId}/dom-read`;
        const body = {
          kind: "count",
          selector: "button",
          expectedTargetGeneration: "target-1",
          expectedDocumentGeneration: "document-1",
          expectedFrameId: "frame-1",
        };
        failing = true;
        const failed = await request(server, path, { method: "POST", token: viewToken, body });
        expect(failed.status).toBe(503);
        expect(((await failed.json()) as { error: unknown }).error).toEqual({
          code: "resource_unavailable",
          message: "browser observation unavailable",
          retryable: true,
        });
        expect(attempts).toBe(1);
        failing = false;
        expect(
          (await request(server, path, { method: "POST", token: viewToken, body })).status,
        ).toBe(200);
      },
      {
        beforeDriverOperation(name) {
          if (failing && name === "readDom") {
            attempts++;
            throw new CdpSessionDetachedError("DOM.resolveNode");
          }
        },
      },
    );
  });

  test.each([
    { operation: "listTargets" as const, label: "target inventory", suffix: "" },
    { operation: "observe" as const, label: "observation", suffix: "/observation" },
    { operation: "targetState" as const, label: "observation", suffix: "/state" },
    { operation: "readDom" as const, label: "observation", suffix: "/dom-read" },
    { operation: "captureScreenshot" as const, label: "screenshot", suffix: "/screenshot" },
  ])(
    "tries an unclassified $operation failure once more, then reports it as retryable",
    async ({ operation, label, suffix }) => {
      let failures = 0;
      let attempts = 0;
      const reported: Array<{ error: unknown; context: ControllerFailureContext }> = [];
      await withServer(
        async ({ server, reference }) => {
          const created = await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          });
          expect(created.status).toBe(201);
          const path = `/v1/browser-sessions/${reference.browserSessionId}/targets${suffix ? `/target-${reference.browserSessionId}${suffix}` : ""}`;
          const read = () =>
            operation === "readDom"
              ? request(server, path, {
                  method: "POST",
                  token: viewToken,
                  body: {
                    kind: "count",
                    selector: "button",
                    expectedTargetGeneration: "target-1",
                    expectedDocumentGeneration: "document-1",
                    expectedFrameId: "frame-1",
                  },
                })
              : request(server, path, { token: viewToken });

          // A failure that is gone a moment later never reaches the caller.
          failures = 1;
          attempts = 0;
          const recovered = await read();
          expect(recovered.status).toBe(200);
          expect(attempts).toBe(2);
          expect(reported).toHaveLength(1);
          expect(reported[0]?.context).toEqual({
            method: operation === "readDom" ? "POST" : "GET",
            pathname: path,
            kind: "driver_failed",
          });
          expect(reported[0]?.error).toMatchObject({ message: "frames still changing" });

          // One that persists is retryable, not a final driver failure.
          failures = Number.POSITIVE_INFINITY;
          attempts = 0;
          reported.length = 0;
          const failed = await read();
          expect(failed.status).toBe(503);
          const body = (await failed.json()) as { error: unknown; diagnostic?: unknown };
          expect(body.error).toEqual({
            code: "resource_unavailable",
            message: `browser ${label} unavailable`,
            retryable: true,
          });
          // The driver's error class travels beside the error for the
          // caller's log, never inside it.
          expect(body.diagnostic).toMatchObject({ errorClass: "Error" });
          expect(attempts).toBe(2);
          expect(reported).toHaveLength(2);
        },
        {
          beforeDriverOperation(name) {
            if (name !== operation) return;
            attempts++;
            if (attempts <= failures) throw new Error("frames still changing");
          },
          onUnexpectedError: (error, context) => reported.push({ error, context }),
        },
      );
    },
  );

  test("never repeats a mutation whose failure is unclassified", async () => {
    let attempts = 0;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const failed = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets`,
          { method: "POST", token: controlToken, body: { url: "https://example.test" } },
        );
        expect(failed.status).toBe(500);
        expect(((await failed.json()) as { error: unknown }).error).toMatchObject({
          code: "driver_failed",
          retryable: false,
        });
        expect(attempts).toBe(1);
      },
      {
        beforeDriverOperation(name) {
          if (name === "openTarget") {
            attempts++;
            throw new Error("frames still changing");
          }
        },
      },
    );
  });

  test("gives a tab's notice only to a caller that asks for it, once", async () => {
    // A person's viewer, an auth check or an API client reading the tab first
    // leaves the notice for the agent, whose tools ask for it.
    const notices: string[] = [];
    await withServer(
      async ({ server, reference }) => {
        expect(
          (
            await request(server, "/v1/browser-sessions", {
              method: "POST",
              token: adminToken,
              body: createBody(reference),
            })
          ).status,
        ).toBe(201);
        const tab = `/v1/browser-sessions/${reference.browserSessionId}/targets/target-${reference.browserSessionId}`;
        const observed = async (path: string, init: Parameters<typeof request>[2]) => {
          const response = await request(server, path, init);
          expect(response.status).toBe(200);
          const body = await json(response);
          return (body.data.observation ?? body.data) as BrowserObservation;
        };
        const reloaded = "This tab's page reloaded.";

        // Readers that do not ask see no notice and leave it in place.
        notices.push(reloaded);
        expect((await observed(`${tab}/observation`, { token: viewToken })).notice).toBeUndefined();
        expect(
          (await observed(`${tab}/select`, { method: "POST", token: controlToken, body: {} }))
            .notice,
        ).toBeUndefined();
        const created = await observed(`${tab}/observation`, { token: viewToken });
        expect(
          (
            await observed(`/v1/browser-sessions/${reference.browserSessionId}/actions`, {
              method: "POST",
              token: controlToken,
              body: command(created),
            })
          ).notice,
        ).toBeUndefined();
        expect(notices).toEqual([reloaded]);
        // The agent's observation receives it, once.
        expect((await observed(`${tab}/observation?notices=1`, { token: viewToken })).notice).toBe(
          reloaded,
        );
        expect(
          (await observed(`${tab}/observation?notices=1`, { token: viewToken })).notice,
        ).toBeUndefined();

        // A tab selection and an action's receipt carry it the same way.
        notices.push(reloaded);
        expect(
          (
            await observed(`${tab}/select?notices=1`, {
              method: "POST",
              token: controlToken,
              body: {},
            })
          ).notice,
        ).toBe(reloaded);
        notices.push(reloaded);
        expect(
          (
            await observed(
              `/v1/browser-sessions/${reference.browserSessionId}/actions?receiptNotes=2&notices=1`,
              { method: "POST", token: controlToken, body: command(created) },
            )
          ).notice,
        ).toBe(reloaded);
        expect(notices).toEqual([]);
      },
      { reloadedTabNotices: notices },
    );
  });

  test("metadata-only opening keeps exact control authority and the default observation response", async () => {
    const calls: string[] = [];
    await withServer(
      async ({ server, reference }) => {
        await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        calls.length = 0;
        const path = `/v1/browser-sessions/${reference.browserSessionId}/targets/open-with-inventory`;
        for (const token of [undefined, viewToken]) {
          expect(
            (await request(server, path, { method: "POST", ...(token ? { token } : {}), body: {} }))
              .status,
          ).toBe(401);
        }
        expect(calls).toEqual([]);
        const response = await request(server, path, {
          method: "POST",
          token: controlToken,
          body: { url: "https://new.example.test/" },
        });
        expect(response.status).toBe(201);
        const inventory = (await json(response)).data;
        expect(inventory).toMatchObject({
          ...reference,
          targets: [{ url: "https://new.example.test/", selected: true }],
        });
        expect(inventory).not.toHaveProperty("observation");
        expect(calls).toEqual(["openTargetWithInventory"]);
        const defaultResponse = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets`,
          { method: "POST", token: controlToken, body: {} },
        );
        expect(defaultResponse.status).toBe(201);
        expect((await json(defaultResponse)).data).toHaveProperty("semantic");
      },
      {
        beforeDriverOperation: (name) => {
          calls.push(name);
        },
      },
    );
  });

  test("a website's failure reason goes beside the receipt or error, only to callers that ask", async () => {
    let failure: Error | null = null;
    await withServer(
      async ({ server, reference }) => {
        const created = (
          await json(
            await request(server, "/v1/browser-sessions", {
              method: "POST",
              token: adminToken,
              body: createBody(reference),
            }),
          )
        ).data.observation as BrowserObservation;
        const actions = `/v1/browser-sessions/${reference.browserSessionId}/actions`;
        const unknown = new InteractionOutcomeUnknownDriverError(
          "outcome_unknown",
          "browser action failed after it sent input (timeout: its server did not respond)",
        );
        unknown.failureReason = "destination_not_answered";
        failure = unknown;
        const act = async (query: string) =>
          await json(
            await request(server, `${actions}${query}`, {
              method: "POST",
              token: controlToken,
              body: { ...command(created), operationId: randomUUID() },
            }),
          );
        // Receipts are parsed strictly: a caller that did not ask never gets it.
        const plain = await act("?receiptTargets=1&receiptNotes=2");
        expect(plain.data.state).toBe("outcome_unknown");
        expect(plain.data).not.toHaveProperty("failureReason");
        const asked = await act("?receiptFailureReason=1");
        expect(asked.data.state).toBe("outcome_unknown");
        expect(asked.data.failureReason).toBe("destination_not_answered");
        // The error callers and models are shown is the same either way.
        expect(asked.data.error).toEqual(plain.data.error);

        // A refused tab open carries it beside the error, never inside it.
        const notAnswered = new InteractionDefiniteDriverError(
          "timeout",
          "browser could not load the requested URL: its server did not respond within 20 seconds",
          true,
        );
        notAnswered.failureReason = "destination_not_answered";
        failure = notAnswered;
        const refused = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets`,
          { method: "POST", token: controlToken, body: { url: "https://down.example.test/" } },
        );
        expect(refused.status).toBe(504);
        const body = (await refused.json()) as { error: unknown; failureReason?: unknown };
        expect(body.error).toEqual({
          code: "timeout",
          message: notAnswered.message,
          retryable: false,
        });
        expect(body.failureReason).toBe("destination_not_answered");

        // A typed failure without a reason adds nothing.
        failure = new InteractionDefiniteDriverError("resource_unavailable", "proxy failed", true);
        const ours = (await (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            method: "POST",
            token: controlToken,
            body: { url: "https://example.test/" },
          })
        ).json()) as Record<string, unknown>;
        expect(ours).not.toHaveProperty("failureReason");
      },
      {
        beforeDriverOperation: (name) => {
          if ((name === "dispatch" || name === "openTarget") && failure) throw failure;
        },
      },
    );
  });

  test("create returns the launch observation with the tab inventory", async () => {
    await withServer(async ({ server, reference }) => {
      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      expect(created.status).toBe(201);
      const data = (await json(created)).data as {
        observation: { target: { id: string } };
        targets: Array<{ id: string }>;
      };
      const listed = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/targets`,
        { token: viewToken },
      );
      expect(data.targets).toEqual((await json(listed)).data as unknown as Array<{ id: string }>);
      expect(data.targets.map((target) => target.id)).toContain(data.observation.target.id);
    });
  });

  test("passkey sync is control-only, bound to the session path and validated", async () => {
    await withServer(async ({ server, reference, supervisor }) => {
      expect(
        (
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          })
        ).status,
      ).toBe(201);
      const path = `/v1/browser-sessions/${reference.browserSessionId}/passkeys/sync`;
      const body = {
        protocolVersion: 1,
        ...reference,
        credentials: null,
        acknowledgeEventIds: [],
      };
      for (const token of [undefined, viewToken]) {
        expect(
          (await request(server, path, { method: "POST", ...(token ? { token } : {}), body }))
            .status,
        ).toBe(401);
      }
      expect((await request(server, path, { token: controlToken })).status).toBe(405);
      expect(
        (
          await request(server, path, {
            method: "POST",
            token: controlToken,
            body: { ...body, credentials: "all" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(server, path, {
            method: "POST",
            token: controlToken,
            body: { ...body, browserSessionId: randomUUID() },
          })
        ).status,
      ).toBe(409);
      const synced = await request(server, path, { method: "POST", token: controlToken, body });
      expect(synced.status).toBe(200);
      // The fake driver hosts no page authenticators; the manager still answers.
      expect((await json(synced)).data).toEqual({ ...reference, authenticators: 0, events: [] });
      const negotiated = await request(server, `${path}?backupFlags=1`, {
        method: "POST",
        token: controlToken,
        body,
      });
      expect((await json(negotiated)).data).toEqual({
        ...reference,
        authenticators: 0,
        events: [],
        supportsBackupFlags: true,
      });
      // An owner rides in the query; the manager answers that it stamps owners.
      const owner = randomUUID();
      const owned = await request(server, `${path}?backupFlags=1&owner=${owner}`, {
        method: "POST",
        token: controlToken,
        body,
      });
      expect((await json(owned)).data).toEqual({
        ...reference,
        authenticators: 0,
        events: [],
        supportsBackupFlags: true,
        supportsOwners: true,
      });
      expect(
        (
          await request(server, `${path}?owner=not-an-owner`, {
            method: "POST",
            token: controlToken,
            body,
          })
        ).status,
      ).toBe(400);
      // Only a caller that asks for the tag gets one: older ones parse strictly.
      const tagged = { ...body, credentials: [], credentialsTag: "set-1" };
      for (const [query, sent, answered] of [
        ["?backupFlags=1&credentialsTag=1", body, null],
        ["?backupFlags=1&credentialsTag=1", tagged, "set-1"],
        ["?credentialsTag=1", body, "set-1"],
        ["?backupFlags=1", body, undefined],
        ["", body, undefined],
      ] as const) {
        const response = await request(server, `${path}${query}`, {
          method: "POST",
          token: controlToken,
          body: sent,
        });
        const { data } = (await json(response)) as { data: Record<string, unknown> };
        expect(data["credentialsTag"]).toBe(answered);
        expect("credentialsTag" in data).toBe(answered !== undefined);
      }
      const credential = {
        rpId: "localhost",
        credentialId: "Y3JlZA==",
        userHandle: null,
        userName: null,
        userDisplayName: null,
        privateKey: "a2V5",
        signCount: 0,
      };
      const event = {
        type: "registered" as const,
        eventId: randomUUID(),
        occurredAt: new Date().toISOString(),
        targetId: "target-1",
        origin: "http://localhost",
        credential: { ...credential, backupEligibility: true, backupState: true },
      };
      supervisor.passkeySync = async () => ({ ...reference, authenticators: 1, events: [event] });
      const legacyRegistration = await request(server, path, {
        method: "POST",
        token: controlToken,
        body,
      });
      expect((await json(legacyRegistration)).data).toEqual({
        ...reference,
        authenticators: 1,
        events: [{ ...event, credential }],
      });
      const modernRegistration = await request(server, `${path}?backupFlags=1`, {
        method: "POST",
        token: controlToken,
        body,
      });
      expect((await json(modernRegistration)).data).toEqual({
        ...reference,
        authenticators: 1,
        events: [event],
        supportsBackupFlags: true,
      });
      expect(event.credential.backupEligibility).toBe(true);
    });
  });

  test("metadata-only opening never replays a mutation whose completion is unknown", async () => {
    let attempts = 0;
    await withServer(
      async ({ server, reference }) => {
        await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        const failed = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets/open-with-inventory`,
          { method: "POST", token: controlToken, body: { url: "https://new.example.test/" } },
        );
        expect(failed.status).toBe(500);
        expect(((await failed.json()) as { error: unknown }).error).toMatchObject({
          code: "driver_failed",
          retryable: false,
        });
        expect(attempts).toBe(1);
      },
      {
        beforeDriverOperation: (name) => {
          if (name === "openTargetWithInventory") {
            attempts++;
            throw new CdpCommandTimeoutError("Target.getTargets");
          }
        },
      },
    );
  });

  test("does not classify a CDP mutation timeout as retryable or redispatch it", async () => {
    let attempts = 0;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        const observation = (await json(created)).data.observation as BrowserObservation;
        const failed = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets`,
          {
            method: "POST",
            token: controlToken,
            body: { url: "https://example.test" },
          },
        );
        expect(failed.status).toBe(500);
        expect(((await failed.json()) as { error: unknown }).error).toMatchObject({
          code: "driver_failed",
          retryable: false,
        });
        expect(attempts).toBe(1);
        const action = command(observation);
        const receipt = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/actions`,
          {
            method: "POST",
            token: controlToken,
            body: action,
          },
        );
        expect(receipt.status).toBe(200);
        expect((await json(receipt)).data).toMatchObject({ state: "outcome_unknown" });
        const replay = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/actions`,
          {
            method: "POST",
            token: controlToken,
            body: action,
          },
        );
        expect((await json(replay)).data).toMatchObject({ state: "outcome_unknown" });
        expect(attempts).toBe(2);
      },
      {
        beforeDriverOperation(name) {
          if (name === "openTarget" || name === "dispatch") {
            attempts++;
            throw new CdpCommandTimeoutError("Page.navigate");
          }
        },
      },
    );
  });

  test("browser and computer actions run without the idle timeout, then restore it", async () => {
    const source = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
    for (const run of [
      "async () => await this.supervisor.action(command, observationNotices(url))",
      "async () => await supervisor.action(command)",
    ]) {
      const at = source.indexOf(run);
      expect(at).toBeGreaterThan(0);
      const lift = source.lastIndexOf("await withoutActionIdleTimeout(", at);
      expect(lift).toBeGreaterThan(source.lastIndexOf('segments[3] === "actions"', at));
    }
    expect(source).toContain("server.timeout(request, 0)");
    expect(source).toContain("server.timeout(request, BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS)");
    const state = await readFile(new URL("../src/server/state.ts", import.meta.url), "utf8");
    expect(state).toContain("idleTimeout: BROWSER_CONTROL_IDLE_TIMEOUT_SECONDS");
  });

  test.each([
    { code: "timeout" as const, status: 504 },
    { code: "resource_unavailable" as const, status: 503 },
  ])("preserves retryable screenshot $code with its failed stage", async ({ code, status }) => {
    const message = `browser screenshot ${code} during Page.captureScreenshot`;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const screenshot = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets/target-${reference.browserSessionId}/screenshot`,
          { token: viewToken },
        );
        expect(screenshot.status).toBe(status);
        const failure = (await screenshot.json()) as { error: unknown };
        expect(failure.error).toEqual({ code, message, retryable: true });
      },
      { screenshotError: new InteractionControllerError(code, message, true) },
    );
  });

  test("a screenshot too large to transfer says so and names a smaller capture", async () => {
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const screenshot = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets/target-${reference.browserSessionId}/screenshot`,
          { token: viewToken },
        );
        expect(screenshot.status).toBe(400);
        const failure = (await screenshot.json()) as { error: unknown };
        expect(failure.error).toEqual({
          code: "invalid_action",
          message:
            "the page's screenshot is too large to transfer; capture the viewport instead of the full page, or use JPEG",
          retryable: false,
        });
      },
      {
        screenshotError: new CdpResponseRefusedError(
          "Page.captureScreenshot",
          "too_large",
          40 * 1024 * 1024,
        ),
      },
    );
  });

  test("reports a tab close the driver cannot confirm as an unknown outcome", async () => {
    const message = "The browser profile's connection ended while closing this tab";
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const closed = await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/targets/target-${reference.browserSessionId}`,
          { method: "DELETE", token: controlToken },
        );
        expect(closed.status).toBe(409);
        const failure = (await closed.json()) as { error: unknown };
        expect(failure.error).toEqual({ code: "outcome_unknown", message, retryable: false });
      },
      { closeError: new InteractionOutcomeUnknownDriverError("outcome_unknown", message, false) },
    );
  });

  test("delivers the exact private network route only to the browser supervisor", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const route = proxyRoute();
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, { networkRoute: route }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.networkRoute).toEqual(route);
        expect(await created.text()).not.toContain("proxy-password");
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("preserves the exact managed browser engine at the controller boundary", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, {
            transport: { kind: "managed", engine: "lightpanda" },
          }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.transport).toEqual({ kind: "managed", engine: "lightpanda" });
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("delivers remote-provider authority only to the browser supervisor", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, {
            transport: {
              kind: "external_provider",
              providerId: "kernel",
              placementId: "default",
              authority: {
                apiKey: "kernel-private-key",
                endpoint: "https://kernel.example.test",
              },
              timeoutSeconds: 7_200,
              stealth: true,
            },
          }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.transport).toMatchObject({
          kind: "external_provider",
          providerId: "kernel",
          placementId: "default",
          authority: {
            apiKey: "kernel-private-key",
            endpoint: "https://kernel.example.test",
          },
          timeoutSeconds: 7_200,
          stealth: true,
        });
        expect(await created.text()).not.toContain("kernel-private-key");
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("delivers one provider-managed route beside private provider authority", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const route = managedRoute();
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, {
            transport: {
              kind: "external_provider",
              providerId: "kernel",
              placementId: "default",
              authority: { apiKey: "kernel-private-key" },
            },
            networkRoute: route,
          }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.networkRoute).toEqual(route);
        expect(await created.text()).not.toContain("kernel-private-key");
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("resolves a linked ComputerSession into the browser launch environment", async () => {
    const computerSessionId = randomUUID();
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, {
            headed: true,
            linkedComputer: {
              computerSessionId,
              controllerGeneration: "computer-controller-1",
            },
          }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.launchEnvironment).toMatchObject({
          DISPLAY: ":101",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/computer-bus",
        });
      },
      {
        linkedComputer: {
          computerSessionId,
          controllerGeneration: "computer-controller-1",
          environment: {
            DISPLAY: ":101",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/computer-bus",
          },
        },
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("binds attached Chrome to its exact ComputerSession without launching another desktop", async () => {
    const computerSessionId = randomUUID();
    let browserContext: BrowserSupervisorDriverContext | null = null;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference, {
            headed: true,
            transport: {
              kind: "attached_chrome",
              deviceId: randomUUID(),
              connectionGeneration: "chrome-generation:1",
              browserName: "Google Chrome",
              browserVersion: "151.0.7922.108",
            },
            linkedComputer: {
              computerSessionId,
              controllerGeneration: "computer-controller-1",
            },
          }),
        });
        expect(created.status).toBe(201);
        expect(browserContext?.launchEnvironment).toBeUndefined();
        expect(browserContext?.linkedComputer).toEqual({
          computerSessionId,
          controllerGeneration: "computer-controller-1",
        });
      },
      {
        linkedComputer: {
          computerSessionId,
          controllerGeneration: "computer-controller-1",
          environment: {
            DISPLAY: ":101",
          },
        },
        onBrowserContext: (context) => {
          browserContext = context;
        },
      },
    );
  });

  test("enforces admin/control/view authority, origin policy, and monotonic rotation", async () => {
    await withServer(async ({ server, reference }) => {
      expect(
        (
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            body: createBody(reference),
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
            origin: "https://evil.test",
          })
        ).status,
      ).toBe(403);
      const preflight = await fetch(`${server.url}/v1/browser-sessions`, {
        method: "OPTIONS",
        headers: {
          origin: allowedOrigin,
          "access-control-request-method": "POST",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(allowedOrigin);

      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        origin: allowedOrigin,
        body: createBody(reference),
      });
      expect(created.status).toBe(201);
      expect(created.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
      const createdBody = await json(created);
      const observation = createdBody.data.observation as BrowserObservation;

      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: viewToken,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/actions`, {
            method: "POST",
            token: viewToken,
            body: command(observation),
          })
        ).status,
      ).toBe(401);
      const acted = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/actions`,
        { method: "POST", token: controlToken, body: command(observation) },
      );
      expect(acted.status).toBe(200);
      const actedBody = await json(acted);
      expect(actedBody.data.state).toBe("completed");
      // Callers that did not ask for resolved targets or notes may parse
      // strictly.
      expect(actedBody.data).not.toHaveProperty("targets");
      expect(actedBody.data).not.toHaveProperty("notes");
      const traced = await json(
        await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/actions?receiptTargets=1`,
          { method: "POST", token: controlToken, body: command(observation) },
        ),
      );
      expect(traced.data.state).toBe("completed");
      expect(traced.data.targets).toEqual([
        {
          actionIndex: 0,
          ref: "e1",
          role: "button",
          name: "Close",
          container: { role: "dialog", name: "Edit item" },
        },
      ]);
      expect(traced.data).not.toHaveProperty("notes");
      const noted = await json(
        await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/actions?receiptTargets=1&receiptNotes=1`,
          { method: "POST", token: controlToken, body: command(observation) },
        ),
      );
      expect(noted.data.targets).toHaveLength(1);
      expect(noted.data.notes).toEqual([
        {
          actionIndex: 0,
          kind: "network_busy",
          message: "page loaded; its network was still busy after 30 s, so the wait ended there",
        },
      ]);
      // Each note kind goes only to callers whose receipt version knows it.
      const newer = await json(
        await request(
          server,
          `/v1/browser-sessions/${reference.browserSessionId}/actions?receiptNotes=2`,
          { method: "POST", token: controlToken, body: command(observation) },
        ),
      );
      expect((newer.data.notes as Array<{ kind: string }>).map((note) => note.kind)).toEqual([
        "network_busy",
        "observation_unavailable",
      ]);

      // Protected fill is gone; logins use ordinary fill actions.
      expect(
        (
          await request(
            server,
            `/v1/browser-sessions/${reference.browserSessionId}/protected-auth-fills`,
            { method: "POST", token: controlToken, body: {} },
          )
        ).status,
      ).toBe(404);

      const externalAuthPath = `/v1/browser-sessions/${reference.browserSessionId}/external-auth`;
      const externalAuthCommand = {
        browserSessionId: reference.browserSessionId,
        controllerGeneration: reference.controllerGeneration,
        operationId: randomUUID(),
        authRunId: randomUUID(),
        adapterId: "kernel",
        connectionId: "managed-auth-1",
        action: "start",
      };
      expect(
        (
          await request(server, externalAuthPath, {
            method: "POST",
            token: viewToken,
            body: externalAuthCommand,
          })
        ).status,
      ).toBe(401);
      const externalAuth = await request(server, externalAuthPath, {
        method: "POST",
        token: controlToken,
        body: externalAuthCommand,
      });
      expect(externalAuth.status).toBe(200);
      expect((await json(externalAuth)).data).toMatchObject({
        state: "needs_human",
        interactiveUrl: null,
      });

      const clipboard = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/clipboard`,
        { token: viewToken },
      );
      expect(clipboard.status).toBe(200);
      expect((await json(clipboard)).data).toEqual({
        browserSessionId: reference.browserSessionId,
        controllerGeneration: reference.controllerGeneration,
        revision: 0,
        text: "",
        source: "empty",
        sourceTargetId: null,
        updatedAt: null,
      });

      const screenshot = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/screenshot`,
        { token: viewToken },
      );
      expect(screenshot.status).toBe(200);
      expect(screenshot.headers.get("content-type")).toBe("image/png");
      expect(screenshot.headers.get("x-opengeni-browser-frame-note")).toBeNull();
      expect(
        decodeBrowserFrameMetadataHeader(screenshot.headers.get("x-opengeni-browser-frame")!),
      ).toMatchObject({
        browserSessionId: reference.browserSessionId,
        targetId: observation.target.id,
      });
      expect([...new Uint8Array(await screenshot.arrayBuffer())]).toEqual([...png()]);

      const conflicting = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference, {
          controlToken: rotatedControlToken,
          viewToken: rotatedViewToken,
        }),
      });
      expect(conflicting.status).toBe(409);
      const rotated = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference, {
          tokenGeneration: 2,
          controlToken: rotatedControlToken,
          viewToken: rotatedViewToken,
        }),
      });
      expect(rotated.status).toBe(200);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: viewToken,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: rotatedViewToken,
          })
        ).status,
      ).toBe(200);

      const malformedSetAside = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/end`,
        {
          method: "POST",
          token: adminToken,
          body: {
            controllerGeneration: reference.controllerGeneration,
            removeState: true,
            setAsideInterruptedLaunch: "yes",
          },
        },
      );
      expect(malformedSetAside.status).toBe(400);
      const ended = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/end`,
        {
          method: "POST",
          token: adminToken,
          body: {
            controllerGeneration: reference.controllerGeneration,
            removeState: true,
            // A resident browser ends normally; the flag only affects a
            // preserved interrupted launch.
            setAsideInterruptedLaunch: true,
          },
        },
      );
      expect(ended.status).toBe(200);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: rotatedViewToken,
          })
        ).status,
      ).toBe(401);
    });
  });

  test("stages workspace files through control authority without exposing signed URLs", async () => {
    const bytes = Buffer.from("private workspace bytes", "utf8");
    const fileServer = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    let browserContext: BrowserSupervisorDriverContext | null = null;
    try {
      await withServer(
        async ({ server, reference }) => {
          const created = await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          });
          expect(created.status).toBe(201);
          const observation = (await json(created)).data.observation as BrowserObservation;
          const operationId = randomUUID();
          const fileId = randomUUID();
          const authority = {
            operationId,
            files: [
              {
                fileId,
                safeFilename: "fixture.txt",
                sizeBytes: bytes.byteLength,
                sha256: createHash("sha256").update(bytes).digest("hex"),
                download: {
                  url: `${fileServer.url}/file?signature=private`,
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                },
              },
            ],
          };
          const path = `/v1/browser-sessions/${reference.browserSessionId}/operations/${operationId}/workspace-files`;
          expect(
            (
              await request(server, path, {
                method: "POST",
                token: viewToken,
                body: authority,
              })
            ).status,
          ).toBe(401);
          const staged = await request(server, path, {
            method: "POST",
            token: controlToken,
            body: authority,
          });
          expect(staged.status).toBe(200);
          const response = await staged.text();
          expect(response).not.toContain("signature");
          expect(JSON.parse(response).data).toMatchObject({
            operationId,
            fileIds: [fileId],
            replayed: false,
          });
          const resolved = await browserContext!.resolveWorkspaceFiles(operationId, [fileId]);
          expect(await readFile(resolved[0]!)).toEqual(bytes);
          const stale = await request(
            server,
            `/v1/browser-sessions/${reference.browserSessionId}/actions`,
            {
              method: "POST",
              token: controlToken,
              body: {
                ...command(observation),
                operationId,
                expectedTargetGeneration: "stale",
                action: {
                  type: "upload",
                  locator: { kind: "css", selector: "#file" },
                  workspaceFileIds: [fileId],
                },
              },
            },
          );
          expect((await json(stale)).data).toMatchObject({
            state: "failed",
            dispatchedAt: null,
            error: { code: "target_stale" },
          });
          expect(await browserContext!.resolveWorkspaceFiles(operationId, [fileId])).toEqual([]);
        },
        {
          onBrowserContext: (context) => {
            browserContext = context;
          },
        },
      );
    } finally {
      fileServer.stop(true);
    }
  });

  test("projects exact managed downloads through view authority without leaking placement paths", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    const uploadAuthorities: string[] = [];
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(created.status).toBe(201);
        const download = await browserContext!.downloadEvents!.begin({
          guid: "server-download-guid",
          targetId: null,
          suggestedFilename: "fixture.pdf",
        });
        await writeFile(join(browserContext!.downloadDirectory, "server-download-guid"), "pdf");
        await browserContext!.downloadEvents!.progress({
          guid: "server-download-guid",
          state: "completed",
          receivedBytes: 3,
          totalBytes: 3,
        });

        const path = `/v1/browser-sessions/${reference.browserSessionId}/downloads`;
        expect((await request(server, path)).status).toBe(401);
        const listed = await request(server, path, { token: viewToken });
        expect(listed.status).toBe(200);
        const listedText = await listed.text();
        expect(listedText).not.toContain(browserContext!.downloadDirectory);
        expect(JSON.parse(listedText).data.downloads).toEqual([
          expect.objectContaining({
            id: download.id,
            filename: "fixture.pdf",
            status: "completed",
            receivedBytes: 3,
          }),
        ]);

        const fetched = await request(server, `${path}/${download.id}`, { token: viewToken });
        expect(fetched.status).toBe(200);
        expect((await json(fetched)).data).toMatchObject({
          id: download.id,
          browserSessionId: reference.browserSessionId,
          status: "completed",
        });

        const operationId = randomUUID();
        const exportPath = `${path}/${download.id}/exports`;
        const exportRequest = {
          operationId,
          downloadId: download.id,
          upload: {
            url: "https://storage.test/file?signature=private-export",
            requiredHeaders: { "content-type": "application/octet-stream" },
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        };
        expect(
          (
            await request(server, exportPath, {
              method: "POST",
              token: viewToken,
              body: exportRequest,
            })
          ).status,
        ).toBe(401);
        const exported = await request(server, exportPath, {
          method: "POST",
          token: controlToken,
          body: exportRequest,
        });
        expect(exported.status).toBe(200);
        const exportText = await exported.text();
        expect(exportText).not.toContain("private-export");
        expect(JSON.parse(exportText).data).toMatchObject({
          operationId,
          downloadId: download.id,
          sizeBytes: 3,
          replayed: false,
        });
        expect(uploadAuthorities).toEqual([exportRequest.upload.url]);
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
        uploadDownload: async (path, authority, expected) => {
          expect(await readFile(path, "utf8")).toBe("pdf");
          expect(expected.sizeBytes).toBe(3);
          uploadAuthorities.push("url" in authority ? authority.url : "");
        },
      },
    );
  });

  test("a download upload outlives one request window and a later ask joins it", async () => {
    let browserContext: BrowserSupervisorDriverContext | null = null;
    let uploads = 0;
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    await withServer(
      async ({ server, reference }) => {
        try {
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          });
          const download = await browserContext!.downloadEvents!.begin({
            guid: "slow-download",
            targetId: null,
            suggestedFilename: "large.bin",
          });
          await writeFile(join(browserContext!.downloadDirectory, "slow-download"), "bytes");
          await browserContext!.downloadEvents!.progress({
            guid: "slow-download",
            state: "completed",
            receivedBytes: 5,
            totalBytes: 5,
          });
          const path = `/v1/browser-sessions/${reference.browserSessionId}/downloads/${download.id}/uploads`;
          const body = {
            operationId: randomUUID(),
            downloadId: download.id,
            waitMs: 10,
            upload: {
              url: "https://storage.test/large.bin?signature=first",
              requiredHeaders: {},
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          };
          expect(
            (await request(server, path, { method: "POST", token: viewToken, body })).status,
          ).toBe(401);
          // Lose a response after browserd has started the transfer. Aborting
          // this HTTP wait must not cancel the PUT or poison the operation.
          const deadline = new AbortController();
          const timedOut = request(server, path, {
            method: "POST",
            token: controlToken,
            body: { ...body, waitMs: 1_000 },
            signal: deadline.signal,
          }).then(
            () => null,
            (error: unknown) => error,
          );
          await started.promise;
          deadline.abort(new DOMException("Request timed out", "TimeoutError"));
          expect(await timedOut).toBeInstanceOf(Error);
          const first = await request(server, path, { method: "POST", token: controlToken, body });
          expect(first.status).toBe(200);
          expect((await json(first)).data).toEqual({
            operationId: body.operationId,
            downloadId: download.id,
            receipt: null,
          });
          expect(uploads).toBe(1);
          body.upload.url = "https://storage.test/large.bin?signature=renewed";
          const second = await request(server, path, { method: "POST", token: controlToken, body });
          expect((await json(second)).data.receipt).toBeNull();
          expect(uploads).toBe(1);
          release.resolve();
          body.waitMs = 1_000;
          const last = await request(server, path, { method: "POST", token: controlToken, body });
          expect((await json(last)).data.receipt).toMatchObject({
            operationId: body.operationId,
            downloadId: download.id,
            sizeBytes: 5,
          });
          expect(uploads).toBe(1);
        } finally {
          release.resolve();
        }
      },
      {
        onBrowserContext: (context) => {
          browserContext = context;
        },
        uploadDownload: async () => {
          uploads++;
          started.resolve();
          await release.promise;
        },
      },
    );
  });

  test("enrolls exact browser origins monotonically through admin authority", async () => {
    await withServer(
      async ({ server }) => {
        expect((await request(server, "/healthz", { origin: allowedOrigin })).status).toBe(403);
        const enrolled = await request(server, "/v1/origins", {
          method: "PUT",
          token: adminToken,
          body: { origins: [allowedOrigin, `${allowedOrigin}/`] },
        });
        expect(enrolled.status).toBe(200);
        expect((await json(enrolled)).data.origins).toEqual([allowedOrigin]);

        const health = await request(server, "/healthz", {
          origin: allowedOrigin,
        });
        expect(health.status).toBe(200);
        expect(health.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
        expect(
          (
            await request(server, "/v1/origins", {
              method: "PUT",
              token: adminToken,
              body: { origins: ["https://app.opengeni.test/path"] },
            })
          ).status,
        ).toBe(400);

        const capacity = await request(server, "/v1/origins", {
          method: "PUT",
          token: adminToken,
          body: {
            origins: Array.from({ length: 64 }, (_, index) => `https://origin-${index}.test`),
          },
        });
        expect(capacity.status).toBe(503);
        expect(
          (await json(await request(server, "/v1/origins", { token: adminToken }))).data.origins,
        ).toEqual([allowedOrigin]);
      },
      { allowedOrigins: [] },
    );
  });

  for (const supported of [false, true]) {
    test(`negotiates fenced typing from the active driver (${supported})`, async () => {
      await withServer(
        async ({ server, reference }) => {
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference),
          });
          const grantId = randomUUID();
          const body = {
            grantId,
            controllerGeneration: reference.controllerGeneration,
            token: grantedViewToken,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
          for (let attempt = 0; attempt < 2; attempt++) {
            const result = await json(
              await request(
                server,
                `/v1/browser-sessions/${reference.browserSessionId}/view-grants`,
                { method: "POST", token: adminToken, body },
              ),
            );
            expect(result.data.fencedInputBatches).toBe(supported ? true : undefined);
            expect(result.data.focusedInputObservations).toBe(supported ? true : undefined);
          }
        },
        { fencedInputBatches: supported, focusedInputObservations: supported },
      );
    });
  }

  test("uses bounded expiring grants for browser frame viewers", async () => {
    await withServer(async ({ server, reference }) => {
      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      const observation = (await json(created)).data.observation as BrowserObservation;
      const grantId = randomUUID();
      const expiresAt = new Date(Date.now() + 1_000).toISOString();
      const grantBody = {
        grantId,
        controllerGeneration: reference.controllerGeneration,
        token: grantedViewToken,
        expiresAt,
      };
      const granted = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/view-grants`,
        { method: "POST", token: adminToken, body: grantBody },
      );
      expect(granted.status).toBe(201);
      expect((await json(granted)).data).toEqual({ grantId, expiresAt });
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: grantedViewToken,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/actions`, {
            method: "POST",
            token: grantedViewToken,
            body: command(observation),
          })
        ).status,
      ).toBe(401);

      const websocket = new WebSocket(
        `${server.url.replace("http:", "ws:")}/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/frames`,
        [
          BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
          `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${grantedViewToken}`,
        ],
      );
      websocket.binaryType = "arraybuffer";
      await websocketMessage(websocket);
      expect((await websocketClosed(websocket)).code).toBe(1008);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: grantedViewToken,
          })
        ).status,
      ).toBe(401);

      const tooLong = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/view-grants`,
        {
          method: "POST",
          token: adminToken,
          body: {
            ...grantBody,
            grantId: randomUUID(),
            expiresAt: new Date(Date.now() + 11 * 60_000).toISOString(),
          },
        },
      );
      expect(tooLong.status).toBe(400);
    });
  });

  test("streams bounded binary frames and revokes an established viewer on rotation", async () => {
    await withServer(async ({ server, reference }) => {
      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      const observation = (await json(created)).data.observation as BrowserObservation;
      const websocket = new WebSocket(
        `${server.url.replace("http:", "ws:")}/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/frames`,
        [
          BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
          `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${viewToken}`,
        ],
      );
      websocket.binaryType = "arraybuffer";
      const message = await websocketMessage(websocket);
      expect(websocket.protocol).toBe(BROWSER_CONTROL_WEBSOCKET_PROTOCOL);
      expect(decodeBrowserFrameMessage(new Uint8Array(message))).toMatchObject({
        browserSessionId: reference.browserSessionId,
        targetId: observation.target.id,
        sequence: 1,
      });
      const closed = websocketClosed(websocket);
      expect(
        (
          await request(server, "/v1/browser-sessions", {
            method: "POST",
            token: adminToken,
            body: createBody(reference, {
              tokenGeneration: 2,
              controlToken: rotatedControlToken,
              viewToken: rotatedViewToken,
            }),
          })
        ).status,
      ).toBe(200);
      expect((await closed).code).toBe(1008);
      await server.stop();
      await expect(fetch(`${server.url}/healthz`)).rejects.toThrow();
    });
  });

  test("a failed frame producer closes the viewer socket with a terminal error", async () => {
    let subscription: LatestBrowserFrameSubscription | undefined;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        const observation = (await json(created)).data.observation as BrowserObservation;
        const websocket = new WebSocket(
          `${server.url.replace("http:", "ws:")}/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/frames`,
          [
            BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
            `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${viewToken}`,
          ],
        );
        websocket.binaryType = "arraybuffer";
        await websocketMessage(websocket);
        const closed = websocketClosed(websocket);
        subscription!.fail(new Error("browser target closed"));
        expect(await closed).toMatchObject({
          code: 1011,
          reason: "frame stream unavailable: browser target closed",
        });
      },
      {
        onFrameSubscription: (value) => {
          subscription = value;
        },
      },
    );
  });

  test("a frame socket is told its stream is open before its first frame", async () => {
    // A page busy when its view opens sends its first frame only once it
    // answers; a relaying agent is ready at this ping instead.
    let sendFirstFrame: (() => void) | undefined;
    await withServer(
      async ({ server, reference }) => {
        const created = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        const observation = (await json(created)).data.observation as BrowserObservation;
        const websocket = new WebSocket(
          `${server.url.replace("http:", "ws:")}/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/frames`,
          [
            BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
            `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${viewToken}`,
          ],
        );
        websocket.binaryType = "arraybuffer";
        let framesBeforePing = 0;
        websocket.addEventListener("message", () => {
          framesBeforePing += 1;
        });
        // Bun's WebSocket client reports pings as a "ping" event.
        const ping = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("no subscribed ping")), 2_000);
          websocket.addEventListener("ping" as "message", (event) => {
            clearTimeout(timer);
            resolve(Buffer.from((event as MessageEvent).data as ArrayBuffer).toString());
          });
        });
        expect(ping).toBe("opengeni.frames.subscribed");
        expect(framesBeforePing).toBe(0);
        const message = websocketMessage(websocket);
        sendFirstFrame!();
        expect(decodeBrowserFrameMessage(new Uint8Array(await message))).toMatchObject({
          browserSessionId: reference.browserSessionId,
          sequence: 1,
        });
        websocket.close(1000, "done");
        await websocketClosed(websocket);
      },
      {
        deferFirstFrame: (send) => {
          sendFirstFrame = send;
        },
      },
    );
  });

  test("a stale lifecycle request cannot disrupt the active session or its viewers", async () => {
    await withServer(async ({ server, reference }) => {
      const created = await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      const observation = (await json(created)).data.observation as BrowserObservation;
      const websocket = new WebSocket(
        `${server.url.replace("http:", "ws:")}/v1/browser-sessions/${reference.browserSessionId}/targets/${encodeURIComponent(observation.target.id)}/frames`,
        [
          BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
          `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${viewToken}`,
        ],
      );
      websocket.binaryType = "arraybuffer";
      await websocketMessage(websocket);

      const stale = await request(
        server,
        `/v1/browser-sessions/${reference.browserSessionId}/end`,
        {
          method: "POST",
          token: adminToken,
          body: { controllerGeneration: "controller-stale", removeState: true },
        },
      );
      expect(stale.status).toBe(409);
      expect(websocket.readyState).toBe(WebSocket.OPEN);
      expect(
        (
          await request(server, `/v1/browser-sessions/${reference.browserSessionId}/targets`, {
            token: viewToken,
          })
        ).status,
      ).toBe(200);
      websocket.close(1000, "done");
      await websocketClosed(websocket);
    });
  });

  test("a wait hold is admin-only, exact-generation and validated", async () => {
    await withServer(async ({ server, reference }) => {
      const path = `/v1/browser-sessions/${reference.browserSessionId}/wait-hold`;
      const until = new Date(Date.now() + 30 * 60_000).toISOString();
      const hold = async (token: string, body: unknown) =>
        await request(server, path, { method: "POST", token, body });
      // Nothing is running yet: the hold never launches a browser.
      const before = await hold(adminToken, {
        controllerGeneration: reference.controllerGeneration,
        until,
      });
      expect(before.status).toBe(200);
      expect((await json(before)).data).toEqual({ held: false });
      await request(server, "/v1/browser-sessions", {
        method: "POST",
        token: adminToken,
        body: createBody(reference),
      });
      expect(
        (await hold(controlToken, { controllerGeneration: reference.controllerGeneration, until }))
          .status,
      ).toBe(401);
      const held = await hold(adminToken, {
        controllerGeneration: reference.controllerGeneration,
        until,
      });
      expect((await json(held)).data).toEqual({ held: true });
      const stale = await hold(adminToken, { controllerGeneration: "controller-stale", until });
      expect((await json(stale)).data).toEqual({ held: false });
      // A hold only extends: an earlier time leaves it held.
      const earlier = await hold(adminToken, {
        controllerGeneration: reference.controllerGeneration,
        until: new Date().toISOString(),
      });
      expect((await json(earlier)).data).toEqual({ held: true });
      // Only the generation and the time are accepted.
      expect(
        (
          await hold(adminToken, {
            controllerGeneration: reference.controllerGeneration,
            until,
            endsWaitUntil: until,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await hold(adminToken, {
            controllerGeneration: reference.controllerGeneration,
            until: "tomorrow",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await hold(adminToken, {
            controllerGeneration: reference.controllerGeneration,
            until,
            extra: true,
          })
        ).status,
      ).toBe(400);
    });
  });

  test("keeps encrypted state capture behind exact admin authority and replays its receipt", async () => {
    let uploads = 0;
    await withServer(
      async ({ server, reference }) => {
        expect(
          (
            await request(server, "/v1/browser-sessions", {
              method: "POST",
              token: adminToken,
              body: createBody(reference),
            })
          ).status,
        ).toBe(201);
        const path = `/v1/browser-sessions/${reference.browserSessionId}/state-captures`;
        const body = stateCaptureBody(reference);
        expect((await request(server, path, { method: "POST", body })).status).toBe(401);
        expect(
          (
            await request(server, path, {
              method: "POST",
              token: adminToken,
              body: { ...body, dataKeyBase64: "not-base64" },
            })
          ).status,
        ).toBe(400);

        const captured = await request(server, path, {
          method: "POST",
          token: adminToken,
          body,
        });
        expect(captured.status).toBe(200);
        const first = await json(captured);
        expect(first.data).toMatchObject({
          operationId: body.operationId,
          browserSessionId: reference.browserSessionId,
          controllerGeneration: reference.controllerGeneration,
          objectKey: body.objectKey,
        });
        const serialized = JSON.stringify(first);
        expect(serialized).not.toContain(body.dataKeyBase64);
        expect(serialized).not.toContain(body.upload.url);
        expect(uploads).toBe(1);

        const replayed = await request(server, path, {
          method: "POST",
          token: adminToken,
          body,
        });
        expect(replayed.status).toBe(200);
        expect(await json(replayed)).toEqual(first);
        expect(uploads).toBe(1);
      },
      {
        uploadArtifact: async () => {
          uploads += 1;
        },
      },
    );
  });

  test("rejects malformed bodies without reflecting private driver failures", async () => {
    const unexpected: Array<{
      error: unknown;
      context: ControllerFailureContext;
    }> = [];
    await withServer(
      async ({ server, reference }) => {
        const invalidUtf8 = await fetch(`${server.url}/v1/browser-sessions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${adminToken}`,
            "content-type": "application/json",
          },
          body: Uint8Array.of(0xff).slice().buffer,
        });
        expect(invalidUtf8.status).toBe(400);
        const failed = await request(server, "/v1/browser-sessions", {
          method: "POST",
          token: adminToken,
          body: createBody(reference),
        });
        expect(failed.status).toBe(500);
        const body = await json(failed);
        expect(JSON.stringify(body)).not.toContain("private-driver-detail");
        // Operators learn which class failed where, beside the unchanged error.
        expect(body).toMatchObject({
          error: { code: "driver_failed", message: "interaction controller request failed" },
          diagnostic: { errorClass: "Error" },
        });
        expect(Object.keys((body as unknown as { error: object }).error).sort()).toEqual([
          "code",
          "message",
          "retryable",
        ]);
        expect(unexpected).toHaveLength(1);
        expect(unexpected[0]?.context).toEqual({
          method: "POST",
          pathname: "/v1/browser-sessions",
          kind: "unexpected",
        });
        expect(unexpected[0]?.error).toMatchObject({ message: "private-driver-detail" });
      },
      {
        failStart: true,
        onUnexpectedError: (error, context) => unexpected.push({ error, context }),
      },
    );
  });
});

async function withServer(
  callback: (fixture: {
    server: BrowserControlServer;
    supervisor: BrowserSupervisor;
    reference: { browserSessionId: string; controllerGeneration: string };
  }) => Promise<void>,
  options: {
    fencedInputBatches?: boolean;
    focusedInputObservations?: boolean;
    failStart?: boolean;
    screenshotError?: Error;
    closeError?: Error;
    onFrameSubscription?: (subscription: LatestBrowserFrameSubscription) => void;
    /** Holds a subscription's first frame until the test sends it. */
    deferFirstFrame?: (send: () => void) => void;
    beforeDriverOperation?: (
      operation:
        | "listTargets"
        | "observe"
        | "targetState"
        | "readDom"
        | "openTarget"
        | "openTargetWithInventory"
        | "dispatch"
        | "captureScreenshot",
    ) => void;
    allowedOrigins?: readonly string[];
    uploadArtifact?: (path: string, authority: BrowserStateUploadAuthority) => Promise<void>;
    uploadDownload?: BrowserSupervisorOptions["uploadDownload"];
    linkedComputer?: {
      computerSessionId: string;
      controllerGeneration: string;
      environment: NodeJS.ProcessEnv;
    };
    onBrowserContext?: (context: BrowserSupervisorDriverContext) => void;
    onUnexpectedError?: (error: unknown, context: ControllerFailureContext) => void;
    /** Notices the driver gives, each once, for its tab. */
    reloadedTabNotices?: string[];
  } = {},
): Promise<void> {
  const directory = await mkdtemp("/tmp/ogb-server-");
  const supervisor = await BrowserSupervisor.open({
    rootDirectory: join(directory, "state"),
    createDriver: async (context) => {
      options.onBrowserContext?.(context);
      return fakeDriver(context, options);
    },
    ...(options.uploadArtifact ? { uploadArtifact: options.uploadArtifact } : {}),
    ...(options.uploadDownload ? { uploadDownload: options.uploadDownload } : {}),
  });
  // Opening starts sweeps for browsers an earlier controller left behind, and
  // the controller does not report itself empty until they finish. Join them
  // so every test starts from a controller that holds nothing, however slow
  // the machine running it.
  await supervisor.releaseDetachedBrowsers();
  await supervisor.releaseAttachedLeftovers();
  const computerSupervisor = options.linkedComputer
    ? ({
        launchEnvironment(reference: { computerSessionId: string; controllerGeneration: string }) {
          if (
            reference.computerSessionId !== options.linkedComputer!.computerSessionId ||
            reference.controllerGeneration !== options.linkedComputer!.controllerGeneration
          ) {
            throw new Error("stale ComputerSession fixture reference");
          }
          return { ...options.linkedComputer!.environment };
        },
        async close() {},
      } as unknown as ComputerSupervisor)
    : undefined;
  const server = BrowserControlServer.start({
    supervisor,
    ...(computerSupervisor ? { computerSupervisor } : {}),
    adminToken,
    port: 0,
    allowedOrigins: options.allowedOrigins ?? [allowedOrigin],
    ...(options.onUnexpectedError ? { onUnexpectedError: options.onUnexpectedError } : {}),
  });
  try {
    await callback({
      server,
      supervisor,
      reference: {
        browserSessionId: randomUUID(),
        controllerGeneration: "controller-1",
      },
    });
  } finally {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

function fakeDriver(
  context: BrowserSupervisorDriverContext,
  options: {
    fencedInputBatches?: boolean;
    focusedInputObservations?: boolean;
    failStart?: boolean;
    screenshotError?: Error;
    closeError?: Error;
    onFrameSubscription?: (subscription: LatestBrowserFrameSubscription) => void;
    /** Holds a subscription's first frame until the test sends it. */
    deferFirstFrame?: (send: () => void) => void;
    beforeDriverOperation?: (
      operation:
        | "listTargets"
        | "observe"
        | "targetState"
        | "readDom"
        | "openTarget"
        | "openTargetWithInventory"
        | "dispatch"
        | "captureScreenshot",
    ) => void;
    reloadedTabNotices?: string[];
  },
): BrowserSupervisorDriver {
  const target: BrowserTarget = {
    id: `target-${context.browserSessionId}`,
    browserSessionId: context.browserSessionId,
    controllerGeneration: context.controllerGeneration,
    targetGeneration: "target-1",
    documentGeneration: "document-1",
    kind: "page",
    title: "Fixture",
    url: "about:blank",
    selected: true,
    attached: true,
    createdAt: "2026-08-09T12:00:00.000Z",
  };
  const observation = (): BrowserObservation => ({
    protocolVersion: 1,
    observationId: randomUUID(),
    browserSessionId: context.browserSessionId,
    target: { ...target },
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
  });
  return {
    fencedInputBatches: options.fencedInputBatches === true,
    focusedInputObservations: options.focusedInputObservations === true,
    async start(url) {
      if (options.failStart) throw new Error("private-driver-detail");
      target.url = url ?? "about:blank";
      return observation();
    },
    async target(targetId) {
      return targetId === target.id ? { ...target } : null;
    },
    async listTargets() {
      options.beforeDriverOperation?.("listTargets");
      return [{ ...target }];
    },
    async openTarget(url) {
      options.beforeDriverOperation?.("openTarget");
      target.url = url ?? "about:blank";
      return observation();
    },
    async openTargetWithInventory(url) {
      options.beforeDriverOperation?.("openTargetWithInventory");
      target.url = url ?? "about:blank";
      return [{ ...target }];
    },
    async selectTarget() {
      return observation();
    },
    takeReloadedTabNotice(tabId) {
      return tabId === target.id ? (options.reloadedTabNotices?.shift() ?? null) : null;
    },
    async closeTarget() {
      if (options.closeError) throw options.closeError;
      return [];
    },
    async observe() {
      options.beforeDriverOperation?.("observe");
      return observation();
    },
    async targetState() {
      options.beforeDriverOperation?.("targetState");
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration,
        frameId: "frame-1",
      };
    },
    async readDom(_targetId, domRequest) {
      options.beforeDriverOperation?.("readDom");
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration,
        frameId: "frame-1",
        kind: domRequest.kind,
        count: domRequest.kind === "element" ? 1 : 0,
        truncated: false,
      };
    },
    async dispatch(_command, trace) {
      options.beforeDriverOperation?.("dispatch");
      trace?.record({
        actionIndex: 0,
        ref: "e1",
        role: "button",
        name: "Close",
        container: { role: "dialog", name: "Edit item" },
      });
      trace?.record({
        actionIndex: 0,
        kind: "network_busy",
        message: "page loaded; its network was still busy after 30 s, so the wait ended there",
      });
      trace?.record({
        actionIndex: 0,
        kind: "observation_unavailable",
        message: "the action completed, but the page could not be read after it",
      });
      return observation();
    },
    async externalAuth() {
      return {
        state: "needs_human",
        externalAction: {
          kind: "human",
          label: "Complete sign-in securely",
          expiresAt: null,
        },
        interactiveUrl: null,
        failureCode: null,
        profileLoaded: false,
      };
    },
    async captureScreenshot() {
      options.beforeDriverOperation?.("captureScreenshot");
      if (options.screenshotError) throw options.screenshotError;
      return frame(context, target);
    },
    async subscribeFrames() {
      const subscription = new LatestBrowserFrameSubscription(async () => undefined);
      options.onFrameSubscription?.(subscription);
      const send = () => subscription.push(frame(context, target));
      if (options.deferFirstFrame) options.deferFirstFrame(send);
      else queueMicrotask(send);
      return subscription;
    },
    async debug() {
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        entries: [],
        cursor: 0,
        truncated: false,
      };
    },
    readClipboard() {
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        revision: 0,
        text: "",
        source: "empty",
        sourceTargetId: null,
        updatedAt: null,
      };
    },
    async runtimeSnapshot() {
      return {
        engine: "chromium" as const,
        engineVersion: "140.0.0.0",
        tabs: [{ url: target.url, selected: target.selected }],
      };
    },
    async close() {},
  };
}

function frame(context: BrowserSupervisorDriverContext, target: BrowserTarget): BrowserImageFrame {
  // A Buffer subarray retains a larger backing ArrayBuffer. The HTTP response
  // must serve this exact view, without the sentinel bytes on either side.
  const fixture = png();
  const backing = Buffer.alloc(fixture.length + 16, 0x7f);
  Buffer.from(fixture).copy(backing, 8);
  return {
    frameId: "image-1",
    browserSessionId: context.browserSessionId,
    controllerGeneration: context.controllerGeneration,
    targetId: target.id,
    targetGeneration: target.targetGeneration,
    documentGeneration: target.documentGeneration!,
    sequence: 1,
    mediaType: "image/png",
    width: 3,
    height: 2,
    deviceScaleFactor: 1,
    scrollX: 0,
    scrollY: 0,
    data: backing.subarray(8, 8 + fixture.length),
    capturedAt: "2026-08-09T12:00:00.000Z",
  };
}

function png(): Uint8Array {
  return Uint8Array.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 3, 0, 0, 0, 2,
  ]);
}

function createBody(
  reference: { browserSessionId: string; controllerGeneration: string },
  overrides: Partial<{
    tokenGeneration: number;
    controlToken: string;
    viewToken: string;
    headed: boolean;
    linkedComputer: { computerSessionId: string; controllerGeneration: string };
    networkRoute: ReturnType<typeof proxyRoute> | ReturnType<typeof managedRoute>;
    transport:
      | { kind: "managed"; engine: "chromium" | "lightpanda" }
      | {
          kind: "attached_chrome";
          deviceId: string;
          connectionGeneration: string;
          browserName: string;
          browserVersion: string;
        }
      | {
          kind: "external_provider";
          providerId: "browserbase" | "kernel";
          placementId: string;
          authority: { apiKey: string; endpoint?: string };
          timeoutSeconds?: number;
          stealth?: boolean;
        };
  }> = {},
) {
  return {
    ...reference,
    tokenGeneration: 1,
    controlToken,
    viewToken,
    headed: false,
    ...overrides,
  };
}

function proxyRoute() {
  return {
    routeId: "22222222-2222-4222-8222-222222222222",
    routeVersion: 1,
    authorityDigest: `ogr.${"a".repeat(43)}`,
    kind: "proxy" as const,
    consistency: {
      dns: "proxy" as const,
      expectedPublicIp: null,
      expectedRegion: null,
      locale: "en-US",
      timezone: "Europe/Oslo",
      geolocation: { latitude: 59.9139, longitude: 10.7522, accuracyMeters: 25 },
      webRtc: "disable_non_proxied_udp" as const,
      stability: "session" as const,
    },
    proxyUrl: "http://proxy-user:proxy-password@proxy.test:8443/",
  };
}

function managedRoute() {
  return {
    routeId: "33333333-3333-4333-8333-333333333333",
    routeVersion: 2,
    authorityDigest: `ogr.${"m".repeat(43)}`,
    kind: "managed" as const,
    consistency: {
      dns: "provider" as const,
      expectedPublicIp: null,
      expectedRegion: "NO",
      locale: "nb-NO",
      timezone: "Europe/Oslo",
      geolocation: { latitude: 59.9139, longitude: 10.7522, accuracyMeters: 25 },
      webRtc: "disable_non_proxied_udp" as const,
      stability: "session" as const,
    },
    providerRoute: {
      providerId: "kernel" as const,
      routeId: "kernel-proxy-7",
      egressClass: "isp" as const,
      region: "NO",
    },
  };
}

function stateCaptureBody(reference: { browserSessionId: string; controllerGeneration: string }) {
  const operationId = "22222222-2222-4222-8222-222222222222";
  return {
    operationId,
    controllerGeneration: reference.controllerGeneration,
    objectKey: `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/publications/${operationId}/chromium-profile.ogbs`,
    afterCapture: "restart",
    dataKeyBase64: Buffer.alloc(32, 9).toString("base64"),
    aadBase64: Buffer.from("workspace:object", "utf8").toString("base64"),
    upload: {
      url: "https://storage.test/upload?signature=fixture",
      requiredHeaders: { "content-type": BROWSER_STATE_ARTIFACT_CONTENT_TYPE },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  };
}

function command(observation: BrowserObservation): BrowserActionCommand {
  return {
    protocolVersion: 1,
    operationId: randomUUID(),
    browserSessionId: observation.browserSessionId,
    controllerGeneration: observation.target.controllerGeneration,
    targetId: observation.target.id,
    expectedTargetGeneration: observation.target.targetGeneration,
    expectedDocumentGeneration: observation.target.documentGeneration,
    expectedFrameId: observation.frameId!,
    actor: { kind: "system", subjectId: "server-test" },
    action: { type: "click", locator: { kind: "ref", ref: "e1" } },
  };
}

async function request(
  server: BrowserControlServer,
  path: string,
  options: {
    method?: string;
    token?: string;
    origin?: string;
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.origin) headers.origin = options.origin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return await fetch(`${server.url}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function json(response: Response): Promise<{ data: Record<string, unknown> }> {
  return (await response.json()) as { data: Record<string, unknown> };
}

async function websocketMessage(websocket: WebSocket): Promise<ArrayBuffer> {
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket message timeout")), 2_000);
    websocket.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        if (event.data instanceof ArrayBuffer) resolve(event.data);
        else reject(new Error("expected binary websocket frame"));
      },
      { once: true },
    );
    websocket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error("websocket failed"));
      },
      { once: true },
    );
  });
}

async function websocketClosed(websocket: WebSocket): Promise<CloseEvent> {
  return await new Promise<CloseEvent>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket close timeout")), 2_000);
    websocket.addEventListener(
      "close",
      (event) => {
        clearTimeout(timer);
        resolve(event);
      },
      { once: true },
    );
  });
}

test("private working-directory intent accepts only managed exact transport without restore or navigation", async () => {
  await withServer(async ({ server, reference }) => {
    const post = (body: unknown) =>
      request(server, "/v1/browser-sessions", { method: "POST", token: adminToken, body });
    for (const extra of [
      { recoverExistingWorkingDirectory: false },
      { recoverExistingWorkingDirectory: true, initialUrl: "https://example.test/" },
      { recoverExistingWorkingDirectory: true, restore: {} },
    ])
      expect((await post({ ...createBody(reference), ...extra })).status).toBe(400);
    expect((await post(createBody(reference))).status).toBe(201);
    expect(
      (await post({ ...createBody(reference), recoverExistingWorkingDirectory: true })).status,
    ).toBe(200);
    const attached = {
      ...createBody({ ...reference, browserSessionId: randomUUID() }),
      headed: true,
      recoverExistingWorkingDirectory: true,
      transport: {
        kind: "attached_chrome",
        deviceId: randomUUID(),
        connectionGeneration: "synthetic-connection",
        browserName: "Chrome",
        browserVersion: "151",
      },
    };
    expect((await post(attached)).status).toBe(409);
  });
});
