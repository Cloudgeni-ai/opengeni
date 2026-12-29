import { describe, expect, test } from "bun:test";
import { withModelTransportStartedObserver } from "../src/model-preparation-diagnostics";
import {
  configureRuntimeMetricsHooks,
  instrumentedModelFetch,
  isModelEndpointTransportFailure,
  modelEndpointTransportFailureOf,
} from "../src/model-provider-client";
import { withModelCallLifecycle } from "../src/model-call-lifecycle";
import { withModelRequestCapture } from "../src/model-request-capture";
import { withPromptCacheFingerprintObserver } from "../src/prompt-cache-fingerprint";
import { withClaudeUsageObserver } from "../src/claude-subscription-usage";
import {
  responsesTransport,
  OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
} from "@opengeni/network/responses-websocket";

type Clock = { dispatchedAtUnixMs: number; monotonicTimeMs: number };

function held<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const request = ["https://provider.invalid/v1/responses", { method: "POST", body: "{}" }] as const;

describe("model transport handoff diagnostic", () => {
  test.each([null, undefined])(
    "HTTP fallback reports dispatch when socket support is %s",
    async (createSocket) => {
      const order: string[] = [];
      const transport = responsesTransport(
        async () => {
          order.push("fetch");
          return new Response("{}");
        },
        { endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT, createSocket },
      );
      const fetcher = instrumentedModelFetch("openai", transport as typeof fetch, true);
      await withModelTransportStartedObserver(
        undefined,
        () => fetcher(...request),
        () => {
          order.push("dispatch");
        },
      );
      expect(order).toEqual(["dispatch", "fetch"]);
    },
  );

  test("dispatch waits for credential custody and precedes the physical fetch without an async gap", async () => {
    const custody = held();
    const entered = held();
    const order: string[] = [];
    const fetcher = instrumentedModelFetch("organization-claude-subscription", (async () => {
      order.push("fetch");
      return new Response("{}");
    }) as typeof globalThis.fetch);
    const pending = withClaudeUsageObserver(
      () => undefined,
      () =>
        withModelTransportStartedObserver(
          () => {
            order.push("audit");
          },
          () => fetcher("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }),
          () => {
            order.push("dispatch");
            queueMicrotask(() => order.push("preparation"));
          },
        ),
      async (_provider, headers) => ({
        headers,
        observe: () => undefined,
        custody: {
          admit: async () => {
            order.push("custody-start");
            entered.resolve();
            await custody.promise;
            order.push("custody-complete");
          },
          responded: async (response) => response,
          failed: async () => undefined,
        },
      }),
    );
    await entered.promise;
    expect(order).toEqual(["audit", "custody-start"]);
    custody.resolve();
    await pending;
    expect(order).toEqual([
      "audit",
      "custody-start",
      "custody-complete",
      "dispatch",
      "fetch",
      "preparation",
    ]);
  });

  test("captures after the held audit and synchronously before underlying fetch", async () => {
    const audit = held();
    const entered = held();
    const order: string[] = [];
    let clock: Clock | undefined;
    const fetch = instrumentedModelFetch("azure", (async () => {
      order.push("fetch");
      expect(clock).toBeDefined();
      expect(clock!.monotonicTimeMs).toBeLessThanOrEqual(performance.now());
      expect(clock!.dispatchedAtUnixMs).toBeLessThanOrEqual(Date.now());
      return new Response("{}");
    }) as typeof globalThis.fetch);
    const pending = withModelTransportStartedObserver(
      async () => {
        order.push("audit-start");
        entered.resolve();
        await audit.promise;
        order.push("audit-complete");
      },
      () => fetch(...request),
      (observed: Clock) => {
        clock = observed;
        order.push("dispatch-clock");
      },
    );
    await entered.promise;
    expect(order).toEqual(["audit-start"]);
    expect(clock).toBeUndefined();
    audit.resolve();
    await pending;
    expect(order).toEqual(["audit-start", "audit-complete", "dispatch-clock", "fetch"]);
  });

  test("audit refusal emits neither a clock nor a physical dispatch", async () => {
    const refusal = new Error("audit fenced");
    let observations = 0;
    let wireCalls = 0;
    const fetch = instrumentedModelFetch("azure", (async () => {
      wireCalls += 1;
      return new Response("{}");
    }) as typeof globalThis.fetch);
    await expect(
      withModelTransportStartedObserver(
        () => {
          throw refusal;
        },
        () => fetch(...request),
        () => {
          observations += 1;
        },
      ),
    ).rejects.toBe(refusal);
    expect(observations).toBe(0);
    expect(wireCalls).toBe(0);
  });

  test("producer admission failure reaches neither audit, clock nor fetch", async () => {
    const refusal = new Error("allowance refused");
    const order: string[] = [];
    const fetch = instrumentedModelFetch("azure", (async () => {
      order.push("fetch");
      return new Response("{}");
    }) as typeof globalThis.fetch);
    await expect(
      withModelCallLifecycle(
        {
          beforeModelRequest: async () => {
            throw refusal;
          },
        },
        () =>
          withModelTransportStartedObserver(
            () => {
              order.push("audit");
            },
            () => fetch(...request),
            () => {
              order.push("clock");
            },
          ),
      ),
    ).rejects.toBe(refusal);
    expect(order).toEqual([]);
  });

  test("diagnostic errors and returned promises cannot delay or fail fetch", async () => {
    let wireCalls = 0;
    let observations = 0;
    const neverJoined = held();
    const fetch = instrumentedModelFetch("azure", (async () => {
      wireCalls += 1;
      return new Response("{}");
    }) as typeof globalThis.fetch);
    for (const observer of [
      () => {
        observations += 1;
        throw new Error("diagnostic only");
      },
      () => {
        observations += 1;
        return neverJoined.promise;
      },
      async () => {
        observations += 1;
        throw new Error("async diagnostic only");
      },
    ]) {
      expect(
        (await withModelTransportStartedObserver(undefined, () => fetch(...request), observer)).ok,
      ).toBe(true);
    }
    expect(observations).toBe(3);
    expect(wireCalls).toBe(3);
    neverJoined.resolve();
  });

  test("concurrent attempts sharing a transport keep their own observer", async () => {
    const audits = [held(), held()];
    const entered = [held(), held()];
    const clocks: number[] = [];
    const fetch = instrumentedModelFetch(
      "azure",
      (async () => new Response("{}")) as typeof globalThis.fetch,
    );
    const pending = audits.map((audit, index) =>
      withModelTransportStartedObserver(
        async () => {
          entered[index]!.resolve();
          await audit.promise;
        },
        () => fetch(...request),
        () => clocks.push(index),
      ),
    );
    await Promise.all(entered.map((gate) => gate.promise));
    audits[1]!.resolve();
    await pending[1];
    expect(clocks).toEqual([1]);
    audits[0]!.resolve();
    await pending[0];
    expect(clocks).toEqual([1, 0]);
  });

  test("non-model fetches do not emit model dispatch diagnostics", async () => {
    let observations = 0;
    const fetch = instrumentedModelFetch(
      "azure",
      (async () => new Response("{}")) as typeof globalThis.fetch,
    );
    await withModelTransportStartedObserver(
      () => {
        throw new Error("not a model request");
      },
      () => fetch("https://provider.invalid/v1/files"),
      () => {
        observations += 1;
      },
    );
    expect(observations).toBe(0);
  });
});

test("model call metrics carry provider HTTP status without consuming the error body", async () => {
  const observed: Array<{ outcome: string; httpStatus?: number }> = [];
  configureRuntimeMetricsHooks({ onModelCall: (value) => observed.push(value) });
  try {
    for (const status of [200, 400, 429, 503]) {
      const fetcher = instrumentedModelFetch(
        "organization-openrouter",
        (async () => new Response("provider body", { status })) as typeof fetch,
      );
      const response = await fetcher("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        body: "{}",
      });
      expect(await response.text()).toBe("provider body");
    }
    expect(observed.map(({ outcome, httpStatus }) => ({ outcome, httpStatus }))).toEqual([
      { outcome: "completed", httpStatus: 200 },
      { outcome: "failed", httpStatus: 400 },
      { outcome: "failed", httpStatus: 429 },
      { outcome: "failed", httpStatus: 503 },
    ]);
  } finally {
    configureRuntimeMetricsHooks(null);
  }
});

test("a model request that never reaches its endpoint is reported as a transport failure", async () => {
  const observed: Array<{ outcome: string; transportFailure?: true }> = [];
  configureRuntimeMetricsHooks({
    onModelCall: ({ outcome, transportFailure }) =>
      observed.push({ outcome, ...(transportFailure ? { transportFailure } : {}) }),
  });
  const refused = Object.assign(new Error("connect ECONNREFUSED 203.0.113.7:443"), {
    code: "ECONNREFUSED",
  });
  try {
    for (const failure of [
      new TypeError("fetch failed", { cause: refused }),
      new Error("an internal request bug"),
    ]) {
      const fetcher = instrumentedModelFetch("organization-compatible-x", (async () => {
        throw failure;
      }) as unknown as typeof fetch);
      await expect(
        fetcher("https://models.example.com/v1/chat/completions", { method: "POST", body: "{}" }),
      ).rejects.toBe(failure);
    }
    expect(observed).toEqual([
      { outcome: "failed", transportFailure: true },
      { outcome: "failed" },
    ]);
    // The dispatch checkpoint is our own database: its connection failure
    // happens before the request leaves and is never the endpoint's.
    observed.length = 0;
    const checkpointDown = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), {
      code: "ECONNREFUSED",
    });
    let fetched = false;
    const fetcher = instrumentedModelFetch("organization-compatible-x", (async () => {
      fetched = true;
      return new Response("{}");
    }) as unknown as typeof fetch);
    await expect(
      withModelTransportStartedObserver(
        () => {
          throw checkpointDown;
        },
        () =>
          fetcher("https://models.example.com/v1/chat/completions", {
            method: "POST",
            body: "{}",
          }),
      ),
    ).rejects.toBe(checkpointDown);
    expect(fetched).toBe(false);
    expect(observed.filter((value) => value.transportFailure)).toEqual([]);
    // A socket transport runs the continuation checkpoint inside the fetch:
    // that checkpoint's failure is excluded even though the fetch threw it.
    const wrapped = new TypeError("fetch failed", { cause: checkpointDown });
    expect(
      modelEndpointTransportFailureOf(wrapped, new Set([wrapped]), new Set([checkpointDown])),
    ).toBeUndefined();
    expect(modelEndpointTransportFailureOf(wrapped, new Set([wrapped]), new Set())).toBe(true);
    expect(modelEndpointTransportFailureOf(checkpointDown, new Set(), new Set())).toBeUndefined();
  } finally {
    configureRuntimeMetricsHooks(null);
  }
  const dns = Object.assign(new Error("Model endpoint hostname was not found"), {
    name: "DestinationPolicyError",
    reason: "dns_not_found",
  });
  const badUrl = Object.assign(new Error("Model endpoint URL is invalid"), {
    name: "DestinationPolicyError",
    reason: "invalid_url",
  });
  expect(isModelEndpointTransportFailure(dns)).toBe(true);
  expect(isModelEndpointTransportFailure(new DOMException("timed out", "TimeoutError"))).toBe(true);
  expect(
    isModelEndpointTransportFailure(Object.assign(new Error("tls"), { code: "CERT_HAS_EXPIRED" })),
  ).toBe(true);
  for (const code of ["ECONNRESET", "HTTP2StreamReset", "HTTP2RefusedStream", "HTTP2GoAway"]) {
    expect(isModelEndpointTransportFailure(Object.assign(new Error(code), { code }))).toBe(true);
  }
  for (const notTransport of [
    badUrl,
    // Our own resolver failing, and undici errors that are not the endpoint.
    Object.assign(new Error("Model endpoint hostname could not be resolved"), {
      name: "DestinationPolicyError",
      reason: "dns_failed",
    }),
    Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
    Object.assign(new Error("aborted"), { code: "UND_ERR_ABORTED" }),
    Object.assign(new Error("bad arg"), { code: "UND_ERR_INVALID_ARG" }),
    new DOMException("cancelled", "AbortError"),
    new Error("plain"),
    "ECONNREFUSED",
    null,
  ]) {
    expect(isModelEndpointTransportFailure(notTransport)).toBeUndefined();
  }
});

const BYOK_RESTRICTED_404_BODY = JSON.stringify({
  error: {
    message:
      "No endpoints found that can be served by your own provider keys. This workspace is restricted to BYOK capacity and has no provider key eligible for this request. Add provider keys at https://openrouter.ai/workspaces/default/byok",
    code: 404,
  },
});

test("a 404 is attributed to the provider account only from the provider's own restriction body", async () => {
  const observed: Array<{ httpStatus?: number; providerAccountRefusal?: string }> = [];
  let resolveAll!: () => void;
  const done = new Promise<void>((resolve) => (resolveAll = resolve));
  configureRuntimeMetricsHooks({
    onModelCall: ({ httpStatus, providerAccountRefusal }) => {
      observed.push({
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(providerAccountRefusal ? { providerAccountRefusal } : {}),
      });
      if (observed.length === 3) resolveAll();
    },
  });
  try {
    for (const body of [
      BYOK_RESTRICTED_404_BODY,
      JSON.stringify({ error: { message: "No endpoints found for some/model.", code: 404 } }),
      "not found",
    ]) {
      const fetcher = instrumentedModelFetch(
        "organization-openrouter",
        (async () => new Response(body, { status: 404 })) as typeof fetch,
      );
      const response = await fetcher("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        body: "{}",
      });
      // The caller still reads the untouched provider body.
      expect(await response.text()).toBe(body);
    }
    await done;
    // Classification runs off-path, so emission order is not part of the contract.
    expect(observed).toHaveLength(3);
    expect(observed.filter((value) => value.providerAccountRefusal)).toEqual([
      { httpStatus: 404, providerAccountRefusal: "byok_capacity_restricted" },
    ]);
    expect(observed.filter((value) => !value.providerAccountRefusal)).toEqual([
      { httpStatus: 404 },
      { httpStatus: 404 },
    ]);
  } finally {
    configureRuntimeMetricsHooks(null);
  }
});

test("a customer's Claude account out of credits is attributed to that account, not counted as an invalid request", async () => {
  const calls: Array<{ httpStatus?: number; providerAccountRefusal?: string }> = [];
  const invalid: Array<{ path: string; code: string }> = [];
  let resolveAll!: () => void;
  const done = new Promise<void>((resolve) => (resolveAll = resolve));
  const settle = () => {
    if (calls.length === 2 && invalid.length === 1) resolveAll();
  };
  configureRuntimeMetricsHooks({
    onModelCall: ({ httpStatus, providerAccountRefusal }) => {
      calls.push({
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(providerAccountRefusal ? { providerAccountRefusal } : {}),
      });
      settle();
    },
    onModelInvalidRequest: ({ path, code }) => {
      invalid.push({ path, code });
      settle();
    },
  });
  const creditBody = JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      message:
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    },
  });
  const malformedBody = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "max_tokens: Field required" },
  });
  try {
    for (const body of [creditBody, malformedBody]) {
      const fetcher = instrumentedModelFetch(
        "organization-anthropic",
        (async () => new Response(body, { status: 400 })) as typeof fetch,
      );
      const response = await fetcher("https://api.anthropic.com/v1/messages", {
        method: "POST",
        body: "{}",
      });
      expect(await response.text()).toBe(body);
    }
    await done;
    // Let any stray late emission land before asserting none happened.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(2);
    expect(calls.filter((value) => value.providerAccountRefusal)).toEqual([
      { httpStatus: 400, providerAccountRefusal: "credits_exhausted" },
    ]);
    expect(calls.filter((value) => !value.providerAccountRefusal)).toEqual([{ httpStatus: 400 }]);
    // Only the malformed request is an invalid request.
    expect(invalid.map((value) => value.code)).toEqual(["invalid_request_error"]);
  } finally {
    configureRuntimeMetricsHooks(null);
  }
});

test("a request's body is inspected once it has left, or when it never leaves", async () => {
  for (const refused of [false, true]) {
    const order: string[] = [];
    const inspected = held();
    const answer = held<Response>();
    const capture = Object.assign(() => {}, {
      onProviderRequest: async (_provider: string, body: string | null) => {
        order.push(`snapshot ${body}`);
        inspected.resolve();
      },
    });
    const fetcher = instrumentedModelFetch("organization-claude-subscription", (async () => {
      order.push("fetch");
      return await answer.promise;
    }) as unknown as typeof globalThis.fetch);
    const send = () =>
      withPromptCacheFingerprintObserver(
        () => order.push("fingerprint"),
        () =>
          withModelRequestCapture(capture, () =>
            fetcher("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }),
          ),
      );
    const sent = withClaudeUsageObserver(
      () => undefined,
      () => withModelTransportStartedObserver(undefined, send, () => void order.push("dispatch")),
      async (_provider, headers) => ({
        headers,
        observe: () => undefined,
        custody: {
          admit: async () => {
            await Bun.sleep(5);
            order.push("custody");
            if (refused) throw new Error("the lease was lost");
          },
          responded: async (response) => response,
          failed: async () => undefined,
        },
      }),
    ).then(
      () => "sent",
      (error: Error) => error.message,
    );
    await inspected.promise;
    expect(order).toEqual(
      refused
        ? ["custody", "fingerprint", "snapshot {}"]
        : ["custody", "dispatch", "fetch", "fingerprint", "snapshot {}"],
    );
    answer.resolve(new Response("{}"));
    expect(await sent).toBe(refused ? "the lease was lost" : "sent");
  }
});
