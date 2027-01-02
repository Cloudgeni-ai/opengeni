import { expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  configuredModels,
  cursorSubscriptionEnabledFor,
  getSettings,
  modelListPriceKnown,
  policyProviderIdForModel,
  resolveModelProviderForTurn,
  resolveTurnExecutionPolicyV1,
  withCursorSubscriptionCatalogProvider,
} from "../src";

const key = "ab".repeat(32);
const env = {
  OPENGENI_ENVIRONMENT: "test",
  OPENGENI_PRODUCT_ACCESS_MODE: "managed",
  OPENGENI_PUBLIC_BASE_URL: "https://api.example.test",
  OPENGENI_BETTER_AUTH_SECRET: "fixture-test-auth-secret-32-characters",
  OPENGENI_DELEGATION_SECRET: "fixture-test-delegation-secret-32-characters",
  OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
  OPENGENI_CURSOR_SUBSCRIPTION_ENABLED: "true",
  OPENGENI_LOCAL_ENGINES_URL: "http://engines.example.test/v1",
  OPENGENI_LOCAL_ENGINES_KEY: key,
};
const modelId = "cursor/composer-2.5";
const input = {
  modelId,
  requestedModelId: modelId,
  modelSource: "explicit",
  reasoningEffort: "medium",
  reasoningSource: "explicit",
} as const;

test("Cursor is off by default", () => {
  const disabled = getSettings({
    OPENGENI_ENVIRONMENT: "test",
    OPENGENI_OPENAI_ALLOWED_MODELS: modelId,
  });
  expect(disabled.cursorSubscriptionEnabled).toBe(false);
  expect(withCursorSubscriptionCatalogProvider(disabled, [modelId])).toBe(disabled);
  expect(resolveModelProviderForTurn(disabled, modelId)).toBeUndefined();
  expect(policyProviderIdForModel(disabled, modelId)).toBe("cursor-subscription");
  expect(() => resolveTurnExecutionPolicyV1(disabled, input)).toThrow();
});

test("offers only the supported models of the account, paid by the person's plan", () => {
  const settings = getSettings(env);
  expect(configuredModels(settings).some((model) => model.id === modelId)).toBe(false);
  const active = withCursorSubscriptionCatalogProvider(settings, [modelId, "cursor/gpt-6"]);
  const models = configuredModels(active).filter(
    (model) => model.providerId === "cursor-subscription",
  );
  expect(models.map((model) => model.id)).toEqual([modelId]);
  expect(models[0]?.cost).toBe("subscription");
  expect(modelListPriceKnown(active, modelId)).toBe(true);
  const policy = resolveTurnExecutionPolicyV1(active, input);
  expect(policy).toMatchObject({
    providerId: "cursor-subscription",
    wireApi: "chat",
    upstreamModelId: "composer-2.5",
    credentialSource: { kind: "connected_subscription", provider: "cursor" },
    billing: { upstreamPayer: "connected_subscription", metering: "external" },
  });
  expect(JSON.stringify([policy, models, active.modelProvidersJson])).not.toContain(key);
  assertTurnExecutionPolicyMatchesConfigV1(settings, policy, input);
  expect(() =>
    assertTurnExecutionPolicyMatchesConfigV1(
      { ...settings, cursorSubscriptionEnabled: false },
      policy,
      input,
    ),
  ).toThrow();
});

test("GPT-6.3 Astra, Claude Opus 5.6 and Grok 5 run through Cursor with a thinking level", () => {
  const active = withCursorSubscriptionCatalogProvider(getSettings(env), [
    "cursor/composer-2.5",
    "cursor/composer-",
    "cursor/claude-opus-5-6",
    "cursor/claude-opus-4-6",
    "cursor/gpt-6.3-astra",
    "cursor/grok-4.7",
    "cursor/grok-5",
  ]);
  const models = configuredModels(active).filter((model) => model.id.startsWith("cursor/"));
  expect(models.map((model) => model.id)).toEqual([
    "cursor/grok-5",
    "cursor/gpt-6.3-astra",
    "cursor/claude-opus-5-6",
    "cursor/composer-2.5",
  ]);
  for (const model of models) {
    const leveled = model.id !== "cursor/composer-2.5";
    expect(model.reasoningEffort).toBe(leveled);
    if (leveled) expect(model.capabilities.reasoning.defaultEffort).toBe("high");
  }
  for (const id of ["cursor/gpt-6.3-astra", "cursor/claude-opus-5-6"]) {
    expect(modelListPriceKnown(active, id)).toBe(true);
    const policy = resolveTurnExecutionPolicyV1(active, {
      ...input,
      modelId: id,
      requestedModelId: id,
      reasoningEffort: "xhigh",
    });
    expect(policy).toMatchObject({
      providerId: "cursor-subscription",
      upstreamModelId: id.slice("cursor/".length),
      billing: { upstreamPayer: "connected_subscription" },
    });
  }
});

test("Astra and Opus have the limits of their own subscriptions, and accepted turns stay valid", () => {
  const ids = ["cursor/gpt-6.3-astra", "cursor/claude-opus-5-6", "cursor/composer-2.5"];
  const settings = getSettings(env);
  const active = withCursorSubscriptionCatalogProvider(settings, ids);
  const limits = (id: string) => {
    const model = configuredModels(active).find((candidate) => candidate.id === id)!;
    return [
      model.contextWindowTokens,
      model.effectiveContextWindowTokens,
      model.autoCompactTokenLimit,
    ];
  };
  expect(limits("cursor/gpt-6.3-astra")).toEqual([272_000, 258_400, 244_800]);
  expect(limits("cursor/claude-opus-5-6")).toEqual([1_000_000, 872_000, 300_000]);
  expect(limits("cursor/composer-2.5")).toEqual([128_000, undefined, undefined]);
  // Digests published when every Cursor model had 128,000 tokens.
  const first = {
    "cursor/gpt-6.3-astra":
      "sha256:2ee7b1748f23eb224f61060267ba38bc135970fbad7617605e3a4c1a0060910d",
    "cursor/claude-opus-5-6":
      "sha256:a1f890195e0f9851b4463035b73428344e0a4c1a588e81333d43819c1511a111",
  };
  for (const [id, definitionVersion] of Object.entries(first)) {
    const policy = resolveTurnExecutionPolicyV1(active, {
      ...input,
      modelId: id,
      requestedModelId: id,
      reasoningEffort: "high",
    });
    expect(policy.definitionVersion).toBe(definitionVersion);
  }
});

test("turning Cursor on needs the engine service, its key and managed mode", () => {
  for (const missing of ["OPENGENI_LOCAL_ENGINES_URL", "OPENGENI_LOCAL_ENGINES_KEY"]) {
    expect(() => getSettings({ ...env, [missing]: undefined })).toThrow();
  }
  expect(() => getSettings({ ...env, OPENGENI_LOCAL_ENGINES_KEY: "short" })).toThrow();
  expect(() => getSettings({ ...env, OPENGENI_PRODUCT_ACCESS_MODE: "local" })).toThrow();
});

test("a list of user ids limits who may use Cursor accounts", () => {
  expect(cursorSubscriptionEnabledFor(getSettings(env), "user:anyone")).toBe(true);
  const settings = getSettings({ ...env, OPENGENI_CURSOR_SUBSCRIPTION_USER_IDS: "one, two" });
  expect(cursorSubscriptionEnabledFor(settings, "user:two")).toBe(true);
  expect(cursorSubscriptionEnabledFor(settings, "user:three")).toBe(false);
  expect(cursorSubscriptionEnabledFor(settings, "two")).toBe(false);
  expect(cursorSubscriptionEnabledFor(settings, null)).toBe(false);
  const off = getSettings({ ...env, OPENGENI_CURSOR_SUBSCRIPTION_ENABLED: "false" });
  expect(cursorSubscriptionEnabledFor(off, "user:one")).toBe(false);
});

test("lists the newest Cursor model first, under its product name and Cursor's", () => {
  const settings = withCursorSubscriptionCatalogProvider(getSettings(env), [
    "cursor/composer-2",
    "cursor/composer-2.5-fast",
    "cursor/composer-10",
    "cursor/composer-2.5",
  ]);
  const labels = configuredModels(settings)
    .filter((model) => model.id.startsWith("cursor/"))
    .map((model) => model.label);
  expect(labels).toEqual([
    "Composer 10 · Cursor",
    "Composer 2.5 · Cursor",
    "Composer 2.5 Fast · Cursor",
    "Composer 2 · Cursor",
  ]);
});
