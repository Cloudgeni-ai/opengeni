/**
 * A Better Auth secret rotation against a real Better Auth instance (kept in
 * the managed auth module, the only place allowed to import Better Auth).
 */
import { describe, expect, test } from "bun:test";
import type { ManagedAuth } from "@opengeni/core";
import { betterAuth } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import {
  managedAuthSecretOptions,
  managedAuthSecretVersion,
  reencryptManagedAuthTokens,
} from "./managed-auth-secret-rotation";

const CURRENT = "current-signing-secret-0123456789abcdef";
const RETIRED = "retired-signing-secret-0123456789abcdef";

const contextFor = (
  betterAuthSecret: string,
  betterAuthSecretPrevious?: string,
  betterAuthSecretVersioned = true,
) =>
  betterAuth({
    baseURL: "http://opengeni.test",
    ...managedAuthSecretOptions({
      betterAuthSecret,
      betterAuthSecretPrevious,
      betterAuthSecretVersioned,
    }),
  }).$context;

describe("Better Auth secret rotation", () => {
  test("stored sign-in tokens encrypted before the switch still decrypt, and new ones use the current secret", async () => {
    const before = await contextFor(RETIRED, undefined, false);
    const storedBefore = await symmetricEncrypt({ key: before.secretConfig, data: "refresh-1" });

    const rotating = await contextFor(CURRENT, RETIRED);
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

    // After the rotation (previous dropped, still versioned) tokens stored
    // during it stay readable; only bare pre-switch tokens need re-encrypting.
    const after = await contextFor(CURRENT);
    expect(await symmetricDecrypt({ key: after.secretConfig, data: storedDuring })).toBe(
      "refresh-2",
    );
    await expect(
      symmetricDecrypt({ key: after.secretConfig, data: storedBefore }),
    ).rejects.toThrow();
  });

  test("re-encryption rewrites every stored token under the current secret, and a concurrent refresh wins", async () => {
    const before = await contextFor(RETIRED, undefined, false);
    const rotating = await contextFor(CURRENT, RETIRED);
    const bare = (data: string) => symmetricEncrypt({ key: before.secretConfig, data });
    const rows: Array<Record<string, unknown>> = [
      { id: "a", accessToken: await bare("access-a"), refreshToken: await bare("refresh-a") },
      {
        id: "b",
        accessToken: "plain-not-encrypted",
        refreshToken: await symmetricEncrypt({ key: rotating.secretConfig, data: "refresh-b" }),
      },
      { id: "c", accessToken: null, refreshToken: await bare("refresh-c") },
      { id: "d", accessToken: "a0b1c2d3", refreshToken: "0a1b2c3d" },
    ];
    const refreshedMeanwhile = await symmetricEncrypt({
      key: rotating.secretConfig,
      data: "refreshed-c",
    });
    let raced = false;
    const adapter = {
      findMany: async ({
        where,
        limit,
      }: {
        where: Array<{ field: string; operator: string; value: string }>;
        limit: number;
      }) => {
        const after = where[0]?.value;
        const page = rows
          .filter((row) => after === undefined || String(row.id) > after)
          .slice(0, limit)
          .map((row) => ({ ...row }));
        // An identity added during the scan must not shift it.
        if (after === undefined) rows.unshift({ id: "0", accessToken: null, refreshToken: null });
        return page;
      },
      update: async ({
        where,
        update,
      }: {
        where: Array<{ field: string; value: unknown }>;
        update: Record<string, unknown>;
      }) => {
        const row = rows.find((candidate) => candidate.id === where[0]!.value)!;
        // Simulate a refresh that lands between the read and the write.
        if (row.id === "c" && !raced) {
          raced = true;
          row.refreshToken = refreshedMeanwhile;
        }
        if (row[where[1]!.field] !== where[1]!.value) return null;
        Object.assign(row, update);
        return row;
      },
    };
    const auth = {
      $context: Promise.resolve({
        ...rotating,
        adapter,
        options: { ...rotating.options, account: { encryptOAuthTokens: true } },
      }),
    } as unknown as ManagedAuth;

    expect(await reencryptManagedAuthTokens(auth, { check: true, pageSize: 2 })).toEqual({
      current: 1,
      reencrypted: 3,
      changedMeanwhile: 0,
      unreadable: ["d"],
    });
    expect(await reencryptManagedAuthTokens(auth, { pageSize: 2 })).toEqual({
      current: 1,
      reencrypted: 2,
      changedMeanwhile: 1,
      unreadable: ["d"],
    });
    expect(await reencryptManagedAuthTokens(auth, { check: true, pageSize: 2 })).toEqual({
      current: 4,
      reencrypted: 0,
      changedMeanwhile: 0,
      unreadable: ["d"],
    });
    const after = await contextFor(CURRENT);
    const read = (value: unknown) =>
      symmetricDecrypt({ key: after.secretConfig, data: String(value) });
    const row = (id: string) => rows.find((candidate) => candidate.id === id)!;
    expect(await read(row("a").accessToken)).toBe("access-a");
    expect(await read(row("a").refreshToken)).toBe("refresh-a");
    expect(await read(row("b").refreshToken)).toBe("refresh-b");
    expect(row("b").accessToken).toBe("plain-not-encrypted");
    expect(row("c").refreshToken).toBe(refreshedMeanwhile);
    expect(await read(row("c").refreshToken)).toBe("refreshed-c");
  });

  test("re-encryption refuses to run outside versioned mode", async () => {
    const auth = {
      $context: contextFor(CURRENT, undefined, false).then((context) => ({
        ...context,
        options: { ...context.options, account: { encryptOAuthTokens: true } },
      })),
    } as unknown as ManagedAuth;
    await expect(reencryptManagedAuthTokens(auth)).rejects.toThrow(
      "OPENGENI_BETTER_AUTH_SECRET_VERSIONED",
    );
  });
});
