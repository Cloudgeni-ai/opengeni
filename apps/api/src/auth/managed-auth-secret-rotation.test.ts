/**
 * A Better Auth secret rotation against a real Better Auth instance (kept in
 * the managed auth module, the only place allowed to import Better Auth).
 */
import { describe, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { managedAuthSecretOptions, managedAuthSecretVersion } from "./managed-auth-secret-rotation";

const CURRENT = "current-signing-secret-0123456789abcdef";
const RETIRED = "retired-signing-secret-0123456789abcdef";

describe("Better Auth secret rotation", () => {
  test("stored sign-in tokens encrypted before the switch still decrypt, and new ones use the current secret", async () => {
    const options = (betterAuthSecret: string, betterAuthSecretPrevious?: string) =>
      betterAuth({
        baseURL: "http://opengeni.test",
        ...managedAuthSecretOptions({ betterAuthSecret, betterAuthSecretPrevious }),
      }).$context;
    const before = await options(RETIRED);
    const storedBefore = await symmetricEncrypt({ key: before.secretConfig, data: "refresh-1" });

    const rotating = await options(CURRENT, RETIRED);
    // Cookies and verification links are signed with the current secret.
    expect(rotating.secret).toBe(CURRENT);
    expect(await symmetricDecrypt({ key: rotating.secretConfig, data: storedBefore })).toBe(
      "refresh-1",
    );
    const storedDuring = await symmetricEncrypt({ key: rotating.secretConfig, data: "refresh-2" });
    expect(storedDuring.startsWith(`$ba$${managedAuthSecretVersion(CURRENT)}$`)).toBe(true);
    expect(await symmetricDecrypt({ key: rotating.secretConfig, data: storedDuring })).toBe(
      "refresh-2",
    );
  });
});
