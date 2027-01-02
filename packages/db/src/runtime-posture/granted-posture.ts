import { SITE_CANCELLATION_PREDICATE } from "./authority-routines";
import { runtimeRequiresPrivateRoutineExecute } from "./routine-privileges";
import { RUNTIME_TABLE_PRIVILEGES, RUNTIME_UPDATE_COLUMNS } from "./tables";
import {
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINE_SET,
} from "./target-schema-routines";
import type { RuntimeDatabasePosture, RuntimeDatabasePostureOptions } from "./types";

/** The private tables the runtime reads or writes directly. */
const PRIVATE_TABLE_PRIVILEGES: Readonly<Record<string, readonly string[]>> = {
  credit_promotion_policy_revisions: ["SELECT"],
  slack_file_upload_operations: ["SELECT", "INSERT", "UPDATE"],
  subscription_plan_catalog_revisions: ["SELECT"],
};

function exactTableGrants(privileges: readonly string[]) {
  return {
    select: privileges.includes("SELECT"),
    insert: privileges.includes("INSERT"),
    update: privileges.includes("UPDATE"),
    delete: privileges.includes("DELETE"),
    truncate: false,
    references: false,
    trigger: false,
    extraPrivileges: [],
    columnPrivileges: [],
  };
}

/**
 * The posture with the runtime role holding exactly the grants the contract
 * wants: none missing and none extra. Contract findings that still stand are
 * about the objects, not about permissions.
 */
export function withExactRuntimeGrants(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): RuntimeDatabasePosture {
  const tablePrivileges = options.tablePrivileges ?? RUNTIME_TABLE_PRIVILEGES;
  const publicRoutines = new Set([
    ...RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINE_SET,
    SITE_CANCELLATION_PREDICATE,
  ]);
  const targetRoutines = new Set([
    ...(options.targetSchemaCapabilityRoutines ?? RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES),
    ...publicRoutines,
  ]);
  return {
    ...posture,
    identity: { ...posture.identity, canConnectDatabase: true, canCreateInDatabase: false },
    schemas: posture.schemas.map((schema) => ({ ...schema, usage: true, create: false })),
    tables: posture.tables.map((table) => {
      const grants = exactTableGrants(tablePrivileges[table.name] ?? []);
      const columns = grants.update ? RUNTIME_UPDATE_COLUMNS[table.name] : undefined;
      return {
        ...table,
        ...grants,
        update: grants.update && !columns,
        updateColumns: columns && [...columns].sort(),
      };
    }),
    privateTables: posture.privateTables.map((table) => ({
      ...table,
      ...exactTableGrants(PRIVATE_TABLE_PRIVILEGES[table.name] ?? []),
    })),
    targetRoutines: posture.targetRoutines.map((routine) => ({
      ...routine,
      execute: targetRoutines.has(routine.name),
      publicExecute: publicRoutines.has(routine.name),
    })),
    privateRoutines: posture.privateRoutines.map((routine) => ({
      ...routine,
      execute: runtimeRequiresPrivateRoutineExecute(routine),
      publicExecute: false,
    })),
    ...(posture.subscriptionOwnerRoutines && {
      subscriptionOwnerRoutines: posture.subscriptionOwnerRoutines.map((routine) => ({
        ...routine,
        execute: false,
        publicExecute: false,
      })),
    }),
  };
}
