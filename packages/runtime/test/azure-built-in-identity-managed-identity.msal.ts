// The built-in Azure OpenAI connection signing in through Microsoft's real
// managed identity client (MSAL) against a stand-in App Service identity
// endpoint. MSAL keeps the identity source, endpoint and network client of
// the first managed identity client it creates for the whole process, so
// azure-built-in-identity.test.ts runs this file in a process of its own.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { configuredProviders, type Settings } from "@opengeni/config";
import { resetSharedAzureEntraAccessTokenSources } from "@opengeni/network/azure-entra";
import { testSettings } from "@opengeni/testing/settings";
import { buildProviderClient } from "../src/model-provider-client";
import { requestBodyText } from "../src/replayable-json-body";

const originalFetch = globalThis.fetch;
let settings: Settings;
let requests: { url: string; headers: Headers; body: Record<string, unknown> }[];
let modelStatus: number;

beforeEach(() => {
  resetSharedAzureEntraAccessTokenSources();
  requests = [];
  modelStatus = 200;
  settings = testSettings({
    sandboxBackend: "none",
    openaiProvider: "azure",
    openaiApiKey: "unrelated-key-must-not-leak",
    azureOpenaiAuthMode: "managed_identity",
    azureOpenaiApiKey: undefined,
    azureOpenaiAdToken: undefined,
    azureOpenaiBaseUrl: "https://builtin-identity.openai.azure.com/openai/v1",
    azureTenantId: "tenant",
    azureClientId: "client",
    openaiModel: "reasoning-deployment",
    openaiAllowedModels: "reasoning-deployment,small-deployment",
    openaiReasoningEffort: "high",
    openaiResponsesWebSocketEnabled: false,
    openaiMaxRetries: 0,
  });
  globalThis.fetch = (async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
    if (url.startsWith("https://login.microsoftonline.com/")) {
      throw new Error("a managed identity never signs in as an app registration");
    }
    requests.push({
      url,
      headers: new Headers(init?.headers),
      body: JSON.parse(await requestBodyText(init?.body)),
    });
    if (modelStatus !== 200)
      return Response.json({ error: { message: "refused" } }, { status: modelStatus });
    return Response.json({
      id: "resp-test",
      status: "completed",
      model: "reasoning-deployment",
      output: [],
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
  resetSharedAzureEntraAccessTokenSources();
});

test("system and user-assigned managed identities use the SDK endpoint, Cognitive Services audience and refresh", async () => {
  const identityRequests: URL[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      identityRequests.push(new URL(request.url));
      expect(request.headers.get("x-identity-header")).toBe("fake-identity-header");
      return Response.json({
        access_token: `managed-${identityRequests.length}`,
        expires_on: String(Math.floor(Date.now() / 1000) + 3600),
        resource: "https://cognitiveservices.azure.com",
        token_type: "Bearer",
      });
    },
  });
  process.env.IDENTITY_ENDPOINT = `${server.url}identity`;
  process.env.IDENTITY_HEADER = "fake-identity-header";
  try {
    const start = Date.now();
    for (const clientId of [undefined, "00000000-0000-4000-8000-000000000001"]) {
      setSystemTime(start);
      identityRequests.length = 0;
      requests = [];
      const managedSettings = {
        ...settings,
        azureOpenaiAuthMode: "managed_identity" as const,
        azureClientId: clientId,
        azureFederatedTokenFile: undefined,
      };
      const client = buildProviderClient(configuredProviders(managedSettings)[0]!, managedSettings);
      const send = () => client.responses.create({ model: "reasoning-deployment", input: "hello" });
      await send();
      await send();
      expect(identityRequests).toHaveLength(1);
      // Refusal discards both the wrapper cache and the SDK credential's cache.
      modelStatus = 401;
      expect(await send().catch((error: unknown) => error)).toMatchObject({ status: 401 });
      modelStatus = 200;
      await send();
      expect(identityRequests).toHaveLength(2);
      expect(identityRequests[0]!.searchParams.get("client_id")).toBe(
        managedSettings.azureClientId ?? null,
      );
      expect(identityRequests[0]!.searchParams.get("resource")).toBe(
        "https://cognitiveservices.azure.com",
      );
      expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer managed-2");
      setSystemTime(Date.now() + 55 * 60_000);
      await send();
      expect(identityRequests).toHaveLength(3);
      expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer managed-3");
      expect(requests.every(({ headers }) => !headers.has("api-key"))).toBe(true);
    }
  } finally {
    server.stop(true);
  }
});
