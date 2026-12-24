import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  accountResponses,
  BITWARDEN_ITEM_REUSE_MS,
  BITWARDEN_SNAPSHOT_REUSE_MS,
  clearAccountResponses,
  type AccountResponses,
} from "../src/cache";

const of = (person: string) => accountResponses([person], Date.now());

function fill(entry: AccountResponses) {
  const startedAt = Date.now();
  entry.items.set("item", {
    startedAt,
    epoch: null,
    cipher: Promise.resolve({}),
    files: new Map(),
  });
  entry.vault = { startedAt, answer: Promise.resolve({ revision: null, sync: {} }) };
  entry.profile = { startedAt, json: Promise.resolve({}) };
}

describe("the memory it may take", () => {
  beforeEach(() => {
    clearAccountResponses();
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    clearAccountResponses();
  });

  test("256 connections are kept, and the one unused longest goes first", () => {
    const first = of("0");
    const second = of("1");
    for (let person = 2; person < 256; person += 1) of(String(person));
    expect(of("0")).toBe(first);
    of("one more");
    expect(of("0")).toBe(first);
    expect(of("1")).not.toBe(second);
  });

  test("answers nobody asks for again are freed on their own", () => {
    const entry = of("gone");
    fill(entry);
    jest.advanceTimersByTime(BITWARDEN_ITEM_REUSE_MS + 60_000);
    expect(entry.items.size).toBe(0);
    expect(entry.vault).not.toBeNull();
    jest.advanceTimersByTime(BITWARDEN_SNAPSHOT_REUSE_MS);
    expect(entry.vault).toBeNull();
    expect(entry.profile).toBeNull();
    expect(of("gone")).not.toBe(entry);
  });
});
