// Boot-time behaviour for a registry provider (OPENGENI_MODEL_PROVIDERS_JSON)
// that points at an OpenAI-compatible gateway on a private address, such as a
// LiteLLM proxy inside the cluster. The request path is pinned in
// packages/runtime/test/private-gateway-registry-provider.test.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { configuredModels, configuredProviders, getSettings } from "../src";

// The example in docs/model-providers.md and docs-site/guides/self-host.mdx
// ("LiteLLM or another private gateway").
const DOCUMENTED_PROVIDERS_JSON = JSON.stringify([
  {
    id: "litellm",
    label: "LiteLLM",
    api: "chat",
    baseUrl: "http://litellm.litellm.svc.cluster.local:4000/v1",
    apiKeyEnv: "LITELLM_API_KEY",
    models: [
      {
        id: "litellm/gpt-4o",
        upstreamModelId: "gpt-4o",
        label: "GPT-4o (LiteLLM)",
        contextWindowTokens: 128000,
      },
      {
        id: "litellm/claude-sonnet",
        upstreamModelId: "claude-sonnet",
        label: "Claude Sonnet (LiteLLM)",
        contextWindowTokens: 200000,
      },
    ],
  },
]);

function production(environment: Record<string, string>) {
  const source = {
    OPENGENI_ENVIRONMENT: "production",
    LITELLM_API_KEY: "sk-litellm-fixture",
    ...environment,
  };
  const settings = getSettings(source);
  return { settings, source };
}

function gatewayProvider(baseUrl: string, environment: Record<string, string> = {}) {
  const { settings, source } = production({
    OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
      {
        id: "litellm",
        baseUrl,
        apiKeyEnv: "LITELLM_API_KEY",
        models: [{ id: "litellm/model", upstreamModelId: "model" }],
      },
    ]),
    ...environment,
  });
  return configuredProviders(settings, source).find((provider) => provider.id === "litellm")!;
}

describe("a registry provider on a private address at boot", () => {
  const privateBaseUrls = [
    // Cluster DNS, plain http.
    "http://litellm.litellm.svc.cluster.local:4000/v1",
    // RFC 1918.
    "http://10.0.12.7:4000/v1",
    "http://172.16.4.9:4000/v1",
    "http://192.168.1.20:4000/v1",
    // Loopback and a single-label host.
    "http://127.0.0.1:4000/v1",
    "http://litellm:4000/v1",
    // A private name behind internal TLS.
    "https://litellm.internal/v1",
  ];

  for (const baseUrl of privateBaseUrls) {
    test(`production accepts ${baseUrl} with both private-target settings off`, () => {
      const provider = gatewayProvider(baseUrl, {
        OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS: "false",
        OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS: "false",
      });
      expect(provider).toMatchObject({
        kind: "api-key",
        api: "chat",
        wireProfile: "openai",
        builtin: false,
        baseUrl,
        apiKey: "sk-litellm-fixture",
        credentialSource: { kind: "deployment", mechanism: "api_key" },
      });
    });
  }

  test("the private-target settings change nothing about a registry provider", () => {
    const baseUrl = "http://10.0.12.7:4000/v1";
    const off = gatewayProvider(baseUrl);
    for (const environment of [
      { OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS: "true" },
      { OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS: "true" },
    ]) {
      expect(gatewayProvider(baseUrl, environment)).toEqual(off);
    }
  });

  test("the documented example boots, and its models can be the whole catalog", () => {
    const beside = production({ OPENGENI_MODEL_PROVIDERS_JSON: DOCUMENTED_PROVIDERS_JSON });
    expect(
      configuredModels(beside.settings, beside.source)
        .filter((model) => model.providerId === "litellm")
        .map((model) => [model.id, model.upstreamModelId, model.api]),
    ).toEqual([
      ["litellm/gpt-4o", "gpt-4o", "chat"],
      ["litellm/claude-sonnet", "claude-sonnet", "chat"],
    ]);
    // The built-in OpenAI models stay listed until the allowlist names only gateway models.
    expect(
      configuredModels(beside.settings, beside.source).some(
        (model) => model.providerId === "openai",
      ),
    ).toBe(true);

    // Gateway only: no OpenAI key, default and allowlist name gateway models.
    const only = production({
      OPENGENI_MODEL_PROVIDERS_JSON: DOCUMENTED_PROVIDERS_JSON,
      OPENGENI_OPENAI_MODEL: "litellm/gpt-4o",
      OPENGENI_OPENAI_ALLOWED_MODELS: "litellm/gpt-4o,litellm/claude-sonnet",
    });
    expect(only.settings.openaiApiKey).toBeUndefined();
    expect(
      configuredModels(only.settings, only.source).map((model) => [model.id, model.providerId]),
    ).toEqual([
      ["litellm/gpt-4o", "litellm"],
      ["litellm/claude-sonnet", "litellm"],
    ]);
  });

  test("both docs carry exactly this example", () => {
    for (const path of ["docs/model-providers.md", "docs-site/guides/self-host.mdx"]) {
      const text = readFileSync(join(import.meta.dir, "../../..", path), "utf8");
      const section = text.slice(text.indexOf("LiteLLM or another private gateway"));
      const example = /^OPENGENI_MODEL_PROVIDERS_JSON='(.+)'$/m.exec(section)?.[1];
      expect(JSON.parse(example ?? "null")).toEqual(JSON.parse(DOCUMENTED_PROVIDERS_JSON));
    }
  });

  test("a gateway model id without a slash cannot also be on the built-in allowlist", () => {
    expect(() =>
      production({
        OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
          {
            id: "litellm",
            baseUrl: "http://10.0.12.7:4000/v1",
            apiKeyEnv: "LITELLM_API_KEY",
            models: [{ id: "gpt-4o" }],
          },
        ]),
        OPENGENI_OPENAI_MODEL: "gpt-4o",
        OPENGENI_OPENAI_ALLOWED_MODELS: "gpt-4o",
      }),
    ).toThrow('model id "gpt-4o" is declared by both openai and litellm');
  });

  test("managed billing or usage limits need a price for each gateway model", () => {
    expect(() =>
      production({
        OPENGENI_MODEL_PROVIDERS_JSON: DOCUMENTED_PROVIDERS_JSON,
        OPENGENI_USAGE_LIMITS_MODE: "managed",
      }),
    ).toThrow(
      "Missing model pricing for managed billing model(s): litellm/gpt-4o, litellm/claude-sonnet",
    );
  });

  test("a missing key is a boot error unless the provider is declared anonymous", () => {
    const providers = (extra: object) =>
      JSON.stringify([
        {
          id: "litellm",
          baseUrl: "http://10.0.12.7:4000/v1",
          models: [{ id: "litellm/model" }],
          ...extra,
        },
      ]);
    expect(() =>
      getSettings({
        OPENGENI_ENVIRONMENT: "production",
        OPENGENI_MODEL_PROVIDERS_JSON: providers({ apiKeyEnv: "LITELLM_API_KEY" }),
      }),
    ).toThrow("provider litellm requires a resolvable API key");
    expect(() =>
      getSettings({
        OPENGENI_ENVIRONMENT: "production",
        OPENGENI_MODEL_PROVIDERS_JSON: providers({ kind: "anonymous" }),
      }),
    ).not.toThrow();
  });
});
