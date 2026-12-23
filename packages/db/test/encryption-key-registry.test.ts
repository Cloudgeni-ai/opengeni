/**
 * The encryption key replacement rewrites the columns it knows
 * (src/encryption-key-replacement/registry.ts). These checks need no database:
 * a field in the source that holds an encrypted value names a known column,
 * and nothing reads stored values with the current key alone.
 * encryption-key-replacement-postgres.test.ts compares the same list with the
 * migrated database.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { encryptEnvironmentValue } from "../src/environment-crypto";
import { parseEncryptionKeyReplacementArguments } from "../src/encryption-key-replacement";
import {
  ENCRYPTED_COLUMNS,
  ENCRYPTED_VALUE_PATTERN,
  WHOLE_ENCRYPTED_VALUE,
} from "../src/encryption-key-replacement/registry";

const ROOT = resolve(import.meta.dir, "../../..");

/**
 * Fields that hold an encrypted value and aren't named after a column. Before
 * adding one, make sure the column it is stored in is in ENCRYPTED_COLUMNS.
 */
const REVIEWED_FIELDS: Record<string, string> = {
  headersEncrypted: "capability_installations.config, organization_connectors.config",
  placementsEncrypted: "organization_connectors.config",
  valueEncrypted: "vault_field_versions.value_encrypted, organization_connectors.config",
  replacementCredentialEncrypted: "an input, stored in credential_encrypted",
  externalContinuationEncrypted: "integration_oauth_pending_states.state_encrypted",
};

function sources(): { path: string; text: string }[] {
  return ["packages/*/src/**/*.{ts,tsx}", "apps/*/src/**/*.{ts,tsx}"].flatMap((pattern) =>
    [...new Glob(pattern).scanSync({ cwd: ROOT })].map((path) => ({
      path,
      text: readFileSync(join(ROOT, path), "utf8"),
    })),
  );
}

test("every field for an encrypted value is stored in a column the command knows", () => {
  const columns = new Set(ENCRYPTED_COLUMNS.map((each) => each.column));
  const unknown = new Set<string>();
  let fields = 0;
  for (const { path, text } of sources())
    for (const { index } of text.matchAll(/Encrypted\??:/gu)) {
      // Backwards from the ending: long generated words make a full pattern slow.
      const field = /[a-z]\w*$/u.exec(text.slice(Math.max(0, index - 60), index + 9))?.[0];
      if (!field) continue;
      fields += 1;
      const column = field.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
      if (!columns.has(column) && !(field in REVIEWED_FIELDS)) unknown.add(`${path}: ${field}`);
    }
  expect(fields).toBeGreaterThan(100);
  expect([...unknown]).toEqual([]);
});

test("stored values are read with the keyring, never with the current key alone", () => {
  const users = sources()
    .filter(({ text }) => text.includes("environmentsEncryptionKeyBytes"))
    .map(({ path }) => path)
    .sort();
  expect(users).toEqual([
    "packages/config/src/settings/environment-access.ts",
    "packages/config/src/settings/index.ts",
  ]);
});

test("the search recognises what is written, whole and inside other text", () => {
  const key = Buffer.alloc(32, 1);
  for (const plaintext of ["", "x", "é\0", "long ".repeat(500)]) {
    const stored = encryptEnvironmentValue(key, plaintext);
    expect(WHOLE_ENCRYPTED_VALUE.test(stored)).toBe(true);
    const inside = JSON.stringify({ note: `before ${stored} after` });
    expect(inside.match(new RegExp(ENCRYPTED_VALUE_PATTERN, "gu"))).toEqual([stored]);
  }
  expect(WHOLE_ENCRYPTED_VALUE.test("v2:not a value")).toBe(false);
});

test("the command refuses arguments it does not know", () => {
  const parse = parseEncryptionKeyReplacementArguments;
  expect(parse([])).toEqual({ mode: "count" });
  expect(parse(["--apply", "--batch-size=5", "--pause-ms=0"])).toEqual({
    mode: "apply",
    batchSize: 5,
    pauseMs: 0,
  });
  expect(
    parse(["--check", "--from-table=files", "--accept=a.b,c.d", "--brief-table-locks"]),
  ).toEqual({
    mode: "check",
    fromTable: "files",
    accept: ["a.b", "c.d"],
    briefTableLocks: true,
  });
  for (const argv of [
    ["--aply"],
    ["--check", "--apply"],
    ["--batch-size="],
    ["--from-table=files"],
    ["--apply=true"],
  ])
    expect(() => parse(argv)).toThrow();
});
