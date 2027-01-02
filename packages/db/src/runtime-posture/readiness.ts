import { sql } from "drizzle-orm";
import type { Database } from "../database";
import {
  evaluateRuntimeDatabaseContract,
  evaluateRuntimeDatabasePosture,
  ownerTriggerExecuteViolations,
} from "./contract";
import {
  type RuntimeDatabaseCatalogPostureCache,
  RuntimeDatabasePostureError,
  createRuntimeDatabaseCatalogPostureCache,
  inspectRuntimeDatabasePosture,
  sorted,
} from "./inspection";
import { runtimeRequiresPrivateRoutineExecute } from "./routine-privileges";
import { RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES } from "./target-schema-routines";
import type {
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimePermissionDrift,
  RuntimeRoutinePosture,
} from "./types";

export async function assertRuntimeDatabasePosture(
  db: Database,
  options: RuntimeDatabasePostureOptions,
): Promise<RuntimeDatabasePosture> {
  const posture = await inspectRuntimeDatabasePosture(db, options);
  const violations = evaluateRuntimeDatabasePosture(posture, options);
  if (violations.length > 0) {
    throw new RuntimeDatabasePostureError(violations);
  }
  return posture;
}

/**
 * Findings of {@link evaluateRuntimeDatabasePosture}, split by what they mean
 * for a running process. Together they are exactly the strict findings, plus
 * the missing permissions the strict contract doesn't require
 * ({@link RuntimePermissionDrift}), which are always degraded.
 *
 * - `fatal`: unsafe or unknowable posture (excess or PUBLIC privileges, wrong
 *   owner, search_path or RLS, forbidden roles or memberships, missing CONNECT
 *   or schema USAGE, missing or ambiguous objects, failed shape checks).
 * - `degraded`: findings caused only by the runtime role lacking an EXECUTE
 *   grant that this binary's contract requires. Only the features behind those
 *   routines fail (PostgreSQL refuses the call); nothing is exposed. Also the
 *   runtime role or PUBLIC holding EXECUTE on an owner trigger function
 *   ({@link ownerTriggerExecuteViolations}), which lends no owner rights.
 */
export type RuntimeDatabasePostureFindings = {
  fatal: string[];
  degraded: string[];
};

function countFindings(findings: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const finding of findings) counts.set(finding, (counts.get(finding) ?? 0) + 1);
  return counts;
}

/**
 * The posture with every EXECUTE grant the contract requires of the runtime
 * role present: declared private routines it must execute, and the
 * target-schema capabilities. Nothing else changes. Returns null when no such
 * grant is missing.
 */
function withRequiredRuntimeExecuteGranted(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): RuntimeDatabasePosture | null {
  const targetCapabilities = new Set<string>(
    options.targetSchemaCapabilityRoutines ?? RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  );
  let changed = false;
  const grant = <T extends RuntimeRoutinePosture>(routine: T, required: boolean): T => {
    if (routine.execute || !required) return routine;
    changed = true;
    return { ...routine, execute: true };
  };
  const granted = {
    ...posture,
    privateRoutines: posture.privateRoutines.map((routine) =>
      grant(routine, runtimeRequiresPrivateRoutineExecute(routine)),
    ),
    targetRoutines: posture.targetRoutines.map((routine) =>
      grant(routine, targetCapabilities.has(routine.name)),
    ),
  };
  return changed ? granted : null;
}

/**
 * Classifies the strict findings for runtime startup and readiness. A finding
 * is degraded only when granting the missing contract-required EXECUTE grants
 * removes it and raises no finding the actual catalog does not already have
 * (a grant that would expose another problem means the missing grant was
 * hiding it, so everything stays fatal). This holds for every check, present
 * and future, without tagging individual messages. Owner trigger EXECUTE
 * findings are always degraded ({@link ownerTriggerExecuteViolations}).
 *
 * Release and CI gates (the posture CLI, the compatibility workflow, the
 * previous-binary checks) keep using {@link evaluateRuntimeDatabasePosture},
 * where every finding fails.
 */
export function classifyRuntimeDatabasePosture(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): RuntimeDatabasePostureFindings {
  // Findings that are never fatal, whatever else is wrong.
  const alwaysDegraded = [
    ...ownerTriggerExecuteViolations(posture, options),
    ...(posture.permissionDrift?.missing ?? []),
  ];
  const findings = evaluateRuntimeDatabaseContract(posture, options);
  if (findings.length === 0) return { fatal: [], degraded: alwaysDegraded };
  const granted = withRequiredRuntimeExecuteGranted(posture, options);
  if (!granted) return { fatal: findings, degraded: alwaysDegraded };
  const strict = countFindings(findings);
  const remaining = countFindings(evaluateRuntimeDatabaseContract(granted, options));
  for (const [finding, count] of remaining) {
    if (count > (strict.get(finding) ?? 0)) return { fatal: findings, degraded: alwaysDegraded };
  }
  const fatal: string[] = [];
  const degraded: string[] = [];
  for (const finding of findings) {
    const count = remaining.get(finding) ?? 0;
    if (count > 0) {
      fatal.push(finding);
      remaining.set(finding, count - 1);
    } else {
      degraded.push(finding);
    }
  }
  return { fatal, degraded: [...degraded, ...alwaysDegraded] };
}

/**
 * Receives the degraded findings of every runtime readiness inspection (empty
 * when none), the fatal findings that keep the process unready, and the
 * permissions beyond what this release needs, which affect nothing (absent
 * when the inspection doesn't look for them). `unread` says which of those
 * reports are incomplete because the database refused a lookup.
 */
export type RuntimeDatabaseDegradedListener = (
  degraded: readonly string[],
  fatal?: readonly string[],
  unexpected?: readonly string[],
  unread?: RuntimePermissionDrift["unread"],
) => void;

/**
 * The startup and readiness form of {@link assertRuntimeDatabasePosture}: it
 * throws {@link RuntimeDatabasePostureError} with the fatal findings only.
 * Both kinds go to `onDegraded` for reporting, with any unexpected
 * permissions; degraded findings (a missing permission) do not make the
 * process unready: one withheld or revoked grant must not take every pod out
 * of service for one feature.
 */
export async function assertRuntimeDatabaseReadiness(
  db: Database,
  options: RuntimeDatabasePostureOptions,
  onDegraded?: RuntimeDatabaseDegradedListener,
  catalogCache?: RuntimeDatabaseCatalogPostureCache,
): Promise<{ posture: RuntimeDatabasePosture; degraded: string[] }> {
  const posture = await inspectRuntimeDatabasePosture(db, options, catalogCache);
  const { fatal, degraded } = classifyRuntimeDatabasePosture(posture, options);
  try {
    const drift = posture.permissionDrift;
    onDegraded?.(degraded, fatal, drift?.unexpected, drift?.unread);
  } catch {
    // Reporting is best effort; it never decides readiness.
  }
  if (fatal.length > 0) {
    throw new RuntimeDatabasePostureError(fatal);
  }
  return { posture, degraded };
}

export type RuntimeDatabaseDegradedObserver = {
  warn(message: string, attributes: Record<string, string | number | boolean>): void;
  info(message: string, attributes: Record<string, string | number | boolean>): void;
  setGauge(input: { name: string; help?: string; value: number }): void;
};

/**
 * Degraded findings of the latest completed posture inspection in this
 * process. An inspection that throws (database unreachable, a fatal finding
 * still reports first) leaves the previous value.
 */
export const RUNTIME_DATABASE_DEGRADED_GAUGE = "opengeni_runtime_database_degraded_findings";

/**
 * Permissions the runtime role holds beyond this release's needs, from the
 * latest completed inspection; -1 when it found none but couldn't read them all.
 * Not alerted: during a rolling upgrade the older servers see what the newer
 * release added.
 */
export const RUNTIME_DATABASE_UNEXPECTED_PERMISSIONS_GAUGE =
  "opengeni_runtime_database_unexpected_permissions";

/** At most this many findings are named in one log line; the count is exact. */
export const RUNTIME_DATABASE_DEGRADED_LOG_FINDINGS = 20;

/** The named findings are cut to this many characters in one log line. */
export const RUNTIME_DATABASE_FINDINGS_LOG_CHARACTERS = 4_000;

/** A persisting degraded or fatal posture is logged again at most this often. */
export const RUNTIME_DATABASE_DEGRADED_LOG_INTERVAL_MS = 10 * 60_000;

/**
 * Findings as one bounded log attribute. They are code-authored text around
 * schema object and role names. The log boundary (observability
 * `databasePostureFindings`) accepts only this character set, so anything else
 * an unusual role name holds is replaced here instead of losing the line.
 */
function loggedFindings(findings: readonly string[]): string {
  const named = findings.slice(0, RUNTIME_DATABASE_DEGRADED_LOG_FINDINGS);
  const text = named.join("; ").replace(/[^A-Za-z0-9 _$.,:;=()'"[\]/-]/g, "?");
  const omitted = findings.length - named.length;
  return (
    (text.length > RUNTIME_DATABASE_FINDINGS_LOG_CHARACTERS
      ? `${text.slice(0, RUNTIME_DATABASE_FINDINGS_LOG_CHARACTERS)}...`
      : text) + (omitted > 0 ? `; and ${omitted} more` : "")
  );
}

/**
 * Reports runtime posture: the gauge holds the number of degraded findings of
 * the latest completed inspection; a structured warning names the degraded
 * findings, and another the fatal ones, when they change, and again at most
 * every {@link RUNTIME_DATABASE_DEGRADED_LOG_INTERVAL_MS} while they persist;
 * an info line records recovery. Unexpected permissions get a gauge and a
 * warning of their own in the same way, and so do permissions that couldn't be
 * checked. Use one reporter per process for startup and readiness, so a pod
 * logs a degraded posture once, not once per path.
 */
export function reportRuntimeDatabaseDegraded(
  observability: RuntimeDatabaseDegradedObserver,
  source: string,
  options: { logIntervalMs?: number; now?: () => number } = {},
): RuntimeDatabaseDegradedListener {
  const interval = options.logIntervalMs ?? RUNTIME_DATABASE_DEGRADED_LOG_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const reporter = (foundMessage: string, recoveredMessage: string) => {
    let last = "";
    let lastCount = 0;
    let loggedAt = 0;
    return (findings: readonly string[]) => {
      const current = sorted(findings).join("; ");
      const changed = current !== last;
      const previousFindingCount = lastCount;
      last = current;
      lastCount = findings.length;
      if (!changed && (findings.length === 0 || now() - loggedAt < interval)) return;
      loggedAt = now();
      try {
        if (findings.length === 0) {
          observability.info(recoveredMessage, { source, previousFindingCount });
        } else {
          observability.warn(foundMessage, {
            source,
            findingCount: findings.length,
            databasePostureFindings: loggedFindings(findings),
          });
        }
      } catch {
        // Logging is best effort.
      }
    };
  };
  const reportDegraded = reporter(
    "Runtime database posture is degraded: features that need these grants will fail; readiness is unaffected",
    "Runtime database posture is no longer degraded",
  );
  const reportFatal = reporter(
    "Runtime database schema or roles do not match this version: the process stays unready",
    "Runtime database schema and roles match this version again",
  );
  const reportUnexpected = reporter(
    "Runtime database role holds more permissions than this version needs: nothing fails; expected on older servers during an upgrade, otherwise run the newest release's upgrade job and revoke by hand what it leaves",
    "Runtime database role no longer holds any of the unexpected permissions this version checks",
  );
  const reportUnread = reporter(
    "Some permissions of the runtime database role could not be checked: readiness is unaffected",
    "All checked permissions of the runtime database role can be read again",
  );
  const setGauge = (input: { name: string; help: string; value: number }) => {
    try {
      observability.setGauge(input);
    } catch {
      // Metrics are best effort.
    }
  };
  return (degraded, fatal = [], unexpected, unread = []) => {
    const incomplete = (kind: "missing" | "unexpected") =>
      unread.some((part) => part.kind === kind);
    setGauge({
      name: RUNTIME_DATABASE_DEGRADED_GAUGE,
      help: "Runtime database posture findings that disable a feature (a missing permission) without failing readiness, from the latest completed inspection.",
      value: degraded.length,
    });
    if (unexpected) {
      setGauge({
        name: RUNTIME_DATABASE_UNEXPECTED_PERMISSIONS_GAUGE,
        help: "Permissions the runtime database role holds beyond what this version needs, from the latest completed inspection; -1 when none were found but some could not be checked. Nothing fails because of them.",
        value: unexpected.length === 0 && incomplete("unexpected") ? -1 : unexpected.length,
      });
    }
    // Fatal first: it is why the pod is unready.
    reportFatal(sorted(fatal));
    // Nothing found by an incomplete check is not a recovery.
    if (degraded.length > 0 || !incomplete("missing")) reportDegraded(sorted(degraded));
    // While unready the count stays in the gauge; the reason is in the fatal line.
    const reportable = unexpected && (unexpected.length > 0 || !incomplete("unexpected"));
    if (reportable && fatal.length === 0) {
      reportUnexpected(unexpected);
    }
    reportUnread(unread.map(({ kind, reason }) => `${kind} permissions: ${reason}`));
  };
}

/**
 * How long a passing readiness inspection stands for one process (pod).
 *
 * Freshness: a probe within this long of the start of the last passing full
 * inspection only proves the database answers (`select 1`). Any failed probe
 * (unreachable database, a fatal finding, a timeout that settles as an error)
 * clears the pass, so every following probe inspects in full until one
 * passes again: an incompatible posture is never cached, and it reports
 * unready on every probe. A posture that turns incompatible after a pass is
 * seen by the first full inspection after the pass expires, at most this long
 * plus one probe period later. That is safe because migrations run before a
 * rollout: a change a running pod sees late is additive for its release.
 * Degraded findings are reported at each full inspection.
 */
export const RUNTIME_DATABASE_READINESS_TTL_MS = 60_000;

/** Per-process readiness state: the catalog cache and the last passing inspection. */
export type RuntimeDatabaseReadinessState = {
  catalogCache: RuntimeDatabaseCatalogPostureCache;
  /** Start of the last passing full inspection; cleared by any failed probe. */
  passedAt?: number | undefined;
};

export function createRuntimeDatabaseReadinessState(): RuntimeDatabaseReadinessState {
  return { catalogCache: createRuntimeDatabaseCatalogPostureCache() };
}

export type RuntimeDatabaseReadinessCacheOptions = {
  /** Defaults to {@link RUNTIME_DATABASE_READINESS_TTL_MS}; 0 inspects every probe. */
  ttlMs?: number;
  now?: () => number;
};

/**
 * One readiness probe under {@link RUNTIME_DATABASE_READINESS_TTL_MS}'s
 * freshness rule: a full posture inspection, or within the TTL of a passing
 * one a connectivity check. Throws like {@link assertRuntimeDatabaseReadiness}.
 */
export async function checkRuntimeDatabaseReadiness(
  db: Database,
  options: RuntimeDatabasePostureOptions,
  state: RuntimeDatabaseReadinessState,
  onDegraded?: RuntimeDatabaseDegradedListener,
  cache: RuntimeDatabaseReadinessCacheOptions = {},
): Promise<"inspected" | "cached"> {
  return await runCachedRuntimeDatabaseReadiness(
    state,
    {
      connect: async () => {
        await db.execute(sql`select 1`);
      },
      inspect: async () => {
        await assertRuntimeDatabaseReadiness(db, options, onDegraded, state.catalogCache);
      },
    },
    cache,
  );
}

/** {@link checkRuntimeDatabaseReadiness}'s freshness rule over its two probes. */
export async function runCachedRuntimeDatabaseReadiness(
  state: Pick<RuntimeDatabaseReadinessState, "passedAt">,
  probes: { connect: () => Promise<void>; inspect: () => Promise<void> },
  cache: RuntimeDatabaseReadinessCacheOptions = {},
): Promise<"inspected" | "cached"> {
  const ttlMs = cache.ttlMs ?? RUNTIME_DATABASE_READINESS_TTL_MS;
  const now = cache.now ?? Date.now;
  const startedAt = now();
  const passedAt = state.passedAt;
  // Cleared first: a probe that throws (or never settles) leaves no pass.
  state.passedAt = undefined;
  if (passedAt !== undefined && startedAt >= passedAt && startedAt - passedAt < ttlMs) {
    await probes.connect();
    state.passedAt = passedAt;
    return "cached";
  }
  await probes.inspect();
  state.passedAt = startedAt;
  return "inspected";
}

export function runtimeDatabaseReadyCheck(
  db: Database,
  options: RuntimeDatabasePostureOptions,
  onDegraded?: RuntimeDatabaseDegradedListener,
  cache?: RuntimeDatabaseReadinessCacheOptions,
): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  // A passing posture stands for RUNTIME_DATABASE_READINESS_TTL_MS (see its
  // freshness rule); full inspections re-read the catalogs only when they
  // changed since the previous one.
  const state = createRuntimeDatabaseReadinessState();
  return () => {
    // The HTTP timeout cannot cancel a driver query. Concurrent probes share
    // the outstanding inspection, as the worker readiness check does, so slow
    // database answers cannot pile up one pooled connection per probe. The
    // next probe after it settles always runs a fresh inspection.
    if (inFlight) return inFlight;
    inFlight = (async () => {
      await checkRuntimeDatabaseReadiness(db, options, state, onDegraded, cache);
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}
