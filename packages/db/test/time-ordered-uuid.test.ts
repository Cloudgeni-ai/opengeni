import { expect, test } from "bun:test";
import { timeOrderedUuid } from "../src/time-ordered-uuid";

const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const millisOf = (id: string) => parseInt(id.replaceAll("-", "").slice(0, 12), 16);

test("a time-ordered uuid is an RFC 9562 version 7 uuid carrying its millisecond", () => {
  for (const ms of [0, 1, 2 ** 32 - 1, 2 ** 32, 1_765_000_000_123, 2 ** 48 - 1]) {
    const id = timeOrderedUuid(ms);
    expect(id).toMatch(V7);
    expect(millisOf(id)).toBe(ms);
  }
  expect(millisOf(timeOrderedUuid())).toBeGreaterThan(Date.now() - 60_000);
});

test("time-ordered uuids sort by their millisecond and stay unique within one", () => {
  const base = 1_765_000_000_000;
  const ids = Array.from({ length: 2_000 }, (_, i) => timeOrderedUuid(base + Math.floor(i / 100)));
  expect(new Set(ids).size).toBe(ids.length);
  const sorted = [...ids].sort();
  for (let i = 1; i < sorted.length; i += 1) {
    expect(millisOf(sorted[i]!)).toBeGreaterThanOrEqual(millisOf(sorted[i - 1]!));
  }
});
