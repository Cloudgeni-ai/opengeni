import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBudget,
  costUsd,
  countedTokens,
  ledgerTotal,
  parseLedger,
  pricePerMillion,
  SpendGuard,
  SpendLedger,
  tokenPacer,
  tokensOf,
} from "./beir-budget";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

describe("pricing", () => {
  test("known models have list prices; unknown ones need an explicit price", () => {
    expect(pricePerMillion("text-embedding-3-large")).toBe(0.13);
    expect(pricePerMillion("text-embedding-3-small")).toBe(0.02);
    expect(() => pricePerMillion("someone-elses-model")).toThrow(/--price-per-million/);
    expect(pricePerMillion("someone-elses-model", 0.5)).toBe(0.5);
    expect(() => pricePerMillion("x", -1)).toThrow();
  });
  test("cost of tokens", () => {
    expect(costUsd(1_000_000, 0.13)).toBeCloseTo(0.13, 12);
    expect(costUsd(150_000_000, 0.13)).toBeCloseTo(19.5, 9);
  });
  test("tokens are counted with the text-embedding-3 tokenizer", () => {
    expect(tokensOf("")).toBe(0);
    expect(tokensOf("hello world")).toBe(2);
    expect(tokensOf("The quick brown fox jumps over the lazy dog.")).toBe(10);
  });
});

describe("the budget guard", () => {
  test("allows a run that stays within the budget, refuses one that does not", () => {
    expect(checkBudget({ spentUsd: 10, estimateUsd: 15, budgetUsd: 25 }).allowed).toBe(true);
    const refused = checkBudget({
      spentUsd: 10,
      estimateUsd: 15.01,
      budgetUsd: 25,
    });
    expect(refused.allowed).toBe(false);
    expect(refused.message).toMatch(/^Refused/);
    expect(checkBudget({ spentUsd: 0, estimateUsd: 0, budgetUsd: 0 }).allowed).toBe(true);
  });
  test("the ledger adds up across runs", () => {
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    const ledger = new SpendLedger(join(directory, "spend.jsonl"));
    expect(ledger.total()).toBe(0);
    ledger.record({
      model: "m",
      tokens: 1_000_000,
      counted: "provider",
      usd: 0.13,
      note: "a",
    });
    ledger.record({
      model: "m",
      tokens: 2_000_000,
      counted: "estimate",
      usd: 0.26,
      note: "b",
    });
    expect(ledger.total()).toBeCloseTo(0.39, 12);
    expect(new SpendLedger(ledger.path).lines()).toHaveLength(2);
  });
  test("a ledger line without an amount is an error, not zero spend", () => {
    expect(() => parseLedger('{"model":"m"}\n')).toThrow();
    expect(ledgerTotal(parseLedger('{"usd":1}\n\n{"usd":2.5}\n'))).toBe(3.5);
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    writeFileSync(join(directory, "bad.jsonl"), "not json\n");
    expect(() => new SpendLedger(join(directory, "bad.jsonl")).total()).toThrow();
  });
  test("a record cut off by a crash is refused, and later records are not appended onto it", () => {
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    const path = join(directory, "spend.jsonl");
    writeFileSync(path, '{"usd":1}\n{"model":"m","usd":0.');
    const ledger = new SpendLedger(path);
    ledger.record({ model: "m", tokens: 10, counted: "provider", usd: 2, note: "after" });
    expect(() => ledger.total()).toThrow(/line 2 is not a whole record/);
    expect(readFileSync(path, "utf8").split("\n")[2]).toMatch(/"usd":2/);
  });
  test("a hold counts until it is settled, also when its run was killed", () => {
    const hold = { model: "m", counted: "estimate" as const, note: "n", at: "t" };
    // Settled: the actual cost replaces the estimate.
    expect(
      ledgerTotal([
        { ...hold, tokens: 40, usd: 4, hold: "a" },
        { ...hold, tokens: 25, usd: 2.5, counted: "provider", settles: "a" },
      ]),
    ).toBe(2.5);
    // Never settled (the run stopped mid-request): the estimate stays.
    expect(
      ledgerTotal([
        { ...hold, tokens: 40, usd: 4, hold: "b" },
        { ...hold, tokens: 1, usd: 1 },
      ]),
    ).toBe(5);
  });
  test("the guard refuses a hold that would cross the budget, counting open holds", () => {
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    const ledger = new SpendLedger(join(directory, "spend.jsonl"));
    ledger.record({ model: "m", tokens: 1, counted: "provider", usd: 1, note: "earlier" });
    // One dollar a token, a $5 budget with $1 already spent.
    const guard = new SpendGuard(ledger, {
      budgetUsd: 5,
      pricePerMillion: 1_000_000,
      model: "m",
      note: "n",
    });
    const first = guard.hold(2);
    const second = guard.hold(2);
    expect(guard.committedUsd).toBe(5);
    expect(() => guard.hold(1)).toThrow(/^Refused/);
    expect(ledger.total()).toBe(5);
    // Settling below the estimate frees the difference.
    expect(first.settle([1], "yes")).toBe(1);
    expect(second.settle([], "no")).toBe(0);
    expect(guard.committedUsd).toBe(2);
    expect(ledger.total()).toBe(2);
    expect(() => first.settle([1], "yes")).toThrow(/settles once/);
    guard.hold(3);
    expect(() => guard.hold(1)).toThrow(/^Refused/);
  });
  test("the spending lock admits one holder at a time", () => {
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    const path = join(directory, "spend.jsonl");
    const held = new SpendLedger(path).lockSpending();
    expect(() => new SpendLedger(path).lockSpending()).toThrow(/Another run/);
    held.release();
    new SpendLedger(path).lockSpending().release();
  });
});

describe("tokenPacer", () => {
  function fakeClock() {
    const clock = {
      time: 0,
      slept: [] as number[],
      now: () => clock.time,
      sleep: async (ms: number) => {
        clock.slept.push(ms);
        clock.time += ms;
      },
    };
    return clock;
  }

  test("sends at once while the minute has room, then waits for the oldest request to age out", async () => {
    const clock = fakeClock();
    const reserve = tokenPacer(1_000, clock);
    await reserve(600);
    clock.time = 10_000;
    await reserve(400);
    expect(clock.slept).toEqual([]);
    clock.time = 20_000;
    await reserve(300);
    // The 600 sent at 0 must leave the window first: it does at 60 s.
    expect(clock.time).toBe(60_000);
    expect(clock.slept).toEqual([40_000]);
  });

  test("refuses a request larger than the whole limit, even into an empty minute, and 0 never waits", async () => {
    const clock = fakeClock();
    const reserve = tokenPacer(100, clock);
    await expect(reserve(101)).rejects.toThrow(/about 101 tokens is over the limit of 100/);
    await reserve(100);
    expect(clock.slept).toEqual([]);
    await reserve(1);
    expect(clock.time).toBe(60_000);
    const free = fakeClock();
    const unpaced = tokenPacer(0, free);
    for (let index = 0; index < 5; index += 1) await unpaced(1_000_000);
    expect(free.slept).toEqual([]);
  });
});

describe("counted tokens", () => {
  test("the provider's counts when every report has one", () => {
    expect(countedTokens([1_200, 800], 1_500)).toEqual({ tokens: 2_000, counted: "provider" });
    expect(countedTokens([900], 1_500)).toEqual({ tokens: 900, counted: "provider" });
  });
  test("a report without a count falls back to the estimate, never to zero", () => {
    expect(countedTokens([null], 1_500)).toEqual({ tokens: 1_500, counted: "estimate" });
    expect(countedTokens([], 1_500)).toEqual({ tokens: 1_500, counted: "estimate" });
  });
  test("a partly counted request records at least the estimate", () => {
    expect(countedTokens([400, null], 1_500)).toEqual({ tokens: 1_500, counted: "estimate" });
    expect(countedTokens([2_000, null], 1_500)).toEqual({ tokens: 2_000, counted: "estimate" });
  });
  test("the budget sees the estimate when counts are missing", () => {
    const spent = costUsd(countedTokens([null], 10_000_000).tokens, 0.13);
    expect(spent).toBeCloseTo(1.3, 6);
    expect(checkBudget({ spentUsd: spent, estimateUsd: 0.5, budgetUsd: 1.5 }).allowed).toBe(false);
  });
});
