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
import { markProviderFailureBeforeOutput } from "../src/provider-quota";
import { withModelCallLifecycle } from "../src/model-request-capture";
import { ReplayableJsonOpenAI } from "../src/replayable-json-body";
import {
  failedResponsesRefusal,
  responsesStreamingTerminalError,
  ResponsesStreamingTerminalError,
} from "../src/responses-terminal-error";
import { isLifecycleStreamEvent } from "../src/stream-lifecycle";
import { OpenGeniChatCompletionsModel } from "../src/model-provider-routing";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { generateSessionTitle } from "../src/index";
import OpenAI from "openai";
import type { ResolvedModelProvider } from "@opengeni/config";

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
  return new ModelRouteFallback({
    routes: [OPENAI, AZURE],
    store,
    now: () => clock.now,
  });
}

async function collect<E>(events: AsyncIterable<E>): Promise<E[]> {
  const out: E[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("provider refusals that may move to another route", () => {
  test("an exhausted account's HTTP answer, in any scope, is a definitive refusal", async () => {
    expect(classifyProviderQuotaRefusal(await insufficientQuota())?.scope).toBe("quota");
    const credits = await providerError(402, {
      error: { message: "Insufficient Balance" },
    });
    expect(classifyProviderQuotaRefusal(credits)?.scope).toBe("credits");
    const monthly = await providerError(429, {
      error: {
        message: "You have reached your monthly usage limit for this API key.",
      },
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
          error: {
            message: "Rate limit reached for requests",
            code: "rate_limit_exceeded",
          },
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
    expect(calls).toContainEqual({
      op: "claimProbe",
      routeId: OPENAI.providerId,
    });
    expect(calls).toContainEqual({
      op: "markRecovered",
      routeId: OPENAI.providerId,
    });
    expect(rows.has(OPENAI.providerId)).toBe(false);
  });

  test("overlapping probe claims each settle their own, so a later call never waits forever", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const claims: Array<() => void> = [];
    store.claimProbe = async () => {
      await new Promise<void>((resolve) => claims.push(resolve));
      throw new Error("database unavailable");
    };
    const until = async (ready: () => boolean) => {
      for (let i = 0; i < 200 && !ready(); i += 1) await Bun.sleep(1);
      expect(ready()).toBe(true);
    };
    const fallback = fallbackFor(store, clock);
    const sends: Array<() => void> = [];
    const send = async () => {
      await new Promise<void>((resolve) => sends.push(resolve));
      return "ok";
    };
    const first = fallback.call(send);
    const second = fallback.call(send);
    await until(() => claims.length === 2);
    claims[0]!();
    await until(() => sends.length === 1);
    // The third call waits for the first call's probe while the second claims too.
    const third = fallback.call(send);
    await Bun.sleep(5);
    claims[1]!();
    await until(() => sends.length >= 2);
    const release = setInterval(() => {
      for (const go of sends) go();
      for (const go of claims) go();
    }, 1);
    try {
      expect(await Promise.race([Promise.all([first, second, third]), Bun.sleep(2_000)])).toEqual([
        "ok",
        "ok",
        "ok",
      ]);
    } finally {
      clearInterval(release);
    }
  });

  test("a probe that is refused again restarts the cooldown and serves on the fallback", async () => {
    const clock = { now: 1_000_000 };
    const { store, rows } = memoryStore(clock, {
      [OPENAI.providerId]: clock.now - 1,
    });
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
    const { store, calls } = memoryStore(clock, {
      [OPENAI.providerId]: clock.now - 1,
    });
    const exhausted = fallbackFor(store, clock);
    expect(await exhausted.preferredRoute()).toBe(AZURE);
    expect(calls.some((call) => call.op === "claimProbe")).toBe(false);
  });

  /** A stream whose first output waits for `release`; lifecycle events come first. */
  function gatedStream(release: Promise<void>, outcome: "output" | unknown) {
    return async function* () {
      yield { type: "response_started" };
      await release;
      if (outcome !== "output") throw outcome;
      yield { type: "output_text_delta", delta: "hi" };
    };
  }

  test("a title admitted while the turn probes the exhausted route follows the probe's recovery", async () => {
    const clock = { now: 1_000_000 };
    const { store, rows } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentOn: string[] = [];
    const turnCall = collect(
      fallback.stream((route) => {
        sentOn.push(route.providerId);
        return gatedStream(released, "output")();
      }),
    );
    // The turn's request went out on the chosen route as the probe; the
    // title is admitted now, before the probe has an outcome.
    while (sentOn.length === 0) await Bun.sleep(1);
    expect(sentOn).toEqual([OPENAI.providerId]);
    const title = fallback.preferredRoute();
    release();
    expect(await title).toBe(OPENAI);
    await turnCall;
    expect(rows.has(OPENAI.providerId)).toBe(false);
  });

  test("a title admitted while the turn probes the exhausted route stays on the fallback when refused again", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    const refusal = await insufficientQuota();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentOn: string[] = [];
    const turnCall = collect(
      fallback.stream((route) => {
        sentOn.push(route.providerId);
        return gatedStream(released, route === OPENAI ? refusal : "output")();
      }),
    );
    while (sentOn.length === 0) await Bun.sleep(1);
    const title = fallback.preferredRoute();
    release();
    expect(await title).toBe(AZURE);
    await turnCall;
    expect(sentOn).toEqual([OPENAI.providerId, AZURE.providerId]);
  });

  test("another call during the probe waits for its outcome instead of skipping the route", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentOn: string[] = [];
    const turnCall = collect(
      fallback.stream((route) => {
        sentOn.push(`turn:${route.providerId}`);
        return gatedStream(released, "output")();
      }),
    );
    while (sentOn.length === 0) await Bun.sleep(1);
    const titleCall = fallback.call(async (route) => {
      sentOn.push(`title:${route.providerId}`);
      return "title";
    });
    await Bun.sleep(5);
    // Nothing is decided for the title before the probe's outcome.
    expect(sentOn).toEqual([`turn:${OPENAI.providerId}`]);
    release();
    expect(await titleCall).toBe("title");
    await turnCall;
    expect(sentOn).toEqual([`turn:${OPENAI.providerId}`, `title:${OPENAI.providerId}`]);
    // One probe claim for the turn; the title never claims another.
    expect(calls.filter((call) => call.op === "claimProbe")).toHaveLength(1);
  });

  test("a probe that ends without an outcome releases the calls waiting on it", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentOn: string[] = [];
    const turnCall = collect(
      fallback.stream((route) => {
        sentOn.push(route.providerId);
        return gatedStream(released, new Error("connection reset"))();
      }),
    ).catch((error: unknown) => error);
    while (sentOn.length === 0) await Bun.sleep(1);
    const title = fallback.preferredRoute();
    release();
    expect(await turnCall).toBeInstanceOf(Error);
    // Not recovered and not refused again: still known as exhausted.
    expect(await title).toBe(AZURE);
  });

  test("an aborted wait for the probe answers from what is known", async () => {
    const clock = { now: 1_000_000 };
    const { store } = memoryStore(clock, { [OPENAI.providerId]: clock.now - 1 });
    const fallback = fallbackFor(store, clock);
    const never = new Promise<void>(() => undefined);
    const sentOn: string[] = [];
    void collect(
      fallback.stream((route) => {
        sentOn.push(route.providerId);
        return gatedStream(never, "output")();
      }),
    );
    while (sentOn.length === 0) await Bun.sleep(1);
    const controller = new AbortController();
    const title = fallback.preferredRoute({ signal: controller.signal });
    controller.abort();
    expect(await title).toBe(AZURE);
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
      return {
        output: [],
        usage: {} as never,
        responseId: name,
      } as unknown as ModelResponse;
    },
    async *getStreamedResponse(request) {
      behavior.log.push(name);
      behavior.requests?.push(request);
      if (behavior.refuse) throw behavior.refuse;
      yield {
        type: "response_done",
        response: { id: name },
      } as unknown as ResponseStreamEvent;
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
    const primary = fakeModel("openai", {
      refuse: await insufficientQuota(),
      log,
      requests,
    });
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
    const request = {
      input: "hello",
      modelSettings: {},
      tools: [],
    } as unknown as ModelRequest;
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

/** An organization's OpenAI API key route, with its Azure OpenAI route serving the same model. */
const settings = withOrganizationAzureOpenAICredential(
  withOrganizationDirectCredential(
    getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_OPENAI_API_KEY: "sk-deployment",
    }),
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

describe("MultiProviderModelProvider with a route fallback", () => {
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

// ---------------------------------------------------------------------------
// A provider that opens a stream (HTTP 200, opening events) before its billing
// check, then fails it for exhausted credits or quota.
// ---------------------------------------------------------------------------

/** OpenAI's terminal error for an organization with no credits left. */
const CREDIT_REFUSAL = {
  code: "credit_balance_exhausted",
  type: "insufficient_quota",
  message: "Your credit balance is exhausted. Add credits to keep using the API.",
};

const responseObject = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  object: "response",
  created_at: 0,
  status,
  model: UPSTREAM,
  output: [],
  ...extra,
});
const messageItem = (text: string, status = "completed") => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  status,
  content: status === "completed" ? [{ type: "output_text", text, annotations: [] }] : [],
});
/** The lifecycle events every Responses stream opens with. */
const opening = (id: string) => [
  {
    type: "response.created",
    sequence_number: 0,
    response: responseObject(id, "in_progress"),
  },
  {
    type: "response.in_progress",
    sequence_number: 1,
    response: responseObject(id, "in_progress"),
  },
];
const textStart = (text: string) => [
  {
    type: "response.output_item.added",
    sequence_number: 2,
    output_index: 0,
    item: messageItem("", "in_progress"),
  },
  {
    type: "response.output_text.delta",
    sequence_number: 3,
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: text,
  },
];
const answer = (id: string, text: string) => [
  ...opening(id),
  ...textStart(text),
  {
    type: "response.output_item.done",
    sequence_number: 4,
    output_index: 0,
    item: messageItem(text),
  },
  {
    type: "response.completed",
    sequence_number: 5,
    response: responseObject(id, "completed", {
      output: [messageItem(text)],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    }),
  },
];
const failedEvent = (id: string, error: Record<string, unknown>) => ({
  type: "response.failed",
  sequence_number: 9,
  response: responseObject(id, "failed", { error }),
});

function responsesSse(events: readonly unknown[], headers: Record<string, string> = {}): Response {
  return new Response(
    events
      .map((event) => {
        const type = String((event as { type?: unknown }).type);
        return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
      })
      .join(""),
    {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-request-id": "req_test",
        ...headers,
      },
    },
  );
}

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Serve every provider request from `answerFor(host)`; records hosts and request bodies. */
async function withProviders<T>(
  answerFor: (host: string) => Response,
  run: (sent: { hosts: string[]; bodies: string[] }) => Promise<T>,
): Promise<T> {
  const sent = { hosts: [] as string[], bodies: [] as string[] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input : input.url,
    );
    sent.hosts.push(url.host);
    const body = init?.body ?? (input instanceof Request ? await input.clone().text() : "");
    sent.bodies.push(typeof body === "string" ? body : new TextDecoder().decode(body as never));
    return answerFor(url.host);
  }) as typeof fetch;
  try {
    return await run(sent);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const turnRequest = () =>
  ({
    systemInstructions: "Be brief.",
    input: "hi",
    modelSettings: {},
    tools: [],
    outputType: "text",
    handoffs: [],
    tracing: false,
  }) as unknown as ModelRequest;

async function drain<E>(events: AsyncIterable<E>): Promise<{ seen: E[]; error: unknown }> {
  const seen: E[] = [];
  try {
    for await (const event of events) seen.push(event);
    return { seen, error: undefined };
  } catch (error) {
    return { seen, error };
  }
}

/** The events a turn receives from the chosen route's model, with the route fallback. */
async function streamWithFallback(fallback: ModelRouteFallback, routed: string[] = []) {
  const provider = new MultiProviderModelProvider(settings, fallback);
  return await withModelCallLifecycle(
    { onModelRoute: (route) => routed.push(route.providerId) },
    async () =>
      await withTrace("route-fallback", async () =>
        drain((await provider.getModel(OPENAI.productModelId)).getStreamedResponse(turnRequest())),
      ),
  );
}

/** The events a turn receives from one route's own model, without any route fallback. */
async function streamWithoutFallback(route: ModelRoute) {
  const provider = new MultiProviderModelProvider(settings);
  return await withTrace("no-route-fallback", async () =>
    drain((await provider.getModel(route.productModelId)).getStreamedResponse(turnRequest())),
  );
}

const rawType = (event: unknown) => {
  const value = event as { type: string; event?: { type?: string } };
  return value.type === "model" ? `model:${value.event?.type}` : value.type;
};

describe("a streamed refusal after the provider's opening events", () => {
  test("created then failed for exhausted credits moves the turn to the fallback route", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    const fallback = fallbackFor(store, clock);
    await withProviders(
      (host) =>
        host === "api.openai.com"
          ? responsesSse([...opening("resp_openai"), failedEvent("resp_openai", CREDIT_REFUSAL)])
          : responsesSse(answer("resp_azure", "hello")),
      async (sent) => {
        const routed: string[] = [];
        const { seen, error } = await streamWithFallback(fallback, routed);
        expect(error).toBeUndefined();
        expect(sent.hosts).toEqual(["api.openai.com", "example.openai.azure.com"]);
        expect(routed).toEqual([OPENAI.providerId, AZURE.providerId]);
        expect(calls).toContainEqual({
          op: "markExhausted",
          routeId: OPENAI.providerId,
          scope: "credits",
        });
        expect(fallback.isSkipped(OPENAI)).toBe(true);

        // The turn sees exactly the fallback route's own stream: nothing of
        // the refused attempt, lifecycle events first and in order.
        const own = await streamWithoutFallback(AZURE);
        expect(JSON.stringify(seen)).toBe(JSON.stringify(own.seen));
        expect(JSON.stringify(seen)).not.toContain("resp_openai");
        expect(seen.slice(0, 3).map(rawType)).toEqual([
          "response_started",
          "model:response.created",
          "model:response.in_progress",
        ]);
        // Both routes were sent the same request body.
        expect(sent.bodies[0]).toBe(sent.bodies[1]);
      },
    );
  });

  test("the replayed lifecycle events reach the turn unchanged and in order", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    await withProviders(
      () => responsesSse(answer("resp_openai", "hello")),
      async (sent) => {
        const viaFallback = await streamWithFallback(fallbackFor(store, clock));
        const own = await streamWithoutFallback(OPENAI);
        expect(viaFallback.error).toBeUndefined();
        expect(JSON.stringify(viaFallback.seen)).toBe(JSON.stringify(own.seen));
        expect(viaFallback.seen.map(rawType)).toEqual(own.seen.map(rawType));
        expect(viaFallback.seen.slice(0, 3).map(rawType)).toEqual([
          "response_started",
          "model:response.created",
          "model:response.in_progress",
        ]);
        // The request the model sees is byte-identical with and without the fallback.
        expect(sent.hosts).toEqual(["api.openai.com", "api.openai.com"]);
        expect(sent.bodies[0]).toBe(sent.bodies[1]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      },
    );
  });

  test("a text delta first, then the same failure, stays on the route", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    await withProviders(
      () =>
        responsesSse([
          ...opening("resp_openai"),
          ...textStart("Hel"),
          failedEvent("resp_openai", CREDIT_REFUSAL),
        ]),
      async (sent) => {
        const { seen, error } = await streamWithFallback(fallbackFor(store, clock));
        expect(error).toBeInstanceOf(ResponsesStreamingTerminalError);
        expect(sent.hosts).toEqual(["api.openai.com"]);
        expect(seen.map(rawType)).toContain("output_text_delta");
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      },
    );
  });

  test("rate limits with a retry time and transient failures keep today's handling", async () => {
    const answers: (() => Response)[] = [
      () =>
        responsesSse([
          ...opening("resp_openai"),
          failedEvent("resp_openai", {
            code: "rate_limit_exceeded",
            message: "Rate limit reached for requests per min. Please try again in 2s.",
          }),
        ]),
      () =>
        responsesSse(
          [
            ...opening("resp_openai"),
            {
              type: "error",
              sequence_number: 2,
              error: {
                type: "too_many_requests",
                code: "too_many_requests",
                message: "Slow down",
              },
            },
          ],
          { "retry-after": "2" },
        ),
      () =>
        responsesSse([
          ...opening("resp_openai"),
          failedEvent("resp_openai", {
            code: "server_error",
            message: "The server had an error",
          }),
        ]),
    ];
    for (const respond of answers) {
      const clock = { now: 1_000_000 };
      const { store, calls } = memoryStore(clock);
      await withProviders(respond, async (sent) => {
        const { seen, error } = await streamWithFallback(fallbackFor(store, clock));
        expect(error).toBeInstanceOf(ResponsesStreamingTerminalError);
        expect(sent.hosts).toEqual(["api.openai.com"]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
        // The turn sees the provider's opening events, then the failure,
        // exactly as without a fallback.
        const own = await streamWithoutFallback(OPENAI);
        expect(seen.map(rawType)).toEqual([
          "response_started",
          "model:response.created",
          "model:response.in_progress",
        ]);
        expect(JSON.stringify(seen)).toBe(JSON.stringify(own.seen));
        expect(String(error)).toBe(String(own.error));
      });
    }
  });

  test("only a structured exhaustion code before any output is a refusal", () => {
    const terminal = (error: Record<string, unknown>) =>
      responsesStreamingTerminalError(failedEvent("resp", error))!;
    expect(
      classifyProviderQuotaRefusal(markProviderFailureBeforeOutput(terminal(CREDIT_REFUSAL)))
        ?.scope,
    ).toBe("credits");
    expect(
      classifyProviderQuotaRefusal(
        markProviderFailureBeforeOutput(
          terminal({
            code: "insufficient_quota",
            message: "You exceeded your current quota.",
          }),
        ),
      )?.scope,
    ).toBe("quota");
    // After output the same failure is the call's own.
    expect(classifyProviderQuotaRefusal(terminal(CREDIT_REFUSAL))).toBeNull();
    // Quota wording or a retry hint alone is not a definitive refusal.
    for (const error of [
      { message: "You exceeded your current quota, please check your plan." },
      { code: "rate_limit_exceeded", message: "Please try again in 20m0s." },
      { code: "server_error", message: "insufficient_quota" },
    ]) {
      expect(classifyProviderQuotaRefusal(markProviderFailureBeforeOutput(terminal(error)))).toBe(
        null,
      );
    }
  });
});

describe("the non-streamed and title paths agree with the streamed one", () => {
  const failedJson = (output: unknown[] = []) =>
    jsonResponse(
      200,
      responseObject("resp_openai", "failed", {
        error: CREDIT_REFUSAL,
        output,
      }),
    );
  const completedJson = () =>
    jsonResponse(
      200,
      responseObject("resp_azure", "completed", {
        output: [messageItem("Migration plan")],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      }),
    );

  test("a non-streamed call the provider fails for exhausted credits moves the same way", async () => {
    for (const [refusal, scope] of [
      [failedJson, "credits"],
      [insufficientQuotaResponse, "quota"],
    ] as const) {
      const clock = { now: 1_000_000 };
      const { store, calls } = memoryStore(clock);
      const fallback = fallbackFor(store, clock);
      await withProviders(
        (host) => (host === "api.openai.com" ? refusal() : completedJson()),
        async (sent) => {
          const provider = new MultiProviderModelProvider(settings, fallback);
          const response = await withTrace("route-fallback", async () =>
            (await provider.getModel(OPENAI.productModelId)).getResponse(turnRequest()),
          );
          expect(response.responseId).toBe("resp_azure");
          expect(sent.hosts).toEqual(["api.openai.com", "example.openai.azure.com"]);
          expect(calls).toContainEqual({
            op: "markExhausted",
            routeId: OPENAI.providerId,
            scope,
          });
        },
      );
    }
  });

  test("a non-streamed failure that carries output stays on the route", async () => {
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    await withProviders(
      () => failedJson([messageItem("partial")]),
      async (sent) => {
        const provider = new MultiProviderModelProvider(settings, fallbackFor(store, clock));
        const thrown = await withTrace("route-fallback", async () =>
          (await provider.getModel(OPENAI.productModelId)).getResponse(turnRequest()),
        ).catch((error: unknown) => error);
        expect(thrown).toBeInstanceOf(Error);
        expect(sent.hosts).toEqual(["api.openai.com"]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      },
    );
  });

  test("a session title moves to the fallback route on the same refusals", async () => {
    const titleOn = (route: ModelRoute) => {
      const binding = new MultiProviderModelProvider(settings).resolveBinding(route.productModelId);
      return generateSessionTitle(settings, "Plan the database migration", {
        client: binding.client,
        provider: binding.provider,
        modelName: binding.modelId,
      });
    };
    for (const [refusal, scope] of [
      [failedJson, "credits"],
      [insufficientQuotaResponse, "quota"],
    ] as const) {
      const clock = { now: 1_000_000 };
      const { store, calls } = memoryStore(clock);
      const fallback = fallbackFor(store, clock);
      await withProviders(
        (host) => (host === "api.openai.com" ? refusal() : completedJson()),
        async (sent) => {
          const title = await fallback.call(titleOn);
          expect(title.title).toBe("Migration plan");
          expect(sent.hosts).toEqual(["api.openai.com", "example.openai.azure.com"]);
          expect(calls).toContainEqual({
            op: "markExhausted",
            routeId: OPENAI.providerId,
            scope,
          });
        },
      );
    }
    // Any other failure ends the title on its route, as before.
    const clock = { now: 1_000_000 };
    const { store, calls } = memoryStore(clock);
    await withProviders(
      () =>
        jsonResponse(400, {
          error: { message: "Invalid request", code: "invalid_value" },
        }),
      async (sent) => {
        const thrown = await fallbackFor(store, clock)
          .call(titleOn)
          .catch((error: unknown) => error);
        expect(thrown).toBeInstanceOf(Error);
        expect(sent.hosts).toEqual(["api.openai.com"]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      },
    );
  });

  test("a failed non-streamed response is a refusal only without output and with a structured code", () => {
    expect(
      failedResponsesRefusal(responseObject("r", "failed", { error: CREDIT_REFUSAL })),
    ).toBeInstanceOf(ResponsesStreamingTerminalError);
    expect(
      failedResponsesRefusal(
        responseObject("r", "failed", {
          error: CREDIT_REFUSAL,
          output: [messageItem("x")],
        }),
      ),
    ).toBeNull();
    expect(
      failedResponsesRefusal(
        responseObject("r", "failed", {
          error: { code: "server_error", message: "boom" },
        }),
      ),
    ).toBeNull();
    expect(failedResponsesRefusal(responseObject("r", "completed"))).toBeNull();
  });
});

/** OpenAI's HTTP answer when prepaid credits are used up and no card is on file. */
const insufficientQuotaResponse = () =>
  jsonResponse(429, {
    error: {
      message: "You exceeded your current quota, please check your plan and billing details.",
      type: "insufficient_quota",
      code: "insufficient_quota",
    },
  });

describe("the other routed wire formats", () => {
  test("Chat Completions: an opening chunk is lifecycle; content, tools, a finish or usage are output", () => {
    const chat = (chunk: Record<string, unknown>) =>
      isLifecycleStreamEvent({
        type: "model",
        event: { id: "c", object: "chat.completion.chunk", ...chunk },
        providerData: { rawModelEventSource: "openai-chat-completions" },
      } as never);
    expect(
      chat({
        choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
      }),
    ).toBe(true);
    expect(
      chat({
        choices: [{ index: 0, delta: { role: "assistant", refusal: null } }],
      }),
    ).toBe(true);
    expect(chat({ choices: [], prompt_filter_results: [{ prompt_index: 0 }] })).toBe(true);
    expect(chat({ choices: [{ index: 0, delta: { content: "Hi" } }] })).toBe(false);
    expect(chat({ choices: [{ index: 0, delta: { reasoning_content: "Hmm" } }] })).toBe(false);
    expect(chat({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0 }] } }] })).toBe(false);
    expect(chat({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })).toBe(false);
    expect(chat({ choices: [], usage: { prompt_tokens: 1 } })).toBe(false);
    // Responses lifecycle events and the marker; anything else is output.
    const responses = (type: string) =>
      isLifecycleStreamEvent({
        type: "model",
        event: { type },
        providerData: { rawModelEventSource: "openai-responses" },
      } as never);
    expect(responses("response.created")).toBe(true);
    expect(responses("response.in_progress")).toBe(true);
    expect(responses("response.queued")).toBe(true);
    expect(responses("response.output_item.added")).toBe(false);
    expect(responses("response.reasoning_summary_text.delta")).toBe(false);
    expect(isLifecycleStreamEvent({ type: "response_started" })).toBe(true);
    expect(isLifecycleStreamEvent({ type: "output_text_delta" })).toBe(false);
    expect(
      isLifecycleStreamEvent({
        type: "model",
        event: { type: "anthropic.thinking.delta" },
      } as never),
    ).toBe(false);
  });

  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    id: "chatcmpl_1",
    object: "chat.completion.chunk",
    created: 0,
    model: UPSTREAM,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const chatSse = (chunks: readonly unknown[]) =>
    new Response(
      `${chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  const quotaChunk = {
    error: {
      code: "insufficient_quota",
      type: "insufficient_quota",
      message: "You exceeded your current quota, please check your plan and billing details.",
    },
  };
  const chatModel = (name: string, log: string[], respond: () => Response) =>
    new OpenGeniChatCompletionsModel(
      new OpenAI({
        apiKey: "test",
        baseURL: `https://${name}.test/v1`,
        maxRetries: 0,
        fetch: (async () => {
          log.push(name);
          return respond();
        }) as typeof fetch,
      }),
      UPSTREAM,
    );

  test("Chat Completions: an error chunk after only the opening chunk moves; after content it does not", async () => {
    const served = () =>
      chatSse([
        chunk({ role: "assistant", content: "" }),
        chunk({ content: "hello" }),
        chunk({}, "stop"),
      ]);
    for (const [refused, moves] of [
      [[chunk({ role: "assistant", content: "" }), quotaChunk], true],
      [[chunk({ role: "assistant", content: "Hel" }), quotaChunk], false],
    ] as const) {
      const clock = { now: 1_000_000 };
      const { store, calls } = memoryStore(clock);
      const log: string[] = [];
      const models = new Map<string, Model>([
        [OPENAI.providerId, chatModel("primary", log, () => chatSse(refused))],
        [AZURE.providerId, chatModel("fallback", log, served)],
      ]);
      const { seen, error } = await drain(
        fallbackFor(store, clock).stream((route) =>
          models.get(route.providerId)!.getStreamedResponse(turnRequest()),
        ),
      );
      if (moves) {
        expect(error).toBeUndefined();
        expect(log).toEqual(["primary", "fallback"]);
        expect(seen.map(rawType)).toContain("output_text_delta");
        expect(calls).toContainEqual({
          op: "markExhausted",
          routeId: OPENAI.providerId,
          scope: "quota",
        });
      } else {
        expect(error).toBeInstanceOf(Error);
        expect(log).toEqual(["primary"]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      }
    }
  });

  test("Claude: a spend-limit stream error after message_start moves; after text it does not", async () => {
    const claude: ResolvedModelProvider = {
      id: "claude",
      label: "Claude",
      kind: "api-key",
      api: "anthropic-messages",
      wireProfile: "openai",
      builtin: false,
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "test-key",
      credentialSource: { kind: "deployment", mechanism: "api_key" },
      billing: { upstreamPayer: "deployment", metering: "external" },
    };
    const message = {
      id: "msg_test",
      type: "message",
      role: "assistant",
      content: [],
      stop_reason: null,
      usage: { input_tokens: 2, output_tokens: 0 },
    };
    const claudeSse = (frames: readonly unknown[]) =>
      new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(""), {
        headers: {
          "content-type": "text/event-stream",
          "request-id": "req_test",
        },
      });
    const spendLimit = {
      type: "error",
      error: {
        type: "rate_limit_error",
        message: "You have reached your specified workspace API usage limits.",
        details: { error_code: "enforced_spend_limit_reached" },
      },
    };
    const served = () =>
      claudeSse([
        { type: "message_start", message },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "hello" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ]);
    for (const [refused, moves] of [
      [[{ type: "message_start", message }, spendLimit], true],
      [
        [
          { type: "message_start", message },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Let me" },
          },
          spendLimit,
        ],
        false,
      ],
    ] as const) {
      const clock = { now: 1_000_000 };
      const { store, calls } = memoryStore(clock);
      const log: string[] = [];
      const claudeModel = (name: string, respond: () => Response) =>
        new AnthropicMessagesModel(claude, "claude-test", (async () => {
          log.push(name);
          return respond();
        }) as typeof fetch);
      const models = new Map<string, Model>([
        [OPENAI.providerId, claudeModel("primary", () => claudeSse(refused))],
        [AZURE.providerId, claudeModel("fallback", served)],
      ]);
      const { error } = await drain(
        fallbackFor(store, clock).stream((route) =>
          models.get(route.providerId)!.getStreamedResponse(turnRequest()),
        ),
      );
      if (moves) {
        expect(error).toBeUndefined();
        expect(log).toEqual(["primary", "fallback"]);
        expect(calls).toContainEqual({
          op: "markExhausted",
          routeId: OPENAI.providerId,
          scope: "monthly",
        });
      } else {
        expect(error).toBeInstanceOf(Error);
        expect(log).toEqual(["primary"]);
        expect(calls.some((call) => call.op === "markExhausted")).toBe(false);
      }
    }
  });
});
