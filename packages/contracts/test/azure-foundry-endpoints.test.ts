import { describe, expect, test } from "bun:test";

import {
  azureOpenAIResourceOf,
  AzureOpenAIEndpoint,
  COMPATIBLE_MODEL_NO_API_KEY,
  CompatibleModelApiVersion,
  compatibleModelAuthorizationHeaders,
  CompatibleModelBaseUrl,
  compatibleModelDefaultQuery,
  compatibleModelRequestUrl,
  CreateOrganizationCompatibleEndpointRequest,
  DirectModelProviderMetadata,
  OrganizationCompatibleEndpoint,
} from "../src";

const VERTEX = "https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi";

describe("Azure OpenAI resource endpoints", () => {
  test("every host of one resource is read as its Azure OpenAI v1 base URL", () => {
    for (const input of [
      "https://contoso.openai.azure.com",
      "https://contoso.openai.azure.com/",
      "https://contoso.openai.azure.com/openai/v1/",
      "https://Contoso.cognitiveservices.azure.com",
      "https://contoso.cognitiveservices.azure.com/openai/v1",
      "https://contoso.services.ai.azure.com",
      "https://contoso.services.ai.azure.com/openai/v1",
      "https://contoso.services.ai.azure.com/api/projects/demo-project",
      " https://contoso.services.ai.azure.com/api/projects/demo/ ",
    ]) {
      expect(AzureOpenAIEndpoint.parse(input)).toBe("https://contoso.openai.azure.com/openai/v1");
      expect(azureOpenAIResourceOf(input)).toBe("contoso");
    }
  });

  test("anything that isn't one of the resource's own endpoints is refused", () => {
    for (const input of [
      "",
      "not-a-url",
      "http://contoso.services.ai.azure.com",
      "https://contoso.services.ai.azure.com.evil.test",
      "https://contoso.evil.test/services.ai.azure.com",
      "https://services.ai.azure.com",
      "https://a.b.services.ai.azure.com",
      "https://contoso.ai.azure.com",
      "https://contoso.azure.com",
      "https://contoso.cognitiveservices.azure.com:8443",
      "https://user:pass@contoso.cognitiveservices.azure.com",
      "https://contoso.cognitiveservices.azure.com/redirect",
      // A Foundry project path belongs only on the Foundry host.
      "https://contoso.openai.azure.com/api/projects/demo",
      "https://contoso.services.ai.azure.com/api/projects/demo/extra",
      "https://contoso.services.ai.azure.com/models",
      "https://contoso.services.ai.azure.com/openai/v1?api-version=1",
      "https://contoso.services.ai.azure.com#fragment",
    ]) {
      expect(AzureOpenAIEndpoint.safeParse(input).success).toBe(false);
    }
  });
});

describe("Azure AI Foundry's model inference base URL", () => {
  test("on a Foundry host, /models is the base URL rather than a pasted model listing", () => {
    for (const input of [
      "https://contoso.services.ai.azure.com/models",
      "https://contoso.services.ai.azure.com/models/",
      "https://contoso.services.ai.azure.com/models/chat/completions",
    ])
      expect(CompatibleModelBaseUrl.parse(input)).toBe(
        "https://contoso.services.ai.azure.com/models",
      );
    // Elsewhere a pasted /models listing is still trimmed off.
    expect(CompatibleModelBaseUrl.parse("https://api.example.com/v1/models")).toBe(
      "https://api.example.com/v1",
    );
    expect(CompatibleModelBaseUrl.parse("https://api.example.com/models")).toBe(
      "https://api.example.com",
    );
    expect(
      CompatibleModelBaseUrl.parse("https://contoso.services.ai.azure.com/openai/v1/models"),
    ).toBe("https://contoso.services.ai.azure.com/openai/v1");
  });
});

describe("OpenAI-compatible request options", () => {
  test("the key is sent as a bearer by default, or as an api-key header", () => {
    expect(compatibleModelAuthorizationHeaders("k")).toEqual({ authorization: "Bearer k" });
    expect(compatibleModelAuthorizationHeaders("k", "authorization_bearer")).toEqual({
      authorization: "Bearer k",
    });
    expect(compatibleModelAuthorizationHeaders("k", "api_key_header")).toEqual({ "api-key": "k" });
    // An endpoint without a key sends neither header.
    expect(
      compatibleModelAuthorizationHeaders(COMPATIBLE_MODEL_NO_API_KEY, "api_key_header"),
    ).toEqual({});
  });

  test("an api-version is the only query a request carries", () => {
    expect(compatibleModelRequestUrl("https://x.test/models", "/chat/completions")).toBe(
      "https://x.test/models/chat/completions",
    );
    expect(
      compatibleModelRequestUrl("https://x.test/models", "/chat/completions", "2024-05-01-preview"),
    ).toBe("https://x.test/models/chat/completions?api-version=2024-05-01-preview");
    expect(compatibleModelDefaultQuery("2024-05-01-preview")).toEqual({
      "api-version": "2024-05-01-preview",
    });
    expect(compatibleModelDefaultQuery(null)).toBeUndefined();
    for (const value of ["2024-05-01-preview", "2025-04-01", "v1", "preview", "1.0"])
      expect(CompatibleModelApiVersion.parse(value)).toBe(value);
    for (const value of [
      "",
      " ",
      "2024&key=x",
      "2024?x",
      "a b",
      "../v1",
      "-preview",
      "x".repeat(65),
    ])
      expect(CompatibleModelApiVersion.safeParse(value).success).toBe(false);
  });

  test("a workspace endpoint keeps its options; other providers can't set them", () => {
    const parsed = DirectModelProviderMetadata.parse({
      provider: "openai_compatible",
      baseUrl: "https://contoso.services.ai.azure.com/models",
      model: "Mistral-Large-3",
      authHeader: "api_key_header",
      apiVersion: "2024-05-01-preview",
    });
    expect(parsed.authHeader).toBe("api_key_header");
    expect(parsed.apiVersion).toBe("2024-05-01-preview");
    for (const field of [{ authHeader: "api_key_header" }, { apiVersion: "2024-05-01-preview" }])
      expect(
        DirectModelProviderMetadata.safeParse({
          provider: "azure_openai",
          endpoint: "https://contoso.openai.azure.com",
          model: "gpt-deployment",
          ...field,
        }).success,
      ).toBe(false);
    expect(
      DirectModelProviderMetadata.safeParse({
        provider: "openai_compatible",
        baseUrl: "https://api.example.com/v1",
        model: "m",
        authHeader: "cookie",
      }).success,
    ).toBe(false);
  });

  test("Vertex AI takes neither option", () => {
    for (const field of [{ authHeader: "api_key_header" }, { apiVersion: "2024-05-01-preview" }]) {
      expect(
        DirectModelProviderMetadata.safeParse({
          provider: "openai_compatible",
          baseUrl: VERTEX,
          model: "gemini",
          ...field,
        }).success,
      ).toBe(false);
      expect(
        CreateOrganizationCompatibleEndpointRequest.safeParse({
          operationId: "00000000-0000-4000-8000-000000000001",
          baseUrl: VERTEX,
          model: "gemini",
          ...field,
        }).success,
      ).toBe(false);
    }
    // The default bearer is not an option Vertex AI refuses.
    expect(
      DirectModelProviderMetadata.safeParse({
        provider: "openai_compatible",
        baseUrl: VERTEX,
        model: "gemini",
        authHeader: "authorization_bearer",
      }).success,
    ).toBe(true);
  });

  test("an organization endpoint takes and reports both options", () => {
    const request = CreateOrganizationCompatibleEndpointRequest.parse({
      operationId: "00000000-0000-4000-8000-000000000001",
      baseUrl: "https://contoso.services.ai.azure.com/models",
      apiKey: "k",
      model: "Mistral-Large-3",
      authHeader: "api_key_header",
      apiVersion: "2024-05-01-preview",
    });
    expect(request).toMatchObject({
      authHeader: "api_key_header",
      apiVersion: "2024-05-01-preview",
    });
    const listed = OrganizationCompatibleEndpoint.parse({
      id: "00000000-0000-4000-8000-000000000002",
      status: "active",
      version: 1,
      baseUrl: "https://contoso.services.ai.azure.com/models",
      api: "chat",
      label: null,
      hasKey: true,
      authHeader: "api_key_header",
      apiVersion: "2024-05-01-preview",
      models: [],
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(listed.authHeader).toBe("api_key_header");
    // An older server reports neither, which reads as a bearer and no query.
    const { authHeader: _authHeader, apiVersion: _apiVersion, ...older } = listed;
    expect(OrganizationCompatibleEndpoint.parse(older).authHeader).toBeUndefined();
  });
});
