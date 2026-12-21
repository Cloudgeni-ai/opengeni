import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@opengeni/core";
import * as db from "@opengeni/db";
import type { AccessGrant } from "@opengeni/contracts";
import { ModelCallError } from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { createModelCallService } from "../src/model-calls/service";
import * as rls from "../src/access-grant-rls";
import {
  databaseCatalogDocument,
  databaseCatalogSettings,
} from "./fixtures/database-model-catalog";

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});
function spy<T extends object, K extends keyof T>(target: T, key: K, impl: unknown) {
  const mock = spyOn(target, key as never).mockImplementation(impl as never);
  restores.push(() => mock.mockRestore());
  return mock;
}

const grant: AccessGrant = {
  accountId: "acct",
  workspaceId: "ws",
  subjectId: "caller",
  principalKind: "api_key",
  permissions: ["sessions:create"],
};
const caller = {
  grant,
  accountId: grant.accountId,
  workspaceId: grant.workspaceId,
  subjectId: grant.subjectId,
  requestId: "server-request",
};
const AZURE_MODEL = "organization-azure-openai/text-embedding-3-large";
// Unusual spacing and digits a JSON round trip would change: the answer must
// come back exactly as the provider sent it.
const PROVIDER_BODY =
  '{\n  "object": "list",\n  "data": [\n    {"object": "embedding", "index": 0, "embedding": [0.0123456789012345678, -1.50E-3]},\n    {"object": "embedding", "index": 1, "embedding": [1e-7, 0.10000000000000001]}\n  ],\n  "model": "text-embedding-3-large",\n  "usage": {"prompt_tokens": 9, "total_tokens": 9}\n}\n';
const SINGLE_BODY =
  '{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.5,0.25]}],"model":"text-embedding-3-large","usage":{"prompt_tokens":1,"total_tokens":1}}';

type Row = {
  kind: "chat" | "embedding";
  upstreamModelId: string;
  retiredAt: Date | null;
};

function harness(
  options: {
    row?: Row | null;
    providerKind?: "azure_openai" | "openai";
    credential?: { apiKey: string; endpoint: string | null } | null;
    euOnly?: boolean;
    policy?: unknown;
    respond?: () => Response;
    /** Deployment settings; a database catalog also takes `catalog`. */
    settings?: Partial<Settings>;
    /** The deployment catalog document the database holds. */
    catalog?: unknown;
  } = {},
) {
  const settings = testSettings(options.settings ?? {});
  const row =
    options.row === undefined
      ? { kind: "embedding" as const, upstreamModelId: "text-embedding-3-large", retiredAt: null }
      : options.row;
  spy(
    rls,
    "withAccessGrantSessionRlsContext",
    async (_d: unknown, _g: unknown, fn: () => unknown) => fn(),
  );
  spy(rls, "billingOriginForAccessGrant", async () => "api");
  const lookups = spy(db, "getOrganizationModelProviderCustomModelForExecution", async () =>
    row
      ? {
          id: "row",
          accountId: "acct",
          providerKind: options.providerKind ?? "azure_openai",
          label: null,
          listPricingModelId: "text-embedding-3-large",
          listPricing: null,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...row,
        }
      : null,
  );
  spy(db, "getWorkspaceModelPolicy", async () => options.policy ?? null);
  if (options.catalog !== undefined)
    spy(db, "getDeploymentModelCatalog", async () => ({
      document: options.catalog,
      version: 1,
      updatedAt: new Date(),
    }));
  spy(
    core,
    "settingsWithInferenceResidency",
    async (_db: unknown, input: { settings: Settings }) =>
      options.euOnly ? { ...input.settings, requiredModelGeography: "eu" } : input.settings,
  );
  spy(db, "loadOrganizationModelProviderCredential", async () =>
    options.credential === undefined
      ? { apiKey: "org-key", endpoint: "https://contoso.openai.azure.com" }
      : options.credential,
  );
  const admit = spy(core, "admitModelCall", async () => ({ allowed: true }));
  const settle = spy(core, "settleModelUsage", async () => ({ pricedCostMicros: 0 }));
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Headers }> = [];
  const embeddingsFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    calls.push({ url: String(url), body, headers: new Headers(init?.headers) });
    if (options.respond) return options.respond();
    return new Response(typeof body.input === "string" ? SINGLE_BODY : PROVIDER_BODY, {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const service = createModelCallService({ db: {} as never, settings, embeddingsFetch });
  return { service, calls, admit, settle, lookups };
}

describe("embeddings on an organization embedding model", () => {
  test("with a database catalog, the route joins the deployment catalog, not the environment's registry", async () => {
    // Hosted production: the environment's model registry only supplies the
    // catalog's host transports and does not read as a catalog of its own.
    const h = harness({ settings: databaseCatalogSettings, catalog: databaseCatalogDocument });
    const output = await h.service.embed({
      ...caller,
      request: { model: AZURE_MODEL, input: "only" },
    });
    expect(output.model).toBe(AZURE_MODEL);
    expect(new TextDecoder().decode(output.body)).toBe(SINGLE_BODY);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe("https://contoso.openai.azure.com/openai/v1/embeddings");
  });

  test("forwards the request to the exact Azure deployment and returns its bytes unchanged", async () => {
    const h = harness();
    const output = await h.service.embed({
      ...caller,
      request: {
        model: AZURE_MODEL,
        input: ["first", "second"],
        dimensions: 512,
        encoding_format: "float",
        tenantLabel: "customer-a",
      },
    });
    expect(new TextDecoder().decode(output.body)).toBe(PROVIDER_BODY);
    expect(output.model).toBe(AZURE_MODEL);
    expect(h.lookups.mock.calls[0]![1]).toMatchObject({
      providerKind: "azure_openai",
      upstreamModelId: "text-embedding-3-large",
    });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe("https://contoso.openai.azure.com/openai/v1/embeddings");
    expect(h.calls[0]!.body).toEqual({
      model: "text-embedding-3-large",
      input: ["first", "second"],
      dimensions: 512,
      encoding_format: "float",
    });
    expect(h.calls[0]!.headers.get("api-key")).toBe("org-key");
    expect(h.calls[0]!.headers.get("authorization")).toBeNull();
    expect(h.admit.mock.calls[0]![1]).toMatchObject({
      model: AZURE_MODEL,
      chargesOpenGeniCredits: false,
    });
    expect(h.settle.mock.calls[0]![2]).toMatchObject({
      accountId: "acct",
      workspaceId: "ws",
      model: AZURE_MODEL,
      chargesOpenGeniCredits: false,
      sourceId: "model_call:server-request",
      billingOrigin: "api",
      initiator: { kind: "service", subjectId: "caller" },
      initiatorContext: {
        modelCallId: "server-request",
        model: AZURE_MODEL,
        tenantLabel: "customer-a",
      },
      normalizedUsage: { telemetry: { inputTokens: 9, outputTokens: 0 }, totalTokens: 9 },
      debitMetadata: { modelCallId: "server-request" },
    });
  });

  test("prices the call from the deployment's base model", async () => {
    const h = harness();
    await h.service.embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } });
    const settings = h.settle.mock.calls[0]![0] as Parameters<typeof core.settleModelUsage>[0];
    const { modelListPriceKnown } = await import("@opengeni/config");
    expect(modelListPriceKnown(settings, AZURE_MODEL)).toBe(true);
  });

  test("sends only the fields the caller set", async () => {
    const h = harness();
    await h.service.embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } });
    expect(h.calls[0]!.body).toEqual({ model: "text-embedding-3-large", input: "query" });
  });

  test("an organization OpenAI model signs with the organization's key as a bearer", async () => {
    const h = harness({
      providerKind: "openai",
      credential: { apiKey: "openai-org-key", endpoint: null },
    });
    await h.service.embed({
      ...caller,
      request: { model: "organization-openai/text-embedding-3-large", input: "query" },
    });
    expect(h.calls[0]!.url).toBe("https://api.openai.com/v1/embeddings");
    expect(h.calls[0]!.headers.get("authorization")).toBe("Bearer openai-org-key");
    expect(h.calls[0]!.body.model).toBe("text-embedding-3-large");
  });

  test.each([
    [
      "a chat model on the connection",
      { row: { kind: "chat", upstreamModelId: "gpt", retiredAt: null } },
      AZURE_MODEL,
    ],
    ["a model outside organization connections", {}, "codex/gpt-6-luna"],
  ] as const)("%s is a typed 400", async (_label, options, model) => {
    const h = harness(options as never);
    const error = await h.service
      .embed({ ...caller, request: { model, input: "query" } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({
      status: 400,
      type: "invalid_request_error",
      code: "model_not_embedding",
      param: "model",
    });
    expect(h.calls).toHaveLength(0);
    expect(h.admit).not.toHaveBeenCalled();
  });

  test.each([
    ["no such model", { row: null }],
    [
      "a removed model",
      { row: { kind: "embedding", upstreamModelId: "x", retiredAt: new Date() } },
    ],
    [
      "a model the workspace policy blocks",
      { policy: { allowCreditModels: true, allowedProviders: ["openai"], allowedModels: null } },
    ],
  ] as const)("%s is model_not_found", async (_label, options) => {
    const h = harness(options as never);
    const error = await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 404, code: "model_not_found" });
    expect(h.calls).toHaveLength(0);
  });

  test("a provider rate limit is a 429 that passes on its retry-after headers", async () => {
    const h = harness({
      respond: () =>
        Response.json(
          { error: { code: "429", message: "Rate limit" } },
          { status: 429, headers: { "retry-after-ms": "1500", "retry-after": "2" } },
        ),
    });
    const error = (await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught)) as ModelCallError;
    expect(error).toMatchObject({
      status: 429,
      type: "rate_limit_error",
      code: "provider_rate_limited",
    });
    expect(error.headers).toEqual({ "retry-after-ms": "1500", "retry-after": "2" });
    expect(h.settle).not.toHaveBeenCalled();
  });

  test("a request the provider rejects is a 400 with its message", async () => {
    const h = harness({
      respond: () =>
        Response.json(
          { error: { message: "This model's maximum context length is 8192 tokens" } },
          { status: 400 },
        ),
    });
    const error = (await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught)) as ModelCallError;
    expect(error).toMatchObject({ status: 400, code: "provider_rejected_request" });
    expect(error.message).toContain("8192 tokens");
    expect(error.headers).toEqual({});
  });

  test.each([
    [
      "an outage",
      () => new Response("unavailable", { status: 503, headers: { "retry-after": "5" } }),
      { "retry-after": "5" },
    ],
    ["a timeout", () => new Response("", { status: 408 }), {}],
    ["a malformed answer", () => Response.json({ data: [] }), {}],
  ] as const)("%s is a 502", async (_label, respond, headers) => {
    const h = harness({ respond });
    const error = (await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught)) as ModelCallError;
    expect(error).toMatchObject({ status: 502, type: "api_error", code: "provider_error" });
    expect(error.headers).toEqual(headers);
  });

  test("an EU-only workspace never sends to a route without an EU record", async () => {
    const h = harness({ euOnly: true });
    const error = await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 422, code: "region_restricted" });
    expect(h.calls).toHaveLength(0);
  });

  test("a revoked connection fails closed without calling the provider", async () => {
    const h = harness({ credential: null });
    const error = await h.service
      .embed({ ...caller, request: { model: AZURE_MODEL, input: "query" } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ModelCallError);
    expect(h.calls).toHaveLength(0);
    expect(h.settle).not.toHaveBeenCalled();
  });
});
