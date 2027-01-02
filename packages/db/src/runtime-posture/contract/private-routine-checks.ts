import { DECLARED_PRIVATE_ROUTINES, RUNTIME_DEFINER_ROUTINE_NAMES } from "../declarations";
import {
  MAINTENANCE_PRIVATE_TABLES,
  MAINTENANCE_PROBE_OWNER_ROUTINES,
  MAINTENANCE_PROBE_TABLES,
  MAINTENANCE_WORK_PROBE_ROUTINES,
  SUBSCRIPTION_PLAN_FREE_ANNIVERSARY_ROUTINE,
  SUBSCRIPTION_PLAN_MAINTENANCE_INVENTORY_ROUTINE,
} from "../maintenance-probes";
import {
  pinsCatalogSearchPath,
  runtimeDefinerRoutineViolations,
  runtimeRequiresPrivateRoutineExecute,
  unknownRoutineViolations,
} from "../routine-privileges";
import { RUNTIME_DEFINER_ROUTINES, RUNTIME_DEFINER_ROUTINE_TABLES } from "../runtime-routines";
import {
  SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES,
  SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
  SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES,
  SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES,
  SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES,
} from "../subscription-objects";
import type { ContractContext } from "./context";

/** The subscription precursor routines are hardened and owner-only ones stay closed. */
export function checkPrecursorRoutines({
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
export function checkPrivateRoutineOwners({
  posture,
  violations,
  targetSchema,
  tableByName,
  privateSchemaOwner,
  quotedTargetSchema,
  precursorSearchPaths,
  privateRoutinePresent,
  notYetCreatedSubscriptionRoutines,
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
        matches.length === 0 &&
        notYetCreatedSubscriptionRoutines.has(signature.slice(0, signature.indexOf("(")))
      )
        continue;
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

/** Every private routine is declared, hardened and exactly as executable as declared. */
export function checkPrivateRoutines({
  posture,
  options,
  violations,
  expectedRole,
  targetSchema,
  tableByName,
  definerTableByName,
  notYetCreatedTables,
  notYetCreatedRoutines,
  isDeclaredDefiner,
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
      const declared = isDeclaredDefiner(routine, "opengeni_private");
      violations.push(
        ...unknownRoutineViolations(routine, "opengeni_private", expectedRole, declared),
      );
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
