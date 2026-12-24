import { describe, expect, test } from "bun:test";
import { isReservedVaultFieldName, isValidSecretName } from "@opengeni/contracts";
import {
  cutText,
  generateSshKeyPair,
  safeFieldName,
  safeSecretName,
  sameSshKeyDetail,
  storableText,
  uniqueName,
} from "../src/index";

const EMOJI = "\u{1f600}";
const HALF = "\ud83d";

describe("names from provider text", () => {
  test("any provider name becomes a valid secret name", () => {
    for (const raw of [
      "",
      "  ",
      "Team/Prod {key}#1",
      "a\u0000b\u0085c",
      "id:42",
      "x".repeat(300),
    ]) {
      expect(isValidSecretName(safeSecretName(raw, "item"))).toBe(true);
    }
    expect(isReservedVaultFieldName(safeFieldName("OTP", "field"))).toBe(false);
  });

  test("names stay unique case-insensitively and within the length limit", () => {
    const taken = new Set<string>();
    const names = ["Deploy", "deploy", "x".repeat(120), "X".repeat(120)].map((name) =>
      uniqueName(name, taken),
    );
    expect(names.slice(0, 2)).toEqual(["Deploy", "deploy (2)"]);
    expect(names.every(isValidSecretName)).toBe(true);
    expect(taken.size).toBe(4);
  });

  test("a cut never leaves half an emoji and otherwise equals slice", () => {
    expect(cutText(`${"x".repeat(119)}${EMOJI}`, 120)).toBe("x".repeat(119));
    expect(cutText(`${"x".repeat(118)}${EMOJI}y`, 120)).toBe(`${"x".repeat(118)}${EMOJI}`);
    for (const text of ["", "pin", "x".repeat(130), EMOJI.repeat(70), `e\u0301`.repeat(80)]) {
      expect(cutText(text, 120)).toBe(text.slice(0, 120));
    }
  });

  test("NUL and lone surrogates are replaced; pairs and other text stay", () => {
    expect(storableText(`a\0b${HALF}c\ude00d${EMOJI}`)).toBe(`a\ufffdb\ufffdc\ufffdd${EMOJI}`);
    expect(storableText(`${HALF}${EMOJI}`)).toBe(`\ufffd${EMOJI}`);
    expect(storableText("p\u00e5ss \u4e16\u754c\n")).toBe("p\u00e5ss \u4e16\u754c\n");
  });

  test("a listed name and its numbered duplicates are always whole characters", () => {
    for (const lead of [110, 113, 114, 115, 116, 117, 118, 119, 120]) {
      const taken = new Set<string>();
      const raw = `${"x".repeat(lead)}${EMOJI}${EMOJI}`;
      const names = [1, 2, 3].map(() => uniqueName(safeSecretName(raw, "field"), taken));
      expect(new Set(names).size).toBe(3);
      for (const name of names) {
        expect(name).not.toMatch(/\p{Surrogate}/u);
        expect(name.length).toBeLessThanOrEqual(120);
      }
    }
    expect(safeSecretName(`pin${HALF}`, "field")).toBe("pin\ufffd");
  });

  test("an SSH detail matches its own key only; a comment does not matter", () => {
    const own = generateSshKeyPair("ed25519");
    const other = generateSshKeyPair("ed25519");
    expect(sameSshKeyDetail("publicKey", `${own.publicKey} me@host\n`, own)).toBe(true);
    expect(sameSshKeyDetail("publicKey", other.publicKey, own)).toBe(false);
    expect(sameSshKeyDetail("publicKey", "not a key", own)).toBe(false);
    expect(sameSshKeyDetail("fingerprint", own.fingerprint, own)).toBe(true);
    expect(sameSshKeyDetail("fingerprint", other.fingerprint, own)).toBe(false);
    expect(sameSshKeyDetail("fingerprint", own.fingerprint, null)).toBe(false);
  });
});
