import {
  ADDITIONAL_ORGANIZATION_CREATION_AUTHORITY_TABLES,
  ADDITIONAL_ORGANIZATION_CREATION_ROUTINE,
  CANONICAL_HUMAN_IDENTITY_AUTHORITY_TABLES,
  CANONICAL_HUMAN_IDENTITY_ROUTINES,
  COMPANY_PROFILE_AGENT_ADMIN_AUTHORITY_TABLES,
  COMPANY_PROFILE_AGENT_ADMIN_ROUTINES,
  DOCUMENT_MIGRATION_AUTHORITY_ROUTINES,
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
  MANAGED_AUTH_SESSION_SET_AUTHORITY_TABLES,
  MANAGED_AUTH_SESSION_SET_ROUTINES,
  MANAGED_HUMAN_PERSONAL_WORKSPACE_AUTHORITY_TABLES,
  MANAGED_HUMAN_PERSONAL_WORKSPACE_ROUTINE,
  MCP_OPERATION_AUTHORITY_TABLES,
  MCP_OPERATION_CAPABILITY_ROUTINE,
  ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES,
  ORGANIZATION_MEMBERSHIP_LIFECYCLE_ROUTINES,
  ORGANIZATION_PRIVATE_SESSION_ROUTINES,
  ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES,
  ORGANIZATION_RECOVERY_AUTHORITY_TABLES,
  ORGANIZATION_RECOVERY_ROUTINES,
  PERSONAL_DOCUMENT_AUTHORITY_ROUTINES,
  PERSONAL_GITHUB_REPOSITORY_AUTHORITY_ROUTINES,
  PERSONAL_GITHUB_REPOSITORY_AUTHORITY_TABLES,
  PREFERENCE_KNOWLEDGE_PROPOSAL_AUTHORITY_TABLES,
  PREFERENCE_KNOWLEDGE_PROPOSAL_ROUTINE,
  RETIRING_SCOPED_KNOWLEDGE_ROUTINES,
  RETIRING_SUBSCRIPTION_TARGET_ROUTINES,
  RETIRING_VARIABLE_SET_ROUTINES,
  SCOPED_COMPUTE_AUTHORITY_ROUTINES,
  SESSION_AUTHORITY_ROUTINES,
  VARIABLE_SET_AUTHORITY_ROUTINES,
  VAULT_RUNTIME_ROUTINES,
  VAULT_TABLES,
} from "../authority-routines";
import {
  RUNTIME_ALLOWANCE_PRIVATE_TABLES,
  RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES,
} from "../private-tables";
import { unknownRoutineViolations } from "../routine-privileges";
import {
  CLAUDE_SNAPSHOT_VALIDATOR_ROUTINE,
  XAI_SNAPSHOT_VALIDATOR_ROUTINE,
} from "../subscription-objects";
import {
  RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINE_SET,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINE_SET,
} from "../target-schema-routines";
import type { RuntimeTablePosture } from "../types";
import {
  BILLING_SUBSCRIPTION_OPERATION_ROUTINES,
  SESSION_USAGE_LIMIT_RUNTIME_ROUTINES,
  SUBSCRIPTION_PLAN_RUNTIME_ROUTINES,
  UNIFIED_KNOWLEDGE_AUTHORITY_TABLES,
  UNIFIED_KNOWLEDGE_ROUTINE_SET,
} from "../usage-allowance-routines";
import type { ContractContext } from "./context";

/** The application schema's routines. */
export function checkTargetRoutines({
  posture,
  options,
  violations,
  retiringSubscriptionPresent,
  retiringVariableSetsPresent,
  retiringScopedKnowledgePresent,
  expectedRole,
  targetSchema,
  targetSchemaCapabilityRoutines,
  targetSchemaForbiddenRoutines,
  knownTargetRoutines,
  tableByName,
  targetSchemaOwner,
  notYetCreatedTargetRoutines,
  isDeclaredDefiner,
}: ContractContext): void {
  for (const routine of posture.targetRoutines) {
    if (!knownTargetRoutines.has(routine.name)) {
      const declared = isDeclaredDefiner(routine, targetSchema);
      violations.push(...unknownRoutineViolations(routine, targetSchema, expectedRole, declared));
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
    if (
      matches.length === 0 &&
      !retiringScopedKnowledgePresent &&
      RETIRING_SCOPED_KNOWLEDGE_ROUTINES.has(expectedRoutine)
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
