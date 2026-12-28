import { describe, expect, spyOn, test } from "bun:test";
import * as sdkInternal from "@openai/agents-core/sandbox/internal";
import {
  BoundedOutput,
  boundedOutputUnits,
  fastTruncateOutput,
  truncateBoundedOutput,
  truncateOutput,
  utf8ByteLength,
} from "../src/sandbox/output-truncation";
import {
  joinBoundedExecCommandOutput,
  joinExecCommandOutput,
} from "../src/sandbox/selfhosted/session/paths";

const sdkTruncateOutput = sdkInternal.truncateOutput;

// Deterministic PRNG so failures reproduce.
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  "a",
  "Z",
  " ",
  "\n",
  "\r",
  "\r\n",
  "\t",
  "é",
  "ß",
  "€",
  "中",
  "😀",
  "🧪",
  "\ufeff",
  "\ud800",
  "\udc00",
  "\udbff",
  "\u0000",
  "line of text\n",
];

function randomOutput(next: () => number, length: number): string {
  let out = "";
  if (next() < 0.25) {
    out += `[...${Math.floor(next() * 100000)} characters truncated from process output...]\n`;
  }
  while (out.length < length) {
    out += PIECES[Math.floor(next() * PIECES.length)]!;
  }
  return out;
}

describe("fast truncateOutput", () => {
  test("is byte-identical to the SDK truncateOutput", () => {
    const next = rng(8967);
    for (let round = 0; round < 6000; round += 1) {
      const output = randomOutput(next, Math.floor(next() * 300));
      const budgetChoice = next();
      const maxOutputTokens =
        budgetChoice < 0.05
          ? undefined
          : budgetChoice < 0.1
            ? 0
            : budgetChoice < 0.15
              ? -3
              : Math.floor(next() * 80);
      const expected = sdkTruncateOutput(output, maxOutputTokens);
      const actual = fastTruncateOutput(output, maxOutputTokens);
      if (
        actual.text !== expected.text ||
        actual.originalTokenCount !== expected.originalTokenCount
      ) {
        throw new Error(
          `mismatch for ${JSON.stringify(output)} at ${String(maxOutputTokens)} tokens: ` +
            `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
        );
      }
    }
  });

  test("matches the SDK on edge cases", () => {
    const cases: Array<[string, number | undefined]> = [
      ["", 0],
      ["", 5],
      ["\ufeffhello world, this is long enough to truncate", 3],
      ["[...12 characters truncated from process output...]\n" + "x".repeat(400), 10],
      ["[...12 characters truncated from process output...]\n" + "x".repeat(400), 12],
      ["[...12 characters truncated from process output...]\n" + "x".repeat(400), 25],
      ["[...12 characters truncated from process output...]\n\ufeff" + "y".repeat(400), 30],
      ["😀".repeat(100), 7],
      ["\ud800".repeat(100), 7],
      ["a\r\nb\rc\n".repeat(50), 9],
      ["x".repeat(100_000), 10_000],
      ["hello world this is long", Number.NaN],
      ["hello world this is long", Number.POSITIVE_INFINITY],
      ["hello world this is long", 2.5],
    ];
    for (const [output, tokens] of cases) {
      expect(fastTruncateOutput(output, tokens)).toEqual(sdkTruncateOutput(output, tokens));
    }
  });

  test("utf8ByteLength matches TextEncoder", () => {
    const next = rng(42);
    const encoder = new TextEncoder();
    for (let round = 0; round < 500; round += 1) {
      const output = randomOutput(next, Math.floor(next() * 200));
      expect(utf8ByteLength(output)).toBe(encoder.encode(output).byteLength);
    }
  });

  test("rollback switch uses the SDK implementation", () => {
    const previous = process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION;
    const sdk = spyOn(sdkInternal, "truncateOutput");
    try {
      const output = "abc\n".repeat(1000);
      truncateOutput(output, 10);
      expect(sdk).not.toHaveBeenCalled();
      process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION = "1";
      expect(truncateOutput(output, 10)).toEqual(sdkTruncateOutput(output, 10));
      expect(sdk).toHaveBeenCalledTimes(1);
    } finally {
      sdk.mockRestore();
      if (previous === undefined) {
        delete process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION;
      } else {
        process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION = previous;
      }
    }
  });

  // Size-scaled regression: the SDK version encodes every character with a new
  // TextEncoder (about 0.3 s per MB on a worker). Linear time must stay far
  // below that even on a loaded CI box.
  test("truncates large outputs in linear time", () => {
    const line = "src/sandbox/selfhosted/session.ts:2001: const output = truncateOutput(é中😀)\n";
    const tenMegabytes = line.repeat(Math.ceil(10_000_000 / utf8ByteLength(line)));
    const oneMegabyte = tenMegabytes.slice(0, 1_000_000);
    fastTruncateOutput(oneMegabyte, 10_000);
    // Best of three, so one GC pause on a busy CI box can't fail it.
    let elapsedMs = Number.POSITIVE_INFINITY;
    let result = fastTruncateOutput(oneMegabyte, 10_000);
    for (let run = 0; run < 3; run += 1) {
      const startedAt = performance.now();
      result = fastTruncateOutput(tenMegabytes, 10_000);
      elapsedMs = Math.min(elapsedMs, performance.now() - startedAt);
    }
    expect(result.originalTokenCount).toBe(Math.ceil(utf8ByteLength(tenMegabytes) / 4));
    expect(utf8ByteLength(result.text)).toBeLessThanOrEqual(40_000);
    expect(elapsedMs).toBeLessThan(500);
  });
});

describe("bounded output", () => {
  /** `text` in random pieces that, like a decoder's, split no surrogate pair. */
  function stream(next: () => number, text: string, tokens: number): BoundedOutput {
    const output = new BoundedOutput(boundedOutputUnits(tokens)!);
    for (let at = 0; at < text.length;) {
      const size =
        next() < 0.3 ? Math.floor(next() * 40_000) : Math.floor(next() * (next() < 0.1 ? 5 : 900));
      let end = Math.min(text.length, at + size);
      while (end < text.length && /[\ud800-\udbff]/.test(text[end - 1] ?? "")) end += 1;
      output.append(text.slice(at, end));
      at = end;
    }
    return output;
  }

  // Longer than what is held at both ends, so that the middle is left out.
  function longOutput(next: () => number): string {
    const kind = next();
    if (kind < 0.1) return "";
    if (kind < 0.2) return " \n\r\n\t".repeat(Math.floor(next() * 30_000));
    if (kind < 0.4) return randomOutput(next, Math.floor(next() * 300));
    const block = randomOutput(next, 2_000);
    return (
      randomOutput(next, Math.floor(next() * 3_000)) +
      block.repeat(Math.floor(next() * 100)) +
      randomOutput(next, Math.floor(next() * 3_000))
    );
  }

  test("shows the same text as the whole output, for one stream and for two", () => {
    const next = rng(8403);
    let omitted = 0;
    for (let round = 0; round < 600; round += 1) {
      const choice = next();
      const tokens =
        choice < 0.05 ? 0 : choice < 0.1 ? -3 : Math.floor(next() * (choice < 0.5 ? 60 : 6_000));
      const stdout = longOutput(next);
      const stderr = longOutput(next);
      const held = { stdout: stream(next, stdout, tokens), stderr: stream(next, stderr, tokens) };
      const cases: Array<[BoundedOutput, string]> = [
        [held.stdout, stdout],
        [joinBoundedExecCommandOutput(held), joinExecCommandOutput(stdout, stderr)],
        // Joining leaves both streams as they were.
        [held.stdout, stdout],
        [held.stderr, stderr],
      ];
      for (const [bounded, whole] of cases) {
        if (bounded.omitted) omitted += 1;
        else if (bounded.text !== whole) throw new Error(`round ${round}: held text differs`);
        const actual = truncateBoundedOutput(bounded, tokens);
        const expected = fastTruncateOutput(whole, tokens);
        if (
          actual.text !== expected.text ||
          actual.originalTokenCount !== expected.originalTokenCount
        ) {
          throw new Error(
            `round ${round}: ${whole.length} units at ${tokens} tokens: ` +
              `${JSON.stringify(actual).slice(0, 600)} != ${JSON.stringify(expected).slice(0, 600)}`,
          );
        }
      }
    }
    expect(omitted).toBeGreaterThan(200);
  });

  test("counts a CR LF split over two pieces as one line break, also where two streams join", () => {
    const output = new BoundedOutput(10);
    for (const piece of ["a\r", "\nb\r", "\r", "\n", "c"]) output.append(piece);
    expect(output.lineCount).toBe("a\r\nb\r\r\nc".split(/\r\n|\r|\n/).length);
    const first = new BoundedOutput(10);
    first.append("a\r");
    const second = new BoundedOutput(10);
    second.append("\nb");
    expect(first.joinedWith(second).lineCount).toBe("a\r\n\nb".split(/\r\n|\r|\n/).length);
  });

  test("holds no more than both ends and some slack", () => {
    const output = new BoundedOutput(1_000);
    for (let index = 0; index < 5_000; index += 1) output.append("x".repeat(1_000));
    expect(output.length).toBe(5_000_000);
    expect(output.byteLength).toBe(5_000_000);
    expect(output.text.length).toBeLessThan(70_000);
  });

  test("keeps the whole output when nothing is to be cut", () => {
    expect(boundedOutputUnits(undefined)).toBeUndefined();
    expect(boundedOutputUnits(null)).toBeUndefined();
    expect(boundedOutputUnits(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(boundedOutputUnits(Number.NaN)).toBeUndefined();
    const previous = process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION;
    process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION = "1";
    try {
      expect(boundedOutputUnits(10)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION;
      else process.env.OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION = previous;
    }
  });
});
