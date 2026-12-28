import { type TotpParams, VAULT_LIMITS } from "@opengeni/contracts";

// Mirrors contracts isValidSecretName (Q-10): no / { } # \ or control chars,
// trimmed, 1..120 chars, not "id:…"; field names additionally may not be "otp".
const FORBIDDEN_NAME_CHARS = /[/{}#\\\u0000-\u001f\u007f-\u009f]/g;

export function nameKey(name: string): string {
  return name.normalize("NFC").trim().toLowerCase();
}

/**
 * At most `max` UTF-16 units of a text, never half an emoji: a cut that would
 * split a surrogate pair drops the pair. Every other text is cut exactly as
 * `slice(0, max)` does, so mirrored names stay as they are stored.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const splits =
    /[\ud800-\udbff]/.test(text.charAt(max - 1)) && /[\udc00-\udfff]/.test(text.charAt(max));
  return text.slice(0, splits ? max - 1 : max);
}

/**
 * The text with U+FFFD in place of what PostgreSQL cannot store: NUL and
 * surrogates that belong to no pair. The length stays the same.
 */
export function storableText(text: string): string {
  // `\p{Surrogate}` with the `u` flag matches only surrogates outside a pair.
  // oxlint-disable-next-line no-control-regex
  return text.replace(/[\u0000\p{Surrogate}]/gu, "\ufffd");
}

export function safeSecretName(raw: string, fallback: string): string {
  const max = VAULT_LIMITS.nameMaxChars;
  const safe = (text: string) =>
    cutText(storableText(text.replace(FORBIDDEN_NAME_CHARS, "-")).trim(), max);
  let name = safe(raw).trim();
  if (!name) name = safe(fallback) || "item";
  if (/^id:/i.test(name)) name = `id-${name.slice(3)}`;
  return name;
}

export function safeFieldName(raw: string, fallback: string): string {
  const name = safeSecretName(raw, fallback);
  return nameKey(name) === "otp" ? "otp-code" : name;
}

/** Appends " (2)", " (3)" … so names are unique case-insensitively. */
export function uniqueName(name: string, taken: Set<string>): string {
  let candidate = name;
  for (let n = 2; taken.has(nameKey(candidate)); n += 1) {
    const suffix = ` (${n})`;
    candidate = `${cutText(name, VAULT_LIMITS.nameMaxChars - suffix.length)}${suffix}`;
  }
  taken.add(nameKey(candidate));
  return candidate;
}

/** A canonical otpauth URI for a parsed seed, for stores that require URIs. */
export function totpUri(params: TotpParams, label: string): string {
  const query = new URLSearchParams({
    secret: params.secretBase32,
    algorithm: params.algorithm,
    digits: String(params.digits),
    period: String(params.periodSeconds),
  });
  return `otpauth://totp/${encodeURIComponent(label || "Opengeni")}?${query.toString()}`;
}
