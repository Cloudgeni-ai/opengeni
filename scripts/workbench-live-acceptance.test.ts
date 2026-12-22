import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AccessContext, WorkspaceCaptureManifest } from "@opengeni/sdk";
import { OpenGeniClient } from "@opengeni/sdk";

import { apiContractAdmission, isApiContractProtectedMutation } from "../apps/api/src/app";
import { englishMessages } from "../packages/react/src/messages/en";
import {
  appMutationHeadersFrom,
  recordAppMutationHeaders,
  isAppApiMutation,
  sessionControlPath,
  assertAcceptancePrincipalScopes,
  sessionControlUrl,
} from "./workbench-live-acceptance/access";
import { sendLivePause } from "./workbench-live-acceptance/pause";
import {
  controlFailureDetail,
  redactFailureText,
} from "./workbench-live-acceptance/control-diagnostics";
import {
  assertCancelledPredecessorEvent,
  type CancelledPredecessorFence,
  classifyControlCommandMarkerEvent,
  LIVE_STOPPING_STATE_PATTERN,
  LIVE_STOPPING_SURFACES,
  liveStoppingStateLocator,
} from "./workbench-live-acceptance/control-cancellation";
import {
  createTerminalOutputProbe,
  isDormantSandboxLiveness,
  terminalOutputCommand,
  waitForCold,
  waitForInteractiveTerminal,
  waitForSandboxLiveness,
  waitForSandboxFileViewerText,
  waitForWarm,
} from "./workbench-live-acceptance/sandbox-state";
import {
  axeManualContrastSelector,
  findUndersizedTouchTargets,
} from "./workbench-live-acceptance/accessibility";
import { assertFixtureCapture, assertFixtureToolOutput } from "./workbench-live-acceptance/capture";
import {
  assertFixtureModelPatch,
  fixturePrompt,
  fixtureSetupScript,
} from "./workbench-live-acceptance/fixture";
import {
  assertDedicatedCanaryEmail,
  parseCookieHeader,
  parseLiveAcceptanceArgs,
  parseProtectedEmails,
} from "./workbench-live-acceptance/args";
import {
  assertChangedFileLabelsContainRepositoryRoots,
  assertRepositoryChangesVisible,
  selectTreeFile,
} from "./workbench-live-acceptance/file-tree";
import {
  captureApiRegionalProbeEnvironment,
  maskKnownPublicEvidenceValues,
  runCaptureApiRegionalProbe,
  validateCaptureApiRegionalProbeResult,
} from "./workbench-live-acceptance/capture-api-probe";
import {
  controlCancellationDurationMs,
  controlCancellationTimelineMs,
} from "./workbench-live-acceptance/events";
import {
  CONTROL_FIXTURE_READY_MS,
  DEFAULT_CONTROL_BUDGET_MS,
} from "./workbench-live-acceptance/constants";
import {
  controlFixturePrompt,
  controlFixtureReadyLabel,
  controlPaceVerdict,
} from "./workbench-live-acceptance/control-fixture";
import { isExactControlExec } from "./workbench-live-acceptance/control-custody";
import {
  isLiveStopSubmission,
  liveStopReceiptProblem,
  STOP_FIXTURE_SLEEP_SECONDS,
  stopFixtureCommand,
} from "./workbench-live-acceptance/composer-stop";
import {
  isExpectedBrowserCancellation,
  isBrowserGpuDriverDiagnostic,
  openChanges,
  openPanelTool,
  openWorkspaceIfCollapsed,
} from "./workbench-live-acceptance/page";
import { workbenchAcceptanceOwnership } from "./workbench-live-acceptance";
import { type CaptureApiRegionalProbeRequest } from "./workbench-live-acceptance/receipt";
import { errorMessage } from "@opengeni/contracts/values";

describe("workbench live acceptance preflight", () => {
  test("declares source ownership so release acceptance runs this script as committed", async () => {
    // Without this exact line, release acceptance falls back to its legacy
    // preparation, which refuses any script it doesn't recognise.
    const source = await readFile(resolve(import.meta.dir, "workbench-live-acceptance.ts"), "utf8");
    const declaration =
      'export const workbenchAcceptanceOwnership = "opengeni-workbench-acceptance-source-owned-v1";';
    expect(source.split("\n").filter((line) => line === declaration)).toHaveLength(1);
    expect(source.split("opengeni-workbench-acceptance-source-owned-v1")).toHaveLength(2);
    expect(workbenchAcceptanceOwnership).toBe("opengeni-workbench-acceptance-source-owned-v1");
  });

  test("accepts only a marker from a still-running agent command", () => {
    const marker = "CONTROL_READY_EXACT";
    const event = (output: string, type = "agent.toolCall.output") =>
      ({ type, payload: { output } }) as never;

    expect(
      classifyControlCommandMarkerEvent(
        event(`Chunk ID: abc\nProcess running with session ID 7\nOutput:\n${marker}`),
        marker,
      ),
    ).toBe("running");
    expect(
      classifyControlCommandMarkerEvent(
        event(`Chunk ID: abc\nProcess exited with code 0\nOutput:\n${marker}`),
        marker,
      ),
    ).toBe("completed");
    expect(
      classifyControlCommandMarkerEvent(
        event(
          `Chunk ID: abc\nProcess exited with code 0\nOutput:\nProcess running with session ID 7\n${marker}`,
        ),
        marker,
      ),
    ).toBe("malformed");
    expect(classifyControlCommandMarkerEvent(event(marker), marker)).toBe("malformed");
    expect(
      classifyControlCommandMarkerEvent(event(marker, "sandbox.command.output.delta"), marker),
    ).toBeNull();
    expect(classifyControlCommandMarkerEvent(event("different"), marker)).toBeNull();
  });

  test("matches authoritative SessionChrome stopping copy, not optimistic Steer copy", () => {
    const filters: unknown[] = [];
    const selectors: string[] = [];
    const last = {};
    const matches = {
      filter: (options: unknown) => {
        filters.push(options);
        return { last: () => last };
      },
    };
    const page = {
      locator: (selector: string) => {
        selectors.push(selector);
        return matches;
      },
    } as never;

    expect(liveStoppingStateLocator(page, "steer")).toBe(last as never);
    expect(liveStoppingStateLocator(page, "pause")).toBe(last as never);
    expect(selectors).toEqual([LIVE_STOPPING_SURFACES, LIVE_STOPPING_SURFACES]);
    expect(filters).toEqual([
      { hasText: LIVE_STOPPING_STATE_PATTERN.steer },
      { hasText: LIVE_STOPPING_STATE_PATTERN.pause },
    ]);
    const changingDirection = englishMessages["queueSurfaceImplementation.changingDirection"];
    expect(LIVE_STOPPING_STATE_PATTERN.steer.test(changingDirection)).toBe(false);
    expect(LIVE_STOPPING_STATE_PATTERN.pause.test(changingDirection)).toBe(false);
  });

  test("stays bound to the stopping surfaces the product actually renders", async () => {
    // The live proof can only fail closed if its locator can match the product:
    // a renamed test id or reworded status must break here, not on a hosted run.
    const copy = {
      steer: [
        englishMessages["sessionChrome.previousWorkStopping"],
        englishMessages["queueSurfaceState.stoppingPreviousAttempt"],
      ],
      pause: [
        englishMessages["sessionChrome.currentWorkStopping"],
        englishMessages["queueSurfaceState.stoppingCurrentAttempt"],
      ],
    };
    for (const text of copy.steer) {
      expect(LIVE_STOPPING_STATE_PATTERN.steer.test(text)).toBe(true);
      expect(LIVE_STOPPING_STATE_PATTERN.pause.test(text)).toBe(false);
    }
    for (const text of copy.pause) {
      expect(LIVE_STOPPING_STATE_PATTERN.pause.test(text)).toBe(true);
      expect(LIVE_STOPPING_STATE_PATTERN.steer.test(text)).toBe(false);
    }
    const chrome = await readFile(
      resolve(import.meta.dir, "../packages/react/src/components/session-chrome.tsx"),
      "utf8",
    );
    expect(chrome).toContain('data-testid="session-chrome-stopping"');
    expect(chrome).toContain('t("sessionChrome.currentWorkStopping")');
    expect(chrome).toContain('t("sessionChrome.previousWorkStopping")');
    const queueState = await readFile(
      resolve(import.meta.dir, "../packages/react/src/components/queue-surface-state.tsx"),
      "utf8",
    );
    expect(queueState).toContain('data-testid="stopping-previous-attempt"');
    expect(queueState).toContain('t("queueSurfaceState.stoppingCurrentAttempt")');
    expect(queueState).toContain('t("queueSurfaceState.stoppingPreviousAttempt")');
  });

  test("drives the hosted composer's real run control: Stop, not Pause", async () => {
    // A renamed Stop control or a hosted composer that offers Pause again must
    // break here, not on a hosted run.
    const conversation = await readFile(
      resolve(import.meta.dir, "../packages/react/src/components/session-conversation.tsx"),
      "utf8",
    );
    expect(conversation).toContain('runControl="stop"');
    expect(conversation).not.toContain('runControl="pause"');
    const composer = await readFile(
      resolve(import.meta.dir, "../packages/react/src/components/composer.tsx"),
      "utf8",
    );
    expect(composer).toContain('data-og-composer-stop=""');
    expect(englishMessages["composerMessages.stop"]).toBe("Stop");
    // The Pause proof's Resume, its paused strip and the composer it types in.
    expect(englishMessages["composerMessages.resumeThisWorkstream"]).toBe("Resume this workstream");
    expect(englishMessages["composerMessages.pausedHere"]).toBe("Paused here");
    expect(englishMessages["composerMessages.messageTheAgent2"]).toBe("Message the agent");
    // The hosted header's panel button, which opens a collapsed workspace.
    const header = await readFile(
      resolve(import.meta.dir, "../packages/react/src/app/components/rail/session-header.tsx"),
      "utf8",
    );
    expect(header).toContain('aria-label={inspectorOpen ? "Hide workspace" : "Open workspace"}');
    const scriptPaths = [
      "workbench-live-acceptance.ts",
      ...new Bun.Glob("workbench-live-acceptance/*.ts").scanSync(import.meta.dir),
    ];
    expect(scriptPaths.length).toBeGreaterThan(1);
    const script = (
      await Promise.all(scriptPaths.map((path) => readFile(resolve(import.meta.dir, path), "utf8")))
    ).join("\n");
    expect(script).not.toContain("Pause this workstream");
    expect(script).not.toContain("Show session panel");
  });

  test("live Pause carries the app's own headers, which the API admits; the cookie alone is refused", async () => {
    // The headers a real app mutation carries: the hosted app's API client is
    // the SDK client with the browser's cookie (and, when the page has one,
    // its account epoch, set by the web app's fetch).
    let sent: Record<string, string> = {};
    const appClient = new OpenGeniClient({
      baseUrl: "https://app.example.test",
      headers: { cookie: "session=secret", "x-opengeni-actor-epoch": "epoch-7" },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        sent = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response("{}", {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    await appClient.pauseSession("ws-1", "s-1").catch(() => undefined);
    const headers = appMutationHeadersFrom(sent);
    expect(headers).not.toBeNull();
    expect(Object.keys(headers!).sort()).toEqual([
      "x-opengeni-actor-epoch",
      "x-opengeni-api-contract",
    ]);
    expect(headers!["x-opengeni-actor-epoch"]).toBe("epoch-7");
    // Nothing else is copied: no cookie, no authorization.
    expect(JSON.stringify(headers)).not.toContain("secret");

    const pathname = sessionControlPath("ws-1", "s-1");
    expect(isApiContractProtectedMutation("POST", pathname)).toBe(true);
    expect(
      apiContractAdmission({
        method: "POST",
        pathname,
        authorization: undefined,
        claimedRevision: headers!["x-opengeni-api-contract"],
      }),
    ).toBe("admit");
    // What #8904 sent: the page's cookie and nothing else.
    expect(
      apiContractAdmission({
        method: "POST",
        pathname,
        authorization: undefined,
        claimedRevision: undefined,
      }),
    ).toBe("reject");

    // A request without the contract claim gives Pause nothing to copy.
    expect(appMutationHeadersFrom({ "x-opengeni-actor-epoch": "epoch-7" })).toBeNull();
    expect(appMutationHeadersFrom({ "X-OpenGeni-API-Contract": "rev" })).toEqual({
      "x-opengeni-api-contract": "rev",
    });
  });

  test("live Pause sends the headers the page's own admitted mutation carried", async () => {
    const api = "https://app.example.test";
    // What the hosted app's API client sends on a real mutation (its Steer).
    let appRequestHeaders: Record<string, string> = {};
    const appClient = new OpenGeniClient({
      baseUrl: api,
      headers: { cookie: "session=secret", "x-opengeni-actor-epoch": "epoch-7" },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        appRequestHeaders = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response("{}", { status: 500, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    await appClient.pauseSession("ws-1", "s-1").catch(() => undefined);

    // The page as the recorder sees it: one response per finished request.
    const listeners: Array<(response: unknown) => void> = [];
    const page = {
      on: (event: string, listener: (response: unknown) => void) => {
        if (event === "response") listeners.push(listener);
      },
    } as unknown as Parameters<typeof recordAppMutationHeaders>[0];
    const recorded = recordAppMutationHeaders(page, api);
    const finish = (method: string, url: string, ok: boolean, headers: Record<string, string>) => {
      for (const listener of listeners) {
        listener({
          ok: () => ok,
          request: () => ({
            method: () => method,
            url: () => url,
            allHeaders: async () => headers,
          }),
        });
      }
    };
    // The same headers on a refused request or a read are never copied.
    finish("POST", `${api}/v1/workspaces/ws-1/sessions/s-1/messages`, false, appRequestHeaders);
    finish("GET", `${api}/v1/workspaces/ws-1/sessions/s-1`, true, appRequestHeaders);
    await Bun.sleep(0);
    expect(recorded()).toBeNull();

    // The Pause request the API sees, judged by the real contract fence.
    const sent: Array<{ url: string; headers: Record<string, string> }> = [];
    const browserRequest = {
      post: async (
        url: string,
        options: { headers: Record<string, string>; data: unknown; timeout: number },
      ) => {
        const headers = Object.fromEntries(
          Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
        );
        sent.push({ url, headers });
        const verdict = apiContractAdmission({
          method: "POST",
          pathname: new URL(url).pathname,
          authorization: headers.authorization,
          claimedRevision: headers["x-opengeni-api-contract"],
        });
        return { status: () => (verdict === "admit" ? 200 : 409) };
      },
    };
    const target = { apiUrl: api, workspaceId: "ws-1", sessionId: "s-1" };
    await expect(
      sendLivePause(browserRequest, { ...target, appHeaders: recorded() }),
    ).rejects.toThrow("no admitted request");
    expect(sent).toHaveLength(0);

    finish("POST", `${api}/v1/workspaces/ws-1/sessions/s-1/messages`, true, appRequestHeaders);
    await Bun.sleep(0);
    const pause = await sendLivePause(browserRequest, { ...target, appHeaders: recorded() });
    expect(pause.status()).toBe(200);
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).pathname).toBe(sessionControlPath("ws-1", "s-1"));
    expect(sent[0]!.headers["x-opengeni-actor-epoch"]).toBe("epoch-7");
    expect(sent[0]!.headers.cookie).toBeUndefined();
    expect(sent[0]!.headers.authorization).toBeUndefined();
  });

  test("copies headers only from the app's own state changes on the API", () => {
    const api = "https://app.example.test";
    expect(isAppApiMutation("POST", `${api}/v1/workspaces/w/sessions/s/messages`, api)).toBe(true);
    expect(isAppApiMutation("put", `${api}/v1/workspaces/w/sessions/s/composer-draft`, api)).toBe(
      true,
    );
    expect(isAppApiMutation("GET", `${api}/v1/workspaces/w/sessions/s`, api)).toBe(false);
    expect(isAppApiMutation("POST", "https://elsewhere.test/v1/x", api)).toBe(false);
    expect(isAppApiMutation("POST", `${api}/assets/x`, api)).toBe(false);
    expect(isAppApiMutation("POST", "not a url", api)).toBe(false);
  });

  test("reports a failed control's status, code and message, redacted", async () => {
    const response = (status: number, body: string) => ({
      status: () => status,
      text: async () => body,
    });
    expect(
      await controlFailureDetail(
        response(
          409,
          JSON.stringify({
            code: "API_CONTRACT_CHANGED",
            message: "The service was updated. Reload this client before changing state.",
            apiContractRevision: "rev",
          }),
        ),
      ),
    ).toBe(
      "HTTP 409 (API_CONTRACT_CHANGED: The service was updated. Reload this client before changing state.)",
    );
    expect(await controlFailureDetail(response(502, "<html>bad gateway</html>"))).toBe("HTTP 502");
    expect(await controlFailureDetail(response(401, "{}"))).toBe("HTTP 401");
    const leaked = await controlFailureDetail(
      response(
        409,
        JSON.stringify({
          code: "bad code with spaces",
          message: "Bearer abc.def refused for token opaque0123456789abcdefghijklmnopqrstuvwxyz",
        }),
      ),
    );
    expect(leaked).toBe("HTTP 409 (Bearer [redacted] refused for token [redacted])");
    expect(redactFailureText("x".repeat(500))).toHaveLength(10);
  });

  test("recognises only the composer's Stop request on the session control route", () => {
    const response = (url: string, method: string, body: unknown) => ({
      url: () => url,
      request: () => ({
        method: () => method,
        postDataJSON: () => {
          if (body instanceof Error) throw body;
          return body;
        },
      }),
    });
    const control = sessionControlUrl("https://api.example.test", "ws 1", "s/1");
    expect(control).toBe("https://api.example.test/v1/workspaces/ws%201/sessions/s%2F1/control");
    expect(isLiveStopSubmission(response(control, "POST", { action: "stop" }), "ws 1", "s/1")).toBe(
      true,
    );
    expect(
      isLiveStopSubmission(response(control, "POST", { action: "pause" }), "ws 1", "s/1"),
    ).toBe(false);
    expect(isLiveStopSubmission(response(control, "GET", { action: "stop" }), "ws 1", "s/1")).toBe(
      false,
    );
    expect(
      isLiveStopSubmission(response(control, "POST", { action: "stop" }), "ws 1", "other"),
    ).toBe(false);
    expect(
      isLiveStopSubmission(response(control, "POST", new Error("no body")), "ws 1", "s/1"),
    ).toBe(false);
  });

  test("accepts a Stop receipt only when it interrupted the run and left the chat active", () => {
    // The real response for one running turn and one waiting message: the
    // worker settles the running turn and the waiting one returns to the
    // composer, so no parked turn is cancelled.
    const receipt = {
      receipt: { id: "op-1", action: "session.stop" },
      effectiveControl: { state: "active" },
      interruptionCount: 1,
      wakeCount: 0,
      cancelledSessionCount: 0,
      cancelledTurnCount: 0,
    };
    expect(liveStopReceiptProblem(receipt)).toBeNull();
    expect(liveStopReceiptProblem({ ...receipt, receipt: {} })).toContain("malformed");
    expect(
      liveStopReceiptProblem({ ...receipt, receipt: { id: "op-1", action: "session.pause" } }),
    ).toContain("malformed");
    expect(liveStopReceiptProblem({ ...receipt, effectiveControl: { state: "paused" } })).toContain(
      "active",
    );
    expect(liveStopReceiptProblem({ ...receipt, interruptionCount: 0 })).toContain("interrupt");
    expect(liveStopReceiptProblem(null)).toContain("malformed");
  });

  test("runs a Stop test command that prints its marker, sleeps and writes nothing", () => {
    const marker = "OPENGENI_WORKBENCH_RUN_1";
    const command = stopFixtureCommand(marker);
    expect(command).toBe(
      `printf '%s\\n' 'STOP_READY_${marker}'; sleep ${STOP_FIXTURE_SLEEP_SECONDS}`,
    );
    expect(command).not.toContain(">");
    expect(() => stopFixtureCommand("OPENGENI_WORKBENCH_x'; rm -rf .")).toThrow();
    // The running marker is read the same way as the Steer and Pause fixtures.
    expect(
      classifyControlCommandMarkerEvent(
        {
          type: "agent.toolCall.output",
          payload: { output: `Process running with session ID 7\nSTOP_READY_${marker}\n` },
        },
        `STOP_READY_${marker}`,
      ),
    ).toBe("running");
  });

  test("observes split binary terminal output without depending on xterm DOM rows", async () => {
    let onSocket: ((socket: unknown) => void) | undefined;
    let onFrame: ((frame: { payload: string | Buffer }) => void) | undefined;
    const page = {
      on: (event: string, listener: (socket: unknown) => void) => {
        expect(event).toBe("websocket");
        onSocket = listener;
      },
    } as never;
    const socket = {
      on: (event: string, listener: (frame: { payload: string | Buffer }) => void) => {
        expect(event).toBe("framereceived");
        onFrame = listener;
      },
    };
    const probe = createTerminalOutputProbe(page);
    onSocket?.(socket);

    await probe.expect("TERMINAL_EXACT_MARKER", async () => {
      onFrame?.({ payload: "noise TERMINAL_EX" });
      onFrame?.({ payload: Buffer.from("ACT_MARKER") });
    });
  });

  test("clears a failed terminal action before the next observation", async () => {
    let onSocket: ((socket: unknown) => void) | undefined;
    let onFrame: ((frame: { payload: string | Buffer }) => void) | undefined;
    const probe = createTerminalOutputProbe({
      on: (_event: string, listener: (socket: unknown) => void) => {
        onSocket = listener;
      },
    } as never);
    onSocket?.({
      on: (_event: string, listener: (frame: { payload: string | Buffer }) => void) => {
        onFrame = listener;
      },
    });

    await expect(
      probe.expect("FAILED_ACTION", async () => {
        throw new Error("keyboard unavailable");
      }),
    ).rejects.toThrow("keyboard unavailable");
    await probe.expect("RECOVERED_ACTION", async () => {
      onFrame?.({ payload: "RECOVERED_ACTION" });
    });
  });

  test("terminal acceptance command proves execution rather than matching echoed input", () => {
    const marker = "TERMINAL_EXACT_MARKER";
    const command = terminalOutputCommand(marker);
    expect(command).not.toContain(marker);
    const encoded = command.match(/'([A-Za-z0-9+/=]+)'/)?.[1];
    expect(encoded).toBeDefined();
    expect(Buffer.from(encoded!, "base64").toString("utf8")).toBe(`${marker}\n`);
  });

  test("waits for terminal interactivity before resolving the xterm input", async () => {
    const calls: unknown[] = [];
    const input = {
      waitFor: async (options: { state: string; timeout: number }) => {
        calls.push(["input.waitFor", options]);
      },
    };
    const interactiveTerminal = {
      waitFor: async (options: { state: string; timeout: number }) => {
        calls.push(["interactive.waitFor", options]);
      },
      locator: (selector: string) => {
        calls.push(["interactive.locator", selector]);
        return input;
      },
    };
    const terminal = {
      waitFor: async (options: { state: string; timeout: number }) => {
        calls.push(["terminal.waitFor", options]);
      },
      click: async () => {
        calls.push(["terminal.click"]);
      },
    };
    const page = {
      locator: (selector: string) => {
        calls.push(["page.locator", selector]);
        return selector === "[data-opengeni-terminal]" ? terminal : interactiveTerminal;
      },
    } as never;

    const resolved = await waitForInteractiveTerminal(page, 90_000);

    expect(resolved).toBe(input as never);
    expect(calls).toEqual([
      ["page.locator", "[data-opengeni-terminal]"],
      ["terminal.waitFor", { state: "visible", timeout: 90_000 }],
      ["terminal.click"],
      [
        "page.locator",
        '[data-opengeni-terminal][data-opengeni-terminal-status="open"]' +
          '[data-opengeni-terminal-interactive="true"]',
      ],
      ["interactive.waitFor", { state: "visible", timeout: 90_000 }],
      ["interactive.locator", ".xterm-helper-textarea"],
      ["input.waitFor", { state: "attached", timeout: 90_000 }],
    ]);
  });

  test("admits only concrete single-selector Axe targets to the manual contrast audit", () => {
    expect(axeManualContrastSelector(['button[class="bg-primary"]'])).toBe(
      'button[class="bg-primary"]',
    );
    expect(axeManualContrastSelector(["  div[data-description]  "])).toBe("div[data-description]");
    expect(axeManualContrastSelector([])).toBeNull();
    expect(axeManualContrastSelector([".host", ".shadow-child"])).toBeNull();
    expect(axeManualContrastSelector([""])).toBeNull();
    expect(axeManualContrastSelector(".bg-primary")).toBeNull();
  });

  test("ignores only expected browser-cancelled background reads", () => {
    const path = "/v1/workspaces/workspace/sessions/session/workspace/capture/file";
    expect(isExpectedBrowserCancellation(path, "net::ERR_ABORTED")).toBe(true);
    expect(
      isExpectedBrowserCancellation("/assets/analytics-consent-aB_09.js", "net::ERR_ABORTED"),
    ).toBe(true);
    expect(isExpectedBrowserCancellation("/v1/auth/get-session", "net::ERR_ABORTED")).toBe(true);
    expect(isExpectedBrowserCancellation(path, "net::ERR_FAILED")).toBe(false);
    expect(isExpectedBrowserCancellation("/assets/index-aB_09.js", "net::ERR_ABORTED")).toBe(false);
    expect(isExpectedBrowserCancellation("/v1/config/client", "net::ERR_ABORTED")).toBe(false);
    // A released viewer is product traffic: its abort still fails acceptance.
    expect(
      isExpectedBrowserCancellation(
        "/v1/workspaces/w/sessions/s/viewers/d58d029e-b7c7-49ff-8c6b-91c8e8ea0943",
        "net::ERR_ABORTED",
      ),
    ).toBe(false);
  });

  test("ignores only Chromium's GPU driver ReadPixels performance hint", () => {
    expect(
      isBrowserGpuDriverDiagnostic(
        "[.WebGL-0xc4c009a0c00]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels",
      ),
    ).toBe(true);
    expect(
      isBrowserGpuDriverDiagnostic(
        "[.WebGL-0xc4c009a0c00]GL Driver Message (OpenGL, Performance, GL_CLOSE_PATH_NV, High): GPU stall due to ReadPixels (this message will no longer repeat)",
      ),
    ).toBe(true);
    expect(
      isBrowserGpuDriverDiagnostic("WebGL: CONTEXT_LOST_WEBGL: loseContext: context lost"),
    ).toBe(false);
    expect(
      isBrowserGpuDriverDiagnostic(
        "[.WebGL-0xc4c009a0c00]GL_INVALID_OPERATION: glDrawArrays: Framebuffer is incomplete",
      ),
    ).toBe(false);
    expect(isBrowserGpuDriverDiagnostic("GPU stall due to ReadPixels")).toBe(false);
  });

  test("keeps an open workspace open when Files hides the Changes panel", async () => {
    const selectors: string[] = [];
    let lookedUpCollapseControl = false;
    const page = {
      locator(selector: string) {
        selectors.push(selector);
        return { isVisible: async () => true };
      },
      getByRole() {
        lookedUpCollapseControl = true;
        throw new Error("should not look up a reopen control");
      },
    } as never;

    await openWorkspaceIfCollapsed(page);

    expect(selectors).toEqual(["[data-workspace-surface]"]);
    expect(lookedUpCollapseControl).toBe(false);
  });

  test("scopes restored file text to the file viewer when the transcript has duplicates", async () => {
    const calls: unknown[] = [];
    const page = {
      locator(selector: string) {
        calls.push(["locator", selector]);
        return {
          locator(innerSelector: string) {
            calls.push(["viewer.locator", innerSelector]);
            return {
              filter(options: { hasText: string }) {
                calls.push(["selected.filter", options]);
                return {
                  waitFor: async (waitOptions: { state: string; timeout: number }) => {
                    calls.push(["selected.waitFor", waitOptions]);
                  },
                  textContent: async () => {
                    calls.push(["selected.textContent"]);
                    return " api/base.txt ";
                  },
                };
              },
            };
          },
          getByText(text: string, options: { exact: boolean }) {
            calls.push(["viewer.getByText", text, options]);
            return {
              first() {
                calls.push(["viewer.first"]);
                return {
                  waitFor: async (waitOptions: { state: string; timeout: number }) => {
                    calls.push(["viewer.waitFor", waitOptions]);
                  },
                };
              },
            };
          },
        };
      },
      getByText() {
        throw new Error("must not match duplicate transcript or session-title text");
      },
    } as never;

    await waitForSandboxFileViewerText(page, "api/base.txt", "tracked but untouched", 30_000);

    expect(calls).toEqual([
      ["locator", "#sandbox-files-viewer"],
      ["viewer.locator", "[data-opengeni-selected-file]"],
      ["selected.filter", { hasText: "api/base.txt" }],
      ["selected.waitFor", { state: "visible", timeout: 30_000 }],
      ["selected.textContent"],
      ["viewer.getByText", "tracked but untouched", { exact: false }],
      ["viewer.first"],
      ["viewer.waitFor", { state: "visible", timeout: 30_000 }],
    ]);
  });

  /** A session panel: its tool list, the open tool and its menu, or a tab strip. */
  function fakePanel(panel: {
    listed?: string[];
    current?: string;
    menu?: string[];
    tabs?: string[];
  }) {
    const calls: string[] = [];
    type FakeLocator = {
      visible: () => boolean;
      or(other: FakeLocator): FakeLocator;
      first(): FakeLocator;
      isVisible(): Promise<boolean>;
      waitFor(options: { state?: string; timeout?: number }): Promise<void>;
      click(): Promise<void>;
      getAttribute(name: string): Promise<string | null>;
    };
    const locator = (name: string, visible: () => boolean): FakeLocator => ({
      visible,
      or: (other) => locator(`${name}|or`, () => visible() || other.visible()),
      first() {
        return this;
      },
      isVisible: async () => visible(),
      waitFor: async (options) => {
        calls.push(`${name}.wait:${options.timeout}`);
        if (!visible()) throw new Error(`${name} is not visible`);
      },
      click: async () => {
        calls.push(`${name}.click`);
      },
      getAttribute: async (attribute) => {
        expect(attribute).toBe("data-dock-tool-current");
        return panel.current ?? null;
      },
    });
    const page = {
      locator(selector: string) {
        const listed = /^\[data-dock-launcher\] \[data-dock-landing-tab="([a-z]+)"\]$/.exec(
          selector,
        );
        if (listed) return locator(`list:${listed[1]}`, () => !!panel.listed?.includes(listed[1]!));
        if (selector === "[data-dock-tool-current]") {
          return locator("current", () => panel.current !== undefined);
        }
        const item = /^\[data-dock-menu-tab="([a-z]+)"\]$/.exec(selector);
        if (item) return locator(`menu:${item[1]}`, () => !!panel.menu?.includes(item[1]!));
        if (selector === "[data-workbench-changes-layout]") return locator("layout", () => true);
        throw new Error(`unexpected selector ${selector}`);
      },
      getByRole(role: string, options: { name: string | RegExp; exact?: boolean }) {
        expect(role).toBe("tab");
        const matches = (tab: string) =>
          typeof options.name === "string" ? tab === options.name : options.name.test(tab);
        return locator(`tab:${String(options.name)}`, () => !!panel.tabs?.some(matches));
      },
    } as never;
    return { page, calls };
  }

  test("opens Changes from the empty panel's tool list, then waits for its layout", async () => {
    const { page, calls } = fakePanel({ listed: ["changes", "files", "terminal"] });

    await openChanges(page);

    expect(calls).toEqual([
      "list:changes|or|or.wait:20000",
      "list:changes.click",
      "layout.wait:20000",
    ]);
  });

  test("switches the open tool through its name's menu, and leaves the right one open", async () => {
    const switching = fakePanel({ current: "changes", menu: ["changes", "files", "terminal"] });
    await openPanelTool(switching.page, "files", "Files");
    expect(switching.calls).toEqual([
      "list:files|or|or.wait:20000",
      "current.click",
      "menu:files.wait:10000",
      "menu:files.click",
    ]);

    const open = fakePanel({ current: "files", menu: ["changes", "files"] });
    await openPanelTool(open.page, "files", "Files");
    expect(open.calls).toEqual(["list:files|or|or.wait:20000"]);
  });

  test("names a tool the panel doesn't have", async () => {
    const { page } = fakePanel({ current: "terminal", menu: ["changes", "files", "terminal"] });

    await expect(openPanelTool(page, "desktop", "Desktop")).rejects.toThrow(
      "the session panel has no Desktop tool",
    );
  });

  test("uses a panel's tab strip where it has one, matching Changes with its count", async () => {
    const { page, calls } = fakePanel({ tabs: ["Changes 2", "Files"] });

    await openChanges(page);
    await openPanelTool(page, "files", "Files");

    expect(calls).toEqual([
      "list:changes|or|or.wait:20000",
      "tab:/Changes/.click",
      "layout.wait:20000",
      "list:files|or|or.wait:20000",
      "tab:Files.click",
    ]);
  });

  test("keeps an expanded file-tree directory open when selecting another file", async () => {
    const clicks: string[] = [];
    const directoryButton = { click: async () => clicks.push("directory") };
    const fileButton = { click: async () => clicks.push("file") };
    const directoryItem = {
      isVisible: async () => true,
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-expanded");
        return "true";
      },
      getByRole: () => ({ first: () => directoryButton }),
    };
    const fileItem = {
      isVisible: async () => true,
      getByRole: () => fileButton,
    };
    const page = {
      getByRole(role: string) {
        expect(role).toBe("treeitem");
        return {
          filter({ hasText }: { hasText: string }) {
            return { first: () => (hasText === "api" ? directoryItem : fileItem) };
          },
        };
      },
    } as never;

    await selectTreeFile(page, "api", "base.txt");

    expect(clicks).toEqual(["file"]);
  });

  test("selects an off-screen virtualized file through the tree keyboard contract", async () => {
    const presses: string[] = [];
    let active = 0;
    const rows = ["api", "base.txt", "notes.txt", "server.ts"];
    const directoryItem = {
      isVisible: async () => true,
      getAttribute: async () => "true",
      getByRole: () => ({ first: () => ({ click: async () => {} }) }),
    };
    const fileItem = {
      isVisible: async () => false,
    };
    const tree = {
      waitFor: async () => {},
      focus: async () => {},
      press: async (key: string) => {
        presses.push(key);
        if (key === "Home") active = 0;
        if (key === "ArrowDown") active = Math.min(active + 1, rows.length - 1);
      },
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-activedescendant");
        return `tree-item-${active}`;
      },
    };
    const page = {
      getByRole(role: string) {
        if (role === "tree") return { first: () => tree };
        expect(role).toBe("treeitem");
        return {
          filter({ hasText }: { hasText: string }) {
            return { first: () => (hasText === "api" ? directoryItem : fileItem) };
          },
        };
      },
      locator(selector: string) {
        const index = Number(selector.match(/tree-item-(\d+)/)?.[1]);
        return {
          waitFor: async () => {},
          textContent: async () => rows[index] ?? null,
          getAttribute: async (name: string) => {
            if (name === "aria-level") return rows[index] === "api" ? "1" : "2";
            if (name === "aria-expanded") return rows[index] === "api" ? "true" : null;
            throw new Error(`unexpected attribute ${name}`);
          },
          getByText(text: string, options: { exact: boolean }) {
            expect(options).toEqual({ exact: true });
            return { count: async () => (rows[index] === text ? 1 : 0) };
          },
        };
      },
    } as never;

    await selectTreeFile(page, "api", "server.ts");

    expect(presses).toEqual(["Home", "ArrowDown", "ArrowDown", "ArrowDown", "Enter"]);
  });

  test("selects a file when its virtualized root directory is initially off-screen", async () => {
    const presses: string[] = [];
    let active = 0;
    let expanded = false;
    const rows = ["README.md", "api", "base.txt"];
    const tree = {
      waitFor: async () => {},
      focus: async () => {},
      press: async (key: string) => {
        presses.push(key);
        if (key === "Home") active = 0;
        if (key === "ArrowRight" && rows[active] === "api") expanded = true;
        if (key === "ArrowDown") active = Math.min(active + 1, rows.length - 1);
      },
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-activedescendant");
        return `tree-item-${active}`;
      },
    };
    const page = {
      getByRole(role: string) {
        if (role === "tree") return { first: () => tree };
        expect(role).toBe("treeitem");
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => false,
            }),
          }),
        };
      },
      locator(selector: string) {
        const index = Number(selector.match(/tree-item-(\d+)/)?.[1]);
        return {
          waitFor: async () => {},
          textContent: async () => rows[index] ?? null,
          getAttribute: async (name: string) => {
            if (name === "aria-level") return rows[index] === "base.txt" ? "2" : "1";
            if (name === "aria-expanded") {
              return rows[index] === "api" && expanded ? "true" : "false";
            }
            throw new Error(`unexpected attribute ${name}`);
          },
          getByText(text: string, options: { exact: boolean }) {
            expect(options).toEqual({ exact: true });
            return { count: async () => (rows[index] === text ? 1 : 0) };
          },
        };
      },
    } as never;

    await selectTreeFile(page, "api", "base.txt");

    expect(presses).toEqual(["Home", "ArrowDown", "ArrowRight", "ArrowDown", "Enter"]);
  });

  test("waits for a cold virtualized tree to expose an active descendant", async () => {
    const presses: string[] = [];
    let active = 0;
    let hydrated = false;
    let readinessWaits = 0;
    const rows = ["api", "server.ts"];
    const tree = {
      waitFor: async (options: { state?: string; timeout?: number }) => {
        expect(options).toEqual({ state: "visible", timeout: 20_000 });
      },
      focus: async () => {},
      press: async (key: string) => {
        presses.push(key);
        if (key === "Home" && hydrated) active = 0;
        if (key === "ArrowDown") active = Math.min(active + 1, rows.length - 1);
      },
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-activedescendant");
        return hydrated ? `tree-item-${active}` : null;
      },
    };
    const page = {
      getByRole(role: string) {
        if (role === "tree") return { first: () => tree };
        expect(role).toBe("treeitem");
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => false,
            }),
          }),
        };
      },
      locator(selector: string) {
        if (selector === '[role="tree"][aria-activedescendant]:not([aria-activedescendant=""])') {
          return {
            first: () => ({
              waitFor: async (options: { state?: string; timeout?: number }) => {
                expect(options).toEqual({ state: "visible", timeout: 20_000 });
                readinessWaits += 1;
                hydrated = true;
              },
            }),
          };
        }
        const index = Number(selector.match(/tree-item-(\d+)/)?.[1]);
        return {
          waitFor: async () => {},
          textContent: async () => rows[index] ?? null,
          getAttribute: async (name: string) => {
            if (name === "aria-level") return rows[index] === "api" ? "1" : "2";
            if (name === "aria-expanded") return rows[index] === "api" ? "true" : null;
            throw new Error(`unexpected attribute ${name}`);
          },
          getByText(text: string, options: { exact: boolean }) {
            expect(options).toEqual({ exact: true });
            return { count: async () => (rows[index] === text ? 1 : 0) };
          },
        };
      },
    } as never;

    await selectTreeFile(page, "api", "server.ts");

    expect(readinessWaits).toBe(1);
    expect(presses).toEqual(["Home", "Home", "ArrowDown", "Enter"]);
  });

  test("waits for an expanded lazy directory to finish hydrating its children", async () => {
    const presses: string[] = [];
    let active = 0;
    let expanded = false;
    let busy = false;
    let loaded = false;
    let hydrationWaits = 0;
    const rows = () => (loaded ? ["api", "server.ts"] : ["api"]);
    const tree = {
      waitFor: async () => {},
      focus: async () => {},
      press: async (key: string) => {
        presses.push(key);
        if (key === "Home") active = 0;
        if (key === "ArrowRight") {
          expanded = true;
          busy = true;
        }
        if (key === "ArrowDown") active = Math.min(active + 1, rows().length - 1);
      },
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-activedescendant");
        return `tree-item-${active}`;
      },
    };
    const page = {
      getByRole(role: string) {
        if (role === "tree") return { first: () => tree };
        expect(role).toBe("treeitem");
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => false,
            }),
          }),
        };
      },
      locator(selector: string) {
        if (selector === '[id="tree-item-0"][aria-expanded="true"]:not([aria-busy="true"])') {
          return {
            waitFor: async (options: { state?: string; timeout?: number }) => {
              expect(options).toEqual({ state: "visible", timeout: 20_000 });
              expect(expanded).toBe(true);
              expect(busy).toBe(true);
              hydrationWaits += 1;
              busy = false;
              loaded = true;
            },
          };
        }
        const index = Number(selector.match(/tree-item-(\d+)/)?.[1]);
        return {
          waitFor: async () => {},
          textContent: async () => rows()[index] ?? null,
          getAttribute: async (name: string) => {
            if (name === "aria-level") return rows()[index] === "api" ? "1" : "2";
            if (name === "aria-expanded") return rows()[index] === "api" ? String(expanded) : null;
            if (name === "aria-busy") return rows()[index] === "api" ? String(busy) : null;
            throw new Error(`unexpected attribute ${name}`);
          },
          getByText(text: string, options: { exact: boolean }) {
            expect(options).toEqual({ exact: true });
            return { count: async () => (rows()[index] === text ? 1 : 0) };
          },
        };
      },
    } as never;

    await selectTreeFile(page, "api", "server.ts");

    expect(hydrationWaits).toBe(1);
    expect(presses).toEqual(["Home", "ArrowRight", "ArrowDown", "Enter"]);
  });

  test("reports bounded tree observations when a target directory is absent", async () => {
    const presses: string[] = [];
    let active = 0;
    const rows = Array.from(
      { length: 10 },
      (_, index) => `root-${String(index).padStart(2, "0")}-${"x".repeat(120)}`,
    );
    const tree = {
      waitFor: async () => {},
      focus: async () => {},
      press: async (key: string) => {
        presses.push(key);
        if (key === "Home") active = 0;
        if (key === "ArrowDown") active = Math.min(active + 1, rows.length - 1);
      },
      getAttribute: async (name: string) => {
        expect(name).toBe("aria-activedescendant");
        return `tree-item-${active}`;
      },
    };
    const page = {
      getByRole(role: string) {
        if (role === "tree") return { first: () => tree };
        expect(role).toBe("treeitem");
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => false,
            }),
          }),
        };
      },
      locator(selector: string) {
        const index = Number(selector.match(/tree-item-(\d+)/)?.[1]);
        return {
          waitFor: async () => {},
          textContent: async () => rows[index] ?? null,
          getAttribute: async (name: string) => {
            if (name === "aria-level") return "1";
            if (name === "aria-expanded") return "false";
            throw new Error(`unexpected attribute ${name}`);
          },
          getByText(text: string, options: { exact: boolean }) {
            expect(options).toEqual({ exact: true });
            return { count: async () => (rows[index] === text ? 1 : 0) };
          },
        };
      },
    } as never;

    let failure: unknown;
    try {
      await selectTreeFile(page, "api", "server.ts");
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "file tree could not select api/server.ts: navigation stalled at the tree boundary",
    );
    expect((failure as Error).message).not.toContain("root-00");
    expect((failure as Error).message).not.toContain("root-01");
    expect((failure as Error).message).toContain('"label":"root-02-');
    expect((failure as Error).message).toContain('"label":"root-09-');
    expect((failure as Error).message).toContain('"level":1');
    expect(presses).toEqual(["Home", ...Array.from({ length: 10 }, () => "ArrowDown")]);
    expect((failure as Error).message.length).toBeLessThan(2_000);
  });

  test("accepts repository evidence from the compact changed-file picker", async () => {
    const calls: string[] = [];
    const page = {
      locator(selector: string) {
        if (selector === "[data-workbench-changes-layout]") {
          return {
            getAttribute: async () => "compact",
          };
        }
        expect(selector).toBe("[data-compact-file-picker]");
        return {
          waitFor: async (options: { state?: string; timeout?: number }) => {
            expect(options).toEqual({ state: "visible", timeout: 20_000 });
            calls.push("picker.wait");
          },
          locator(optionSelector: string) {
            expect(optionSelector).toBe("option");
            return {
              allTextContents: async () => ["M · server.ts — api/", "M · app.tsx — web/src/"],
            };
          },
        };
      },
      getByText() {
        throw new Error("compact mode must not require hidden repository group labels");
      },
    } as never;

    await assertRepositoryChangesVisible(page, ["api", "web"]);

    expect(calls).toEqual(["picker.wait"]);
  });

  test("fails closed when compact changes omit an expected repository", () => {
    expect(() =>
      assertChangedFileLabelsContainRepositoryRoots(["M · server.ts — api/"], ["api", "web"]),
    ).toThrow("compact workbench changes omitted repository web");
  });

  test("rejects the protected manually used production account", () => {
    const protectedEmails = parseProtectedEmails("manually-used@example.com");
    expect(() =>
      assertDedicatedCanaryEmail(
        "manually-used@example.com",
        "manually-used@example.com",
        protectedEmails,
      ),
    ).toThrow("protected manually used account");
    expect(() =>
      assertDedicatedCanaryEmail(
        "acceptance@example.com",
        "manually-used@example.com",
        protectedEmails,
      ),
    ).toThrow("protected manually used account");
    expect(() => parseProtectedEmails("  ,  ")).toThrow("must list valid protected accounts");
  });

  test("requires the exact dedicated canary email", () => {
    const protectedEmails = parseProtectedEmails("manually-used@example.com");
    expect(
      assertDedicatedCanaryEmail(
        "acceptance@example.com",
        "acceptance@example.com",
        protectedEmails,
      ),
    ).toBe("acceptance@example.com");
    expect(() =>
      assertDedicatedCanaryEmail("other@example.com", "acceptance@example.com", protectedEmails),
    ).toThrow("does not match");
    expect(parseProtectedEmails(" First@example.com,SECOND@example.com ")).toEqual(
      new Set(["first@example.com", "second@example.com"]),
    );
  });

  test("enforces HTTPS, a full SHA, Modal, 100 observations and a bounded Steer count", () => {
    const base = [
      "--api-url",
      "https://api.example.com",
      "--web-url",
      "https://app.example.com",
      "--environment",
      "staging",
      "--source-sha",
      "a".repeat(40),
      "--run-id",
      "acceptance-001",
      "--model",
      "codex/model",
      "--capture-api-region-probe-command",
      "/tmp/capture-api-regional-probe.ts",
      "--capture-api-region",
      "northeurope",
      "--capture-api-image",
      `registry.example.com/opengeni-api:candidate-${"a".repeat(40)}@sha256:${"b".repeat(64)}`,
    ];
    expect(parseLiveAcceptanceArgs(base).repetitions).toBe(100);
    expect(() => parseLiveAcceptanceArgs([...base, "--repetitions", "99"])).toThrow(">= 100");
    // Steers are the model-billed part of the run: 20 by default, never fewer.
    expect(parseLiveAcceptanceArgs(base).steerRepetitions).toBe(20);
    expect(parseLiveAcceptanceArgs([...base, "--repetitions", "150"]).steerRepetitions).toBe(20);
    expect(parseLiveAcceptanceArgs([...base, "--steer-repetitions", "40"]).steerRepetitions).toBe(
      40,
    );
    expect(() => parseLiveAcceptanceArgs([...base, "--steer-repetitions", "19"])).toThrow(
      "--steer-repetitions must be an integer >= 20",
    );
    expect(() => parseLiveAcceptanceArgs(base.with(1, "http://api.example.com"))).toThrow("HTTPS");
    expect(parseLiveAcceptanceArgs(base).controlBudgetMs).toBe(DEFAULT_CONTROL_BUDGET_MS);
    expect(DEFAULT_CONTROL_BUDGET_MS).toBe(25 * 60_000);
    expect(
      parseLiveAcceptanceArgs([...base, "--control-budget-ms", "3600000"]).controlBudgetMs,
    ).toBe(3_600_000);
    expect(() => parseLiveAcceptanceArgs([...base, "--control-budget-ms", "1000"])).toThrow(
      ">= 60000",
    );
  });

  test("control fixtures run in the background so the finish floor never delays a repetition", () => {
    const command = "bash steer-stress/.opengeni-control-test.sh";
    const prompt = controlFixturePrompt(command);
    expect(prompt).toContain("exec_command, background true and yield_time_ms 2000");
    expect(prompt).toContain("```bash\n" + command + "\n```");
    const call = (args: Record<string, unknown>) =>
      ({
        type: "agent.toolCall.created",
        payload: { name: "exec_command", arguments: JSON.stringify(args) },
      }) as never;
    expect(
      isExactControlExec(call({ cmd: command, background: true, yield_time_ms: 2000 }), command),
    ).toBe(true);
    // An older run's foreground form stays exact; only its pace differs.
    expect(isExactControlExec(call({ cmd: command, yield_time_ms: 2000 }), command)).toBe(true);
    expect(isExactControlExec(call({ cmd: command, background: false }), command)).toBe(false);
    expect(isExactControlExec(call({ cmd: command, background: true, tty: true }), command)).toBe(
      false,
    );
    expect(isExactControlExec(call({ cmd: `${command} &`, background: true }), command)).toBe(
      false,
    );
    // A readiness timeout names the likely cause instead of waiting out the session timeout.
    expect(CONTROL_FIXTURE_READY_MS).toBeLessThan(60_000);
    expect(controlFixtureReadyLabel("Steer")).toContain("60s finish floor");
  });

  test("control repetitions fail as soon as their pace cannot fit the budget", () => {
    const budgetMs = 75 * 60_000;
    // The released pace: about 100 seconds per Steer, 101 controls in all.
    const slow = controlPaceVerdict({ completed: 3, total: 101, elapsedMs: 300_000, budgetMs });
    expect(slow.withinBudget).toBe(false);
    expect(Math.round(slow.projectedMs / 60_000)).toBe(168);
    expect(slow.reason).toContain("3 of 101 took 300s (100s each)");
    expect(slow.reason).toContain("past the 75-minute control budget");
    // One slow start is not judged yet.
    expect(
      controlPaceVerdict({ completed: 1, total: 101, elapsedMs: 120_000, budgetMs }).withinBudget,
    ).toBe(true);
    // A pace that fits passes.
    expect(
      controlPaceVerdict({ completed: 10, total: 101, elapsedMs: 300_000, budgetMs }).withinBudget,
    ).toBe(true);
    // Running past the budget fails whatever the sample count.
    expect(
      controlPaceVerdict({ completed: 1, total: 101, elapsedMs: budgetMs + 1, budgetMs })
        .withinBudget,
    ).toBe(false);
    expect(() => controlPaceVerdict({ completed: 0, total: 101, elapsedMs: 0, budgetMs })).toThrow(
      "invalid control pace sample",
    );
  });

  test("binds capture API samples to the exact regional deployment identity", () => {
    const request = captureApiRegionalProbeRequest();
    const result = captureApiRegionalProbeResult(request);
    expect(validateCaptureApiRegionalProbeResult(result, request)).toEqual(result);
    expect(result.captureTurnId).toBe(request.captureTurnId);
    expect(() =>
      validateCaptureApiRegionalProbeResult({ ...result, region: "westus" }, request),
    ).toThrow("region mismatch");
    expect(() =>
      validateCaptureApiRegionalProbeResult(
        { ...result, samplesMs: result.samplesMs.slice(1) },
        request,
      ),
    ).toThrow("sample count mismatch");
    expect(() =>
      validateCaptureApiRegionalProbeResult({ ...result, extra: true }, request),
    ).toThrow("fields are invalid");
  });

  test("passes the managed cookie only over probe stdin and masks it from public child failures", async () => {
    const directory = await mkdtemp(resolve(tmpdir(), "opengeni-regional-probe-"));
    const success = resolve(directory, "success.ts");
    const failure = resolve(directory, "failure.ts");
    const request = captureApiRegionalProbeRequest();
    try {
      await writeFile(
        success,
        `const request = JSON.parse(await Bun.stdin.text());\n` +
          `if (process.env.OPENGENI_ACCEPTANCE_SESSION_COOKIE) throw new Error("cookie leaked through environment");\n` +
          `process.stdout.write(JSON.stringify({\n` +
          `  schemaVersion: "opengeni/workbench-capture-api-regional-probe/v1",\n` +
          `  apiOrigin: new URL(request.apiUrl).origin, environment: request.environment,\n` +
          `  sourceSha: request.sourceSha, runId: request.runId, workspaceId: request.workspaceId,\n` +
          `  sessionId: request.sessionId, captureRevision: request.captureRevision,\n` +
          `  captureTurnId: request.captureTurnId, sampleCount: request.repetitions,\n` +
          `  region: request.region, apiImage: request.apiImage, decodedBytes: 4096,\n` +
          `  contentEncoding: "gzip", samplesMs: Array(request.repetitions).fill(12.5)\n` +
          `}));\n`,
      );
      await writeFile(
        failure,
        `const request = JSON.parse(await Bun.stdin.text());\n` +
          `console.error(request.cookieHeader);\nprocess.exit(7);\n`,
      );

      const result = await runCaptureApiRegionalProbe(success, request);
      expect(result.sampleCount).toBe(request.repetitions);
      expect(JSON.stringify(result)).not.toContain(request.cookieHeader);
      const failureMessage = await runCaptureApiRegionalProbe(failure, request).then(
        () => "unexpected success",
        (error: unknown) => errorMessage(error),
      );
      expect(failureMessage).toContain("exit code 7: [masked]");
      expect(failureMessage).not.toContain(request.cookieHeader);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("strips every acceptance secret from the regional probe environment", () => {
    expect(
      captureApiRegionalProbeEnvironment({
        PATH: "/usr/bin",
        KUBECONFIG: "/tmp/kubeconfig",
        OPENGENI_CAPTURE_API_PROBE_NAMESPACE: "opengeni",
        OPENGENI_ACCEPTANCE_SESSION_COOKIE: "secret-cookie",
        OPENGENI_ACCEPTANCE_PRODUCT_TOKEN: "secret-token",
        UNDEFINED_VALUE: undefined,
      }),
    ).toEqual({
      PATH: "/usr/bin",
      KUBECONFIG: "/tmp/kubeconfig",
      OPENGENI_CAPTURE_API_PROBE_NAMESPACE: "opengeni",
    });
  });

  test("cookie parsing stays exact and public evidence masks only exact known values", () => {
    expect(parseCookieHeader("better-auth.session_token=a.b%3D; second=x=y")).toEqual([
      { name: "better-auth.session_token", value: "a.b%3D" },
      { name: "second", value: "x=y" },
    ]);
    expect(
      maskKnownPublicEvidenceValues("cookie=known-value; unrelated=Bearer abc.def", [
        "known-value",
      ]),
    ).toBe("cookie=[masked]; unrelated=Bearer abc.def");
  });

  test("control cancellation timing fails closed on invalid or impossible event order", () => {
    expect(controlCancellationDurationMs(1_000, 1_125)).toBe(125);
    expect(controlCancellationTimelineMs(1_000, 1_125, 1_180)).toEqual({
      physicalQuiescenceMs: 125,
      replacementStartedMs: 180,
    });
    expect(() => controlCancellationDurationMs(1_000, 999)).toThrow("before its control commit");
    expect(() => controlCancellationTimelineMs(1_000, 1_200, 1_150)).toThrow(
      "started before physical quiescence",
    );
    expect(() => controlCancellationDurationMs(Number.NaN, 1_000)).toThrow("must be finite");
  });

  test("Pause audit exempts only the control plane's paused_recovery_settled status", () => {
    const attemptId = "11111111-1111-4111-8111-111111111111";
    const turnId = "22222222-2222-4222-8222-222222222222";
    const fences = (control: "Pause" | "Steer" = "Pause") =>
      new Map<string, CancelledPredecessorFence>([
        [attemptId, { control, controlRequestedSequence: 1_700, physicallyStoppedSequence: 1_713 }],
      ]);
    // Mirrors production: written in the same commit as attempt_quiesced (1713).
    const settlement = {
      sequence: 1_714,
      type: "session.status.changed" as const,
      payload: { status: "idle", reason: "paused_recovery_settled" },
      clientEventId: `opengeni:paused-recovery-settled:${attemptId}`,
      turnId,
      turnAttemptId: attemptId,
      turnAssociation: null,
    };
    const pause = fences();
    expect(() => assertCancelledPredecessorEvent(settlement, pause)).not.toThrow();

    // Only once per fenced attempt.
    expect(() =>
      assertCancelledPredecessorEvent({ ...settlement, sequence: 1_715 }, pause),
    ).toThrow("after Pause physical cancellation");

    const forbidden = [
      { ...settlement, payload: { status: "running" } },
      { ...settlement, payload: { status: "idle", reason: "completed" } },
      { ...settlement, clientEventId: null },
      { ...settlement, clientEventId: "opengeni:paused-recovery-settled:other" },
      { ...settlement, turnAssociation: "current" as const },
      { ...settlement, type: "agent.message.delta" as const },
    ];
    for (const event of forbidden) {
      expect(() => assertCancelledPredecessorEvent(event, fences())).toThrow(
        "after Pause physical cancellation",
      );
    }
    expect(() => assertCancelledPredecessorEvent(settlement, fences("Steer"))).toThrow(
      "after Steer physical cancellation",
    );
    expect(() =>
      assertCancelledPredecessorEvent(
        { ...settlement, type: "workspace.revision.captured" as const },
        fences(),
      ),
    ).toThrow("committed forbidden");
    expect(() =>
      assertCancelledPredecessorEvent(
        { ...settlement, turnAssociation: "late_rejected" as const, payload: {} },
        fences(),
      ),
    ).not.toThrow();
  });

  test("liveness polling bounds and retries a transient transport failure", async () => {
    const signals: AbortSignal[] = [];
    let calls = 0;
    const client = {
      async getStreamCapabilities(
        _workspaceId: string,
        _sessionId: string,
        options: { signal?: AbortSignal } = {},
      ) {
        if (options.signal) signals.push(options.signal);
        calls += 1;
        if (calls === 1) throw new DOMException("request timed out", "TimeoutError");
        return { liveness: "cold" } as never;
      },
    };

    await waitForSandboxLiveness(
      client,
      "10000000-0000-4000-8000-000000000001",
      "20000000-0000-4000-8000-000000000002",
      new Set(["cold"]),
      1_000,
      0,
      50,
    );

    expect(calls).toBe(2);
    expect(signals).toHaveLength(2);
  });

  test("treats a draining lease as dormant once the cold wait sees it", async () => {
    let calls = 0;
    const client = {
      async getStreamCapabilities() {
        calls += 1;
        return { liveness: calls === 1 ? "draining" : "cold" } as never;
      },
    };

    await waitForCold(
      client,
      "10000000-0000-4000-8000-000000000001",
      "20000000-0000-4000-8000-000000000002",
      1_000,
      0,
      50,
    );

    expect(calls).toBe(1);
    expect(isDormantSandboxLiveness("draining")).toBe(true);
    expect(isDormantSandboxLiveness("cold")).toBe(true);
    expect(isDormantSandboxLiveness("running")).toBe(false);
  });

  test("does not call a draining lease warm before deliberate wake completes", async () => {
    let calls = 0;
    const client = {
      async getStreamCapabilities() {
        calls += 1;
        return { liveness: calls === 1 ? "draining" : "warm" } as never;
      },
    };

    await waitForWarm(
      client,
      "10000000-0000-4000-8000-000000000001",
      "20000000-0000-4000-8000-000000000002",
      1_000,
      0,
      50,
    );

    expect(calls).toBe(2);
  });

  test("requires interactive scopes only from the dedicated canary principal", () => {
    const workspaceId = "10000000-0000-4000-8000-000000000001";
    const canary = accessContext(workspaceId, [
      "workspace:read",
      "sessions:create",
      "sessions:read",
      "sessions:control",
      "files:read",
      "files:write",
      "stream:view",
      "stream:acknowledge",
      "terminal:attach",
    ]);
    const probe = accessContext(workspaceId, [
      "workspace:read",
      "sessions:create",
      "sessions:read",
      "sessions:control",
    ]);

    expect(() => assertAcceptancePrincipalScopes(canary, probe, workspaceId)).not.toThrow();
    expect(() =>
      assertAcceptancePrincipalScopes(
        accessContext(workspaceId, [
          "workspace:read",
          "sessions:create",
          "sessions:read",
          "sessions:control",
        ]),
        probe,
        workspaceId,
      ),
    ).toThrow("acceptance workbench canary lacks: files:read");
    expect(() =>
      assertAcceptancePrincipalScopes(
        canary,
        accessContext(workspaceId, ["workspace:read", "sessions:create"]),
        workspaceId,
      ),
    ).toThrow("acceptance observability probe lacks: sessions:read");
  });

  test("the fixture and its verifier fail closed across the documented boundary matrix", () => {
    const marker = "OPENGENI_WORKBENCH_ACCEPTANCE_001";
    // The harness creates the repositories; the model only patches one file.
    const setup = fixtureSetupScript(marker);
    for (const required of [
      "web-linked",
      "nested/deep/repo",
      "\\303\\274ber \\316\\273.txt",
      "server-link.ts",
      "external-link",
      "external-dir",
      "node_modules",
      "chmod +x",
    ]) {
      expect(setup).toContain(required);
    }
    const prompt = fixturePrompt(marker);
    expect(prompt).toContain("apply_patch");
    expect(prompt).toContain(marker);
    expect(prompt).not.toContain("web-linked");

    const manifest = fixtureManifest(marker);
    expect(() => assertFixtureCapture(manifest, marker)).not.toThrow();

    manifest.repos.find((repo) => repo.root === "web")!.status = manifest.repos
      .find((repo) => repo.root === "web")!
      .status.filter((item) => item.path !== "renamed.txt");
    expect(() => assertFixtureCapture(manifest, marker)).toThrow("renamed fixture status drifted");
  });

  test("requires the exact fixture marker in a tool output", () => {
    const marker = "OPENGENI_WORKBENCH_ACCEPTANCE_001";
    const event = {
      type: "agent.toolCall.output",
      payload: { output: `setup complete\n${marker}\n` },
    } as never;
    expect(() => assertFixtureToolOutput([event], marker)).not.toThrow();
    expect(() =>
      assertFixtureToolOutput(
        [{ type: "agent.message.completed", payload: { text: marker } } as never],
        marker,
      ),
    ).toThrow("acceptance fixture command did not emit its exact marker");
  });

  describe("fixture model patch proof", () => {
    const marker = "OPENGENI_WORKBENCH_ACCEPTANCE_001";
    const turn = { turnId: "turn-1", turnAttemptId: "attempt-1" };
    const patch = [
      "*** Begin Patch",
      "*** Update File: api/server.ts",
      "@@",
      '-export const marker = "BASE";',
      "-export const status = 200;",
      `+export const marker = "${marker}";`,
      "+export const status = 204;",
      "*** End Patch",
    ].join("\n");
    const fileText = `export const marker = "${marker}";\nexport const status = 204;\n`;
    const readOutput = `Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n${fileText}`;
    const inspection = "pwd; rg --files -g AGENTS.md -g server.ts -g '!node_modules' -g '!vendor'";
    type Call = { name: string; arguments: Record<string, unknown>; output: string };
    const transcript = (calls: Call[]) => {
      let sequence = 0;
      const event = (type: string, payload: Record<string, unknown>, owned = true) => ({
        id: `event-${++sequence}`,
        type,
        sequence,
        ...(owned ? turn : {}),
        payload,
      });
      const events: any[] = [
        event("user.message", { text: "patch it" }, false),
        event("turn.started", { triggerEventId: "event-1" }),
      ];
      calls.forEach((call, index) => {
        const id = `call-${index}`;
        events.push(
          event("agent.toolCall.created", {
            id,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          }),
        );
        events.push(event("agent.toolCall.output", { id, output: call.output }));
      });
      events.push(event("turn.completed", {}));
      return () => assertFixtureModelPatch(events as never, marker, "event-1");
    };
    const inspect: Call = {
      name: "exec_command",
      arguments: { cmd: inspection },
      output: "Chunk ID: a\nProcess exited with code 0\nOutput:\n/workspace\napi/server.ts\n",
    };
    const read: Call = {
      name: "exec_command",
      arguments: { cmd: "cat api/server.ts" },
      output: readOutput,
    };
    const patchThen = (then: string, output = readOutput): Call => ({
      name: "apply_patch",
      arguments: { patch, then },
      output: `Patch applied.\n\nthen:\n${output}`,
    });
    const plainPatch: Call = {
      name: "apply_patch",
      arguments: { patch },
      output: "Patch applied.",
    };

    test("accepts a patch followed by a separate verification read", () => {
      expect(transcript([plainPatch, read])).not.toThrow();
      expect(transcript([inspect, plainPatch, read])).not.toThrow();
    });

    test("accepts apply_patch's then command as the verification read", () => {
      expect(transcript([patchThen("cat api/server.ts")])).not.toThrow();
      expect(transcript([inspect, patchThen("cat /workspace/api/server.ts")])).not.toThrow();
      expect(transcript([inspect, patchThen("cat api/server.ts"), read])).not.toThrow();
    });

    test("rejects a then command that is not the exact verification read", () => {
      const thenError = "fixture apply_patch then command is not a successful verification read";
      expect(transcript([patchThen("cat api/server.ts; touch x")])).toThrow(thenError);
      expect(
        transcript([
          patchThen(
            "cat api/server.ts",
            "Chunk ID: a\nProcess exited with code 1\nOutput:\n" + fileText,
          ),
        ]),
      ).toThrow(thenError);
      for (const note of [
        "not run because this command needs approval; run it with exec_command.",
        "not run because shell commands are unavailable in this session.",
        "the command could not be run (refused). The patch was applied; check the workspace before running the command again with exec_command.",
      ]) {
        expect(
          transcript([
            {
              name: "apply_patch",
              arguments: { patch, then: "cat api/server.ts" },
              output: `Patch applied.\n\nthen: ${note}`,
            },
          ]),
        ).toThrow(thenError);
      }
      expect(
        transcript([
          {
            name: "apply_patch",
            arguments: { patch, then: "cat api/server.ts" },
            output: "Error: hunk failed\n\nthen: not run because the patch did not apply.",
          },
        ]),
      ).toThrow("fixture lacks successful apply_patch proof");
      expect(
        transcript([
          {
            name: "apply_patch",
            arguments: { patch, then: 7 },
            output: "Patch applied.\n\nthen: not run: `then` must be a string command.",
          },
        ]),
      ).toThrow(thenError);
      expect(
        transcript([{ ...plainPatch, output: "Updated api/server.ts: Patch applied." }, read]),
      ).toThrow("fixture lacks successful apply_patch proof");
      expect(
        transcript([{ ...plainPatch, arguments: { patch, extra: "cat api/server.ts" } }, read]),
      ).toThrow("fixture lacks successful apply_patch proof");
    });

    test("still rejects a missing read, a bad later read and extra calls", () => {
      expect(transcript([plainPatch])).toThrow("fixture lacks successful");
      expect(
        transcript([patchThen("cat api/server.ts"), { ...read, arguments: { cmd: "cat x" } }]),
      ).toThrow("fixture lacks successful read-only verification after its patch");
      expect(transcript([plainPatch, read, read])).toThrow(
        "fixture contains extra or unowned mutation-capable calls",
      );
      expect(transcript([plainPatch, plainPatch, read])).toThrow("fixture");
      expect(transcript([patchThen("cat api/server.ts"), patchThen("cat api/server.ts")])).toThrow(
        "fixture",
      );
      expect(
        transcript([{ ...read, arguments: { cmd: "touch x" } }, patchThen("cat api/server.ts")]),
      ).toThrow("invalid pre-patch inspection");
    });
  });
});

describe("touch target acceptance", () => {
  // The check runs in the page; these stand-ins give it a tiny laid-out page.
  function judge(coveredInert: boolean) {
    const box = (left: number) =>
      ({ left, top: 100, width: 44, height: 32, right: left + 44, bottom: 132 }) as DOMRect;
    const control = (label: string, left: number, inert: boolean) => {
      const element = {
        textContent: label,
        getAttribute: (name: string) => (name === "aria-label" ? label : null),
        getBoundingClientRect: () => box(left),
        closest: (selector: string) => (selector === "[inert]" && inert ? {} : null),
        contains: (other: unknown): boolean => other === element,
      };
      return element;
    };
    // Covered by an overlay, as the chat is under the open mobile workspace.
    const covered = control("Session activity", 0, coveredInert);
    // Its invisible tap area reaches 44 px around it.
    const extended = control("Extended", 100, false);
    // Only its 32 px painted box takes a tap.
    const painted = control("Painted", 200, false);
    const overlay = { contains: () => false };
    const elementFromPoint = (x: number, y: number) => {
      if (x < 90) return overlay;
      if (x < 190) return extended;
      return y >= 100 && y <= 132 ? painted : overlay;
    };
    const page = globalThis as Record<string, unknown>;
    const previous = { document: page.document, getComputedStyle: page.getComputedStyle };
    page.document = {
      querySelectorAll: () => [covered, extended, painted],
      elementFromPoint,
    };
    page.getComputedStyle = () => ({ display: "inline-flex", visibility: "visible" });
    try {
      return findUndersizedTouchTargets().map((target) => target.label);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete page[name];
        else page[name] = value;
      }
    }
  }

  test("judges reachable controls by what a tap reaches and skips inert content", () => {
    expect(judge(true)).toEqual(["Painted"]);
    expect(judge(false)).toEqual(["Session activity", "Painted"]);
  });
});

function accessContext(
  workspaceId: string,
  permissions: AccessContext["workspaceGrants"][number]["permissions"],
): AccessContext {
  return {
    mode: "managed",
    subjectId: "acceptance:test",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId,
        accountId: "20000000-0000-4000-8000-000000000002",
        subjectId: "acceptance:test",
        permissions,
      },
    ],
    defaultAccountId: "20000000-0000-4000-8000-000000000002",
    defaultWorkspaceId: workspaceId,
  };
}

function fixtureManifest(marker: string): WorkspaceCaptureManifest {
  const content = new Map<string, Uint8Array>([
    [
      "api/server.ts",
      Buffer.from(`export const marker = "${marker}";\nexport const status = 204;\n`),
    ],
    ["api/notes.txt", Buffer.from(`untracked ${marker}\n`)],
    ["api/empty.txt", Buffer.alloc(0)],
    ["api/binary.dat", Buffer.from([0, 1, 254, 255])],
    ["api/signed-preview.txt", Buffer.alloc(307_200, "s")],
    ["api/run.sh", Buffer.from(`#!/bin/sh\necho ${marker}\n`)],
    [
      "api/server-link.ts",
      Buffer.from(`export const marker = "${marker}";\nexport const status = 204;\n`),
    ],
    ["api/über λ.txt", Buffer.from(`unicode ${marker}\n`)],
    ["web/app.js", Buffer.from(`console.log("staged and unstaged ${marker}");\n`)],
    ["web/renamed.txt", Buffer.from("rename me\n")],
    ["web-linked/worktree-marker.txt", Buffer.from(`linked ${marker}\n`)],
    ["nested/deep/repo/deep.txt", Buffer.from(`deep ${marker}\n`)],
  ]);
  const file = (
    path: string,
    status: WorkspaceCaptureManifest["files"][number]["status"] = "modified",
  ): WorkspaceCaptureManifest["files"][number] => {
    const bytes = content.get(path)!;
    return {
      path,
      status,
      hash: hash(bytes),
      baseHash: null,
      contentRef: `fixture/${encodeURIComponent(path)}`,
      sizeBytes: bytes.byteLength,
      isBinary: path === "api/binary.dat",
      tooLarge: false,
      deleted: false,
    };
  };
  const diff = (
    path: string,
    text: string,
  ): WorkspaceCaptureManifest["repos"][number]["diff"][number] => ({
    path,
    oldPath: null,
    status: path.startsWith("external-") ? "untracked" : "modified",
    isBinary: false,
    isImage: false,
    additions: 1,
    deletions: 0,
    truncated: false,
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        header: "@@ -0,0 +1 @@",
        lines: [{ type: "add", oldNo: null, newNo: 1, text }],
      },
    ],
  });
  const status = (
    path: string,
    index: WorkspaceCaptureManifest["repos"][number]["status"][number]["index"],
    worktree: WorkspaceCaptureManifest["repos"][number]["status"][number]["worktree"],
    oldPath: string | null = null,
  ) => ({ path, oldPath, index, worktree, isConflicted: false });
  const repo = (
    root: string,
    statuses: WorkspaceCaptureManifest["repos"][number]["status"],
    diffs: WorkspaceCaptureManifest["repos"][number]["diff"] = [],
  ): WorkspaceCaptureManifest["repos"][number] => ({
    root,
    head: "main",
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    status: statuses,
    diff: diffs,
  });
  const treeNode = (
    path: string,
    type: WorkspaceCaptureManifest["treeIndex"]["type"] = "file",
    mode = 0o644,
  ): WorkspaceCaptureManifest["treeIndex"] => ({
    name: path.split("/").at(-1)!,
    path,
    type,
    sizeBytes: type === "dir" ? null : 1,
    mtimeMs: 1,
    mode,
    truncated: false,
  });

  return {
    version: 1,
    revision: 1,
    capturedAt: "2026-07-16T00:00:00.000Z",
    turnId: null,
    leaseEpoch: 1,
    treeIndex: {
      ...treeNode("", "dir", 0o755),
      children: [
        treeNode("api/server-link.ts", "symlink"),
        treeNode("api/external-link", "symlink"),
        treeNode("api/external-dir", "symlink"),
        treeNode("api/run.sh", "file", 0o755),
        treeNode("api/über λ.txt"),
      ],
    },
    treeTruncated: false,
    repos: [
      repo(
        "api",
        [
          status("server.ts", null, "modified"),
          status("notes.txt", null, "untracked"),
          status("external-link", null, "untracked"),
          status("external-dir", null, "untracked"),
        ],
        [
          diff("server.ts", marker),
          diff("external-link", `/tmp/opengeni-${marker}`),
          diff("external-dir", `/tmp/opengeni-dir-${marker}`),
        ],
      ),
      repo("web", [
        status("app.js", "modified", "modified"),
        status("renamed.txt", "renamed", null, "old-name.txt"),
        status("deleted.txt", "deleted", null),
      ]),
      repo("web-linked", [status("worktree-marker.txt", null, "untracked")]),
      repo("nested/deep/repo", [status("deep.txt", null, "modified")]),
    ],
    files: [
      file("api/server.ts"),
      file("api/notes.txt", "untracked"),
      file("api/empty.txt", "untracked"),
      file("api/binary.dat", "untracked"),
      file("api/signed-preview.txt", "untracked"),
      {
        path: "api/too-large.bin",
        status: "untracked",
        hash: null,
        baseHash: null,
        contentRef: null,
        sizeBytes: 5 * 1024 * 1024,
        isBinary: true,
        tooLarge: true,
        deleted: false,
      },
      file("api/run.sh"),
      file("api/server-link.ts", "untracked"),
      file("api/über λ.txt", "untracked"),
      file("web/app.js"),
      file("web/renamed.txt", "renamed"),
      {
        path: "web/deleted.txt",
        status: "deleted",
        hash: null,
        baseHash: null,
        contentRef: null,
        sizeBytes: 0,
        isBinary: false,
        tooLarge: false,
        deleted: true,
      },
      file("web-linked/worktree-marker.txt", "untracked"),
      file("nested/deep/repo/deep.txt"),
    ],
    stats: {
      repoCount: 4,
      fileCount: 14,
      additions: 1,
      deletions: 1,
      totalBytes: 1,
      tooLargeCount: 1,
      binaryCount: 1,
      treeEntryCount: 4,
      treeTruncated: false,
      durationMs: 1,
    },
  };
}

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function captureApiRegionalProbeRequest(): CaptureApiRegionalProbeRequest {
  return {
    schemaVersion: "opengeni/workbench-capture-api-regional-probe-request/v1",
    apiUrl: "https://app.example.com",
    environment: "production",
    sourceSha: "a".repeat(40),
    runId: "production-12345-1",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    sessionId: "22222222-2222-4222-8222-222222222222",
    captureRevision: 7,
    captureTurnId: "33333333-3333-4333-8333-333333333333",
    repetitions: 100,
    region: "northeurope",
    apiImage: `registry.example.com/opengeni-api:candidate-${"a".repeat(40)}@sha256:${"b".repeat(64)}`,
    cookieHeader: "better-auth.session_token=secret-cookie",
  };
}

function captureApiRegionalProbeResult(request: CaptureApiRegionalProbeRequest) {
  return {
    schemaVersion: "opengeni/workbench-capture-api-regional-probe/v1" as const,
    apiOrigin: new URL(request.apiUrl).origin,
    environment: request.environment,
    sourceSha: request.sourceSha,
    runId: request.runId,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    captureRevision: request.captureRevision,
    captureTurnId: request.captureTurnId,
    sampleCount: request.repetitions,
    region: request.region,
    apiImage: request.apiImage,
    decodedBytes: 4096,
    contentEncoding: "gzip" as const,
    samplesMs: Array(request.repetitions).fill(12.5),
  };
}
