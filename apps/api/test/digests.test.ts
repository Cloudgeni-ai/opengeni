import { expect, test } from "bun:test";

import { deterministicUuid, hexDigest, jsonBytes, jsonDigest } from "../src/digests";

// Stored rows and idempotency keys hold these values, so they must never change.
test("digests and derived identifiers stay as they are", () => {
  expect(deterministicUuid("session:1:Ærlig 🙂")).toBe("25d8ba69-d7e9-5a9a-9467-0b78569b92ab");
  const value = { b: [3, { z: null, é: "ø", a: undefined }], a: "x", B: 1, "10": true };
  expect(jsonDigest(value)).toBe(
    "f6f233a7fead42ad855ec55f1c09d7003b1ea7db38d20ed2a2afbc495824c1fe",
  );
  expect(jsonDigest(value)).toBe(hexDigest(new TextEncoder().encode(JSON.stringify(value))));
  expect(jsonBytes("é")).toBe(4);
});
