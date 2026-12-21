import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  configuredProviders,
  organizationCompatibleProviderId,
  withOrganizationCompatibleProviders,
  type Settings,
} from "@opengeni/config";
import { COMPATIBLE_MODEL_NO_API_KEY } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing";

import { buildProviderClient, compatibleEndpointFetch } from "../src/model-provider-client";

// A local stand-in for Azure AI Foundry's model inference endpoint
// (`https://RESOURCE.services.ai.azure.com/models`). Fake key only.
const KEY = "fake-foundry-key";
let server: ReturnType<typeof Bun.serve>;
let seen: { url: URL; headers: Headers }[];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push({ url: new URL(request.url), headers: request.headers });
      return Response.json({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: "Mistral-Large-3",
        choices: [
          { index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } },
        ],
      });
    },
  });
});
afterAll(() => server.stop(true));
beforeEach(() => {
  seen = [];
});

function endpoint(
  options: { authHeader?: "authorization_bearer" | "api_key_header"; apiVersion?: string },
  apiKey: string = KEY,
) {
  const id = "00000000-0000-4000-8000-00000000f0d1";
  const settings: Settings = withOrganizationCompatibleProviders(
    testSettings({ modelEndpointsAllowPrivateNetworkTargets: true, openaiMaxRetries: 0 }),
    [
      {
        id,
        baseUrl: `${server.url.origin}/models`,
        api: "chat",
        ...options,
        models: [{ upstreamModelId: "Mistral-Large-3" }],
        apiKey,
      },
    ],
  );
  const provider = configuredProviders(settings).find(
    (candidate) => candidate.id === organizationCompatibleProviderId(id),
  )!;
  return { settings, provider };
}

async function ask(options: Parameters<typeof endpoint>[0], apiKey?: string) {
  const { settings, provider } = endpoint(options, apiKey);
  await buildProviderClient(provider, settings).chat.completions.create({
    model: "Mistral-Large-3",
    messages: [{ role: "user", content: "Reply OK." }],
  });
  return seen.at(-1)!;
}

describe("an OpenAI-compatible endpoint's request options", () => {
  test("api_key_header sends the key as api-key and never as a bearer", async () => {
    const request = await ask({ authHeader: "api_key_header", apiVersion: "2024-05-01-preview" });
    expect(request.url.pathname).toBe("/models/chat/completions");
    expect(request.url.searchParams.get("api-version")).toBe("2024-05-01-preview");
    expect([...request.url.searchParams.keys()]).toEqual(["api-version"]);
    expect(request.headers.get("api-key")).toBe(KEY);
    expect(request.headers.get("authorization")).toBeNull();
  });

  test("the default stays a bearer with no query", async () => {
    const request = await ask({});
    expect(request.url.search).toBe("");
    expect(request.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(request.headers.get("api-key")).toBeNull();
  });

  test("an endpoint without a key sends neither header, whatever its key header", async () => {
    const request = await ask({ authHeader: "api_key_header" }, COMPATIBLE_MODEL_NO_API_KEY);
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("api-key")).toBeNull();
  });

  test("the signing fetch moves the SDK's bearer into api-key", async () => {
    const { settings, provider } = endpoint({ authHeader: "api_key_header" });
    const sent: Headers[] = [];
    const signed = compatibleEndpointFetch(provider, settings, (async (
      _input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      sent.push(new Headers(init?.headers));
      return Response.json({});
    }) as typeof fetch);
    await signed("https://contoso.services.ai.azure.com/models/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(sent[0]!.get("api-key")).toBe(KEY);
    expect(sent[0]!.has("authorization")).toBe(false);
  });
});
