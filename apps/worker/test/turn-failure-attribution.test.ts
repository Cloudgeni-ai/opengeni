import {
  attributedTurnRecoveryCause,
  recordSettledTurnFailureOrigin,
  settlingTurnFailureOrigin,
  turnFailureOriginMetricFields,
} from "../src/activities/agent-turn/failure-attribution";
import { expect, test } from "bun:test";

/** The origin of settled events alone, with no tool-server evidence. */
const settledTurnFailureOrigin = (
  billing: Parameters<typeof settlingTurnFailureOrigin>[1],
  turnStatus: string,
  events: Parameters<typeof settlingTurnFailureOrigin>[3],
) => settlingTurnFailureOrigin({}, billing, turnStatus, events);

/** Settlement as claim.ts runs it: one origin for the record and the metric. */
const settle = (
  control: Parameters<typeof recordSettledTurnFailureOrigin>[0],
  billing: Parameters<typeof settlingTurnFailureOrigin>[1],
  turnStatus: string,
  events: Parameters<typeof settlingTurnFailureOrigin>[3],
) =>
  recordSettledTurnFailureOrigin(
    control,
    settlingTurnFailureOrigin(control, billing, turnStatus, events),
  );

test("a tool retry caused by a customer's own tool server is theirs; other causes keep theirs", () => {
  const customer = { customerToolServerFailure: true };
  const ours = { customerToolServerFailure: false };
  expect(attributedTurnRecoveryCause("tool", customer)).toBe("customer_tool_server");
  expect(attributedTurnRecoveryCause("tool", ours)).toBe("tool");
  expect(attributedTurnRecoveryCause("tool", {})).toBe("tool");
  for (const cause of ["provider", "sandbox", "worker", "other"] as const)
    expect(attributedTurnRecoveryCause(cause, customer)).toBe(cause);
});
import { APIError } from "openai";
import { failureOrigin, createObservability, type FailureOrigin } from "@opengeni/observability";
import { CompactionProviderResponseError } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { compactionFailureTurnEventPayload } from "../src/activities/agent-turn/errors/compaction";
import { runtimeMetricsHooksForObservability } from "../src/observability-metrics/runtime-hooks";
import { TurnLifecycleMetrics } from "../src/observability-metrics/turn-lifecycle";

test("production quota payload excludes customer quota but keeps deployment quota and uncertain transport", () => {
  const quota = agentRunFailurePayload({
    status: 429,
    message: "Rate limit exceeded: free-models-per-day",
  });
  expect(quota.code).toBe("provider_quota_exhausted");
  expect(failureOrigin({ customerManaged: true, outcome: "failed", code: quota.code })).toBe(
    "customer_provider",
  );
  expect(failureOrigin({ customerManaged: false, outcome: "failed", code: quota.code })).toBe(
    "platform",
  );
  for (const error of [
    new Error("Connection error."),
    new Error("Request timed out."),
    { status: 400, message: "Invalid tool name" },
  ]) {
    const payload = agentRunFailurePayload(error);
    expect(failureOrigin({ customerManaged: true, outcome: "failed", code: payload.code })).toBe(
      "platform",
    );
  }
});

test("model response instrumentation separates customer HTTP quota from platform defects", async () => {
  const obs = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(obs);
  for (const [provider, httpStatus] of [
    ["organization-openrouter", 429],
    ["azure-sol", 429],
    ["organization-openrouter", 400],
  ] as const) {
    hooks.onModelCall!({ provider, outcome: "failed", httpStatus, durationSeconds: 1 });
  }
  const lines = (await obs.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_model_calls_total{"));
  expect(lines).toHaveLength(3);
  expect(lines.filter((line) => line.includes('failure_origin="customer_provider"'))).toHaveLength(
    1,
  );
  expect(lines.filter((line) => line.includes('failure_origin="platform"'))).toHaveLength(2);
});

test("a customer's compatible endpoint that cannot be reached is not a platform failure", async () => {
  const obs = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(obs);
  const provider = "organization-compatible-6e55ba3e-4945-4edc-8a39-cb0bb9e1a624";
  hooks.onModelCall!({ provider, outcome: "failed", transportFailure: true, durationSeconds: 1 });
  hooks.onModelCall!({ provider, outcome: "failed", httpStatus: 408, durationSeconds: 1 });
  hooks.onModelCall!({ provider, outcome: "failed", httpStatus: 400, durationSeconds: 1 });
  hooks.onModelCall!({
    provider: "organization-openrouter",
    outcome: "failed",
    transportFailure: true,
    durationSeconds: 1,
  });
  const lines = (await obs.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_model_calls_total{"));
  const customer = lines.filter(
    (line) => line.includes(provider) && line.includes('failure_origin="customer_provider"'),
  );
  expect(customer.map((line) => Number(line.split(" ").at(-1)))).toEqual([2]);
  expect(
    lines.filter((line) => line.includes(provider) && line.includes('failure_origin="platform"')),
  ).toHaveLength(1);
  expect(
    lines.filter(
      (line) =>
        line.includes("organization-openrouter") && line.includes('failure_origin="platform"'),
    ),
  ).toHaveLength(1);
});

test("settlement uses frozen payer rather than external metering and actual terminal evidence", () => {
  // The organization's plan refusing a sandbox is not a platform failure,
  // even on a deployment-paid model.
  for (const code of ["sandbox_compute_unavailable", "sandbox_card_required"]) {
    expect(
      settledTurnFailureOrigin({ upstreamPayer: "deployment", metering: "external" }, "failed", [
        { type: "turn.failed", payload: { code } },
      ]),
    ).toBe("customer_plan");
  }
  const events = [{ type: "turn.failed", payload: { code: "provider_quota_exhausted" } }];
  for (const metering of ["external", "opengeni_credits"] as const) {
    expect(
      settledTurnFailureOrigin({ upstreamPayer: "deployment", metering }, "failed", events),
    ).toBe("platform");
  }
  for (const upstreamPayer of ["workspace", "organization", "connected_subscription"] as const) {
    const billing = { upstreamPayer, metering: "external" as const };
    expect(settledTurnFailureOrigin(billing, "failed", events)).toBe("customer_provider");
    expect(settledTurnFailureOrigin(billing, "failed", [])).toBe("platform");
    expect(settledTurnFailureOrigin(billing, "completed", events)).toBe("none");
    expect(
      settledTurnFailureOrigin(billing, "failed", [
        { type: "turn.failed", payload: { code: "provider_unavailable" } },
      ]),
    ).toBe("platform");
    // The provider's own error event named the fault, as in provider_stream_failed.
    expect(
      settledTurnFailureOrigin(billing, "failed", [
        {
          type: "turn.failed",
          payload: { code: "provider_unavailable", providerErrorCode: "server_error" },
        },
      ]),
    ).toBe("customer_provider");
  }
});

// The production OpenRouter refusal for an account restricted to its own provider keys.
const BYOK_MESSAGE =
  "No endpoints found that can be served by your own provider keys. This workspace is restricted to BYOK capacity and has no provider key eligible for this request. Add provider keys at https://openrouter.ai/workspaces/default/byok";
const openRouter404 = (message: string) =>
  APIError.generate(404, { error: { message, code: 404 } }, undefined, new Headers());
const customerBilling = { upstreamPayer: "organization", metering: "external" } as const;
const deploymentBilling = { upstreamPayer: "deployment", metering: "external" } as const;

test("an OpenRouter BYOK-only restriction is a customer-provider failure; other 404s and request faults stay platform", () => {
  const restricted = agentRunFailurePayload(openRouter404(BYOK_MESSAGE));
  // Copy, code and retry decision are unchanged; only the closed marker is added.
  expect(restricted.error).toContain("No endpoints found that can be served");
  expect(restricted.code).toBeUndefined();
  expect(restricted.retryable).not.toBe(true);
  expect(restricted.providerAccountRefusal).toBe("byok_capacity_restricted");
  const failed = (payload: unknown) => [{ type: "turn.failed", payload }];
  expect(settledTurnFailureOrigin(customerBilling, "failed", failed(restricted))).toBe(
    "customer_provider",
  );
  expect(settledTurnFailureOrigin(deploymentBilling, "failed", failed(restricted))).toBe(
    "platform",
  );
  for (const error of [
    openRouter404("No endpoints found for some/model."),
    openRouter404("No endpoints found that support tool use."),
    APIError.generate(
      400,
      { error: { message: "Invalid schema for function 'x'", code: "invalid_request_error" } },
      undefined,
      new Headers(),
    ),
    new Error("Connection error."),
  ]) {
    const payload = agentRunFailurePayload(error);
    expect(payload.providerAccountRefusal).toBeUndefined();
    expect(settledTurnFailureOrigin(customerBilling, "failed", failed(payload))).toBe("platform");
  }
  // A forged or unknown marker value is not evidence.
  expect(
    settledTurnFailureOrigin(
      customerBilling,
      "failed",
      failed({ providerAccountRefusal: "anything_else" }),
    ),
  ).toBe("platform");
});

test("the matching compaction failure is attributed the same way, and so is a compaction quota refusal", () => {
  const compaction = compactionFailureTurnEventPayload(
    new CompactionProviderResponseError({ httpStatus: 404 }, openRouter404(BYOK_MESSAGE)),
  );
  expect(compaction.code).toBe("context_compaction_failed");
  expect(compaction.providerAccountRefusal).toBe("byok_capacity_restricted");
  const failed = (payload: unknown) => [{ type: "turn.failed", payload }];
  expect(settledTurnFailureOrigin(customerBilling, "failed", failed(compaction))).toBe(
    "customer_provider",
  );
  expect(settledTurnFailureOrigin(deploymentBilling, "failed", failed(compaction))).toBe(
    "platform",
  );
  const generic = compactionFailureTurnEventPayload(
    new CompactionProviderResponseError({ httpStatus: 404 }, openRouter404("Not Found")),
  );
  expect(generic.providerAccountRefusal).toBeUndefined();
  expect(settledTurnFailureOrigin(customerBilling, "failed", failed(generic))).toBe("platform");
  const quota = compactionFailureTurnEventPayload(
    new CompactionProviderResponseError(
      { httpStatus: 402 },
      APIError.generate(
        402,
        { error: { message: "Insufficient funds.", type: "insufficient_funds" } },
        undefined,
        new Headers(),
      ),
    ),
  );
  expect(quota.quotaScope).toBe("credits");
  expect(settledTurnFailureOrigin(customerBilling, "failed", failed(quota))).toBe(
    "customer_provider",
  );
  expect(settledTurnFailureOrigin(deploymentBilling, "failed", failed(quota))).toBe("platform");
});

test("Vercel AI Gateway credit and budget refusals on a customer's gateway are customer-provider failures", () => {
  for (const type of ["insufficient_funds", "quota_for_entity_exceeded"]) {
    const payload = agentRunFailurePayload(
      APIError.generate(402, { error: { message: "Refused.", type } }, undefined, new Headers()),
    );
    expect(payload.code).toBe("provider_quota_exhausted");
    const events = [{ type: "turn.failed", payload }];
    expect(settledTurnFailureOrigin(customerBilling, "failed", events)).toBe("customer_provider");
    expect(settledTurnFailureOrigin(deploymentBilling, "failed", events)).toBe("platform");
  }
  const verification = agentRunFailurePayload(
    APIError.generate(
      403,
      { error: { message: "Add a payment method.", type: "customer_verification_required" } },
      undefined,
      new Headers(),
    ),
  );
  expect(verification.providerAccountRefusal).toBe("customer_verification_required");
  // OpenRouter refuses a customer's own key at the limit the customer set on it.
  const keyLimit = agentRunFailurePayload(
    APIError.generate(
      403,
      { error: { message: "Key limit exceeded (total limit)", code: 403 } },
      undefined,
      new Headers(),
    ),
  );
  expect(keyLimit.retryable).not.toBe(true);
  expect(keyLimit.providerAccountRefusal).toBe("key_limit_exceeded");
  const keyLimitEvents = [{ type: "turn.failed", payload: keyLimit }];
  expect(settledTurnFailureOrigin(customerBilling, "failed", keyLimitEvents)).toBe(
    "customer_provider",
  );
  expect(settledTurnFailureOrigin(deploymentBilling, "failed", keyLimitEvents)).toBe("platform");
});

test("model-call metrics attribute a customer's provider account out of credits to the customer", async () => {
  // Claude answers an organization key with no credits left with HTTP 400.
  // Every capacity-wait recheck meets the same refusal until someone tops up.
  const obs = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(obs);
  for (const provider of ["organization-anthropic", "workspace-anthropic", "anthropic"])
    hooks.onModelCall!({
      provider,
      outcome: "failed",
      httpStatus: 400,
      providerAccountRefusal: "credits_exhausted",
      durationSeconds: 1,
    });
  // An ordinary 400 on the same customer provider is still our request.
  hooks.onModelCall!({
    provider: "organization-openai",
    outcome: "failed",
    httpStatus: 400,
    durationSeconds: 1,
  });
  const lines = (await obs.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_model_calls_total{"));
  const origin = (provider: string) =>
    /failure_origin="([a-z_]+)"/.exec(
      lines.find((line) => line.includes(`provider="${provider}"`)) ?? "",
    )?.[1];
  expect(origin("organization-anthropic")).toBe("customer_provider");
  expect(origin("workspace-anthropic")).toBe("customer_provider");
  // The deployment's own Claude account out of credits is ours to fix.
  expect(origin("anthropic")).toBe("platform");
  expect(origin("organization-openai")).toBe("platform");
});

test("model-call metrics exclude a customer's BYOK restriction only on customer providers", async () => {
  const obs = createObservability(testSettings(), { component: "worker" });
  const hooks = runtimeMetricsHooksForObservability(obs);
  hooks.onModelCall!({
    provider: "organization-openrouter",
    outcome: "failed",
    httpStatus: 404,
    providerAccountRefusal: "byok_capacity_restricted",
    durationSeconds: 1,
  });
  hooks.onModelCall!({
    provider: "openrouter",
    outcome: "failed",
    httpStatus: 404,
    providerAccountRefusal: "byok_capacity_restricted",
    durationSeconds: 1,
  });
  hooks.onModelCall!({
    provider: "workspace-gateway",
    outcome: "failed",
    httpStatus: 404,
    durationSeconds: 1,
  });
  const lines = (await obs.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_model_calls_total{"));
  expect(lines).toHaveLength(3);
  const origin = (provider: string) =>
    /failure_origin="([a-z_]+)"/.exec(
      lines.find((line) => line.includes(`provider="${provider}"`)) ?? "",
    )?.[1];
  expect(origin("organization-openrouter")).toBe("customer_provider");
  expect(origin("openrouter")).toBe("platform");
  expect(origin("workspace-gateway")).toBe("platform");
});

test("settlement attribution reaches the terminal turn counter through the turn control", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  const tracker = new TurnLifecycleMetrics(observability);
  const byok = compactionFailureTurnEventPayload(
    new CompactionProviderResponseError(
      { httpStatus: 404 },
      APIError.generate(
        404,
        {
          error: {
            message:
              "No endpoints found that can be served by your own provider keys. This workspace is restricted to BYOK capacity.",
          },
        },
        undefined,
        new Headers(),
      ),
    ),
  );
  const events = [{ type: "turn.failed", payload: byok }];
  const cases = [
    { attemptId: "customer", upstreamPayer: "organization" as const },
    { attemptId: "deployment", upstreamPayer: "deployment" as const },
  ];
  for (const { attemptId, upstreamPayer } of cases) {
    const control: { turnFailureOrigin?: FailureOrigin } = {};
    tracker.start({ attemptId });
    settle(control, { upstreamPayer, metering: "external" }, "failed", events);
    tracker.finish({ attemptId, outcome: "failed", ...turnFailureOriginMetricFields(control) });
  }
  const lines = (await observability.prometheusMetrics())
    .split("\n")
    .filter(
      (line) => line.startsWith("opengeni_turns_total{") && line.includes('outcome="failed"'),
    );
  expect(lines.filter((line) => line.includes('failure_origin="customer_provider"'))).toEqual([
    expect.stringMatching(/ 1$/),
  ]);
  expect(lines.filter((line) => line.includes('failure_origin="platform"'))).toEqual([
    expect.stringMatching(/ 1$/),
  ]);
});

test("a turn a customer's own tool server failed is not ours; provider attribution keeps precedence", async () => {
  const observability = createObservability(testSettings(), { component: "worker" });
  const tracker = new TurnLifecycleMetrics(observability);
  const transport = [{ type: "turn.failed", payload: { code: "mcp_transport_unavailable" } }];
  const quota = [{ type: "turn.failed", payload: { code: "provider_quota_exhausted" } }];
  const cases = [
    // A customer's required tool server could not be set up.
    { attemptId: "tool", flag: true, events: transport, payer: "deployment" as const },
    // The same failure from one of our servers stays ours.
    { attemptId: "ours", flag: false, events: transport, payer: "deployment" as const },
    // A customer provider failure keeps its own attribution.
    { attemptId: "provider", flag: true, events: quota, payer: "organization" as const },
  ];
  const origins: Record<string, FailureOrigin> = {};
  for (const { attemptId, flag, events, payer } of cases) {
    const control: { turnFailureOrigin?: FailureOrigin; customerToolServerFailure?: boolean } = {
      customerToolServerFailure: flag,
    };
    tracker.start({ attemptId });
    origins[attemptId] = settle(
      control,
      { upstreamPayer: payer, metering: "external" },
      "failed",
      events,
    );
    tracker.finish({ attemptId, outcome: "failed", ...turnFailureOriginMetricFields(control) });
  }
  expect(origins).toEqual({
    tool: "customer_tool_server",
    ours: "platform",
    provider: "customer_provider",
  });
  // A completed turn is never attributed, whatever the flag says.
  expect(
    settle(
      { customerToolServerFailure: true },
      { upstreamPayer: "deployment", metering: "external" },
      "completed",
      [],
    ),
  ).toBe("none");
  // The flag is one settlement's evidence: a later settlement in the same
  // attempt that took another path does not inherit it.
  const reused: { turnFailureOrigin?: FailureOrigin; customerToolServerFailure?: boolean } = {
    customerToolServerFailure: true,
  };
  const billing = { upstreamPayer: "deployment" as const, metering: "external" as const };
  expect(settle(reused, billing, "failed", transport)).toBe("customer_tool_server");
  expect(settle(reused, billing, "failed", transport)).toBe("platform");
  const lines = (await observability.prometheusMetrics())
    .split("\n")
    .filter(
      (line) => line.startsWith("opengeni_turns_total{") && line.includes('outcome="failed"'),
    );
  for (const origin of ["customer_tool_server", "platform", "customer_provider"])
    expect(lines.filter((line) => line.includes(`failure_origin="${origin}"`))).toEqual([
      expect.stringMatching(/ 1$/),
    ]);
});
