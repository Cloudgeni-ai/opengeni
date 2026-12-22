import {
  ADDITIONAL_ORGANIZATION_CREATION_AUTHORITY_TABLES,
  ADDITIONAL_ORGANIZATION_CREATION_ROUTINE,
  ARTIFACT_PINS_TABLE,
  ARTIFACT_PIN_RUNTIME_ROUTINES,
  AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
  AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
  CANONICAL_HUMAN_IDENTITY_AUTHORITY_TABLES,
  CANONICAL_HUMAN_IDENTITY_ROUTINES,
  COMPANY_PROFILE_AGENT_ADMIN_AUTHORITY_TABLES,
  COMPANY_PROFILE_AGENT_ADMIN_ROUTINES,
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_PREDICATE_ROUTINE,
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE,
  DOCUMENT_MIGRATION_AUTHORITY_ROUTINES,
  DOCUMENT_MIGRATION_CAPABILITY_PREDICATE_ROUTINE,
  DOCUMENT_MIGRATION_CAPABILITY_TABLE,
  GOOGLE_DRIVE_AUTHORITY_TABLES,
  GOOGLE_DRIVE_DOCUMENT_CITATION_ROUTINE,
  GOOGLE_DRIVE_FILE_AUTHORIZATION_ROUTINE,
  GOVERNED_LEARNING_ACTIVATION_AUTHORITY_TABLES,
  GOVERNED_LEARNING_ACTIVATION_ROUTINES,
  GOVERNED_LEARNING_EVALUATION_AUTHORITY_TABLES,
  GOVERNED_LEARNING_EVALUATION_ROUTINE,
  GOVERNED_LEARNING_INSPECTION_AUTHORITY_TABLES,
  GOVERNED_LEARNING_INSPECTION_ROUTINES,
  KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_ROUTINE,
  KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_TABLES,
  MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE,
  MANAGED_AUTH_SESSION_SET_AUTHORITY_TABLES,
  MANAGED_AUTH_SESSION_SET_ROUTINES,
  MANAGED_HUMAN_PERSONAL_WORKSPACE_AUTHORITY_TABLES,
  MANAGED_HUMAN_PERSONAL_WORKSPACE_ROUTINE,
  MCP_OPERATION_AUTHORITY_TABLES,
  MCP_OPERATION_CAPABILITY_ROUTINE,
  MODEL_FACT_CAPABILITY_ROUTINES,
  ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES,
  ORGANIZATION_MEMBERSHIP_LIFECYCLE_ROUTINES,
  ORGANIZATION_PRIVATE_SESSION_ROUTINES,
  ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES,
  ORGANIZATION_RECOVERY_AUTHORITY_TABLES,
  ORGANIZATION_RECOVERY_ROUTINES,
  ORGANIZATION_SIGNUP_USE_CASES_TABLE,
  ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES,
  ORGANIZATION_SLACK_BOT_ACCESS_TABLE,
  PERSONAL_DOCUMENT_AUTHORITY_ROUTINES,
  PERSONAL_DOCUMENT_CAPABILITY_PREDICATE_ROUTINE,
  PERSONAL_DOCUMENT_CAPABILITY_TABLE,
  PERSONAL_GITHUB_REPOSITORY_AUTHORITY_ROUTINES,
  PERSONAL_GITHUB_REPOSITORY_AUTHORITY_TABLES,
  PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  PERSONAL_RESOURCE_CAPABILITY_TABLE,
  PREFERENCE_KNOWLEDGE_PROPOSAL_AUTHORITY_TABLES,
  PREFERENCE_KNOWLEDGE_PROPOSAL_ROUTINE,
  RETIRING_FEATURE_TABLE_NAMES,
  RETIRING_SUBSCRIPTION_TARGET_ROUTINES,
  RETIRING_VARIABLE_SET_ROUTINES,
  SANDBOX_FILE_PUBLICATIONS_TABLE,
  SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SCHEDULED_SLACK_BOT_MESSAGES_TABLE,
  SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES,
  SCOPED_COMPUTE_AUTHORITY_ROUTINES,
  SCOPED_COMPUTE_CAPABILITY_PREDICATE_ROUTINE,
  SCOPED_COMPUTE_CAPABILITY_TABLE,
  SESSION_AUTHORITY_ROUTINES,
  SITE_CANCELLATION_CAPABILITY_TABLE,
  SITE_CANCELLATION_PREDICATE,
  SITE_CANCELLATION_PRIVATE_ROUTINES,
  SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
  VARIABLE_SET_AUTHORITY_ROUTINES,
  VARIABLE_SET_CAPABILITY_PREDICATE_ROUTINE,
  VARIABLE_SET_CAPABILITY_TABLE,
  VAULT_CAPABILITY_PREDICATE_ROUTINE,
  VAULT_CAPABILITY_TABLE,
  VAULT_RUNTIME_ROUTINES,
  VAULT_TABLES,
  VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE,
} from "./authority-routines";
import {
  DECLARED_PRIVATE_ROUTINES,
  DECLARED_TARGET_TABLES,
  RUNTIME_DEFINER_ROUTINE_NAMES,
} from "./declarations";
import { difference, sorted } from "./inspection";
import {
  MAINTENANCE_PRIVATE_TABLES,
  MAINTENANCE_PROBE_OWNER_ROUTINES,
  MAINTENANCE_PROBE_TABLES,
  MAINTENANCE_WORK_PROBE_ROUTINES,
  SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE,
  SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE,
} from "./maintenance-probes";
import {
  COLUMN_DENIED_PRIVATE_TABLES,
  DECLARED_PRIVATE_TABLES,
  RUNTIME_ALLOWANCE_PRIVATE_TABLES,
  RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES,
} from "./private-tables";
import { RETIRING_FEATURE_TABLES } from "./retiring-features";
import {
  DECLARED_TARGET_ROUTINES,
  pinsCatalogSearchPath,
  runtimeDefinerRoutineViolations,
  runtimeRequiresPrivateRoutineExecute,
  securelyShapedUnknownTable,
  unknownRoutineViolations,
} from "./routine-privileges";
import {
  ARTIFACT_AUTHORIZATION_CAPABILITY_ROUTINES,
  ARTIFACT_LIVE_TICKET_CAPABILITY_ROUTINES,
  ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES,
  ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES,
  ARTIFACT_OUTBOX_CAPABILITY_ROUTINES,
  AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES,
  RUNTIME_DEFINER_ROUTINES,
  RUNTIME_DEFINER_ROUTINE_TABLES,
} from "./runtime-routines";
import {
  CLAUDE_SNAPSHOT_VALIDATOR_ROUTINE,
  SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES,
  SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
  SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES,
  SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES,
  SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES,
  SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS,
  XAI_SNAPSHOT_VALIDATOR_ROUTINE,
  retiredSubscriptionObjectViolation,
} from "./subscription-objects";
import {
  FORCE_RLS_TABLES,
  FULL_DML_PRIVILEGES,
  PROTECTED_NO_DIRECT_DML_TABLES,
  RUNTIME_TABLE_PRIVILEGES,
  RUNTIME_UPDATE_COLUMNS,
  SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES,
} from "./tables";
import {
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
  RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINE_SET,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINE_SET,
} from "./target-schema-routines";
import type {
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimeRoutinePosture,
  RuntimeTablePosture,
} from "./types";
import {
  BILLING_SUBSCRIPTION_OPERATION_ROUTINES,
  SESSION_USAGE_LIMIT_RUNTIME_ROUTINES,
  SUBSCRIPTION_PLAN_RUNTIME_ROUTINES,
  UNIFIED_KNOWLEDGE_AUTHORITY_TABLES,
  UNIFIED_KNOWLEDGE_ROUTINE_SET,
} from "./usage-allowance-routines";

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
  ];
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

/** The posture as it is judged, with the violations found so far. */
function contractBasis(catalogPosture: RuntimeDatabasePosture) {
  // Local deny-only projection; never mutate the catalog snapshot or substitute
  // column grants for a table-level requirement. Unknown objects are untouched.
  const posture = {
    ...catalogPosture,
    privateTables: catalogPosture.privateTables.map((table) => {
      if (!DECLARED_PRIVATE_TABLES.has(table.name)) return table;
      const denyColumns = COLUMN_DENIED_PRIVATE_TABLES.has(table.name);
      return {
        ...table,
        select:
          table.select || (denyColumns && table.columnPrivileges?.includes("SELECT")) || false,
        insert:
          table.insert || (denyColumns && table.columnPrivileges?.includes("INSERT")) || false,
        update:
          table.update || (denyColumns && table.columnPrivileges?.includes("UPDATE")) || false,
        references: table.references || table.columnPrivileges?.includes("REFERENCES") || false,
      };
    }),
  };
  const violations: string[] = [];
  const identity = posture.identity;
  // Receipts remain mandatory while any legacy table survives. In particular,
  // absence of a receipt must not admit the old full-DML provider posture.
  const retiringSubscriptionPresent =
    posture.retiringFeatureTablesPresent?.subscription !== false ||
    posture.tables.some((table) =>
      (RETIRING_FEATURE_TABLES.subscription as readonly string[]).includes(table.name),
    );
  const retiringVariableSetsPresent =
    posture.retiringFeatureTablesPresent?.variableSets !== false ||
    posture.tables.some((table) =>
      (RETIRING_FEATURE_TABLES.variableSets as readonly string[]).includes(table.name),
    );
  return {
    posture,
    identity,
    violations,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
  };
}

type ContractBasis = ReturnType<typeof contractBasis>;

/** Objects an earlier retirement or cutover leaves behind, and who is connected. */
function checkPrerequisites({
  posture,
  identity,
  violations,
  retiringSubscriptionPresent,
  retiringVariableSetsPresent,
}: ContractBasis): void {
  // Exact posture of the M4 retirement: this release names none of the
  // retired subscription objects, and the drained retirement migration
  // (SUBSCRIPTION_RETIREMENT_MIGRATION) drops them.
  for (const object of posture.retiredSubscriptionObjects) {
    violations.push(retiredSubscriptionObjectViolation(object));
  }

  if (retiringSubscriptionPresent && !posture.subscriptionCodexCutoverActivationPresent)
    violations.push(
      "database is missing the 0689 Codex subscription-core cutover receipt; run the drained migration first",
    );
  for (const [provider, migration] of Object.entries(SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS)) {
    if (
      retiringSubscriptionPresent &&
      !posture.subscriptionProviderCutoverReceipts.includes(provider)
    ) {
      violations.push(
        `database is missing the ${provider} subscription-core cutover receipt (${migration}); apply the pending migrations first`,
      );
    }
  }

  if (retiringVariableSetsPresent && !posture.sessionVariableSetAttachmentsCutoverPresent) {
    violations.push("database is missing the 0352 session Variable Set attachment runtime receipt");
  }

  if (!identity.currentUser || !identity.sessionUser) {
    violations.push("database identity is empty");
  }
  if (identity.currentUser !== identity.sessionUser) {
    violations.push(
      `current_user ${identity.currentUser} does not match session_user ${identity.sessionUser}`,
    );
  }
  if (!identity.canConnectDatabase) {
    violations.push("runtime role lacks CONNECT on the current database");
  }
}

/** What every check reads: the posture, the options and what follows from both. */
function contractContext(
  {
    posture,
    identity,
    violations,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
  }: ContractBasis,
  options: RuntimeDatabasePostureOptions,
) {
  const expectedRole = options.expectedRole?.trim() || "opengeni_app";
  const targetSchema = options.targetSchema?.trim() || "public";
  const protectedTables = new Set(options.protectedTables ?? FORCE_RLS_TABLES);
  const tablePrivileges = options.tablePrivileges ?? RUNTIME_TABLE_PRIVILEGES;
  const legacyTablesBeforeReceipt = new Set(
    Object.entries(SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES)
      .filter(([provider]) => !posture.subscriptionProviderCutoverReceipts.includes(provider))
      .flatMap(([, tables]) => tables),
  );
  const directRuntimeTables = new Set(Object.keys(tablePrivileges));
  const protectedNoDirectDmlTables = new Set(
    options.protectedNoDirectDmlTables ??
      (options.protectedTables ? [] : PROTECTED_NO_DIRECT_DML_TABLES),
  );
  const targetSchemaCapabilityRoutines =
    options.targetSchemaCapabilityRoutines ?? RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES;
  const targetSchemaForbiddenRoutines =
    options.targetSchemaForbiddenRoutines ?? RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES;
  const knownTables = new Set([
    ...DECLARED_TARGET_TABLES,
    ...protectedTables,
    ...directRuntimeTables,
    ...protectedNoDirectDmlTables,
  ]);
  const knownTargetRoutines = new Set([
    ...DECLARED_TARGET_ROUTINES,
    ...targetSchemaCapabilityRoutines,
    ...targetSchemaForbiddenRoutines,
  ]);
  const toleratedUnknownTables = new Set(
    posture.tables
      .filter(
        (table) => !knownTables.has(table.name) && securelyShapedUnknownTable(table, expectedRole),
      )
      .map((table) => table.name),
  );

  const tableByName = new Map(posture.tables.map((table) => [table.name, table]));
  // RUNTIME_DEFINER_ROUTINE_TABLES names private tables with their schema.
  const definerTableByName = new Map<string, { owner: string }>([
    ...tableByName,
    ...posture.privateTables.map((table) => [`opengeni_private.${table.name}`, table] as const),
  ]);
  const privateSchemaOwner = posture.schemas.find(
    (schema) => schema.name === "opengeni_private",
  )?.owner;
  const quotedTargetSchema = `"${targetSchema.replaceAll('"', '""')}"`;
  const precursorSearchPaths = new Set([
    `search_path=pg_catalog, ${quotedTargetSchema}, opengeni_private, pg_temp`,
    `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedTargetSchema}, opengeni_private, pg_temp`,
  ]);
  const safeSearchPath = (routine: RuntimeRoutinePosture) =>
    routine.name === "subscription_codex_refresh_write_allowed(uuid, uuid, uuid)" ||
    routine.name === "subscription_core_refresh_write_allowed(text, uuid, uuid, uuid)"
      ? routine.configuration?.includes("search_path=pg_catalog, opengeni_private, pg_temp")
      : routine.configuration?.some((configuration) => precursorSearchPaths.has(configuration));
  const hardenedPrivateRoutine = (matches: RuntimeRoutinePosture[]) =>
    matches.length === 1 &&
    matches[0]!.execute &&
    !matches[0]!.publicExecute &&
    matches[0]!.securityDefiner &&
    !(privateSchemaOwner && matches[0]!.owner !== privateSchemaOwner) &&
    safeSearchPath(matches[0]!) === true;
  const privateRoutinePresent = (prefix: string) =>
    posture.privateRoutines.some((routine) => routine.name.startsWith(prefix));
  const catalogTables = new Set(tableByName.keys());
  const notYetCreatedTables = new Set(options.tablesCreatedByLaterMigrations ?? []);
  const notYetCreatedRoutines = new Set(options.routinesCreatedByLaterMigrations ?? []);
  const targetSchemaOwner = posture.schemas.find((schema) => schema.name === targetSchema)?.owner;
  const notYetCreatedTargetRoutines = new Set(options.targetRoutinesCreatedByLaterMigrations ?? []);
  return {
    posture,
    options,
    violations,
    identity,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
    expectedRole,
    targetSchema,
    protectedTables,
    tablePrivileges,
    legacyTablesBeforeReceipt,
    directRuntimeTables,
    protectedNoDirectDmlTables,
    targetSchemaCapabilityRoutines,
    targetSchemaForbiddenRoutines,
    knownTables,
    knownTargetRoutines,
    toleratedUnknownTables,
    tableByName,
    definerTableByName,
    privateSchemaOwner,
    quotedTargetSchema,
    precursorSearchPaths,
    safeSearchPath,
    hardenedPrivateRoutine,
    privateRoutinePresent,
    catalogTables,
    notYetCreatedTables,
    notYetCreatedRoutines,
    targetSchemaOwner,
    notYetCreatedTargetRoutines,
  };
}

type ContractContext = ReturnType<typeof contractContext>;

/** The runtime role holds no privilege beyond connecting and using its schemas. */
function checkRuntimeIdentity({
  posture,
  violations,
  identity,
  expectedRole,
  targetSchema,
}: ContractContext): void {
  if (identity.currentUser !== expectedRole || identity.sessionUser !== expectedRole) {
    violations.push(
      `runtime identity must be ${expectedRole} (current_user=${identity.currentUser}, session_user=${identity.sessionUser})`,
    );
  }
  if (!identity.canLogin) violations.push("runtime role is not LOGIN");
  if (identity.superuser) violations.push("runtime role is SUPERUSER");
  if (identity.bypassRls) violations.push("runtime role has BYPASSRLS");
  if (identity.createRole) violations.push("runtime role has CREATEROLE");
  if (identity.createDatabase) violations.push("runtime role has CREATEDB");
  if (identity.replication) violations.push("runtime role has REPLICATION");
  if (identity.inherit) violations.push("runtime role must be NOINHERIT");
  if (identity.databaseOwner === expectedRole) violations.push("runtime role owns the database");
  if (identity.canCreateInDatabase) {
    violations.push("runtime role has CREATE on the current database");
  }
  if (identity.rowSecurity.toLowerCase() !== "on") {
    violations.push(`row_security is ${identity.rowSecurity}, expected on`);
  }
  if (posture.memberships.length > 0) {
    violations.push(`runtime role has memberships: ${sorted(posture.memberships).join(", ")}`);
  }
  if (posture.ownedSchemas.length > 0) {
    violations.push(`runtime role owns schemas: ${sorted(posture.ownedSchemas).join(", ")}`);
  }
  if (posture.ownedRelations.length > 0) {
    violations.push(`runtime role owns relations: ${sorted(posture.ownedRelations).join(", ")}`);
  }

  for (const schemaName of new Set([targetSchema, "opengeni_private"])) {
    const schema = posture.schemas.find((candidate) => candidate.name === schemaName);
    if (!schema) {
      violations.push(`required schema ${schemaName} is missing`);
      continue;
    }
    if (schema.owner === expectedRole) {
      violations.push(`runtime role owns schema ${schemaName}`);
    }
    if (!schema.usage) violations.push(`runtime role lacks USAGE on schema ${schemaName}`);
    if (schema.create) violations.push(`runtime role has CREATE on schema ${schemaName}`);
  }
}

/** Every private table is declared, with exactly its declared privileges. */
function checkPrivateTableDeclarations({
  posture,
  options,
  violations,
  expectedRole,
}: ContractContext): void {
  for (const table of posture.privateTables) {
    if (DECLARED_PRIVATE_TABLES.has(table.name)) {
      // Keep table-level flags exact for required-grant checks below. Column
      // grants may add forbidden access but cannot satisfy a table contract.
      const tableGrants = new Set([
        ...(table.select ? ["SELECT"] : []),
        ...(table.insert ? ["INSERT"] : []),
        ...(table.update ? ["UPDATE"] : []),
        ...(table.references ? ["REFERENCES"] : []),
      ]);
      if (table.columnPrivileges?.some((privilege) => !tableGrants.has(privilege))) {
        violations.push(`private table ${table.name} has excess column privileges`);
      }
      continue;
    }
    if (table.hasInheritance) {
      violations.push(
        `unknown private table ${table.name} has an inheritance or partition relationship`,
      );
    }
    if (table.owner === expectedRole) {
      violations.push(`runtime role owns private table ${table.name}`);
    }
    if (
      (table.select ||
        table.insert ||
        table.update ||
        table.delete ||
        table.truncate ||
        table.references ||
        table.trigger ||
        table.extraPrivileges?.length ||
        table.columnPrivileges?.length) &&
      (!securelyShapedUnknownTable(table, expectedRole) ||
        table.truncate ||
        table.references ||
        table.trigger ||
        table.extraPrivileges?.length ||
        table.columnPrivileges?.includes("REFERENCES"))
    ) {
      violations.push(`unknown private table ${table.name} has unsafe runtime privileges`);
    }
  }
  if (
    !options.protectedTables &&
    !posture.privateRoutines.some(
      (routine) => routine.name === SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE,
    )
  ) {
    violations.push("subscription plan maintenance inventory is missing");
  }
  if (
    !options.protectedTables &&
    !posture.privateRoutines.some(
      (routine) => routine.name === SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE,
    )
  ) {
    violations.push("subscription plan Free anniversary helper is missing");
  }
}

/** The subscription precursor routines are hardened and owner-only ones stay closed. */
function checkPrecursorRoutines({
  posture,
  violations,
  retiringSubscriptionPresent,
  hardenedPrivateRoutine,
}: ContractContext): void {
  for (const expectedRoutine of SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES) {
    const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
    if (
      matches.length === 0 &&
      !retiringSubscriptionPresent &&
      (SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES as readonly string[]).includes(expectedRoutine)
    )
      continue;
    if (!hardenedPrivateRoutine(matches)) {
      violations.push(
        `subscription M3 precursor private routine ${expectedRoutine} is missing or unsafe`,
      );
    }
  }
  for (const ownerOnly of SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES) {
    // Check the signature in both schemas, not only the first one found.
    const executable = [
      ...posture.privateRoutines,
      ...(posture.subscriptionOwnerRoutines ?? []),
    ].some(
      (candidate) => candidate.name === ownerOnly && (candidate.execute || candidate.publicExecute),
    );
    if (executable) {
      violations.push(`subscription M3 owner-only private routine ${ownerOnly} is executable`);
    }
  }
}

/** Private routines that arrive with a table share its owner. */
function checkPrivateRoutineOwners({
  posture,
  violations,
  targetSchema,
  tableByName,
  privateSchemaOwner,
  quotedTargetSchema,
  precursorSearchPaths,
  privateRoutinePresent,
}: ContractContext): void {
  // Keyed on the neutral personal writer (the Codex twins are retired), so
  // the owner checks below run on every database this release accepts.
  if (
    posture.subscriptionOwnerRoutines !== undefined &&
    privateRoutinePresent("connect_subscription_core_personal(")
  ) {
    const required = [
      // The reset-credit fence, which stays, calls these two.
      "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
      "drop_subscription_codex_owner_capabilities(uuid)",
      "derive_scheduled_revision_subscription_authority()",
      ...SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
      ...(posture.privateRoutines.some((routine) =>
        routine.name.startsWith("subscription_provider_cutover_committed("),
      )
        ? SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES
        : []),
      ...(posture.privateRoutines.some((routine) =>
        routine.name.startsWith("copy_subscription_authority_compat("),
      )
        ? SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES
        : []),
      // 0717 adds no runtime routine: once any of its helpers exists, all of
      // them must, owner-only and with a safe search path.
      ...(posture.subscriptionOwnerRoutines.some((routine) =>
        (SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES as readonly string[]).includes(routine.name),
      )
        ? SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES
        : []),
      // 1103 creates the account-administrator grant and the administration
      // context together.
      ...(posture.privateRoutines.some((routine) =>
        routine.name.startsWith("grant_subscription_account_administrator("),
      )
        ? SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES
        : []),
    ];
    for (const signature of required) {
      const matches = posture.subscriptionOwnerRoutines.filter(
        (routine) => routine.name === signature,
      );
      if (
        matches.length !== 1 ||
        matches[0]!.owner !== privateSchemaOwner ||
        matches[0]!.execute ||
        matches[0]!.publicExecute ||
        !matches[0]!.configuration?.some(
          (value) =>
            precursorSearchPaths.has(value) ||
            value === `search_path=pg_catalog, ${targetSchema}, pg_temp` ||
            value === `search_path=pg_catalog, ${quotedTargetSchema}, pg_temp`,
        )
      ) {
        violations.push(`subscription owner implementation ${signature} is missing or unsafe`);
      }
    }
  }
  if (tableByName.has("organization_integration_policies")) {
    for (const name of [
      "update_organization_integration_policy(uuid, text, jsonb)",
      "assert_organization_integration_policy_administrator(uuid, text)",
    ]) {
      const routines = posture.privateRoutines.filter((routine) => routine.name === name);
      const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
      const searchPaths = new Set([
        `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
        `search_path=pg_catalog, ${targetSchema}, pg_temp`,
      ]);
      const routine = routines[0];
      if (
        routines.length !== 1 ||
        !routine?.execute ||
        routine.publicExecute ||
        !routine.securityDefiner ||
        !routine.configuration?.some((configuration) => searchPaths.has(configuration)) ||
        [
          "organization_integration_policies",
          "organization_integration_policy_operations",
          "organization_memberships",
          "api_keys",
        ].some((table) => tableByName.get(table)?.owner !== routine.owner)
      ) {
        violations.push("organization integration policy mutation capability is missing or unsafe");
      }
    }
  }
}

/** Every table is protected by row security, readable by the runtime, or tolerated. */
function checkTableClassification({
  posture,
  violations,
  protectedTables,
  directRuntimeTables,
  protectedNoDirectDmlTables,
  toleratedUnknownTables,
  catalogTables,
  notYetCreatedTables,
}: ContractContext): void {
  const actualRlsTables = new Set(
    posture.tables.filter((table) => table.rlsEnabled).map((table) => table.name),
  );
  const classifiedProtectedTables = new Set([
    ...directRuntimeTables,
    ...protectedNoDirectDmlTables,
  ]);
  const unclassifiedProtectedTables = difference(protectedTables, classifiedProtectedTables);
  if (unclassifiedProtectedTables.length > 0) {
    violations.push(
      `protected tables lack an explicit privilege class: ${unclassifiedProtectedTables.join(", ")}`,
    );
  }
  const protectedNoDirectDmlOverlap = difference(
    protectedNoDirectDmlTables,
    new Set([...protectedNoDirectDmlTables].filter((table) => !directRuntimeTables.has(table))),
  );
  if (protectedNoDirectDmlOverlap.length > 0) {
    violations.push(
      `protected no-direct-DML tables also declare runtime privileges: ${protectedNoDirectDmlOverlap.join(", ")}`,
    );
  }
  const nonProtectedNoDirectDmlTables = difference(protectedNoDirectDmlTables, protectedTables);
  if (nonProtectedNoDirectDmlTables.length > 0) {
    violations.push(
      `no-direct-DML tables are absent from the protected contract: ${nonProtectedNoDirectDmlTables.join(", ")}`,
    );
  }
  const missingRuntimeTables = difference(directRuntimeTables, catalogTables).filter(
    (name) => !RETIRING_FEATURE_TABLE_NAMES.has(name) && !notYetCreatedTables.has(name),
  );
  if (missingRuntimeTables.length > 0) {
    violations.push(`runtime privilege tables are missing: ${missingRuntimeTables.join(", ")}`);
  }
  const missingTables = difference(protectedTables, catalogTables).filter(
    (name) => !RETIRING_FEATURE_TABLE_NAMES.has(name) && !notYetCreatedTables.has(name),
  );
  if (missingTables.length > 0) {
    violations.push(`protected tables are missing: ${missingTables.join(", ")}`);
  }
  const undeclaredRlsTables = difference(
    actualRlsTables,
    new Set([...protectedTables, ...toleratedUnknownTables]),
  );
  if (undeclaredRlsTables.length > 0) {
    violations.push(
      `RLS tables are absent from the declared contract: ${undeclaredRlsTables.join(", ")}`,
    );
  }
}

/** Each table's privileges and row security. */
function checkTablePrivileges({
  posture,
  violations,
  expectedRole,
  protectedTables,
  tablePrivileges,
  legacyTablesBeforeReceipt,
  knownTables,
  toleratedUnknownTables,
  tableByName,
}: ContractContext): void {
  for (const table of posture.tables) {
    // Even an ungranted child can be read/written through a known parent.
    // Relation-local ACL flags do not describe that indirect access path.
    if (!knownTables.has(table.name) && table.hasInheritance) {
      violations.push(`unknown table ${table.name} has an inheritance or partition relationship`);
    }
    const expectedPrivileges = new Set<string>(tablePrivileges[table.name] ?? []);
    // A column-limited UPDATE is checked column by column, not as a table grant.
    const updateColumns = expectedPrivileges.has("UPDATE")
      ? RUNTIME_UPDATE_COLUMNS[table.name]
      : undefined;
    if (updateColumns) {
      const expected = [...updateColumns].sort().join(", ");
      const granted = table.update ? "every column" : (table.updateColumns ?? []).join(", ");
      if (granted !== expected) {
        violations.push(
          `table ${table.name} must grant runtime UPDATE on exactly (${expected}), not (${granted})`,
        );
      }
    }
    const privileges = (
      [
        ["SELECT", table.select],
        ["INSERT", table.insert],
        ["UPDATE", table.update],
        ["DELETE", table.delete],
        ["TRUNCATE", table.truncate],
        ["REFERENCES", table.references],
        ["TRIGGER", table.trigger],
      ] as const
    ).filter(([privilege]) => !(updateColumns && privilege === "UPDATE"));
    // Before a provider's receipt, provisioning still grants its legacy
    // tables full DML (an older binary's world): tolerated, since the missing
    // receipt is reported and refuses readiness on its own.
    const toleratedPrivileges = new Set<string>(expectedPrivileges);
    if (legacyTablesBeforeReceipt.has(table.name)) {
      for (const privilege of FULL_DML_PRIVILEGES) toleratedPrivileges.add(privilege);
    }
    if (toleratedUnknownTables.has(table.name)) {
      // RLS governs row DML, not TRUNCATE, REFERENCES, TRIGGER or MAINTAIN.
      for (const privilege of FULL_DML_PRIVILEGES) toleratedPrivileges.add(privilege);
    }
    if (table.owner === expectedRole) {
      violations.push(`runtime role owns table ${table.name}`);
    }
    const missingPrivileges = privileges
      .filter(([privilege, granted]) => expectedPrivileges.has(privilege) && !granted)
      .map(([privilege]) => privilege);
    if (missingPrivileges.length > 0) {
      violations.push(
        `table ${table.name} lacks required runtime privileges: ${missingPrivileges.join(", ")}`,
      );
    }
    const excessPrivileges: string[] = privileges
      .filter(
        ([privilege, granted]) =>
          !toleratedPrivileges.has(privilege) &&
          (granted || table.columnPrivileges?.includes(privilege)),
      )
      .map(([privilege]) => privilege);
    excessPrivileges.push(...(table.extraPrivileges ?? []));
    if (excessPrivileges.length > 0) {
      violations.push(
        `table ${table.name} grants excess runtime privileges: ${excessPrivileges.join(", ")}`,
      );
    }
  }

  for (const tableName of protectedTables) {
    const table = tableByName.get(tableName);
    if (!table) continue;
    if (!table.rlsEnabled) violations.push(`table ${tableName} does not ENABLE RLS`);
    if (!table.rlsForced) violations.push(`table ${tableName} does not FORCE RLS`);
    if (!table.rlsActive) violations.push(`table ${tableName} has inactive RLS for runtime role`);
    if (table.policyCount < 1) violations.push(`table ${tableName} has no RLS policy`);
  }
}

/** The application schema's routines. */
function checkTargetRoutines({
  posture,
  options,
  violations,
  retiringSubscriptionPresent,
  retiringVariableSetsPresent,
  expectedRole,
  targetSchema,
  targetSchemaCapabilityRoutines,
  targetSchemaForbiddenRoutines,
  knownTargetRoutines,
  tableByName,
  targetSchemaOwner,
  notYetCreatedTargetRoutines,
}: ContractContext): void {
  for (const routine of posture.targetRoutines) {
    if (!knownTargetRoutines.has(routine.name)) {
      violations.push(...unknownRoutineViolations(routine, targetSchema, expectedRole));
    }
  }
  for (const forbiddenRoutine of targetSchemaForbiddenRoutines) {
    const matches = posture.targetRoutines.filter((routine) => routine.name === forbiddenRoutine);
    if (
      matches.length === 0 &&
      notYetCreatedTargetRoutines.has(forbiddenRoutine.slice(0, forbiddenRoutine.indexOf("(")))
    )
      continue;
    if (matches.length !== 1) {
      violations.push(
        `owner-internal target-schema helper ${forbiddenRoutine} is missing or ambiguous`,
      );
      continue;
    }
    const routine = matches[0]!;
    const invoker = RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINE_SET.has(routine.name);
    if (routine.securityDefiner === invoker) {
      violations.push(
        `owner-internal target-schema helper ${routine.name} is not SECURITY ${invoker ? "INVOKER" : "DEFINER"}`,
      );
    }
    const authorityOwner = tableByName.get("sessions")?.owner ?? targetSchemaOwner;
    if (authorityOwner && routine.owner !== authorityOwner) {
      violations.push(
        `owner-internal target-schema helper ${routine.name} owner ${routine.owner} does not match session authority owner ${authorityOwner}`,
      );
    }
    if (routine.execute) {
      violations.push(`runtime role has forbidden owner-internal helper ${routine.name}`);
    }
    if (routine.publicExecute) {
      violations.push(`PUBLIC has forbidden owner-internal helper ${routine.name}`);
    }
  }
  for (const expectedRoutine of targetSchemaCapabilityRoutines) {
    const matches = posture.targetRoutines.filter((routine) => routine.name === expectedRoutine);
    if (
      matches.length === 0 &&
      !retiringVariableSetsPresent &&
      RETIRING_VARIABLE_SET_ROUTINES.has(expectedRoutine)
    )
      continue;
    if (
      matches.length === 0 &&
      !retiringSubscriptionPresent &&
      RETIRING_SUBSCRIPTION_TARGET_ROUTINES.has(expectedRoutine)
    )
      continue;
    if (matches.length !== 1) {
      violations.push(
        `target-schema runtime capability ${expectedRoutine} is missing or ambiguous`,
      );
      continue;
    }
    const routine = matches[0]!;
    if (RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINE_SET.has(routine.name)) {
      if (routine.securityDefiner) {
        violations.push(
          `target-schema runtime capability ${routine.name} must be SECURITY INVOKER`,
        );
      }
    } else if (!routine.securityDefiner) {
      violations.push(`target-schema runtime capability ${routine.name} is not SECURITY DEFINER`);
    }
    if (
      routine.name.startsWith("usage_allowance_") ||
      routine.name === "maintain_usage_allowances(integer, integer)"
    ) {
      const owners = new Set(
        RUNTIME_ALLOWANCE_PRIVATE_TABLES.map(
          (name) => posture.privateTables.find((table) => table.name === name)?.owner,
        ),
      );
      if (
        (!options.protectedTables ||
          posture.privateTables.some((table) => table.name === "usage_allowance_capabilities")) &&
        (owners.size !== 1 || owners.has(undefined) || !owners.has(routine.owner))
      ) {
        violations.push(
          `target-schema runtime capability ${routine.name} allowance authority owners do not match`,
        );
      }
    } else if ((SESSION_USAGE_LIMIT_RUNTIME_ROUTINES as readonly string[]).includes(routine.name)) {
      const owners = new Set(
        RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES.map(
          (name) => posture.privateTables.find((table) => table.name === name)?.owner,
        ),
      );
      if (
        (!options.protectedTables ||
          posture.privateTables.some(
            (table) => table.name === "session_usage_limit_capabilities",
          )) &&
        (owners.size !== 1 || owners.has(undefined) || !owners.has(routine.owner))
      ) {
        violations.push(
          `target-schema runtime capability ${routine.name} session usage limit authority owners do not match`,
        );
      }
    } else if (
      routine.name === GOOGLE_DRIVE_FILE_AUTHORIZATION_ROUTINE ||
      routine.name === GOOGLE_DRIVE_DOCUMENT_CITATION_ROUTINE
    ) {
      const missingAuthorityTables = GOOGLE_DRIVE_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = GOOGLE_DRIVE_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      (BILLING_SUBSCRIPTION_OPERATION_ROUTINES as readonly string[]).includes(routine.name)
    ) {
      const table = tableByName.get("billing_subscription_operations");
      if ((!options.protectedTables || table) && (!table || table.owner !== routine.owner)) {
        violations.push(
          `subscription operation capability ${routine.name} authority table owner does not match`,
        );
      }
    } else if ((SUBSCRIPTION_PLAN_RUNTIME_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = [
        "organization_plans",
        "plan_credit_periods",
        "credit_ledger_entries",
      ];
      if (
        (!options.protectedTables || authorityTables.some((name) => tableByName.has(name))) &&
        authorityTables.some(
          (name) => !tableByName.has(name) || tableByName.get(name)!.owner !== routine.owner,
        )
      ) {
        violations.push(
          `subscription plan capability ${routine.name} authority table owners do not match`,
        );
      }
    } else if (routine.name === MCP_OPERATION_CAPABILITY_ROUTINE) {
      const missing = MCP_OPERATION_AUTHORITY_TABLES.filter((name) => !tableByName.has(name));
      if (missing.length > 0) {
        violations.push(`MCP operation authority tables are missing: ${missing.join(", ")}`);
      } else if (
        MCP_OPERATION_AUTHORITY_TABLES.some(
          (name) => tableByName.get(name)!.owner !== routine.owner,
        )
      ) {
        violations.push(
          `MCP operation capability ${routine.name} authority table owners do not match`,
        );
      }
    } else if (routine.name === KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_ROUTINE) {
      const missingAuthorityTables = KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      [
        "lookup_external_identity(uuid, text, text, text)",
        "prepare_external_workspace_membership_operation(jsonb)",
        "record_external_workspace_membership_operation(jsonb, jsonb)",
      ].includes(routine.name)
    ) {
      const names = [
        "external_identities",
        "organization_memberships",
        "organization_workspace_operation_receipts",
        "api_keys",
      ];
      if (
        names.some(
          (name) => !tableByName.has(name) || tableByName.get(name)!.owner !== routine.owner,
        )
      ) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match`,
        );
      }
    } else if (
      [
        "ensure_external_identity(uuid, text, text)",
        "get_external_identity_link_reference(uuid, uuid, text)",
        "get_external_identity_link_inventory_references(uuid, uuid[])",
      ].includes(routine.name)
    ) {
      const names =
        routine.name !== "ensure_external_identity(uuid, text, text)"
          ? ["external_identity_links", "external_identities", "organization_memberships"]
          : [
              "external_identities",
              "organization_memberships",
              "workspaces",
              "workspace_inference_controls",
            ];
      const missing = names.filter((name) => !tableByName.has(name));
      if (missing.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missing.join(", ")}`,
        );
      } else if (names.some((name) => tableByName.get(name)!.owner !== routine.owner)) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match`,
        );
      }
    } else if (routine.name === MANAGED_HUMAN_PERSONAL_WORKSPACE_ROUTINE) {
      const authorityTables = MANAGED_HUMAN_PERSONAL_WORKSPACE_AUTHORITY_TABLES.filter(
        (tableName) => tableByName.has(tableName),
      ).map((tableName) => tableByName.get(tableName)!);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityOwners.size > 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
        );
      } else if (authorityTables[0] && routine.owner !== authorityTables[0].owner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0].owner}`,
        );
      }
    } else if (routine.name === GOVERNED_LEARNING_EVALUATION_ROUTINE) {
      if (!tableByName.has("governed_learning_decision_receipts")) {
        continue;
      }
      const missingAuthorityTables = GOVERNED_LEARNING_EVALUATION_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = GOVERNED_LEARNING_EVALUATION_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      GOVERNED_LEARNING_INSPECTION_ROUTINES.includes(
        routine.name as (typeof GOVERNED_LEARNING_INSPECTION_ROUTINES)[number],
      )
    ) {
      if (!tableByName.has("governed_learning_decision_receipts")) continue;
      const missingAuthorityTables = GOVERNED_LEARNING_INSPECTION_AUTHORITY_TABLES.filter(
        (name) => !tableByName.has(name),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = GOVERNED_LEARNING_INSPECTION_AUTHORITY_TABLES.map((name) =>
          tableByName.get(name)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1 || routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner does not match governed-learning inspection authority`,
          );
        }
      }
    } else if (
      GOVERNED_LEARNING_ACTIVATION_ROUTINES.includes(
        routine.name as (typeof GOVERNED_LEARNING_ACTIVATION_ROUTINES)[number],
      )
    ) {
      if (!tableByName.has("governed_learning_activation_receipts")) {
        continue;
      }
      const missingAuthorityTables = GOVERNED_LEARNING_ACTIVATION_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = GOVERNED_LEARNING_ACTIVATION_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      COMPANY_PROFILE_AGENT_ADMIN_ROUTINES.includes(
        routine.name as (typeof COMPANY_PROFILE_AGENT_ADMIN_ROUTINES)[number],
      )
    ) {
      const missingAuthorityTables = COMPANY_PROFILE_AGENT_ADMIN_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = COMPANY_PROFILE_AGENT_ADMIN_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (routine.name === ADDITIONAL_ORGANIZATION_CREATION_ROUTINE) {
      const missingAuthorityTables = ADDITIONAL_ORGANIZATION_CREATION_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = ADDITIONAL_ORGANIZATION_CREATION_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      (ORGANIZATION_MEMBERSHIP_LIFECYCLE_ROUTINES as readonly string[]).includes(routine.name)
    ) {
      const missingAuthorityTables = ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES.map(
          (tableName) => tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (
      (ORGANIZATION_PRIVATE_SESSION_ROUTINES as readonly string[]).includes(routine.name)
    ) {
      if (!tableByName.has("organization_private_session_settings")) {
        continue;
      }
      const authorityTableNames =
        ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES[
          routine.name as keyof typeof ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES
        ];
      const missingAuthorityTables = authorityTableNames.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = authorityTableNames.map((tableName) => tableByName.get(tableName)!);
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if (UNIFIED_KNOWLEDGE_ROUTINE_SET.has(routine.name)) {
      // PostgreSQL 15+ public is owned by pg_database_owner while migrated
      // tables/functions share the concrete migrator. Check the authority graph,
      // as for the native Skill lifecycle, rather than the schema label.
      for (const name of UNIFIED_KNOWLEDGE_AUTHORITY_TABLES) {
        const table = tableByName.get(name);
        if (!table) violations.push(`Knowledge authority table ${name} is missing`);
        else if (routine.owner !== table.owner)
          violations.push(
            `Knowledge capability ${routine.name} owner ${routine.owner} does not match ${name} owner ${table.owner}`,
          );
      }
    } else if (routine.name === "skill_apply_lifecycle(uuid, uuid, jsonb, jsonb)") {
      const authorityTables = [
        "preference_registry_preferences",
        "preference_registry_revisions",
        "preference_registry_events",
      ];
      for (const name of authorityTables) {
        const table = tableByName.get(name);
        if (!table) violations.push(`Skill lifecycle authority table ${name} is missing`);
        else if (routine.owner !== table.owner)
          violations.push(
            `Skill lifecycle owner ${routine.owner} does not match ${name} owner ${table.owner}`,
          );
      }
    } else if (routine.name === PREFERENCE_KNOWLEDGE_PROPOSAL_ROUTINE) {
      if (!tableByName.has("company_brain_preference_proposal_receipts")) {
        continue;
      }
      const missingAuthorityTables = PREFERENCE_KNOWLEDGE_PROPOSAL_AUTHORITY_TABLES.filter(
        (tableName) => !tableByName.has(tableName),
      );
      if (missingAuthorityTables.length > 0) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority tables are missing: ${missingAuthorityTables.join(", ")}`,
        );
      } else {
        const authorityTables = PREFERENCE_KNOWLEDGE_PROPOSAL_AUTHORITY_TABLES.map((tableName) =>
          tableByName.get(tableName)!,
        );
        const authorityOwners = new Set(authorityTables.map((table) => table.owner));
        if (authorityOwners.size !== 1) {
          violations.push(
            `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
          );
        } else if (routine.owner !== authorityTables[0]!.owner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
          );
        }
      }
    } else if ((ORGANIZATION_RECOVERY_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = ORGANIZATION_RECOVERY_AUTHORITY_TABLES.filter((tableName) =>
        tableByName.has(tableName),
      ).map((tableName) => tableByName.get(tableName)!);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityTables.length !== ORGANIZATION_RECOVERY_AUTHORITY_TABLES.length) {
        violations.push(
          `target-schema runtime capability ${routine.name} organization recovery authority tables are missing`,
        );
      } else if (authorityOwners.size !== 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
        );
      } else if (routine.owner !== authorityTables[0]!.owner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
        );
      }
    } else if ((MANAGED_AUTH_SESSION_SET_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = MANAGED_AUTH_SESSION_SET_AUTHORITY_TABLES.filter((tableName) =>
        tableByName.has(tableName),
      ).map((tableName) => tableByName.get(tableName)!);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityTables.length !== MANAGED_AUTH_SESSION_SET_AUTHORITY_TABLES.length) {
        violations.push(
          `target-schema runtime capability ${routine.name} managed auth session-set authority tables are missing`,
        );
      } else if (authorityOwners.size !== 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
        );
      } else if (routine.owner !== authorityTables[0]!.owner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
        );
      }
    } else if ((CANONICAL_HUMAN_IDENTITY_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = CANONICAL_HUMAN_IDENTITY_AUTHORITY_TABLES.filter((tableName) =>
        tableByName.has(tableName),
      ).map((tableName) => tableByName.get(tableName)!);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityTables.length !== CANONICAL_HUMAN_IDENTITY_AUTHORITY_TABLES.length) {
        violations.push(
          `target-schema runtime capability ${routine.name} canonical identity authority tables are missing`,
        );
      } else if (authorityOwners.size !== 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} authority table owners do not match: ${authorityTables.map((table) => `${table.name}=${table.owner}`).join(", ")}`,
        );
      } else if (routine.owner !== authorityTables[0]!.owner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match authority table owner ${authorityTables[0]!.owner}`,
        );
      }
    } else if (
      (PERSONAL_GITHUB_REPOSITORY_AUTHORITY_ROUTINES as readonly string[]).includes(routine.name)
    ) {
      const authorityTables = PERSONAL_GITHUB_REPOSITORY_AUTHORITY_TABLES.map((tableName) =>
        tableByName.get(tableName),
      ).filter((table): table is RuntimeTablePosture => table !== undefined);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityOwners.size > 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} personal GitHub repository authority table owners do not match`,
        );
      } else {
        const authorityOwner = authorityTables[0]?.owner ?? targetSchemaOwner;
        if (authorityOwner && routine.owner !== authorityOwner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match personal GitHub repository authority owner ${authorityOwner}`,
          );
        }
      }
    } else if (
      (PERSONAL_DOCUMENT_AUTHORITY_ROUTINES as readonly string[]).includes(routine.name) ||
      (DOCUMENT_MIGRATION_AUTHORITY_ROUTINES as readonly string[]).includes(routine.name)
    ) {
      const authorityOwner = tableByName.get("documents")?.owner ?? targetSchemaOwner;
      if (authorityOwner && routine.owner !== authorityOwner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match document authority owner ${authorityOwner}`,
        );
      }
    } else if ((VARIABLE_SET_AUTHORITY_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = ["workspace_variable_sets", "workspace_variable_set_variables"]
        .map((tableName) => tableByName.get(tableName))
        .filter((table): table is RuntimeTablePosture => table !== undefined);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityOwners.size > 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} variable-set table owners do not match`,
        );
      } else {
        const authorityOwner = authorityTables[0]?.owner ?? targetSchemaOwner;
        if (authorityOwner && routine.owner !== authorityOwner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match variable-set authority owner ${authorityOwner}`,
          );
        }
      }
    } else if ((VAULT_RUNTIME_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = VAULT_TABLES.map((tableName) => tableByName.get(tableName)).filter(
        (table): table is RuntimeTablePosture => table !== undefined,
      );
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityOwners.size > 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} vault table owners do not match`,
        );
      } else {
        const authorityOwner = authorityTables[0]?.owner ?? targetSchemaOwner;
        if (authorityOwner && routine.owner !== authorityOwner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match vault authority owner ${authorityOwner}`,
          );
        }
      }
    } else if ((SCOPED_COMPUTE_AUTHORITY_ROUTINES as readonly string[]).includes(routine.name)) {
      const authorityTables = ["rigs", "rig_versions", "enrollments", "sandboxes"]
        .map((tableName) => tableByName.get(tableName))
        .filter((table): table is RuntimeTablePosture => table !== undefined);
      const authorityOwners = new Set(authorityTables.map((table) => table.owner));
      if (authorityOwners.size > 1) {
        violations.push(
          `target-schema runtime capability ${routine.name} scoped-compute table owners do not match`,
        );
      } else {
        const authorityOwner = authorityTables[0]?.owner ?? targetSchemaOwner;
        if (authorityOwner && routine.owner !== authorityOwner) {
          violations.push(
            `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match scoped-compute authority owner ${authorityOwner}`,
          );
        }
      }
    } else if (SESSION_AUTHORITY_ROUTINES.has(routine.name)) {
      const authorityOwner = tableByName.get("sessions")?.owner ?? targetSchemaOwner;
      if (authorityOwner && routine.owner !== authorityOwner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match session authority owner ${authorityOwner}`,
        );
      }
    } else if (routine.name === "scheduled_task_is_exhausted(uuid)") {
      // This scoped invoker predicate cannot mint authority or bypass RLS.
      // Public-schema installations may have a different schema owner.
      const taskOwner = tableByName.get("scheduled_tasks")?.owner;
      if (taskOwner && routine.owner !== taskOwner) {
        violations.push(
          `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match scheduled task owner ${taskOwner}`,
        );
      }
    } else if (
      routine.name === XAI_SNAPSHOT_VALIDATOR_ROUTINE ||
      routine.name === CLAUDE_SNAPSHOT_VALIDATOR_ROUTINE
    ) {
      // The immutable SQL validator is invoker-rights and reads no table. Its
      // exact ACL is posture-checked above; it does not participate in the
      // SECURITY DEFINER same-owner authority graph.
    } else if (targetSchemaOwner && routine.owner !== targetSchemaOwner) {
      violations.push(
        `target-schema runtime capability ${routine.name} owner ${routine.owner} does not match schema owner ${targetSchemaOwner}`,
      );
    }
    if (!routine.execute) {
      violations.push(`runtime role lacks target-schema capability ${routine.name}`);
    }
    const publicPolicyPredicate = RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINE_SET.has(
      routine.name,
    );
    if (publicPolicyPredicate && !routine.publicExecute) {
      violations.push(`PUBLIC lacks required shared-policy predicate ${routine.name}`);
    } else if (!publicPolicyPredicate && routine.publicExecute) {
      violations.push(`PUBLIC has forbidden target-schema capability ${routine.name}`);
    }
  }
}

/** The editable artifact live outbox. */
function checkArtifactOutbox({ posture, violations, tableByName }: ContractContext): void {
  const artifactOutbox = tableByName.get("editable_artifact_live_outbox");
  if (artifactOutbox) {
    if (!artifactOutbox.artifactOutboxDispatcherPolicy) {
      violations.push("table editable_artifact_live_outbox lacks its owner dispatcher RLS policy");
    }
    for (const expectedRoutine of ARTIFACT_OUTBOX_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(`artifact outbox capability ${expectedRoutine} is missing or ambiguous`);
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact outbox capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactOutbox.owner) {
        violations.push(
          `artifact outbox capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactOutbox.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(
          `generic runtime role has forbidden global artifact outbox capability ${routine.name}`,
        );
      }
    }
  }
}

/** The automatic title fan-out outbox and its routines. */
function checkAutomaticTitleFanout({ posture, violations, expectedRole }: ContractContext): void {
  const automaticTitleFanoutOutboxes = posture.privateTables.filter(
    (table) => table.name === AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  );
  const automaticTitleFanoutRoutineNames = new Set<string>([
    ...AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES,
    AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
    AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
  ]);
  const automaticTitleFanoutCatalogPresent = posture.privateRoutines.some((routine) =>
    automaticTitleFanoutRoutineNames.has(routine.name),
  );
  if (automaticTitleFanoutCatalogPresent && automaticTitleFanoutOutboxes.length !== 1) {
    violations.push(
      `automatic session title fanout private outbox ${AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE} is missing or ambiguous`,
    );
  }
  const automaticTitleFanoutOutbox = automaticTitleFanoutOutboxes[0];
  if (automaticTitleFanoutOutbox) {
    if (automaticTitleFanoutOutbox.owner === expectedRole) {
      violations.push(
        `runtime role owns private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name}`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsEnabled) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} does not ENABLE RLS`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsForced) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} does not FORCE RLS`,
      );
    }
    if (!automaticTitleFanoutOutbox.rlsActive) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} has inactive RLS for runtime role`,
      );
    }
    if ((automaticTitleFanoutOutbox.policyCount ?? 0) < 1) {
      violations.push(
        `private automatic session title fanout outbox ${automaticTitleFanoutOutbox.name} has no RLS policy`,
      );
    }
    const directPrivileges = [
      ["SELECT", automaticTitleFanoutOutbox.select],
      ["INSERT", automaticTitleFanoutOutbox.insert],
      ["UPDATE", automaticTitleFanoutOutbox.update],
      ["DELETE", automaticTitleFanoutOutbox.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${automaticTitleFanoutOutbox.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
    for (const expectedRoutine of AUTOMATIC_SESSION_TITLE_FANOUT_RUNTIME_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(
          `automatic session title fanout capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `automatic session title fanout capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title fanout capability ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks automatic session title fanout capability ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title fanout capability ${routine.name}`,
        );
      }
    }
    const enqueueMatches = posture.privateRoutines.filter(
      (routine) => routine.name === AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE,
    );
    if (enqueueMatches.length !== 1) {
      violations.push(
        `automatic session title fanout migration helper ${AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE} is missing or ambiguous`,
      );
    } else {
      const routine = enqueueMatches[0]!;
      if (routine.securityDefiner) {
        violations.push(
          `automatic session title fanout migration helper ${routine.name} must be SECURITY INVOKER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title fanout migration helper ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks rolling-compatible automatic session title fanout migration helper ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title fanout migration helper ${routine.name}`,
        );
      }
    }
    const policyTriggerMatches = posture.privateRoutines.filter(
      (routine) => routine.name === AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE,
    );
    if (policyTriggerMatches.length !== 1) {
      violations.push(
        `automatic session title policy trigger ${AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE} is missing or ambiguous`,
      );
    } else {
      const routine = policyTriggerMatches[0]!;
      if (routine.securityDefiner) {
        violations.push(
          `automatic session title policy trigger ${routine.name} must be SECURITY INVOKER`,
        );
      }
      if (routine.owner !== automaticTitleFanoutOutbox.owner) {
        violations.push(
          `automatic session title policy trigger ${routine.name} owner ${routine.owner} does not match table owner ${automaticTitleFanoutOutbox.owner}`,
        );
      }
      // A trigger fires whatever the writing role holds (1968), so only a
      // policy routine that is not a trigger function needs the grant.
      if (!routine.execute && routine.triggerCallable !== true) {
        violations.push(
          `runtime role lacks rolling-compatible automatic session title policy trigger ${routine.name}`,
        );
      }
      if (routine.publicExecute) {
        violations.push(
          `PUBLIC has forbidden automatic session title policy trigger ${routine.name}`,
        );
      }
    }
  }
}

/** Editable artifact materialization jobs and artifact authority. */
function checkArtifactMaterialization({
  posture,
  options,
  violations,
  tableByName,
}: ContractContext): void {
  const artifactMaterializationJobs = tableByName.get("editable_artifact_materialization_jobs");
  if (artifactMaterializationJobs) {
    for (const tableName of [
      "editable_artifact_materialization_jobs",
      "editable_artifact_materialization_results",
      "editable_artifact_blob_refs",
      "editable_artifact_sequence_checkpoints",
      "editable_artifact_versions",
      "editable_artifact_idempotency_receipts",
    ]) {
      const table = tableByName.get(tableName);
      if (table && !table.artifactMaterializerPolicy) {
        violations.push(`table ${tableName} lacks its owner materializer RLS policy`);
      }
    }
    const notYetCreatedCapabilities = new Set(options.routinesCreatedByLaterMigrations ?? []);
    for (const expectedRoutine of ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (
        matches.length === 0 &&
        notYetCreatedCapabilities.has(expectedRoutine.slice(0, expectedRoutine.indexOf("(")))
      ) {
        continue;
      }
      if (matches.length !== 1) {
        violations.push(
          `artifact materializer capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact materializer capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactMaterializationJobs.owner) {
        violations.push(
          `artifact materializer capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactMaterializationJobs.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(
          `generic runtime role has forbidden global artifact materializer capability ${routine.name}`,
        );
      }
    }
  }
  const artifactAuthority = tableByName.get("editable_artifacts");
  if (artifactAuthority) {
    const matches = posture.privateRoutines.filter((routine) =>
      routine.name.startsWith("advance_editable_artifact_authorization_revision("),
    );
    if (matches.length !== 1) {
      violations.push(
        "editable artifact authorization revision capability is missing or ambiguous",
      );
    } else {
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `editable artifact authorization revision capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactAuthority.owner) {
        violations.push(
          `editable artifact authorization revision capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactAuthority.owner}`,
        );
      }
    }
    for (const expectedRoutine of ARTIFACT_AUTHORIZATION_CAPABILITY_ROUTINES) {
      const capabilityMatches = posture.privateRoutines.filter(
        (routine) => routine.name === expectedRoutine,
      );
      if (capabilityMatches.length !== 1) {
        violations.push(
          `editable artifact authorization capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = capabilityMatches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `editable artifact authorization capability ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactAuthority.owner) {
        violations.push(
          `editable artifact authorization capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactAuthority.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(
          `runtime role lacks editable artifact authorization capability ${routine.name}`,
        );
      }
    }
  }
}

/** Editable artifact live tickets. */
function checkArtifactLiveTickets({ posture, violations, tableByName }: ContractContext): void {
  const artifactLiveTickets = tableByName.get("editable_artifact_live_tickets");
  if (artifactLiveTickets) {
    for (const expectedRoutine of ARTIFACT_LIVE_TICKET_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === expectedRoutine);
      if (matches.length !== 1) {
        violations.push(
          `artifact live ticket capability ${expectedRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(`artifact live ticket capability ${routine.name} is not SECURITY DEFINER`);
      }
      if (routine.owner !== artifactLiveTickets.owner) {
        violations.push(
          `artifact live ticket capability ${routine.name} owner ${routine.owner} does not match table owner ${artifactLiveTickets.owner}`,
        );
      }
      if (!routine.execute) {
        violations.push(`runtime role lacks artifact live ticket capability ${routine.name}`);
      }
    }
    for (const internalRoutine of ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === internalRoutine);
      if (matches.length !== 1) {
        violations.push(
          `artifact live ticket internal routine ${internalRoutine} is missing or ambiguous`,
        );
        continue;
      }
      const routine = matches[0]!;
      if (!routine.securityDefiner) {
        violations.push(
          `artifact live ticket internal routine ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (routine.owner !== artifactLiveTickets.owner) {
        violations.push(
          `artifact live ticket internal routine ${routine.name} owner ${routine.owner} does not match table owner ${artifactLiveTickets.owner}`,
        );
      }
      if (routine.execute) {
        violations.push(`runtime role has forbidden ticket schema resolver ${routine.name}`);
      }
    }
  }
}

/** The personal resource capability. */
function checkPersonalResourceCapability({ posture, violations }: ContractContext): void {
  const personalResourceCapabilityTables = posture.privateTables.filter(
    (table) => table.name === PERSONAL_RESOURCE_CAPABILITY_TABLE,
  );
  const personalResourceCapabilityRoutines = posture.privateRoutines.filter(
    (routine) => routine.name === PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  );
  if (personalResourceCapabilityTables.length !== 1) {
    violations.push(
      `personal-resource capability table ${PERSONAL_RESOURCE_CAPABILITY_TABLE} is missing or ambiguous`,
    );
  }
  if (personalResourceCapabilityRoutines.length !== 1) {
    violations.push(
      `personal-resource capability predicate ${PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
    );
  }
  if (
    personalResourceCapabilityTables.length === 1 &&
    personalResourceCapabilityRoutines.length === 1
  ) {
    const table = personalResourceCapabilityTables[0]!;
    const routine = personalResourceCapabilityRoutines[0]!;
    if (routine.owner !== table.owner) {
      violations.push(
        `personal-resource capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
      );
    }
    if (!routine.securityDefiner) {
      violations.push(
        `personal-resource capability predicate ${routine.name} is not SECURITY DEFINER`,
      );
    }
    if (!routine.execute) {
      violations.push(`runtime role lacks personal-resource capability predicate ${routine.name}`);
    }
    if (routine.publicExecute) {
      violations.push(
        `PUBLIC has forbidden personal-resource capability predicate ${routine.name}`,
      );
    }
    const directPrivileges = [
      ["SELECT", table.select],
      ["INSERT", table.insert],
      ["UPDATE", table.update],
      ["DELETE", table.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
  }
}

/** The personal document capability. */
function checkPersonalDocumentCapability({ posture, violations }: ContractContext): void {
  const personalDocumentCapabilityTables = posture.privateTables.filter(
    (table) => table.name === PERSONAL_DOCUMENT_CAPABILITY_TABLE,
  );
  const personalDocumentCapabilityRoutines = posture.privateRoutines.filter(
    (routine) => routine.name === PERSONAL_DOCUMENT_CAPABILITY_PREDICATE_ROUTINE,
  );
  if (personalDocumentCapabilityTables.length !== 1) {
    violations.push(
      `personal-document capability table ${PERSONAL_DOCUMENT_CAPABILITY_TABLE} is missing or ambiguous`,
    );
  }
  if (personalDocumentCapabilityRoutines.length !== 1) {
    violations.push(
      `personal-document capability predicate ${PERSONAL_DOCUMENT_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
    );
  }
  if (
    personalDocumentCapabilityTables.length === 1 &&
    personalDocumentCapabilityRoutines.length === 1
  ) {
    const table = personalDocumentCapabilityTables[0]!;
    const routine = personalDocumentCapabilityRoutines[0]!;
    if (routine.owner !== table.owner) {
      violations.push(
        `personal-document capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
      );
    }
    if (!routine.securityDefiner) {
      violations.push(
        `personal-document capability predicate ${routine.name} is not SECURITY DEFINER`,
      );
    }
    if (!routine.execute) {
      violations.push(`runtime role lacks personal-document capability predicate ${routine.name}`);
    }
    if (routine.publicExecute) {
      violations.push(
        `PUBLIC has forbidden personal-document capability predicate ${routine.name}`,
      );
    }
    const directPrivileges = [
      ["SELECT", table.select],
      ["INSERT", table.insert],
      ["UPDATE", table.update],
      ["DELETE", table.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
  }
}

/** The document migration capability. */
function checkDocumentMigrationCapability({ posture, violations }: ContractContext): void {
  const documentMigrationCapabilityTables = posture.privateTables.filter(
    (table) => table.name === DOCUMENT_MIGRATION_CAPABILITY_TABLE,
  );
  const documentMigrationCapabilityRoutines = posture.privateRoutines.filter(
    (routine) => routine.name === DOCUMENT_MIGRATION_CAPABILITY_PREDICATE_ROUTINE,
  );
  if (documentMigrationCapabilityTables.length !== 1) {
    violations.push(
      `document-migration capability table ${DOCUMENT_MIGRATION_CAPABILITY_TABLE} is missing or ambiguous`,
    );
  }
  if (documentMigrationCapabilityRoutines.length !== 1) {
    violations.push(
      `document-migration capability predicate ${DOCUMENT_MIGRATION_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
    );
  }
  if (
    documentMigrationCapabilityTables.length === 1 &&
    documentMigrationCapabilityRoutines.length === 1
  ) {
    const table = documentMigrationCapabilityTables[0]!;
    const routine = documentMigrationCapabilityRoutines[0]!;
    if (routine.owner !== table.owner) {
      violations.push(
        `document-migration capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
      );
    }
    if (!routine.securityDefiner) {
      violations.push(
        `document-migration capability predicate ${routine.name} is not SECURITY DEFINER`,
      );
    }
    if (!routine.execute) {
      violations.push(`runtime role lacks document-migration capability predicate ${routine.name}`);
    }
    if (routine.publicExecute) {
      violations.push(
        `PUBLIC has forbidden document-migration capability predicate ${routine.name}`,
      );
    }
    const directPrivileges = [
      ["SELECT", table.select],
      ["INSERT", table.insert],
      ["UPDATE", table.update],
      ["DELETE", table.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
  }
}

/** The scheduled run capability. */
function checkScheduledCapability({ posture, violations }: ContractContext): void {
  const scheduledCapabilityTables = posture.privateTables.filter(
    (table) => table.name === SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE,
  );
  const scheduledCapabilityRoutines = posture.privateRoutines.filter(
    (routine) => routine.name === SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  );
  if (scheduledCapabilityTables.length !== 1) {
    violations.push(
      `scheduled personal-resource capability table ${SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE} is missing or ambiguous`,
    );
  }
  if (scheduledCapabilityRoutines.length !== 1) {
    violations.push(
      `scheduled personal-resource capability predicate ${SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
    );
  }
  if (scheduledCapabilityTables.length === 1 && scheduledCapabilityRoutines.length === 1) {
    const table = scheduledCapabilityTables[0]!;
    const routine = scheduledCapabilityRoutines[0]!;
    if (routine.owner !== table.owner) {
      violations.push(
        `scheduled personal-resource capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
      );
    }
    if (!routine.securityDefiner) {
      violations.push(
        `scheduled personal-resource capability predicate ${routine.name} is not SECURITY DEFINER`,
      );
    }
    if (!routine.execute) {
      violations.push(
        `runtime role lacks scheduled personal-resource capability predicate ${routine.name}`,
      );
    }
    if (routine.publicExecute) {
      violations.push(
        `PUBLIC has forbidden scheduled personal-resource capability predicate ${routine.name}`,
      );
    }
    const directPrivileges = [
      ["SELECT", table.select],
      ["INSERT", table.insert],
      ["UPDATE", table.update],
      ["DELETE", table.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
  }
}

/** Rules that hold only when the whole protected set is judged. */
function checkFullProtectedSet({
  posture,
  options,
  violations,
  retiringVariableSetsPresent,
}: ContractContext): void {
  if (options.protectedTables === undefined) {
    const variableSetCapabilityTables = posture.privateTables.filter(
      (table) => table.name === VARIABLE_SET_CAPABILITY_TABLE,
    );
    const variableSetCapabilityRoutines = posture.privateRoutines.filter(
      (routine) => routine.name === VARIABLE_SET_CAPABILITY_PREDICATE_ROUTINE,
    );
    const variableSetCapabilityPresent =
      retiringVariableSetsPresent ||
      variableSetCapabilityTables.length > 0 ||
      variableSetCapabilityRoutines.length > 0;
    if (variableSetCapabilityPresent && variableSetCapabilityTables.length !== 1) {
      violations.push(
        `variable-set capability table ${VARIABLE_SET_CAPABILITY_TABLE} is missing or ambiguous`,
      );
    }
    if (variableSetCapabilityPresent && variableSetCapabilityRoutines.length !== 1) {
      violations.push(
        `variable-set capability predicate ${VARIABLE_SET_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
      );
    }
    if (variableSetCapabilityTables.length === 1 && variableSetCapabilityRoutines.length === 1) {
      const table = variableSetCapabilityTables[0]!;
      const routine = variableSetCapabilityRoutines[0]!;
      if (routine.owner !== table.owner) {
        violations.push(
          `variable-set capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
        );
      }
      if (!routine.securityDefiner) {
        violations.push(
          `variable-set capability predicate ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (!routine.execute) {
        violations.push(`runtime role lacks variable-set capability predicate ${routine.name}`);
      }
      if (routine.publicExecute) {
        violations.push(`PUBLIC has forbidden variable-set capability predicate ${routine.name}`);
      }
      const directPrivileges = [
        ["SELECT", table.select],
        ["INSERT", table.insert],
        ["UPDATE", table.update],
        ["DELETE", table.delete],
      ].filter(([, granted]) => granted);
      if (directPrivileges.length > 0) {
        violations.push(
          `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
        );
      }
    }
    const vaultCapabilityTables = posture.privateTables.filter(
      (table) => table.name === VAULT_CAPABILITY_TABLE,
    );
    const vaultCapabilityRoutines = posture.privateRoutines.filter(
      (routine) => routine.name === VAULT_CAPABILITY_PREDICATE_ROUTINE,
    );
    if (vaultCapabilityTables.length !== 1) {
      violations.push(`vault capability table ${VAULT_CAPABILITY_TABLE} is missing or ambiguous`);
    }
    if (vaultCapabilityRoutines.length !== 1) {
      violations.push(
        `vault capability predicate ${VAULT_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
      );
    }
    if (vaultCapabilityTables.length === 1 && vaultCapabilityRoutines.length === 1) {
      const table = vaultCapabilityTables[0]!;
      const routine = vaultCapabilityRoutines[0]!;
      if (routine.owner !== table.owner) {
        violations.push(
          `vault capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
        );
      }
      if (!routine.securityDefiner) {
        violations.push(`vault capability predicate ${routine.name} is not SECURITY DEFINER`);
      }
      if (!routine.execute) {
        violations.push(`runtime role lacks vault capability predicate ${routine.name}`);
      }
      if (routine.publicExecute) {
        violations.push(`PUBLIC has forbidden vault capability predicate ${routine.name}`);
      }
      const directPrivileges = [
        ["SELECT", table.select],
        ["INSERT", table.insert],
        ["UPDATE", table.update],
        ["DELETE", table.delete],
      ].filter(([, granted]) => granted);
      if (directPrivileges.length > 0) {
        violations.push(
          `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
        );
      }
    }
    const scopedComputeCapabilityTables = posture.privateTables.filter(
      (table) => table.name === SCOPED_COMPUTE_CAPABILITY_TABLE,
    );
    const scopedComputeCapabilityRoutines = posture.privateRoutines.filter(
      (routine) => routine.name === SCOPED_COMPUTE_CAPABILITY_PREDICATE_ROUTINE,
    );
    if (scopedComputeCapabilityTables.length !== 1) {
      violations.push(
        `scoped-compute capability table ${SCOPED_COMPUTE_CAPABILITY_TABLE} is missing or ambiguous`,
      );
    }
    if (scopedComputeCapabilityRoutines.length !== 1) {
      violations.push(
        `scoped-compute capability predicate ${SCOPED_COMPUTE_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
      );
    }
    if (
      scopedComputeCapabilityTables.length === 1 &&
      scopedComputeCapabilityRoutines.length === 1
    ) {
      const table = scopedComputeCapabilityTables[0]!;
      const routine = scopedComputeCapabilityRoutines[0]!;
      if (routine.owner !== table.owner) {
        violations.push(
          `scoped-compute capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
        );
      }
      if (!routine.securityDefiner) {
        violations.push(
          `scoped-compute capability predicate ${routine.name} is not SECURITY DEFINER`,
        );
      }
      if (!routine.execute) {
        violations.push(`runtime role lacks scoped-compute capability predicate ${routine.name}`);
      }
      if (routine.publicExecute) {
        violations.push(`PUBLIC has forbidden scoped-compute capability predicate ${routine.name}`);
      }
      const directPrivileges = [
        ["SELECT", table.select],
        ["INSERT", table.insert],
        ["UPDATE", table.update],
        ["DELETE", table.delete],
      ].filter(([, granted]) => granted);
      if (directPrivileges.length > 0) {
        violations.push(
          `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
        );
      }
    }
  }

  if (posture.privateRoutines.length === 0) {
    violations.push("opengeni_private has no helper routines");
  }
}

/** The credit policy, plan catalog and signup switches. */
function checkBillingSwitches({ posture, violations, expectedRole }: ContractContext): void {
  // The trial-credit kill switch is operator state. Runtime roles may read it
  // for the gauge (SELECT is optional) but must never append or rewrite it.
  const creditPolicyTable = posture.privateTables.find(
    (table) => table.name === "credit_promotion_policy_revisions",
  );
  const planCatalogTable = posture.privateTables.find(
    (table) => table.name === "subscription_plan_catalog_revisions",
  );
  if (!planCatalogTable?.select)
    violations.push("runtime role cannot read the subscription plan catalog");
  if (
    planCatalogTable &&
    (planCatalogTable.owner === expectedRole ||
      planCatalogTable.insert ||
      planCatalogTable.update ||
      planCatalogTable.delete)
  ) {
    violations.push("runtime role has forbidden write authority on the subscription plan catalog");
  }
  if (!creditPolicyTable) {
    violations.push("credit promotion policy table is missing");
  } else if (!creditPolicyTable.select) {
    violations.push("runtime role cannot read the credit promotion policy");
  }
  if (
    creditPolicyTable &&
    (creditPolicyTable.owner === expectedRole ||
      creditPolicyTable.insert ||
      creditPolicyTable.update ||
      creditPolicyTable.delete)
  ) {
    violations.push("runtime role has forbidden write authority on the credit promotion policy");
  }
  const trialSwitchTable = posture.privateTables.find(
    (table) => table.name === VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE,
  );
  if (
    trialSwitchTable &&
    (trialSwitchTable.owner === expectedRole ||
      trialSwitchTable.insert ||
      trialSwitchTable.update ||
      trialSwitchTable.delete)
  ) {
    violations.push(
      "runtime role has forbidden write authority on the verified signup trial switch",
    );
  }

  // The new-account sign-up switch is operator state too. The API reads it on
  // each sign-up decision but must never append or rewrite it.
  const newSignupsSwitchTable = posture.privateTables.find(
    (table) => table.name === MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE,
  );
  if (
    newSignupsSwitchTable &&
    (newSignupsSwitchTable.owner === expectedRole ||
      newSignupsSwitchTable.insert ||
      newSignupsSwitchTable.update ||
      newSignupsSwitchTable.delete)
  ) {
    violations.push(
      "runtime role has forbidden write authority on the managed auth new signups switch",
    );
  }
}

/** The connection backfill capability. */
function checkConnectionBackfillCapability({ posture, violations }: ContractContext): void {
  const connectionBackfillCapabilityTables = posture.privateTables.filter(
    (table) => table.name === CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE,
  );
  const connectionBackfillCapabilityRoutines = posture.privateRoutines.filter(
    (routine) => routine.name === CONNECTION_TENANCY_BACKFILL_CAPABILITY_PREDICATE_ROUTINE,
  );
  if (connectionBackfillCapabilityTables.length !== 1) {
    violations.push(
      `connection-tenancy backfill capability table ${CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE} is missing or ambiguous`,
    );
  }
  if (connectionBackfillCapabilityRoutines.length !== 1) {
    violations.push(
      `connection-tenancy backfill capability predicate ${CONNECTION_TENANCY_BACKFILL_CAPABILITY_PREDICATE_ROUTINE} is missing or ambiguous`,
    );
  }
  if (
    connectionBackfillCapabilityTables.length === 1 &&
    connectionBackfillCapabilityRoutines.length === 1
  ) {
    const table = connectionBackfillCapabilityTables[0]!;
    const routine = connectionBackfillCapabilityRoutines[0]!;
    if (routine.owner !== table.owner) {
      violations.push(
        `connection-tenancy backfill capability predicate ${routine.name} owner ${routine.owner} does not match table owner ${table.owner}`,
      );
    }
    if (!routine.securityDefiner) {
      violations.push(
        `connection-tenancy backfill capability predicate ${routine.name} is not SECURITY DEFINER`,
      );
    }
    if (!routine.execute) {
      violations.push(
        `runtime role lacks connection-tenancy backfill capability predicate ${routine.name}`,
      );
    }
    if (routine.publicExecute) {
      violations.push(
        `PUBLIC has forbidden connection-tenancy backfill capability predicate ${routine.name}`,
      );
    }
    const directPrivileges = [
      ["SELECT", table.select],
      ["INSERT", table.insert],
      ["UPDATE", table.update],
      ["DELETE", table.delete],
    ].filter(([, granted]) => granted);
    if (directPrivileges.length > 0) {
      violations.push(
        `runtime role has forbidden direct privileges on private table ${table.name}: ${directPrivileges.map(([privilege]) => privilege).join(", ")}`,
      );
    }
  }
}

/** Private tables that exist exactly once with fixed privileges. */
function checkSingletonPrivateTables({
  posture,
  options,
  violations,
  expectedRole,
  targetSchema,
  tableByName,
}: ContractContext): void {
  const publicationTables = posture.privateTables.filter(
    (table) => table.name === SANDBOX_FILE_PUBLICATIONS_TABLE,
  );
  if (publicationTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("sandbox file publication private relation is missing or ambiguous");
  } else {
    const table = publicationTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 2) {
      violations.push("sandbox file publication relation lacks active FORCE-RLS file isolation");
    }
    if (
      table.select ||
      table.insert ||
      table.update ||
      table.delete ||
      table.owner === expectedRole
    ) {
      violations.push("runtime role has forbidden direct sandbox file publication authority");
    }
    const filesOwner = tableByName.get("files")?.owner;
    if (filesOwner && table.owner !== filesOwner)
      violations.push("sandbox file publication owner does not match file authority");
    for (const name of SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES) {
      const routines = posture.privateRoutines.filter((routine) => routine.name === name);
      const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
      const searchPaths = new Set([
        `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
        `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedSchema}, pg_temp`,
      ]);
      if (
        routines.length !== 1 ||
        !routines[0]!.execute ||
        routines[0]!.publicExecute ||
        !routines[0]!.securityDefiner ||
        routines[0]!.owner !== table.owner ||
        !routines[0]!.configuration?.some((configuration) => searchPaths.has(configuration))
      ) {
        violations.push(`sandbox file publication capability ${name} is missing or unsafe`);
      }
    }
  }

  const pinTables = posture.privateTables.filter((table) => table.name === ARTIFACT_PINS_TABLE);
  if (pinTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("artifact pin private relation is missing or ambiguous");
  } else {
    const table = pinTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1)
      violations.push("artifact pin relation lacks active FORCE-RLS workspace isolation");
    if (
      table.select ||
      table.insert ||
      table.update ||
      table.delete ||
      table.truncate ||
      table.references ||
      table.trigger ||
      table.extraPrivileges?.length ||
      table.owner === expectedRole
    )
      violations.push("runtime role has forbidden direct artifact pin authority");
    if (tableByName.get("files")?.owner && table.owner !== tableByName.get("files")!.owner)
      violations.push("artifact pin owner does not match workspace authority");
    const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
    const searchPaths = new Set([
      `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
      `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedSchema}, pg_temp`,
    ]);
    for (const name of ARTIFACT_PIN_RUNTIME_ROUTINES) {
      const routines = posture.privateRoutines.filter((routine) => routine.name === name);
      if (
        routines.length !== 1 ||
        !routines[0]!.execute ||
        routines[0]!.publicExecute ||
        !routines[0]!.securityDefiner ||
        routines[0]!.owner !== table.owner ||
        !routines[0]!.configuration?.some((configuration) => searchPaths.has(configuration))
      )
        violations.push(`artifact pin capability ${name} is missing or unsafe`);
    }
  }

  const slackFileUploadTables = posture.privateTables.filter(
    (table) => table.name === SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
  );
  if (slackFileUploadTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("Slack file upload private relation is missing or ambiguous");
  } else {
    const table = slackFileUploadTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1) {
      violations.push("Slack file upload relation lacks active FORCE-RLS session isolation");
    }
    if (
      !table.select ||
      !table.insert ||
      !table.update ||
      table.delete ||
      table.owner === expectedRole
    ) {
      violations.push("runtime role has unsafe Slack file upload ledger privileges");
    }
    const sessionOwner = tableByName.get("sessions")?.owner;
    if (sessionOwner && table.owner !== sessionOwner)
      violations.push("Slack file upload owner does not match session authority");
  }

  const scheduledSlackMessageTables = posture.privateTables.filter(
    (table) => table.name === SCHEDULED_SLACK_BOT_MESSAGES_TABLE,
  );
  if (scheduledSlackMessageTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("scheduled Slack bot message private relation is missing or ambiguous");
  } else {
    const table = scheduledSlackMessageTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1) {
      violations.push("scheduled Slack bot message relation lacks active FORCE-RLS isolation");
    }
    if (
      table.select ||
      table.insert ||
      table.update ||
      table.delete ||
      table.owner === expectedRole
    ) {
      violations.push("runtime role has forbidden direct scheduled Slack bot message authority");
    }
    const postLedgerOwner = tableByName.get("slack_bot_post_operations")?.owner;
    if (postLedgerOwner && table.owner !== postLedgerOwner)
      violations.push("scheduled Slack bot message owner does not match Slack post authority");
    for (const name of SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES) {
      const routines = posture.privateRoutines.filter((routine) => routine.name === name);
      const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
      const searchPaths = new Set([
        `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
        `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedSchema}, pg_temp`,
      ]);
      if (
        routines.length !== 1 ||
        !routines[0]!.execute ||
        routines[0]!.publicExecute ||
        !routines[0]!.securityDefiner ||
        routines[0]!.owner !== table.owner ||
        !routines[0]!.configuration?.some((configuration) => searchPaths.has(configuration))
      ) {
        violations.push(`scheduled Slack bot message capability ${name} is missing or unsafe`);
      }
    }
  }

  const botAccessTables = posture.privateTables.filter(
    (table) => table.name === ORGANIZATION_SLACK_BOT_ACCESS_TABLE,
  );
  if (botAccessTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("organization Slack bot access relation is missing or ambiguous");
  } else {
    const table = botAccessTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1)
      violations.push("organization Slack bot access lacks active FORCE-RLS isolation");
    if (
      table.select ||
      table.insert ||
      table.update ||
      table.delete ||
      table.truncate ||
      table.references ||
      table.trigger ||
      table.owner === expectedRole
    )
      violations.push("runtime role has forbidden direct organization Slack bot access authority");
    if (table.owner !== scheduledSlackMessageTables[0]?.owner)
      violations.push("organization Slack bot access owner does not match Slack post authority");
  }

  const signupUseCaseTables = posture.privateTables.filter(
    (table) => table.name === ORGANIZATION_SIGNUP_USE_CASES_TABLE,
  );
  if (signupUseCaseTables.length !== 1) {
    if (!options.protectedTables)
      violations.push("organization signup use case private relation is missing or ambiguous");
  } else {
    const table = signupUseCaseTables[0]!;
    if (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1) {
      violations.push("organization signup use case relation lacks active FORCE-RLS isolation");
    }
    if (
      table.select ||
      table.insert ||
      table.update ||
      table.delete ||
      table.owner === expectedRole
    ) {
      violations.push("runtime role has forbidden direct organization signup use case authority");
    }
    const sessionOwner = tableByName.get("sessions")?.owner;
    if (sessionOwner && table.owner !== sessionOwner)
      violations.push("organization signup use case owner does not match session authority");
    const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
    const searchPaths = new Set([
      `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
      `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedSchema}, pg_temp`,
    ]);
    for (const name of ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES) {
      const routines = posture.privateRoutines.filter((routine) => routine.name === name);
      if (
        routines.length !== 1 ||
        !routines[0]!.execute ||
        routines[0]!.publicExecute ||
        !routines[0]!.securityDefiner ||
        routines[0]!.owner !== table.owner ||
        !routines[0]!.configuration?.some((configuration) => searchPaths.has(configuration))
      ) {
        violations.push(`organization signup use case capability ${name} is missing or unsafe`);
      }
    }
  }

  for (const name of ["session_file_attachments", "session_file_read_capabilities"]) {
    const table = posture.privateTables.find((candidate) => candidate.name === name);
    if (!table) {
      if (!options.protectedTables)
        violations.push(`session attachment relation ${name} is missing`);
      continue;
    }
    if (
      table.owner === expectedRole ||
      table.owner !== tableByName.get("files")?.owner ||
      table.select ||
      table.insert ||
      table.update ||
      table.delete
    )
      violations.push(`session attachment relation ${name} has unsafe authority`);
    if (
      name === "session_file_attachments" &&
      (!table.rlsEnabled || !table.rlsForced || !table.rlsActive || (table.policyCount ?? 0) < 1)
    )
      violations.push("session attachment grants lack FORCE-RLS isolation");
    const routines =
      name === "session_file_attachments"
        ? [
            "accept_session_file_attachments(uuid, uuid, uuid, uuid, text, uuid[])",
            "read_session_file_attachments(uuid, uuid, uuid, integer, uuid[], jsonb)",
          ]
        : ["session_file_read_allowed(uuid, uuid, uuid)"];
    for (const signature of routines) {
      const routine = posture.privateRoutines.find((candidate) => candidate.name === signature);
      const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
      const paths =
        name === "session_file_read_capabilities"
          ? ["search_path=pg_catalog, pg_temp"]
          : [
              `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
              `search_path=pg_catalog, ${targetSchema}, pg_temp`,
            ];
      if (
        !routine ||
        !routine.execute ||
        routine.publicExecute ||
        !routine.securityDefiner ||
        routine.owner !== table.owner ||
        !routine.configuration?.some((value) => paths.includes(value))
      )
        violations.push(`session attachment capability ${signature} is missing or unsafe`);
    }
  }

  const archiveImportLedger = posture.privateTables.find(
    (table) => table.name === "session_import_batches",
  );
  if (archiveImportLedger) {
    if (
      archiveImportLedger.owner === expectedRole ||
      archiveImportLedger.owner !== tableByName.get("sessions")?.owner ||
      !archiveImportLedger.rlsEnabled ||
      !archiveImportLedger.rlsForced ||
      !archiveImportLedger.rlsActive ||
      (archiveImportLedger.policyCount ?? 0) < 3 ||
      archiveImportLedger.select ||
      archiveImportLedger.insert ||
      archiveImportLedger.update ||
      archiveImportLedger.delete ||
      archiveImportLedger.truncate ||
      archiveImportLedger.references ||
      archiveImportLedger.trigger
    )
      violations.push("archived import ledger lacks private same-owner FORCE-RLS isolation");
    const quotedSchema = `"${targetSchema.replaceAll('"', '""')}"`;
    const paths = [
      `search_path=pg_catalog, ${quotedSchema}, pg_temp`,
      `search_path=pg_catalog, ${targetSchema}, pg_temp`,
    ];
    for (const signature of [
      "read_archived_session_import_batch(uuid, uuid, uuid, text, text, text)",
      "record_archived_session_import_batch(uuid, uuid, uuid, text, text, text, text, integer, integer)",
    ]) {
      const routine = posture.privateRoutines.find((candidate) => candidate.name === signature);
      if (
        !routine ||
        !routine.execute ||
        routine.publicExecute ||
        !routine.securityDefiner ||
        routine.owner !== archiveImportLedger.owner ||
        !routine.configuration?.some((value) => paths.includes(value))
      )
        violations.push(`archived import capability ${signature} is missing or unsafe`);
    }
  }
}

/** Usage allowance, session limits, model origins and inventory. */
function checkUsageCapabilities({
  posture,
  options,
  violations,
  expectedRole,
  tableByName,
}: ContractContext): void {
  const organizationUsageCapability = posture.privateTables.find(
    (table) => table.name === "organization_usage_read_capabilities",
  );
  const usageAllowanceCapability = posture.privateTables.find(
    (table) => table.name === "usage_allowance_capabilities",
  );
  for (const indexName of ["usage_maintenance_due", "usage_allowance_membership_changes"]) {
    const usageMaintenanceIndex = posture.privateTables.find((table) => table.name === indexName);
    if (
      usageMaintenanceIndex &&
      (usageMaintenanceIndex.owner === expectedRole ||
        usageMaintenanceIndex.owner !== tableByName.get("workspaces")?.owner ||
        usageMaintenanceIndex.select ||
        usageMaintenanceIndex.insert ||
        usageMaintenanceIndex.update ||
        usageMaintenanceIndex.delete ||
        usageMaintenanceIndex.truncate ||
        usageMaintenanceIndex.references ||
        usageMaintenanceIndex.trigger)
    )
      violations.push(
        `usage maintenance index ${indexName} has unsafe owner or direct runtime privileges`,
      );
  }
  if (!options.protectedTables || usageAllowanceCapability) {
    const authorityOwner = tableByName.get("workspaces")?.owner;
    for (const name of RUNTIME_ALLOWANCE_PRIVATE_TABLES) {
      const table = posture.privateTables.find((candidate) => candidate.name === name);
      if (
        !table ||
        table.owner === expectedRole ||
        table.owner !== authorityOwner ||
        !table.rlsEnabled ||
        !table.rlsForced ||
        !table.rlsActive ||
        (table.policyCount ?? 0) < 1 ||
        table.select ||
        table.insert ||
        table.update ||
        table.delete ||
        table.truncate ||
        table.references ||
        table.trigger
      ) {
        violations.push(`usage allowance private table ${name} is missing or unsafe`);
      }
    }
  }
  if (
    usageAllowanceCapability &&
    (usageAllowanceCapability.owner === expectedRole ||
      usageAllowanceCapability.owner !==
        posture.privateTables.find((table) => table.name === "workspace_usage_allowances")?.owner ||
      usageAllowanceCapability.select ||
      usageAllowanceCapability.insert ||
      usageAllowanceCapability.update ||
      usageAllowanceCapability.delete)
  ) {
    violations.push("usage allowance capability has unsafe owner or direct runtime privileges");
  }
  const allowanceAttribution = posture.privateTables.find(
    (table) => table.name === "usage_allowance_attribution_receipts",
  );
  if (
    allowanceAttribution &&
    (allowanceAttribution.owner !==
      posture.privateTables.find((table) => table.name === "workspace_usage_allowances")?.owner ||
      !allowanceAttribution.rlsEnabled ||
      !allowanceAttribution.rlsForced ||
      !allowanceAttribution.rlsActive)
  ) {
    violations.push("usage allowance attribution receipts lack same-owner FORCE-RLS isolation");
  }
  const sessionUsageLimitCapability = posture.privateTables.find(
    (table) => table.name === "session_usage_limit_capabilities",
  );
  if (!options.protectedTables || sessionUsageLimitCapability) {
    const authorityOwner = tableByName.get("workspaces")?.owner;
    for (const name of RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES) {
      const table = posture.privateTables.find((candidate) => candidate.name === name);
      if (
        !table ||
        table.owner === expectedRole ||
        table.owner !== authorityOwner ||
        !table.rlsEnabled ||
        !table.rlsForced ||
        !table.rlsActive ||
        (table.policyCount ?? 0) < 1 ||
        table.select ||
        table.insert ||
        table.update ||
        table.delete ||
        table.truncate ||
        table.references ||
        table.trigger
      ) {
        violations.push(`session usage limit private table ${name} is missing or unsafe`);
      }
    }
    if (
      !sessionUsageLimitCapability ||
      sessionUsageLimitCapability.owner === expectedRole ||
      sessionUsageLimitCapability.owner !== authorityOwner ||
      sessionUsageLimitCapability.select ||
      sessionUsageLimitCapability.insert ||
      sessionUsageLimitCapability.update ||
      sessionUsageLimitCapability.delete ||
      sessionUsageLimitCapability.truncate
    ) {
      violations.push(
        "session usage limit capability has unsafe owner or direct runtime privileges",
      );
    }
  }
  const nativeOriginCapability = posture.privateTables.find(
    (table) => table.name === "modal_native_origin_read_capabilities",
  );
  const nativeOriginRoutineInstalled = posture.targetRoutines.some(
    (routine) => routine.name === "lock_live_native_original_origin_v2(jsonb)",
  );
  if (
    (nativeOriginRoutineInstalled || nativeOriginCapability) &&
    (!nativeOriginCapability ||
      nativeOriginCapability.owner === expectedRole ||
      nativeOriginCapability.owner !== tableByName.get("sessions")?.owner ||
      nativeOriginCapability.owner !== tableByName.get("organization_memberships")?.owner ||
      !nativeOriginCapability.rlsEnabled ||
      !nativeOriginCapability.rlsForced ||
      !nativeOriginCapability.rlsActive ||
      nativeOriginCapability.select ||
      nativeOriginCapability.insert ||
      nativeOriginCapability.update ||
      nativeOriginCapability.delete ||
      nativeOriginCapability.truncate ||
      nativeOriginCapability.references ||
      nativeOriginCapability.trigger)
  )
    violations.push("Native LIVE-origin read capability has unsafe owner, RLS or privileges");
  const modalInventoryCapability = posture.privateTables.find(
    (table) => table.name === "modal_inventory_read_capabilities",
  );
  if (modalInventoryCapability) {
    const capability = modalInventoryCapability;
    const inventory = posture.privateRoutines.find(
      (routine) => routine.name === "list_live_modal_sandbox_leases()",
    );
    if (
      capability.owner === expectedRole ||
      capability.owner !== tableByName.get("sandbox_leases")?.owner ||
      capability.select ||
      capability.insert ||
      capability.update ||
      capability.delete ||
      !inventory?.execute ||
      !inventory.securityDefiner ||
      inventory.publicExecute ||
      inventory.owner !== capability.owner ||
      !pinsCatalogSearchPath(inventory.configuration)
    ) {
      violations.push("Modal inventory capability has unsafe owner, ACL or runtime privileges");
    }
    const createInventory = posture.privateRoutines.find(
      (routine) => routine.name === "list_pending_modal_provider_creates()",
    );
    if (
      createInventory &&
      (!createInventory.execute ||
        createInventory.publicExecute ||
        !createInventory.securityDefiner ||
        createInventory.owner !== capability.owner ||
        !pinsCatalogSearchPath(createInventory.configuration))
    ) {
      violations.push("Modal create inventory has unsafe owner, ACL or runtime privileges");
    }
    const enrollmentInventory = posture.privateRoutines.find(
      (routine) => routine.name === "list_stale_compute_sandbox_enrollments(uuid)",
    );
    if (
      enrollmentInventory &&
      (!enrollmentInventory.execute ||
        enrollmentInventory.publicExecute ||
        !enrollmentInventory.securityDefiner ||
        enrollmentInventory.owner !== capability.owner ||
        !pinsCatalogSearchPath(enrollmentInventory.configuration))
    ) {
      violations.push("Compute enrollment inventory has unsafe owner, ACL or runtime privileges");
    }
  }
  if (organizationUsageCapability) {
    const capability = organizationUsageCapability;
    if (
      capability.owner === expectedRole ||
      capability.owner !== tableByName.get("usage_events")?.owner ||
      capability.select ||
      capability.insert ||
      capability.update ||
      capability.delete
    ) {
      violations.push(
        "organization usage capability has unsafe owner or direct runtime privileges",
      );
    }
    const aggregateRoutine = posture.privateRoutines.find(
      (routine) =>
        routine.name ===
        "organization_usage_summary(uuid, timestamp with time zone, timestamp with time zone, text, uuid, boolean)",
    );
    if (
      !aggregateRoutine ||
      !aggregateRoutine.securityDefiner ||
      !aggregateRoutine.execute ||
      aggregateRoutine.publicExecute ||
      aggregateRoutine.owner !== capability.owner
    ) {
      violations.push("organization usage aggregate capability is missing or unsafe");
    }
  }
}

/** Site cancellation and model call facts. */
function checkSiteCancellationAndModelFacts({
  posture,
  options,
  violations,
  expectedRole,
  tableByName,
  safeSearchPath,
}: ContractContext): void {
  const siteCancellation = posture.privateTables.find(
    (table) => table.name === SITE_CANCELLATION_CAPABILITY_TABLE,
  );
  const siteCancellationPredicate = posture.targetRoutines.filter(
    (routine) => routine.name === SITE_CANCELLATION_PREDICATE,
  );
  const siteCancellationRoutines = posture.privateRoutines.filter((routine) =>
    (SITE_CANCELLATION_PRIVATE_ROUTINES as readonly string[]).includes(routine.name),
  );
  // Require the current production contract; reduced fixture/embedding inventories
  // may omit Sites, but any installed half must satisfy the complete capability.
  if (
    !options.protectedTables ||
    siteCancellation ||
    siteCancellationPredicate.length ||
    siteCancellationRoutines.length
  ) {
    if (
      !siteCancellation ||
      siteCancellation.owner === expectedRole ||
      siteCancellation.owner !== tableByName.get("sessions")?.owner ||
      siteCancellation.select ||
      siteCancellation.insert ||
      siteCancellation.update ||
      siteCancellation.delete ||
      siteCancellation.truncate ||
      siteCancellation.references ||
      siteCancellation.trigger
    )
      violations.push("Site cancellation capability ledger is missing or unsafe");
    const predicate = siteCancellationPredicate[0];
    if (
      siteCancellationPredicate.length !== 1 ||
      !predicate?.securityDefiner ||
      !predicate.execute ||
      !predicate.publicExecute ||
      predicate.owner !== siteCancellation?.owner ||
      !pinsCatalogSearchPath(predicate.configuration)
    )
      violations.push("Site cancellation policy predicate is missing or unsafe");
    for (const name of SITE_CANCELLATION_PRIVATE_ROUTINES) {
      const matches = siteCancellationRoutines.filter((routine) => routine.name === name);
      const routine = matches[0];
      if (
        matches.length !== 1 ||
        !routine?.securityDefiner ||
        !routine.execute ||
        routine.publicExecute ||
        routine.owner !== siteCancellation?.owner ||
        !(name.startsWith("end_")
          ? pinsCatalogSearchPath(routine.configuration)
          : safeSearchPath(routine))
      )
        violations.push(`Site cancellation routine ${name} is missing or unsafe`);
    }
  }
  const modelCallFactsOwner = tableByName.get("model_call_facts")?.owner;
  const modelFactCapabilityRoutines = new Set(
    options.modelFactCapabilityRoutines ?? MODEL_FACT_CAPABILITY_ROUTINES.map(([name]) => name),
  );
  if (modelCallFactsOwner !== undefined) {
    for (const [name, violation] of MODEL_FACT_CAPABILITY_ROUTINES) {
      const matches = posture.privateRoutines.filter((routine) => routine.name === name);
      // An older binary does not require a later additive capability, but any
      // installed capability must retain the same owner and ACL safety contract.
      if (matches.length === 0 && !modelFactCapabilityRoutines.has(name)) continue;
      const routine = matches[0];
      if (
        matches.length !== 1 ||
        !routine?.securityDefiner ||
        !routine.execute ||
        routine.publicExecute ||
        routine.owner !== modelCallFactsOwner
      ) {
        violations.push(violation);
      }
    }
  }
}

/** Every private routine is declared, hardened and exactly as executable as declared. */
function checkPrivateRoutines({
  posture,
  options,
  violations,
  expectedRole,
  targetSchema,
  tableByName,
  definerTableByName,
  notYetCreatedTables,
  notYetCreatedRoutines,
}: ContractContext): void {
  const integrationRoutine = [
    [
      "resolve_organization_credential_provider_v1(uuid, uuid)",
      "organization_credential_providers",
      true,
    ],
    [
      "resolve_integration_initiating_human_v1(uuid, uuid, text, uuid)",
      "external_identities",
      true,
    ],
    [
      "integration_webhook_payload_v1(uuid, uuid, uuid, text, uuid, uuid, bigint, timestamp with time zone, jsonb, text)",
      "session_turns",
      false,
    ],
    ["enqueue_organization_webhook_deliveries_v1()", "organization_webhook_deliveries", true],
    [
      "claim_organization_webhook_deliveries_v1(uuid, integer, integer)",
      "organization_webhook_deliveries",
      true,
    ],
    [
      "settle_organization_webhook_delivery_v1(uuid, uuid, integer, text, integer)",
      "organization_webhook_deliveries",
      true,
    ],
    [
      "prune_organization_webhook_deliveries_v1(integer, integer)",
      "organization_webhook_deliveries",
      true,
    ],
  ] as const;
  const quotedIntegrationSchema = `"${targetSchema.replaceAll('"', '""')}"`;
  const integrationSearchPaths = [
    `search_path=pg_catalog, ${quotedIntegrationSchema}, pg_temp`,
    `search_path=pg_catalog, ${/^[a-z_][a-z0-9_]*$/.test(targetSchema) ? targetSchema : quotedIntegrationSchema}, pg_temp`,
  ];
  // Read-only maintenance work checks hold exactly the authority of the claim
  // each previews. Once that claim exists, its check must too, so a cadence
  // never silently loses the ability to see work.
  for (const [name, claimName, claimSchema] of MAINTENANCE_WORK_PROBE_ROUTINES) {
    const claim = (
      claimSchema === "target" ? posture.targetRoutines : posture.privateRoutines
    ).find((entry) => entry.name === claimName);
    if (!claim) continue;
    const matches = posture.privateRoutines.filter((routine) => routine.name === name);
    const routine = matches[0];
    if (
      matches.length !== 1 ||
      !routine ||
      routine.owner !== claim.owner ||
      !routine.securityDefiner ||
      routine.publicExecute ||
      !routine.execute ||
      !pinsCatalogSearchPath(routine.configuration)
    ) {
      violations.push(`maintenance work check ${name} is missing or has unsafe posture`);
    }
  }
  if (
    !options.protectedTables ||
    posture.privateTables.some((table) => MAINTENANCE_PROBE_TABLES.includes(table.name))
  ) {
    const owner = tableByName.get("workspaces")?.owner;
    for (const name of MAINTENANCE_PRIVATE_TABLES) {
      const table = posture.privateTables.find((candidate) => candidate.name === name);
      if (!table && notYetCreatedTables.has(`opengeni_private.${name}`)) continue;
      if (
        !table ||
        table.owner !== owner ||
        table.owner === expectedRole ||
        table.select ||
        table.insert ||
        table.update ||
        table.delete ||
        table.truncate ||
        table.references ||
        table.trigger
      ) {
        violations.push(`maintenance probe index ${name} is missing or accessible to runtime`);
      }
    }
    for (const name of MAINTENANCE_PROBE_OWNER_ROUTINES) {
      const routine = posture.privateRoutines.find((candidate) => candidate.name === name);
      if (!routine && notYetCreatedRoutines.has(name.slice(0, name.indexOf("(")))) continue;
      // 1866 and 1931 pin each of them to `pg_catalog, <data schema>, pg_temp`.
      if (
        !routine ||
        routine.owner !== owner ||
        routine.execute ||
        routine.publicExecute ||
        !routine.configuration?.some((value) => integrationSearchPaths.includes(value))
      ) {
        violations.push(`maintenance probe helper ${name} is missing or unsafe`);
      }
    }
    for (const name of [
      "maintenance_claim_active(text, text)",
      "maintenance_title_event_visible(text, uuid)",
    ]) {
      const capability = posture.privateRoutines.find((routine) => routine.name === name);
      if (
        !capability ||
        capability.owner !== owner ||
        !capability.securityDefiner ||
        !capability.execute ||
        capability.publicExecute ||
        !pinsCatalogSearchPath(capability.configuration)
      ) {
        violations.push(`maintenance claim predicate ${name} is missing or unsafe`);
      }
    }
  }
  if (tableByName.has("organization_credential_providers")) {
    for (const [name] of integrationRoutine) {
      if (posture.privateRoutines.filter((routine) => routine.name === name).length !== 1) {
        violations.push(`integration routine ${name} is missing or ambiguous`);
      }
    }
  }
  for (const routine of posture.privateRoutines) {
    if (routine.owner === expectedRole) {
      violations.push(`runtime role owns private routine ${routine.name}`);
    }
    if (!DECLARED_PRIVATE_ROUTINES.has(routine.name)) {
      violations.push(...unknownRoutineViolations(routine, "opengeni_private", expectedRole));
    }
    if (RUNTIME_DEFINER_ROUTINE_NAMES.has(routine.name)) {
      violations.push(
        ...runtimeDefinerRoutineViolations(routine, definerTableByName, targetSchema),
      );
    }
    if (routine.name === SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE) {
      if (
        !routine.execute ||
        routine.publicExecute ||
        !routine.securityDefiner ||
        !pinsCatalogSearchPath(routine.configuration) ||
        [
          "managed_accounts",
          "organization_plans",
          "plan_credit_periods",
          "credit_ledger_entries",
        ].some((name) => routine.owner !== tableByName.get(name)?.owner)
      ) {
        violations.push("subscription plan maintenance inventory has unsafe capability posture");
      }
    }
    if (
      routine.name === SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE &&
      (!routine.execute ||
        routine.publicExecute ||
        routine.securityDefiner ||
        !pinsCatalogSearchPath(routine.configuration) ||
        routine.owner !== tableByName.get("managed_accounts")?.owner)
    ) {
      violations.push("subscription plan Free anniversary helper has unsafe capability posture");
    }
    if (
      routine.name === "list_pending_child_terminal_wake_repairs_v1(integer, uuid, uuid)" ||
      routine.name === "list_exhausted_scheduled_tasks(integer)" ||
      routine.name === "list_scheduled_task_schedule_reconciliations(integer)" ||
      routine.name === "list_quiescence_receipt_wake_repairs_v1(integer, uuid, uuid)"
    ) {
      const dispatcher = posture.privateRoutines.find(
        (entry) => entry.name === "claim_session_workflow_wakes(integer)",
      );
      if (
        !dispatcher ||
        routine.owner !== dispatcher.owner ||
        !routine.securityDefiner ||
        routine.publicExecute ||
        !routine.execute ||
        !pinsCatalogSearchPath(routine.configuration)
      ) {
        violations.push(
          `wake repair inventory ${routine.name} has unsafe dispatcher capability posture`,
        );
      }
    }
    const integrationContract = integrationRoutine.find(([name]) => name === routine.name);
    if (integrationContract) {
      const [, tableName, definer] = integrationContract;
      if (
        routine.publicExecute ||
        (!routine.execute && routine.triggerCallable !== true) ||
        routine.securityDefiner !== definer ||
        routine.owner !== tableByName.get(tableName)?.owner ||
        !routine.configuration?.some((value) => integrationSearchPaths.includes(value))
      ) {
        violations.push(
          `integration routine ${routine.name} has unsafe execution, ownership or search path`,
        );
      }
    }
    if (
      routine.name === "wake_teams_route_for_session_event()" &&
      (routine.execute ||
        routine.publicExecute ||
        routine.securityDefiner ||
        routine.owner !== tableByName.get("teams_bot_routes")?.owner ||
        !routine.configuration?.some((value) => integrationSearchPaths.includes(value)))
    )
      violations.push("Teams wake trigger has unsafe execution, ownership or search path");
    if (
      ["sync_usage_maintenance_due()", "arm_usage_allowances_for_membership()"].includes(
        routine.name,
      ) &&
      (routine.execute ||
        routine.publicExecute ||
        !routine.securityDefiner ||
        routine.owner !== tableByName.get("workspaces")?.owner ||
        !routine.configuration?.some((value) =>
          [
            "search_path=pg_catalog, pg_temp",
            `search_path=pg_catalog, ${targetSchema}, pg_temp`,
            `search_path=pg_catalog, ${quotedIntegrationSchema}, pg_temp`,
          ].includes(value),
        ))
    )
      violations.push(`usage maintenance helper ${routine.name} has unsafe posture`);
    if (
      ["validate_mcp_account_bindings(jsonb, jsonb)", "fence_mcp_account_bindings()"].includes(
        routine.name,
      )
    ) {
      if (routine.execute || routine.publicExecute) {
        violations.push(
          `runtime or PUBLIC has forbidden EXECUTE on MCP account binding internal routine ${routine.name}`,
        );
      }
      if (routine.owner !== tableByName.get("session_turns")?.owner) {
        violations.push(
          `MCP account binding internal routine ${routine.name} owner does not match turn owner`,
        );
      }
      if (routine.securityDefiner !== (routine.name === "fence_mcp_account_bindings()")) {
        violations.push(
          `MCP account binding internal routine ${routine.name} has unsafe execution mode`,
        );
      }
    }
    if (
      routine.name === "read_sender_connection(uuid, uuid, uuid, text)" &&
      (routine.execute || routine.publicExecute)
    ) {
      violations.push("runtime or PUBLIC can call the internal sender connection reader");
    }
    if (
      [
        "guard_mcp_operation_immutable()",
        "mcp_operation_command_scoped(jsonb, text, jsonb)",
      ].includes(routine.name)
    ) {
      if (routine.execute || routine.publicExecute) {
        violations.push(
          `runtime or PUBLIC has forbidden EXECUTE on MCP operation internal routine ${routine.name}`,
        );
      }
      if (routine.owner !== tableByName.get("mcp_operations")?.owner) {
        violations.push(
          `MCP operation internal routine ${routine.name} owner does not match ledger owner`,
        );
      }
    }
    if (
      [
        "guard_workspace_owned_skill_head_delete()",
        "guard_workspace_owned_skill_history_delete()",
      ].includes(routine.name) &&
      (routine.execute || routine.publicExecute)
    ) {
      violations.push(
        `runtime or PUBLIC has forbidden EXECUTE on Skill cascade guard ${routine.name}`,
      );
    }
    if (!routine.execute && runtimeRequiresPrivateRoutineExecute(routine)) {
      violations.push(`runtime role lacks EXECUTE on private routine ${routine.name}`);
    }
  }
  for (const name of RUNTIME_DEFINER_ROUTINES) {
    if (
      RUNTIME_DEFINER_ROUTINE_TABLES[name].every((table) => definerTableByName.has(table)) &&
      posture.privateRoutines.filter((routine) => routine.name === name).length !== 1 &&
      !(
        notYetCreatedRoutines.has(name.slice(0, name.indexOf("("))) &&
        !posture.privateRoutines.some((routine) => routine.name === name)
      )
    ) {
      violations.push(`runtime definer ${name} is missing or ambiguous`);
    }
  }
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
