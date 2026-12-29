import { evaluateRuntimeDatabaseContract } from "./contract";
import { sorted } from "./inspection";
import { runtimeRequiresPrivateRoutineExecute } from "./routine-privileges";
import { RUNTIME_TABLE_PRIVILEGES, RUNTIME_UPDATE_COLUMNS } from "./tables";
import { RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES } from "./target-schema-routines";
import type {
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimeRoutinePosture,
} from "./types";

function countFindings(findings: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const finding of findings) counts.set(finding, (counts.get(finding) ?? 0) + 1);
  return counts;
}

/**
 * Splits a posture's contract findings by what remains in `granted`, the same
 * posture with some missing grants present. A grant that raises a finding the
 * actual catalog does not have means the missing grant was hiding a problem,
 * so then every finding remains.
 */
export function separateFindingsByGrants(
  findings: readonly string[],
  granted: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): { remaining: string[]; resolved: string[] } {
  const strict = countFindings(findings);
  const counts = countFindings(evaluateRuntimeDatabaseContract(granted, options));
  for (const [finding, count] of counts) {
    if (count > (strict.get(finding) ?? 0)) return { remaining: [...findings], resolved: [] };
  }
  const remaining: string[] = [];
  const resolved: string[] = [];
  for (const finding of findings) {
    const count = counts.get(finding) ?? 0;
    if (count > 0) {
      remaining.push(finding);
      counts.set(finding, count - 1);
    } else {
      resolved.push(finding);
    }
  }
  return { remaining, resolved };
}

/**
 * The posture with every EXECUTE grant the contract requires of the runtime
 * role present: declared private routines it must execute, and the
 * target-schema capabilities. Nothing else changes. Returns null when no such
 * grant is missing.
 */
export function withRequiredRuntimeExecuteGranted(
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

type DmlFlags = { select: boolean; insert: boolean; update: boolean; delete: boolean };

function withDml<T extends DmlFlags>(table: T, privileges: readonly string[]): T {
  return {
    ...table,
    select: table.select || privileges.includes("SELECT"),
    insert: table.insert || privileges.includes("INSERT"),
    update: table.update || privileges.includes("UPDATE"),
    delete: table.delete || privileges.includes("DELETE"),
  };
}

/** The private tables the runtime reads or writes directly. */
const REQUIRED_PRIVATE_TABLE_PRIVILEGES: Readonly<Record<string, readonly string[]>> = {
  credit_promotion_policy_revisions: ["SELECT"],
  slack_file_upload_operations: ["SELECT", "INSERT", "UPDATE"],
  subscription_plan_catalog_revisions: ["SELECT"],
};

/**
 * The posture with every grant the contract requires of the runtime role
 * present, so findings that still stand are not about a missing grant.
 */
export function withRequiredRuntimeGrants(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): RuntimeDatabasePosture {
  const executable = withRequiredRuntimeExecuteGranted(posture, options) ?? posture;
  const required = options.tablePrivileges ?? RUNTIME_TABLE_PRIVILEGES;
  return {
    ...executable,
    identity: { ...executable.identity, canConnectDatabase: true },
    schemas: executable.schemas.map((schema) => ({ ...schema, usage: true })),
    tables: executable.tables.map((table) => {
      const privileges = required[table.name] ?? [];
      const columns = privileges.includes("UPDATE")
        ? RUNTIME_UPDATE_COLUMNS[table.name]
        : undefined;
      if (!columns) return withDml(table, privileges);
      return {
        ...withDml(
          table,
          privileges.filter((privilege) => privilege !== "UPDATE"),
        ),
        updateColumns: sorted([...new Set([...(table.updateColumns ?? []), ...columns])]),
      };
    }),
    privateTables: executable.privateTables.map((table) =>
      withDml(table, REQUIRED_PRIVATE_TABLE_PRIVILEGES[table.name] ?? []),
    ),
  };
}
