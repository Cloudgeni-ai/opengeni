import { describe, expect, test } from "bun:test";

import {
  canonicalJsonValue,
  canonicalResourceUrl,
  clip,
  compareCodeUnits,
  errorMessage,
  isRecord,
  nameKey,
  normalizeStableKey,
  sha256Hex,
  shellQuote,
  shortTextHash,
  stableJson,
} from "../src/values";

describe("shared value helpers", () => {
  test("isRecord accepts plain objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
  });

  test("errorMessage reads an Error's message or stringifies the value", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage(42)).toBe("42");
  });

  test("sha256Hex hashes strings as UTF-8 and bytes as given", async () => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await sha256Hex("abc")).toBe(abc);
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(abc);
    const shared = new Uint8Array(new SharedArrayBuffer(3));
    shared.set([0x61, 0x62, 0x63]);
    expect(await sha256Hex(shared)).toBe(abc);
    expect(await sha256Hex("é")).toBe(await sha256Hex(new Uint8Array([0xc3, 0xa9])));
  });

  // Rows, digests and idempotency keys hold these forms, so they must never change.
  test("stored and hashed forms stay as they are", () => {
    const value = { b: [3, { z: null, é: "ø", a: undefined }], a: "x", B: 1, "10": true };
    const json = '{"10":true,"a":"x","b":[3,{"é":"ø","z":null}],"B":1}';
    expect(stableJson(value)).toBe(json);
    expect(JSON.stringify(canonicalJsonValue(value))).toBe(json);
    expect(shortTextHash("https://example.com/mcp Ærlig 🙂")).toBe("0xp3z4n");
    expect(["  Main  Office ", "Ærlig ØL", "a__b--c"].map(normalizeStableKey)).toEqual([
      "main-office",
      "ærlig-øl",
      "a__b-c",
    ]);
    expect(["  GitHub  Token ", "ÆRLIG", "e\u0301"].map(nameKey)).toEqual([
      "github  token",
      "ærlig",
      "\u00e9",
    ]);
    expect(canonicalResourceUrl("https://Example.com:443/mcp//?a=1#part")).toBe(
      "https://example.com/mcp?a=1",
    );
    expect(["b", "é", "a", "B"].sort(compareCodeUnits)).toEqual(["B", "a", "b", "é"]);
  });

  test("shellQuote keeps quotes and replacement patterns as text", () => {
    expect(shellQuote("it's $& $1")).toBe("'it'\\''s $& $1'");
  });

  test("clip counts its ellipsis", () => {
    expect(clip("abcd", 4)).toBe("abcd");
    expect(clip("abcde", 4)).toBe("abc…");
  });
});
