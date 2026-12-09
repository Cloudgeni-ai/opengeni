import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { resolveBetterAuthVerificationSecrets, type Settings } from "@opengeni/config";
import type { ManagedAuth } from "@opengeni/core";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

/**
 * Better Auth's secret options for this deployment. Outside a rotation this is
 * the single `secret`, exactly as before, until
 * `OPENGENI_BETTER_AUTH_SECRET_VERSIONED` is set. Versioned, the current secret
 * signs and encrypts and stored sign-in (OAuth) tokens carry its version. While
 * `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` is also set, both decrypt versioned
 * tokens and the retired one stays Better Auth's legacy secret, so tokens
 * encrypted before the switch (bare, without a version) still decrypt until
 * {@link reencryptManagedAuthTokens} rewrites them.
 *
 * Versions derive from the secret values, so every pod agrees on them without
 * extra configuration and a version keeps naming the same value across later
 * rotations.
 */
export function managedAuthSecretOptions(
  settings: Pick<
    Settings,
    "betterAuthSecret" | "betterAuthSecretPrevious" | "betterAuthSecretVersioned"
  >,
): { secret: string | undefined; secrets?: Array<{ version: number; value: string }> } {
  const ring = resolveBetterAuthVerificationSecrets(settings);
  const [current, previous] = ring;
  if (!current || (!previous && !settings.betterAuthSecretVersioned)) {
    return { secret: settings.betterAuthSecret };
  }
  const secrets = ring.map((value) => ({ version: managedAuthSecretVersion(value), value }));
  if (secrets.length > 1 && secrets[0]!.version === secrets[1]!.version) {
    throw new Error(
      "OPENGENI_BETTER_AUTH_SECRET and OPENGENI_BETTER_AUTH_SECRET_PREVIOUS derive the same secret version; generate a new OPENGENI_BETTER_AUTH_SECRET",
    );
  }
  return { secret: previous ?? current, secrets };
}

/** A stable non-negative version number for a secret value (28 bits of its SHA-256). */
export function managedAuthSecretVersion(value: string): number {
  return Number.parseInt(createHash("sha256").update(value, "utf8").digest("hex").slice(0, 7), 16);
}

/** Stored sign-in token columns Better Auth encrypts (`encryptOAuthTokens`). */
const ENCRYPTED_TOKEN_FIELDS = ["accessToken", "refreshToken"] as const;

export type ManagedAuthTokenReencryption = {
  /** Stored tokens already under the current secret's version. */
  current: number;
  /** Tokens rewritten under the current secret (counted, not written, when checking). */
  reencrypted: number;
  /** Tokens left alone because they changed (for example a refresh) after being read. */
  changedMeanwhile: number;
  /** Tokens no configured secret can decrypt, by sign-in identity id. */
  unreadable: string[];
};

/**
 * Rewrite every stored sign-in (OAuth) token under the current Better Auth
 * secret, so the previous secret can be dropped without making any of them
 * unreadable. Run it after the Better Auth switch has rolled out, while
 * `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` is still set, and again with
 * `check` to confirm nothing is left. Each write only lands if the token is
 * unchanged since it was read, so a concurrent refresh always wins.
 * Identities are read in id order by key, so rows added or removed during the
 * scan never shift it.
 */
export async function reencryptManagedAuthTokens(
  auth: ManagedAuth,
  options: { check?: boolean; pageSize?: number } = {},
): Promise<ManagedAuthTokenReencryption> {
  const result: ManagedAuthTokenReencryption = {
    current: 0,
    reencrypted: 0,
    changedMeanwhile: 0,
    unreadable: [],
  };
  const context = await auth.$context;
  if (!context.options.account?.encryptOAuthTokens) return result;
  const key = context.secretConfig;
  if (typeof key === "string") {
    throw new Error(
      "Re-encrypting stored sign-in tokens needs OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true",
    );
  }
  const currentPrefix = `$ba$${key.currentVersion}$`;
  const pageSize = options.pageSize ?? 200;
  for (let lastId: string | undefined; ;) {
    const accounts = await context.adapter.findMany<Record<string, unknown>>({
      model: "account",
      where: lastId === undefined ? [] : [{ field: "id", operator: "gt", value: lastId }],
      limit: pageSize,
      sortBy: { field: "id", direction: "asc" },
    });
    for (const account of accounts) {
      const id = String(account.id);
      lastId = id;
      for (const field of ENCRYPTED_TOKEN_FIELDS) {
        const stored = account[field];
        if (typeof stored !== "string" || !looksEncrypted(stored)) continue;
        if (stored.startsWith(currentPrefix)) {
          result.current += 1;
          continue;
        }
        let plain: string;
        try {
          plain = await symmetricDecrypt({ key, data: stored });
        } catch {
          // Listed once per identity, even when both of its tokens are unreadable.
          if (result.unreadable.at(-1) !== id) result.unreadable.push(id);
          continue;
        }
        if (options.check) {
          result.reencrypted += 1;
          continue;
        }
        const written = await context.adapter.update({
          model: "account",
          where: [
            { field: "id", value: id },
            { field, value: stored },
          ],
          update: { [field]: await symmetricEncrypt({ key, data: plain }) },
        });
        if (written) result.reencrypted += 1;
        else result.changedMeanwhile += 1;
      }
    }
    if (accounts.length < pageSize) return result;
  }
}

// Better Auth's own test for an encrypted (rather than plaintext) stored token.
function looksEncrypted(token: string): boolean {
  return token.startsWith("$ba$") || (token.length % 2 === 0 && /^[0-9a-f]+$/i.test(token));
}

/**
 * Better Auth's session and remember-me cookie names, without the `__Secure-`
 * prefix (both forms are accepted).
 */
export type ManagedAuthCookieNames = { sessionToken: string; dontRemember: string };

export function managedAuthCookieNames(authCookies: {
  sessionToken: { name: string };
  dontRememberToken: { name: string };
}): ManagedAuthCookieNames {
  return {
    sessionToken: withoutSecurePrefix(authCookies.sessionToken.name),
    dontRemember: withoutSecurePrefix(authCookies.dontRememberToken.name),
  };
}

// Better Auth session tokens are generateId(32); its remember-me flag is "true".
const SESSION_TOKEN_VALUE = /^[A-Za-z0-9]{32}$/;

/**
 * Re-sign, in place, Better Auth's session and remember-me cookies whose
 * signature verifies under a retired Better Auth secret but not the current
 * one, so sign-ins from before a rotation keep working on every path that
 * reads them (Better Auth itself, session sets, legacy sessions).
 *
 * Only those two cookie names, and only the values Better Auth issues for
 * them (a 32-character alphanumeric session token, or "true"), are re-signed.
 * Re-signing anything else would let whoever holds the retired secret obtain
 * current-secret signatures over values of their choosing. Every other cookie
 * is left exactly as sent. The format is Better Auth's (better-call):
 * `encodeURIComponent(value + "." + base64(HMAC-SHA256(secret, value)))`.
 */
export function resignRetiredManagedAuthCookies(
  headers: Headers,
  current: string,
  retired: readonly string[],
  names: ManagedAuthCookieNames,
): void {
  if (retired.length === 0) return;
  const header = headers.get("cookie");
  if (!header) return;
  let changed = false;
  const parts = header.split(";").map((part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return part;
    const name = withoutSecurePrefix(part.slice(0, separator).trim());
    const accepts =
      name === names.sessionToken
        ? (value: string) => SESSION_TOKEN_VALUE.test(value)
        : name === names.dontRemember
          ? (value: string) => value === "true"
          : null;
    if (!accepts) return part;
    const resigned = resignedCookieValue(
      part.slice(separator + 1).trim(),
      current,
      retired,
      accepts,
    );
    if (resigned === null) return part;
    changed = true;
    return `${part.slice(0, separator)}=${resigned}`;
  });
  if (changed) headers.set("cookie", parts.join(";"));
}

function withoutSecurePrefix(name: string): string {
  return name.startsWith("__Secure-") ? name.slice("__Secure-".length) : name;
}

function resignedCookieValue(
  raw: string,
  current: string,
  retired: readonly string[],
  accepts: (value: string) => boolean,
): string | null {
  // better-call strips one pair of surrounding quotes before verifying.
  const unquoted =
    raw.length > 1 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  let decoded: string;
  try {
    decoded = decodeURIComponent(unquoted);
  } catch {
    return null;
  }
  const separator = decoded.lastIndexOf(".");
  if (separator < 1) return null;
  const value = decoded.slice(0, separator);
  if (!accepts(value)) return null;
  const signature = decoded.slice(separator + 1);
  if (signature.length !== 44 || !signature.endsWith("=")) return null;
  if (sameSignature(signature, cookieSignature(value, current))) return null;
  if (!retired.some((secret) => sameSignature(signature, cookieSignature(value, secret)))) {
    return null;
  }
  return encodeURIComponent(`${value}.${cookieSignature(value, current)}`);
}

function cookieSignature(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value, "utf8").digest("base64");
}

function sameSignature(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}
