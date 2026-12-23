import { describe, expect, setSystemTime, test } from "bun:test";

import {
  canonicalJsonValue,
  canonicalResourceUrl,
  clip,
  compareCodeUnits,
  errorMessage,
  escapeRegExp,
  isAbortError,
  isNonNegativeInteger,
  isPlainRecord,
  isPrefixedDigest,
  isRecord,
  isStorableText,
  isUuid,
  nameKey,
  nonBlankString,
  normalizeStableKey,
  sha256Hex,
  shellQuote,
  shortTextHash,
  stableJson,
  startOfUtcMonth,
  trimmedStringOrNull,
  uniqueStrings,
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

  // PostgreSQL refuses a NUL and half of a surrogate pair in text.
  test("isStorableText refuses what the database can't store", () => {
    const [high, low] = ["🙂"[0]!, "🙂"[1]!];
    for (const text of ["", "Ærlig ØL\n", "🙂", "a🙂b🙂"]) expect(isStorableText(text)).toBe(true);
    for (const text of ["\0", "a\0b", high, low, `a${high}`, `${high}b`, `${low}${high}`]) {
      expect(isStorableText(text)).toBe(false);
    }
    expect(isStorableText(`${high}${high}${low}`)).toBe(false);
  });

  test("isUuid takes versions 1 to 8 in either case, and nothing around them", () => {
    const id = "0190f3a2-7c1b-7def-8abc-0123456789ab";
    for (const text of [
      id,
      id.toUpperCase(),
      id.replace("7def", "1def"),
      id.replace("7def", "8def"),
    ])
      expect(isUuid(text)).toBe(true);
    for (const text of [
      "",
      `${id} `,
      `x${id}`,
      `${id}\n`,
      id.replaceAll("-", ""),
      id.replace("7def", "0def"),
      id.replace("7def", "9def"),
      id.replace("8abc", "7abc"),
      id.replace("8abc", "cabc"),
      id.replace("0190", "g190"),
    ])
      expect(isUuid(text)).toBe(false);
  });

  test("isPlainRecord refuses what a class or an array made", () => {
    for (const value of [{}, { a: 1 }, Object.create(null)])
      expect(isPlainRecord(value)).toBe(true);
    for (const value of [null, undefined, "x", [], new Date(), new Map(), Object.create({})])
      expect(isPlainRecord(value)).toBe(false);
  });

  test("the text helpers trim, or keep, what they say", () => {
    expect(uniqueStrings([" b ", "a", "", "  ", "b", "a"])).toEqual(["b", "a"]);
    expect(nonBlankString(" a ")).toBe(" a ");
    for (const value of ["", " \n", null, 1]) expect(nonBlankString(value)).toBeUndefined();
    expect(trimmedStringOrNull(" a ")).toBe("a");
    for (const value of ["", " \n", undefined, 1]) expect(trimmedStringOrNull(value)).toBeNull();
  });

  test("escapeRegExp makes a pattern that matches only the text", () => {
    const text = "a.b*c+d?e^f$g{h}(i)|[j]\\k";
    expect(new RegExp(`^${escapeRegExp(text)}$`, "u").test(text)).toBe(true);
    expect(new RegExp(`^${escapeRegExp("a.b")}$`, "u").test("axb")).toBe(false);
  });

  test("the other checks accept only their own form", () => {
    expect(isAbortError(new DOMException("stopped", "AbortError"))).toBe(true);
    for (const value of [new Error("AbortError"), { name: "AbortError" }, null])
      expect(isAbortError(value)).toBe(false);

    const digest = `sha256:${"0a".repeat(32)}`;
    expect(isPrefixedDigest(digest)).toBe(true);
    for (const value of [digest.slice(7), digest.slice(0, -1), `${digest}0`, digest.toUpperCase()])
      expect(isPrefixedDigest(value)).toBe(false);

    for (const value of [0, 7, Number.MAX_SAFE_INTEGER])
      expect(isNonNegativeInteger(value)).toBe(true);
    for (const value of [-1, 1.5, 2 ** 53, Number.NaN, "1", null])
      expect(isNonNegativeInteger(value)).toBe(false);
  });

  test("startOfUtcMonth is midnight on the first day, in UTC", () => {
    setSystemTime(new Date("2026-12-31T23:59:59.999Z"));
    try {
      expect(startOfUtcMonth().toISOString()).toBe("2026-12-01T00:00:00.000Z");
    } finally {
      setSystemTime();
    }
  });
});
