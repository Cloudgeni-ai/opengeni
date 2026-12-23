import { expect, test } from "bun:test";
import { isReservedVaultFieldName, isValidSecretName } from "@opengeni/contracts";
import { safeFieldName, safeSecretName, uniqueName } from "../src";

test("any provider name becomes a valid secret name", () => {
  for (const raw of ["", "  ", "Team/Prod {key}#1", "a\u0000b\u0085c", "id:42", "x".repeat(300)]) {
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
