import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBudget,
  costUsd,
  ledgerTotal,
  parseLedger,
  pricePerMillion,
  SpendLedger,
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
    const refused = checkBudget({ spentUsd: 10, estimateUsd: 15.01, budgetUsd: 25 });
    expect(refused.allowed).toBe(false);
    expect(refused.message).toMatch(/^Refused/);
    expect(checkBudget({ spentUsd: 0, estimateUsd: 0, budgetUsd: 0 }).allowed).toBe(true);
  });
  test("the ledger adds up across runs", () => {
    const directory = mkdtempSync(join(tmpdir(), "beir-ledger-test-"));
    directories.push(directory);
    const ledger = new SpendLedger(join(directory, "spend.jsonl"));
    expect(ledger.total()).toBe(0);
    ledger.record({ model: "m", tokens: 1_000_000, counted: "provider", usd: 0.13, note: "a" });
    ledger.record({ model: "m", tokens: 2_000_000, counted: "estimate", usd: 0.26, note: "b" });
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
});
