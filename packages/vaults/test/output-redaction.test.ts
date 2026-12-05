import { describe, expect, test } from "bun:test";
import { parseSecretReference, type ResolvedSecretValue } from "@opengeni/contracts";
import {
  configureSecretRedactionKey,
  SECRET_OUTPUT_REDACTION_MIN_CHARS,
  SecretOutputRedactor,
  SecretRedactionKey,
  secretRedactionEntriesFor,
  secretRedactionKeyForWorkspace,
  secretRedactionLabel,
} from "../src/index";

const SECRET = "sk-test-0f9e8d7c6b5a4321-fixture";
const OPEN = "{{";

function resolved(
  value: string,
  overrides: Partial<ResolvedSecretValue> = {},
): ResolvedSecretValue {
  return {
    key: "k",
    reference: parseSecretReference(`${OPEN}secret:Deploy Key/credential}}`)!,
    source: "opengeni",
    vaultId: "v",
    vaultName: "Vault",
    itemId: "i",
    itemName: "Deploy Key",
    fieldId: "f",
    fieldName: "credential",
    fieldKind: "concealed",
    version: 1,
    material: { type: "text", value },
    ...overrides,
  } as ResolvedSecretValue;
}

function redactorFor(...values: ResolvedSecretValue[]) {
  const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
  return new SecretOutputRedactor(key, secretRedactionEntriesFor(key, values));
}

const MARKER = "[redacted secret: Deploy Key/credential]";

describe("secret output redaction", () => {
  test("replaces exact values with a marker that names the item", () => {
    const redactor = redactorFor(resolved(SECRET));
    expect(redactor.redactText(`token=${SECRET}\nnext ${SECRET}`)).toBe(
      `token=${MARKER}\nnext ${MARKER}`,
    );
    expect(redactor.redactText("nothing here")).toBe("nothing here");
  });

  test("matches JSON-escaped, percent-encoded and base64 forms", () => {
    const value = 'p@ss "word"/with+chars=1';
    const redactor = redactorFor(resolved(value));
    expect(redactor.redactText(JSON.stringify({ value }))).toBe(`{"value":"${MARKER}"}`);
    expect(redactor.redactText(`https://x.test/?t=${encodeURIComponent(value)}&a=1`)).toBe(
      `https://x.test/?t=${MARKER}&a=1`,
    );
    const lower = encodeURIComponent(value).replace(/%[0-9A-F]{2}/gu, (e) => e.toLowerCase());
    expect(redactor.redactText(`q=${lower}`)).toBe(`q=${MARKER}`);
    const b64 = Buffer.from(value).toString("base64");
    expect(redactor.redactText(`echo ${b64}\n`)).toBe(`echo ${MARKER}\n`);
    const b64url = Buffer.from(value).toString("base64url");
    expect(redactor.redactText(b64url)).toBe(MARKER);
  });

  test("finds a base64-encoded value inside longer encoded data at any byte offset", () => {
    const redactor = redactorFor(resolved(SECRET));
    for (const prefix of ["", "a", "ab", "abc", "user:"]) {
      const encoded = Buffer.from(`${prefix}${SECRET}:tail`).toString("base64");
      const out = redactor.redactText(encoded);
      expect(out).toContain(MARKER);
      // At most two bytes of the value remain on each side of the marker.
      const remaining = out.replace(MARKER, "");
      expect(remaining.length).toBeLessThan(encoded.length - 16);
    }
  });

  test("matches wrapped base64 lines and each long line of a multi-line value", () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7fixture",
      "lineTwoOfTheKeyBodyFixtureValue0123456789abcdef",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const redactor = redactorFor(resolved(pem));
    expect(redactor.redactText(`cat key.pem\n${pem}\n`)).toBe(`cat key.pem\n${MARKER}\n`);
    expect(redactor.redactText(pem.replace(/\n/gu, "\r\n"))).not.toContain("lineTwoOfTheKey");
    expect(redactor.redactText("-----BEGIN PRIVATE KEY-----")).toBe("-----BEGIN PRIVATE KEY-----");
    const long = "x".repeat(40) + SECRET + "y".repeat(40);
    const wrapped = (
      Buffer.from(long)
        .toString("base64")
        .match(/.{1,76}/gu) ?? []
    ).join("\n");
    const wrappedRedactor = redactorFor(resolved(long));
    expect(wrappedRedactor.redactText(wrapped)).not.toContain(wrapped.split("\n")[0]);
  });

  test("redacts a value split across chunks once the chunks are joined", () => {
    const redactor = redactorFor(resolved(SECRET));
    const chunks = [`out ${SECRET.slice(0, 11)}`, `${SECRET.slice(11)} end`];
    expect(chunks.map((chunk) => redactor.redactText(chunk))).toEqual(chunks);
    expect(redactor.redactText(chunks.join(""))).toBe(`out ${MARKER} end`);
  });

  test("skips short values, usernames, TOTP and file fields", () => {
    const short = "a".repeat(SECRET_OUTPUT_REDACTION_MIN_CHARS - 1);
    const key = new SecretRedactionKey("k").scoped("w");
    expect(secretRedactionEntriesFor(key, [resolved(short)])).toEqual([]);
    expect(secretRedactionEntriesFor(key, [resolved(`  ${short}  `)])).toEqual([]);
    expect(
      secretRedactionEntriesFor(key, [resolved("agent@example.test", { fieldKind: "text" })]),
    ).toEqual([]);
    expect(
      secretRedactionEntriesFor(key, [
        resolved("", {
          material: { type: "totp", params: { secret: "JBSWY3DPEHPK3PXP" } } as never,
        }),
        resolved("", { material: { type: "bytes", value: new Uint8Array([1, 2, 3]) } }),
      ]),
    ).toEqual([]);
    const eight = "abcdefgh";
    expect(redactorFor(resolved(eight)).redactText(`x ${eight} y`)).toBe(`x ${MARKER} y`);
  });

  test("entries hold no value and are deterministic for a key", () => {
    const key = new SecretRedactionKey("server").scoped("workspace-1");
    const entries = secretRedactionEntriesFor(key, [resolved(SECRET)]);
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(SECRET.slice(0, 8));
    expect(serialized).not.toContain(Buffer.from(SECRET).toString("base64").slice(0, 12));
    expect(secretRedactionEntriesFor(key, [resolved(SECRET)])).toEqual(entries);
    const other = new SecretRedactionKey("server").scoped("workspace-2");
    expect(secretRedactionEntriesFor(other, [resolved(SECRET)])[0]!.mac).not.toBe(entries[0]!.mac);
    const redactor = new SecretOutputRedactor(key, entries);
    const text = `a ${SECRET} b`;
    expect(redactor.redactText(text)).toBe(redactor.redactText(text));
    expect(new SecretOutputRedactor(other, entries).redactText(text)).toBe(text);
  });

  test("workspace keys come from the configured server secret", () => {
    configureSecretRedactionKey("configured-secret");
    const first = secretRedactionKeyForWorkspace("w1");
    expect(secretRedactionKeyForWorkspace("w1")).toBe(first);
    expect(first.mac("x")).toBe(
      new SecretRedactionKey("configured-secret").scoped("workspace\0w1").mac("x"),
    );
    configureSecretRedactionKey(null);
  });

  test("redacts nested values, keeps identity when unchanged and leaves binary parts", () => {
    const redactor = redactorFor(resolved(SECRET));
    const unchanged = { a: ["x", { b: "y" }], n: 1 };
    expect(redactor.redact(unchanged)).toBe(unchanged);
    const image = { type: "image", data: Buffer.from(SECRET).toString("base64") };
    const input = {
      output: [`see ${SECRET}`, image],
      meta: { stderr: SECRET },
      url: `data:${SECRET}`,
    };
    const out = redactor.redact(input);
    expect(out).not.toBe(input);
    expect(out.output[0]).toBe(`see ${MARKER}`);
    expect(out.output[1]).toBe(image);
    expect(out.meta.stderr).toBe(MARKER);
    expect(out.url).toBe(`data:${SECRET}`);
    expect(input.meta.stderr).toBe(SECRET);
    const error = new Error(`failed with ${SECRET}`);
    redactor.redactError(error);
    expect(error.message).toBe(`failed with ${MARKER}`);
    expect(error.stack).not.toContain(SECRET);
  });

  test("merges overlapping matches and prefers the longest", () => {
    const inner = "inner-secret-123";
    const outer = `outer-${inner}-tail`;
    const redactor = redactorFor(
      resolved(inner, { itemName: "Inner", fieldName: "" }),
      resolved(outer, { itemName: "Outer", fieldName: "" }),
    );
    expect(redactor.redactText(`[${outer}]`)).toBe("[[redacted secret: Outer]]");
    expect(redactor.redactText(`(${inner})`)).toBe("([redacted secret: Inner])");
  });

  test("labels never contain braces", () => {
    expect(secretRedactionLabel({ itemName: `${OPEN}secret:x}}`, fieldName: "f" })).toBe(
      "secret:x/f",
    );
  });

  test("scans a megabyte of output in a few milliseconds", () => {
    const values = Array.from({ length: 50 }, (_, index) =>
      resolved(`fixture-secret-${index}-${"z".repeat(index % 7)}-value`),
    );
    const redactor = redactorFor(...values);
    const line = "2026-12-05T10:00:00Z INFO request handled path=/v1/things status=200 ms=12\n";
    const text = line.repeat(Math.ceil((1024 * 1024) / line.length));
    redactor.redactText(text);
    const runs: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const start = performance.now();
      expect(redactor.redactText(text)).toBe(text);
      runs.push(performance.now() - start);
    }
    runs.sort((a, b) => a - b);
    console.log(
      `secret redaction: 1 MiB, ${redactor.size} texts: median ${runs[2]!.toFixed(2)} ms`,
    );
    expect(runs[2]!).toBeLessThan(100);
  });
});
