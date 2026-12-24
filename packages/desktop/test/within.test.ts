import { expect, test } from "bun:test";

import { within } from "../src/main/within";

test("passes on what the work gives", async () => {
  expect(await within(1_000, Promise.resolve(7))).toBe(7);
  await expect(within(1_000, Promise.reject(new Error("no")))).rejects.toThrow("no");
});

test("stops waiting for work that never settles", async () => {
  await expect(within(10, new Promise(() => undefined))).rejects.toThrow("No answer");
});
