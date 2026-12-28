import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import {
  DEFAULT_OPENROUTER_MODEL_ID,
  TurnExecutionPolicyModelUnavailableError,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  configuredModels,
  getSettings,
  resolveModelProvider,
  resolveTurnExecutionPolicyV1,
  validateModelCatalogSettings,
  withWorkspaceOpenRouterCatalogProvider,
  type Settings,
} from "../src";

const RETIRED_ALIAS = "openrouter/nvidia/nemotron-3-super-120b-a12b:free";
const REMOVED_IDS = [DEFAULT_OPENROUTER_MODEL_ID, RETIRED_ALIAS];

function load(env: NodeJS.ProcessEnv): Settings {
  const original = process.env;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  process.env = { ...env };
  try {
    const settings = getSettings();
    validateModelCatalogSettings(settings);
    return settings;
  } finally {
    process.env = original;
    warn.mockRestore();
  }
}

/** Each warning is logged once per process, so read it from a fresh one. */
function startupWarnings(env: Record<string, string>): string {
  const run = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      'const { getSettings, validateModelCatalogSettings } = await import("./src"); validateModelCatalogSettings(getSettings()); validateModelCatalogSettings(getSettings());',
    ],
    cwd: join(import.meta.dir, ".."),
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  expect(run.exitCode).toBe(0);
  return run.stderr.toString();
}

const admit = (settings: Settings, modelId: string) =>
  resolveTurnExecutionPolicyV1(settings, {
    modelId,
    requestedModelId: modelId,
    modelSource: "explicit",
    reasoningEffort: "medium",
    reasoningSource: "explicit",
  });

const openrouterModels = (settings: Settings) =>
  configuredModels(settings).filter((model) => model.id.startsWith("openrouter/"));

describe("the removed free OpenRouter model", () => {
  test("a deployment with only an OpenRouter key starts, offers no OpenRouter model and says so", () => {
    const env = { OPENGENI_OPENROUTER_API_KEY: "openrouter-test-key" };
    expect(openrouterModels(load(env))).toEqual([]);
    expect(startupWarnings(env).split("OPENGENI_OPENROUTER_API_KEY offers no models")).toHaveLength(
      2,
    );
  }, 30_000);

  test.each(REMOVED_IDS)(
    "%s as the default starts with a warning and is refused",
    (id) => {
      const env = {
        OPENGENI_OPENROUTER_API_KEY: "openrouter-test-key",
        OPENGENI_OPENAI_MODEL: id,
        OPENGENI_OPENAI_ALLOWED_MODELS: id,
      };
      expect(startupWarnings(env)).toContain(`The default model ${id} is no longer included`);
      const settings = load(env);
      expect(configuredModels(settings)).toEqual([]);
      expect(() => admit(settings, id)).toThrow(TurnExecutionPolicyModelUnavailableError);
    },
    30_000,
  );

  test.each(REMOVED_IDS)("%s never resolves to the built-in OpenAI or Azure provider", (id) => {
    const azure = {
      OPENGENI_OPENAI_PROVIDER: "azure",
      OPENGENI_AZURE_OPENAI_ENDPOINT: "https://example.openai.azure.com",
      OPENGENI_AZURE_OPENAI_API_KEY: "azure-test-key",
      OPENGENI_AZURE_OPENAI_DEPLOYMENT: "gpt-6-sol",
      OPENGENI_AZURE_OPENAI_API_VERSION: "2026-10-01",
    };
    for (const env of [
      { OPENGENI_OPENAI_API_KEY: "openai-test-key" },
      { OPENGENI_OPENAI_API_KEY: "openai-test-key", OPENGENI_OPENROUTER_API_KEY: "or-test-key" },
      azure,
    ]) {
      const settings = load({
        ...env,
        OPENGENI_OPENAI_MODEL: "gpt-6-sol",
        OPENGENI_OPENAI_ALLOWED_MODELS: `gpt-6-sol,${id}`,
      });
      expect(resolveModelProvider(settings, id)).toBeUndefined();
      expect(resolveModelProvider(settings, "gpt-6-sol")).toBeDefined();
    }
  });

  test("a compatible server that serves the id itself keeps it", () => {
    const settings = load({
      OPENGENI_OPENAI_API_KEY: "proxy-test-key",
      OPENGENI_OPENAI_BASE_URL: "http://litellm.internal:4000/v1",
      OPENGENI_OPENAI_MODEL: DEFAULT_OPENROUTER_MODEL_ID,
      OPENGENI_OPENAI_ALLOWED_MODELS: DEFAULT_OPENROUTER_MODEL_ID,
    });
    expect(resolveModelProvider(settings, DEFAULT_OPENROUTER_MODEL_ID)?.provider.builtin).toBe(
      true,
    );
  });

  test("any other unknown default still stops the start", () => {
    expect(() =>
      load({
        OPENGENI_OPENROUTER_API_KEY: "openrouter-test-key",
        OPENGENI_OPENAI_API_KEY: "openai-test-key",
        OPENGENI_OPENAI_MODEL: "bedrock/example.unknown",
      }),
    ).toThrow("is not executable in the resolved model catalog");
  });

  test("saved cost policies and notes that name it still load", () => {
    for (const id of REMOVED_IDS) {
      expect(() =>
        load({
          OPENGENI_OPENAI_API_KEY: "openai-test-key",
          OPENGENI_OPENROUTER_API_KEY: "openrouter-test-key",
          OPENGENI_MODEL_COST_POLICY_JSON: JSON.stringify({ [id]: "free" }),
          OPENGENI_MODEL_NOTES_JSON: JSON.stringify({ [id]: "Old note" }),
        }),
      ).not.toThrow();
    }
  });

  test("a workspace's own OpenRouter connection keeps the model and paid custom models", () => {
    const settings = load({
      OPENGENI_OPENAI_API_KEY: "openai-test-key",
      OPENGENI_OPENROUTER_API_KEY: "openrouter-test-key",
    });
    const workspace = withWorkspaceOpenRouterCatalogProvider(settings, [
      { upstreamModelId: "anthropic/claude-sonnet-4.6", label: "Claude Sonnet 4.6" },
    ]);
    const ids = configuredModels(workspace)
      .filter((model) => model.providerId === WORKSPACE_OPENROUTER_PROVIDER_ID)
      .map((model) => model.id);
    expect(ids).toContain(`workspace-${DEFAULT_OPENROUTER_MODEL_ID}`);
    expect(ids).toContain("workspace-openrouter/anthropic/claude-sonnet-4.6");
  });
});
