import { expect, test } from "bun:test";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  configuredModels,
  getSettings,
  policyProviderIdForModel,
  resolveModelProviderForTurn,
  resolveTurnExecutionPolicyV1,
  withAntigravitySubscriptionCatalogProvider,
} from "../src";

const origin = "https://api.example.test";
const env = {
  OPENGENI_ENVIRONMENT: "test",
  OPENGENI_PRODUCT_ACCESS_MODE: "managed",
  OPENGENI_PUBLIC_BASE_URL: origin,
  OPENGENI_BETTER_AUTH_SECRET: "fixture-test-auth-secret-32-characters",
  OPENGENI_DELEGATION_SECRET: "fixture-test-delegation-secret-32-characters",
  OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
  OPENGENI_ANTIGRAVITY_SUBSCRIPTION_ENABLED: "true",
  OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID: "fixture-client",
  OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET: "fixture-secret",
  OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI: `${origin}/v1/antigravity/connect/callback`,
  OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS: "gemini-test, gemini-other,gemini-test",
};
const modelId = "antigravity/gemini-test";
const input = {
  modelId,
  requestedModelId: modelId,
  modelSource: "explicit",
  reasoningEffort: "medium",
  reasoningSource: "explicit",
} as const;

test("disabled by default, including when the deployment mentions the id", () => {
  const disabled = getSettings({
    OPENGENI_ENVIRONMENT: "test",
    OPENGENI_OPENAI_ALLOWED_MODELS: modelId,
  });
  expect(disabled.antigravitySubscriptionEnabled).toBe(false);
  expect(withAntigravitySubscriptionCatalogProvider(disabled, [modelId])).toBe(disabled);
  expect(resolveModelProviderForTurn(disabled, modelId)).toBeUndefined();
  expect(policyProviderIdForModel(disabled, modelId)).toBe("antigravity-subscription");
  expect(() => resolveTurnExecutionPolicyV1(disabled, input)).toThrow();
});

test("deployment and personal catalog intersection is stable and carries no credential", () => {
  const settings = getSettings(env);
  expect(settings.antigravitySubscriptionModels).toEqual(["gemini-test", "gemini-other"]);
  expect(configuredModels(settings).some((m) => m.id === modelId)).toBe(false);
  const active = withAntigravitySubscriptionCatalogProvider(settings, [modelId, "gemini-unlisted"]);
  const subscription = configuredModels(active).filter(
    (m) => m.providerId === "antigravity-subscription",
  );
  expect(subscription.map((m) => m.id)).toEqual([modelId]);
  expect(subscription[0]?.cost).toBe("subscription");
  const policy = resolveTurnExecutionPolicyV1(active, input);
  expect(policy).toMatchObject({
    providerId: "antigravity-subscription",
    wireApi: "chat",
    upstreamModelId: "gemini-test",
    credentialSource: { kind: "connected_subscription", provider: "antigravity" },
    billing: { upstreamPayer: "connected_subscription", metering: "external" },
  });
  expect(JSON.stringify([policy, subscription, active.modelProvidersJson])).not.toContain(
    "fixture-secret",
  );
  assertTurnExecutionPolicyMatchesConfigV1(settings, policy, input);
  expect(() =>
    resolveTurnExecutionPolicyV1(withAntigravitySubscriptionCatalogProvider(active, []), input),
  ).toThrow();
  expect(() =>
    assertTurnExecutionPolicyMatchesConfigV1(
      { ...settings, antigravitySubscriptionEnabled: false },
      policy,
      input,
    ),
  ).toThrow();
});

test("opt-in requires a managed client, exact callback, encryption and a Gemini model", () => {
  getSettings(env);
  for (const key of [
    "OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_ID",
    "OPENGENI_ANTIGRAVITY_OAUTH_CLIENT_SECRET",
    "OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI",
    "OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS",
    "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
  ]) {
    expect(() => getSettings({ ...env, [key]: undefined })).toThrow();
  }
  for (const bad of [
    "https://other.example/v1/antigravity/connect/callback",
    `${origin}/other`,
    `${env.OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI}?state=foo`,
  ]) {
    expect(() => getSettings({ ...env, OPENGENI_ANTIGRAVITY_OAUTH_REDIRECT_URI: bad })).toThrow();
  }
  expect(() =>
    getSettings({ ...env, OPENGENI_ANTIGRAVITY_SUBSCRIPTION_MODELS: "other-api" }),
  ).toThrow();
});

test("registry provider ids, product ids and aliases may not shadow the subscription", () => {
  const provider = {
    id: "fixture",
    api: "chat",
    baseUrl: "https://example.test",
    apiKey: "fixture",
    models: [{ id: "fixture" }],
  };
  for (const entry of [
    { id: "antigravity-subscription" },
    { kind: "antigravity-subscription" },
    { models: [{ id: modelId }] },
    { models: [{ id: "fixture", aliases: [modelId] }] },
  ]) {
    expect(() =>
      getSettings({
        OPENGENI_ENVIRONMENT: "test",
        OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([{ ...provider, ...entry }]),
      }),
    ).toThrow();
  }
});
