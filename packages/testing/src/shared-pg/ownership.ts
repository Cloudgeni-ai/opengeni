import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { processIsAlive } from "./state-files";

// ---------------------------------------------------------------------------
// Best-effort reaping of orphaned per-test databases and stale templates in
// the shared test PostgreSQL (see REAPING ORPHANS in the header).
//
// Every per-test database is created by a live test process and normally
// dropped by its `release()`. A process that is killed, crashes or times out
// never drops it, and on a long-lived shared server those orphans fill the
// disk. The reaper finds them and drops them, with one safety rule: never
// drop a database a live test may be using or about to use.
//
// - Ownership. Right after creating a database the harness records its owner
//   (host, boot id, pid namespace, pid and process start time) as the
//   database comment. A database whose owner ran on this same host, boot and
//   pid namespace and is no longer running (or whose pid now belongs to a
//   different process) is an orphan. With `sameMachineServer` (the loopback
//   Docker fixture, which only this machine can reach) so is one whose owner
//   ran on this host before its last reboot.
// - A database without any comment (made by an older checkout) is an orphan
//   only after it stays without connections and without any new client
//   session (autovacuum does not count) across reaper passes spanning
//   `idleWindowMs`; one whose owner
//   runs where we cannot check it gets `foreignIdleWindowMs`. A database with
//   any other comment (for example retainTestDatabase()) is never dropped.
// - Drops never use FORCE, so a database that gains a connection is skipped
//   instead of broken. Only `og_<label>_<12 hex>` names and unmarked
//   template-named leftovers are considered; `postgres` and every other
//   database are never candidates.
// - Template pruning runs when `pruneTemplates` is set (the harness sets it
//   unless OPENGENI_TEST_PG_PRUNE_TEMPLATES=0). Templates carry a last-used
//   stamp written by each clone. A template idle
//   for `templateMinIdleMs` outside the `templateKeep` most recently used, or
//   idle for `templateRetentionMs`, is pruned; one only the reaper has stamped
//   (an older checkout's) after `templateReaperStampRetentionMs`. At most
//   `maxTemplateDrops` go per pass, never the templates this checkout uses. A
//   clone whose template vanished rebuilds it (cloneFromTemplate), and the
//   template build is lock-guarded.
// - Scratch login roles named `opengeni_bypass_<32 hex>` or
//   `migration_<4 digits>_<32 hex>` (a test records its owner with
//   recordTestRoleOwner()) follow the database owner and idle rules; one with
//   a current connection is never dropped; one without an owner record waits
//   `unownedRoleIdleWindowMs`. Before DROP ROLE, which also removes their
//   memberships, privileges they hold are revoked in the harness's own
//   databases (templates under the container lock); a role with privileges
//   anywhere else, or owning objects, is kept with a note. Template builds also
//   strip grants to scratch roles that some migrations copy to every
//   privileged role, so templates never carry them (scrubScratchRoleGrants).
//   Each process's first acquisition also removes the memberships of
//   unconnected scratch roles whose owner provably died
//   (detachDeadScratchRoles), so a leftover member of opengeni_app cannot
//   block role provisioning while it waits for the reaper.
// - `shouldStop` is checked before every drop; a pass that stops early, or
//   reaches `maxDrops`, `maxTemplateDrops` or its deadline, reports
//   `complete: false`, and the next pass carries on.
// Every failure is reported in the result and never thrown.
// ---------------------------------------------------------------------------

export const DB_OWNER_COMMENT_PREFIX = "opengeni-test-db:v1 ";

export const DB_RETAINED_COMMENT = "opengeni-test-db:retained";

export const TEMPLATE_COMMENT_PREFIX = "opengeni-test-template:v1 ";

export type ProcessIdentity = {
  host: string;
  /** Linux boot id; "" where unavailable. */
  boot: string;
  /** Linux pid namespace (`pid:[inode]`); "" where unavailable. */
  pidns: string;
};

export type DatabaseOwner = ProcessIdentity & {
  pid: number;
  /** Process start time in clock ticks since boot (Linux); "" where unavailable. */
  start: string;
};

function readTrimmed(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** The machine-and-namespace identity a pid is meaningful in. */
export function currentProcessIdentity(): ProcessIdentity {
  let pidns = "";
  try {
    pidns = readlinkSync("/proc/self/ns/pid");
  } catch {
    // not Linux
  }
  // Test-only: a scoped run looks like another machine to every other
  // reaper, so only the scoped reaper can ever judge its owners dead.
  const scope = process.env.OPENGENI_TEST_PG_REAP_SCOPE?.trim();
  return {
    host: scope ? `${hostname()}#${scope}` : hostname(),
    boot: readTrimmed("/proc/sys/kernel/random/boot_id"),
    pidns,
  };
}

/** Start time of `pid` (field 22 of /proc/<pid>/stat), "" if unknown. */
export function processStartTime(pid: number): string {
  const stat = readTrimmed(`/proc/${pid}/stat`);
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return fields[19] ?? "";
}

export function currentDatabaseOwner(): DatabaseOwner {
  return {
    ...currentProcessIdentity(),
    pid: process.pid,
    start: processStartTime(process.pid),
  };
}

export function databaseOwnerComment(owner: DatabaseOwner = currentDatabaseOwner()): string {
  return `${DB_OWNER_COMMENT_PREFIX}${JSON.stringify(owner)}`;
}

export function parseDatabaseOwnerComment(comment: string | null): DatabaseOwner | null {
  if (!comment?.startsWith(DB_OWNER_COMMENT_PREFIX)) return null;
  try {
    const value = JSON.parse(comment.slice(DB_OWNER_COMMENT_PREFIX.length)) as Partial<
      Record<keyof DatabaseOwner, unknown>
    >;
    if (
      typeof value.host !== "string" ||
      typeof value.boot !== "string" ||
      typeof value.pidns !== "string" ||
      typeof value.start !== "string" ||
      typeof value.pid !== "number" ||
      !Number.isSafeInteger(value.pid) ||
      value.pid <= 0
    ) {
      return null;
    }
    return {
      host: value.host,
      boot: value.boot,
      pidns: value.pidns,
      pid: value.pid,
      start: value.start,
    };
  } catch {
    return null;
  }
}

export type OwnerStatus = "alive" | "dead" | "unknown";

/**
 * "dead" only when the owner provably ran in this exact host, boot and pid
 * namespace and its pid is gone or now belongs to a different process.
 * With `sameMachine` (the server is the loopback Docker fixture, which only
 * this machine's processes can reach), an owner on this host from an earlier
 * boot is dead too: no process survives a reboot.
 * Anything we cannot see from here is "unknown", never "dead".
 */
export function ownerStatus(
  owner: DatabaseOwner,
  here: ProcessIdentity = currentProcessIdentity(),
  probe: { alive: (pid: number) => boolean; startTime: (pid: number) => string } = {
    alive: processIsAlive,
    startTime: processStartTime,
  },
  options: { sameMachine?: boolean } = {},
): OwnerStatus {
  if (
    options.sameMachine === true &&
    owner.host === here.host &&
    owner.boot !== "" &&
    here.boot !== "" &&
    owner.boot !== here.boot
  ) {
    return "dead";
  }
  if (owner.host !== here.host || owner.boot !== here.boot || owner.pidns !== here.pidns) {
    return "unknown";
  }
  if (!probe.alive(owner.pid)) return "dead";
  if (owner.start !== "") {
    const start = probe.startTime(owner.pid);
    // A readable, different start time means the pid was reused.
    if (start !== "" && start !== owner.start) return "dead";
  }
  return "alive";
}

/**
 * `by: "harness"` when an acquisition cloned the template; `"reaper"` when the
 * reaper first saw a template that an older checkout built and never stamps.
 */
export type TemplateStamp = { lastUsedAt: number; by: "harness" | "reaper" };

export function templateStampComment(now: number, by: TemplateStamp["by"] = "harness"): string {
  return `${TEMPLATE_COMMENT_PREFIX}${JSON.stringify({ lastUsedAt: now, by })}`;
}

export function parseTemplateStamp(comment: string | null): TemplateStamp | null {
  if (!comment?.startsWith(TEMPLATE_COMMENT_PREFIX)) return null;
  try {
    const value = JSON.parse(comment.slice(TEMPLATE_COMMENT_PREFIX.length)) as {
      lastUsedAt?: unknown;
      by?: unknown;
    };
    return typeof value.lastUsedAt === "number" && Number.isFinite(value.lastUsedAt)
      ? { lastUsedAt: value.lastUsedAt, by: value.by === "harness" ? "harness" : "reaper" }
      : null;
  } catch {
    return null;
  }
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** `og_<label up to 24>_<12 hex>`, the harness's per-test naming scheme. */
export function isPerTestDatabaseName(
  name: string,
  scopePrefix = "og_",
  templatePrefix = "og_test_template_",
): boolean {
  if (!scopePrefix.startsWith("og_") || !name.startsWith(scopePrefix)) return false;
  if (name.startsWith(templatePrefix)) return false;
  return /^og_[a-z0-9_]{0,24}_[0-9a-f]{12}$/u.test(name);
}
