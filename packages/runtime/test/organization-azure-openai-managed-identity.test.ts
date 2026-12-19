import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  configuredProviders,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  withOrganizationAzureOpenAIEntraCredential,
  type Settings,
} from "@opengeni/config";
import { resetSharedAzureEntraAccessTokenSources } from "@opengeni/network/azure-entra";
import { testSettings } from "@opengeni/testing";

import {
  buildProviderClient,
  OrganizationAzureOpenAIUnavailableError,
} from "../src/model-provider";

// Fake identity endpoint and Azure; no real credential is used.
const ENDPOINT = "https://organization-azure-managed-identity.openai.azure.com/openai/v1";
const DEPLOYMENT = "gpt-6.1-sol";

const originalFetch = globalThis.fetch;
const previousEndpoint = process.env.IDENTITY_ENDPOINT;
const previousHeader = process.env.IDENTITY_HEADER;
let identityServer: ReturnType<typeof Bun.serve>;
let identityRequests: URL[];
let modelRequests: Headers[];
let entraRequests: string[];

beforeEach(() => {
  resetSharedAzureEntraAccessTokenSources();
  identityRequests = [];
  modelRequests = [];
  entraRequests = [];
  identityServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      identityRequests.push(new URL(request.url));
      return Response.json({
        access_token: `managed-${identityRequests.length}`,
        expires_on: String(Math.floor(Date.now() / 1000) + 3600),
        resource: "https://cognitiveservices.azure.com",
        token_type: "Bearer",
      });
    },
  });
  process.env.IDENTITY_ENDPOINT = `${identityServer.url}identity`;
  process.env.IDENTITY_HEADER = "fake-identity-header";
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(identityServer.url.origin)) return await originalFetch(input, init);
    if (url.startsWith("https://login.microsoftonline.com/")) {
      entraRequests.push(url);
      return Response.json({ error: "unexpected" }, { status: 400 });
    }
    modelRequests.push(new Headers(init?.headers));
    return Response.json({
      id: "resp-1",
      object: "response",
      created_at: 0,
      status: "completed",
      model: DEPLOYMENT,
      output: [],
    });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  identityServer.stop(true);
  resetSharedAzureEntraAccessTokenSources();
  if (previousEndpoint === undefined) delete process.env.IDENTITY_ENDPOINT;
  else process.env.IDENTITY_ENDPOINT = previousEndpoint;
  if (previousHeader === undefined) delete process.env.IDENTITY_HEADER;
  else process.env.IDENTITY_HEADER = previousHeader;
});

function client(overrides: Partial<Settings>) {
  const settings = withOrganizationAzureOpenAIEntraCredential(
    testSettings({
      openaiApiKey: "sk-deployment-must-not-leak",
      openaiMaxRetries: 0,
      ...overrides,
    }),
    { source: "deployment_identity" },
    { endpoint: ENDPOINT, models: [{ upstreamModelId: DEPLOYMENT }] },
  );
  const provider = configuredProviders(settings).find(
    (candidate) => candidate.id === ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  )!;
  return { settings, provider };
}

test("the host's managed identity signs an organization connection that uses the deployment's identity", async () => {
  for (const clientId of [undefined, "00000000-0000-4000-8000-0000000000a1"]) {
    resetSharedAzureEntraAccessTokenSources();
    identityRequests.length = 0;
    modelRequests.length = 0;
    const { settings, provider } = client({
      azureOpenaiDeploymentIdentityEnabled: true,
      azureOpenaiDeploymentIdentityAuth: "managed_identity",
      azureClientId: clientId,
      // An app secret is configured as well; the managed identity is still the one used.
      azureTenantId: "99999999-8888-4777-8666-555555555555",
      azureClientSecret: "fake-deployment-client-secret",
    });
    expect(provider.azureEntra).toEqual({ source: "deployment_identity" });
    await buildProviderClient(provider, settings).responses.create({
      model: DEPLOYMENT,
      input: "hello",
    });
    expect(identityRequests).toHaveLength(1);
    expect(identityRequests[0]!.searchParams.get("client_id")).toBe(clientId ?? null);
    expect(identityRequests[0]!.searchParams.get("resource")).toBe(
      "https://cognitiveservices.azure.com",
    );
    expect(modelRequests[0]!.get("authorization")).toBe("Bearer managed-1");
    expect(modelRequests[0]!.has("api-key")).toBe(false);
  }
  // Never the app registration, and never the deployment's own key.
  expect(entraRequests).toHaveLength(0);
  expect(
    modelRequests.every((headers) => !String(headers.get("authorization")).includes("sk-")),
  ).toBe(true);
});

test("a managed identity the operator doesn't offer fails closed", () => {
  const { settings, provider } = client({ azureOpenaiDeploymentIdentityAuth: "managed_identity" });
  expect(provider.azureEntra).toBeUndefined();
  expect(() =>
    buildProviderClient({ ...provider, azureEntra: { source: "deployment_identity" } }, settings),
  ).toThrow(OrganizationAzureOpenAIUnavailableError);
  expect(identityRequests).toHaveLength(0);
});
