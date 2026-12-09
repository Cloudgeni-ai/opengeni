/** Deployment admission for native human accounts; never service credentials. */
export function managedUserEmailAllowed(
  allowedUserEmails: readonly string[] | undefined,
  email: unknown,
): boolean {
  return (
    allowedUserEmails === undefined ||
    (typeof email === "string" &&
      allowedUserEmails.some((allowed) => allowed.toLowerCase() === email.trim().toLowerCase()))
  );
}

/**
 * Addresses at the listed domains (`OPENGENI_ALLOWED_USER_EMAIL_DOMAINS`) are
 * admitted too: an exact match, so a subdomain is a different domain. A domain
 * match says nothing about who owns the address, so callers admit it only
 * once the address is proven (a verified email, or Microsoft vouching for it).
 * Settings keep `allowedUserEmails` set (empty) whenever domains are listed, so
 * `allowedUserEmails !== undefined` still means "accounts are restricted".
 */
export function managedUserEmailDomainAllowed(
  allowedUserEmailDomains: readonly string[] | undefined,
  email: unknown,
): boolean {
  if (allowedUserEmailDomains === undefined || typeof email !== "string") return false;
  const address = email.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  return at > 0 && allowedUserEmailDomains.includes(address.slice(at + 1));
}

/**
 * How an address is admitted: `"open"` (no restriction), `"listed"` (named in
 * the address list), `"domain"` (only its domain is listed) or `false`.
 */
export function managedUserEmailAdmission(
  settings: {
    allowedUserEmails?: readonly string[] | undefined;
    allowedUserEmailDomains?: readonly string[] | undefined;
  },
  email: unknown,
): "open" | "listed" | "domain" | false {
  if (settings.allowedUserEmails === undefined) return "open";
  if (managedUserEmailAllowed(settings.allowedUserEmails, email)) return "listed";
  return managedUserEmailDomainAllowed(settings.allowedUserEmailDomains, email) ? "domain" : false;
}
