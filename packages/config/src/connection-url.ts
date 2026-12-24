/**
 * Connection settings carry passwords, and the errors URL parsers throw repeat
 * their input. These checks run first and name the setting instead.
 */
class InvalidConnectionSettingError extends Error {
  readonly code: string;

  constructor(name: string, expected: string) {
    super(`${name} ${expected}`);
    this.name = "InvalidConnectionSettingError";
    this.code = /^[A-Z_]+$/.test(name) ? `INVALID_${name}` : "INVALID_CONNECTION_SETTING";
  }
}

/** An error naming the setting. Never pass the value or the parser's error. */
export function invalidConnectionSetting(name: string, expected: string): Error {
  return new InvalidConnectionSettingError(name, expected);
}

export function isInvalidConnectionSetting(error: unknown): boolean {
  return error instanceof InvalidConnectionSettingError;
}

const SCHEME = /^\s*[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Refuse a database URL the driver cannot parse, or would misread so that part
 * of the password becomes the host, port or database name and shows up in a
 * later error. An unset value is left to the caller.
 */
export function assertDatabaseUrl(url: string | undefined, name = "The database URL"): void {
  if (!url || typeof url !== "string") return;
  if (misreadsCredentials(url) || !driverCanParse(url)) {
    throw invalidConnectionSetting(
      name,
      "is not a valid postgres:// URL. Percent-encode special characters in the user name and password",
    );
  }
}

function misreadsCredentials(url: string): boolean {
  const scheme = SCHEME.exec(url);
  if (!scheme) return url.includes("@");
  const rest = url.slice(scheme[0].length);
  const end = rest.search(/[/?#]/);
  if (end === -1) return false;
  const [beforeFragment = "", ...fragment] = rest.slice(end).split("#");
  if (fragment.join("#").includes("@")) return true;
  const queryStart = beforeFragment.indexOf("?");
  const path = queryStart === -1 ? beforeFragment : beforeFragment.slice(0, queryStart);
  if (path.includes("@")) return true;
  // An `@` inside a parameter value is fine, as in `?options=a@b`.
  const query = queryStart === -1 ? "" : beforeFragment.slice(queryStart + 1);
  return /^[^=&]*@/.test(query) || /@[^&=]*\//.test(query);
}

/** The same steps as postgres.js, which also accepts several hosts. */
function driverCanParse(url: string): boolean {
  try {
    const authority = url.slice(url.indexOf("://") + 3).split(/[?/]/)[0] ?? "";
    const hosts = decodeURIComponent(authority.slice(authority.indexOf("@") + 1));
    const parsed = new URL(url.replace(hosts, hosts.split(",")[0] ?? ""));
    decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
    return true;
  } catch {
    return false;
  }
}

export const INVALID_NATS_URL_EXPECTATION =
  "is not a valid nats:// URL. Percent-encode special characters in the user name and password";

/** Refuse a NATS URL whose password would be read as its host or path. */
export function assertNatsUrl(url: string | undefined, name = "OPENGENI_NATS_URL"): void {
  if (!url || typeof url !== "string") return;
  if (/[/?#].*@/s.test(url.replace(SCHEME, ""))) {
    throw invalidConnectionSetting(name, INVALID_NATS_URL_EXPECTATION);
  }
}

/** Check a process's own connection settings before it opens any connection. */
export function assertConnectionSettings(settings: {
  databaseUrl?: string | undefined;
  databaseNotificationUrl?: string | undefined;
  natsUrl?: string | undefined;
}): void {
  assertDatabaseUrl(settings.databaseUrl, "OPENGENI_DATABASE_URL");
  assertDatabaseUrl(settings.databaseNotificationUrl, "OPENGENI_DATABASE_NOTIFICATION_URL");
  assertNatsUrl(settings.natsUrl);
}
