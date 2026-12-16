import { basename } from "node:path";

/**
 * How Opengeni names its PostgreSQL connections (`application_name`, shown in
 * `pg_stat_activity`, server logs and pooler statistics).
 *
 * A connection's name starts with the service that opened it, so operators can
 * tell an API's connections from a worker's: `PGAPPNAME` when the deployment
 * sets it, otherwise the name the process passes to `createDb` (`api`,
 * `worker-turn`, ...), otherwise the entry script's name, otherwise `opengeni`.
 *
 * A pooled connection that writes application data also ends with
 * {@link WRITER_RECEIPT_SUFFIX}. That suffix is the connection-level receipt the
 * database checks before it trusts a writer to speak the current content
 * protocols (the lossless content codec and session Variable Set attachments):
 * the legacy content fence, the sessions protocol policy and the credit spend
 * stamping. `application_name` is the one startup parameter transaction
 * poolers such as PgBouncer track and restore per client, so the receipt
 * survives them, which an arbitrary custom setting would not. Scoped
 * transactions also set transaction-local receipts (`opengeni.*` settings);
 * the name covers statements outside them. Releases before this one used
 * {@link LEGACY_WRITER_APPLICATION_NAME} as the whole name, and the database
 * keeps accepting it so they work during a rolling deploy.
 *
 * The receipt is a protocol version, not a credential: any client could set
 * it, as any client could set the exact legacy name before.
 */
export const WRITER_RECEIPT_SUFFIX = " [opengeni-writer-v2]";

/** The whole `application_name` earlier releases used as their receipt. */
export const LEGACY_WRITER_APPLICATION_NAME = "opengeni-lossless-v1-session-variable-sets-v1";

/** PostgreSQL keeps at most NAMEDATALEN - 1 bytes of a name in its statistics. */
const MAX_APPLICATION_NAME_LENGTH = 63;
const DEFAULT_SERVICE_NAME = "opengeni";
/** Entry script names that say nothing about the service. */
const GENERIC_ENTRY_NAMES = new Set(["index", "main", "cli", "server", "bun", "node"]);

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function entryScriptName(argv: readonly string[]): string | undefined {
  const entry = present(argv[1]);
  if (!entry) return undefined;
  const name = basename(entry).replace(/\.[cm]?[jt]sx?$/, "");
  return name && !GENERIC_ENTRY_NAMES.has(name) ? name : undefined;
}

/**
 * The service a process's database connections are named after: `PGAPPNAME`
 * when set, otherwise `serviceName`, otherwise the entry script's name,
 * otherwise `opengeni`.
 */
export function databaseServiceName(
  serviceName?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  argv: readonly string[] = process.argv,
): string {
  return (
    present(environment.PGAPPNAME) ??
    present(serviceName) ??
    entryScriptName(argv) ??
    DEFAULT_SERVICE_NAME
  );
}

/**
 * `service` then `tail`, within PostgreSQL's name length. The server replaces
 * characters outside printable ASCII, so they are replaced here first, and
 * the service is shortened rather than the tail, which carries the receipt.
 */
function composeApplicationName(service: string, tail: string): string {
  const clean = service.replace(/[^\x20-\x7e]/g, "?").trim() || DEFAULT_SERVICE_NAME;
  return clean.slice(0, MAX_APPLICATION_NAME_LENGTH - tail.length).trimEnd() + tail;
}

/**
 * The `application_name` of a connection that writes application data:
 * `service`, then `:role` when given, then the current writer receipt.
 */
export function writerApplicationName(service: string, role?: string): string {
  return composeApplicationName(service, `${role ? `:${role}` : ""}${WRITER_RECEIPT_SUFFIX}`);
}

/**
 * The `application_name` of a connection that reads and writes no application
 * data (a LISTEN-only connection, a migration runner): `service:role`, without
 * the writer receipt.
 */
export function plainApplicationName(service: string, role: string): string {
  return composeApplicationName(service, `:${role}`);
}
