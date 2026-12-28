import { describe, expect, test } from "bun:test";
import {
  classifyPromptCacheWarmMiss,
  firstDivergentHistoryCheckpoint,
  parsePromptCacheObservation,
  type PromptCacheCallSample,
  type PromptCacheRequestFingerprint,
} from "../src/prompt-cache-diagnostics";

const digest = (seed: string) => seed.repeat(16).slice(0, 16);

function fingerprint(
  items: number,
  overrides: Partial<PromptCacheRequestFingerprint> & { rewrittenFrom?: number } = {},
): PromptCacheRequestFingerprint {
  const history: Array<[number, string]> = [];
  for (let count = 1; count <= items; count *= 2) history.push([count, digest(String(count % 10))]);
  if (history.at(-1)?.[0] !== items) history.push([items, digest("f")]);
  const rewrittenFrom = overrides.rewrittenFrom;
  return {
    v: 1,
    tools: overrides.tools ?? digest("a"),
    system: overrides.system ?? digest("b"),
    items,
    history:
      rewrittenFrom === undefined
        ? history
        : history.map(([count, value]) => [count, count >= rewrittenFrom ? digest("e") : value]),
  };
}

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds));

function sample(overrides: Partial<PromptCacheCallSample>): PromptCacheCallSample {
  return {
    sourceKey: "call",
    inputTokens: 200_000,
    cachedTokens: 199_000,
    connectionId: null,
    occurredAt: at(0),
    observation: null,
    ...overrides,
  };
}

describe("prompt-cache warm-miss classification", () => {
  const previous = sample({
    sourceKey: "previous",
    observation: { request: fingerprint(100) },
  });

  test("a prompt a release changed is told apart from one a session changed", () => {
    const before = sample({
      sourceKey: "previous",
      observation: { request: fingerprint(100), release: "rev-1" },
    });
    const after = (release: string | undefined, request: PromptCacheRequestFingerprint) =>
      sample({
        sourceKey: "current",
        inputTokens: 190_000,
        cachedTokens: 0,
        occurredAt: at(30),
        observation: { request, ...(release ? { release } : {}) },
      });
    const system = fingerprint(110, { system: digest("c") });
    const tools = fingerprint(110, { tools: digest("d") });
    expect(classifyPromptCacheWarmMiss(before, after("rev-2", system))?.class).toBe(
      "release_changed",
    );
    expect(classifyPromptCacheWarmMiss(before, after("rev-2", tools))?.class).toBe(
      "release_changed",
    );
    expect(classifyPromptCacheWarmMiss(before, after("rev-1", system))?.class).toBe(
      "system_changed",
    );
    expect(classifyPromptCacheWarmMiss(before, after("rev-1", tools))?.class).toBe("tools_changed");
    // Every build that fingerprints a request records its release, so a call
    // without one came from an older build: a deployment boundary.
    expect(classifyPromptCacheWarmMiss(before, after(undefined, system))?.class).toBe(
      "release_changed",
    );
    const unreleased = sample({
      sourceKey: "previous",
      observation: { request: fingerprint(100) },
    });
    expect(classifyPromptCacheWarmMiss(unreleased, after("rev-1", tools))?.class).toBe(
      "release_changed",
    );
    // Neither call recording a release proves nothing about a deployment.
    expect(classifyPromptCacheWarmMiss(unreleased, after(undefined, system))?.class).toBe(
      "system_changed",
    );
    // A history rewrite is never a release's doing.
    expect(
      classifyPromptCacheWarmMiss(before, after("rev-2", fingerprint(110, { rewrittenFrom: 8 })))
        ?.class,
    ).toBe("history_rewritten");
  });

  test("the release is kept only with a request fingerprint and in a bounded form", () => {
    expect(parsePromptCacheObservation({ request: fingerprint(4), release: "v1.2.3+abc" })).toEqual(
      { request: fingerprint(4), release: "v1.2.3+abc" },
    );
    expect(
      parsePromptCacheObservation({ request: fingerprint(4), release: "x".repeat(129) }),
    ).toEqual({ request: fingerprint(4) });
    expect(parsePromptCacheObservation({ release: "rev-1" })).toBeNull();
  });

  test("a call that reads the warm prefix is not a miss", () => {
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        sample({ inputTokens: 205_000, cachedTokens: 199_500, occurredAt: at(20) }),
      ),
    ).toBeNull();
    expect(classifyPromptCacheWarmMiss(null, sample({ cachedTokens: 0 }))).toBeNull();
  });

  test("the request change that broke the prefix wins over its effects", () => {
    const current = (request: PromptCacheRequestFingerprint, thinking = 0) =>
      sample({
        sourceKey: "current",
        inputTokens: 190_000,
        cachedTokens: 29_739,
        occurredAt: at(30),
        observation: {
          request,
          ...(thinking ? { thinkingBlocksDropped: { prefix_binding_mismatch: thinking } } : {}),
        },
      });
    expect(
      classifyPromptCacheWarmMiss(previous, current(fingerprint(110, { system: digest("c") }), 39)),
    ).toMatchObject({
      class: "system_changed",
      expectedCachedTokens: 190_000,
      previousSourceKey: "previous",
      gapMs: 30_000,
    });
    expect(
      classifyPromptCacheWarmMiss(previous, current(fingerprint(110, { tools: digest("d") }))),
    ).toMatchObject({ class: "tools_changed" });
    expect(
      classifyPromptCacheWarmMiss(previous, current(fingerprint(110, { rewrittenFrom: 32 }), 12)),
    ).toMatchObject({ class: "history_rewritten", divergedWithinItems: 32 });
    expect(classifyPromptCacheWarmMiss(previous, current(fingerprint(110), 12))).toMatchObject({
      class: "thinking_dropped",
    });
  });

  test("another account explains the miss whatever changed in the request", () => {
    const changed = (
      request: PromptCacheRequestFingerprint,
      overrides: Partial<PromptCacheCallSample> = {},
    ) =>
      classifyPromptCacheWarmMiss(
        { ...previous, connectionId: "a" },
        sample({
          sourceKey: "current",
          inputTokens: 201_000,
          cachedTokens: 29_739,
          connectionId: "b",
          occurredAt: at(30),
          observation: { request, thinkingBlocksDropped: { prefix_binding_mismatch: 4 } },
          ...overrides,
        }),
      );
    for (const request of [
      fingerprint(104),
      // The new account cannot read what the previous one signed.
      fingerprint(104, { rewrittenFrom: 32 }),
      fingerprint(104, { system: digest("c") }),
      fingerprint(104, { tools: digest("d") }),
    ])
      expect(changed(request)?.class).toBe("account_changed");
    // The same rewrite on the same account, or on an unknown one, is a defect.
    const rewritten = fingerprint(104, { rewrittenFrom: 32 });
    expect(changed(rewritten, { connectionId: "a" })?.class).toBe("history_rewritten");
    expect(changed(rewritten, { connectionId: null })?.class).toBe("history_rewritten");
    // An expired cache or a replaced history lost nothing to the account.
    expect(changed(rewritten, { occurredAt: new Date(at(0).getTime() + 6 * 60_000) })?.class).toBe(
      "idle_gap",
    );
    expect(changed(fingerprint(20))?.class).toBe("context_replaced");
  });

  test("without a request explanation, account and time are reported", () => {
    const miss = { inputTokens: 201_000, cachedTokens: 29_739 };
    expect(
      classifyPromptCacheWarmMiss(
        { ...previous, connectionId: "a" },
        sample({ ...miss, connectionId: "b", occurredAt: at(10) }),
      ),
    ).toMatchObject({ class: "account_changed" });
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        sample({ ...miss, occurredAt: new Date(at(0).getTime() + 6 * 60_000) }),
      ),
    ).toMatchObject({ class: "idle_gap" });
    expect(
      classifyPromptCacheWarmMiss(previous, sample({ ...miss, occurredAt: at(10) })),
    ).toMatchObject({ class: "unobserved" });
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        sample({ ...miss, occurredAt: at(10), observation: { request: fingerprint(104) } }),
      ),
    ).toMatchObject({ class: "unexplained" });
  });

  test("a miss that stops at the prefix the session shares with others says so", () => {
    const unchanged = (cachedTokens: number) =>
      sample({
        sourceKey: "current",
        inputTokens: 201_000,
        cachedTokens,
        occurredAt: at(10),
        observation: { request: fingerprint(104) },
      });
    const shared = { firstCallCachedTokens: 43_520 };
    for (const cachedTokens of [43_520, 43_392])
      expect(classifyPromptCacheWarmMiss(previous, unchanged(cachedTokens), shared)).toMatchObject({
        class: "shared_prefix_only",
        sharedPrefixTokens: 43_520,
        expectedCachedTokens: 200_000,
      });
    // Past the shared prefix, nothing read, or no baseline: still unexplained.
    for (const [cachedTokens, baseline] of [
      [43_648, shared],
      [0, shared],
      [43_520, { firstCallCachedTokens: 0 }],
      [43_520, { firstCallCachedTokens: null }],
      [43_520, null],
    ] as const)
      expect(classifyPromptCacheWarmMiss(previous, unchanged(cachedTokens), baseline)).toEqual({
        class: "unexplained",
        expectedCachedTokens: 200_000,
        previousSourceKey: "previous",
        gapMs: 10_000,
      });
    // A cause the requests prove still wins, and a hit stays a hit.
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        {
          ...unchanged(43_520),
          observation: { request: fingerprint(104, { tools: digest("d") }) },
        },
        shared,
      ),
    ).toMatchObject({ class: "tools_changed" });
    expect(
      classifyPromptCacheWarmMiss(
        { ...previous, connectionId: "a" },
        { ...unchanged(43_520), connectionId: "b" },
        shared,
      ),
    ).toMatchObject({ class: "account_changed" });
    expect(classifyPromptCacheWarmMiss(previous, unchanged(199_000), shared)).toBeNull();
  });

  test("past the cache lifetime no request change is blamed", () => {
    const late = (request: PromptCacheRequestFingerprint, minutes: number) =>
      sample({
        sourceKey: "current",
        inputTokens: 190_000,
        cachedTokens: 0,
        occurredAt: new Date(at(0).getTime() + minutes * 60_000),
        observation: { request },
      });
    const system = fingerprint(110, { system: digest("c") });
    const tools = fingerprint(110, { tools: digest("d") });
    expect(classifyPromptCacheWarmMiss(previous, late(system, 6))?.class).toBe("idle_gap");
    expect(classifyPromptCacheWarmMiss(previous, late(tools, 6.8 * 24 * 60))?.class).toBe(
      "idle_gap",
    );
    expect(
      classifyPromptCacheWarmMiss(previous, late(fingerprint(110, { rewrittenFrom: 8 }), 40))
        ?.class,
    ).toBe("idle_gap");
    expect(
      classifyPromptCacheWarmMiss(previous, { ...late(fingerprint(30), 60), inputTokens: 30_000 })
        ?.class,
    ).toBe("idle_gap");
    // Within the lifetime the request change is still the cause.
    expect(classifyPromptCacheWarmMiss(previous, late(system, 4))?.class).toBe("system_changed");
  });

  test("a replaced history is an expected miss", () => {
    // Compaction under a large fixed prefix: tokens fall to 63%, items to 6%,
    // and a system item the compaction added changed the system prompt.
    expect(
      classifyPromptCacheWarmMiss(
        sample({
          sourceKey: "previous",
          inputTokens: 96_363,
          observation: { request: fingerprint(104) },
        }),
        sample({
          inputTokens: 61_048,
          cachedTokens: 28_013,
          occurredAt: at(3),
          observation: { request: fingerprint(6, { system: digest("c") }) },
        }),
      ),
    ).toMatchObject({ class: "context_replaced" });
    // A history that only shrank a little is not a compaction.
    expect(
      classifyPromptCacheWarmMiss(
        sample({
          sourceKey: "previous",
          inputTokens: 286_377,
          observation: { request: fingerprint(373) },
        }),
        sample({
          inputTokens: 272_468,
          cachedTokens: 0,
          occurredAt: at(10),
          observation: { request: fingerprint(323, { system: digest("c") }) },
        }),
      ),
    ).toMatchObject({ class: "system_changed" });
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        sample({ inputTokens: 60_000, cachedTokens: 29_739, occurredAt: at(10) }),
      ),
    ).toMatchObject({ class: "context_replaced" });
  });

  test("a history that starts anew is replaced, even when it is not much shorter", () => {
    const newStart = (items: number): PromptCacheRequestFingerprint => {
      const request = fingerprint(items, { system: digest("c") });
      return { ...request, history: request.history.map(([count]) => [count, digest("e")]) };
    };
    // Compaction to 61% of the items; Claude's system prompt took the new
    // history's leading system items.
    expect(
      classifyPromptCacheWarmMiss(
        sample({
          sourceKey: "previous",
          inputTokens: 102_617,
          observation: { request: fingerprint(95) },
        }),
        sample({
          inputTokens: 77_619,
          cachedTokens: 30_098,
          occurredAt: at(4),
          observation: { request: newStart(58) },
        }),
      ),
    ).toMatchObject({ class: "context_replaced" });
    // The previous call was the compaction request, shorter than the new history.
    expect(
      classifyPromptCacheWarmMiss(
        sample({
          sourceKey: "previous",
          inputTokens: 38_043,
          observation: { request: fingerprint(22) },
        }),
        sample({
          inputTokens: 57_069,
          cachedTokens: 27_737,
          occurredAt: at(9),
          observation: { request: newStart(96) },
        }),
      ),
    ).toMatchObject({ class: "context_replaced" });
    // A system change that keeps the history's first item is still a defect.
    expect(
      classifyPromptCacheWarmMiss(
        previous,
        sample({
          inputTokens: 190_000,
          cachedTokens: 0,
          occurredAt: at(4),
          observation: { request: fingerprint(110, { system: digest("c"), rewrittenFrom: 2 }) },
        }),
      ),
    ).toMatchObject({ class: "system_changed" });
  });

  test("a compaction summary that appears or changes is a replaced history", () => {
    // A new attempt after compaction keeps the restored context items ahead of
    // the summary and most of the length, so neither the first item nor the
    // ratios show the compaction; the summary does.
    const compacted = (summary: string | undefined, rewrittenFrom = 8) => ({
      request: {
        ...fingerprint(90, { rewrittenFrom }),
        ...(summary ? { summary: digest(summary) } : {}),
      },
    });
    const after = (observation: ReturnType<typeof compacted>) =>
      sample({ inputTokens: 150_000, cachedTokens: 30_000, occurredAt: at(20), observation });
    const before = (summary?: string) =>
      sample({ sourceKey: "previous", observation: compacted(summary, 1_000) });
    // The summary appeared.
    expect(classifyPromptCacheWarmMiss(before(), after(compacted("1")))).toMatchObject({
      class: "context_replaced",
    });
    // Another compaction replaced the summary.
    expect(classifyPromptCacheWarmMiss(before("1"), after(compacted("2")))).toMatchObject({
      class: "context_replaced",
    });
    // The same summary with an item rewritten after it is still a rewrite.
    expect(classifyPromptCacheWarmMiss(before("1"), after(compacted("1")))).toMatchObject({
      class: "history_rewritten",
      divergedWithinItems: 8,
    });
    // Without any summary, too.
    expect(classifyPromptCacheWarmMiss(before(), after(compacted(undefined)))).toMatchObject({
      class: "history_rewritten",
    });
  });

  test("a steady thinking drop does not hide the real cause", () => {
    const dropping = (count: number, extra: Record<string, number> = {}) => ({
      request: fingerprint(100),
      thinkingBlocksDropped: { prefix_binding_mismatch: count, ...extra },
    });
    const warm = sample({ sourceKey: "previous", observation: dropping(8) });
    const miss = (observation: ReturnType<typeof dropping>, minutes: number) =>
      sample({
        sourceKey: "current",
        inputTokens: 201_000,
        cachedTokens: 0,
        occurredAt: new Date(at(0).getTime() + minutes * 60_000),
        observation: { ...observation, request: fingerprint(104) },
      });
    expect(classifyPromptCacheWarmMiss(warm, miss(dropping(8), 7))).toMatchObject({
      class: "idle_gap",
    });
    expect(classifyPromptCacheWarmMiss(warm, miss(dropping(8), 18 * 60))).toMatchObject({
      class: "idle_gap",
    });
    expect(
      classifyPromptCacheWarmMiss(
        { ...warm, connectionId: "a" },
        { ...miss(dropping(8), 1), connectionId: "b" },
      ),
    ).toMatchObject({ class: "account_changed" });
    expect(classifyPromptCacheWarmMiss(warm, miss(dropping(8), 1))).toMatchObject({
      class: "unexplained",
    });
    expect(classifyPromptCacheWarmMiss(warm, miss(dropping(9), 7))).toMatchObject({
      class: "idle_gap",
    });
    expect(classifyPromptCacheWarmMiss(warm, miss(dropping(9), 1))).toMatchObject({
      class: "thinking_dropped",
    });
    expect(
      classifyPromptCacheWarmMiss(warm, miss(dropping(8, { model_binding_mismatch: 1 }), 1)),
    ).toMatchObject({ class: "thinking_dropped" });
    expect(
      classifyPromptCacheWarmMiss(
        { ...warm, observation: { request: fingerprint(100) } },
        miss(dropping(8), 1),
      ),
    ).toMatchObject({ class: "thinking_dropped" });
  });

  test("only shared checkpoints are compared", () => {
    const longer = fingerprint(300);
    expect(firstDivergentHistoryCheckpoint(fingerprint(100), longer)).toBeNull();
    expect(
      firstDivergentHistoryCheckpoint(fingerprint(100), fingerprint(300, { rewrittenFrom: 64 })),
    ).toBe(64);
  });
});

describe("prompt-cache observation parsing", () => {
  test("keeps valid parts and drops malformed ones", () => {
    expect(
      parsePromptCacheObservation({
        thinkingBlocksDropped: { prefix_binding_mismatch: 3 },
        request: fingerprint(5),
      }),
    ).toEqual({ thinkingBlocksDropped: { prefix_binding_mismatch: 3 }, request: fingerprint(5) });
    expect(
      parsePromptCacheObservation({
        thinkingBlocksDropped: { "Not A Reason": 1 },
        request: { ...fingerprint(5), tools: "text that is not a digest" },
      }),
    ).toBeNull();
    expect(
      parsePromptCacheObservation({ request: { ...fingerprint(5), history: [[8, digest("a")]] } }),
    ).toBeNull();
    expect(parsePromptCacheObservation("nope")).toBeNull();
    // A summary digest is kept; anything else in its place is dropped.
    const summarized = { ...fingerprint(5), summary: digest("9") };
    expect(parsePromptCacheObservation({ request: summarized })).toEqual({ request: summarized });
    expect(
      parsePromptCacheObservation({ request: { ...fingerprint(5), summary: "summary text" } }),
    ).toEqual({ request: fingerprint(5) });
  });
});
