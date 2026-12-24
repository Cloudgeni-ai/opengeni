import { describe, expect, test } from "bun:test";
import { directModelConnectionSpec } from "@opengeni/contracts";

import {
  azureOpenAIDeploymentIdentityAvailable,
  deploymentAzureOpenAIIdentityAllowsEndpoint,
  deploymentAzureOpenAIIdentityCredential,
  getSettings,
  organizationCompatibleModelId,
  resolveModelProvider,
  usesHostManagedAzureIdentity,
  withDirectModelProviders,
  withOrganizationCompatibleProviders,
} from "../src";

function base(env: Record<string, string> = {}) {
  return getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_API_KEY: "sk-deployment", ...env });
}

const FOUNDRY = "https://contoso.services.ai.azure.com/models";

describe("OpenAI-compatible request options in the provider overlay", () => {
  const connection = {
    id: "00000000-0000-4000-8000-0000000000f1",
    version: 1,
    subjectId: null,
    kind: "api_key",
    status: "active",
    providerDomain: "contoso.services.ai.azure.com",
    metadata: {
      credentialRole: "direct_openai_compatible",
      directModelProvider: {
        provider: "openai_compatible",
        baseUrl: FOUNDRY,
        model: "Mistral-Large-3",
        authHeader: "api_key_header",
        apiVersion: "2024-05-01-preview",
      },
    },
    apiKey: "foundry-key",
  };

  test("a workspace endpoint sends its key as api-key and a public api-version", () => {
    const spec = directModelConnectionSpec(connection)!;
    const route = resolveModelProvider(
      withDirectModelProviders(base(), [connection]),
      spec.modelId,
    )!;
    expect(route.provider.baseUrl).toBe(FOUNDRY);
    expect(route.provider.apiKey).toBe("foundry-key");
    expect(route.provider.compatibleAuthHeader).toBe("api_key_header");
    expect(route.provider.defaultQuery).toEqual({ "api-version": "2024-05-01-preview" });
    expect(route.provider.publicDefaultQueryNames).toEqual(["api-version"]);
  });

  test("an endpoint without options keeps a bearer and no query", () => {
    const plain = {
      ...connection,
      providerDomain: "api.example.com",
      metadata: {
        credentialRole: "direct_openai_compatible",
        directModelProvider: {
          provider: "openai_compatible",
          baseUrl: "https://api.example.com/v1",
          model: "m",
        },
      },
    };
    const spec = directModelConnectionSpec(plain)!;
    const route = resolveModelProvider(withDirectModelProviders(base(), [plain]), spec.modelId)!;
    expect(route.provider.compatibleAuthHeader).toBeUndefined();
    expect(route.provider.defaultQuery).toBeUndefined();
  });

  test("an organization endpoint carries the same options", () => {
    const id = "00000000-0000-4000-8000-0000000000f2";
    const settings = withOrganizationCompatibleProviders(base(), [
      {
        id,
        baseUrl: FOUNDRY,
        api: "chat",
        authHeader: "api_key_header",
        apiVersion: "2024-05-01-preview",
        models: [{ upstreamModelId: "Mistral-Large-3" }],
        apiKey: "foundry-key",
      },
    ]);
    const route = resolveModelProvider(
      settings,
      organizationCompatibleModelId(id, "Mistral-Large-3"),
    )!;
    expect(route.provider.compatibleAuthHeader).toBe("api_key_header");
    expect(route.provider.defaultQuery).toEqual({ "api-version": "2024-05-01-preview" });
  });

  test("only an own OpenAI-compatible endpoint may set the key header", () => {
    expect(() =>
      base({
        OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
          {
            id: "operator-gateway",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "k",
            compatibleAuthHeader: "api_key_header",
            models: [{ id: "m" }],
          },
        ]),
      }),
    ).toThrow(/OpenAI-compatible endpoint/u);
  });
});

describe("the deployment identity for organization Azure OpenAI connections", () => {
  const app = {
    AZURE_TENANT_ID: "99999999-8888-4777-8666-555555555555",
    AZURE_CLIENT_ID: "44444444-3333-4222-8111-000000000000",
    AZURE_FEDERATED_TOKEN_FILE: "/var/run/secrets/azure/tokens/azure-identity-token",
  };

  test("managed_identity signs in as the host's identity, user-assigned with a client ID", () => {
    const systemAssigned = base({
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: "managed_identity",
    });
    expect(azureOpenAIDeploymentIdentityAvailable(systemAssigned)).toBe(true);
    expect(deploymentAzureOpenAIIdentityCredential(systemAssigned)).toEqual({
      source: "managed_identity",
    });
    const userAssigned = base({
      ...app,
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: "managed_identity",
    });
    // The app's token file is configured too, but the chosen identity is the
    // managed one: neither stands in for the other.
    expect(deploymentAzureOpenAIIdentityCredential(userAssigned)).toEqual({
      source: "managed_identity",
      clientId: app.AZURE_CLIENT_ID,
    });
  });

  test("the default stays the deployment's Entra app", () => {
    const settings = base({ ...app, OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true" });
    expect(settings.azureOpenaiDeploymentIdentityAuth).toBe("deployment_identity");
    expect(deploymentAzureOpenAIIdentityCredential(settings)).toEqual({
      tenantId: app.AZURE_TENANT_ID,
      clientId: app.AZURE_CLIENT_ID,
      federatedTokenFile: app.AZURE_FEDERATED_TOKEN_FILE,
    });
  });

  test("nothing is offered until the operator turns it on", () => {
    expect(deploymentAzureOpenAIIdentityCredential(base(app))).toBeNull();
    expect(azureOpenAIDeploymentIdentityAvailable(base(app))).toBe(false);
  });

  test("startup refuses a managed identity that isn't turned on, or an unknown mode", () => {
    expect(() =>
      base({ OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: "managed_identity" }),
    ).toThrow(/OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true/u);
    expect(() =>
      base({
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: "developer_login",
      }),
    ).toThrow();
    // The default mode still needs the app's identity.
    expect(() => base({ OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true" })).toThrow(
      /AZURE_TENANT_ID/u,
    );
  });

  test("an operator can limit the identity to named Azure OpenAI resources", () => {
    const open = base({ ...app, OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true" });
    expect(open.azureOpenaiDeploymentIdentityAllowedResources).toBeUndefined();
    expect(
      deploymentAzureOpenAIIdentityAllowsEndpoint(
        open,
        "https://anyone.openai.azure.com/openai/v1",
      ),
    ).toBe(true);
    const limited = base({
      ...app,
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
      OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES: " Contoso-AI , fabrikam ",
    });
    expect(limited.azureOpenaiDeploymentIdentityAllowedResources).toEqual([
      "contoso-ai",
      "fabrikam",
    ]);
    expect(
      deploymentAzureOpenAIIdentityAllowsEndpoint(
        limited,
        "https://contoso-ai.openai.azure.com/openai/v1",
      ),
    ).toBe(true);
    for (const endpoint of [
      "https://other.openai.azure.com/openai/v1",
      "https://contoso-ai.openai.azure.com.example.com/openai/v1",
      "https://contoso-ai.cognitiveservices.azure.com/openai/v1",
      "not a url",
      null,
    ]) {
      expect(deploymentAzureOpenAIIdentityAllowsEndpoint(limited, endpoint)).toBe(false);
    }
    // A blank list is unset; a malformed name or a list without the identity turned on is refused.
    expect(
      base({
        ...app,
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES: " ",
      }).azureOpenaiDeploymentIdentityAllowedResources,
    ).toBeUndefined();
    expect(() =>
      base({
        ...app,
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES: "contoso.openai.azure.com",
      }),
    ).toThrow();
    expect(() =>
      base({ OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES: "contoso-ai" }),
    ).toThrow(/OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true/u);
  });

  test("startup requires the resource list, or *, where several organizations can connect", () => {
    const enabled = { ...app, OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true" };
    const list = "OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES";
    for (const auth of ["deployment_identity", "managed_identity"]) {
      const shared = {
        ...enabled,
        OPENGENI_PRODUCT_ACCESS_MODE: "configured",
        OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: auth,
      };
      expect(() => base(shared)).toThrow(new RegExp(`needs ${list} .*or to \\* to let`, "u"));
      expect(() => base({ ...shared, [list]: " " })).toThrow(list);
      expect(() => base({ ...shared, [list]: "contoso-ai" })).not.toThrow();
      const every = base({ ...shared, [list]: "*" });
      expect(
        deploymentAzureOpenAIIdentityAllowsEndpoint(
          every,
          "https://any.openai.azure.com/openai/v1",
        ),
      ).toBe(true);
    }
    // One organization, or the identity off: nothing to set.
    expect(() => base({ ...enabled, OPENGENI_PRODUCT_ACCESS_MODE: "local" })).not.toThrow();
    expect(() => base({ ...app, OPENGENI_PRODUCT_ACCESS_MODE: "configured" })).not.toThrow();
    // A star next to names is a mistake, not a wildcard.
    expect(() => base({ ...enabled, [list]: "contoso-ai,*" })).toThrow();
  });

  test("the host's managed identity is in use through either sign-in", () => {
    const url = { OPENGENI_AZURE_OPENAI_BASE_URL: "https://contoso.openai.azure.com/openai/v1" };
    expect(usesHostManagedAzureIdentity(base())).toBe(false);
    expect(
      usesHostManagedAzureIdentity(
        base({ ...app, OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true" }),
      ),
    ).toBe(false);
    expect(
      usesHostManagedAzureIdentity(
        base({
          OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED: "true",
          OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH: "managed_identity",
        }),
      ),
    ).toBe(true);
    expect(
      usesHostManagedAzureIdentity(
        base({
          ...url,
          OPENGENI_OPENAI_PROVIDER: "azure",
          OPENGENI_AZURE_OPENAI_AUTH_MODE: "managed_identity",
        }),
      ),
    ).toBe(true);
  });
});
