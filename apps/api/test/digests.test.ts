import { expect, test } from "bun:test";

import { hexDigest, jsonBytes, jsonDigest } from "../src/digests";

// Stored rows and idempotency keys hold these values, so they must never change.
test("digests stay as they are", () => {
  const value = { b: [3, { z: null, é: "ø", a: undefined }], a: "x", B: 1, "10": true };
  expect(jsonDigest(value)).toBe(
    "f6f233a7fead42ad855ec55f1c09d7003b1ea7db38d20ed2a2afbc495824c1fe",
  );
  expect(jsonDigest(value)).toBe(hexDigest(new TextEncoder().encode(JSON.stringify(value))));
  expect(jsonBytes("é")).toBe(4);
});
