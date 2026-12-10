import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  configuredProviders,
  withDirectModelProviders,
  withOrganizationCompatibleProviders,
} from "@opengeni/config";
import { directModelConnectionSpec, vertexAiBaseUrl } from "@opengeni/contracts";
import { resetSharedGoogleServiceAccountAccessTokenSources } from "@opengeni/network/google-service-account";
import { testSettings } from "@opengeni/testing";
import { generateKeyPairSync } from "node:crypto";

import { buildProviderClient, compatibleEndpointFetch } from "../src/model-provider-client";

// Generated for this run; no real key material lives in the repository.
const keyFile = JSON.stringify({
  type: "service_account",
  project_id: "example-project",
  private_key_id: "test-key-id",
  private_key: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
  client_email: "opengeni@example-project.iam.gserviceaccount.com",
});
const baseUrl = vertexAiBaseUrl({ project: "example-project", location: "europe-west4" });

// Unique to this file so no other test shares the connection identity.
const connection = {
  id: "00000000-0000-4000-8000-00000000be7a",
  version: 1,
  subjectId: null,
  kind: "api_key",
  status: "active",
  providerDomain: "europe-west4-aiplatform.googleapis.com",
  metadata: {
    credentialRole: "direct_openai_compatible",
    directModelProvider: {
      provider: "openai_compatible",
      baseUrl,
      model: "google/gemini-3.8-flash",
      api: "chat",
      label: "Vertex AI",
    },
  },
};
const spec = directModelConnectionSpec(connection)!;

function workspaceProvider(apiKey?: string) {
  const settings = withDirectModelProviders(testSettings(), [
    { ...connection, ...(apiKey ? { apiKey } : {}) },
  ]);
  return {
    settings,
    provider: configuredProviders(settings).find((candidate) => candidate.id === spec.providerId)!,
  };
}

const originalFetch = globalThis.fetch;
let tokenRequests: Array<{ url: string; body: string }>;
let tokens: string[];
let tokenStatus: number;

beforeEach(() => {
  resetSharedGoogleServiceAccountAccessTokenSources();
  tokenRequests = [];
  tokens = ["ya29.first", "ya29.second", "ya29.third"];
  tokenStatus = 200;
  // Only Google's token endpoint is reached through the process-wide fetch.
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url !== "https://oauth2.googleapis.com/token")
      throw new Error(`unexpected request to ${url}`);
    tokenRequests.push({ url, body: String(init?.body) });
    return tokenStatus === 200
      ? Response.json({ access_token: tokens.shift(), expires_in: 3600, token_type: "Bearer" })
      : Response.json({ error: "invalid_grant" }, { status: tokenStatus });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("a Vertex AI endpoint connected as an OpenAI-compatible endpoint", () => {
  test("every model request carries a Google access token made from the key file", async () => {
    const { settings, provider } = workspaceProvider(keyFile);
    expect(provider).toMatchObject({
      kind: "direct-compatible-workspace",
      api: "chat",
      label: "Vertex AI",
      baseUrl,
    });
    const seen: Array<{ url: string; authorization: string | null; body: string }> = [];
    let status = 200;
    const transport = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        body: String(init?.body),
      });
      return Response.json({ choices: [] }, { status });
    }) as typeof fetch;
    const signed = compatibleEndpointFetch(provider, settings, transport);
    const request = {
      method: "POST",
      // What the OpenAI SDK sends for this client: its placeholder key.
      headers: { authorization: "Bearer opengeni-google-vertex-ai" },
      body: JSON.stringify({ model: "google/gemini-3.8-flash", messages: [] }),
    };
    await signed(`${baseUrl}/chat/completions`, request);
    await signed(`${baseUrl}/chat/completions`, request);
    // One sign-in serves both requests.
    expect(tokenRequests).toHaveLength(1);
    expect(seen.map((entry) => entry.authorization)).toEqual([
      "Bearer ya29.first",
      "Bearer ya29.first",
    ]);
    // A token Vertex AI refuses is dropped, so the next request signs in again.
    status = 401;
    expect((await signed(`${baseUrl}/chat/completions`, request)).status).toBe(401);
    status = 200;
    await signed(`${baseUrl}/chat/completions`, request);
    expect(tokenRequests).toHaveLength(2);
    expect(seen.at(-1)!.authorization).toBe("Bearer ya29.second");
    // The key file never leaves the process: not to Vertex AI, not to Google's token endpoint.
    for (const sent of [...seen.map((entry) => entry.body), ...tokenRequests.map((t) => t.body)]) {
      expect(sent).not.toContain("PRIVATE KEY");
      expect(sent).not.toContain("private_key");
    }
    for (const entry of seen) expect(entry.url).toBe(`${baseUrl}/chat/completions`);
  });

  test("the model client is built with a placeholder, never the key file", () => {
    const { settings, provider } = workspaceProvider(keyFile);
    const client = buildProviderClient(provider, settings);
    expect(client.apiKey).toBe("opengeni-google-vertex-ai");
    expect(client.baseURL).toBe(baseUrl);
    // No sign-in happens until a request is made.
    expect(tokenRequests).toHaveLength(0);
  });

  test("a key Google refuses answers as a 401 that says to reconnect", async () => {
    const { settings, provider } = workspaceProvider(keyFile);
    tokenStatus = 400;
    let reached = 0;
    const signed = compatibleEndpointFetch(provider, settings, (async () => {
      reached++;
      return Response.json({});
    }) as typeof fetch);
    const response = await signed(`${baseUrl}/chat/completions`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: "google_service_account_sign_in_refused" },
    });
    expect(reached).toBe(0);
  });

  test("without a usable service account key it fails closed before any request", () => {
    for (const apiKey of ["AIzaSyNotAServiceAccount", "ya29.an-access-token", "{}"]) {
      const { settings, provider } = workspaceProvider(apiKey);
      expect(() => buildProviderClient(provider, settings)).toThrow(
        "no usable service account key",
      );
      expect(() => compatibleEndpointFetch(provider, settings)).toThrow(
        "no usable service account key",
      );
    }
    const missing = workspaceProvider();
    expect(() => buildProviderClient(missing.provider, missing.settings)).toThrow(
      "model connection key is unavailable",
    );
    // A Vertex AI host with another path is never sent a stored key as a bearer.
    const { settings, provider } = workspaceProvider(keyFile);
    expect(() =>
      compatibleEndpointFetch(
        { ...provider, baseUrl: "https://aiplatform.googleapis.com/v1" },
        settings,
      ),
    ).toThrow("no usable service account key");
    expect(tokenRequests).toHaveLength(0);
  });

  test("an organization's Vertex AI endpoint signs in the same way", async () => {
    const settings = withOrganizationCompatibleProviders(testSettings(), [
      {
        id: "00000000-0000-4000-8000-00000000be7b",
        baseUrl,
        api: "chat",
        label: "Vertex AI",
        models: [{ upstreamModelId: "google/gemini-3.8-flash" }],
        apiKey: keyFile,
      },
    ]);
    const provider = configuredProviders(settings).find(
      (candidate) => candidate.kind === "direct-compatible-organization",
    )!;
    const seen: Array<string | null> = [];
    const signed = compatibleEndpointFetch(provider, settings, (async (
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ choices: [] });
    }) as typeof fetch);
    await signed(`${baseUrl}/chat/completions`, { method: "POST", body: "{}" });
    expect(seen).toEqual(["Bearer ya29.first"]);
    expect(buildProviderClient(provider, settings).apiKey).toBe("opengeni-google-vertex-ai");
  });

  test("any other compatible endpoint keeps sending its own key", async () => {
    const other = {
      ...connection,
      id: "00000000-0000-4000-8000-00000000be7c",
      providerDomain: "api.example.com",
      metadata: {
        credentialRole: "direct_openai_compatible",
        directModelProvider: {
          provider: "openai_compatible",
          baseUrl: "https://api.example.com/v1",
          model: "org/model",
        },
      },
    };
    const settings = withDirectModelProviders(testSettings(), [{ ...other, apiKey: "sk-own-key" }]);
    const provider = configuredProviders(settings).find(
      (candidate) => candidate.id === directModelConnectionSpec(other)!.providerId,
    )!;
    const seen: Array<string | null> = [];
    const signed = compatibleEndpointFetch(provider, settings, (async (
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ choices: [] });
    }) as typeof fetch);
    await signed("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-own-key" },
      body: "{}",
    });
    expect(seen).toEqual(["Bearer sk-own-key"]);
    expect(tokenRequests).toHaveLength(0);
  });
});
