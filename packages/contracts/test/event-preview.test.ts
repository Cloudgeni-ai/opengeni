import { describe, expect, test } from "bun:test";
import {
  SESSION_EVENT_PAYLOAD_MAX_BYTES,
  boundSessionEventPayload,
  sessionEventJsonBytes,
  sessionEventPayloadTruncation,
} from "../src/event-preview";
import { RETAINED_OUTPUT_MAX_PAGE_BYTES } from "../src/retained-output";

const RETAINED_EVIDENCE = {
  available: true as const,
  artifactId: "33333333-3333-4333-8333-333333333333",
  kind: "tool_result" as const,
  contentType: "text/plain",
  originalBytes: 3 * 1024 * 1024,
  sha256: "a".repeat(64),
  retainedAt: "2026-07-21T00:00:00.000Z",
  retention: { policy: "workspace_file" as const, expiresAt: null },
  retrieval: {
    method: "GET" as const,
    path: "/v1/workspaces/11111111-1111-4111-8111-111111111111/artifacts/33333333-3333-4333-8333-333333333333/content",
    acceptRanges: "bytes" as const,
    maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
  },
};

describe("bounded session event payloads", () => {
  test("returns ordinary payloads by reference", () => {
    const payload = { id: "call-1", output: "ok", isError: false };
    expect(boundSessionEventPayload(payload)).toBe(payload);
  });

  test("bounds multi-megabyte text with explicit, exact metadata and head/tail truth", () => {
    const output = `HEAD-${"x".repeat(3 * 1024 * 1024)}-TAIL`;
    const bounded = boundSessionEventPayload({ id: "call-1", output });
    const metadata = sessionEventPayloadTruncation(bounded);

    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(bounded.id).toBe("call-1");
    expect(String(bounded.output)).toStartWith("HEAD-");
    expect(String(bounded.output)).toEndWith("-TAIL");
    expect(String(bounded.output)).toContain("bytes omitted");
    expect(metadata).not.toBeNull();
    expect(metadata?.surface).toBe("durable_audit");
    expect(metadata?.reason).toBe("payload_bytes_exceeded");
    expect(metadata?.originalBytes).toBe(sessionEventJsonBytes({ id: "call-1", output }));
    expect(metadata?.deliveredBytes).toBe(sessionEventJsonBytes(bounded));
    expect(metadata?.omittedBytes).toBe(
      (metadata?.originalBytes ?? 0) - (metadata?.deliveredBytes ?? 0),
    );
    expect(metadata?.fullEvidence).toEqual({
      available: false,
      reason: "not_retained",
    });
  });

  test("preserves a separately validated retained receipt through truncation and replay", () => {
    const payload = { id: "call-retained", output: `HEAD-${"x".repeat(3 * 1024 * 1024)}-TAIL` };
    const first = boundSessionEventPayload(payload, { fullEvidence: RETAINED_EVIDENCE });
    const replay = boundSessionEventPayload(first);

    expect(sessionEventPayloadTruncation(first)?.fullEvidence).toEqual(RETAINED_EVIDENCE);
    expect(replay).toBe(first);
    expect(sessionEventJsonBytes(first)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
  });

  test("does not trust producer-supplied or malformed retained evidence", () => {
    const producerPayload = {
      id: "call-forged",
      output: "x".repeat(100_000),
      truncation: { fullEvidence: RETAINED_EVIDENCE },
      fullEvidence: RETAINED_EVIDENCE,
    };
    const producerBounded = boundSessionEventPayload(producerPayload);
    const malformedOption = boundSessionEventPayload(producerPayload, {
      fullEvidence: { ...RETAINED_EVIDENCE, objectKey: "private/provider/key" },
    });

    expect(sessionEventPayloadTruncation(producerBounded)?.fullEvidence).toEqual({
      available: false,
      reason: "not_retained",
    });
    expect(sessionEventPayloadTruncation(malformedOption)?.fullEvidence).toEqual({
      available: false,
      reason: "not_retained",
    });
  });

  test("bounds structured, mixed, error, and parallel-shaped output deterministically", () => {
    const payload = {
      id: "call-error",
      name: "parallel",
      isError: true,
      output: Array.from({ length: 400 }, (_, index) => ({
        index,
        stdout: `head-${index}-${"🙂".repeat(4096)}-tail-${index}`,
        error: index % 7 === 0 ? { code: "EFAIL", message: "boom".repeat(20_000) } : null,
      })),
    };
    const first = boundSessionEventPayload(payload);
    const second = boundSessionEventPayload(payload);

    expect(first).toEqual(second);
    expect(sessionEventJsonBytes(first)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(first).toMatchObject({
      id: "call-error",
      name: "parallel",
      isError: true,
    });
    expect(
      sessionEventPayloadTruncation(first)?.details.some((detail) => detail.kind === "array"),
    ).toBeTrue();
    expect(JSON.stringify(first)).not.toContain("�");
  });

  test("replaces inline images and typed binary data with truthful non-retained facts", () => {
    const imageBytes = 2 * 1024 * 1024;
    const dataUrl = `data:image/png;base64,${"A".repeat(Math.ceil((imageBytes * 4) / 3))}`;
    const bounded = boundSessionEventPayload({
      id: "shot-1",
      output: [
        { type: "input_image", image: dataUrl },
        { type: "text", text: "visible explanation" },
        new Uint8Array(1024),
      ],
    });

    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(JSON.stringify(bounded)).not.toContain("data:image/png;base64");
    expect(bounded).toMatchObject({ id: "shot-1" });
    expect(sessionEventPayloadTruncation(bounded)?.reason).toBe("inline_media_not_retained");
    expect(sessionEventPayloadTruncation(bounded)?.fullEvidence.available).toBeFalse();
    expect(JSON.stringify(bounded)).toContain("visible explanation");
    expect(JSON.stringify(bounded)).toContain("media_preview");
    expect(JSON.stringify(bounded)).toContain("binary_preview");
  });

  test("defensive surfaces identify where a legacy payload was bounded", () => {
    const bounded = boundSessionEventPayload(
      { id: "legacy", output: "z".repeat(200_000) },
      { surface: "sse_legacy_guard" },
    );
    expect(sessionEventPayloadTruncation(bounded)?.surface).toBe("sse_legacy_guard");
  });

  test("reports cyclic source size as unknown instead of measuring a placeholder", () => {
    const cyclic: Record<string, unknown> = {
      id: "cyclic-output",
      text: "visible",
    };
    cyclic.self = cyclic;

    const bounded = boundSessionEventPayload(cyclic);
    const metadata = sessionEventPayloadTruncation(bounded);

    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(metadata).toMatchObject({
      reason: "payload_not_serializable",
      originalBytes: null,
      omittedBytes: null,
      estimatedOriginalTokens: null,
      deliveredBytes: sessionEventJsonBytes(bounded),
    });
  });

  test("turns BigInt, function, and symbol values into serializable explicit omissions", () => {
    const bounded = boundSessionEventPayload({
      id: "unserializable-values",
      bigint: 10n,
      function: () => "not retained",
      symbol: Symbol("not retained"),
    });
    const metadata = sessionEventPayloadTruncation(bounded);

    expect(() => JSON.stringify(bounded)).not.toThrow();
    expect(JSON.stringify(bounded)).toContain("bigint value omitted");
    expect(JSON.stringify(bounded)).toContain("function value omitted");
    expect(JSON.stringify(bounded)).toContain("symbol value omitted");
    expect(metadata?.reason).toBe("payload_not_serializable");
    expect(metadata?.originalBytes).toBeNull();
    expect(metadata?.deliveredBytes).toBe(sessionEventJsonBytes(bounded));
  });

  test("bounds total traversal and reports unknown size without enumerating a broad graph", () => {
    const payload: Record<string, unknown> = { id: "broad-output" };
    for (let field = 0; field < 3_000; field += 1) {
      payload[`field-${field}`] = { value: field };
    }

    const bounded = boundSessionEventPayload(payload);
    const metadata = sessionEventPayloadTruncation(bounded);

    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
    expect(metadata).toMatchObject({
      reason: "payload_measurement_bounded",
      originalBytes: null,
      omittedBytes: null,
      estimatedOriginalTokens: null,
      fullEvidence: { available: false, reason: "not_retained" },
    });
    expect(
      metadata?.details.some(
        (detail) => detail.kind === "budget" || detail.omittedEntries === null,
      ),
    ).toBeTrue();
  });

  test("charges omitted object properties against the global measurement budget", () => {
    const payload: Record<string, unknown> = { id: "broad-omitted-output" };
    for (let field = 0; field < 10_000; field += 1) {
      payload[`omitted-${field}`] =
        field % 3 === 0 ? undefined : field % 3 === 1 ? () => null : Symbol("omitted");
    }

    const bounded = boundSessionEventPayload(payload);
    expect(sessionEventPayloadTruncation(bounded)).toMatchObject({
      reason: "payload_measurement_bounded",
      originalBytes: null,
      omittedBytes: null,
      estimatedOriginalTokens: null,
    });
    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
  });

  test("measures JSON string escapes exactly without materializing the full payload JSON", () => {
    const output = `${'"\\\n'.repeat(500_000)}TAIL`;
    const payload = { id: "escaped-output", output };
    const bounded = boundSessionEventPayload(payload);
    expect(sessionEventPayloadTruncation(bounded)?.originalBytes).toBe(
      sessionEventJsonBytes(payload),
    );
    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
  });

  test("matches JSON wire bytes for representative structured values", () => {
    const nullPrototype = Object.assign(Object.create(null), {
      alpha: "β",
      omitted: undefined,
      nested: [1, true, null],
    }) as Record<string, unknown>;
    const values: unknown[] = [
      'quotes-"-slashes-\\-controls-\b\t\n\f\r\u0000\u001f',
      "multilingual-Καλημέρα-你好-🙂",
      `surrogates-${String.fromCharCode(0xd800)}-${String.fromCharCode(0xdc00)}-pair-🙂`,
      [undefined, () => null, Symbol("array"), Number.NaN, Infinity, -Infinity],
      {
        undefinedValue: undefined,
        functionValue: () => null,
        symbolValue: Symbol("object"),
        negativeZero: -0,
      },
      new Date("2026-07-19T03:00:00.000Z"),
      new Date(Number.NaN),
      nullPrototype,
    ];

    for (const [index, value] of values.entries()) {
      const payload = {
        id: `parity-${index}`,
        value,
        padding: "p".repeat(SESSION_EVENT_PAYLOAD_MAX_BYTES),
      };
      const bounded = boundSessionEventPayload(payload);
      expect(sessionEventPayloadTruncation(bounded)?.originalBytes).toBe(
        sessionEventJsonBytes(payload),
      );
    }
  });

  test("keeps UTF-8 truncation allocation-bounded and reports the exact omitted source bytes", () => {
    const output = `HEAD-${"🙂é".repeat(1_000_000)}-TAIL`;
    const bounded = boundSessionEventPayload({ id: "utf8-output", output });
    const delivered = String(bounded.output);
    const marker = /…\[(\d+) bytes omitted\]…/u.exec(delivered);

    expect(marker).not.toBeNull();
    const retained = delivered.replace(marker?.[0] ?? "", "");
    expect(Number(marker?.[1])).toBe(
      new TextEncoder().encode(output).byteLength - new TextEncoder().encode(retained).byteLength,
    );
    expect(delivered).toStartWith("HEAD-");
    expect(delivered).toEndWith("-TAIL");
    expect(delivered).not.toContain("�");
  });

  test("does not invoke custom serializers or accessors while measuring and previewing", () => {
    let serializerCalls = 0;
    let accessorCalls = 0;
    const custom = {
      visible: "kept",
      toJSON() {
        serializerCalls += 1;
        return "must-not-run";
      },
    };
    Object.defineProperty(custom, "dangerous", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return "must-not-run";
      },
    });

    const bounded = boundSessionEventPayload({ id: "custom-output", custom });
    expect(serializerCalls).toBe(0);
    expect(accessorCalls).toBe(0);
    expect(sessionEventPayloadTruncation(bounded)?.reason).toBe("payload_measurement_bounded");
    expect(JSON.stringify(bounded)).toContain("accessor value omitted");
    expect(JSON.stringify(bounded)).not.toContain("must-not-run");
  });

  test("does not invoke array accessors or Date serializer overrides while previewing", () => {
    let serializerCalls = 0;
    let accessorCalls = 0;
    const array = ["placeholder"];
    Object.defineProperty(array, "0", {
      enumerable: true,
      get() {
        accessorCalls += 1;
        return "must-not-run";
      },
    });
    const date = new Date("2026-07-19T03:00:00.000Z");
    Object.defineProperty(date, "toJSON", {
      enumerable: true,
      value() {
        serializerCalls += 1;
        return "must-not-run";
      },
    });

    const bounded = boundSessionEventPayload({ id: "poison-values", array, date });
    expect(accessorCalls).toBe(0);
    expect(serializerCalls).toBe(0);
    expect(sessionEventPayloadTruncation(bounded)).toMatchObject({
      reason: "payload_measurement_bounded",
      originalBytes: null,
    });
    expect(JSON.stringify(bounded)).toContain("array accessor value omitted");
    expect(JSON.stringify(bounded)).toContain("Date value with custom serialization omitted");
    expect(JSON.stringify(bounded)).not.toContain("must-not-run");
  });

  test("bounds measurement recursion before deeply nested JSON can exhaust the stack", () => {
    const payload: Record<string, unknown> = { id: "deep-output" };
    let cursor = payload;
    for (let depth = 0; depth < 5_000; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }

    const bounded = boundSessionEventPayload(payload);
    expect(sessionEventPayloadTruncation(bounded)?.reason).toBe("payload_measurement_bounded");
    expect(sessionEventJsonBytes(bounded)).toBeLessThanOrEqual(SESSION_EVENT_PAYLOAD_MAX_BYTES);
  });
});

describe("size accounting settles for every payload", () => {
  const surface = "nats_legacy_guard" as const;

  function expectTruthfulSizes(bounded: unknown, maxBytes = SESSION_EVENT_PAYLOAD_MAX_BYTES) {
    const metadata = sessionEventPayloadTruncation(bounded)!;
    const deliveredBytes = sessionEventJsonBytes(bounded);
    expect(metadata.deliveredBytes).toBe(deliveredBytes);
    expect(metadata.estimatedDeliveredTokens).toBe(Math.ceil(deliveredBytes / 4));
    expect(deliveredBytes).toBeLessThanOrEqual(maxBytes);
    if (metadata.omittedBytes !== null) {
      expect(metadata.omittedBytes).toBe(Math.max(0, metadata.originalBytes! - deliveredBytes));
    }
    return metadata;
  }

  test("publishes the string sizes whose own metadata used to alternate between two sizes", () => {
    let unstated = 0;
    // The originals around which `omittedBytes` gains its 1st to 5th digit.
    for (const boundary of [8_573, 8_671, 9_572, 18_575, 108_575]) {
      for (let originalBytes = boundary - 20; originalBytes <= boundary + 20; originalBytes += 1) {
        const metadata = expectTruthfulSizes(
          boundSessionEventPayload({ text: "x".repeat(originalBytes - 11) }, { surface }),
        );
        expect(metadata.originalBytes).toBe(originalBytes);
        if (metadata.omittedBytes === null) unstated += 1;
      }
    }
    // Where no exact pair exists only the omitted size is left out.
    expect(unstated).toBeGreaterThan(0);
    expect(unstated).toBeLessThan(10);
  });

  test("states truthful sizes for generated payloads at every limit", () => {
    let seed = 20_261_228;
    const random = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const units = ["a", "é", "😀", '"', "\n", "\u0001"];
    const value = (depth: number): unknown => {
      const kind = random();
      if (depth > 3 || kind < 0.4) {
        return units[Math.floor(random() * units.length)]!.repeat(
          Math.floor(random() ** 3 * 9_000),
        );
      }
      if (kind < 0.5) return Math.floor(random() * 1e9);
      if (kind < 0.7) {
        return Array.from({ length: Math.floor(random() ** 2 * 60) }, () => value(depth + 2));
      }
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() ** 2 * 12) }, (_, index) => [
          `field${index}`,
          value(depth + 1),
        ]),
      );
    };
    let bounded = 0;
    for (let round = 0; round < 160; round += 1) {
      const payload = { id: `call-${round}`, value: value(0) };
      const maxBytes = [2_048, 8_192, 24_000, SESSION_EVENT_PAYLOAD_MAX_BYTES][round % 4]!;
      const result = boundSessionEventPayload(payload, { surface, maxBytes });
      if ((result as unknown) === payload) continue;
      bounded += 1;
      expectTruthfulSizes(result, maxBytes);
    }
    expect(bounded).toBeGreaterThan(60);
  });

  test("keeps the size it always stated where two sizes are exact", () => {
    // 39,996 and 39,997 are both exact here; the original decides which one
    // re-measuring reaches, and model input built from stored events relies on it.
    const stated = (originalBytes: number) => {
      const payload = (text: number) => ({
        text: "x".repeat(text),
        pads: Array.from({ length: 5 }, () => "p".repeat(5_000)),
        tuned: "q".repeat(6_381),
      });
      const text = originalBytes - sessionEventJsonBytes(payload(0));
      return expectTruthfulSizes(boundSessionEventPayload(payload(text), { surface }));
    };
    expect(stated(139_989)).toMatchObject({ originalBytes: 139_989, deliveredBytes: 39_996 });
    expect(stated(139_993)).toMatchObject({ originalBytes: 139_993, deliveredBytes: 39_997 });
  });

  test("shortens long content again before leaving it out", () => {
    const items = Array.from({ length: 30 }, () => "x".repeat(8_000));
    const retried = boundSessionEventPayload({ items }, { surface }) as { items: string[] };
    expect(retried.items[0]).toStartWith("xxx");
    expectTruthfulSizes(retried);

    const wide = Object.fromEntries(items.map((item, index) => [`field${index}`, item]));
    const identity = boundSessionEventPayload(
      { id: "call-1", ...wide },
      { surface, maxBytes: 8_192 },
    );
    expect(identity).toMatchObject({
      id: "call-1",
      preview: "[event payload omitted: bounded audit preview exceeded the storage envelope]",
    });
    expectTruthfulSizes(identity, 8_192);
  });

  test("a receiver keeps an already bounded payload and still bounds everything else", () => {
    const keep = { surface, keepAlreadyBounded: true } as const;
    for (const entries of [41, 60, 500, 5_000]) {
      const sent = boundSessionEventPayload(
        { ids: Array.from({ length: entries }, (_, index) => index) },
        { surface },
      );
      const received = JSON.parse(JSON.stringify(sent));
      expect(boundSessionEventPayload(received, keep)).toBe(received);
      expect(JSON.stringify(received)).toBe(JSON.stringify(sent));
      // Only a receiver that asks for it trusts the stated size.
      expect(boundSessionEventPayload(received, { surface })).not.toBe(received);
    }

    const marked = boundSessionEventPayload({ text: "x".repeat(9_000) }, { surface });
    // Each omitted image becomes several values, so a preview can hold thousands.
    const images = boundSessionEventPayload(
      {
        messages: Array.from({ length: 40 }, () => ({
          parts: Array.from({ length: 5 }, () => "data:image/png;base64,AAAA"),
        })),
      },
      { surface },
    );
    const receivedImages = JSON.parse(JSON.stringify(images));
    expectTruthfulSizes(images);
    expect(boundSessionEventPayload(receivedImages, keep)).toBe(receivedImages);

    const oversized = {
      ...marked,
      extra: "y".repeat(SESSION_EVENT_PAYLOAD_MAX_BYTES),
      truncation: { ...sessionEventPayloadTruncation(marked)!, deliveredBytes: 70_000 },
    };
    // Over the limit even though it states its exact size.
    oversized.truncation.deliveredBytes = sessionEventJsonBytes(oversized);
    expect(sessionEventJsonBytes(oversized)).toBe(oversized.truncation.deliveredBytes);
    const unmarked = { text: "x".repeat(9_000) };
    const unstated = { ...unmarked, truncation: { truncated: true } };
    const misstated = { ...marked, text: "x".repeat(9_000) };
    const unmeasurable: Record<string, unknown> = { ...marked };
    unmeasurable.self = unmeasurable;
    for (const payload of [oversized, unmarked, unstated, misstated, unmeasurable]) {
      const bounded = boundSessionEventPayload(payload, keep);
      expect(bounded as unknown).not.toBe(payload);
      expectTruthfulSizes(bounded);
    }
  });
});
