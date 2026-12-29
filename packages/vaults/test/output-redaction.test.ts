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
  isSecretRedactionOf,
  isSecretRedactionInRange,
  mergeSecretRedactionSpans,
  replaceSecretRedactionSpans,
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
    const bytes = Buffer.byteLength(SECRET);
    for (const prefix of ["", "a", "ab", "abc", "user:"]) {
      const encoded = Buffer.from(`${prefix}${SECRET}:tail`).toString("base64");
      const out = redactor.redactText(encoded);
      // The marker covers every character holding a bit of the value.
      const first = Math.floor((8 * prefix.length) / 6);
      const end = Math.ceil((8 * (prefix.length + bytes)) / 6);
      expect(out).toBe(`${encoded.slice(0, first)}${MARKER}${encoded.slice(end)}`);
    }
  });

  test("base64 inside longer data matches only when every bit of the value is there", () => {
    const redactor = redactorFor(resolved("postgres"));
    for (const prefix of ["", "a", "ab", "user:"]) {
      for (const alphabet of ["base64", "base64url"] as const) {
        const other = Buffer.from(`${prefix}postgraduate`).toString(alphabet);
        expect(redactor.redactText(other)).toBe(other);
        expect(redactor.redactText(Buffer.from(`${prefix}postgres!`).toString(alphabet))).toContain(
          "[redacted secret:",
        );
      }
    }
    // Any single changed bit of the value, at every byte offset, is not a match.
    const value = Buffer.from(SECRET);
    const long = redactorFor(resolved(SECRET));
    for (const prefix of ["", "a", "ab"]) {
      for (let bit = 0; bit < value.length * 8; bit += 1) {
        const changed = Buffer.from(value);
        changed[bit >> 3]! ^= 0x80 >> (bit & 7);
        const encoded = Buffer.concat([
          Buffer.from(prefix),
          changed,
          Buffer.from(":tail"),
        ]).toString("base64");
        expect(long.redactText(encoded)).toBe(encoded);
      }
    }
  });

  test("a saved field equal to the inside of another's base64 doesn't narrow its match", () => {
    const value = "fixture-wide-value-31c9";
    const encoded = Buffer.from(`a${value}:tail`).toString("base64");
    const first = Math.floor(8 / 6);
    const end = Math.ceil((8 * (1 + value.length)) / 6);
    // The base64 characters made only of the value's bits (the lead character
    // also holds 4 of them), saved as a field of its own.
    const inside = encoded.slice(Math.ceil(8 / 6), Math.floor((8 * (1 + value.length)) / 6));
    const redactor = redactorFor(
      resolved(inside, { itemName: "Inside", fieldName: "v" }),
      resolved(value),
    );
    expect(redactor.redactText(encoded)).toMatch(
      new RegExp(
        `^${encoded.slice(0, first)}\\[redacted secret: [^\\]]+\\]${encoded.slice(end)}$`,
        "u",
      ),
    );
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

  test("lines of a saved file match alone only when they are base64", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7fixture";
    const account = JSON.stringify(
      {
        type: "service_account",
        project_id: "fixture-project",
        private_key: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
        token_uri: "https://oauth2.example.test/token",
      },
      null,
      2,
    );
    const redactor = redactorFor(resolved(account));
    const unrelated =
      '  "type": "service_account",\n  "token_uri": "https://oauth2.example.test/token",';
    expect(redactor.redactText(unrelated)).toBe(unrelated);
    // The key body, inside the JSON or printed on its own, is hidden.
    expect(redactor.redactText(`key:\n${body}\n`)).toBe(`key:\n${MARKER}\n`);
    expect(redactor.redactText(account)).toBe(MARKER);
  });

  test("a common run sharing an anchor costs no HMACs", () => {
    const key = new SecretRedactionKey("collision").scoped("workspace");
    // Entries whose first characters hash like runs of spaces and zeros, as
    // in a workspace whose saved values happen to collide with them.
    const entries = ["        ", "00000000", "--------"].flatMap((run) =>
      [64, 1_000, 60_000].map((length, index) => ({
        length,
        anchor: key.anchor(run),
        tail: (index * 7919 + run.charCodeAt(0)) | 0,
        mac: `${index}${run.charCodeAt(0)}`.padEnd(32, "a"),
        label: "Collision",
        wordBounded: false,
      })),
    );
    const redactor = new SecretOutputRedactor(key, entries);
    const text = `${" ".repeat(512 * 1024)}${"0".repeat(256 * 1024)}${"-".repeat(256 * 1024)}`;
    let macs = 0;
    const mac = key.mac.bind(key);
    key.mac = (input: string) => {
      macs += 1;
      return mac(input);
    };
    const start = performance.now();
    expect(redactor.redactText(text)).toBe(text);
    const elapsed = performance.now() - start;
    console.log(
      `secret redaction: 1 MiB of colliding runs: ${elapsed.toFixed(2)} ms, ${macs} HMACs`,
    );
    expect(macs).toBe(0);
    expect(elapsed).toBeLessThan(500);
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
      picture: `data:image/png;base64,${Buffer.from(SECRET).toString("base64")}`,
      blob: Buffer.from(`file ${SECRET}`).toString("base64"),
    };
    const out = redactor.redact(input);
    expect(out).not.toBe(input);
    expect(out.output[0]).toBe(`see ${MARKER}`);
    expect(out.output[1]).toBe(image);
    expect(out.meta.stderr).toBe(MARKER);
    // Streamed `data:` lines are text; only media data URLs are skipped.
    expect(out.url).toBe(`data:${MARKER}`);
    expect(out.picture).toBe(input.picture);
    expect(out.blob).toContain(MARKER);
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

  test("short values match whole words only", () => {
    const redactor = redactorFor(resolved("postgres", { itemName: "DB", fieldName: "password" }));
    expect(redactor.redactText("psql postgresql://postgres@localhost")).toBe(
      "psql postgresql://[redacted secret: DB/password]@localhost",
    );
    expect(redactor.redactText("PGPASSWORD=postgres")).toBe(
      "PGPASSWORD=[redacted secret: DB/password]",
    );
  });

  test("short values stay inside paths, host names and identifiers", () => {
    const redactor = redactorFor(resolved("fakepass", { itemName: "DB", fieldName: "password" }));
    for (const text of [
      "/srv/fakepass/.ssh",
      "host=fakepass-db",
      "fakepass_backup",
      "db.fakepass.internal",
    ]) {
      expect(redactor.redactText(text)).toBe(
        text.includes("/fakepass/") ? "/srv/[redacted secret: DB/password]/.ssh" : text,
      );
    }
    expect(redactor.redactText("user=fakepass")).toBe("user=[redacted secret: DB/password]");
    expect(redactor.redactText('{"password":"fakepass"}')).toBe(
      '{"password":"[redacted secret: DB/password]"}',
    );
  });

  test("stored entries are sealed: nothing about the value is readable without the key", () => {
    const key = new SecretRedactionKey("server").scoped("workspace\0w1");
    const [entry] = secretRedactionEntriesFor(key, [resolved(SECRET)]);
    const sealed = key.seal(entry!);
    expect(Object.keys(sealed).sort()).toEqual(["keyId", "label", "mac", "sealed"]);
    expect(sealed.keyId).toMatch(/^[0-9a-f]{16}$/u);
    expect(sealed.sealed.length).toBeLessThanOrEqual(256);
    // A fresh nonce every time, so equal entries don't look equal.
    expect(key.seal(entry!).sealed).not.toBe(sealed.sealed);
    // The whole hash stays in this process.
    const { whole, ...stored } = entry!;
    expect(whole).toBeNumber();
    expect(key.unseal(sealed)).toEqual(stored);
    const other = new SecretRedactionKey("rotated").scoped("workspace\0w1");
    expect(other.keyId).not.toBe(key.keyId);
    expect(other.unseal(sealed)).toBeNull();
    expect(other.unseal({ ...sealed, keyId: other.keyId })).toBeNull();
    expect(key.unseal({ ...sealed, label: "Other/field" })).toBeNull();
    expect(key.unseal({ ...sealed, mac: "0".repeat(32) })).toBeNull();
    const bytes = Buffer.from(sealed.sealed, "base64url");
    bytes[14] = bytes[14]! ^ 1;
    expect(key.unseal({ ...sealed, sealed: bytes.toString("base64url") })).toBeNull();
    expect(key.unseal({ ...sealed, sealed: "short" })).toBeNull();
  });

  test("JSON as other languages write it", () => {
    const value = "ab/cd&ef<gh>ij-0123456789";
    const redactor = redactorFor(resolved(value));
    expect(redactor.redactText(`"${value.replace("/", "\\/")}"`)).toBe(`"${MARKER}"`);
    const go = value.replace(/[&<>]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    expect(redactor.redactText(`"${go}"`)).toBe(`"${MARKER}"`);
    // Its base64 holds a slash.
    const bytes = "\u00ff\u00fe??>>??>>secret";
    const base64 = Buffer.from(bytes).toString("base64");
    expect(base64).toContain("/");
    expect(redactorFor(resolved(bytes)).redactText(`"${base64.replaceAll("/", "\\/")}"`)).toBe(
      `"${MARKER}"`,
    );
  });

  test("repetitive text costs about its own length, not its length times the value's", () => {
    const run = (length: number) => "a".repeat(length);
    const middle = `${run(4000)}b${run(3999)}`;
    for (const [value, text, found] of [
      [run(8000), run(1_000_000), true],
      [run(64), run(1_000_000), true],
      [middle, `${run(5000)}b`.repeat(180), true],
      [middle, run(1_000_000), false],
    ] as const) {
      const redactor = redactorFor(resolved(value));
      const start = performance.now();
      const out = redactor.redactText(text);
      // These took from 2 to 50 seconds when every candidate was hashed whole.
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(out === text).toBe(!found);
    }
  }, 30_000);

  test("whole hashes don't change what is found", () => {
    const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
    let seed = 7;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % limit;
    };
    const word = (letters: string, length: number) =>
      Array.from({ length }, () => letters[next(letters.length)]).join("");
    for (let round = 0; round < 300; round += 1) {
      const letters = ["a", "ab", "ab-", "aB1/", "ab &="][next(5)]!;
      const values = Array.from({ length: 1 + next(4) }, () => word(letters, 8 + next(30)));
      const entries = secretRedactionEntriesFor(
        key,
        values.map((value, index) => resolved(value, { itemName: `Item ${index}` })),
      );
      // Stored entries have no whole hash, so every candidate gets its HMAC.
      const stored = entries.map((entry) => key.unseal(key.seal(entry))!);
      const text = Array.from({ length: next(60) }, () =>
        next(2) ? values[next(values.length)]! : word(letters, next(40)),
      ).join(next(2) ? "" : " ");
      const fast = new SecretOutputRedactor(key, entries);
      const slow = new SecretOutputRedactor(key, stored);
      expect(fast.matches(text)).toEqual(slow.matches(text));
      expect(fast.redactText(text)).toBe(slow.redactText(text));
    }
  });

  test("a work limit bounds hostile text, and shows nothing it didn't check", () => {
    const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
    const values = Array.from({ length: 60 }, (_, i) => `aaaaaaaa/&"${"a".repeat(50 + i * 3)}b`);
    const redactor = new SecretOutputRedactor(
      key,
      secretRedactionEntriesFor(
        key,
        values.map((value) => resolved(value)),
      ),
      1_000_000,
    );
    const hostile = `aaaaaaaa/&"${"a".repeat(80)}`.repeat(10_000);
    const start = performance.now();
    const out = redactor.redact({ type: "text", parts: [hostile, hostile, values[3]!, "fine"] });
    // Without the limit this takes about 10 seconds.
    expect(performance.now() - start).toBeLessThan(3_000);
    expect(out.type).toBe("text");
    expect(out.parts[0]!.length).toBeLessThan(hostile.length);
    expect(out.parts[0]).toEndWith("[redacted secret: text left unchecked]");
    expect(out.parts[2]).not.toContain("aaaaaaaa");
    expect(out.parts[3]).toBe("fine");
    // The next value has the whole limit again, and an error keeps its class.
    expect(redactor.redactText(`a ${values[3]} b`)).toBe(`a ${MARKER} b`);
    class ToolError extends Error {}
    const error = new ToolError(hostile);
    expect(redactor.redactError(error)).toBe(error);
    expect(error.message).toEndWith("[redacted secret: text left unchecked]");
  }, 30_000);

  test("work in steps gives the same text, also when interleaved or full of overlaps", () => {
    const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
    const redactor = new SecretOutputRedactor(
      key,
      secretRedactionEntriesFor(key, [resolved("-/+/-/+/-/+/-"), resolved(SECRET)]),
    );
    const overlapping = "-/+/".repeat(8_000);
    const texts = [
      `a ${overlapping} b ${SECRET} c`,
      `${SECRET} row\n`.repeat(5_000),
      `${overlapping}x${overlapping}`,
    ];
    const runs = texts.map((text) => ({ steps: redactor.redactSteps({ text }), count: 0 }));
    const results: string[] = [];
    while (results.filter(Boolean).length < texts.length) {
      for (const [index, run] of runs.entries()) {
        if (results[index]) continue;
        const next = run.steps.next();
        if (next.done) results[index] = next.value.text;
        else run.count += 1;
      }
    }
    for (const [index, text] of texts.entries()) {
      expect(runs[index]!.count).toBeGreaterThan(10);
      expect(results[index]).toBe(
        replaceSecretRedactionSpans(text, mergeSecretRedactionSpans(redactor.matches(text))),
      );
    }
    expect(results[1]).toBe(`${MARKER} row\n`.repeat(5_000));
  });

  test("many texts of any length are worked through in steps", () => {
    const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
    const redactor = new SecretOutputRedactor(
      key,
      secretRedactionEntriesFor(key, [resolved(SECRET)]),
    );
    for (const length of [40, 1_000, 1_025, 2_000, 4_000, 4_096, 5_000]) {
      const texts = Array.from({ length: Math.ceil(400_000 / length) }, () => "x".repeat(length));
      const steps = redactor.redactSteps({ texts });
      let count = 0;
      let next = steps.next();
      for (; !next.done; next = steps.next()) count += 1;
      expect(next.value.texts).toBe(texts);
      // At most two steps' worth of text between yields.
      expect(count).toBeGreaterThan(400_000 / (2 * 4_096));
    }
  });

  test("a work limit cuts no value in two, and leaves ordinary text whole", () => {
    const key = new SecretRedactionKey("test-server-secret").scoped("workspace");
    const entries = secretRedactionEntriesFor(key, [resolved(SECRET)]);
    for (let limit = 1; limit < 400; limit += 7) {
      const redactor = new SecretOutputRedactor(key, entries, limit);
      const out = redactor.redactText(
        `x ${SECRET} ${Buffer.from(`ab${SECRET}`).toString("base64")} ${SECRET} tail`,
      );
      expect(out).not.toContain(SECRET.slice(0, 6));
      expect(out).toStartWith("x [redacted secret: ");
    }
    const long = "row 7f3a9c2e5b1d4f60 ok\n".repeat(200_000);
    expect(new SecretOutputRedactor(key, entries, 100_000).redactText(long)).toBe(long);
  });

  test("a thrown string or object is redacted like a result", () => {
    const redactor = redactorFor(resolved(SECRET));
    expect(redactor.redactError(`failed ${SECRET}`)).toBe(`failed ${MARKER}`);
    expect(redactor.redactError({ detail: SECRET })).toEqual({ detail: MARKER });
    expect(redactor.redactError(undefined)).toBeUndefined();
  });

  test("short passwords are found inside Basic auth headers whatever the username", () => {
    for (const password of ["hunter2hunter2", "fakepass", "Pa55word!x"]) {
      const redactor = redactorFor(resolved(password));
      for (const user of ["a", "ab", "abc", "deploy", "ci-bot", "administrator"]) {
        const header = `Authorization: Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
        const out = redactor.redactText(header);
        expect(out).toContain(MARKER);
      }
    }
  });

  test("a sentence's closing period or a trailing dash doesn't protect a short value", () => {
    const redactor = redactorFor(resolved("hunter2hunter2", { itemName: "DB", fieldName: "pw" }));
    expect(redactor.redactText("The password is hunter2hunter2.")).toBe(
      "The password is [redacted secret: DB/pw].",
    );
    expect(redactor.redactText("pw=hunter2hunter2- next")).toBe(
      "pw=[redacted secret: DB/pw]- next",
    );
    expect(redactor.redactText("hunter2hunter2.example.com")).toBe("hunter2hunter2.example.com");
    expect(redactor.redactText("x.hunter2hunter2")).toBe("x.hunter2hunter2");
  });

  test("scans text after a media data URL, text under binary field names and non-plain objects", () => {
    const redactor = redactorFor(resolved(SECRET));
    const image = `data:image/png;base64,${Buffer.from("png").toString("base64")}`;
    expect(redactor.redact(image)).toBe(image);
    expect(redactor.redact(`${image}\npassword: ${SECRET}`)).toBe(`${image}\npassword: ${MARKER}`);
    expect(redactor.redact({ type: "file", data: { text: SECRET } })).toEqual({
      type: "file",
      data: { text: MARKER },
    });
    expect(redactor.redact({ type: "file", data: `not base64: ${SECRET}` })).toEqual({
      type: "file",
      data: `not base64: ${MARKER}`,
    });
    // A file part's base64 data is scanned (a text file holds its text).
    const fileData = Buffer.from(`API_KEY=${SECRET}\n`).toString("base64");
    expect(redactor.redact({ type: "input_file", file_data: fileData }).file_data).toContain(
      MARKER,
    );
    class Result {
      constructor(readonly output: string) {}
      describe() {
        return this.output;
      }
    }
    const instance = redactor.redact(new Result(`out ${SECRET}`));
    expect(instance).toBeInstanceOf(Result);
    expect(instance.describe()).toBe(`out ${MARKER}`);
    const url = new URL(`https://x.test/?token=${SECRET}`);
    expect(redactor.redact(url) as unknown).toBe(`https://x.test/?token=${MARKER}`);
    expect(redactor.redact(new URL("https://x.test/"))).toBeInstanceOf(URL);
    const map = redactor.redact(new Map([["k", SECRET]]));
    expect(map.get("k")).toBe(MARKER);
    const date = new Date(0);
    expect(redactor.redact(date)).toBe(date);
    let deep: unknown = { value: SECRET };
    for (let level = 0; level < 300; level += 1) deep = { next: deep };
    expect(JSON.stringify(redactor.redact(deep))).not.toContain(SECRET);
  });

  test("matches base64 wrapped at 64 characters", () => {
    const long = "k".repeat(30) + SECRET + "q".repeat(30);
    const wrapped = (
      Buffer.from(long)
        .toString("base64")
        .match(/.{1,64}/gu) ?? []
    ).join("\n");
    const out = redactorFor(resolved(long)).redactText(wrapped);
    expect(out).not.toContain(wrapped.split("\n")[1]);
  });

  test("redacts an error's cause, aggregated errors and string fields", () => {
    const redactor = redactorFor(resolved(SECRET));
    const cause = new Error(`inner ${SECRET}`);
    const error = new Error("outer", { cause }) as Error & { stderr?: string };
    error.stderr = `stderr ${SECRET}`;
    const aggregate = new AggregateError([new Error(`one ${SECRET}`)], "many");
    redactor.redactError(error);
    redactor.redactError(aggregate);
    expect(cause.message).toBe(`inner ${MARKER}`);
    expect(error.stderr).toBe(`stderr ${MARKER}`);
    expect(aggregate.errors[0].message).toBe(`one ${MARKER}`);
    const frozen = Object.freeze(new Error(`frozen ${SECRET}`));
    // A frozen error can't be changed: a plain copy with the redacted text is thrown instead.
    const replacement = redactor.redactError(frozen);
    expect(replacement).not.toBe(frozen);
    expect(replacement.message).toBe(`frozen ${MARKER}`);
    expect(replacement.stack ?? "").not.toContain(SECRET);
    const cyclic = new Error(`cycle ${SECRET}`) as Error & { self?: unknown };
    cyclic.self = { again: cyclic };
    redactor.redactError(cyclic);
    expect(cyclic.message).toBe(`cycle ${MARKER}`);
    // Causes that aren't errors (a string, an object with a captured stderr).
    const stringCause = new Error("failed", { cause: `stderr ${SECRET}` });
    redactor.redactError(stringCause);
    expect(stringCause.cause).toBe(`stderr ${MARKER}`);
    const objectCause = new Error("failed", { cause: { stderr: `x ${SECRET}` } });
    redactor.redactError(objectCause);
    expect(objectCause.cause).toEqual({ stderr: `x ${MARKER}` });
    expect(Object.keys(objectCause)).not.toContain("cause");
  });

  test("a stored copy is recognised only as the same chunk with matches replaced", () => {
    const raw = `before ${SECRET} after`;
    expect(isSecretRedactionOf(`before ${MARKER} after`, raw)).toBe(true);
    expect(isSecretRedactionOf(raw, raw)).toBe(true);
    expect(isSecretRedactionOf("after", raw)).toBe(false);
    expect(isSecretRedactionOf("after", raw, { afterMarker: true })).toBe(true);
    expect(isSecretRedactionOf("", raw, { afterMarker: true })).toBe(true);
    expect(isSecretRedactionOf(MARKER, "anything else")).toBe(true);
    expect(isSecretRedactionOf(`x${MARKER}`, raw)).toBe(false);
    expect(isSecretRedactionOf(`before ${MARKER} other`, raw)).toBe(false);
  });

  test("with known matches, a stored copy may differ only where they are", () => {
    const redactor = redactorFor(resolved(SECRET));
    const text = `before ${SECRET} middle ${SECRET} after`;
    const spans = redactor.spans(text);
    expect(spans).toHaveLength(2);
    const check = (candidate: string, start = 0, end = text.length) =>
      isSecretRedactionInRange(candidate, text, spans, start, end);
    expect(check(text)).toBe(true);
    expect(check(`before ${MARKER} middle ${MARKER} after`)).toBe(true);
    // A writer that knew the value under another label, or not at all.
    expect(check(`before [redacted secret: Old/name] middle ${SECRET} after`)).toBe(true);
    expect(check(`before ${MARKER} middle ${MARKER} other`)).toBe(false);
    expect(check(MARKER)).toBe(false);
    expect(check(`${MARKER} middle ${MARKER} after`)).toBe(false);
    // A part starting inside a match: its marker is in the previous part.
    const inside = text.indexOf(SECRET) + 4;
    expect(check(` middle ${MARKER} after`, inside)).toBe(true);
    expect(
      check(`${text.slice(inside, text.indexOf(" middle"))} middle ${MARKER} after`, inside),
    ).toBe(true);
    expect(check(" after", inside)).toBe(false);
    // Without matches, only the same text.
    expect(isSecretRedactionInRange(MARKER, "anything else", [], 0, 13)).toBe(false);
    expect(redactor.foreignMarkers(`x ${MARKER}`)).toEqual([]);
    expect(redactor.foreignMarkers("x [redacted secret: Other/field]")).toEqual([
      "[redacted secret: Other/field]",
    ]);
  });

  test("a copy stored by a writer that knew only some overlapping or nested values", () => {
    const password = "fake-pg-pass-4b7e19";
    const url = `postgres://app:${password}@db.internal/app`;
    const passwordMarker = "[redacted secret: DB/password]";
    const urlMarker = "[redacted secret: DB/url]";
    const redactor = redactorFor(
      resolved(password, { itemName: "DB", fieldName: "password" }),
      resolved(url, { itemName: "DB", fieldName: "url" }),
    );
    const text = `url=${url} done`;
    const matches = redactor.matches(text);
    expect(matches).toHaveLength(2);
    expect(redactor.redactText(text)).toBe(`url=${urlMarker} done`);
    const check = (candidate: string, start = 0, end = text.length) =>
      isSecretRedactionInRange(candidate, text, matches, start, end);
    // Stored before the URL was known: only the password is a marker.
    expect(check(`url=postgres://app:${passwordMarker}@db.internal/app done`)).toBe(true);
    expect(check(`url=${urlMarker} done`)).toBe(true);
    expect(check(text)).toBe(true);
    // A marker may not stand for text around the password.
    expect(check(`url=postgres://${passwordMarker}@db.internal/app done`)).toBe(false);
    expect(check(`url=postgres://app:${passwordMarker} done`)).toBe(false);
    // Parts: a part starting inside the URL, after a password marker.
    const inside = text.indexOf(password) + 3;
    expect(check(`@db.internal/app done`, inside)).toBe(true);
    expect(check(` done`, inside)).toBe(true);
    expect(check(`.internal/app done`, inside)).toBe(false);
    // Merged spans (a caller that only has those) still check as before.
    expect(
      isSecretRedactionInRange(`url=${urlMarker} done`, text, redactor.spans(text), 0, text.length),
    ).toBe(true);
  });

  test("a copy stored by a writer that knew one of two overlapping values", () => {
    const first = "fake-overlap-AAAA-12345678";
    const second = "12345678-BBBB-fake-overlap";
    const redactor = redactorFor(
      resolved(first, { itemName: "One", fieldName: "a" }),
      resolved(second, { itemName: "Two", fieldName: "b" }),
    );
    const text = `x ${first}-BBBB-fake-overlap y`;
    const matches = redactor.matches(text);
    expect(matches).toHaveLength(2);
    const check = (candidate: string) =>
      isSecretRedactionInRange(candidate, text, matches, 0, text.length);
    expect(check("x [redacted secret: One/a]-BBBB-fake-overlap y")).toBe(true);
    expect(check("x fake-overlap-AAAA-[redacted secret: Two/b] y")).toBe(true);
    expect(check("x [redacted secret: One/a] y")).toBe(true);
    expect(check("x [redacted secret: One/a]BBBB-fake-overlap y")).toBe(false);
  });

  test("a copy stored by a writer that knew a value a later-learned one begins with", () => {
    const known = "fake-db-password-7f3a9c21";
    const longer = `${known}-chain-BBBBBBBB`;
    const redactor = redactorFor(
      resolved(known, { itemName: "Database", fieldName: "password" }),
      resolved(longer, { itemName: "Chain", fieldName: "value" }),
    );
    const text = `v=${longer}\n`;
    const matches = redactor.matches(text);
    expect(matches.map((match) => match.end - match.start)).toEqual([longer.length, known.length]);
    expect(redactor.redactText(text)).toBe("v=[redacted secret: Chain/value]\n");
    const check = (candidate: string) =>
      isSecretRedactionInRange(candidate, text, matches, 0, text.length);
    expect(check("v=[redacted secret: Database/password]-chain-BBBBBBBB\n")).toBe(true);
    expect(check("v=[redacted secret: Chain/value]\n")).toBe(true);
    expect(check("v=[redacted secret: Database/password]-chain-BBBBBBBX\n")).toBe(false);
  });

  test("many overlapping matches in one part, and a dense part is checked quickly", () => {
    const first = "fake-overlap-AAAA-12345678";
    const second = "12345678-BBBB-fake-overlap";
    const redactor = redactorFor(
      resolved(first, { itemName: "One", fieldName: "a" }),
      resolved(second, { itemName: "Two", fieldName: "b" }),
    );
    const pair = `${first}-BBBB-fake-overlap`;
    const text = Array.from({ length: 100 }, () => pair).join(" ");
    const matches = redactor.matches(text);
    expect(matches).toHaveLength(200);
    const onlyFirst = Array.from(
      { length: 100 },
      () => "[redacted secret: One/a]-BBBB-fake-overlap",
    ).join(" ");
    expect(isSecretRedactionInRange(onlyFirst, text, matches, 0, text.length)).toBe(true);
    // About 1,800 short values in one 16 KiB part, stored by a writer that
    // knew all of them, and a copy changed at the very end.
    const short = "fakepw12";
    const dense = redactorFor(resolved(short, { itemName: "S", fieldName: "v" }));
    const denseText = Array.from({ length: 1_800 }, () => short).join(" ");
    const denseMatches = dense.matches(denseText);
    expect(denseMatches).toHaveLength(1_800);
    const stored = dense.redactText(denseText);
    const started = performance.now();
    expect(isSecretRedactionInRange(stored, denseText, denseMatches, 0, denseText.length)).toBe(
      true,
    );
    expect(
      isSecretRedactionInRange(`${stored}x`, denseText, denseMatches, 0, denseText.length),
    ).toBe(false);
    const partial = stored.replace("[redacted secret: S/v]", short);
    expect(isSecretRedactionInRange(partial, denseText, denseMatches, 0, denseText.length)).toBe(
      true,
    );
    expect(performance.now() - started).toBeLessThan(250);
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
    // Varied text: log lines with changing fields and random base64.
    let seed = 7;
    const random = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed;
    };
    const lines: string[] = [];
    let size = 0;
    while (size < 1024 * 1024) {
      const line =
        random() % 2
          ? `2026-12-05T10:${random() % 60}:00Z INFO path=/v1/things/${random()} status=200 ms=${random() % 900}\n`
          : `${Buffer.from(Array.from({ length: 57 }, () => random() & 255)).toString("base64")}\n`;
      lines.push(line);
      size += line.length;
    }
    const text = lines.join("");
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
