import { describe, expect, test } from "bun:test";
import {
  INTERACTION_PROTOCOL_VERSION,
  type BrowserActionReceipt,
  type BrowserActionRequest,
  type BrowserSessionMutationResponse,
  type ComputerActionReceipt,
  type ComputerActionRequest,
  type InteractionInterventionMutationResponse,
} from "@opengeni/contracts";
import { createObservability } from "@opengeni/observability";
import {
  agentErrorToControlError,
  BrowserControlRequestError,
  offlineAgentError,
} from "@opengeni/runtime/sandbox";
import type { AppDependencies } from "@opengeni/core";
import { Hono } from "hono";
import { installFallbackHandlers } from "../src/http/fallback-handlers";
import { interactionControlApiError } from "../src/http/interaction-control-error";
import { installRequestCompletionLog } from "../src/http/request-log";
import {
  rejectedTargetTelemetryKey,
  rejectedWorkspaceTelemetryKey,
} from "../src/http/rejection-telemetry";
import {
  initializeInteractionRouteMetrics,
  interactionFailureReasonFromError,
  markAutomatedInteractionAttachment,
  observeBrowserActionResult,
  observeComputerActionResult,
  observeInteractionRouteOutcome,
  observeInterventionMutation,
  observeLifecycleControllerFailure,
  observeLifecycleResult,
} from "../src/interaction-metrics";

const settings = {
  serviceName: "opengeni",
  environment: "test",
  deploymentRevision: "revision-test",
  observabilityStructuredLogs: false,
  observabilityMetricsEnabled: true,
  observabilityOtlpEndpoint: "",
  observabilityOtlpHeaders: "",
};

describe("operations refused by an offline machine", () => {
  const offlineSeries = async (observability: ReturnType<typeof createObservability>) =>
    (await observability.prometheusMetrics())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_interaction_offline_operations_total{"));

  test("each machine counts under its own fixed group, and an unknown one under other", async () => {
    const observability = createObservability(settings, { component: "api" });
    initializeInteractionRouteMetrics(observability);
    const start = await offlineSeries(observability);
    expect(start.length).toBeGreaterThan(0);
    expect(start.every((line) => line.endsWith(" 0"))).toBe(true);

    const app = new Hono();
    installRequestCompletionLog(
      { settings } as unknown as AppDependencies,
      app,
      observability,
      new WeakMap(),
      () => undefined,
    );
    installFallbackHandlers(app, {} as never, new WeakMap(), () => undefined);
    const browser = "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId";
    const refuse = (machine: string | undefined) => {
      throw interactionControlApiError(
        agentErrorToControlError(offlineAgentError("offline", true), null, machine ?? null),
        "browser",
        "read",
      )!;
    };
    app.get(`${browser}/targets`, (context) => refuse(context.req.query("machine")));
    app.post(`${browser}/attachments`, (context) => {
      markAutomatedInteractionAttachment(context);
      return refuse("machine-a");
    });

    const at = "http://api.test/v1/workspaces/workspace-a/browser-sessions";
    for (const path of [
      "browser-1/targets?machine=machine-a",
      "browser-2/targets?machine=machine-a",
      "browser-3/targets?machine=machine-b",
      "browser-4/targets",
    ]) {
      expect((await app.request(`${at}/${path}`)).status).toBe(503);
    }
    // A program attaching to a live view stays out, as in the alert.
    expect((await app.request(`${at}/browser-1/attachments`, { method: "POST" })).status).toBe(503);

    const lines = await offlineSeries(observability);
    expect(lines).toHaveLength(start.length);
    const counted = lines
      .filter((line) => !line.endsWith(" 0"))
      .map((line) => ({
        operation: /operation="([^"]+)"/.exec(line)![1],
        group: /machine_group="([^"]+)"/.exec(line)![1],
        count: Number(line.split(" ").at(-1)),
      }));
    expect(counted.every(({ operation }) => operation === "observe")).toBe(true);
    expect(counted.find(({ group }) => group === "other")?.count).toBe(1);
    expect(
      counted
        .filter(({ group }) => group !== "other")
        .map(({ count }) => count)
        .sort(),
    ).toEqual([1, 2]);
    const metrics = await observability.prometheusMetrics();
    expect(metrics).not.toContain("machine-a");
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="semantic"[^}]*reason="control_agent_offline"[^}]*\} 4\b/,
    );
  });
});

describe("interaction metrics projection", () => {
  test("a wait and a click have distinct reasons, one metric and one log attribution each, even on HTTP 200", async () => {
    const observability = createObservability(settings, { component: "api" });
    const route = "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/actions";
    const target = "/v1/workspaces/workspace-a/browser-sessions/browser-a";
    const app = new Hono();
    const failures: unknown[] = [];
    app.use("*", async (context, next) => {
      await next();
      failures.push(
        observeInteractionRouteOutcome(observability, {
          context,
          method: "POST",
          route,
          status: context.res.status,
          durationMs: 5,
        }),
      );
    });
    app.post(route, (context) => {
      const scenario = context.req.query("scenario");
      const locator = { kind: "ref", ref: "private-locator" } as const;
      const click = scenario === "click";
      observeBrowserActionResult(
        observability,
        performance.now(),
        browserRequest(
          click ? { type: "click", locator } : { type: "wait", condition: "visible", locator },
        ),
        actionReceipt(
          "browser",
          "failed",
          click ? "locator_not_found" : "timeout",
        ) as BrowserActionReceipt,
        scenario === "unmet" ? "locator_condition_unmet" : null,
        context,
      );
      return context.json({});
    });
    for (const scenario of ["unmet", "click", "driver"]) {
      await app.request(`${target}/actions?scenario=${scenario}`, { method: "POST" });
    }
    const reasons = ["locator_condition_unmet", "locator_not_found", "timeout"];
    expect(failures).toEqual(
      reasons.map((interactionReason) => ({
        op: "browser.act",
        outcome: "failed",
        interactionReason,
        interactionWorkspaceKey: rejectedWorkspaceTelemetryKey("workspace-a"),
        interactionTargetKey: rejectedTargetTelemetryKey(target),
      })),
    );
    const series = (await observability.prometheusMetrics())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_interaction_operations_total{"));
    expect(series).toHaveLength(3);
    for (const reason of reasons)
      expect(
        series.some((line) => line.includes(`reason="${reason}"`) && line.endsWith(" 1")),
      ).toBe(true);
    expect(series.join("\n")).not.toMatch(/private-locator|workspace-a|browser-a|wsk_|tgt_/);
  });

  test("a failed create names its allocated session, but a replay or success does not log a failure", async () => {
    const observability = createObservability(settings, { component: "api" });
    const route = "/v1/workspaces/:workspaceId/browser-sessions";
    const path = "/v1/workspaces/workspace-a/browser-sessions";
    const app = new Hono();
    const failures: unknown[] = [];
    app.post(route, (context) => {
      const completed = context.req.query("type") === "success";
      const response = {
        operation: {
          resourceKind: "browser_session",
          resourceId: "browser-b",
          kind: "create",
          state: completed ? "completed" : "failed",
          error: completed ? null : { code: "driver_failed" },
          replayed: context.req.query("type") === "replay",
        },
      } as BrowserSessionMutationResponse;
      observeLifecycleResult(observability, performance.now(), response, context);
      failures.push(
        observeInteractionRouteOutcome(observability, {
          context,
          method: "POST",
          route,
          status: 200,
          durationMs: 5,
        }),
      );
      return context.json({});
    });
    for (const type of ["failure", "replay", "success"])
      await app.request(`${path}?type=${type}`, { method: "POST" });
    expect(failures).toEqual([
      {
        op: "browser.create",
        outcome: "failed",
        interactionReason: "driver_failed",
        interactionWorkspaceKey: rejectedWorkspaceTelemetryKey("workspace-a"),
        interactionTargetKey: rejectedTargetTelemetryKey(`${path}/browser-b`),
      },
      undefined,
      undefined,
    ]);
  });

  test("a refused create logs the controller's content-free driver cause", () => {
    const observed: string[] = [];
    const warn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const observability = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "api" },
      );
      observeLifecycleControllerFailure(
        observability,
        "computer.create",
        new BrowserControlRequestError(
          500,
          {
            code: "driver_failed",
            message: "interaction controller request failed",
            retryable: false,
          },
          { errorClass: "SQLiteError", frame: "open" },
        ),
      );
    } finally {
      console.warn = warn;
    }
    expect(observed).toHaveLength(1);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      level: "warn",
      message: "Interaction controller refused a create",
      errorClass: "InteractionControllerOperationError",
      errorCode: "interaction_controller_create_refused",
      op: "computer.create",
      outcome: "failed",
      causeName: "BrowserControlRequestError",
      causeCode: "driver_failed",
      causeStatus: 500,
      causeDriverClass: "SQLiteError",
      causeDriverFrame: "open",
    });
  });

  test("classifies semantic, keyboard, clipboard, permission, coordinate, and stale outcomes", async () => {
    const observability = createObservability(settings, { component: "api" });
    const browserReceipt = actionReceipt("browser", "completed") as BrowserActionReceipt;
    const staleComputerReceipt = actionReceipt(
      "computer",
      "failed",
      "target_stale",
    ) as ComputerActionReceipt;

    observeBrowserActionResult(
      observability,
      performance.now(),
      browserRequest({ type: "click", locator: { kind: "ref", ref: "node-1" } }),
      browserReceipt,
    );
    observeBrowserActionResult(
      observability,
      performance.now(),
      browserRequest({ type: "press", key: "Enter" }),
      browserReceipt,
    );
    observeBrowserActionResult(
      observability,
      performance.now(),
      browserRequest({ type: "clipboard", operation: "copy" }),
      browserReceipt,
    );
    observeBrowserActionResult(
      observability,
      performance.now(),
      browserRequest({ type: "permission", permission: "geolocation", setting: "denied" }),
      browserReceipt,
    );
    observeComputerActionResult(
      observability,
      performance.now(),
      computerRequest({
        type: "pointer",
        frameId: "frame-1",
        action: "click",
        x: 10,
        y: 20,
      }),
      staleComputerReceipt,
    );

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="semantic"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="keyboard"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="clipboard"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="permission"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="coordinate"[^}]*operation="act"[^}]*outcome="stale"[^}]*resource="computer"[^}]*\} 1\b/,
    );
  });

  test("does not inflate lifecycle or intervention metrics on idempotent replay", async () => {
    const observability = createObservability(settings, { component: "api" });
    const lifecycle = {
      operation: {
        resourceKind: "browser_session",
        kind: "create",
        state: "completed",
        error: null,
        replayed: true,
      },
    } as unknown as BrowserSessionMutationResponse;
    const intervention = {
      replayed: true,
      intervention: {
        kind: "mfa",
        status: "completed",
        createdAt: "2026-08-10T12:00:00.000Z",
        settledAt: "2026-08-10T12:00:01.000Z",
      },
    } as unknown as InteractionInterventionMutationResponse;

    observeLifecycleResult(observability, performance.now(), lifecycle);
    observeInterventionMutation(observability, intervention);

    const metrics = await observability.prometheusMetrics();
    expect(metrics).not.toContain("opengeni_interaction_operations_total");
    expect(metrics).not.toContain("opengeni_interaction_interventions_total");
  });

  test("names why an action failed or its outcome is unknown, website failures apart", async () => {
    const observability = createObservability(settings, { component: "api" });
    const navigate = browserRequest({ type: "navigate", url: "https://example.test/" });
    // A website that never answered: the controller's reason beside the
    // receipt names it, not the generic outcome_unknown.
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "outcome_unknown", "outcome_unknown") as BrowserActionReceipt,
      "destination_not_answered",
    );
    // The specific failure behind a generic outcome_unknown.
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "outcome_unknown", "outcome_unknown") as BrowserActionReceipt,
      "timeout",
    );
    // Without a reason, an outcome_unknown keeps its own error code.
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "outcome_unknown", "controller_lost") as BrowserActionReceipt,
    );
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "outcome_unknown", "tab_not_responding") as BrowserActionReceipt,
    );
    // A reason from another process is checked against the closed set.
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "failed", "driver_failed") as BrowserActionReceipt,
      "https://example.test/" as never,
    );
    // A completed action has no failure reason, whatever was passed.
    observeBrowserActionResult(
      observability,
      performance.now(),
      navigate,
      actionReceipt("browser", "completed") as BrowserActionReceipt,
      "destination_not_answered",
    );

    const metrics = await observability.prometheusMetrics();
    const count = (outcome: string, reason: string) =>
      new RegExp(
        `opengeni_interaction_operations_total\\{[^}]*outcome="${outcome}"[^}]*reason="${reason}"[^}]*\\} 1\\b`,
      );
    expect(metrics).toMatch(count("outcome_unknown", "destination_not_answered"));
    expect(metrics).toMatch(count("outcome_unknown", "timeout"));
    expect(metrics).toMatch(count("outcome_unknown", "controller_lost"));
    expect(metrics).toMatch(count("outcome_unknown", "tab_not_responding"));
    expect(metrics).toMatch(count("failed", "driver_failed"));
    expect(metrics).toMatch(count("completed", "none"));
    expect(metrics).not.toMatch(/outcome="outcome_unknown"[^}]*reason="none"/);
    expect(metrics).not.toMatch(/opengeni_interaction_operations_total\{[^}]*reason="unknown"/);
  });

  test("names a website failure behind a refused tab open", async () => {
    const observability = createObservability(settings, { component: "api" });
    const route = "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets";
    const refused = (failureReason: "destination_not_answered" | null) =>
      new BrowserControlRequestError(
        504,
        { code: "timeout", message: "server did not respond", retryable: true },
        null,
        failureReason,
      );
    // The API's HTTP error wraps the controller's refusal.
    const wrapped = new Error("route failed", { cause: refused("destination_not_answered") });
    expect(interactionFailureReasonFromError(wrapped)).toBe("destination_not_answered");
    expect(interactionFailureReasonFromError(refused(null))).toBeNull();
    expect(interactionFailureReasonFromError(new Error("other"))).toBeNull();
    expect(interactionFailureReasonFromError(undefined)).toBeNull();
    for (const [failureReason, method] of [
      [interactionFailureReasonFromError(wrapped), "POST"],
      [null, "POST"],
    ] as const) {
      observeInteractionRouteOutcome(observability, {
        method,
        route,
        status: 504,
        durationMs: 20_000,
        rejectionReason: "unclassified",
        failureReason,
      });
    }
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*operation="open_target"[^}]*outcome="failed"[^}]*reason="destination_not_answered"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*operation="open_target"[^}]*outcome="failed"[^}]*reason="timeout"[^}]*\} 1\b/,
    );
  });
});

function browserRequest(action: BrowserActionRequest["action"]): BrowserActionRequest {
  return {
    operationId: "00000000-0000-4000-8000-000000000001",
    targetId: "target-1",
    expectedTargetGeneration: "generation-1",
    expectedDocumentGeneration: "document-1",
    expectedFrameId: null,
    action,
  };
}

function computerRequest(action: ComputerActionRequest["action"]): ComputerActionRequest {
  return {
    operationId: "00000000-0000-4000-8000-000000000002",
    targetId: "target-1",
    expectedTargetGeneration: "generation-1",
    expectedObservationId: "observation-1",
    expectedFrameId: action.type === "pointer" ? action.frameId : null,
    action,
  };
}

function actionReceipt(
  resource: "browser" | "computer",
  state: BrowserActionReceipt["state"],
  errorCode?: NonNullable<BrowserActionReceipt["error"]>["code"],
): BrowserActionReceipt | ComputerActionReceipt {
  const receipt = {
    protocolVersion: INTERACTION_PROTOCOL_VERSION,
    operationId: "00000000-0000-4000-8000-000000000003",
    controllerGeneration: "generation-1",
    targetId: "target-1",
    state,
    dispatchedAt: "2026-08-10T12:00:00.000Z",
    settledAt: "2026-08-10T12:00:00.100Z",
    observation: null,
    error: errorCode ? { code: errorCode, message: "bounded failure", retryable: false } : null,
  };
  return resource === "browser"
    ? { ...receipt, browserSessionId: "00000000-0000-4000-8000-000000000004" }
    : { ...receipt, computerSessionId: "00000000-0000-4000-8000-000000000005" };
}
