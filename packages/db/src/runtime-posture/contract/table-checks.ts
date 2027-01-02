import {
  ARTIFACT_PINS_TABLE,
  ARTIFACT_PIN_RUNTIME_ROUTINES,
  MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE,
  ORGANIZATION_SIGNUP_USE_CASES_TABLE,
  ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES,
  ORGANIZATION_SLACK_BOT_ACCESS_TABLE,
  RETIRING_FEATURE_TABLE_NAMES,
  SANDBOX_FILE_PUBLICATIONS_TABLE,
  SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES,
  SCHEDULED_SLACK_BOT_MESSAGES_TABLE,
  SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES,
  SCOPED_COMPUTE_CAPABILITY_PREDICATE_ROUTINE,
  SCOPED_COMPUTE_CAPABILITY_TABLE,
  SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
  VARIABLE_SET_CAPABILITY_PREDICATE_ROUTINE,
  VARIABLE_SET_CAPABILITY_TABLE,
  VAULT_CAPABILITY_PREDICATE_ROUTINE,
  VAULT_CAPABILITY_TABLE,
  VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE,
} from "../authority-routines";
import { difference } from "../inspection";
import {
  SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE,
  SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE,
} from "../maintenance-probes";
import { DECLARED_PRIVATE_TABLES, RUNTIME_ACCESS_CONTRACT_TABLE } from "../private-tables";
import { securelyShapedUnknownTable } from "../routine-privileges";
import { FULL_DML_PRIVILEGES, RUNTIME_UPDATE_COLUMNS } from "../tables";
import type { ContractContext } from "./context";

/** The runtime access contract exists, and the runtime can only read it. */
export function checkRuntimeAccessContract({
  posture,
  options,
  violations,
  accessContractProblem,
  notYetCreatedTables,
}: ContractContext): void {
  const present = posture.privateTables.some(({ name }) => name === RUNTIME_ACCESS_CONTRACT_TABLE);
  const mayBeAbsent =
    options.protectedTables !== undefined ||
    notYetCreatedTables.has(`opengeni_private.${RUNTIME_ACCESS_CONTRACT_TABLE}`);
  if (accessContractProblem && (present || !mayBeAbsent)) violations.push(accessContractProblem);
}

/** Every private table is declared, with exactly its declared privileges. */
export function checkPrivateTableDeclarations({
  posture,
  options,
  violations,
  expectedRole,
  rowRightsAreDeclared,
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
        !rowRightsAreDeclared(table, "opengeni_private") ||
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

/** Every table is protected by row security, readable by the runtime, or tolerated. */
export function checkTableClassification({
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
export function checkTablePrivileges({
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

/** Rules that hold only when the whole protected set is judged. */
export function checkFullProtectedSet({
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
export function checkBillingSwitches({ posture, violations, expectedRole }: ContractContext): void {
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

/** Private tables that exist exactly once with fixed privileges. */
export function checkSingletonPrivateTables({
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
