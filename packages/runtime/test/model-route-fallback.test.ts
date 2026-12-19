import { describe, expect, test } from "bun:test";
import {
  withTrace,
  type Model,
  type ModelRequest,
  type ModelResponse,
  type ResponseStreamEvent,
} from "@openai/agents";
import {
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  withOrganizationAzureOpenAICredential,
  withOrganizationDirectCredential,
} from "@opengeni/config";

import {
  MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS,
  ModelRouteFallback,
  RouteFallbackModel,
  type ModelRoute,
  type ModelRouteExhaustionStore,
} from "../src/model-route-fallback";
import { requestPreparationModel } from "../src/model-route-fallback";
import { MultiProviderModelProvider } from "../src/model-provider-routing";
import { classifyProviderQuotaRefusal } from "../src/provider-quota";
import { withModelCallLifecycle } from "../src/model-request-capture";
import { ReplayableJsonOpenAI } from "../src/replayable-json-body";

const UPSTREAM = "gpt-6.1-sol";
const OPENAI: ModelRoute = {
  providerId: ORGANIZATION_OPENAI_PROVIDER_ID,
  productModelId: `${ORGANIZATION_OPENAI_MODEL_ID_PREFIX}${UPSTREAM}`,
  upstreamModelId: UPSTREAM,
};
const AZURE: ModelRoute = {
  providerId: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  productModelId: `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}${UPSTREAM}`,
  upstreamModelId: UPSTREAM,
};

/** The error the OpenAI SDK throws for a provider's HTTP answer. */
async function providerError(status: number, body: unknown): Promise<unknown> {
  const sdk = new ReplayableJsonOpenAI({
    apiKey: "test",
    baseURL: "https://provider.test/v1",
    maxRetries: 0,
    fetch: async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  });
  return await sdk
    .post("/responses", { body: { model: UPSTREAM, input: [] } })
    .then(() => null)
    .catch((caught: unknown) => caught);
}

/** OpenAI's answer when prepaid credits are used up and no card is on file. */
const insufficientQuota = () =>
  providerError(429, {
    error: {
      message: "You exceeded your current quota, please check your plan and billing details.",
      type: "insufficient_quota",
      code: "insufficient_quota",
    },
  });

type StoreCall =
  | { op: "read"; routeIds: readonly string[] }
  | { op: "markExhausted"; routeId: string; scope: string }
  | { op: "claimProbe"; routeId: string }
  | { op: "markRecovered"; routeId: string };

/** An in-memory exhaustion store with the shared-table semantics. */
function memoryStore(
  clock: { now: number },
  initial: Record<string, number> = {},
  options: { probeTakenUntil?: number } = {},
) {
  const rows = new Map(Object.entries(initial));
  const calls: StoreCall[] = [];
  const store: ModelRouteExhaustionStore = {
    async read(routeIds) {
      calls.push({ op: "read", routeIds });
      return routeIds.flatMap((routeId) => {
        const probeAfter = rows.get(routeId);
        return probeAfter === undefined ? [] : [{ routeId, probeAfter: new Date(probeAfter) }];
      });
    },
    async markExhausted(routeId, scope) {
      calls.push({ op: "markExhausted", routeId, scope });
      const probeAfter = clock.now + MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS;
      rows.set(routeId, probeAfter);
      return new Date(probeAfter);
    },
    async claimProbe(routeId) {
      calls.push({ op: "claimProbe", routeId });
      const probeAfter = rows.get(routeId);
      if (probeAfter === undefined) return null;
      if (options.probeTakenUntil !== undefined) return new Date(options.probeTakenUntil);
      if (probeAfter > clock.now) return new Date(probeAfter);
      rows.set(routeId, clock.now + MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS);
      return null;
    },
    async markRecovered(routeId) {
      calls.push({ op: "markRecovered", routeId });
      rows.delete(routeId);
    },
  };
  return { store, calls, rows };
}

function fallbackFor(store: ModelRouteExhaustionStore, clock: { now: number }) {
  return new ModelRouteFallback({ routes: [OPENAI, AZURE], store, now: () => clock.now });
}

async function collect<E>(events: AsyncIterable<E>): Promise<E[]> {
  const out: E[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("provider refusals that may move to another route", () => {
  test("an exhausted account's HTTP answer, in any scope, is a definitive refusal", async () => {
    expect(classifyProviderQuotaRefusal(await insufficientQuota())?.scope).toBe("quota");
    const credits = await providerError(402, { error: { message: "Insufficient Balance" } });
    expect(classifyProviderQuotaRefusal(credits)?.scope).toBe("credits");
    const monthly = await providerError(429, {
      error: { message: "You have reached your monthly usage limit for this API key." },
    });
    expect(classifyProviderQuotaRefusal(monthly)?.scope).toBe("monthly");
  });

  test("ordinary failures, rate limits and statusless errors never count", async () => {
    expect(
      classifyProviderQuotaRefusal(await providerError(500, { error: { message: "boom" } })),
    ).toBeNull();
    expect(
      classifyProviderQuotaRefusal(
        await providerError(429, {
          error: { message: "Rate limit reached for requests", code: "rate_limit_exceeded" },
        }),
      ),
    ).toBeNull();
    // A stream that failed after it began has no HTTP status, even when its
    // text reads as exhausted: the request may have run.
    expect(classifyProviderQuotaRefusal(new Error("insufficient_quota"))).toBeNull();
  });
});

describe("ModelRouteFallback", () => {
  test("an exhaustion refusal sends the same call to the fallback route at once", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    const fallback = fallbackFor(store, clock);
    const refusal = await insufficientQuota();
    const sent: string[] = [];
    const routed: string[] = [];
    const result = await fallback.call(
      async (route) => {
        sent.push(route.providerId);
        if (route === OPENAI) throw refusal;
        return `served by ${route.productModelId}`;
      },
      (route) => routed.push(route.providerId),
    );
    expect(result).toBe(`served by ${AZURE.productModelId}`);
    expect(sent).toEqual([OPENAI.providerId, AZURE.providerId]);
    expect(routed).toEqual([OPENAI.providerId, AZURE.providerId]);
    expect(calls).toContainEqual({
      op: "markExhausted",
      routeId: OPENAI.providerId,
      scope: "quota",
    });
    expect(fallback.isSkipped(OPENAI)).toBe(true);
  });

  test("any other failure ends the call on its route", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    const fallback = fallbackFor(store, clock);
    for (const failure of [
      await providerError(500, { error: { message: "server error" } }),
      new Error("insufficient_quota"),
    ]) {
      const sent: string[] = [];
      const thrown = await fallback
        .call(async (route) => {
          sent.push(route.providerId);
          throw failure;
        })
        .catch((error: unknown) => error);
      expect(thrown).toBe(failure);
      expect(sent).toEqual([OPENAI.providerId]);
    }
    expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
  });

  test("a stream moves only while it has produced nothing", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock);
    const fallback = fallbackFor(store, clock);
    const refusal = await insufficientQuota();
    const events = await collect(
      fallback.stream<{ type: string; from?: string }>(async function* (route) {
        // Some transports announce the response before any network I/O.
        yield { type: "response_started", from: route.providerId };
        if (route === OPENAI) throw refusal;
        yield { type: "output_text_delta", from: route.providerId };
        yield { type: "response_done", from: route.providerId };
      }),
    );
    expect(events).toEqual([
      { type: "response_started", from: AZURE.providerId },
      { type: "output_text_delta", from: AZURE.providerId },
      { type: "response_done", from: AZURE.providerId },
    ]);

    // Once output has streamed, a refusal-looking failure is the call's own.
    const late = await insufficientQuota();
    const opened: string[] = [];
    const thrown = await collect(
      fallbackFor(memoryStore(clock).store, clock).stream<{ type: string }>(
        async function* (route) {
          opened.push(route.providerId);
          yield { type: "output_text_delta" };
          throw late;
        },
      ),
    ).catch((error: unknown) => error);
    expect(thrown).toBe(late);
    expect(opened).toEqual([OPENAI.providerId]);
  });

  test("while the route is exhausted, calls skip it without sending to it", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock, {
      [OPENAI.providerId]: clock.now + 60_000,
    });
    const fallback = fallbackFor(store, clock);
    const sent: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await fallback.call(async (route) => {
        sent.push(route.providerId);
        return "ok";
      });
    }
    expect(sent).toEqual([AZURE.providerId, AZURE.providerId, AZURE.providerId]);
    // The shared state is read once per turn, and no probe is claimed early.
    expect(calls.filter((call) => call.op === "read")).toHaveLength(1);
    expect(calls.some((call) => call.op === "claimProbe")).toBe(false);
  });

  test("after the cooldown one call probes the route and its success switches back", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls, rows } = memoryStore(clock, {
      [OPENAI.providerId]: clock.now + 60_000,
    });
    const fallback = fallbackFor(store, clock);
    const sent: string[] = [];
    const send = async (route: ModelRoute) => {
      sent.push(route.providerId);
      return "ok";
    };
    await fallback.call(send);
    clock.now += 60_001;
    await fallback.call(send);
    await fallback.call(send);
    expect(sent).toEqual([AZURE.providerId, OPENAI.providerId, OPENAI.providerId]);
    expect(calls).toContainEqual({ op: "claimProbe", routeId: OPENAI.providerId });
    expect(calls).toContainEqual({ op: "markRecovered", routeId: OPENAI.providerId });
    expect(rows.has(OPENAI.providerId)).toBe(false);
  });

  test("a probe that is refused again restarts the cooldown and serves on the fallback", async () => {
    const clock = { now: 1_000_000 };
    const { store, rows } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    const refusal = await insufficientQuota();
    const sent: string[] = [];
    await fallback.call(async (route) => {
      sent.push(route.providerId);
      if (route === OPENAI) throw refusal;
      return "ok";
    });
    expect(sent).toEqual([OPENAI.providerId, AZURE.providerId]);
    expect(rows.get(OPENAI.providerId)).toBe(clock.now + MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS);
  });

  test("a probe another worker claimed keeps the route skipped", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(
      clock,
      { [OPENAI.providerId]: clock.now - 1 },
      { probeTakenUntil: clock.now + MODEL_ROUTE_EXHAUSTION_COOLDOWN_MS },
    );
    const fallback = fallbackFor(store, clock);
    const sent: string[] = [];
    await fallback.call(async (route) => {
      sent.push(route.providerId);
      return "ok";
    });
    expect(sent).toEqual([AZURE.providerId]);
  });

  test("when every route is exhausted the call still fails with a real refusal", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock, {
      [OPENAI.providerId]: clock.now + 60_000,
      [AZURE.providerId]: clock.now + 60_000,
    });
    const fallback = fallbackFor(store, clock);
    const refusals = new Map<string, unknown>([
      [OPENAI.providerId, await insufficientQuota()],
      [AZURE.providerId, await insufficientQuota()],
    ]);
    const sent: string[] = [];
    const thrown = await fallback
      .call(async (route) => {
        sent.push(route.providerId);
        throw refusals.get(route.providerId);
      })
      .catch((error: unknown) => error);
    // Skipped routes are the last resort, in order.
    expect(sent).toEqual([OPENAI.providerId, AZURE.providerId]);
    expect(thrown).toBe(refusals.get(AZURE.providerId));
  });

  test("the exhaustion state is best effort: a store failure never fails a call", async () => {
    const clock = { now: 1_000_000 };
    const failing: ModelRouteExhaustionStore = {
      read: async () => {
        throw new Error("database unavailable");
      },
      markExhausted: async () => {
        throw new Error("database unavailable");
      },
      claimProbe: async () => {
        throw new Error("database unavailable");
      },
      markRecovered: async () => {
        throw new Error("database unavailable");
      },
    };
    const errors: unknown[] = [];
    const fallback = new ModelRouteFallback({
      routes: [OPENAI, AZURE],
      store: failing,
      now: () => clock.now,
      onStoreError: (error) => errors.push(error),
    });
    const refusal = await insufficientQuota();
    const sent: string[] = [];
    const send = async (route: ModelRoute) => {
      sent.push(route.providerId);
      if (route === OPENAI) throw refusal;
      return "ok";
    };
    expect(await fallback.call(send)).toBe("ok");
    // Remembered in the turn even though the store failed.
    expect(await fallback.call(send)).toBe("ok");
    expect(sent).toEqual([OPENAI.providerId, AZURE.providerId, AZURE.providerId]);
    expect(errors.length).toBeGreaterThan(0);
  });

  test("a title admitted for later uses the first route not known to be exhausted", async () => {
    const clock = { now: 1_000_000 };
    const fresh = fallbackFor(memoryStore(clock).store, clock);
    expect(await fresh.preferredRoute()).toBe(OPENAI);
    const { store, calls } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const exhausted = fallbackFor(store, clock);
    expect(await exhausted.preferredRoute()).toBe(AZURE);
    expect(calls.some((call) => call.op === "claimProbe")).toBe(false);
  });
});

function fakeModel(
  name: string,
  behavior: { refuse?: unknown; log: string[]; requests?: ModelRequest[] },
): Model {
  return {
    async getResponse(request) {
      behavior.log.push(name);
      behavior.requests?.push(request);
      if (behavior.refuse) throw behavior.refuse;
      return { output: [], usage: {} as never, responseId: name } as unknown as ModelResponse;
    },
    async *getStreamedResponse(request) {
      behavior.log.push(name);
      behavior.requests?.push(request);
      if (behavior.refuse) throw behavior.refuse;
      yield { type: "response_done", response: { id: name } } as unknown as ResponseStreamEvent;
    },
    getRetryAdvice: () => ({ suggested: false, reason: name }) as never,
  };
}

describe("RouteFallbackModel", () => {
  test("sends the exact request on the fallback route's model and tells which route", async () => {
    const clock = { now: 1_000_000 };
    const fallback = fallbackFor(memoryStore(clock).store, clock);
    const log: string[] = [];
    const requests: ModelRequest[] = [];
    const primary = fakeModel("openai", { refuse: await insufficientQuota(), log, requests });
    const secondary = fakeModel("azure", { log, requests });
    const routed: string[] = [];
    const model = new RouteFallbackModel(
      fallback,
      primary,
      async (route) => {
        expect(route).toBe(AZURE);
        return secondary;
      },
      () => (route) => routed.push(route.providerId),
    );
    const request = { input: "hello", modelSettings: {}, tools: [] } as unknown as ModelRequest;
    const response = await model.getResponse(request);
    expect(response.responseId).toBe("azure");
    expect(log).toEqual(["openai", "azure"]);
    expect(requests[0]).toBe(request);
    expect(requests[1]).toBe(request);
    expect(routed).toEqual([OPENAI.providerId, AZURE.providerId]);

    const events = await collect(model.getStreamedResponse(request));
    expect((events[0] as { response: { id: string } }).response.id).toBe("azure");
    // The chosen route's model keeps preparing requests and advising retries.
    expect(requestPreparationModel(model)).toBe(primary);
    expect(model.getRetryAdvice({} as never)).toEqual({
      suggested: false,
      reason: "openai",
    } as never);
  });
});

describe("MultiProviderModelProvider with a route fallback", () => {
  const settings = withOrganizationAzureOpenAICredential(
    withOrganizationDirectCredential(
      getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_API_KEY: "sk-deployment" }),
      "openai",
      "sk-organization",
      { models: [{ upstreamModelId: UPSTREAM }] },
    ),
    "azure-organization-key",
    {
      endpoint: "https://example.openai.azure.com/openai/v1",
      models: [{ upstreamModelId: UPSTREAM }],
    },
  );

  test("wraps only the chosen route's model; the requested model name stays the chosen one", async () => {
    const clock = { now: 1_000_000 };
    const fallback = fallbackFor(memoryStore(clock).store, clock);
    const provider = new MultiProviderModelProvider(settings, fallback);
    const chosen = await provider.getModel(OPENAI.productModelId);
    expect(chosen).toBeInstanceOf(RouteFallbackModel);
    expect(await provider.getModel(AZURE.productModelId)).not.toBeInstanceOf(RouteFallbackModel);
    expect(
      await new MultiProviderModelProvider(settings).getModel(OPENAI.productModelId),
    ).not.toBeInstanceOf(RouteFallbackModel);
  });

  test("an exhausted organization OpenAI route serves the request on organization Azure OpenAI", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    const fallback = fallbackFor(store, clock);
    const hosts: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input : input.url,
      );
      hosts.push(url.host);
      if (url.host === "api.openai.com") {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "You exceeded your current quota, please check your plan and billing details.",
              type: "insufficient_quota",
              code: "insufficient_quota",
            },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "resp_azure",
          object: "response",
          created_at: 0,
          status: "completed",
          model: UPSTREAM,
          output: [
            {
              type: "message",
              id: "msg_1",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "hello", annotations: [] }],
            },
          ],
          usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    try {
      const provider = new MultiProviderModelProvider(settings, fallback);
      const routed: string[] = [];
      const response = await withModelCallLifecycle(
        { onModelRoute: (route) => routed.push(route.providerId) },
        async () =>
          await withTrace("route-fallback", async () =>
            (await provider.getModel(OPENAI.productModelId)).getResponse({
              systemInstructions: "Be brief.",
              input: "hi",
              modelSettings: {},
              tools: [],
              outputType: "text",
              handoffs: [],
              tracing: false,
            } as unknown as ModelRequest),
          ),
      );
      expect(response.responseId).toBe("resp_azure");
      expect(hosts).toEqual(["api.openai.com", "example.openai.azure.com"]);
      expect(routed).toEqual([OPENAI.providerId, AZURE.providerId]);
      expect(calls).toContainEqual({
        op: "markExhausted",
        routeId: OPENAI.providerId,
        scope: "quota",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
