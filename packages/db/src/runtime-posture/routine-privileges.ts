import legacyRoutines from "../runtime-posture-legacy-routines.json";
import { OWNER_INTERNAL_PRIVATE_ROUTINES, SITE_CANCELLATION_PREDICATE } from "./authority-routines";
import { DECLARED_PRIVATE_ROUTINES, DEFERRED_PRIVATE_ROUTINE_NAMES } from "./declarations";
import { RUNTIME_DEFINER_ROUTINE_TABLES } from "./runtime-routines";
import { RETIRED_PRIVATE_ROUTINES, RETIRED_ROUTINE_ENTRIES } from "./subscription-objects";
import {
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
  RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES,
} from "./target-schema-routines";
import type { RuntimePrivateTablePosture, RuntimeRoutinePosture } from "./types";

/**
 * Whether this binary requires runtime EXECUTE on a private routine: every
 * declared one except owner-internal, retired and deferred routines, and
 * trigger functions. A trigger fires its function whatever the writing role
 * holds; EXECUTE would only let the runtime role attach it to a table of its
 * own (1968 and 1989 revoke it, and {@link ownerTriggerExecuteViolations}
 * rejects it). A retired routine still present is reported once, as retired
 * (it is never granted again, so its missing EXECUTE is not a second finding).
 */
export function runtimeRequiresPrivateRoutineExecute({
  name,
  triggerCallable,
}: Pick<RuntimeRoutinePosture, "name" | "triggerCallable">): boolean {
  return (
    triggerCallable !== true &&
    DECLARED_PRIVATE_ROUTINES.has(name) &&
    !OWNER_INTERNAL_PRIVATE_ROUTINES.has(name) &&
    !RETIRED_PRIVATE_ROUTINES.has(name) &&
    !DEFERRED_PRIVATE_ROUTINE_NAMES.has(name)
  );
}

export const DECLARED_TARGET_ROUTINES = new Set<string>([
  ...legacyRoutines.target,
  ...RETIRED_ROUTINE_ENTRIES.filter(({ schema }) => schema === "target").map(
    ({ signature }) => signature,
  ),
  ...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  ...RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
  ...RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES,
  ...RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES,
  SITE_CANCELLATION_PREDICATE,
]);

export function securelyShapedUnknownTable(
  table: Pick<
    RuntimePrivateTablePosture,
    "owner" | "rlsEnabled" | "rlsForced" | "rlsActive" | "policyCount" | "hasInheritance"
  >,
  runtimeRole: string,
): boolean {
  return (
    table.owner !== runtimeRole &&
    table.rlsEnabled === true &&
    table.rlsForced === true &&
    table.rlsActive === true &&
    (table.policyCount ?? 0) >= 1 &&
    // Queries through a parent use the parent's ACL/RLS, not the child's.
    // Conservatively require a standalone relation, including across schemas.
    table.hasInheritance === false
  );
}

/**
 * `declared`: the runtime access contract has a row granting EXECUTE, and the
 * routine passes {@link declaredDefinerIsSafe}.
 */
export function unknownRoutineViolations(
  routine: RuntimeRoutinePosture,
  schema: string,
  runtimeRole: string,
  declared: boolean,
): string[] {
  const violations: string[] = [];
  if (routine.owner === runtimeRole) {
    violations.push(`runtime role owns unknown routine ${schema}.${routine.name}`);
  }
  // SECURITY INVOKER cannot elevate the runtime's identity. Revoked EXECUTE
  // alone does not make a definer inert: triggers do not check EXECUTE when
  // firing. Reject trigger/event-trigger return types and pg_trigger bindings,
  // including absent metadata, even if both runtime and PUBLIC ACLs are revoked.
  // Aggregates and other catalog dependents can invoke their support functions
  // without checking those functions' EXECUTE grants. An unknown definer is
  // eligible only when no catalog object depends on it. Do not enumerate each
  // indirect invocation mechanism or infer its caller ACL.
  // A callable unknown definer is NOT proven
  // safe by FORCE RLS, a trusted owner or a fixed search_path: its body could
  // disable owner RLS or expose a capability. Require an explicit contract for
  // it: this binary's own, or the row its migration declared. Treat missing
  // PUBLIC metadata as unknown, not revoked.
  if (
    routine.securityDefiner &&
    !declared &&
    (routine.execute ||
      routine.publicExecute !== false ||
      routine.triggerCallable !== false ||
      routine.hasDependents !== false)
  ) {
    violations.push(`unknown routine ${schema}.${routine.name} exposes SECURITY DEFINER execution`);
  }
  return violations;
}

/**
 * The catalog-only path that maintenance probes, due checks, capability
 * predicates and their helpers pin, with pg_temp last so a caller's temporary
 * table, view or type can never stand in for a name they resolve. 1931 moved
 * the last routines that pinned exactly `pg_catalog` to this path, and
 * readiness from the release that shipped 1866 accepts it, so plain
 * `pg_catalog` is no longer accepted.
 */
const CATALOG_SEARCH_PATH = "search_path=pg_catalog, pg_temp";

export function pinsCatalogSearchPath(
  configuration: readonly string[] | null | undefined,
): boolean {
  return configuration?.includes(CATALOG_SEARCH_PATH) ?? false;
}

function pinnedSearchPath(configuration: readonly string[] | null | undefined): string[] {
  const searchPath = configuration
    ?.find((value) => value.startsWith("search_path="))
    ?.slice("search_path=".length);
  return (searchPath ?? "")
    .split(",")
    .map((entry) => entry.trim().replaceAll('"', ""))
    .filter((entry) => entry.length > 0);
}

/** Whether a routine pins a search_path of trusted schemas only, with `pg_temp` at most last. */
function pinsTrustedSearchPath(
  configuration: readonly string[] | null | undefined,
  targetSchema: string,
): boolean {
  const entries = pinnedSearchPath(configuration);
  const allowed = new Set(["$user", targetSchema, "opengeni_private", "public", "pg_catalog"]);
  return (
    entries.length > 0 &&
    entries[0] !== "pg_temp" &&
    entries.every(
      (entry, index) => allowed.has(entry) || (entry === "pg_temp" && index === entries.length - 1),
    )
  );
}

/**
 * The checks of {@link runtimeDefinerRoutineViolations} for a definer newer
 * than this binary, whose tables it cannot name: `owner` is the owner of the
 * runtime access contract, which is the owner of `sessions`. Its path must also
 * end with `pg_temp`: left out, PostgreSQL looks there first, and a temporary
 * table the runtime creates would stand in for one the routine reads.
 */
export function declaredDefinerIsSafe(
  routine: RuntimeRoutinePosture,
  owner: string | undefined,
  targetSchema: string,
): boolean {
  return (
    routine.securityDefiner &&
    routine.publicExecute === false &&
    routine.triggerCallable === false &&
    routine.hasDependents === false &&
    owner !== undefined &&
    routine.owner === owner &&
    pinsTrustedSearchPath(routine.configuration, targetSchema) &&
    pinnedSearchPath(routine.configuration).at(-1) === "pg_temp"
  );
}

/**
 * Own checks for a runtime definer: owned by its tables' owner, never PUBLIC,
 * not reachable from triggers or other catalog objects, and a pinned
 * search_path (0929, 0930 and 0932 pin the migration's own path with
 * `SET search_path FROM CURRENT`) naming only the target schema,
 * `opengeni_private`, `public`, `pg_catalog` or `$user`, with `pg_temp` allowed
 * only last. Runtime EXECUTE is checked with the other declared routines.
 */
export function runtimeDefinerRoutineViolations(
  routine: RuntimeRoutinePosture,
  tableByName: ReadonlyMap<string, { owner: string }>,
  targetSchema: string,
): string[] {
  const violations: string[] = [];
  const label = `runtime definer ${routine.name}`;
  if (!routine.securityDefiner) violations.push(`${label} is not SECURITY DEFINER`);
  if (routine.publicExecute !== false) violations.push(`PUBLIC can execute ${label}`);
  if (routine.triggerCallable !== false) violations.push(`${label} is trigger-callable`);
  if (routine.hasDependents !== false) violations.push(`${label} has catalog dependents`);
  const tables: readonly string[] =
    RUNTIME_DEFINER_ROUTINE_TABLES[routine.name as keyof typeof RUNTIME_DEFINER_ROUTINE_TABLES] ??
    [];
  const owners = tables.map((name) => tableByName.get(name)?.owner);
  if (owners.length === 0 || owners.some((owner) => owner !== routine.owner)) {
    violations.push(`${label} owner ${routine.owner} does not match its tables' owner`);
  }
  if (!pinsTrustedSearchPath(routine.configuration, targetSchema)) {
    violations.push(`${label} has no pinned search_path`);
  }
  return violations;
}
