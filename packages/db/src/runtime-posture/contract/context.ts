import {
  declaresExactly,
  heldTableRights,
  runtimeAccessKey,
  untrustedRuntimeAccessContract,
} from "../access-contract";
import { DECLARED_TARGET_TABLES } from "../declarations";
import { COLUMN_DENIED_PRIVATE_TABLES, DECLARED_PRIVATE_TABLES } from "../private-tables";
import { RETIRING_FEATURE_TABLES } from "../retiring-features";
import {
  DECLARED_TARGET_ROUTINES,
  declaredDefinerIsSafe,
  securelyShapedUnknownTable,
} from "../routine-privileges";
import {
  FORCE_RLS_TABLES,
  FULL_DML_PRIVILEGES,
  PROTECTED_NO_DIRECT_DML_TABLES,
  RUNTIME_TABLE_PRIVILEGES,
  SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES,
} from "../tables";
import {
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
} from "../target-schema-routines";
import type {
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimePrivateTablePosture,
  RuntimeRoutinePosture,
  RuntimeTablePosture,
} from "../types";

/** The posture as it is judged, with the violations found so far. */
export function contractBasis(catalogPosture: RuntimeDatabasePosture) {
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
  const retiringScopedKnowledgePresent = posture.tables.some((table) =>
    (RETIRING_FEATURE_TABLES.scopedKnowledge as readonly string[]).includes(table.name),
  );
  return {
    posture,
    identity,
    violations,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
    retiringScopedKnowledgePresent,
  };
}

export type ContractBasis = ReturnType<typeof contractBasis>;

/** What every check reads: the posture, the options and what follows from both. */
export function contractContext(
  {
    posture,
    identity,
    violations,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
    retiringScopedKnowledgePresent,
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
  // Rows count only while the runtime cannot write them.
  const accessContractProblem = untrustedRuntimeAccessContract(posture, expectedRole);
  const accessContractOwner = accessContractProblem
    ? undefined
    : posture.tables.find((table) => table.name === "sessions")?.owner;
  const declaredAccess = new Map(
    (accessContractProblem ? [] : (posture.runtimeAccessDeclarations ?? [])).map((declaration) => [
      runtimeAccessKey(declaration),
      declaration,
    ]),
  );
  const accessSchema = (schema: string) =>
    schema === "opengeni_private" ? ("opengeni_private" as const) : ("target" as const);
  /**
   * A table newer than this binary: its runtime row rights, if any, are exactly
   * the declared ones. TRUNCATE and the like cannot be declared; they are
   * refused by name.
   */
  const rowRightsAreDeclared = (
    table: RuntimeTablePosture | RuntimePrivateTablePosture,
    schema: string,
  ) => {
    const held = heldTableRights(table).filter((right) =>
      FULL_DML_PRIVILEGES.some((privilege) => right.split(" ")[0] === privilege),
    );
    if (held.length === 0) return true;
    const key = runtimeAccessKey({
      kind: "table",
      schema: accessSchema(schema),
      name: table.name,
    });
    return declaresExactly(declaredAccess.get(key), held);
  };
  /** A definer newer than this binary: declared for the runtime, and safe by its own shape. */
  const isDeclaredDefiner = (routine: RuntimeRoutinePosture, schema: string) => {
    const key = runtimeAccessKey({
      kind: "routine",
      schema: accessSchema(schema),
      name: routine.name,
    });
    return (
      declaredAccess.get(key)?.rights.includes("EXECUTE") === true &&
      declaredDefinerIsSafe(routine, accessContractOwner, targetSchema)
    );
  };
  const toleratedUnknownTables = new Set(
    posture.tables
      .filter(
        (table) =>
          !knownTables.has(table.name) &&
          securelyShapedUnknownTable(table, expectedRole) &&
          rowRightsAreDeclared(table, targetSchema),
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
  const notYetCreatedSubscriptionRoutines = new Set(
    options.subscriptionRoutinesCreatedByLaterMigrations ?? [],
  );
  return {
    posture,
    options,
    violations,
    identity,
    retiringSubscriptionPresent,
    retiringVariableSetsPresent,
    retiringScopedKnowledgePresent,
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
    accessContractProblem,
    rowRightsAreDeclared,
    isDeclaredDefiner,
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
    notYetCreatedSubscriptionRoutines,
  };
}

export type ContractContext = ReturnType<typeof contractContext>;
