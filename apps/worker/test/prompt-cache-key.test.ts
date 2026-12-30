import { describe, expect, test } from "bun:test";
import {
  promptCacheKeyForTurn,
  promptCacheKeySeparatesAccountingOnly,
  workspacePromptCacheKey,
} from "../src/activities/agent-turn/prompt-cache-key";

type ResolvedModel = Parameters<typeof promptCacheKeyForTurn>[0]["resolvedModel"];

const WORKSPACE_A = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_B = "22222222-2222-4222-8222-222222222223";
const SESSION_A = "33333333-3333-4333-8333-333333333333";
const SESSION_B = "33333333-3333-4333-8333-333333333334";

const builtin = { provider: { kind: "api-key", api: "responses", builtin: true } } as ResolvedModel;
const registryResponses = {
  provider: { kind: "api-key", api: "responses", builtin: false },
} as ResolvedModel;
const codex = {
  provider: { kind: "codex-subscription", api: "responses", builtin: false },
} as ResolvedModel;
const claude = {
  provider: { kind: "anthropic-organization", api: "anthropic-messages", builtin: false },
} as ResolvedModel;

function key(
  overrides: Partial<Parameters<typeof promptCacheKeyForTurn>[0]> = {},
): string | undefined {
  return promptCacheKeyForTurn({
    settings: { openaiPromptCacheKeyScope: "workspace" },
    resolvedModel: builtin,
    upstreamModelId: "gpt-6-luna",
    workspaceId: WORKSPACE_A,
    sessionId: SESSION_A,
    ...overrides,
  });
}

test("only the loopback local trial gets a workspace and session bound chat key", () => {
  const settings = {
    environment: "local",
    productAccessMode: "local",
    openaiPromptCacheKeyScope: "workspace",
  } as const;
  const provider = {
    id: "local-engines",
    kind: "api-key",
    api: "chat",
    builtin: false,
    baseUrl: "http://127.0.0.1:4021/v1",
  } as const;
  const trial = { settings, resolvedModel: { provider } };
  const a = key(trial);
  expect(a).toMatch(/^[a-f0-9]{64}$/u);
  expect(key(trial)).toBe(a);
  expect(key({ ...trial, sessionId: SESSION_B })).not.toBe(a);
  expect(key({ ...trial, workspaceId: WORKSPACE_B })).not.toBe(a);
  expect(key({ ...trial, settings: { ...settings, environment: "production" } })).toBeUndefined();
  expect(
    key({ ...trial, settings: { ...settings, productAccessMode: "managed" } }),
  ).toBeUndefined();
  for (const change of [
    { id: "other" },
    { kind: "anonymous" as const },
    { baseUrl: "http://127.0.0.1:4021@external.test/v1" },
    { api: "responses" as const },
  ]) {
    expect(
      key({ settings, resolvedModel: { provider: { ...provider, ...change } } }),
    ).toBeUndefined();
  }
});

describe("promptCacheKeySeparatesAccountingOnly", () => {
  test("covers GPT-5.6 and every later family, with or without a suffix", () => {
    for (const id of [
      "gpt-5.6-sol",
      "gpt-5.6-luna",
      "gpt-5.10-sol",
      "gpt-6-luna",
      "gpt-6",
      "gpt-6.1-sol",
      "gpt-6.1-sol-2026-09-29",
      "gpt-6.3-astra",
      "gpt-7-sol",
      "gpt-10.2-terra",
    ]) {
      expect(promptCacheKeySeparatesAccountingOnly(id)).toBe(true);
    }
  });

  test("excludes earlier models, other vendors and unrecognized deployment names", () => {
    for (const id of [
      "gpt-5.5",
      "gpt-5.5-pro",
      "gpt-5.4-mini",
      "gpt-5",
      "gpt-5-codex",
      "gpt-4.1",
      "gpt-4o",
      "o3",
      "gpt-6x",
      "my-gpt-6-deployment",
      "GPT-6-LUNA",
      "openai/gpt-6.1-terra",
      "codex/gpt-6.1-sol",
      "amazon/ergo-1.0",
      "claude-opus-5-5",
      "scripted-model",
      "",
    ]) {
      expect(promptCacheKeySeparatesAccountingOnly(id)).toBe(false);
    }
  });
});

describe("workspacePromptCacheKey", () => {
  test("is equal within a workspace, different between workspaces, and never carries the id", () => {
    const a = workspacePromptCacheKey(WORKSPACE_A);
    expect(workspacePromptCacheKey(WORKSPACE_A)).toBe(a);
    expect(workspacePromptCacheKey(WORKSPACE_B)).not.toBe(a);
    expect(a).toMatch(/^[a-f0-9]{64}$/u);
    expect(a).not.toContain(WORKSPACE_A);
    expect(a).not.toContain(WORKSPACE_A.replaceAll("-", ""));
  });

  test("is domain-separated from the Codex affinity key and a bare digest", async () => {
    const { createHash } = await import("node:crypto");
    const bare = createHash("sha256").update(WORKSPACE_A).digest("hex");
    expect(workspacePromptCacheKey(WORKSPACE_A)).not.toBe(bare);
    const { codexCacheAffinityKey } = await import("../src/activities/agent-turn/codex");
    expect(workspacePromptCacheKey(WORKSPACE_A)).not.toBe(
      codexCacheAffinityKey(WORKSPACE_A, "user:a", SESSION_A),
    );
  });
});

describe("promptCacheKeyForTurn", () => {
  test("built-in GPT-5.6+ sessions of one workspace share one key; other workspaces get another", () => {
    const a1 = key();
    expect(a1).toBe(workspacePromptCacheKey(WORKSPACE_A));
    expect(key({ sessionId: SESSION_B })).toBe(a1);
    expect(key({ workspaceId: WORKSPACE_B })).toBe(workspacePromptCacheKey(WORKSPACE_B));
    expect(key({ workspaceId: WORKSPACE_B })).not.toBe(a1);
  });

  test("the legacy built-in fallback (no resolved model) behaves like the built-in provider", () => {
    expect(key({ resolvedModel: null })).toBe(workspacePromptCacheKey(WORKSPACE_A));
    expect(key({ resolvedModel: null, upstreamModelId: "gpt-5.5" })).toBe(SESSION_A);
  });

  test("the session switch restores the per-session key", () => {
    const settings = { openaiPromptCacheKeyScope: "session" } as const;
    expect(key({ settings })).toBe(SESSION_A);
    expect(key({ settings, sessionId: SESSION_B })).toBe(SESSION_B);
    expect(key({ settings, resolvedModel: null })).toBe(SESSION_A);
  });

  test("a settings object without the field keeps the per-session key", () => {
    expect(key({ settings: {} as { openaiPromptCacheKeyScope: "workspace" } })).toBe(SESSION_A);
  });

  test("models before GPT-5.6 keep the per-session routing key", () => {
    expect(key({ upstreamModelId: "gpt-5.5" })).toBe(SESSION_A);
    expect(key({ upstreamModelId: "gpt-4.1" })).toBe(SESSION_A);
    expect(key({ upstreamModelId: "custom-azure-deployment" })).toBe(SESSION_A);
  });

  test("legacy Azure deployment mode classifies the one deployment that serves every model", () => {
    const deploymentMode = (azureOpenaiDeployment: string | undefined) =>
      ({
        openaiPromptCacheKeyScope: "workspace",
        openaiProvider: "azure",
        azureOpenaiDeployment,
      }) as const;
    // The catalog id says GPT-6.2, but the deployment actually serving it is GPT-5.5.
    for (const resolvedModel of [builtin, null]) {
      expect(
        key({
          settings: deploymentMode("gpt-5.5"),
          resolvedModel,
          upstreamModelId: "gpt-6.2-astra",
        }),
      ).toBe(SESSION_A);
      expect(
        key({
          settings: deploymentMode("prod-chat"),
          resolvedModel,
          upstreamModelId: "gpt-6.2-astra",
        }),
      ).toBe(SESSION_A);
      expect(
        key({ settings: deploymentMode(undefined), resolvedModel, upstreamModelId: "gpt-6-luna" }),
      ).toBe(SESSION_A);
      // A GPT-5.6+ deployment gets the workspace key whatever the catalog id says.
      expect(
        key({
          settings: deploymentMode("gpt-6-luna"),
          resolvedModel,
          upstreamModelId: "scripted-model",
        }),
      ).toBe(workspacePromptCacheKey(WORKSPACE_A));
    }
  });

  test("Azure on the /openai/v1 base URL and OpenAI classify the turn's own model", () => {
    const baseUrlMode = {
      openaiPromptCacheKeyScope: "workspace",
      openaiProvider: "azure",
      azureOpenaiBaseUrl: "https://example.openai.azure.com/openai/v1",
      azureOpenaiDeployment: "gpt-5.5",
    } as const;
    expect(key({ settings: baseUrlMode, upstreamModelId: "gpt-6-luna" })).toBe(
      workspacePromptCacheKey(WORKSPACE_A),
    );
    expect(key({ settings: baseUrlMode, upstreamModelId: "gpt-5.5" })).toBe(SESSION_A);
    const openai = { openaiPromptCacheKeyScope: "workspace", openaiProvider: "openai" } as const;
    expect(key({ settings: openai, upstreamModelId: "gpt-6-luna" })).toBe(
      workspacePromptCacheKey(WORKSPACE_A),
    );
  });

  test("Codex and Claude keep the session id they also read as session identity", () => {
    expect(key({ resolvedModel: codex, upstreamModelId: "gpt-6.1-sol" })).toBe(SESSION_A);
    expect(key({ resolvedModel: claude, upstreamModelId: "claude-opus-5-5" })).toBe(SESSION_A);
  });

  test("registry routes still send no key", () => {
    expect(key({ resolvedModel: registryResponses })).toBeUndefined();
    expect(
      key({
        resolvedModel: {
          provider: { kind: "api-key", api: "chat", builtin: false },
        } as ResolvedModel,
      }),
    ).toBeUndefined();
  });
});
