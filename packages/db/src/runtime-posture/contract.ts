import {
  checkArtifactLiveTickets,
  checkArtifactMaterialization,
  checkArtifactOutbox,
  checkAutomaticTitleFanout,
} from "./contract/artifact-checks";
import {
  checkConnectionBackfillCapability,
  checkDocumentMigrationCapability,
  checkPersonalDocumentCapability,
  checkPersonalResourceCapability,
  checkScheduledCapability,
  checkSiteCancellationAndModelFacts,
  checkUsageCapabilities,
} from "./contract/capability-checks";
import { contractBasis, contractContext } from "./contract/context";
import { checkPrerequisites, checkRuntimeIdentity } from "./contract/identity";
import {
  checkPrecursorRoutines,
  checkPrivateRoutineOwners,
  checkPrivateRoutines,
} from "./contract/private-routine-checks";
import {
  checkBillingSwitches,
  checkFullProtectedSet,
  checkPrivateTableDeclarations,
  checkRuntimeAccessContract,
  checkSingletonPrivateTables,
  checkTableClassification,
  checkTablePrivileges,
} from "./contract/table-checks";
import { checkTargetRoutines } from "./contract/target-routine-checks";
import type {
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimeRoutinePosture,
} from "./types";

/**
 * Pure deterministic evaluator used by startup/readiness and unit tests.
 *
 * Invariant for {@link classifyRuntimeDatabasePosture}: a missing runtime
 * EXECUTE grant may only ADD findings. Never let `execute === false` skip,
 * guard or select another check (for example `if (routine.execute) continue;`
 * ahead of owner or search_path checks, or an unsafe check nested under
 * `if (!routine.execute)`): the classifier would see that unsafe finding
 * disappear once the grant is present and report it as degraded. Use
 * `!execute` only as a direct term of the finding's own condition.
 */
export function evaluateRuntimeDatabasePosture(
  catalogPosture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): string[] {
  return [
    ...evaluateRuntimeDatabaseContract(catalogPosture, options),
    ...ownerTriggerExecuteViolations(catalogPosture, options),
    ...missingAccessViolations(catalogPosture, options),
  ];
}

/**
 * Declared rights the runtime does not hold (`missingRuntimeAccess`). Release
 * gates reject them. Running processes report them as degraded: nothing is
 * exposed, only what uses the object fails, and the objects this binary needs
 * have their own checks. One right an operator took from a table of their own
 * must not stop every process.
 */
export function missingAccessViolations(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): string[] {
  return options.rlsStrategy === "scoped" ? [] : (posture.missingRuntimeAccess ?? []);
}

const OWNER_TRIGGER_EXECUTE_FINDING = "runtime role or PUBLIC can execute owner trigger function";

/** Called only by the activity revision trigger, as the owner (1968); 1989 revokes runtime EXECUTE. */
export const ACTIVITY_REVISION_SEED_ROUTINE =
  "ensure_workspace_session_activity_revision(text, uuid, uuid)";

/**
 * Owner trigger functions the runtime role or PUBLIC can execute. A trigger
 * fires its function whatever the writing role holds, so no write needs the
 * grant; it only lets a role attach the function to a table of its own. 1968
 * and 1989 revoke it, and role provisioning keeps it revoked. The activity
 * revision seed, which only its trigger calls, is checked the same way. The owner is
 * the owner of `sessions`, whose trigger functions those migrations cover;
 * extension members are left alone, as there.
 * The other opengeni_ schemas 1989 covers are not inventoried: the runtime
 * role has no USAGE on them, so it cannot name their functions in CREATE
 * TRIGGER.
 *
 * Release gates reject these like every other finding. Running processes
 * report them as degraded ({@link classifyRuntimeDatabasePosture}): every
 * owner SECURITY DEFINER trigger function first refuses a table whose owner
 * lacks its rights (1968), so the grant lends no owner rights, and a later
 * migration that creates a trigger function holds PUBLIC's default grant
 * until role provisioning revokes it, which must not take the previous
 * release's pods out.
 */
export function ownerTriggerExecuteViolations(
  posture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): string[] {
  const owner = posture.tables.find((table) => table.name === "sessions")?.owner;
  if (owner === undefined) return [];
  const targetSchema = options.targetSchema?.trim() || "public";
  const inventories: [string, readonly RuntimeRoutinePosture[]][] = [
    ["opengeni_private", posture.privateRoutines],
  ];
  // With the data schema in opengeni_private both inventories hold its routines.
  if (targetSchema !== "opengeni_private") {
    inventories.push([targetSchema, posture.targetRoutines]);
  }
  const violations: string[] = [];
  for (const [schema, routines] of inventories) {
    for (const routine of routines) {
      if (
        routine.triggerCallable === true &&
        routine.extensionMember !== true &&
        routine.owner === owner &&
        (routine.execute || routine.publicExecute === true)
      ) {
        violations.push(`${OWNER_TRIGGER_EXECUTE_FINDING} ${schema}.${routine.name}`);
      }
    }
  }
  const seed = posture.privateRoutines.find(
    (routine) => routine.name === ACTIVITY_REVISION_SEED_ROUTINE,
  );
  if (seed !== undefined && seed.owner === owner && (seed.execute || seed.publicExecute === true)) {
    violations.push(
      `runtime role or PUBLIC can execute owner routine opengeni_private.${ACTIVITY_REVISION_SEED_ROUTINE}`,
    );
  }
  return violations;
}

export function evaluateRuntimeDatabaseContract(
  catalogPosture: RuntimeDatabasePosture,
  options: RuntimeDatabasePostureOptions,
): string[] {
  const basis = contractBasis(catalogPosture);
  checkPrerequisites(basis);
  if (options.rlsStrategy === "scoped") {
    return basis.violations;
  }

  const context = contractContext(basis, options);
  checkRuntimeIdentity(context);
  checkRuntimeAccessContract(context);
  checkPrivateTableDeclarations(context);
  checkPrecursorRoutines(context);
  checkPrivateRoutineOwners(context);
  checkTableClassification(context);
  checkTablePrivileges(context);
  checkTargetRoutines(context);
  checkArtifactOutbox(context);
  checkAutomaticTitleFanout(context);
  checkArtifactMaterialization(context);
  checkArtifactLiveTickets(context);
  checkPersonalResourceCapability(context);
  checkPersonalDocumentCapability(context);
  checkDocumentMigrationCapability(context);
  checkScheduledCapability(context);
  checkFullProtectedSet(context);
  checkBillingSwitches(context);
  checkConnectionBackfillCapability(context);
  checkSingletonPrivateTables(context);
  checkUsageCapabilities(context);
  checkSiteCancellationAndModelFacts(context);
  checkPrivateRoutines(context);
  return context.violations;
}
