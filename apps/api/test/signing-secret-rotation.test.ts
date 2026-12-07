/**
 * Accepting a retired signing secret during a rotation (docs/deployment.md,
 * "Rotating signing secrets"): values signed or sealed under the retired
 * secret keep working, new ones always use the current secret, and nothing
 * changes outside a rotation.
 */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createSignedState, readSignedState } from "@opengeni/github";
import { artifactCatalogCursorCodec } from "../src/artifact-catalog-cursor";
import {
  managedAuthCookieNames,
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
      managedAuthSecretOptions({
        betterAuthSecret: CURRENT,
        betterAuthSecretPrevious: undefined,
        betterAuthSecretVersioned: false,
      }),
    ).toEqual({ secret: CURRENT });
    expect(
      managedAuthSecretOptions({
        betterAuthSecret: undefined,
        betterAuthSecretPrevious: undefined,
        betterAuthSecretVersioned: false,
      }),
    ).toEqual({ secret: undefined });
  });

  test("during a rotation the current secret signs and the retired one stays the legacy key", () => {
    expect(
      managedAuthSecretOptions({
        betterAuthSecret: CURRENT,
        betterAuthSecretPrevious: RETIRED,
        betterAuthSecretVersioned: true,
      }),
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

  test("after a rotation Better Auth stays versioned with only the current secret", () => {
    expect(
      managedAuthSecretOptions({
        betterAuthSecret: CURRENT,
        betterAuthSecretPrevious: undefined,
        betterAuthSecretVersioned: true,
      }),
    ).toEqual({
      secret: CURRENT,
      secrets: [{ version: managedAuthSecretVersion(CURRENT), value: CURRENT }],
    });
  });
});

describe("re-signing Better Auth cookies", () => {
  // Better Auth's (better-call) signed cookie format.
  const signed = (value: string, secret: string) =>
    encodeURIComponent(`${value}.${createHmac("sha256", secret).update(value).digest("base64")}`);
  const names = {
    sessionToken: "better-auth.session_token",
    dontRemember: "better-auth.dont_remember",
  };
  const token = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";

  test("session and remember-me cookies signed under the retired secret are re-signed under the current one", () => {
    const headers = new Headers({
      cookie: `theme=dark; __Secure-better-auth.session_token=${signed(token, RETIRED)}; better-auth.dont_remember=${signed("true", RETIRED)}; other=${signed("x", "unrelated-secret")}`,
    });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED], names);
    expect(headers.get("cookie")).toBe(
      `theme=dark; __Secure-better-auth.session_token=${signed(token, CURRENT)}; better-auth.dont_remember=${signed("true", CURRENT)}; other=${signed("x", "unrelated-secret")}`,
    );
  });

  test("a quoted cookie value is re-signed like an unquoted one", () => {
    const headers = new Headers({
      cookie: `better-auth.session_token="${signed(token, RETIRED)}"`,
    });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED], names);
    expect(headers.get("cookie")).toBe(`better-auth.session_token=${signed(token, CURRENT)}`);
  });

  test("current, foreign and malformed cookies are left exactly as sent", () => {
    const cookie = [
      `better-auth.session_token=${signed(token, CURRENT)}`,
      `__Secure-better-auth.session_token=${signed(token, "foreign-secret")}`,
      "better-auth.session_token=%E0%A4%A",
      "better-auth.session_token=no-signature",
      "better-auth.session_token",
    ].join("; ");
    const headers = new Headers({ cookie });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED], names);
    expect(headers.get("cookie")).toBe(cookie);
    const untouched = new Headers({
      cookie: `better-auth.session_token=${signed(token, RETIRED)}`,
    });
    resignRetiredManagedAuthCookies(untouched, CURRENT, [], names);
    expect(untouched.get("cookie")).toBe(`better-auth.session_token=${signed(token, RETIRED)}`);
  });

  test("the retired secret can't get the current secret's signature on any other value", () => {
    // A token-shaped value (here a JWT) signed under the retired secret must not
    // come back signed under the current one, whatever cookie carries it.
    const forged = "eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6InZAZXhhbXBsZS50ZXN0In0";
    const cookie = [
      `anything=${signed(forged, RETIRED)}`,
      `better-auth.session_token=${signed(forged, RETIRED)}`,
      `__Secure-better-auth.session_token=${signed(`${token}x`, RETIRED)}`,
      `better-auth.dont_remember=${signed("false", RETIRED)}`,
      `other=${signed(token, RETIRED)}`,
    ].join("; ");
    const headers = new Headers({ cookie });
    resignRetiredManagedAuthCookies(headers, CURRENT, [RETIRED], names);
    expect(headers.get("cookie")).toBe(cookie);
  });

  test("cookie names come from Better Auth, with or without the __Secure- prefix", () => {
    expect(
      managedAuthCookieNames({
        sessionToken: { name: "__Secure-og.session_token" },
        dontRememberToken: { name: "og.dont_remember" },
      }),
    ).toEqual({ sessionToken: "og.session_token", dontRemember: "og.dont_remember" });
  });
});
