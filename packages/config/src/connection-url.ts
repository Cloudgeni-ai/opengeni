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

const DATABASE_URL_SETTINGS = [
  "OPENGENI_DATABASE_URL",
  "OPENGENI_MIGRATIONS_DATABASE_URL",
  "OPENGENI_DATABASE_ADMIN_URL",
  "OPENGENI_DATABASE_NOTIFICATION_URL",
];

/** The setting this process read the URL from, for callers handed only the URL. */
function databaseUrlSetting(url: string): string {
  const environment = globalThis.process?.env ?? {};
  return (
    DATABASE_URL_SETTINGS.find((setting) => environment[setting] === url) ?? "The database URL"
  );
}

/**
 * Refuse a database URL the driver cannot parse, or would misread so that part
 * of the password becomes the host, port or database name and shows up in a
 * later error. An unset value is left to the caller.
 */
export function assertDatabaseUrl(url: string | undefined, name?: string): void {
  if (!url || typeof url !== "string") return;
  if (misreadsCredentials(url) || !driverCanParse(url)) {
    throw invalidConnectionSetting(
      name ?? databaseUrlSetting(url),
      "is not a valid postgres:// URL. Percent-encode special characters in the user name and password. A database name containing @ can also cause this",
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
  // A database name may contain an `@`, as in `/my@db`. Refuse it when there is
  // no earlier `@` to end the password, or when a host seems to follow it.
  if (path.includes("@") && (!rest.slice(0, end).includes("@") || /@.*[/.:]/s.test(path))) {
    return true;
  }
  // An `@` inside a parameter value is fine, as in `?options=a@b`.
  const query = queryStart === -1 ? "" : beforeFragment.slice(queryStart + 1);
  return /(^|&)[^=&]*@/.test(query) || /@[^&=]*\//.test(query);
}

/** The same steps as postgres.js, which also accepts several hosts. */
function driverCanParse(url: string): boolean {
  try {
    const authority = url.slice(url.indexOf("://") + 3).split(/[?/]/)[0] ?? "";
    const hosts = decodeURIComponent(authority.slice(authority.indexOf("@") + 1));
    // The driver starts the host list at the first `@`. An unencoded one in the
    // password is harmless until a comma, or a replacement pattern such as
    // `$&`, makes it use that text as a host.
    if (hosts.includes("@") && /,|\$[$&`']/.test(hosts)) return false;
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

/**
 * Refuse a NATS URL whose password would be read as its host, port or path. The
 * client drops everything up to the last `://`, and takes the first `:digits`
 * as the port unless the host is a bracketed IPv6 address.
 */
export function assertNatsUrl(url: string | undefined, name = "OPENGENI_NATS_URL"): void {
  if (!url || typeof url !== "string") return;
  const address = url.trim().replace(/^.*:\/\//, "");
  if (/[/\\?#].*@/s.test(address) || /:\d.*@(?!\[)/s.test(address)) {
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
