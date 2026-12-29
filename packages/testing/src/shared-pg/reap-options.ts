import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ProcessIdentity } from "./ownership";

type Observation = { oid: string; sessions: string; since: number };

export type ObservationState = {
  databases: Record<string, Observation>;
  /** Scratch login roles; `sessions` is unused ("0"). */
  roles: Record<string, Observation>;
};

export async function readObservations(path: string): Promise<ObservationState> {
  const valid = (entries: unknown): Record<string, Observation> => {
    const kept: Record<string, Observation> = {};
    if (!entries || typeof entries !== "object") return kept;
    for (const [name, entry] of Object.entries(entries as Record<string, Partial<Observation>>)) {
      if (
        entry &&
        typeof entry.oid === "string" &&
        typeof entry.sessions === "string" &&
        typeof entry.since === "number"
      ) {
        kept[name] = entry as Observation;
      }
    }
    return kept;
  };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ObservationState>;
    return { databases: valid(parsed.databases), roles: valid(parsed.roles) };
  } catch {
    // missing or unreadable: start over (only delays legacy reaping)
  }
  return { databases: {}, roles: {} };
}

export async function writeObservations(path: string, state: ObservationState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), "utf8");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export type ReapOptions = {
  /** Superuser maintenance URL of the shared cluster. */
  adminUrl: string;
  /** Where idle observations of unowned databases persist between passes. */
  observationsPath: string;
  /** Only databases whose names start with this (and match the scheme). */
  scopePrefix?: string;
  templatePrefix?: string;
  /**
   * Scratch roles considered: `<rolePrefix><32 hex>`. Defaults to
   * `<scopePrefix>bypass_` when `scopePrefix` is set, else the global
   * SCRATCH_ROLE_PATTERN.
   */
  rolePrefix?: string;
  /** Idle window for scratch roles without an owner record. */
  unownedRoleIdleWindowMs?: number;
  /** Templates never pruned (this checkout's). */
  protectedTemplates?: readonly string[];
  /** Run template pruning under the harness's container lock. */
  withTemplateLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Prune stale templates. Off unless `true` (the harness sets it from templatePruningEnabled). */
  pruneTemplates?: boolean;
  /**
   * The server is reachable only from this machine (the loopback Docker
   * fixture), so owners recorded on this host before its last reboot are dead.
   */
  sameMachineServer?: boolean;
  /** Checked before every drop: once true, the pass stops and reports itself incomplete. */
  shouldStop?: () => boolean;
  /** Classify and report without dropping or stamping anything. */
  dryRun?: boolean;
  idleWindowMs?: number;
  templateRetentionMs?: number;
  /**
   * Idle time after which a template goes when only the reaper has stamped it
   * (built by a checkout that predates stamping and so never stamps it).
   */
  templateReaperStampRetentionMs?: number;
  /** Template drops per pass; each holds the container lock briefly. */
  maxTemplateDrops?: number;
  /** Idle window for owner records this reaper cannot verify. */
  foreignIdleWindowMs?: number;
  /** How many most recently used templates may idle up to the retention. */
  templateKeep?: number;
  /** Idle time after which a template outside the most recent `templateKeep` goes. */
  templateMinIdleMs?: number;
  maxDrops?: number;
  deadlineMs?: number;
  now?: () => number;
  here?: ProcessIdentity;
  probe?: { alive: (pid: number) => boolean; startTime: (pid: number) => string };
};

export type ReapResult = {
  /** Dropped (or, in a dry run, would drop). */
  dropped: string[];
  kept: number;
  templatesDropped: string[];
  /** Scratch test roles dropped (or, in a dry run, would drop). */
  rolesDropped: string[];
  errors: string[];
  /**
   * False when the pass left work for a later one: it was asked to stop, or
   * reached `maxDrops`, `maxTemplateDrops` or its deadline.
   */
  complete: boolean;
};

export const DEFAULT_IDLE_WINDOW_MS = 15 * 60_000;

export const DEFAULT_TEMPLATE_RETENTION_MS = 7 * 24 * 60 * 60_000;

export const DEFAULT_TEMPLATE_KEEP = 10;

export const DEFAULT_TEMPLATE_REAPER_STAMP_RETENTION_MS = 2 * 24 * 60 * 60_000;

export const DEFAULT_MAX_TEMPLATE_DROPS = 5;

export const DEFAULT_FOREIGN_IDLE_WINDOW_MS = 6 * 60 * 60_000;

export const DEFAULT_TEMPLATE_MIN_IDLE_MS = 6 * 60 * 60_000;

export const DEFAULT_UNOWNED_ROLE_IDLE_WINDOW_MS = 60 * 60_000;

export type DatabaseRow = {
  oid: string;
  datname: string;
  datistemplate: boolean;
  comment: string | null;
  connections: number;
  /** Client sessions ever opened (autovacuum workers do not count). */
  sessions: string;
};

export function short(error: unknown): string {
  const message = String((error as { message?: unknown })?.message ?? error);
  return message.split("\n")[0]!.slice(0, 200);
}
