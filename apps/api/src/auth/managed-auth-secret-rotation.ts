import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { resolveBetterAuthVerificationSecrets, type Settings } from "@opengeni/config";

/**
 * Better Auth's secret options for this deployment. Outside a rotation this is
 * the single `secret`, exactly as before. While
 * `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` is set, Better Auth runs on versioned
 * secrets: the current one signs and encrypts, both decrypt stored sign-in
 * (OAuth) tokens written under a version, and the retired one stays Better
 * Auth's legacy secret so tokens it encrypted before the switch (bare, without
 * a version) still decrypt.
 *
 * Versions derive from the secret values, so every pod agrees on them without
 * extra configuration and a version keeps naming the same value across later
 * rotations.
 */
export function managedAuthSecretOptions(
  settings: Pick<Settings, "betterAuthSecret" | "betterAuthSecretPrevious">,
): { secret: string | undefined; secrets?: Array<{ version: number; value: string }> } {
  const ring = resolveBetterAuthVerificationSecrets(settings);
  const [current, previous] = ring;
  if (!current || !previous) return { secret: settings.betterAuthSecret };
  const secrets = ring.map((value) => ({ version: managedAuthSecretVersion(value), value }));
  if (secrets[0]!.version === secrets[1]!.version) {
    throw new Error(
      "OPENGENI_BETTER_AUTH_SECRET and OPENGENI_BETTER_AUTH_SECRET_PREVIOUS derive the same secret version; generate a new OPENGENI_BETTER_AUTH_SECRET",
    );
  }
  return { secret: previous, secrets };
}

/** A stable non-negative version number for a secret value (28 bits of its SHA-256). */
export function managedAuthSecretVersion(value: string): number {
  return Number.parseInt(createHash("sha256").update(value, "utf8").digest("hex").slice(0, 7), 16);
}

/**
 * Re-sign, in place, every request cookie whose signature verifies under a
 * retired Better Auth secret but not the current one, so session and
 * remember-me cookies issued before a rotation keep working on every path that
 * reads them (Better Auth itself, session sets, legacy sessions). A cookie that
 * verifies under no secret is left untouched and fails as before. The format
 * is Better Auth's (better-call): `encodeURIComponent(value + "." +
 * base64(HMAC-SHA256(secret, value)))`.
 */
export function resignRetiredManagedAuthCookies(
  headers: Headers,
  current: string,
  retired: readonly string[],
): void {
  if (retired.length === 0) return;
  const header = headers.get("cookie");
  if (!header) return;
  let changed = false;
  const parts = header.split(";").map((part) => {
    const separator = part.indexOf("=");
    if (separator < 0) return part;
    const resigned = resignedCookieValue(part.slice(separator + 1).trim(), current, retired);
    if (resigned === null) return part;
    changed = true;
    return `${part.slice(0, separator)}=${resigned}`;
  });
  if (changed) headers.set("cookie", parts.join(";"));
}

function resignedCookieValue(
  raw: string,
  current: string,
  retired: readonly string[],
): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const separator = decoded.lastIndexOf(".");
  if (separator < 1) return null;
  const value = decoded.slice(0, separator);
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
