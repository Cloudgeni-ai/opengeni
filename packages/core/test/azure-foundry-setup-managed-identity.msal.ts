// The deployment identity's setup sign-in through Microsoft's real managed
// identity client (MSAL) against a stand-in App Service identity endpoint.
// MSAL keeps the identity source, endpoint and network client of the first
// managed identity client it creates for the whole process, so
// azure-foundry-setup.test.ts runs this file in a process of its own.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { resetSharedAzureEntraAccessTokenSources } from "@opengeni/network/azure-entra";
import { testSettings } from "@opengeni/testing";

import { organizationAzureEntraSetupToken } from "../src/domain/direct-model-provider";

const RESOURCE = "https://contoso-ai.openai.azure.com/openai/v1";
let identityServer: ReturnType<typeof Bun.serve>;
let identityRequests: URL[];
/** The identity endpoint's answer; null issues a token. */
let identityRefusal: number | null;

// One stand-in endpoint serves every test in this file, because MSAL keeps
// the first endpoint it detects.
beforeAll(() => {
  identityServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      identityRequests.push(new URL(request.url));
      if (identityRefusal !== null)
        return Response.json(
          { error: "invalid_request", error_description: "Identity not found" },
          { status: identityRefusal },
        );
      return Response.json({
        access_token: "managed-setup-token",
        expires_on: String(Math.floor(Date.now() / 1000) + 3600),
        resource: "https://cognitiveservices.azure.com",
        token_type: "Bearer",
      });
    },
  });
  process.env.IDENTITY_ENDPOINT = `${identityServer.url}identity`;
  process.env.IDENTITY_HEADER = "fake-identity-header";
});

afterAll(() => {
  identityServer.stop(true);
});

beforeEach(() => {
  resetSharedAzureEntraAccessTokenSources();
  identityRequests = [];
  identityRefusal = null;
});

afterEach(() => {
  resetSharedAzureEntraAccessTokenSources();
});

test("saving a connection that uses the deployment's identity signs in once as the host's managed identity", async () => {
  const settings = testSettings({
    azureOpenaiDeploymentIdentityEnabled: true,
    azureOpenaiDeploymentIdentityAuth: "managed_identity",
    azureClientId: "00000000-0000-4000-8000-0000000000b1",
  });
  expect(
    await organizationAzureEntraSetupToken(settings, { source: "deployment_identity" }, RESOURCE),
  ).toEqual({ bearerToken: "managed-setup-token" });
  expect(identityRequests).toHaveLength(1);
  expect(identityRequests[0]!.searchParams.get("client_id")).toBe(
    "00000000-0000-4000-8000-0000000000b1",
  );
});

test("a managed identity the operator doesn't offer is refused before any sign-in", async () => {
  const settings = testSettings({ azureOpenaiDeploymentIdentityAuth: "managed_identity" });
  await expect(
    organizationAzureEntraSetupToken(settings, { source: "deployment_identity" }, RESOURCE),
  ).rejects.toThrow("doesn’t offer its own identity");
  expect(identityRequests).toHaveLength(0);
});

test("a managed identity the host doesn't have is a 422 to fix, not an outage to retry", async () => {
  const settings = testSettings({
    azureOpenaiDeploymentIdentityEnabled: true,
    azureOpenaiDeploymentIdentityAuth: "managed_identity",
    azureClientId: "00000000-0000-4000-8000-0000000000b2",
  });
  const failure = async () =>
    await organizationAzureEntraSetupToken(
      settings,
      { source: "deployment_identity" },
      RESOURCE,
    ).then(
      () => null,
      (error: unknown) => error as { status: number; message: string },
    );
  // A wrong AZURE_CLIENT_ID, or a host without that identity.
  for (const status of [400, 403]) {
    identityRefusal = status;
    expect(await failure()).toMatchObject({
      status: 422,
      message: expect.stringContaining("didn’t accept this deployment’s identity"),
    });
  }
  // The instance metadata service answers 404 while it is updating.
  for (const status of [404, 503]) {
    identityRefusal = status;
    expect(await failure()).toMatchObject({
      status: 502,
      message: "We couldn’t reach Microsoft Entra ID. Try again shortly.",
    });
  }
});

test("an operator's resource list limits which endpoints the deployment's identity signs in for", async () => {
  const settings = testSettings({
    azureOpenaiDeploymentIdentityEnabled: true,
    azureOpenaiDeploymentIdentityAuth: "managed_identity",
    azureOpenaiDeploymentIdentityAllowedResources: ["contoso-ai"],
  });
  expect(
    await organizationAzureEntraSetupToken(settings, { source: "deployment_identity" }, RESOURCE),
  ).toEqual({ bearerToken: "managed-setup-token" });
  expect(identityRequests).toHaveLength(1);
  await expect(
    organizationAzureEntraSetupToken(
      settings,
      { source: "deployment_identity" },
      "https://someone-else.openai.azure.com/openai/v1",
    ),
  ).rejects.toMatchObject({ status: 422 });
  // Refused before any sign-in.
  expect(identityRequests).toHaveLength(1);
});
