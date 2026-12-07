/**
 * Accepting a retired signing secret during a rotation (docs/deployment.md,
 * "Rotating signing secrets"): values signed or sealed under the retired
 * secret keep working, new ones always use the current secret, and nothing
 * changes outside a rotation.
 */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createSignedState, readSignedState } from "@opengeni/github";
import { betterAuth } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { artifactCatalogCursorCodec } from "../src/artifact-catalog-cursor";
import {
  managedAuthSecretOptions,
  managedAuthSecretVersion,
  resignRetiredManagedAuthCookies,
} from "../src/auth/managed-auth-secret-rotation";
import { resolveSignedStateSecret } from "../src/signed-state-secret";

const CURRENT = "current-signing-secret-0123456789abcdef";
const RETIRED = "retired-signing-secret-0123456789abcdef";

describe("artifact catalog cursors", () => {
  const value = () => ({
    version: 1 as const,
    snapshotAt: new Date().toISOString(),
    expiresAt: Date.now() + 60_000,
    after: { kind: "site" as const, id: "native-id", key: "title" },
  });

  test("a cursor sealed under the retired secret decodes; new cursors use the current one", () => {
    const old = artifactCatalogCursorCodec(RETIRED, "binding").encode(value());
    expect(() => artifactCatalogCursorCodec(CURRENT, "binding").decode(old)).toThrow();
    const ring = artifactCatalogCursorCodec([CURRENT, RETIRED], "binding");
    expect(ring.decode(old).after.id).toBe("native-id");
    expect(
      artifactCatalogCursorCodec(CURRENT, "binding").decode(ring.encode(value())).after.id,
    ).toBe("native-id");
    // The binding still applies under every secret.
    expect(() => artifactCatalogCursorCodec([CURRENT, RETIRED], "other").decode(old)).toThrow();
  });
});

describe("signed browser state", () => {
  const none = {
    integrationsStateSecret: undefined,
    betterAuthSecret: undefined,
    environmentsEncryptionKey: undefined,
  };

  test("an explicit secret carries its retired value; derived secrets never do", () => {
    expect(
      resolveSignedStateSecret({
        ...none,
        githubAppManifestStateSecret: CURRENT,
        githubAppManifestStateSecretPrevious: RETIRED,
      }),
    ).toEqual({ secret: CURRENT, source: "explicit", previous: RETIRED });
    expect(
      resolveSignedStateSecret({
        ...none,
        githubAppManifestStateSecret: CURRENT,
        githubAppManifestStateSecretPrevious: undefined,
      }),
    ).toEqual({ secret: CURRENT, source: "explicit" });
    expect(
      resolveSignedStateSecret({
        ...none,
        integrationsStateSecret: "integrations-secret",
        githubAppManifestStateSecret: undefined,
        githubAppManifestStateSecretPrevious: RETIRED,
      }).previous,
    ).toBeUndefined();
  });

  test("a state signed under the retired secret reads; new states are signed under the current one", () => {
    const old = createSignedState(RETIRED, { purpose: "rotation" });
    expect(readSignedState(old, CURRENT)).toBeNull();
    expect(readSignedState(old, [CURRENT, RETIRED])).toMatchObject({ purpose: "rotation" });
    const fresh = createSignedState([CURRENT, RETIRED], { purpose: "rotation" });
    expect(readSignedState(fresh, CURRENT)).toMatchObject({ purpose: "rotation" });
    expect(readSignedState(fresh, RETIRED)).toBeNull();
  });
});

describe("Better Auth secrets", () => {
  test("outside a rotation Better Auth gets exactly the single secret it had before", () => {
    expect(
      managedAuthSecretOptions({ betterAuthSecret: CURRENT, betterAuthSecretPrevious: undefined }),
    ).toEqual({ secret: CURRENT });
    expect(
      managedAuthSecretOptions({
        betterAuthSecret: undefined,
        betterAuthSecretPrevious: undefined,
      }),
    ).toEqual({ secret: undefined });
  });

  test("during a rotation the current secret signs and the retired one stays the legacy key", () => {
    expect(
      managedAuthSecretOptions({ betterAuthSecret: CURRENT, betterAuthSecretPrevious: RETIRED }),
    ).toEqual({
      secret: RETIRED,
      secrets: [
        { version: managedAuthSecretVersion(CURRENT), value: CURRENT },
        { version: managedAuthSecretVersion(RETIRED), value: RETIRED },
      ],
    });
    expect(managedAuthSecretVersion(CURRENT)).toBe(managedAuthSecretVersion(CURRENT));
    expect(managedAuthSecretVersion(CURRENT)).not.toBe(managedAuthSecretVersion(RETIRED));
    expect(Number.isSafeInteger(managedAuthSecretVersion(CURRENT))).toBe(true);
  });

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

describe("re-signing Better Auth cookies", () => {
  // Better Auth's (better-call) signed cookie format.
  const signed = (value: string, secret: string) =>
    encodeURIComponent(`${value}.${createHmac("sha256", secret).update(value).digest("base64")}`);

  test("a cookie signed under the retired secret is re-signed under the current one", () => {
    const headers = new Headers({
      cookie: `theme=dark; __Secure-better-auth.session_token=${signed("tok3n", RETIRED)}; other=${signed("x", "unrelated-secret")}`,
    });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED]);
    expect(headers.get("cookie")).toBe(
      `theme=dark; __Secure-better-auth.session_token=${signed("tok3n", CURRENT)}; other=${signed("x", "unrelated-secret")}`,
    );
  });

  test("current, foreign and malformed cookies are left exactly as sent", () => {
    const cookie = [
      `a=${signed("tok3n", CURRENT)}`,
      `b=${signed("tok3n", "foreign-secret")}`,
      "c=%E0%A4%A",
      "d=no-signature",
      "e",
    ].join("; ");
    const headers = new Headers({ cookie });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED]);
    expect(headers.get("cookie")).toBe(cookie);
    const untouched = new Headers({ cookie: `a=${signed("tok3n", RETIRED)}` });
    resignRetiredManagedAuthCookies(untouched, CURRENT, []);
    expect(untouched.get("cookie")).toBe(`a=${signed("tok3n", RETIRED)}`);
  });
});
