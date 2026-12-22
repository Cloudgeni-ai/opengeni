import {
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_PREDICATE_ROUTINE,
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE,
  DOCUMENT_MIGRATION_CAPABILITY_PREDICATE_ROUTINE,
  DOCUMENT_MIGRATION_CAPABILITY_TABLE,
  MODEL_FACT_CAPABILITY_ROUTINES,
  PERSONAL_DOCUMENT_CAPABILITY_PREDICATE_ROUTINE,
  PERSONAL_DOCUMENT_CAPABILITY_TABLE,
  PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SITE_CANCELLATION_CAPABILITY_TABLE,
  SITE_CANCELLATION_PREDICATE,
  SITE_CANCELLATION_PRIVATE_ROUTINES,
} from "../authority-routines";
import {
  RUNTIME_ALLOWANCE_PRIVATE_TABLES,
  RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES,
} from "../private-tables";
import { pinsCatalogSearchPath } from "../routine-privileges";
import type { ContractContext } from "./context";

/** The personal resource capability. */
export function checkPersonalResourceCapability({ posture, violations }: ContractContext): void {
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
export function checkPersonalDocumentCapability({ posture, violations }: ContractContext): void {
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
export function checkDocumentMigrationCapability({ posture, violations }: ContractContext): void {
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
export function checkScheduledCapability({ posture, violations }: ContractContext): void {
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

/** The connection backfill capability. */
export function checkConnectionBackfillCapability({ posture, violations }: ContractContext): void {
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

/** Usage allowance, session limits, model origins and inventory. */
export function checkUsageCapabilities({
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
export function checkSiteCancellationAndModelFacts({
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
