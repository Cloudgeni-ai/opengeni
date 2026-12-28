import { t } from "@opengeni/react/app/lib/console-text";
import { describe, expect, test } from "bun:test";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";

import { projectPickerRows, sortPickerRows } from "@opengeni/react";
import { scheduledRunErrorText } from "./scheduled-run-error";
import {
  isCodexUsageLimitFailure,
  latestTurnFailedOnUsageLimit,
  sessionModelMissingFromCatalog,
  turnFailedOnCodexUsage,
  unavailableModelName,
  unavailableModelReplacement,
} from "@opengeni/react/app/lib/unavailable-session-model";

function catalogModel(
  overrides: Partial<WorkspaceModelCatalogModel> & Pick<WorkspaceModelCatalogModel, "id">,
): WorkspaceModelCatalogModel {
  return {
    label: overrides.id,
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
    source: "opengeni",
    cost: "credits",
    credentialReadiness: { status: "ready", reason: null, basis: "configuration", checkedAt: null },
    policyAllowed: true,
    availability: { status: "available", selectable: true, reason: null, checkedAt: null },
    capabilities: {
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "medium", "high"],
        defaultEffort: "low",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
    },
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    ...overrides,
  } as WorkspaceModelCatalogModel;
}

const astra = catalogModel({ id: "gpt-6-astra", label: "GPT-6 Astra" });
const sol = catalogModel({ id: "gpt-6-sol", label: "GPT-6 Sol", aliases: ["sol-latest"] });
const codex = catalogModel({ id: "codex/gpt-6-sol", label: "GPT-6 Sol (Codex)", source: "codex" });
const models = [astra, sol, codex];
const rows = sortPickerRows(projectPickerRows(t, models));

describe("sessionModelMissingFromCatalog", () => {
  const loaded = { models, error: null };

  test("a model the loaded catalog no longer lists is unavailable", () => {
    expect(
      sessionModelMissingFromCatalog({
        ...loaded,
        model: "openrouter/nvidia/nemotron-3-super-120b-a12b:free",
      }),
    ).toBe(true);
    expect(sessionModelMissingFromCatalog({ ...loaded, model: "gpt-6-luna" })).toBe(true);
  });

  test("listed models and aliases are available, even when not ready", () => {
    expect(sessionModelMissingFromCatalog({ ...loaded, model: "gpt-6-astra" })).toBe(false);
    expect(sessionModelMissingFromCatalog({ ...loaded, model: "sol-latest" })).toBe(false);
    const notReady = catalogModel({
      id: "codex/gpt-6-luna",
      source: "codex",
      credentialReadiness: {
        status: "not_ready",
        reason: "missing_credential",
        basis: "connection",
        checkedAt: null,
      },
      availability: {
        status: "unavailable",
        selectable: false,
        reason: "missing_credential",
        checkedAt: null,
      },
    });
    expect(
      sessionModelMissingFromCatalog({
        ...loaded,
        models: [...models, notReady],
        model: "codex/gpt-6-luna",
      }),
    ).toBe(false);
  });

  test("stays unknown until the catalog has loaded, or when it failed", () => {
    const model = "gpt-6-luna";
    expect(sessionModelMissingFromCatalog({ ...loaded, model, error: "Try again." })).toBe(false);
    expect(sessionModelMissingFromCatalog({ ...loaded, model, models: [] })).toBe(false);
  });

  test("leaves connection- and subscription-owned models to the API refusal", () => {
    // An existing session may keep running a retained custom definition the
    // catalog no longer lists, and the edge admits subscription namespaces.
    for (const model of [
      "workspace-gateway/vendor/retired-slug",
      "organization-openrouter/vendor/retired-slug",
      "workspace-anthropic/claude-retired",
      "organization-claude-subscription/claude-retired",
      "workspace-openai-00000000-0000-4000-8000-000000000001/gpt-custom",
      "codex/gpt-legacy",
      "supergrok/grok-legacy",
      "antigravity/gemini-3.1-pro",
    ]) {
      expect(sessionModelMissingFromCatalog({ ...loaded, model })).toBe(false);
    }
    // The deployment OpenRouter rail is catalog-owned.
    expect(
      sessionModelMissingFromCatalog({ ...loaded, model: "openrouter/vendor/retired-model:free" }),
    ).toBe(true);
  });
});

describe("unavailableModelName", () => {
  test("uses the shared display name, never the routing id", () => {
    expect(unavailableModelName("gpt-6-luna")).toBe("GPT-6 Luna");
    expect(unavailableModelName("codex/gpt-6.1-sol")).toBe("GPT-6.1 Sol");
    expect(unavailableModelName("openrouter/nvidia/nemotron-3-super-120b-a12b:free")).toBe(
      "Nemotron 3 Super 120B A12B",
    );
    expect(unavailableModelName("organization-claude-subscription/claude-opus-5-5")).toBe(
      "Opus 5.5",
    );
    expect(unavailableModelName("custom-model")).toBe("Custom Model");
  });
});

describe("unavailableModelReplacement", () => {
  test("an Antigravity refusal never preselects a paid replacement", () => {
    expect(
      unavailableModelReplacement({
        selectedModel: "antigravity/gemini-3.1-pro",
        rows,
        defaultSelection: { model: "gpt-6-sol", reasoningEffort: "high", source: "credits" },
        latencyMode: "standard",
      }),
    ).toBeNull();
  });

  test("prefers the server-resolved default and keeps a runnable speed", () => {
    expect(
      unavailableModelReplacement({
        rows,
        defaultSelection: { model: "gpt-6-sol", reasoningEffort: "high", source: "credits" },
        latencyMode: "standard",
      }),
    ).toEqual({
      model: "gpt-6-sol",
      label: "GPT-6 Sol",
      reasoningEffort: "high",
      latencyMode: null,
    });
  });

  test("resets a speed the replacement cannot run", () => {
    expect(
      unavailableModelReplacement({
        rows,
        defaultSelection: { model: "gpt-6-astra", reasoningEffort: "low", source: "deployment" },
        latencyMode: "priority",
      })?.latencyMode,
    ).toBe("standard");
  });

  test("falls back to another selectable row when the preferred one is filtered out", () => {
    const codexMini = catalogModel({
      id: "codex/gpt-6-mini",
      label: "GPT-6 Mini (Codex)",
      source: "codex",
    });
    const unselectableCodex = catalogModel({
      id: "codex/gpt-6-sol",
      source: "codex",
      availability: { status: "unavailable", selectable: false, reason: null, checkedAt: null },
    });
    const pool = [astra, unselectableCodex, codexMini];
    const replacement = unavailableModelReplacement({
      rows: sortPickerRows(projectPickerRows(t, pool)),
      defaultSelection: {
        model: "codex/gpt-6-sol",
        reasoningEffort: "low",
        source: "subscription",
      },
      latencyMode: "standard",
    });
    // Every model is offered, Codex chats included: the first selectable row wins.
    expect(replacement?.model).toBe("gpt-6-astra");
    expect(replacement?.reasoningEffort).toBe("low");
  });

  test("returns null when nothing is selectable", () => {
    expect(
      unavailableModelReplacement({
        rows: [],
        defaultSelection: null,
        latencyMode: "standard",
      }),
    ).toBeNull();
  });
});

describe("Codex usage-limit failures", () => {
  test("recognize the plan's usage-limit codes only", () => {
    expect(isCodexUsageLimitFailure("codex_usage_limit_reached")).toBe(true);
    expect(isCodexUsageLimitFailure("codex_included_usage_exhausted")).toBe(true);
    expect(isCodexUsageLimitFailure("subscription_capacity_unavailable")).toBe(true);
    expect(isCodexUsageLimitFailure("model_provider_error")).toBe(false);
    expect(isCodexUsageLimitFailure(null)).toBe(false);
    expect(isCodexUsageLimitFailure(undefined)).toBe(false);
  });

  const event = (type: string, payload: Record<string, unknown> = {}) =>
    ({ type, payload }) as never;

  test("the latest turn's usage-limit failure stays current until the chat moves on", () => {
    const limited = [
      event("user.message"),
      event("turn.started"),
      event("turn.failed", { code: "codex_usage_limit_reached" }),
    ];
    expect(latestTurnFailedOnUsageLimit(limited)).toBe(true);
    expect(latestTurnFailedOnUsageLimit([...limited, event("user.message")])).toBe(false);
    expect(
      latestTurnFailedOnUsageLimit([...limited, event("turn.started"), event("turn.completed")]),
    ).toBe(false);
    expect(
      latestTurnFailedOnUsageLimit([event("turn.failed", { code: "model_provider_error" })]),
    ).toBe(false);
    expect(latestTurnFailedOnUsageLimit([])).toBe(false);
  });

  test("a shared capacity failure is Codex's only when its turn ran on Codex", () => {
    const failed = (sequence: number) => ({
      type: "turn.failed",
      sequence,
      turnId: "turn-1",
      payload: { code: "subscription_capacity_unavailable" },
    });
    const of = (type: string, turnId: string, payload: Record<string, unknown> = {}) =>
      ({ type, sequence: 1, turnId, payload }) as never;
    const claudeWait = of("turn.capacity_waiting", "turn-1", { provider: "claude-subscription" });
    const claudeAccount = of("subscription.account.selected", "turn-1", { provider: "claude" });
    const codexWait = of("codex.capacity.waiting", "turn-1");
    const limited = (before: never[]) =>
      latestTurnFailedOnUsageLimit([...before, failed(9) as never]);
    expect(limited([claudeWait])).toBe(false);
    expect(limited([claudeAccount])).toBe(false);
    expect(limited([codexWait])).toBe(true);
    // Another turn's provider doesn't count, and without any the model decides.
    expect(
      limited([of("turn.capacity_waiting", "turn-0", { provider: "claude-subscription" })]),
    ).toBe(true);
    expect(limited([])).toBe(true);
    const failure = (code: string) => ({ code, turnId: "turn-1" });
    expect(turnFailedOnCodexUsage(failure("codex_usage_limit_reached"), [claudeWait])).toBe(true);
    expect(turnFailedOnCodexUsage(failure("model_provider_error"), [codexWait])).toBe(false);
  });
});

describe("scheduledRunErrorText", () => {
  test("a run refused for its model names the fix", () => {
    for (const error of [
      "scheduled_model_unavailable",
      "model is not available: gpt-6-luna",
      "Turn execution policy model is not present in the configured catalog",
      "Turn execution policy model is retired from new selection",
    ]) {
      expect(scheduledRunErrorText(error)).toBe(
        "Its model is no longer available. Edit the automation and choose another model.",
      );
    }
  });

  test("other run errors pass through", () => {
    expect(scheduledRunErrorText("  Sandbox capacity is unavailable.  ")).toBe(
      "Sandbox capacity is unavailable.",
    );
  });

  test("a run skipped at the task's usage limit says how it resumes, without credits", () => {
    const text = scheduledRunErrorText("session_usage_limit");
    expect(text).toContain("Raise or remove the limit");
    expect(text).not.toMatch(/credit|budget|month/i);
  });
});
