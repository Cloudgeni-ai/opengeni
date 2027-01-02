import { describe, expect, test } from "bun:test";

import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import {
  FORCE_RLS_TABLES,
  NON_RLS_RUNTIME_TABLES,
  PROTECTED_NO_DIRECT_DML_TABLES,
  RUNTIME_DML_TABLES,
  RUNTIME_FULL_DML_TABLES,
  RUNTIME_READ_INSERT_TABLES,
  RUNTIME_READ_INSERT_UPDATE_TABLES,
  RUNTIME_READ_ONLY_TABLES,
  RUNTIME_READ_UPDATE_DELETE_TABLES,
  RUNTIME_READ_UPDATE_TABLES,
  RUNTIME_TABLE_PRIVILEGES,
} from "../src/runtime-posture/tables";
import {
  RUNTIME_ACCESS_CONTRACT_TABLE,
  RUNTIME_ALLOWANCE_PRIVATE_TABLES,
} from "../src/runtime-posture/private-tables";
import {
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
  RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES,
} from "../src/runtime-posture/target-schema-routines";
import {
  SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
  SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
  SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
  SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES,
  SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES,
  SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES,
} from "../src/runtime-posture/subscription-objects";
import {
  SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES,
  ARTIFACT_PIN_RUNTIME_ROUTINES,
  SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES,
  ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES,
  SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
} from "../src/runtime-posture/authority-routines";
import {
  type RuntimeAccessDeclaration,
  type RuntimeDatabasePosture,
  type RuntimeDatabasePostureOptions,
  type RuntimePrivateTablePosture,
  type RuntimeTablePosture,
  type RuntimeTargetRoutinePosture,
} from "../src/runtime-posture/types";
// Namespace access for the owner-routine lists, which other open PRs import
// by name in the list above: a merge must not duplicate an imported binding.
import * as runtimePosture from "../src/runtime-posture";
import {
  postureBeforeMigration,
  privateRoutinesCreatedAfter,
  subscriptionRoutinesCreatedAfter,
  targetRoutinesCreatedAfter,
  privateTablesCreatedAfter,
  publicTablesCreatedAfter,
} from "./predecessor-runtime-posture";
import {
  migrationTableCount,
  migrationTableTotal,
  type RuntimePostureTableClass,
} from "./runtime-posture-migrations";

/** Write-allowed probes pin a fixed search path without the target schema. */
const FIXED_SEARCH_PATH_PRIVATE_ROUTINES: ReadonlySet<string> = new Set([
  "subscription_codex_refresh_write_allowed(uuid, uuid, uuid)",
  "subscription_core_refresh_write_allowed(text, uuid, uuid, uuid)",
]);

const options: RuntimeDatabasePostureOptions = {
  rlsStrategy: "force",
  expectedRole: "opengeni_app",
  targetSchema: "public",
  protectedTables: ["tenant_rows"],
  tablePrivileges: {
    tenant_rows: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  },
  protectedNoDirectDmlTables: [],
};

function knowledgeAuthorityTables(): RuntimeTablePosture[] {
  return [
    "knowledge_sources",
    "knowledge_source_objects",
    "knowledge_entries",
    "knowledge_entry_revisions",
    "knowledge_entry_decisions",
    "knowledge_entry_links",
    "knowledge_entry_operations",
    "knowledge_entry_search",
    "knowledge_index_jobs",
    "knowledge_entry_vectors",
    "knowledge_review_batches",
    "agent_learning_revisions",
    "agent_learning_snapshots",
    "agent_instruction_operations",
    "workspace_instruction_policy_revisions",
    "workspace_instruction_policy_heads",
    "workspace_instruction_policy_activation_events",
    "documents",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

// Remaining MCP authority tables not already supplied by the canonical
// workspace, membership, external-link and session authority fixtures below.
function mcpOperationAuthorityTables(includeWorkspaceMembership = false): RuntimeTablePosture[] {
  return [
    "mcp_operations",
    "external_link_turn_authorities",
    "host_mcp_turn_authorities",
    "scheduled_task_runs",
    ...(includeWorkspaceMembership ? ["workspace_memberships"] : []),
  ].map((name) => ({ ...knowledgeAuthorityTables()[0]!, name }));
}

function googleDriveAuthorityTables(): RuntimeTablePosture[] {
  return ["connections", "files", "knowledge_document_versions", "knowledge_providers"].map(
    (name) => ({
      name,
      owner: "opengeni_migrator",
      rlsEnabled: false,
      rlsForced: false,
      rlsActive: false,
      policyCount: 0,
      artifactOutboxDispatcherPolicy: false,
      artifactMaterializerPolicy: false,
      select: false,
      insert: false,
      update: false,
      delete: false,
      truncate: false,
      references: false,
      trigger: false,
    }),
  );
}

function canonicalHumanIdentityAuthorityTables(): RuntimeTablePosture[] {
  return [
    "canonical_human_identities",
    "canonical_human_identity_operations",
    "canonical_human_identity_subjects",
    "canonical_human_login_bindings",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

const managedAuthSessionSetAuthorityTableNames = [
  "managed_auth_actor_mutation_leases",
  "managed_auth_browser_installations",
  "managed_auth_login_return_intents",
  "managed_auth_login_slots",
  "managed_auth_login_transaction_rate_limits",
  "managed_auth_login_transactions",
  "managed_auth_session_set_operations",
  "managed_auth_session_sets",
] as const;

const organizationRecoveryAuthorityTableNames = [
  "organization_recovery_approvals",
  "organization_recovery_command_receipts",
  "organization_recovery_custodian_acceptances",
  "organization_recovery_custodians",
  "organization_recovery_events",
  "organization_recovery_notification_attempts",
  "organization_recovery_notification_outbox",
  "organization_recovery_operations",
  "organization_recovery_policies",
  "organization_recovery_policy_heads",
] as const;

function managedAuthSessionSetAuthorityTables(): RuntimeTablePosture[] {
  return managedAuthSessionSetAuthorityTableNames.map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function organizationRecoveryAuthorityTables(): RuntimeTablePosture[] {
  return organizationRecoveryAuthorityTableNames.map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function companyBrainPreferenceAuthorityTables(): RuntimeTablePosture[] {
  return [
    "company_brain_preference_proposal_receipts",
    "knowledge_change_proposals",
    "knowledge_claim_evidence",
    "knowledge_claim_reviews",
    "knowledge_claims",
    "preference_registry_events",
    "preference_registry_preferences",
    "preference_registry_revisions",
    "session_attempt_interruptions",
    "session_turn_attempts",
    "session_turns",
    "sessions",
    "workspaces",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function companyProfileAgentAdminAuthorityTables(): RuntimeTablePosture[] {
  return [
    "company_profile_activation_events",
    "company_profile_agent_automatic_activation_receipts",
    "company_profile_agent_confirmation_receipts",
    "company_profile_agent_proposal_receipts",
    "company_profile_heads",
    "company_profile_revisions",
    "managed_accounts",
    "organization_company_profile_agent_policies",
    "organization_company_profile_agent_policy_events",
    "session_human_input_requests",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function organizationMembershipLifecycleAuthorityTables(): RuntimeTablePosture[] {
  return [
    "api_keys",
    "organization_api_key_workspaces",
    "organization_service_accounts",
    "additional_organization_creation_receipts",
    "organization_invitation_binding_events",
    "organization_membership_invitations",
    "organization_membership_lifecycle_events",
    "organization_membership_operation_receipts",
    "organization_memberships",
    "external_identities",
    "external_identity_links",
    "workspace_inference_controls",
    "organization_profile_events",
    "organization_shared_workspace_administration_capabilities",
    "organization_user_setup_deliveries",
    "organization_user_setup_delivery_attempts",
    "organization_workspace_lifecycle_events",
    "organization_workspace_operation_receipts",
    "organization_user_resource_authorities",
    "organization_user_resource_grants",
    "organization_user_retention_deletion_events",
    "organization_user_retention_deletions",
    "organization_user_retention_object_deletion_receipts",
    "organization_user_retention_object_obligations",
    "organization_user_retention_policies",
    "organization_user_setup_intents",
    "self_service_organization_setup_receipts",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function organizationPrivateSessionAuthorityTables(): RuntimeTablePosture[] {
  return [
    "managed_accounts",
    "organization_private_session_setting_events",
    "organization_private_session_settings",
    "session_tenancy_activations",
  ].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

/** Tables the turn hold summary (0988, 1485) reads as their owner. */
function turnHoldSummaryTables(): RuntimeTablePosture[] {
  return ["session_goals", "subscription_capacity_waiters"].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

function xaiAuthorityTables(): RuntimeTablePosture[] {
  return ["workspace_memberships", "xai_subscription_credentials"].map((name) => ({
    name,
    owner: "opengeni_migrator",
    rlsEnabled: false,
    rlsForced: false,
    rlsActive: false,
    policyCount: 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: false,
    insert: false,
    update: false,
    delete: false,
    truncate: false,
    references: false,
    trigger: false,
  }));
}

/** A row of the runtime access contract: every row right on a table, EXECUTE on a routine. */
function declaredAccess(
  name: string,
  change: Partial<RuntimeAccessDeclaration> = {},
): RuntimeAccessDeclaration {
  const kind = name.includes("(") ? "routine" : "table";
  return {
    kind,
    schema: "target",
    name,
    rights: kind === "routine" ? ["EXECUTE"] : ["SELECT", "INSERT", "UPDATE", "DELETE"],
    columnRights: {},
    ...change,
  };
}

function safePosture(): RuntimeDatabasePosture {
  return {
    identity: {
      currentUser: "opengeni_app",
      sessionUser: "opengeni_app",
      databaseOwner: "opengeni_migrator",
      canConnectDatabase: true,
      canCreateInDatabase: false,
      rowSecurity: "on",
      canLogin: true,
      superuser: false,
      inherit: false,
      createRole: false,
      createDatabase: false,
      replication: false,
      bypassRls: false,
    },
    memberships: [],
    schemas: [
      {
        name: "public",
        owner: "opengeni_migrator",
        usage: true,
        create: false,
      },
      {
        name: "opengeni_private",
        owner: "opengeni_migrator",
        usage: true,
        create: false,
      },
    ],
    ownedSchemas: [],
    ownedRelations: [],
    sessionVariableSetAttachmentsCutoverPresent: true,
    retiredSubscriptionObjects: [],
    subscriptionCodexCutoverActivationPresent: true,
    subscriptionProviderCutoverReceipts: ["claude", "codex", "xai"],
    tables: [
      {
        name: "tenant_rows",
        hasInheritance: false,
        owner: "opengeni_migrator",
        rlsEnabled: true,
        rlsForced: true,
        rlsActive: true,
        policyCount: 1,
        artifactOutboxDispatcherPolicy: false,
        artifactMaterializerPolicy: false,
        select: true,
        insert: true,
        update: true,
        delete: true,
        truncate: false,
        references: false,
        trigger: false,
      },
      ...knowledgeAuthorityTables(),
      ...mcpOperationAuthorityTables(),
      ...googleDriveAuthorityTables(),
      ...canonicalHumanIdentityAuthorityTables(),
      ...managedAuthSessionSetAuthorityTables(),
      ...organizationRecoveryAuthorityTables(),
      ...companyBrainPreferenceAuthorityTables(),
      ...companyProfileAgentAdminAuthorityTables(),
      ...organizationMembershipLifecycleAuthorityTables(),
      ...organizationPrivateSessionAuthorityTables(),
      ...xaiAuthorityTables(),
      ...turnHoldSummaryTables(),
      ...[
        "usage_allowance_attribution_receipts",
        "workspace_usage_allowances",
        "workspace_member_allowances",
        "workspace_allowance_grants",
        "workspace_allowance_counters",
        "workspace_allowance_notifications",
        "workspace_allowance_periods",
        "workspace_video_allowance_allocations",
      ].map((name) => ({
        name,
        owner: "opengeni_migrator",
        rlsEnabled: false,
        rlsForced: false,
        rlsActive: false,
        policyCount: 0,
        artifactOutboxDispatcherPolicy: false,
        artifactMaterializerPolicy: false,
        select: false,
        insert: false,
        update: false,
        delete: false,
        truncate: false,
        references: false,
        trigger: false,
      })),
    ],
    privateTables: [
      {
        name: RUNTIME_ACCESS_CONTRACT_TABLE,
        owner: "opengeni_migrator",
        rlsEnabled: true,
        rlsForced: true,
        rlsActive: true,
        policyCount: 2,
        hasInheritance: false,
        select: true,
        insert: false,
        update: false,
        delete: false,
        truncate: false,
        references: false,
        trigger: false,
      },
      {
        name: "modal_native_origin_read_capabilities",
        owner: "opengeni_migrator",
        rlsEnabled: true,
        rlsForced: true,
        rlsActive: true,
        select: false,
        insert: false,
        update: false,
        delete: false,
        truncate: false,
        references: false,
        trigger: false,
      },
      {
        name: "credit_promotion_policy_revisions",
        owner: "opengeni_migrator",
        select: true,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "subscription_plan_catalog_revisions",
        owner: "opengeni_migrator",
        select: true,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "personal_resource_delegation_capabilities",
        owner: "opengeni_migrator",
        select: false,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "scheduled_personal_resource_capabilities",
        owner: "opengeni_migrator",
        select: false,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "personal_document_authority_capabilities",
        owner: "opengeni_migrator",
        select: false,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "document_migration_capabilities",
        owner: "opengeni_migrator",
        select: false,
        insert: false,
        update: false,
        delete: false,
      },
      {
        name: "connection_tenancy_backfill_capabilities",
        owner: "opengeni_migrator",
        select: false,
        insert: false,
        update: false,
        delete: false,
      },
    ],
    targetRoutines: [
      ...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: (
          RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES as readonly string[]
        ).includes(name),
        securityDefiner: !(RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES as readonly string[]).includes(
          name,
        ),
      })),
      ...RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: !(RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES as readonly string[]).includes(
          name,
        ),
      })),
    ],
    privateRoutines: [
      {
        name: "knowledge_index_due_v1(text, integer)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, pg_temp"],
      },
      {
        // 0988 reads only session tables present in every current posture;
        // 0988 withheld its runtime grant and 1274 granted it.
        name: "summarize_queued_turns_by_hold()",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      },
      // 1103 created it without runtime EXECUTE; 1149 granted it.
      {
        name: "grant_subscription_account_administrator(jsonb)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      // 1343 activates the read-only identity lookup introduced by 1172.
      {
        name: "read_external_identity_v1(uuid, text, text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      // 1482 and 1487 read only connections, present in every current posture;
      // 1499 grants them to the runtime.
      {
        name: "nango_connections_in_use_v1(text[])",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      {
        name: "nango_live_connection_owners_v1(text, text, text, integer)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      // 1917 reads only workspaces and organization_memberships, present in
      // every current posture; 2149 grants it to the runtime.
      {
        name: "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      ...SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: [
          FIXED_SEARCH_PATH_PRIVATE_ROUTINES.has(name)
            ? "search_path=pg_catalog, opengeni_private, pg_temp"
            : "search_path=pg_catalog, public, opengeni_private, pg_temp",
        ],
      })),
      {
        name: "update_organization_integration_policy(uuid, text, jsonb)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      {
        name: "assert_organization_integration_policy_administrator(uuid, text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      },
      {
        name: "workspace_rls_visible(uuid, uuid)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: false,
      },
      {
        name: "personal_resource_delegation_capability_active(text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "scheduled_personal_resource_capability_active(text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "personal_document_authority_capability_active(text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "document_migration_capability_active(text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "connection_tenancy_backfill_capability_active(uuid)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
    ],
  };
}

describe("runtime database posture evaluator", () => {
  test("rejects a runtime role that can execute an owner-only M3 helper", () => {
    for (const name of SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES) {
      const revoked = safePosture();
      revoked.privateRoutines.push({
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      });
      expect(evaluateRuntimeDatabasePosture(revoked, options)).toEqual([]);
      for (const unsafe of [{ execute: true }, { publicExecute: true }]) {
        const posture = safePosture();
        posture.privateRoutines.push({
          name,
          owner: "opengeni_migrator",
          execute: false,
          publicExecute: false,
          securityDefiner: true,
          configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
          ...unsafe,
        });
        expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
          `subscription M3 owner-only private routine ${name} is executable`,
        );
      }
      // A safe private copy does not hide an executable owner-schema copy.
      const twin = safePosture();
      const safeCopy = {
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      };
      twin.privateRoutines.push(safeCopy);
      twin.subscriptionOwnerRoutines = [
        ...(twin.subscriptionOwnerRoutines ?? []),
        { ...safeCopy, execute: true },
      ];
      expect(evaluateRuntimeDatabasePosture(twin, options)).toContain(
        `subscription M3 owner-only private routine ${name} is executable`,
      );
    }
  });

  test("requires every retired subscription object absent (migration 0751)", () => {
    const retiredRoutines = runtimePosture.SUBSCRIPTION_RETIRED_ROUTINES;
    // The exact inventory the retirement migration drops.
    expect(retiredRoutines).toHaveLength(42);
    expect(runtimePosture.SUBSCRIPTION_RETIRED_POLICIES).toHaveLength(21);
    expect(runtimePosture.SUBSCRIPTION_RETIRED_TRIGGERS).toHaveLength(14);
    const retired = new Set(retiredRoutines.map(({ signature }) => signature));
    expect(retired.size).toBe(retiredRoutines.length);
    for (const twin of SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES)
      expect(retired.has(twin)).toBe(true);
    // No retired routine is still required, forbidden or owner-checked.
    for (const kept of [
      ...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
      ...RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
      ...RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES,
      ...SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES,
      ...SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES,
      ...SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
    ]) {
      expect({ kept, retired: retired.has(kept) }).toEqual({ kept, retired: false });
    }
    expect(evaluateRuntimeDatabasePosture(safePosture(), options)).toEqual([]);
    for (const object of [
      "routine public.resolve_xai_authority_pool(uuid, uuid, text, jsonb)",
      "routine opengeni_private.subscription_codex_reach(uuid, uuid)",
      "routine opengeni_subscription_internal.subscription_codex_writer_context(uuid, uuid, text)",
      "policy claude_capacity_waiters.claude_subscription_pool_scope",
      "trigger xai_credential_leases.xai_lease_credential_pool_guard",
    ]) {
      const posture = safePosture();
      posture.retiredSubscriptionObjects = [object];
      const violation = `retired subscription ${object} is present; apply the drained retirement migration 0751_subscription_core_legacy_retirement.sql`;
      expect(runtimePosture.SUBSCRIPTION_RETIREMENT_MIGRATION).toBe(
        "0751_subscription_core_legacy_retirement.sql",
      );
      expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([violation]);
      // The embedded (scoped) topology holds the same exact schema contract.
      expect(evaluateRuntimeDatabasePosture(posture, { rlsStrategy: "scoped" })).toContain(
        violation,
      );
    }
  });

  test("keeps the subscription owner implementation checks without the Codex twin writers", () => {
    const ownerRoutine = (name: string) => ({
      name,
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: true,
      configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
    });
    const ownerRoutines = [
      "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
      "drop_subscription_codex_owner_capabilities(uuid)",
      "derive_scheduled_revision_subscription_authority()",
      ...runtimePosture.SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
      ...runtimePosture.SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
    ];
    // The safe posture carries the neutral writers and no Codex twin writer.
    // Every other owner-only routine is present and safe too, so owner
    // requirements other PRs add to the same block stay satisfied.
    const withoutTwins = () => {
      const posture = safePosture();
      posture.subscriptionOwnerRoutines = [
        ...new Set([...ownerRoutines, ...SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES]),
      ].map(ownerRoutine);
      return posture;
    };
    expect(
      withoutTwins().privateRoutines.some((routine) =>
        (SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES as readonly string[]).includes(routine.name),
      ),
    ).toBe(false);
    expect(evaluateRuntimeDatabasePosture(withoutTwins(), options)).toEqual([]);
    for (const name of ownerRoutines) {
      const missing = withoutTwins();
      missing.subscriptionOwnerRoutines = missing.subscriptionOwnerRoutines!.filter(
        (routine) => routine.name !== name,
      );
      expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
        `subscription owner implementation ${name} is missing or unsafe`,
      );
      const executable = withoutTwins();
      executable.subscriptionOwnerRoutines!.find((routine) => routine.name === name)!.execute =
        true;
      expect(evaluateRuntimeDatabasePosture(executable, options)).toContain(
        `subscription owner implementation ${name} is missing or unsafe`,
      );
    }
  });

  test("requires exact private M3 precursor capabilities and hardened ownership/ACL/search path", () => {
    expect(evaluateRuntimeDatabasePosture(safePosture(), options)).toEqual([]);
    for (const name of SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES) {
      const missing = safePosture();
      missing.privateRoutines = missing.privateRoutines.filter((routine) => routine.name !== name);
      expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
        `subscription M3 precursor private routine ${name} is missing or unsafe`,
      );

      for (const unsafe of [
        { execute: false },
        { publicExecute: true },
        { securityDefiner: false },
        { owner: "opengeni_app" },
        { configuration: ["search_path=public"] },
      ]) {
        const posture = safePosture();
        Object.assign(
          posture.privateRoutines.find((routine) => routine.name === name)!,
          unsafe,
        );
        expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
          `subscription M3 precursor private routine ${name} is missing or unsafe`,
        );
      }
    }
  });

  test("once a fence helper (0717) exists, every one must, owner-only with a safe search path", () => {
    const ownerRoutine = (name: string) => ({
      name,
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: false,
      configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
    });
    const withOwnerRoutines = (names: readonly string[]) => {
      const posture = safePosture();
      posture.subscriptionOwnerRoutines = [
        "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
        "drop_subscription_codex_owner_capabilities(uuid)",
        "derive_scheduled_revision_subscription_authority()",
        ...SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
        ...SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
        ...SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
        // The fixture includes 1103's grant, so its administration context is required.
        ...runtimePosture.SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES,
        ...names,
      ].map(ownerRoutine);
      return posture;
    };
    // Before 0717 none is required; after it all four are, safely.
    expect(evaluateRuntimeDatabasePosture(withOwnerRoutines([]), options)).toEqual([]);
    // 1103's administration context is required once its grant exists.
    const withoutAdministration = withOwnerRoutines([]);
    withoutAdministration.subscriptionOwnerRoutines =
      withoutAdministration.subscriptionOwnerRoutines!.filter(
        (routine) =>
          !(
            runtimePosture.SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES as readonly string[]
          ).includes(routine.name),
      );
    expect(evaluateRuntimeDatabasePosture(withoutAdministration, options)).toEqual([
      "subscription owner implementation subscription_core_administration_context(text, uuid, uuid, text) is missing or unsafe",
    ]);
    expect(
      evaluateRuntimeDatabasePosture(
        withOwnerRoutines(SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES),
        options,
      ),
    ).toEqual([]);
    for (const name of SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES) {
      const missing = withOwnerRoutines(
        SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES.filter((candidate) => candidate !== name),
      );
      expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
        `subscription owner implementation ${name} is missing or unsafe`,
      );
      for (const unsafe of [
        { execute: true },
        { publicExecute: true },
        { owner: "opengeni_app" },
        { configuration: ["search_path=public"] },
      ]) {
        const posture = withOwnerRoutines(SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES);
        Object.assign(
          posture.subscriptionOwnerRoutines!.find((routine) => routine.name === name)!,
          unsafe,
        );
        expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
          `subscription owner implementation ${name} is missing or unsafe`,
        );
      }
    }
  });

  test("requires the drained Codex subscription-core cutover before starting a runtime", () => {
    const posture = safePosture();
    posture.subscriptionCodexCutoverActivationPresent = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "database is missing the 0689 Codex subscription-core cutover receipt; run the drained migration first",
    );
  });

  test("removed-feature tables may be absent, without making live tables optional", () => {
    const posture = safePosture();
    const retiring = Object.values(runtimePosture.RETIRING_FEATURE_TABLES).flat();
    const missing = evaluateRuntimeDatabasePosture(posture, {
      ...options,
      protectedTables: [...options.protectedTables!, ...retiring, "still_used"],
      tablePrivileges: {
        ...options.tablePrivileges,
        ...Object.fromEntries(retiring.map((name) => [name, ["SELECT"] as const])),
        still_used: ["SELECT"],
      },
      protectedNoDirectDmlTables: [],
    });
    expect(missing.filter((violation) => violation.includes("tables are missing"))).toEqual([
      "runtime privilege tables are missing: still_used",
      "protected tables are missing: still_used",
    ]);
  });

  test("a predecessor check excuses only absent tables that later migrations create", () => {
    const posture = safePosture();
    const present = posture.tables[0]!;
    const contract = {
      ...options,
      protectedTables: [...options.protectedTables!, "created_later", "still_used"],
      tablePrivileges: {
        ...options.tablePrivileges,
        created_later: ["SELECT"] as const,
        still_used: ["SELECT"] as const,
      },
      protectedNoDirectDmlTables: [],
      tablesCreatedByLaterMigrations: ["created_later", present.name],
    };
    const missing = evaluateRuntimeDatabasePosture(posture, contract);
    expect(missing.filter((violation) => violation.includes("tables are missing"))).toEqual([
      "runtime privilege tables are missing: still_used",
      "protected tables are missing: still_used",
    ]);
    // A named table that is present is still held to the full contract.
    Object.assign(present, { owner: "opengeni_app", rlsForced: false });
    const violations = evaluateRuntimeDatabasePosture(posture, contract);
    expect(violations).toContain(`runtime role owns table ${present.name}`);
    expect(violations).toContain(`table ${present.name} does not FORCE RLS`);
  });

  test("predecessor table lists come from the tables later migration files create", () => {
    const holds = "1295_model_call_credit_holds.sql";
    const before = publicTablesCreatedAfter(holds, true);
    expect(before).toContain("model_call_credit_holds");
    expect(publicTablesCreatedAfter(holds, false)).not.toContain("model_call_credit_holds");
    // Tables that existed before the boundary, and private-schema tables, are never excused.
    expect(publicTablesCreatedAfter("0977_baseline_04.sql", true)).toContain("workspaces");
    expect(before).not.toContain("workspaces");
    expect(before).not.toContain("tenant_rows");
    expect(before.every((name) => !name.includes("."))).toBe(true);
    const automation = "1273_drop_retired_automation_and_pr_review.sql";
    expect(postureBeforeMigration(automation)).toEqual({
      rlsStrategy: "force",
      tablesCreatedByLaterMigrations: [
        ...publicTablesCreatedAfter(automation, true),
        ...privateTablesCreatedAfter(automation, true),
      ],
      routinesCreatedByLaterMigrations: privateRoutinesCreatedAfter(automation, true),
      targetRoutinesCreatedByLaterMigrations: targetRoutinesCreatedAfter(automation, true),
      subscriptionRoutinesCreatedByLaterMigrations: subscriptionRoutinesCreatedAfter(
        automation,
        true,
      ),
    });
    // Private tables a later file creates are named with their schema.
    const grants = "1800_maintenance_claim_grants.sql";
    expect(privateTablesCreatedAfter(grants, true)).toContain(
      "opengeni_private.maintenance_claim_grants",
    );
    expect(privateTablesCreatedAfter(grants, false)).not.toContain(
      "opengeni_private.maintenance_claim_grants",
    );
    expect(privateTablesCreatedAfter(automation, true)).not.toContain(
      "opengeni_private.maintenance_claim_capabilities",
    );
    // Owner-internal target-schema helpers a later file creates are excused too.
    const nango = "1406_nango_integrations.sql";
    expect(targetRoutinesCreatedAfter(nango, true)).toContain("set_integration_backend");
    expect(targetRoutinesCreatedAfter(nango, false)).not.toContain("set_integration_backend");
    expect(targetRoutinesCreatedAfter(automation, true)).not.toContain(
      "set_credit_promotion_policy",
    );
    expect(targetRoutinesCreatedAfter(automation, true)).not.toContain("opengeni_private");
    expect(() => postureBeforeMigration("9999_missing.sql")).toThrow("unknown migration");
  });

  test("a predecessor database may lack an owner-internal helper a later file creates", () => {
    const posture = safePosture();
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => !routine.name.startsWith("set_integration_backend("),
    );
    const missing =
      "owner-internal target-schema helper set_integration_backend(text, text, text, boolean, jsonb, text, text) is missing or ambiguous";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(missing);
    expect(
      evaluateRuntimeDatabasePosture(posture, {
        ...options,
        targetRoutinesCreatedByLaterMigrations: ["set_integration_backend"],
      }),
    ).not.toContain(missing);
  });

  test("a predecessor database may lack only the owner-only subscription routines a later file creates", () => {
    const lease = "2162_subscription_refresh_lease.sql";
    const later = subscriptionRoutinesCreatedAfter(lease, true);
    expect(later).toEqual([
      "await_subscription_refresh_lease",
      "claim_subscription_refresh_lease",
      "release_subscription_refresh_lease",
      "renew_subscription_refresh_lease",
      "resume_subscription_refresh_lease",
      "set_subscription_refresh_row_access",
    ]);
    expect(subscriptionRoutinesCreatedAfter(lease, false)).toEqual([]);

    const signatures = [
      "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
      "drop_subscription_codex_owner_capabilities(uuid)",
      ...SUBSCRIPTION_M3_OWNER_ONLY_PRIVATE_ROUTINES,
      ...SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
    ];
    const withRoutines = (keep: (name: string) => boolean) => {
      const posture = safePosture();
      posture.subscriptionOwnerRoutines = [...new Set(signatures)].filter(keep).map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: false,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      }));
      return posture;
    };
    const isLater = (name: string) => later.includes(name.slice(0, name.indexOf("(")));
    const refused = (name: string) =>
      `subscription owner implementation ${name} is missing or unsafe`;
    const leaseSignatures = SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES.filter(isLater);
    expect(leaseSignatures).toHaveLength(6);
    const predecessor = { ...options, subscriptionRoutinesCreatedByLaterMigrations: later };
    const beforeLease = withRoutines((name) => !isLater(name));
    expect(evaluateRuntimeDatabasePosture(beforeLease, predecessor)).toEqual([]);
    // Readiness names no later migration, so it still refuses every one of them.
    expect(evaluateRuntimeDatabasePosture(beforeLease, options).sort()).toEqual(
      leaseSignatures.map(refused).sort(),
    );
    // A routine that is there is checked in full, and any other absent one is refused.
    for (const name of leaseSignatures) {
      const unsafe = withRoutines(() => true);
      unsafe.subscriptionOwnerRoutines!.find((routine) => routine.name === name)!.execute = true;
      expect(evaluateRuntimeDatabasePosture(unsafe, predecessor)).toContain(refused(name));
    }
    const earlier = "drop_subscription_codex_owner_capabilities(uuid)";
    expect(
      evaluateRuntimeDatabasePosture(
        withRoutines((name) => name !== earlier),
        predecessor,
      ),
    ).toEqual([refused(earlier)]);
  });

  test("predecessor definer lists come from the private functions later migration files create", () => {
    const ringEnd = "1344_agent_call_ring_end.sql";
    expect(privateRoutinesCreatedAfter(ringEnd, true)).toContain("end_agent_call_rings_v1");
    expect(privateRoutinesCreatedAfter(ringEnd, false)).not.toContain("end_agent_call_rings_v1");
    // A function an earlier file created is never excused, even if a later file replaces it.
    expect(privateRoutinesCreatedAfter(ringEnd, true)).not.toContain("ring_agent_call_v1");
  });

  test("retiring tables retain their exact privileges, ownership and RLS while present", () => {
    for (const name of Object.values(runtimePosture.RETIRING_FEATURE_TABLES).flat()) {
      const posture = safePosture();
      posture.tables = posture.tables.filter((table) => table.name !== name);
      const table = {
        ...posture.tables[0]!,
        name,
        select: true,
        insert: false,
        update: false,
        delete: false,
      };
      posture.tables.push(table);
      const retiringOptions = {
        ...options,
        protectedTables: [...options.protectedTables!, name],
        tablePrivileges: { ...options.tablePrivileges, [name]: ["SELECT"] as const },
      };
      expect(
        evaluateRuntimeDatabasePosture(posture, retiringOptions).filter((v) => v.includes(name)),
      ).toEqual([]);
      Object.assign(table, { owner: "opengeni_app", rlsForced: false, update: true });
      const violations = evaluateRuntimeDatabasePosture(posture, retiringOptions);
      expect(violations).toContain(`runtime role owns table ${name}`);
      expect(violations).toContain(`table ${name} does not FORCE RLS`);
      expect(violations).toContain(`table ${name} grants excess runtime privileges: UPDATE`);
    }
  });

  test("retired receipts may disappear only after all of their feature tables", () => {
    const posture = safePosture();
    posture.retiringFeatureTablesPresent = { subscription: false, variableSets: false };
    const retiring = new Set<string>(Object.values(runtimePosture.RETIRING_FEATURE_TABLES).flat());
    posture.tables = posture.tables.filter((table) => !retiring.has(table.name));
    posture.subscriptionCodexCutoverActivationPresent = false;
    posture.subscriptionProviderCutoverReceipts = [];
    posture.sessionVariableSetAttachmentsCutoverPresent = false;
    const receipts = () =>
      evaluateRuntimeDatabasePosture(posture, options).filter(
        (v) =>
          v.includes("cutover receipt") || v.includes("Variable Set attachment runtime receipt"),
      );
    expect(receipts()).toEqual([]);
    // Inconsistent metadata cannot hide even one remaining legacy table.
    posture.tables.push({ ...posture.tables[0]!, name: "xai_subscription_credentials" });
    expect(receipts()).toContain(
      "database is missing the xai subscription-core cutover receipt (0747_subscription_core_xai_cutover.sql); apply the pending migrations first",
    );
    posture.tables.push({ ...posture.tables[0]!, name: "workspace_variable_sets" });
    expect(receipts()).toContain(
      "database is missing the 0352 session Variable Set attachment runtime receipt",
    );
    // Inspectors without the new catalog witness still fail closed.
    delete posture.retiringFeatureTablesPresent;
    expect(receipts()).toContain(
      "database is missing the 0689 Codex subscription-core cutover receipt; run the drained migration first",
    );
  });

  test("old Codex source entry points may disappear only after every subscription table", () => {
    const posture = safePosture();
    const signatures = [
      "resolve_workspace_codex_subscription_source(uuid, uuid)",
      "capture_legacy_codex_turn_sources(uuid, uuid)",
    ];
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => !signatures.includes(routine.name),
    );
    const missing = () =>
      evaluateRuntimeDatabasePosture(posture, {
        ...options,
        targetSchemaCapabilityRoutines: signatures,
      }).filter((violation) => signatures.some((signature) => violation.includes(signature)));
    expect(missing()).toHaveLength(2);
    const retired = new Set<string>(runtimePosture.RETIRING_FEATURE_TABLES.subscription);
    posture.tables = posture.tables.filter((table) => !retired.has(table.name));
    posture.retiringFeatureTablesPresent = { subscription: false, variableSets: true };
    expect(missing()).toEqual([]);
    posture.tables.push({ ...posture.tables[0]!, name: "codex_turn_source_bindings" });
    expect(missing()).toHaveLength(2);
  });

  test("the first Knowledge store's routines may disappear only with all of its tables", () => {
    const posture = safePosture();
    const signatures = [
      "knowledge_entry_confirm_legacy(uuid, uuid, jsonb, jsonb)",
      "knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
    ];
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => !signatures.includes(routine.name),
    );
    const missing = () =>
      evaluateRuntimeDatabasePosture(posture, {
        ...options,
        targetSchemaCapabilityRoutines: signatures,
      }).filter((violation) => signatures.some((signature) => violation.includes(signature)));
    const retired: readonly string[] = runtimePosture.RETIRING_FEATURE_TABLES.scopedKnowledge;
    posture.tables = posture.tables.filter((table) => !retired.includes(table.name));
    expect(missing()).toEqual([]);
    for (const name of retired) {
      posture.tables.push({ ...posture.tables[0]!, name });
      expect(missing()).toHaveLength(2);
      posture.tables.pop();
    }
  });

  test("a provider's legacy tables are read-only once its receipt exists", () => {
    const posture = safePosture();
    const existing = posture.tables.find((table) => table.name === "xai_subscription_credentials");
    const legacy =
      existing ??
      xaiAuthorityTables().find((table) => table.name === "xai_subscription_credentials")!;
    if (!existing) posture.tables.push(legacy);
    Object.assign(legacy, { select: true, insert: true, update: true, delete: true });
    const legacyOptions = {
      ...options,
      tablePrivileges: {
        ...options.tablePrivileges,
        xai_subscription_credentials: ["SELECT"] as const,
      },
    };
    expect(evaluateRuntimeDatabasePosture(posture, legacyOptions)).toContain(
      "table xai_subscription_credentials grants excess runtime privileges: INSERT, UPDATE, DELETE",
    );
    // Before the receipt provisioning still grants full DML; only the missing
    // receipt is reported.
    posture.subscriptionProviderCutoverReceipts = ["codex"];
    const before = evaluateRuntimeDatabasePosture(posture, legacyOptions);
    expect(
      before.filter((violation) => violation.includes("xai_subscription_credentials")),
    ).toEqual([]);
    expect(before).toContain(
      "database is missing the xai subscription-core cutover receipt (0747_subscription_core_xai_cutover.sql); apply the pending migrations first",
    );
  });

  const modelFactCapabilities = [
    {
      name: "insights_scoped_usage_rows(uuid, uuid, timestamp with time zone, timestamp with time zone, text, uuid[], boolean)",
      violation: "Insights unified usage projection is missing or unsafe",
    },
    {
      name: "insights_scoped_calls_rows(uuid, uuid, timestamp with time zone, timestamp with time zone, jsonb, timestamp with time zone, uuid, integer, uuid[], boolean)",
      violation: "Insights unified visible calls projection is missing or unsafe",
    },
    {
      name: "complete_workspace_insights_usage_projection(uuid, timestamp with time zone, timestamp with time zone, text[])",
      violation: "Insights complete usage amount projection is missing or unsafe",
    },
    {
      name: "workspace_insights_amount_fact_rows(uuid, timestamp with time zone, timestamp with time zone, text, text, uuid, uuid)",
      violation: "Insights amount fact projection is missing or unsafe",
    },
    {
      name: "organization_model_usage_summary(uuid, timestamp with time zone, timestamp with time zone, uuid)",
      violation: "organization model usage aggregate is missing or unsafe",
    },
    {
      name: "visible_workspace_insights_model_fact_rows(uuid, timestamp with time zone, timestamp with time zone, text, text, uuid, uuid)",
      violation: "Insights scoped fact projection is missing or unsafe",
    },
    {
      name: "private_scheduled_task_summaries(uuid, uuid, text, uuid, timestamp with time zone, integer)",
      violation: "private schedule summary capability is missing or unsafe",
    },
    {
      name: "pause_private_scheduled_task(uuid, uuid, text, uuid)",
      violation: "private schedule pause capability is missing or unsafe",
    },
  ];

  function modelFactPosture(): RuntimeDatabasePosture {
    const posture = safePosture();
    posture.tables.push({ ...knowledgeAuthorityTables()[0]!, name: "model_call_facts" });
    posture.privateRoutines.push(
      ...modelFactCapabilities.map(({ name }) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      })),
    );
    return posture;
  }

  test("requires all current model-fact capabilities without changing the frozen old contract", () => {
    const posture = modelFactPosture();
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    for (const { name, violation } of modelFactCapabilities) {
      const missing = {
        ...posture,
        privateRoutines: posture.privateRoutines.filter((routine) => routine.name !== name),
      };
      expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(violation);
      expect(
        evaluateRuntimeDatabasePosture(missing, {
          ...options,
          modelFactCapabilityRoutines: modelFactCapabilities
            .filter((capability) => capability.name !== name)
            .map((capability) => capability.name),
        }),
      ).toEqual([]);
    }
    posture.privateRoutines = posture.privateRoutines.filter(
      (routine) => !modelFactCapabilities.some(({ name }) => name === routine.name),
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      modelFactCapabilities.map(({ violation }) => violation),
    );
    expect(
      evaluateRuntimeDatabasePosture(posture, { ...options, modelFactCapabilityRoutines: [] }),
    ).toEqual([]);
  });

  for (const { name, violation } of modelFactCapabilities) {
    test(`rejects unsafe or ambiguous ${name} even for an old binary`, () => {
      for (const unsafe of [
        { securityDefiner: false },
        { execute: false },
        { publicExecute: true },
        { owner: "another_owner" },
      ]) {
        const posture = modelFactPosture();
        Object.assign(
          posture.privateRoutines.find((routine) => routine.name === name)!,
          unsafe,
        );
        for (const contract of [options, { ...options, modelFactCapabilityRoutines: [] }]) {
          expect(evaluateRuntimeDatabasePosture(posture, contract)).toContain(violation);
        }
      }
      const ambiguous = modelFactPosture();
      ambiguous.privateRoutines.push({
        ...ambiguous.privateRoutines.find((routine) => routine.name === name)!,
      });
      expect(evaluateRuntimeDatabasePosture(ambiguous, options)).toContain(violation);
      expect(
        evaluateRuntimeDatabasePosture(ambiguous, { ...options, modelFactCapabilityRoutines: [] }),
      ).toContain(violation);
    });
  }

  test("native LIVE-origin helper requires its private exact-read capability with safe owner and no ACLs", () => {
    const violation = "Native LIVE-origin read capability has unsafe owner, RLS or privileges";
    for (const unsafe of [
      { owner: "opengeni_app" },
      { owner: "other_owner" },
      { rlsEnabled: false },
      { rlsForced: false },
      { rlsActive: false },
      { select: true },
      { insert: true },
      { update: true },
      { delete: true },
      { truncate: true },
      { references: true },
      { trigger: true },
    ]) {
      const posture = safePosture();
      Object.assign(
        posture.privateTables.find((t) => t.name === "modal_native_origin_read_capabilities")!,
        unsafe,
      );
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(violation);
    }
    const missing = safePosture();
    missing.privateTables = missing.privateTables.filter(
      (t) => t.name !== "modal_native_origin_read_capabilities",
    );
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(violation);
  });

  test("archived import receipts require private FORCE RLS and scoped non-public capabilities", () => {
    const posture = safePosture();
    const ledger = {
      name: "session_import_batches",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 3,
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    posture.privateTables.push(ledger);
    for (const name of [
      "read_archived_session_import_batch(uuid, uuid, uuid, text, text, text)",
      "record_archived_session_import_batch(uuid, uuid, uuid, text, text, text, text, integer, integer)",
    ])
      posture.privateRoutines.push({
        name,
        owner: ledger.owner,
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      });
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    ledger.select = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "archived import ledger lacks private same-owner FORCE-RLS isolation",
    );
    ledger.select = false;
    ledger.rlsForced = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "archived import ledger lacks private same-owner FORCE-RLS isolation",
    );
    ledger.rlsForced = true;
    const reader = posture.privateRoutines.at(-2)!;
    reader.configuration = ["search_path=public, pg_catalog"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      `archived import capability ${reader.name} is missing or unsafe`,
    );
    reader.configuration = ["search_path=pg_catalog, public, pg_temp"];
    reader.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      `archived import capability ${reader.name} is missing or unsafe`,
    );
  });

  test("attribution receipts require same-owner FORCE RLS and no public lifecycle execution", () => {
    const posture = safePosture();
    const receipt = posture.tables.find(
      (table) => table.name === "usage_allowance_attribution_receipts",
    )!;
    posture.tables = posture.tables.filter((table) => table !== receipt);
    posture.privateTables.push({
      ...receipt,
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 2,
    });
    const privateReceipt = posture.privateTables.at(-1)!;
    posture.privateTables.push({ ...privateReceipt, name: "workspace_usage_allowances" });
    const lifecycle = posture.targetRoutines.find(
      (routine) => routine.name === "capture_usage_allowance_attribution()",
    )!;
    const receiptOptions = {
      ...options,
      protectedTables: ["tenant_rows"],
    };
    receipt.rlsEnabled = true;
    receipt.rlsForced = true;
    receipt.rlsActive = true;
    receipt.policyCount = 2;
    expect(evaluateRuntimeDatabasePosture(posture, receiptOptions)).toEqual([]);
    privateReceipt.rlsForced = false;
    lifecycle.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, receiptOptions)).toEqual(
      expect.arrayContaining([
        "usage allowance attribution receipts lack same-owner FORCE-RLS isolation",
        "PUBLIC has forbidden owner-internal helper capture_usage_allowance_attribution()",
      ]),
    );
  });
  test("video refund reversal remains a same-owner non-public internal helper", () => {
    const posture = safePosture();
    const routine = posture.targetRoutines.find(
      (r) => r.name === "reverse_video_allowance_refund()",
    );
    expect(routine).toBeDefined();
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    routine!.execute = true;
    routine!.publicExecute = true;
    routine!.owner = "wrong_owner";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "runtime role has forbidden owner-internal helper reverse_video_allowance_refund()",
        ),
        expect.stringContaining(
          "PUBLIC has forbidden owner-internal helper reverse_video_allowance_refund()",
        ),
        expect.stringContaining("helper reverse_video_allowance_refund() owner wrong_owner"),
      ]),
    );
  });

  test("usage allowance capability rejects direct runtime access and split lifecycle ownership", () => {
    const posture = safePosture();
    posture.privateTables.push({
      name: "usage_allowance_capabilities",
      owner: "opengeni_migrator",
      rlsEnabled: false,
      rlsForced: false,
      rlsActive: false,
      select: false,
      insert: false,
      update: false,
      delete: false,
    });
    const capability = posture.privateTables.at(-1)!;
    for (const name of RUNTIME_ALLOWANCE_PRIVATE_TABLES) {
      posture.privateTables.push({
        ...capability,
        name,
        rlsEnabled: true,
        rlsForced: true,
        rlsActive: true,
        policyCount: 1,
      });
    }
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    capability.insert = true;
    posture.targetRoutines.find((r) => r.name === "usage_allowance_command(jsonb)")!.owner =
      "wrong_owner";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "usage allowance capability has unsafe owner or direct runtime privileges",
        ),
        expect.stringContaining("allowance authority owners do not match"),
      ]),
    );
  });
  test("organization usage read capability forbids direct runtime DML and PUBLIC execution", () => {
    const posture = safePosture();
    posture.tables.push({
      ...knowledgeAuthorityTables()[0]!,
      name: "usage_events",
    });
    const table = {
      name: "organization_usage_read_capabilities",
      owner: "opengeni_migrator",
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    const routine = {
      name: "organization_usage_summary(uuid, timestamp with time zone, timestamp with time zone, text, uuid, boolean)",
      owner: "opengeni_migrator",
      securityDefiner: true,
      execute: true,
      publicExecute: false,
    };
    posture.privateTables.push(table);
    posture.privateRoutines.push(routine);
    expect(
      evaluateRuntimeDatabasePosture(posture, options).filter((value) =>
        value.includes("organization usage"),
      ),
    ).toEqual([]);
    table.insert = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "organization usage capability has unsafe owner or direct runtime privileges",
    );
    table.insert = false;
    routine.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "organization usage aggregate capability is missing or unsafe",
    );
  });

  test("private pin capabilities preserve rolling inventory and require safe EXECUTE-only authority", () => {
    const posture = safePosture();
    const table: RuntimePrivateTablePosture = {
      name: "artifact_catalog_pins",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 1,
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    posture.privateTables.push(table);
    posture.privateRoutines.push(
      ...ARTIFACT_PIN_RUNTIME_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      })),
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    expect(FORCE_RLS_TABLES as readonly string[]).not.toContain("artifact_catalog_pins");
    expect(RUNTIME_TABLE_PRIVILEGES.artifact_catalog_pins).toBeUndefined();
    for (const privilege of [
      "select",
      "insert",
      "update",
      "delete",
      "truncate",
      "references",
      "trigger",
    ] as const) {
      table[privilege] = true;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        "runtime role has forbidden direct artifact pin authority",
      );
      table[privilege] = false;
    }
    table.extraPrivileges = ["MAINTAIN"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has forbidden direct artifact pin authority",
    );
    table.extraPrivileges = [];
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "REFERENCES"]) {
      table.columnPrivileges = [privilege];
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        "runtime role has forbidden direct artifact pin authority",
      );
      expect([table.select, table.insert, table.update, table.references]).toEqual([
        false,
        false,
        false,
        false,
      ]);
    }
    table.columnPrivileges = [];
    table.rlsForced = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "artifact pin relation lacks active FORCE-RLS workspace isolation",
    );
    table.rlsForced = true;
    posture.privateRoutines.at(-1)!.configuration = ["search_path=public"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "artifact pin capability list_sandbox_file_publications_pinned(uuid, uuid, jsonb) is missing or unsafe",
    );
  });

  test("private publication capabilities preserve the rolling table inventory and forbid direct DML", () => {
    const posture = safePosture();
    const table = {
      name: "sandbox_file_publications",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 2,
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    posture.privateTables.push(table);
    posture.privateRoutines.push(
      ...SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      })),
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    expect(FORCE_RLS_TABLES as readonly string[]).not.toContain("sandbox_file_publications");
    expect(RUNTIME_TABLE_PRIVILEGES.sandbox_file_publications).toBeUndefined();
    table.insert = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has forbidden direct sandbox file publication authority",
    );
    table.insert = false;
    table.rlsForced = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "sandbox file publication relation lacks active FORCE-RLS file isolation",
    );
    table.rlsForced = true;
    posture.privateRoutines.at(-1)!.configuration = ["search_path=public"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "sandbox file publication capability file_private_to_another(uuid, uuid, uuid) is missing or unsafe",
    );
    posture.privateRoutines.at(-1)!.configuration = ["search_path=pg_catalog, public, pg_temp"];
    posture.privateRoutines.at(-1)!.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "sandbox file publication capability file_private_to_another(uuid, uuid, uuid) is missing or unsafe",
    );
  });

  test("Slack file upload ledger uses ordinary session RLS and bounded direct DML", () => {
    const posture = safePosture();
    const table = {
      name: SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 1,
      select: true,
      insert: true,
      update: true,
      delete: false,
    };
    posture.privateTables.push(table);
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    const guard = posture.targetRoutines.find(
      (routine) => routine.name === "guard_slack_file_upload_operation()",
    )!;
    expect(guard.securityDefiner).toBe(false);
    guard.execute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has forbidden owner-internal helper guard_slack_file_upload_operation()",
    );
    guard.execute = false;
    guard.securityDefiner = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "owner-internal target-schema helper guard_slack_file_upload_operation() is not SECURITY INVOKER",
    );
    guard.securityDefiner = false;
    // Private placement does not change an older public-table contract.
    expect(FORCE_RLS_TABLES as readonly string[]).not.toContain(table.name);
    expect(RUNTIME_TABLE_PRIVILEGES[table.name]).toBeUndefined();
    table.delete = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has unsafe Slack file upload ledger privileges",
    );
    table.delete = false;
    table.update = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has unsafe Slack file upload ledger privileges",
    );
    table.update = true;
    table.rlsActive = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "Slack file upload relation lacks active FORCE-RLS session isolation",
    );
  });

  test("scheduled Slack bot messages stay behind their two capabilities", () => {
    const posture = safePosture();
    const table = {
      name: "scheduled_slack_bot_messages",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 1,
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    posture.privateTables.push(table);
    posture.privateTables.push({ ...table, name: "organization_slack_bot_access" });
    posture.privateRoutines.push(
      ...SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      })),
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    expect(FORCE_RLS_TABLES as readonly string[]).not.toContain("scheduled_slack_bot_messages");
    table.update = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has forbidden direct scheduled Slack bot message authority",
    );
    table.update = false;
    table.rlsForced = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "scheduled Slack bot message relation lacks active FORCE-RLS isolation",
    );
    table.rlsForced = true;
    posture.privateRoutines.at(-1)!.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "scheduled Slack bot message capability read_organization_slack_bot_message(uuid, uuid, uuid, uuid) is missing or unsafe",
    );
  });

  test("organization signup use cases stay behind their record capability", () => {
    const posture = safePosture();
    const table = {
      name: "organization_signup_use_cases",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 1,
      select: false,
      insert: false,
      update: false,
      delete: false,
    };
    posture.privateTables.push(table);
    posture.privateRoutines.push(
      ...ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES.map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, pg_temp"],
      })),
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    expect(FORCE_RLS_TABLES as readonly string[]).not.toContain("organization_signup_use_cases");
    table.select = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role has forbidden direct organization signup use case authority",
    );
    table.select = false;
    table.rlsForced = false;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "organization signup use case relation lacks active FORCE-RLS isolation",
    );
    table.rlsForced = true;
    posture.privateRoutines.at(-1)!.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "organization signup use case capability record_organization_signup_use_case(uuid, text, text) is missing or unsafe",
    );
  });

  test("requires the 0352 session Variable Set runtime receipt", () => {
    const posture = safePosture();
    posture.sessionVariableSetAttachmentsCutoverPresent = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "database is missing the 0352 session Variable Set attachment runtime receipt",
    );
  });

  test("freezes the unique, sorted current-ledger table privilege classes", () => {
    const hasOpe121SlackPublicationLedger = FORCE_RLS_TABLES.includes("memory_slack_publications");
    if (hasOpe121SlackPublicationLedger) {
      const hasCurrentMainActivityLedger = new Set<string>(FORCE_RLS_TABLES).has(
        "slack_user_link_access_request_operations",
      );
      const readUpdateTables = Object.entries(RUNTIME_TABLE_PRIVILEGES)
        .filter(
          ([, privileges]) =>
            privileges.length === 2 && privileges[0] === "SELECT" && privileges[1] === "UPDATE",
        )
        .map(([table]) => table)
        .sort();
      const personalResourceProtectedTableCount = [
        "connection_use_once_consumption_receipts",
        "personal_resource_once_consumption_receipts",
        "personal_github_repository_selection_heads",
        "personal_github_repository_selection_operations",
        "personal_github_repository_selections",
        "scheduled_task_personal_resource_authorities",
        "scheduled_task_personal_resource_snapshots",
        "scheduled_task_run_personal_resource_admissions",
        "scheduled_task_run_personal_resource_once_receipts",
        "scheduled_task_run_personal_resource_snapshots",
        "scheduled_task_connection_authority_snapshots",
        "scheduled_task_run_connection_authority_snapshots",
        "scheduled_task_reusable_connection_materializations",
        "scheduled_task_revision_authorities",
        "session_attempt_personal_resource_admissions",
        "session_attempt_personal_resource_snapshots",
        "session_attempt_connected_machine_authorizations",
        "session_attempt_machine_consents",
        "session_turn_machine_consents",
        "turn_personal_resource_attachment_receipts",
        "turn_personal_resource_once_receipts",
        "turn_personal_resource_snapshots",
      ].filter(
        (table) =>
          new Set<string>(FORCE_RLS_TABLES).has(table) &&
          new Set<string>(PROTECTED_NO_DIRECT_DML_TABLES).has(table),
      ).length;
      const managedAuthSessionSetProtectedTableCount =
        managedAuthSessionSetAuthorityTableNames.filter(
          (table) =>
            new Set<string>(FORCE_RLS_TABLES).has(table) &&
            new Set<string>(PROTECTED_NO_DIRECT_DML_TABLES).has(table),
        ).length;
      const organizationRecoveryProtectedTableCount =
        organizationRecoveryAuthorityTableNames.filter(
          (table) =>
            new Set<string>(FORCE_RLS_TABLES).has(table) &&
            new Set<string>(PROTECTED_NO_DIRECT_DML_TABLES).has(table),
        ).length;
      const contracts = hasCurrentMainActivityLedger
        ? ([
            [FORCE_RLS_TABLES, 342],
            [NON_RLS_RUNTIME_TABLES, 19],
            [RUNTIME_FULL_DML_TABLES, 181],
            [RUNTIME_READ_ONLY_TABLES, 26],
            [readUpdateTables, 1],
            [RUNTIME_READ_UPDATE_DELETE_TABLES, 0],
            [RUNTIME_READ_INSERT_TABLES, 48],
            [RUNTIME_READ_INSERT_UPDATE_TABLES, 33],
            [PROTECTED_NO_DIRECT_DML_TABLES, 72],
            [RUNTIME_DML_TABLES, 289],
          ] as const)
        : ([
            [FORCE_RLS_TABLES, 223],
            [NON_RLS_RUNTIME_TABLES, 12],
            [RUNTIME_FULL_DML_TABLES, 136],
            [RUNTIME_READ_ONLY_TABLES, 18],
            [readUpdateTables, 0],
            [RUNTIME_READ_UPDATE_DELETE_TABLES, 0],
            [RUNTIME_READ_INSERT_TABLES, 39],
            [RUNTIME_READ_INSERT_UPDATE_TABLES, 12],
            [PROTECTED_NO_DIRECT_DML_TABLES, 30],
            [RUNTIME_DML_TABLES, 205],
          ] as const);
      const tableClasses = new Map<readonly string[], RuntimePostureTableClass>([
        [FORCE_RLS_TABLES, "forceRls"],
        [NON_RLS_RUNTIME_TABLES, "nonRls"],
        [RUNTIME_FULL_DML_TABLES, "fullDml"],
        [RUNTIME_READ_ONLY_TABLES, "readOnly"],
        [readUpdateTables, "readUpdate"],
        [RUNTIME_READ_UPDATE_DELETE_TABLES, "readUpdateDelete"],
        [RUNTIME_READ_INSERT_TABLES, "readInsert"],
        [RUNTIME_READ_INSERT_UPDATE_TABLES, "readInsertUpdate"],
        [PROTECTED_NO_DIRECT_DML_TABLES, "protectedNoDml"],
        [RUNTIME_DML_TABLES, "dml"],
      ]);
      const tableClass = (tables: readonly string[]): RuntimePostureTableClass => {
        const name = tableClasses.get(tables);
        if (!name) throw new Error("unclassified table list");
        return name;
      };
      for (const [tables, length] of contracts) {
        // Nine additive embedding tables: three full-DML, four append-only,
        // one link lifecycle journal and one protected identity table.
        const embeddingTableCount =
          tables === FORCE_RLS_TABLES
            ? 9
            : tables === RUNTIME_FULL_DML_TABLES
              ? 3
              : tables === RUNTIME_READ_INSERT_TABLES
                ? 4
                : tables === RUNTIME_READ_INSERT_UPDATE_TABLES
                  ? 1
                  : tables === PROTECTED_NO_DIRECT_DML_TABLES
                    ? 1
                    : tables === RUNTIME_DML_TABLES
                      ? 8
                      : 0;
        const expectedLength =
          // 1430 drops the seven retired Knowledge sync tables: five with full
          // runtime DML and two append-only ACL evidence tables.
          -(tables === FORCE_RLS_TABLES || tables === RUNTIME_DML_TABLES
            ? 7
            : tables === RUNTIME_FULL_DML_TABLES
              ? 5
              : tables === RUNTIME_READ_INSERT_TABLES
                ? 2
                : 0) +
          // 1106 adds the workspace-isolated external member revocation
          // markers: runtime read, insert and update, no delete.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_INSERT_UPDATE_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1092 adds the workspace-isolated chat share links with full runtime DML.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0981-0982: two read-only funding projections and append-only machine proof.
          (tables === FORCE_RLS_TABLES || tables === RUNTIME_DML_TABLES
            ? 3
            : tables === RUNTIME_READ_ONLY_TABLES
              ? 2
              : tables === RUNTIME_READ_INSERT_TABLES
                ? 1
                : 0) +
          // 0790 adds the four Site platform usage tables (FORCE RLS, full runtime DML):
          // one workspace-isolated, three deployment-global behind the platform lane.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 4
            : 0) +
          // 0783 adds the five workspace-isolated Site SQL tables with full runtime DML.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 5
            : 0) +
          // 0782 adds the ten published Sites tables (FORCE RLS): nine with full
          // runtime DML and the hostname holds, which the runtime only reads.
          (tables === FORCE_RLS_TABLES || tables === RUNTIME_DML_TABLES
            ? 10
            : tables === RUNTIME_FULL_DML_TABLES
              ? 9
              : tables === RUNTIME_READ_ONLY_TABLES
                ? 1
                : 0) +
          // 0776 adds the eight workspace-isolated Site Data tables with full runtime DML.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 8
            : 0) +
          // 0792 adds the tenant-scoped schedule blocker reviews.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0761 adds the tenant-scoped schedule reconciliation outbox.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0725 adds organization privacy preferences with full runtime DML.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0696 adds the workspace-isolated single-use enroll-token ledger.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0690 adds one organization-isolated table with full runtime DML.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0692 adds the organization allowance and the per-session grant.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          // Individual Claude accounts share the six subscription runtime tables;
          // the organization key scope join and service accounts add two more.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 8
            : 0) +
          (tables === FORCE_RLS_TABLES || tables === PROTECTED_NO_DIRECT_DML_TABLES ? 8 : 0) +
          // 0546 adds three organization integration tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 3
            : 0) +
          // 0536 adds the workspace credential provider, webhook, and delivery tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 3
            : 0) +
          // 0507 adds the scoped, short-lived MCP OAuth state store.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0492 adds a database-authored, runtime-readable source receipt.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_ONLY_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0482 removes the three full-DML, FORCE-RLS Pack tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? -3
            : 0) +
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_ONLY_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          (tables === FORCE_RLS_TABLES || tables === RUNTIME_DML_TABLES
            ? 2
            : tables === RUNTIME_READ_INSERT_TABLES || tables === RUNTIME_READ_INSERT_UPDATE_TABLES
              ? 1
              : 0) +
          (tables === FORCE_RLS_TABLES || tables === PROTECTED_NO_DIRECT_DML_TABLES ? 4 : 0) +
          // Content-free Slack provider quotas are global and full-DML only.
          (tables === NON_RLS_RUNTIME_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0611 adds account-isolated, append-only promotional debit allocations.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_INSERT_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) -
          // 0747: the five legacy SuperGrok tables become read-only forensics.
          (tables === RUNTIME_FULL_DML_TABLES ? 5 : 0) -
          // 0748: the five legacy Claude pool tables and its usage table too.
          (tables === RUNTIME_FULL_DML_TABLES ? 6 : 0) +
          embeddingTableCount +
          // 0797 adds two account-isolated read-only plan tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_ONLY_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          // 0796 adds the organization-scoped read-only subscription operation journal.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_ONLY_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0842 Site chat access and 0846 title jobs: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          // 0890 model fact reconciliation progress and candidates: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          // 0934 Teams durable integration state: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 6
            : 0) +
          // 0908 personal Site opens: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0949 personal Site sidebar states: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0952 secret approval rules and use approvals: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 2
            : 0) +
          // 0954 recording notes: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0959 automation templates: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1008 bot templates: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1031 personal Site tool allowances: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1090 personal default machines: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1105 workspace activity facts: read and insert, FORCE RLS; written
          // by invoker-rights triggers on chat events and usage notices.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_INSERT_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1131 hourly live transcript time per person: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0909 session message search texts: read and insert, FORCE RLS; an
          // invoker-rights trigger mirrors message events into them.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_INSERT_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0929 event sources, deliveries, events, triggers and the automation
          // event inbox, occurrences and settings: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 7
            : 0) +
          // 0929 credential-free event ingress routes: full DML, no RLS.
          (tables === NON_RLS_RUNTIME_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0932 MCP Events subscriptions: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0935 event source feeds: full DML and FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0820 adds retained browser downloads: read, insert and update, FORCE RLS.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_READ_INSERT_UPDATE_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0930 meeting recordings: FORCE RLS; eight full-DML tables and an
          // append-only event log.
          (tables === FORCE_RLS_TABLES || tables === RUNTIME_DML_TABLES
            ? 9
            : tables === RUNTIME_FULL_DML_TABLES
              ? 8
              : tables === RUNTIME_READ_INSERT_TABLES
                ? 1
                : 0) +
          // 0940 recording voiceprints: three full-DML FORCE-RLS tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 3
            : 0) +
          // 0942 recording live transcript: one full-DML FORCE-RLS table.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0956 per-message app-action grants: one full-DML FORCE-RLS table.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 0998 managed-auth passkeys: one full-DML auth table without RLS,
          // like the other managed-auth tables.
          (tables === NON_RLS_RUNTIME_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? 1
            : 0) +
          // 1060 EU-only inference: a runtime-read-only setting and its
          // history with no runtime privileges, both FORCE RLS.
          (tables === RUNTIME_READ_ONLY_TABLES || tables === RUNTIME_DML_TABLES ? 1 : 0) +
          (tables === FORCE_RLS_TABLES ? 2 : tables === PROTECTED_NO_DIRECT_DML_TABLES ? 1 : 0) +
          // 1032 Knowledge collection activity: FORCE RLS, reached only
          // through the Knowledge owner's routines; no runtime DML.
          (tables === FORCE_RLS_TABLES || tables === PROTECTED_NO_DIRECT_DML_TABLES ? 2 : 0) +
          // Migrations with an entry in runtime-posture-migrations/, one file each.
          migrationTableCount(tableClass(tables)) +
          // 1445 and 1446 drop slack_agents and bot_templates: two full-DML FORCE-RLS tables.
          (tables === FORCE_RLS_TABLES ||
          tables === RUNTIME_FULL_DML_TABLES ||
          tables === RUNTIME_DML_TABLES
            ? -2
            : 0) +
          (tables === FORCE_RLS_TABLES || tables === PROTECTED_NO_DIRECT_DML_TABLES
            ? length +
              personalResourceProtectedTableCount +
              managedAuthSessionSetProtectedTableCount +
              organizationRecoveryProtectedTableCount +
              // 0739 vault tables: FORCE RLS, reached only through vault routines.
              runtimePosture.VAULT_TABLES.length +
              2 // Protected MCP and managed sign-in operation ledgers; no runtime DML.
            : length);
        expect(tables).toHaveLength(expectedLength);
        expect(new Set(tables).size).toBe(tables.length);
        expect([...tables].sort()).toEqual([...tables]);
      }

      expect(Object.keys(RUNTIME_TABLE_PRIVILEGES).sort()).toEqual([...RUNTIME_DML_TABLES]);
      const tableCount =
        (hasCurrentMainActivityLedger ? 344 : 218) +
        9 +
        12 +
        2 +
        2 +
        2 -
        3 +
        1 +
        1 +
        3 +
        8 +
        1 +
        6 +
        1 +
        16 + // M2 and M3 runtime-store migrations add sixteen FORCE-RLS tables with explicit runtime DML contracts.
        1 + // Session content blobs: append-only, session-owned.
        1 + // 0690 organization model defaults: full-DML, FORCE-RLS.
        2 + // 0692 agent admin access allowance and session grants: full-DML, FORCE-RLS.
        1 + // 0696 single-use enroll-token redemptions: full-DML, FORCE-RLS.
        1 + // 0761 schedule reconciliation outbox: full-DML, FORCE-RLS.
        8 + // 0776 Site Data tables: full-DML, FORCE-RLS.
        10 + // 0782 published Sites tables: FORCE-RLS; nine full-DML, one read-only.
        5 + // 0783 Site SQL tables: full-DML, FORCE-RLS.
        4 + // 0790 Site platform usage tables: full-DML, FORCE-RLS.
        1 + // 0792 schedule blocker reviews: full-DML, FORCE-RLS.
        2 + // 0797 subscription plan state and periods: read-only, FORCE-RLS.
        1 + // 0796 subscription operation receipts: read-only, FORCE-RLS.
        1 + // 0820 retained browser downloads: read, insert and update, FORCE-RLS.
        1 + // 0842 owner-scoped Site chat access: full-DML, FORCE-RLS.
        1 + // 0846 independently owned session title jobs: full-DML, FORCE-RLS.
        1 + // 0908 personal Site opens: full-DML, FORCE-RLS.
        1 + // 0909 session message search texts: read and insert, FORCE-RLS.
        6 + // 0934 Teams durable integration state: full-DML, FORCE-RLS.
        8 + // 0929 event triggers: seven full-DML FORCE-RLS tables and one routing table.
        9 + // 0930 meeting recordings: FORCE-RLS; eight full-DML, one read and insert.
        1 + // 0932 MCP Events subscriptions: full-DML, FORCE-RLS.
        1 + // 0935 event source feeds: full-DML, FORCE-RLS.
        3 + // 0940 recording voiceprints: full-DML, FORCE-RLS.
        1 + // 0942 recording live transcript: full-DML, FORCE-RLS.
        1 + // 0949 personal Site sidebar states: full-DML, FORCE-RLS.
        2 + // 0952 secret approval rules and use approvals: full-DML, FORCE-RLS.
        1 + // 0954 recording notes: full-DML, FORCE-RLS.
        1 + // 0959 automation templates: full-DML, FORCE-RLS.
        1 + // 0971 per-message app-action grants: full-DML, FORCE-RLS.
        1 + // 0998 managed-auth passkeys: full-DML auth table without RLS.
        1 + // 1008 bot templates: full-DML, FORCE-RLS.
        1 + // 1031 personal Site tool allowances: full-DML, FORCE-RLS.
        1 + // 1090 personal default machines: full-DML, FORCE-RLS.
        1 + // 1105 workspace activity facts: read and insert, FORCE-RLS.
        1 + // 1131 hourly live transcript time per person: full-DML, FORCE-RLS.
        migrationTableTotal(); // Migrations with an entry in runtime-posture-migrations/.
      expect(FORCE_RLS_TABLES).toContain("scheduled_task_event_inbox");
      expect(FORCE_RLS_TABLES).toContain("mcp_event_subscriptions");
      expect(FORCE_RLS_TABLES).toContain("event_source_feeds");
      expect(NON_RLS_RUNTIME_TABLES).toContain("event_ingress_routes");
      expect(RUNTIME_FULL_DML_TABLES).toContain("event_ingress_routes");
      expect(FORCE_RLS_TABLES).toContain("github_installation_repository_removals");
      expect(RUNTIME_FULL_DML_TABLES).toContain("github_installation_repository_removals");
      expect(FORCE_RLS_TABLES).toContain("site_opens");
      expect(RUNTIME_FULL_DML_TABLES).toContain("site_opens");
      expect(FORCE_RLS_TABLES).toContain("site_sidebar_states");
      expect(RUNTIME_FULL_DML_TABLES).toContain("site_sidebar_states");
      expect(FORCE_RLS_TABLES).toContain("site_tool_allowances");
      expect(RUNTIME_FULL_DML_TABLES).toContain("site_tool_allowances");
      expect(FORCE_RLS_TABLES).toContain("site_project_placements");
      expect(RUNTIME_FULL_DML_TABLES).toContain("site_project_placements");
      expect(FORCE_RLS_TABLES).toContain("workspace_member_execution_defaults");
      expect(RUNTIME_FULL_DML_TABLES).toContain("workspace_member_execution_defaults");
      expect(FORCE_RLS_TABLES).toContain("recording_live_unbacked_hours");
      expect(RUNTIME_FULL_DML_TABLES).toContain("recording_live_unbacked_hours");
      expect(FORCE_RLS_TABLES).toContain("secret_approval_rules");
      expect(RUNTIME_FULL_DML_TABLES).toContain("secret_approval_rules");
      expect(FORCE_RLS_TABLES).toContain("automation_templates");
      expect(RUNTIME_FULL_DML_TABLES).toContain("automation_templates");
      // 1445 and 1446 dropped the legacy Slack agents and bot templates tables.
      expect(FORCE_RLS_TABLES).not.toContain("bot_templates" as never);
      expect(RUNTIME_FULL_DML_TABLES).not.toContain("bot_templates" as never);
      expect(FORCE_RLS_TABLES).not.toContain("slack_agents" as never);
      expect(RUNTIME_FULL_DML_TABLES).not.toContain("slack_agents" as never);
      expect(FORCE_RLS_TABLES).toContain("secret_use_approvals");
      expect(RUNTIME_FULL_DML_TABLES).toContain("secret_use_approvals");
      expect(FORCE_RLS_TABLES).toContain("session_title_operations");
      expect(RUNTIME_FULL_DML_TABLES).toContain("session_title_operations");
      expect(FORCE_RLS_TABLES).toContain("site_session_access");
      expect(RUNTIME_FULL_DML_TABLES).toContain("site_session_access");
      expect(FORCE_RLS_TABLES).toContain("organization_model_defaults");
      expect(RUNTIME_FULL_DML_TABLES).toContain("organization_model_defaults");
      expect(RUNTIME_TABLE_PRIVILEGES.organization_model_defaults).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      expect(RUNTIME_TABLE_PRIVILEGES.credit_debit_allocations).toEqual(["SELECT", "INSERT"]);
      for (const removed of [
        "workspace_packs",
        "pack_installations",
        "pack_installation_components",
      ]) {
        expect(FORCE_RLS_TABLES as readonly string[]).not.toContain(removed);
        expect(RUNTIME_TABLE_PRIVILEGES[removed]).toBeUndefined();
      }
      for (const table of [
        "organization_integration_policies",
        "organization_integration_policy_operations",
      ] as const) {
        expect(FORCE_RLS_TABLES).toContain(table);
        expect(RUNTIME_TABLE_PRIVILEGES[table]).toEqual(["SELECT"]);
      }
      expect(RUNTIME_TABLE_PRIVILEGES.host_mcp_resolvers).toEqual(["SELECT", "INSERT", "UPDATE"]);
      expect(RUNTIME_TABLE_PRIVILEGES.host_mcp_resolver_operations).toEqual(["SELECT", "INSERT"]);
      expect(FORCE_RLS_TABLES).toContain("mcp_operations");
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain("mcp_operations");
      expect(RUNTIME_TABLE_PRIVILEGES.mcp_operations).toBeUndefined();
      expect(FORCE_RLS_TABLES).toContain("managed_sign_in_method_operations");
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain("managed_sign_in_method_operations");
      expect(RUNTIME_TABLE_PRIVILEGES.managed_sign_in_method_operations).toBeUndefined();
      expect(FORCE_RLS_TABLES).toContain("host_mcp_turn_authorities");
      expect(RUNTIME_TABLE_PRIVILEGES.host_mcp_turn_authorities).toEqual(["SELECT", "INSERT"]);
      for (const table of ["host_mcp_bindings", "host_mcp_delegations"] as const) {
        expect(FORCE_RLS_TABLES).toContain(table);
        expect(RUNTIME_TABLE_PRIVILEGES[table]).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
      }
      for (const table of [
        "workspace_credential_providers",
        "workspace_webhook_deliveries",
        "workspace_webhooks",
        "organization_credential_providers",
        "organization_webhook_deliveries",
        "organization_webhooks",
      ] as const) {
        expect(FORCE_RLS_TABLES).toContain(table);
        expect(RUNTIME_TABLE_PRIVILEGES[table]).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
      }
      expect(FORCE_RLS_TABLES).toContain("integration_oauth_pending_states");
      expect(RUNTIME_TABLE_PRIVILEGES.integration_oauth_pending_states).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      expect(new Set([...RUNTIME_DML_TABLES, ...PROTECTED_NO_DIRECT_DML_TABLES]).size).toBe(
        tableCount +
          -7 + // 1430 drops the retired Knowledge sync tables.
          1 + // 1106 external member revocation markers.
          1 + // 1092 chat share links.
          3 + // 0981-0982 promotional funding and signed machine evidence.
          2 + // 0600 organization key workspace scope join and 0603 service accounts.
          3 +
          1 + // 0725 organization privacy preferences.
          2 + // 1060 EU-only inference setting and its history.
          2 + // 0890 model fact reconciliation progress and candidates.
          2 + // 1032 Knowledge collection activity.
          runtimePosture.VAULT_TABLES.length + // 0739 vault tables.
          personalResourceProtectedTableCount +
          managedAuthSessionSetProtectedTableCount +
          organizationRecoveryProtectedTableCount -
          8 -
          2, // 1445 and 1446 dropped slack_agents and bot_templates.
      );
      expect(new Set([...FORCE_RLS_TABLES, ...NON_RLS_RUNTIME_TABLES]).size).toBe(
        tableCount +
          -7 + // 1430 drops the retired Knowledge sync tables.
          1 + // 1106 external member revocation markers.
          1 + // 1092 chat share links.
          3 + // 0981-0982 promotional funding and signed machine evidence.
          2 + // 0600 organization key workspace scope join and 0603 service accounts.
          3 +
          1 + // 0725 organization privacy preferences.
          2 + // 1060 EU-only inference setting and its history.
          2 + // 0890 model fact reconciliation progress and candidates.
          2 + // 1032 Knowledge collection activity.
          runtimePosture.VAULT_TABLES.length + // 0739 vault tables.
          personalResourceProtectedTableCount +
          managedAuthSessionSetProtectedTableCount +
          organizationRecoveryProtectedTableCount -
          8 -
          2, // 1445 and 1446 dropped slack_agents and bot_templates.
      );
      expect(RUNTIME_TABLE_PRIVILEGES.feedback_submissions).toEqual(["SELECT", "INSERT"]);
      expect(RUNTIME_TABLE_PRIVILEGES.memory_slack_publication_configurations).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      expect(RUNTIME_TABLE_PRIVILEGES.memory_slack_publications).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      expect(RUNTIME_TABLE_PRIVILEGES.memory_slack_publication_receipts).toEqual([
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
      ]);
      if (hasCurrentMainActivityLedger) {
        expect(RUNTIME_TABLE_PRIVILEGES.browser_state_uploads).toEqual([
          "SELECT",
          "INSERT",
          "UPDATE",
        ]);
        expect(RUNTIME_TABLE_PRIVILEGES.editable_artifact_session_links).toEqual([
          "SELECT",
          "INSERT",
          "UPDATE",
        ]);
        expect(RUNTIME_TABLE_PRIVILEGES.workspace_session_activity_revisions).toEqual([
          // The xid expand release must not change old replicas' readiness or
          // finalizer grants. Contract removal belongs to a subsequent release.
          "SELECT",
          "UPDATE",
        ]);
        expect(RUNTIME_TABLE_PRIVILEGES.slack_user_link_access_requests).toEqual([
          "SELECT",
          "INSERT",
          "UPDATE",
        ]);
        expect(RUNTIME_TABLE_PRIVILEGES.slack_user_link_access_request_operations).toEqual([
          "SELECT",
          "INSERT",
        ]);
      }
      expect(
        FORCE_RLS_TABLES.every(
          (table) =>
            table in RUNTIME_TABLE_PRIVILEGES ||
            new Set<string>(PROTECTED_NO_DIRECT_DML_TABLES).has(table),
        ),
      ).toBe(true);
      return;
    }

    const contracts = [
      [FORCE_RLS_TABLES, 222],
      [NON_RLS_RUNTIME_TABLES, 12],
      [RUNTIME_FULL_DML_TABLES, 136],
      [RUNTIME_READ_ONLY_TABLES, 16],
      [RUNTIME_READ_UPDATE_TABLES, 1],
      [RUNTIME_READ_INSERT_TABLES, 41],
      [RUNTIME_READ_INSERT_UPDATE_TABLES, 18],
      [PROTECTED_NO_DIRECT_DML_TABLES, 27],
      [RUNTIME_DML_TABLES, 212],
    ] as const;
    for (const [tables, length] of contracts) {
      expect(tables).toHaveLength(length);
      expect(new Set(tables).size).toBe(tables.length);
      expect([...tables].sort()).toEqual([...tables]);
    }

    expect(Object.keys(RUNTIME_TABLE_PRIVILEGES).sort()).toEqual([...RUNTIME_DML_TABLES]);
    expect(new Set([...RUNTIME_DML_TABLES, ...PROTECTED_NO_DIRECT_DML_TABLES]).size).toBe(239);
    expect(new Set([...FORCE_RLS_TABLES, ...NON_RLS_RUNTIME_TABLES]).size).toBe(234);
    expect(RUNTIME_TABLE_PRIVILEGES.editable_artifact_session_links).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE",
    ]);
    expect(RUNTIME_TABLE_PRIVILEGES.workspace_session_activity_revisions).toEqual([
      "SELECT",
      "UPDATE",
    ]);
    expect(RUNTIME_TABLE_PRIVILEGES.slack_user_link_access_requests).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE",
    ]);
    expect(RUNTIME_TABLE_PRIVILEGES.slack_user_link_access_request_operations).toEqual([
      "SELECT",
      "INSERT",
    ]);
    expect(
      FORCE_RLS_TABLES.every(
        (table) =>
          table in RUNTIME_TABLE_PRIVILEGES ||
          new Set<string>(PROTECTED_NO_DIRECT_DML_TABLES).has(table),
      ),
    ).toBe(true);
  });

  test("accepts the exact least-privilege FORCE-RLS contract", () => {
    expect(evaluateRuntimeDatabasePosture(safePosture(), options)).toEqual([]);
  });

  test("organization integration helpers require owner-fenced fixed-path execution", () => {
    const posture = safePosture();
    posture.tables.push({
      ...knowledgeAuthorityTables()[0]!,
      name: "organization_webhook_deliveries",
    });
    const routine = {
      name: "claim_organization_webhook_deliveries_v1(uuid, integer, integer)",
      owner: "opengeni_migrator",
      execute: true,
      publicExecute: false,
      securityDefiner: true,
      configuration: ["search_path=pg_catalog, public, pg_temp"],
    };
    posture.privateRoutines.push(routine);
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    routine.publicExecute = true;
    expect(
      evaluateRuntimeDatabasePosture(posture, options).some((value) =>
        value.includes("integration routine"),
      ),
    ).toBe(true);
    routine.publicExecute = false;
    routine.owner = "other_owner";
    expect(
      evaluateRuntimeDatabasePosture(posture, options).some((value) =>
        value.includes("integration routine"),
      ),
    ).toBe(true);
    routine.owner = "opengeni_migrator";
    for (const path of [
      "search_path=public",
      'search_path="$user", public',
      "search_path=pg_temp, public, pg_catalog",
      "search_path=pg_catalog, foreign_schema, pg_temp",
      "search_path=pg_catalog, public, untrusted, pg_temp",
    ]) {
      routine.configuration = [path];
      expect(
        evaluateRuntimeDatabasePosture(posture, options).some((value) =>
          value.includes("integration routine"),
        ),
      ).toBe(true);
    }
    posture.schemas.push(
      { ...posture.schemas[0]!, name: "tenantx" },
      { ...posture.schemas[0]!, name: "Tenant Space" },
    );
    for (const privateRoutine of posture.privateRoutines) {
      if (
        (SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES as readonly string[]).includes(
          privateRoutine.name,
        ) &&
        !FIXED_SEARCH_PATH_PRIVATE_ROUTINES.has(privateRoutine.name)
      ) {
        privateRoutine.configuration = [
          "search_path=pg_catalog, tenantx, opengeni_private, pg_temp",
        ];
      }
    }
    routine.configuration = ["search_path=pg_catalog, tenantx, pg_temp"];
    expect(
      evaluateRuntimeDatabasePosture(posture, { ...options, targetSchema: "tenantx" }),
    ).toEqual([]);
    for (const privateRoutine of posture.privateRoutines) {
      if (
        (SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES as readonly string[]).includes(
          privateRoutine.name,
        ) &&
        !FIXED_SEARCH_PATH_PRIVATE_ROUTINES.has(privateRoutine.name)
      ) {
        privateRoutine.configuration = [
          'search_path=pg_catalog, "Tenant Space", opengeni_private, pg_temp',
        ];
      }
    }
    routine.configuration = ['search_path=pg_catalog, "Tenant Space", pg_temp'];
    expect(
      evaluateRuntimeDatabasePosture(posture, { ...options, targetSchema: "Tenant Space" }),
    ).toEqual([]);
  });

  test("integration policy mutation requires a same-owner definer with a safe search path", () => {
    const fixture = () => {
      const posture = safePosture();
      for (const name of [
        "organization_integration_policies",
        "organization_integration_policy_operations",
        "organization_memberships",
        "api_keys",
        "workspaces",
      ]) {
        if (!posture.tables.some((table) => table.name === name))
          posture.tables.push({ ...posture.tables[0]!, name });
      }
      return posture;
    };
    expect(evaluateRuntimeDatabasePosture(fixture(), options)).not.toContain(
      "organization integration policy mutation capability is missing or unsafe",
    );
    for (const patch of [
      { execute: false },
      { publicExecute: true },
      { securityDefiner: false },
      { owner: "other_owner" },
      { configuration: ["search_path=public"] },
    ]) {
      const posture = fixture();
      const routine = posture.privateRoutines.find((candidate) =>
        candidate.name.startsWith("update_organization_integration_policy("),
      )!;
      Object.assign(routine, patch);
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        "organization integration policy mutation capability is missing or unsafe",
      );
    }
    const missing = fixture();
    missing.privateRoutines = missing.privateRoutines.filter(
      (candidate) => !candidate.name.startsWith("update_organization_integration_policy("),
    );
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "organization integration policy mutation capability is missing or unsafe",
    );
  });

  test("external membership operation seams require the live credential authority owner", () => {
    const posture = safePosture();
    posture.tables.find((table) => table.name === "api_keys")!.owner = "different_owner";
    for (const name of [
      "lookup_external_identity",
      "prepare_external_workspace_membership_operation",
      "record_external_workspace_membership_operation",
    ]) {
      expect(
        evaluateRuntimeDatabasePosture(posture, options).some(
          (message) => message.includes(name) && message.includes("owners do not match"),
        ),
      ).toBe(true);
    }
  });

  test("external provisioner requires all authority tables owned by its definer", () => {
    const missing = safePosture();
    missing.tables = missing.tables.filter((table) => table.name !== "external_identities");
    expect(
      evaluateRuntimeDatabasePosture(missing, options).some(
        (message) => message.includes("ensure_external_identity") && message.includes("missing"),
      ),
    ).toBe(true);
    const split = safePosture();
    split.tables = split.tables.map((table) =>
      table.name === "external_identities" ? { ...table, owner: "unrelated_owner" } : table,
    );
    expect(
      evaluateRuntimeDatabasePosture(split, options).some(
        (message) =>
          message.includes("ensure_external_identity") && message.includes("owners do not match"),
      ),
    ).toBe(true);
  });

  test("enforces the automatic session title fanout capability boundary", () => {
    const posture = safePosture();
    posture.privateTables.push({
      name: "automatic_session_title_fanout_outbox_v1",
      owner: "opengeni_migrator",
      rlsEnabled: true,
      rlsForced: true,
      rlsActive: true,
      policyCount: 1,
      select: false,
      insert: false,
      update: false,
      delete: false,
    });
    posture.privateRoutines.push(
      {
        name: "enqueue_automatic_session_title_fanout_v1(uuid, uuid, uuid, uuid)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: false,
      },
      {
        name: "claim_automatic_session_title_fanout_v1(integer)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "mark_automatic_session_title_fanout_delivered_v1(uuid, uuid)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "mark_automatic_session_title_fanout_failed_v1(uuid, uuid, text)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
      },
      {
        name: "enforce_automatic_session_title_policy_v1()",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: false,
      },
      {
        name: "automatic_session_title_fanout_due_v1()",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, pg_temp"],
      },
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);

    const enqueue = posture.privateRoutines.find((routine) =>
      routine.name.startsWith("enqueue_automatic_session_title_fanout_v1("),
    )!;
    const claim = posture.privateRoutines.find((routine) =>
      routine.name.startsWith("claim_automatic_session_title_fanout_v1("),
    )!;
    const policyTrigger = posture.privateRoutines.find(
      (routine) => routine.name === "enforce_automatic_session_title_policy_v1()",
    )!;
    enqueue.execute = false;
    enqueue.publicExecute = true;
    enqueue.securityDefiner = true;
    claim.execute = false;
    claim.publicExecute = true;
    claim.securityDefiner = false;
    policyTrigger.execute = false;
    policyTrigger.publicExecute = true;
    policyTrigger.securityDefiner = true;

    posture.privateTables.at(-1)!.insert = true;
    posture.privateTables.at(-1)!.rlsForced = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("does not FORCE RLS"),
        expect.stringContaining("forbidden direct privileges on private table"),
        expect.stringContaining(
          "runtime role lacks rolling-compatible automatic session title fanout migration helper",
        ),
        expect.stringContaining(
          "PUBLIC has forbidden automatic session title fanout migration helper",
        ),
        expect.stringContaining("must be SECURITY INVOKER"),
        expect.stringContaining("runtime role lacks automatic session title fanout capability"),
        expect.stringContaining("PUBLIC has forbidden automatic session title fanout capability"),
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining(
          "runtime role lacks rolling-compatible automatic session title policy trigger",
        ),
        expect.stringContaining("PUBLIC has forbidden automatic session title policy trigger"),
        expect.stringContaining("must be SECURITY INVOKER"),
      ]),
    );
  });

  test("a maintenance work check carries exactly its claim's authority", () => {
    const violation = "maintenance work check knowledge_index_due_v1(text, integer)";
    expect(evaluateRuntimeDatabasePosture(safePosture(), options)).toEqual([]);
    const unsafe = (
      mutate: (routine: RuntimeDatabasePosture["privateRoutines"][number]) => void,
    ) => {
      const posture = safePosture();
      mutate(
        posture.privateRoutines.find(
          (routine) => routine.name === "knowledge_index_due_v1(text, integer)",
        )!,
      );
      return evaluateRuntimeDatabasePosture(posture, options).some((message) =>
        message.startsWith(violation),
      );
    };
    expect(unsafe((routine) => (routine.owner = "opengeni_app_owner"))).toBe(true);
    expect(unsafe((routine) => (routine.publicExecute = true))).toBe(true);
    expect(unsafe((routine) => (routine.execute = false))).toBe(true);
    expect(unsafe((routine) => (routine.securityDefiner = false))).toBe(true);
    expect(unsafe((routine) => (routine.configuration = ["search_path=public"]))).toBe(true);
    const missing = safePosture();
    missing.privateRoutines = missing.privateRoutines.filter(
      (routine) => routine.name !== "knowledge_index_due_v1(text, integer)",
    );
    expect(
      evaluateRuntimeDatabasePosture(missing, options).some((message) =>
        message.startsWith(violation),
      ),
    ).toBe(true);
    // Before the claim exists, its check is not required.
    missing.targetRoutines = missing.targetRoutines.filter(
      (routine) => routine.name !== "knowledge_index_claim(text, integer, integer)",
    );
    expect(
      evaluateRuntimeDatabasePosture(missing, options).some((message) =>
        message.startsWith(violation),
      ),
    ).toBe(false);
  });

  test("keeps pre-policy binaries ready against the post-policy-migration private routine catalog", () => {
    const postPolicyMigrationRoutines = [
      {
        name: "enqueue_automatic_session_title_fanout_v1(uuid, uuid, uuid, uuid)",
        owner: "opengeni_migrator",
        execute: true,
      },
      {
        name: "claim_automatic_session_title_fanout_v1(integer)",
        owner: "opengeni_migrator",
        execute: true,
      },
      {
        name: "mark_automatic_session_title_fanout_delivered_v1(uuid, uuid)",
        owner: "opengeni_migrator",
        execute: true,
      },
      {
        name: "mark_automatic_session_title_fanout_failed_v1(uuid, uuid, text)",
        owner: "opengeni_migrator",
        execute: true,
      },
      {
        name: "enforce_automatic_session_title_policy_v1()",
        owner: "opengeni_migrator",
        execute: true,
      },
    ];
    const evaluatePrePolicyPrivateRoutinePosture = () =>
      postPolicyMigrationRoutines.flatMap((routine) => {
        const violations: string[] = [];
        if (routine.owner === options.expectedRole) {
          violations.push(`runtime role owns private routine ${routine.name}`);
        }
        // These title routines are not in the pre-policy binary's narrow
        // artifact-helper exception, so every one must remain executable.
        if (!routine.execute) {
          violations.push(`runtime role lacks EXECUTE on private routine ${routine.name}`);
        }
        return violations;
      });

    expect(evaluatePrePolicyPrivateRoutinePosture()).toEqual([]);
    postPolicyMigrationRoutines.at(-1)!.execute = false;
    expect(evaluatePrePolicyPrivateRoutinePosture()).toEqual([
      "runtime role lacks EXECUTE on private routine enforce_automatic_session_title_policy_v1()",
    ]);
  });

  test("enforces the exact personal-resource private capability boundary", () => {
    const posture = safePosture();
    const capabilityTable = posture.privateTables.find(
      (table) => table.name === "personal_resource_delegation_capabilities",
    )!;
    const capabilityRoutine = posture.privateRoutines.find(
      (routine) => routine.name === "personal_resource_delegation_capability_active(text)",
    )!;
    capabilityTable.select = true;
    capabilityRoutine.owner = "another_owner";
    capabilityRoutine.execute = false;
    capabilityRoutine.publicExecute = true;
    capabilityRoutine.securityDefiner = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("does not match table owner"),
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining("runtime role lacks personal-resource capability predicate"),
        expect.stringContaining("PUBLIC has forbidden personal-resource capability predicate"),
        expect.stringContaining("forbidden direct privileges on private table"),
      ]),
    );
  });

  test("enforces the exact personal-document private capability boundary", () => {
    const posture = safePosture();
    const capabilityTable = posture.privateTables.find(
      (table) => table.name === "personal_document_authority_capabilities",
    )!;
    const capabilityRoutine = posture.privateRoutines.find(
      (routine) => routine.name === "personal_document_authority_capability_active(text)",
    )!;
    capabilityTable.insert = true;
    capabilityRoutine.owner = "another_owner";
    capabilityRoutine.execute = false;
    capabilityRoutine.publicExecute = true;
    capabilityRoutine.securityDefiner = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("does not match table owner"),
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining("runtime role lacks personal-document capability predicate"),
        expect.stringContaining("PUBLIC has forbidden personal-document capability predicate"),
        expect.stringContaining("forbidden direct privileges on private table"),
      ]),
    );
  });

  test("enforces the exact document-migration private capability boundary", () => {
    const posture = safePosture();
    const capabilityTable = posture.privateTables.find(
      (table) => table.name === "document_migration_capabilities",
    )!;
    const capabilityRoutine = posture.privateRoutines.find(
      (routine) => routine.name === "document_migration_capability_active(text)",
    )!;
    capabilityTable.update = true;
    capabilityRoutine.owner = "another_owner";
    capabilityRoutine.execute = false;
    capabilityRoutine.publicExecute = true;
    capabilityRoutine.securityDefiner = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("does not match table owner"),
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining("runtime role lacks document-migration capability predicate"),
        expect.stringContaining("PUBLIC has forbidden document-migration capability predicate"),
        expect.stringContaining("forbidden direct privileges on private table"),
      ]),
    );
  });

  test("enforces the connection-tenancy backfill capability boundary", () => {
    const posture = safePosture();
    const capabilityTable = posture.privateTables.find(
      (table) => table.name === "connection_tenancy_backfill_capabilities",
    )!;
    const capabilityRoutine = posture.privateRoutines.find(
      (routine) => routine.name === "connection_tenancy_backfill_capability_active(uuid)",
    )!;
    capabilityTable.update = true;
    capabilityRoutine.owner = "another_owner";
    capabilityRoutine.execute = false;
    capabilityRoutine.publicExecute = true;
    capabilityRoutine.securityDefiner = false;

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("does not match table owner"),
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining(
          "runtime role lacks connection-tenancy backfill capability predicate",
        ),
        expect.stringContaining(
          "PUBLIC has forbidden connection-tenancy backfill capability predicate",
        ),
        expect.stringContaining("forbidden direct privileges on private table"),
      ]),
    );
  });

  test("accepts public-schema authority owned by the two protected tables", () => {
    const posture = safePosture();
    posture.schemas[0]!.owner = "pg_database_owner";
    for (const routine of posture.targetRoutines) {
      if (
        routine.name.includes("personal_github_repository") ||
        routine.name.includes("scoped_variable_set") ||
        (routine.name.includes("scoped_rig") && !routine.name.startsWith("scheduled_")) ||
        routine.name.includes("scoped_enrollment") ||
        routine.name.includes("scoped_sandbox") ||
        routine.name.includes("scoped_machine_dependent_sessions") ||
        (routine.name.includes("personal_machine") &&
          !(runtimePosture.RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES as readonly string[]).includes(
            routine.name,
          )) ||
        routine.name.startsWith("get_session_attempt_machine(") ||
        routine.name.startsWith("get_session_machine_access(") ||
        routine.name.includes("connected_machine_audience") ||
        routine.name.includes("subscription_codex_refresh") ||
        routine.name.includes("authorize_subscription_ownerless_session_access") ||
        routine.name.includes("authorize_subscription_personal_placement_access") ||
        (runtimePosture.VAULT_RUNTIME_ROUTINES as readonly string[]).includes(routine.name)
      ) {
        routine.owner = "pg_database_owner";
      }
    }

    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
  });

  test("current readiness still requires the chat-visible machine access capability", () => {
    const posture = safePosture();
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => routine.name !== "get_session_machine_access(uuid, uuid, uuid)",
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "target-schema runtime capability get_session_machine_access(uuid, uuid, uuid) is missing or ambiguous",
    );
  });

  test("Knowledge capabilities must share their authority-table owner even in public", () => {
    const posture = safePosture();
    const routine = posture.targetRoutines.find(
      (item) => item.name === "knowledge_entry_apply(uuid, uuid, jsonb, jsonb)",
    )!;
    routine.owner = "pg_database_owner";
    posture.schemas[0]!.owner = "pg_database_owner";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "Knowledge capability knowledge_entry_apply(uuid, uuid, jsonb, jsonb) owner pg_database_owner does not match knowledge_entries owner opengeni_migrator",
    );
  });

  test("keeps dedicated-schema same-owner authority accepted", () => {
    const posture = safePosture();
    posture.schemas[0]!.name = "tenantx";
    for (const routine of posture.privateRoutines) {
      if (
        (SUBSCRIPTION_M3_PRECURSOR_PRIVATE_ROUTINES as readonly string[]).includes(routine.name)
      ) {
        if (!FIXED_SEARCH_PATH_PRIVATE_ROUTINES.has(routine.name)) {
          routine.configuration = ["search_path=pg_catalog, tenantx, opengeni_private, pg_temp"];
        }
      }
    }

    expect(
      evaluateRuntimeDatabasePosture(posture, {
        ...options,
        targetSchema: "tenantx",
      }),
    ).toEqual([]);
  });

  test("fails closed on missing or split knowledge authority table ownership", () => {
    const missing = safePosture();
    missing.tables = missing.tables.filter((table) => table.name !== "knowledge_source_objects");
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) authority tables are missing: knowledge_source_objects",
    );

    const split = safePosture();
    split.tables.find((table) => table.name === "knowledge_source_objects")!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(split, options)).toContain(
      "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) authority table owners do not match: knowledge_sources=opengeni_migrator, knowledge_source_objects=another_owner",
    );
  });

  test("rejects knowledge authority routine and table owner mismatch", () => {
    const posture = safePosture();

    posture.targetRoutines.find(
      (routine) => routine.name === "knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
    )!.owner = "another_owner";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) owner another_owner does not match authority table owner opengeni_migrator",
    );
  });

  test("fails closed on missing or split canonical human identity authority", () => {
    const missing = safePosture();
    missing.tables = missing.tables.filter(
      (table) => table.name !== "canonical_human_login_bindings",
    );
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "target-schema runtime capability ensure_canonical_human_identity(text, text) canonical identity authority tables are missing",
    );

    const split = safePosture();
    split.tables.find((table) => table.name === "canonical_human_identity_operations")!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(split, options)).toContain(
      "target-schema runtime capability ensure_canonical_human_identity(text, text) authority table owners do not match: canonical_human_identities=opengeni_migrator, canonical_human_identity_subjects=opengeni_migrator, canonical_human_login_bindings=opengeni_migrator, canonical_human_identity_operations=another_owner",
    );
  });

  test("fails closed on missing or split managed-auth session-set authority", () => {
    const routineName = "managed_auth_session_set_authority_state(text)";
    const missing = safePosture();
    missing.tables = missing.tables.filter((table) => table.name !== "managed_auth_session_sets");
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      `target-schema runtime capability ${routineName} managed auth session-set authority tables are missing`,
    );

    const split = safePosture();
    split.tables.find((table) => table.name === "managed_auth_session_set_operations")!.owner =
      "another_owner";
    expect(
      evaluateRuntimeDatabasePosture(split, options).some(
        (violation) =>
          violation.startsWith(
            `target-schema runtime capability ${routineName} authority table owners do not match:`,
          ) && violation.includes("managed_auth_session_set_operations=another_owner"),
      ),
    ).toBe(true);

    const routineMismatch = safePosture();
    routineMismatch.targetRoutines.find((routine) => routine.name === routineName)!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(routineMismatch, options)).toContain(
      `target-schema runtime capability ${routineName} owner another_owner does not match authority table owner opengeni_migrator`,
    );
  });

  test("fails closed on missing or split organization recovery authority", () => {
    const routineName = "organization_recovery_command(jsonb)";
    const missing = safePosture();
    missing.tables = missing.tables.filter(
      (table) => table.name !== "organization_recovery_policy_heads",
    );
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      `target-schema runtime capability ${routineName} organization recovery authority tables are missing`,
    );

    const split = safePosture();
    split.tables.find((table) => table.name === "organization_recovery_operations")!.owner =
      "another_owner";
    expect(
      evaluateRuntimeDatabasePosture(split, options).some(
        (violation) =>
          violation.startsWith(
            `target-schema runtime capability ${routineName} authority table owners do not match:`,
          ) && violation.includes("organization_recovery_operations=another_owner"),
      ),
    ).toBe(true);

    const routineMismatch = safePosture();
    routineMismatch.targetRoutines.find((routine) => routine.name === routineName)!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(routineMismatch, options)).toContain(
      `target-schema runtime capability ${routineName} owner another_owner does not match authority table owner opengeni_migrator`,
    );
  });

  test("requires same-owner organization membership lifecycle authority", () => {
    const routineName = "organization_membership_command(jsonb)";

    const missing = safePosture();
    missing.tables = missing.tables.filter(
      (table) => table.name !== "organization_user_retention_object_obligations",
    );
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      `target-schema runtime capability ${routineName} authority tables are missing: organization_user_retention_object_obligations`,
    );

    const split = safePosture();
    split.tables.find(
      (table) => table.name === "organization_user_retention_deletion_events",
    )!.owner = "another_owner";
    expect(
      evaluateRuntimeDatabasePosture(split, options).some((violation) =>
        violation.startsWith(
          `target-schema runtime capability ${routineName} authority table owners do not match:`,
        ),
      ),
    ).toBe(true);

    const invalidRoutine = safePosture();
    invalidRoutine.targetRoutines.find((routine) => routine.name === routineName)!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(invalidRoutine, options)).toContain(
      `target-schema runtime capability ${routineName} owner another_owner does not match authority table owner opengeni_migrator`,
    );
  });

  test("classifies canonical human identity tables as FORCE-RLS with no direct DML", () => {
    for (const table of [
      "canonical_human_identities",
      "canonical_human_identity_operations",
      "canonical_human_identity_subjects",
      "canonical_human_login_bindings",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
  });

  test("classifies managed-auth session-set tables as FORCE-RLS with no direct DML", () => {
    for (const table of managedAuthSessionSetAuthorityTableNames) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toEqual(
      expect.arrayContaining([
        "managed_auth_session_set_authority_state(text)",
        "managed_auth_session_set_snapshot(text, text, boolean, boolean, boolean)",
        "managed_auth_session_set_mutate(text, text, uuid, text, bigint, bigint, text, uuid, uuid, uuid, text, text)",
        "managed_auth_actor_mutation_lease_acquire(text, bigint, uuid, integer)",
        "managed_auth_actor_mutation_lease_release(text, uuid)",
        "managed_auth_actor_mutation_lease_validate(text, bigint, uuid)",
      ]),
    );
  });

  test("classifies organization recovery tables as FORCE-RLS with no direct DML", () => {
    for (const table of organizationRecoveryAuthorityTableNames) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toEqual(
      expect.arrayContaining([
        "get_organization_recovery_overview(uuid, text, jsonb, text, text)",
        "organization_recovery_command(jsonb)",
      ]),
    );
  });

  test("classifies organization private-session settings as capability-only FORCE-RLS state", () => {
    for (const table of [
      "organization_private_session_setting_events",
      "organization_private_session_settings",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    for (const routine of [
      "get_private_session_create_policy(uuid, uuid, text)",
      "get_organization_private_session_settings(uuid, text)",
      "update_organization_private_session_settings(uuid, text, boolean, bigint, uuid)",
    ] as const) {
      expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(routine);
    }
    expect(RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES).toContain(
      "organization_private_sessions_enabled(uuid)",
    );
  });

  test("classifies ordered session Variable Set attachments as lifecycle-only FORCE-RLS state", () => {
    expect(FORCE_RLS_TABLES).toContain("session_variable_set_attachments");
    expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain("session_variable_set_attachments");
    expect(RUNTIME_FULL_DML_TABLES).not.toContain("session_variable_set_attachments");
    expect(RUNTIME_TABLE_PRIVILEGES.session_variable_set_attachments).toBeUndefined();
  });

  test("classifies MCP OAuth exact-key state and tool approvals explicitly", () => {
    for (const table of [
      "mcp_oauth_access_tokens",
      "mcp_oauth_authorization_codes",
      "mcp_oauth_authorization_requests",
      "mcp_oauth_clients",
      "mcp_oauth_refresh_tokens",
    ] as const) {
      expect(NON_RLS_RUNTIME_TABLES).toContain(table);
      expect(RUNTIME_FULL_DML_TABLES).toContain(table);
      expect(FORCE_RLS_TABLES).not.toContain(table);
    }
    expect(FORCE_RLS_TABLES).toContain("tool_gateway_approval_capabilities");
    expect(RUNTIME_FULL_DML_TABLES).toContain("tool_gateway_approval_capabilities");
  });

  test("classifies advisory work claims as readable heads with capability-only history", () => {
    expect(FORCE_RLS_TABLES).toEqual(
      expect.arrayContaining([
        "session_work_claims",
        "session_work_claim_revisions",
        "session_work_claim_write_capabilities",
      ]),
    );
    expect(RUNTIME_TABLE_PRIVILEGES.session_work_claims).toEqual(["SELECT"]);
    for (const table of [
      "session_work_claim_revisions",
      "session_work_claim_write_capabilities",
    ] as const) {
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toEqual(
      expect.arrayContaining([
        "upsert_session_work_claim_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, integer, text, text, text, text, text, text, text)",
        "release_session_work_claim_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, integer, text)",
      ]),
    );
  });

  test("classifies organization setup delivery journals as capability-only FORCE-RLS state", () => {
    for (const table of [
      "organization_user_setup_deliveries",
      "organization_user_setup_delivery_attempts",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    for (const routine of [
      "claim_organization_user_setup_delivery(jsonb)",
      "claim_organization_user_setup_delivery_v2(jsonb)",
      "prepare_organization_user_setup_delivery(jsonb)",
      "prepare_organization_user_setup_delivery_v2(jsonb)",
      "settle_organization_user_setup_delivery(jsonb)",
      "preview_organization_user_setup(text)",
      "get_organization_invitation_for_administration(uuid, text, uuid)",
    ] as const) {
      expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(routine);
    }
  });

  test("keeps tenancy backfill activation evidence owner-only", () => {
    expect(RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES).toContain(
      "check_tenancy_backfill_activation_evidence(uuid)",
    );
  });

  test("classifies logical-turn personal-resource ledgers as FORCE-RLS with no direct DML", () => {
    for (const table of [
      "turn_personal_resource_attachment_receipts",
      "turn_personal_resource_once_receipts",
      "turn_personal_resource_snapshots",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
  });

  test("classifies personal GitHub repository selections as lifecycle-only owner authority", () => {
    for (const table of [
      "personal_github_repository_selection_heads",
      "personal_github_repository_selection_operations",
      "personal_github_repository_selections",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toEqual(
      expect.arrayContaining([
        "get_self_personal_github_repository_selection(uuid, uuid, text, uuid)",
        "mutate_self_personal_github_repository_selection(uuid, uuid, text, uuid, bigint, bigint, text, jsonb, boolean)",
      ]),
    );
  });

  test("classifies the Company Brain preference receipt as FORCE-RLS capability-only state", () => {
    expect(FORCE_RLS_TABLES).toContain("company_brain_preference_proposal_receipts");
    expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain("company_brain_preference_proposal_receipts");
    expect(RUNTIME_TABLE_PRIVILEGES.company_brain_preference_proposal_receipts).toBeUndefined();
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(
      "preference_registry_create_knowledge_proposal_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, uuid, text, text, text, text, integer, text, jsonb, timestamp with time zone, text)",
    );
  });

  test("classifies Task-note replacement lineage as FORCE-RLS capability-only state", () => {
    expect(FORCE_RLS_TABLES).toContain("task_note_replacement_receipts");
    expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain("task_note_replacement_receipts");
    expect(RUNTIME_TABLE_PRIVILEGES.task_note_replacement_receipts).toBeUndefined();
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(
      "replace_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, integer, text, text, integer, text)",
    );
  });

  test("classifies governed-learning receipts as FORCE-RLS capability-only state", () => {
    for (const table of [
      "governed_learning_decision_receipts",
      "governed_learning_activation_receipts",
      "governed_learning_activation_undo_receipts",
      "remember_knowledge_confirmation_receipts",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).not.toContain(
      "evaluate_governed_learning_proposal(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, uuid)",
    );
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).not.toContain(
      "activate_governed_learning_decision(uuid, uuid, uuid, uuid)",
    );
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).not.toContain(
      "activate_human_confirmed_learning_decision(uuid, uuid, uuid, uuid, uuid)",
    );
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).not.toContain(
      "confirm_remember_knowledge_claim(uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid)",
    );
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(
      "undo_governed_learning_activation(uuid, uuid, uuid, uuid)",
    );
    expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toEqual(
      expect.arrayContaining([
        "inspect_governed_learning_decisions(uuid, uuid, text, integer)",
        "inspect_governed_learning_activations(uuid, uuid, text, integer)",
        "inspect_governed_learning_activation_undos(uuid, uuid, text, integer)",
      ]),
    );
    expect(FORCE_RLS_TABLES).toContain("workspace_instruction_policy_deactivation_events");
    expect(RUNTIME_READ_ONLY_TABLES).toContain("workspace_instruction_policy_deactivation_events");
    expect(RUNTIME_TABLE_PRIVILEGES.workspace_instruction_policy_deactivation_events).toEqual([
      "SELECT",
    ]);
  });

  test("classifies company-profile agent administration as capability-only organization state", () => {
    for (const table of [
      "company_profile_agent_proposal_receipts",
      "company_profile_agent_confirmation_receipts",
      "company_profile_agent_automatic_activation_receipts",
      "organization_company_profile_agent_policies",
      "organization_company_profile_agent_policy_events",
    ] as const) {
      expect(FORCE_RLS_TABLES).toContain(table);
      expect(PROTECTED_NO_DIRECT_DML_TABLES).toContain(table);
      expect(RUNTIME_TABLE_PRIVILEGES[table]).toBeUndefined();
    }
    for (const routine of [
      "propose_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, text)",
      "propose_company_profile_for_attempt_v2(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, text, text, text)",
      "confirm_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid)",
      "get_company_profile_agent_policy(uuid, uuid, text)",
      "update_company_profile_agent_policy(uuid, uuid, text, text, bigint, uuid)",
    ] as const) {
      expect(RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES).toContain(routine);
    }
    const split = safePosture();
    split.tables.find((table) => table.name === "company_profile_agent_proposal_receipts")!.owner =
      "another_owner";
    expect(
      evaluateRuntimeDatabasePosture(split, options).some((violation) =>
        violation.startsWith(
          "target-schema runtime capability propose_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, text) authority table owners do not match:",
        ),
      ),
    ).toBe(true);
  });

  test("requires same-owner Company Brain preference proposal authority", () => {
    const routineName =
      "preference_registry_create_knowledge_proposal_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, uuid, text, text, text, text, integer, text, jsonb, timestamp with time zone, text)";
    const split = safePosture();
    split.tables.find(
      (table) => table.name === "company_brain_preference_proposal_receipts",
    )!.owner = "another_owner";
    expect(evaluateRuntimeDatabasePosture(split, options)).toContain(
      `target-schema runtime capability ${routineName} authority table owners do not match: company_brain_preference_proposal_receipts=another_owner, preference_registry_events=opengeni_migrator, preference_registry_preferences=opengeni_migrator, preference_registry_revisions=opengeni_migrator, session_attempt_interruptions=opengeni_migrator, session_turn_attempts=opengeni_migrator, session_turns=opengeni_migrator, sessions=opengeni_migrator, workspaces=opengeni_migrator`,
    );

    const invalidRoutine = safePosture();
    invalidRoutine.targetRoutines.find((routine) => routine.name === routineName)!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(invalidRoutine, options)).toContain(
      `target-schema runtime capability ${routineName} owner another_owner does not match authority table owner opengeni_migrator`,
    );
  });

  test("rejects bypass, inheritance, ownership, memberships, and inactive RLS", () => {
    const posture = safePosture();
    posture.identity.bypassRls = true;
    posture.identity.inherit = true;
    posture.identity.canCreateInDatabase = true;
    posture.memberships = ["inherits:database_admin"];
    posture.ownedSchemas = ["public"];
    posture.ownedRelations = ["public.tenant_rows"];
    posture.tables[0]!.owner = "opengeni_app";
    posture.tables[0]!.rlsActive = false;
    posture.tables[0]!.trigger = true;

    const violations = evaluateRuntimeDatabasePosture(posture, options);
    expect(violations).toContain("runtime role has BYPASSRLS");
    expect(violations).toContain("runtime role must be NOINHERIT");
    expect(violations).toContain("runtime role has memberships: inherits:database_admin");
    expect(violations).toContain("runtime role owns schemas: public");
    expect(violations).toContain("runtime role owns relations: public.tenant_rows");
    expect(violations).toContain("table tenant_rows has inactive RLS for runtime role");
    expect(violations).toContain("table tenant_rows grants excess runtime privileges: TRIGGER");
  });

  test("rejects missing known tables even alongside a tolerated new protected table", () => {
    const posture = safePosture();
    posture.tables.push({
      ...posture.tables[0]!,
      name: "unreviewed_tenant_rows",
    });

    expect(
      evaluateRuntimeDatabasePosture(posture, {
        ...options,
        protectedTables: ["tenant_rows", "missing_tenant_rows"],
        tablePrivileges: {
          tenant_rows: ["SELECT", "INSERT", "UPDATE", "DELETE"],
          missing_tenant_rows: ["SELECT", "INSERT", "UPDATE", "DELETE"],
        },
      }),
    ).toEqual(
      expect.arrayContaining([
        "runtime privilege tables are missing: missing_tenant_rows",
        "protected tables are missing: missing_tenant_rows",
      ]),
    );
  });

  test("accepts grants on an unknown securely shaped table only when its row declares exactly them", () => {
    const posture = safePosture();
    const table: RuntimeTablePosture = { ...posture.tables[0]!, name: "future_tenant_rows" };
    posture.tables.push(table);
    const findings = (...rows: RuntimeAccessDeclaration[]) => {
      posture.runtimeAccessDeclarations = rows;
      return evaluateRuntimeDatabasePosture(posture, options);
    };
    const excess = (rights: string) =>
      `table future_tenant_rows grants excess runtime privileges: ${rights}`;
    expect(findings(declaredAccess("future_tenant_rows"))).toEqual([]);
    for (const rows of [
      [],
      [declaredAccess("another_table")],
      [declaredAccess("future_tenant_rows", { schema: "opengeni_private" })],
      [declaredAccess("future_tenant_rows", { rights: ["SELECT"] })],
      [
        declaredAccess("future_tenant_rows", {
          rights: ["SELECT", "INSERT", "DELETE"],
          columnRights: { UPDATE: ["title"] },
        }),
      ],
    ]) {
      expect(findings(...rows)).toContain(excess("SELECT, INSERT, UPDATE, DELETE"));
    }

    // A row may not promise more than the runtime holds either.
    Object.assign(table, { insert: false, update: false, delete: false });
    expect(findings(declaredAccess("future_tenant_rows"))).toContain(excess("SELECT"));
    expect(findings(declaredAccess("future_tenant_rows", { rights: ["SELECT"] }))).toEqual([]);

    // A right limited to columns must name exactly those columns.
    for (const right of ["UPDATE", "INSERT"]) {
      Object.assign(table, {
        columnPrivileges: [right],
        columnRights: { [right]: ["title", "state"] },
      });
      const limited = (rights: string[], columnRights: Record<string, string[]> = {}) =>
        findings(declaredAccess("future_tenant_rows", { rights, columnRights }));
      expect(limited(["SELECT"], { [right]: ["state", "title"] })).toEqual([]);
      expect(limited(["SELECT"])).not.toEqual([]);
      expect(limited(["SELECT", right])).not.toEqual([]);
      expect(limited(["SELECT"], { DELETE: ["state", "title"] })).not.toEqual([]);
      for (const columns of [["title"], ["title", "state", "owner"]]) {
        expect(limited(["SELECT"], { [right]: columns })).not.toEqual([]);
      }
    }
  });

  test("a runtime access contract the runtime could write, or that is missing, declares nothing", () => {
    for (const change of [
      { insert: true },
      { update: true },
      { delete: true },
      { truncate: true },
      { columnPrivileges: ["UPDATE"] },
      { extraPrivileges: ["MAINTAIN"] },
      { owner: "opengeni_app" },
      { owner: "someone_else" },
      { rlsForced: false },
      { policyCount: 0 },
      { hasInheritance: true },
    ]) {
      const posture = safePosture();
      Object.assign(
        posture.privateTables.find(({ name }) => name === RUNTIME_ACCESS_CONTRACT_TABLE)!,
        change,
      );
      posture.tables.push({ ...posture.tables[0]!, name: "future_tenant_rows" });
      posture.runtimeAccessDeclarations = [declaredAccess("future_tenant_rows")];
      const violations = evaluateRuntimeDatabasePosture(posture, options);
      expect(violations).toContain(
        "runtime access contract has unsafe ownership, row security or runtime privileges",
      );
      expect(violations).toContain(
        "table future_tenant_rows grants excess runtime privileges: SELECT, INSERT, UPDATE, DELETE",
      );
    }
    const unreadable = safePosture();
    unreadable.privateTables.find(({ name }) => name === RUNTIME_ACCESS_CONTRACT_TABLE)!.select =
      false;
    expect(evaluateRuntimeDatabasePosture(unreadable, options)).toEqual([
      "runtime role cannot read the runtime access contract",
    ]);

    // A declared right the runtime lacks fails the release gates.
    const lacking = "runtime role lacks the declared SELECT on table target.future_tenant_rows";
    const lacks = safePosture();
    lacks.missingRuntimeAccess = [lacking];
    expect(evaluateRuntimeDatabasePosture(lacks, options)).toEqual([lacking]);
    // It exposes nothing, so a running process reports it and stays ready.
    expect(runtimePosture.classifyRuntimeDatabasePosture(lacks, options)).toEqual({
      fatal: [],
      degraded: [lacking],
    });

    const missing = safePosture();
    missing.privateTables = missing.privateTables.filter(
      ({ name }) => name !== RUNTIME_ACCESS_CONTRACT_TABLE,
    );
    const { protectedTables: _narrow, ...full } = options;
    expect(evaluateRuntimeDatabasePosture(missing, options)).toEqual([]);
    expect(evaluateRuntimeDatabasePosture(missing, full)).toContain(
      "runtime access contract is missing",
    );
    expect(
      evaluateRuntimeDatabasePosture(missing, {
        ...full,
        tablesCreatedByLaterMigrations: [`opengeni_private.${RUNTIME_ACCESS_CONTRACT_TABLE}`],
      }),
    ).not.toContain("runtime access contract is missing");
  });

  for (const unsafe of [
    { rlsEnabled: false },
    { rlsForced: false },
    { rlsActive: false },
    { policyCount: 0 },
    { owner: "opengeni_app" },
    { hasInheritance: true },
    { hasInheritance: undefined },
  ]) {
    test(`rejects unknown table with unsafe shape ${JSON.stringify(unsafe)}`, () => {
      const posture = safePosture();
      posture.tables.push({ ...posture.tables[0]!, name: "future_tenant_rows", ...unsafe });
      posture.runtimeAccessDeclarations = [declaredAccess("future_tenant_rows")];
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        "table future_tenant_rows grants excess runtime privileges: SELECT, INSERT, UPDATE, DELETE",
      );
    });
  }

  test("tolerates unknown ungranted non-RLS tables but rejects column grants", () => {
    const posture = safePosture();
    const table = { ...knowledgeAuthorityTables()[0]!, name: "future_owner_rows" };
    posture.tables.push(table);
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    table.columnPrivileges = ["SELECT"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "table future_owner_rows grants excess runtime privileges: SELECT",
    );
  });

  test("rejects unknown ungranted non-RLS inheritance children in either schema", () => {
    for (const inventory of ["tables", "privateTables"] as const) {
      const posture = safePosture();
      posture[inventory].push({
        ...knowledgeAuthorityTables()[0]!,
        name: "future_child",
        hasInheritance: true,
      });
      expect(
        evaluateRuntimeDatabasePosture(posture, options).some(
          (v) => v.includes("future_child") && v.includes("inheritance or partition"),
        ),
      ).toBe(true);
    }
  });

  for (const grants of [
    { truncate: true },
    { references: true },
    { trigger: true },
    { columnPrivileges: ["REFERENCES"] },
    { extraPrivileges: ["MAINTAIN"] },
  ]) {
    test(`rejects unknown non-row privileges in both schemas: ${JSON.stringify(grants)}`, () => {
      for (const inventory of ["tables", "privateTables"] as const) {
        const posture = safePosture();
        posture[inventory].push({ ...posture.tables[0]!, name: "future_rows", ...grants });
        posture.runtimeAccessDeclarations = [
          declaredAccess("future_rows"),
          declaredAccess("future_rows", { schema: "opengeni_private" }),
        ];
        expect(
          evaluateRuntimeDatabasePosture(posture, options).some((v) => v.includes("future_rows")),
        ).toBe(true);
      }
    });
  }

  for (const name of [
    "connection_authority_convergence_audit_capabilities",
    "document_migration_audit_capabilities",
    "session_create_idempotency_guard",
    "session_history_items_repair_audit",
  ]) {
    test(`preserves no-grant contract for existing ${name}`, () => {
      const posture = safePosture();
      posture.tables.push({ ...posture.tables[0]!, name });
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `table ${name} grants excess runtime privileges: SELECT, INSERT, UPDATE, DELETE`,
      );
    });
  }

  for (const [name, message] of [
    [
      "subscription_plan_catalog_revisions",
      "runtime role cannot read the subscription plan catalog",
    ],
    ["credit_promotion_policy_revisions", "runtime role cannot read the credit promotion policy"],
  ]) {
    test(`column-only SELECT cannot satisfy known private ${name}`, () => {
      const posture = safePosture();
      const table = posture.privateTables.find((t) => t.name === name)!;
      table.select = false;
      table.columnPrivileges = ["SELECT"];
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(message!);
    });
  }

  test("applies the same additive table rule to the private schema without relaxing known capabilities", () => {
    const posture = safePosture();
    const table: RuntimePrivateTablePosture = {
      ...posture.tables[0]!,
      name: "future_private_rows",
    };
    posture.privateTables.push(table);
    const undeclared = "unknown private table future_private_rows has unsafe runtime privileges";
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(undeclared);
    posture.runtimeAccessDeclarations = [
      declaredAccess("future_private_rows", { schema: "opengeni_private", rights: ["SELECT"] }),
    ];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(undeclared);
    posture.runtimeAccessDeclarations = [
      declaredAccess("future_private_rows", { schema: "opengeni_private" }),
    ];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    for (const unsafe of [
      { rlsEnabled: false },
      { rlsForced: false },
      { rlsActive: false },
      { policyCount: 0 },
      { owner: "opengeni_app" },
      { hasInheritance: true },
    ]) {
      const changed = {
        ...posture,
        privateTables: [...posture.privateTables.slice(0, -1), { ...table, ...unsafe }],
      };
      expect(evaluateRuntimeDatabasePosture(changed, options)).toContain(
        "unknown private table future_private_rows has unsafe runtime privileges",
      );
    }
  });

  test("an override cannot make a binary-known table unknown", () => {
    const posture = safePosture();
    posture.tables.push({ ...posture.tables[0]!, name: "schema_migrations" });
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "table schema_migrations grants excess runtime privileges: SELECT, INSERT, UPDATE, DELETE",
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "RLS tables are absent from the declared contract: schema_migrations",
    );
  });

  test("column grants never satisfy a known table's missing table-level privilege", () => {
    const posture = safePosture();
    posture.tables[0]!.select = false;
    posture.tables[0]!.columnPrivileges = ["SELECT"];
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "table tenant_rows lacks required runtime privileges: SELECT",
    );
  });

  for (const inventory of ["privateRoutines", "targetRoutines"] as const) {
    test(`tolerates unknown invokers and uncallable definers in ${inventory}`, () => {
      for (const execute of [true, false]) {
        const posture = safePosture();
        posture[inventory].push({
          name: "future_helper(uuid)",
          owner: "opengeni_migrator",
          execute,
          publicExecute: false,
          securityDefiner: !execute,
          triggerCallable: false,
          hasDependents: false,
        });
        expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
      }
    });

    test(`accepts an unknown definer the runtime executes only when it is declared, in ${inventory}`, () => {
      const schema = inventory === "privateRoutines" ? "opengeni_private" : "target";
      const definer: RuntimeTargetRoutinePosture = {
        name: "future_helper(uuid)",
        owner: "opengeni_migrator",
        execute: true,
        publicExecute: false,
        securityDefiner: true,
        triggerCallable: false,
        hasDependents: false,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      };
      const findings = (
        row: RuntimeAccessDeclaration | null,
        change: Partial<RuntimeTargetRoutinePosture> = {},
      ) => {
        const posture = safePosture();
        posture[inventory].push({ ...definer, ...change });
        posture.runtimeAccessDeclarations = row ? [row] : [];
        return evaluateRuntimeDatabasePosture(posture, options);
      };
      const row = declaredAccess("future_helper(uuid)", { schema });
      expect(findings(row)).toEqual([]);
      const exposed = expect.stringContaining("future_helper(uuid)");
      for (const other of [
        null,
        { ...row, name: "future_helper(text)" },
        { ...row, name: "future_helper()" },
        { ...row, kind: "table" as const },
        { ...row, schema: schema === "target" ? "opengeni_private" : "target" } as const,
        { ...row, rights: [] },
      ]) {
        expect(findings(other)).toContainEqual(exposed);
      }
      // The row lends nothing to a definer that is unsafe by its own shape.
      for (const unsafe of [
        { owner: "opengeni_app" },
        { owner: "someone_else" },
        { publicExecute: true },
        { triggerCallable: true },
        { triggerCallable: undefined },
        { hasDependents: true },
        { hasDependents: undefined },
        { configuration: null },
        { configuration: [] },
        { configuration: ["search_path="] },
        { configuration: ["search_path=pg_temp, pg_catalog"] },
        { configuration: ["search_path=pg_catalog, pg_temp, public"] },
        { configuration: ["search_path=pg_catalog, somebody_elses"] },
        { configuration: ["work_mem=64MB"] },
      ]) {
        expect(findings(row, unsafe)).toContainEqual(exposed);
      }
    });

    for (const unsafe of [
      { owner: "opengeni_app", securityDefiner: false },
      { securityDefiner: true },
      { execute: false, publicExecute: true, securityDefiner: true },
      { execute: false, securityDefiner: true, triggerCallable: true },
      { execute: false, securityDefiner: true, triggerCallable: undefined },
      { execute: false, securityDefiner: true, hasDependents: true },
      { execute: false, securityDefiner: true, hasDependents: undefined },
    ]) {
      test(`rejects unknown unsafe routine in ${inventory}: ${JSON.stringify(unsafe)}`, () => {
        const posture = safePosture();
        posture[inventory].push({
          name: "future_helper(uuid)",
          owner: "opengeni_migrator",
          execute: true,
          publicExecute: false,
          triggerCallable: false,
          hasDependents: false,
          configuration: ["search_path=pg_catalog, pg_temp"],
          ...unsafe,
        });
        expect(evaluateRuntimeDatabasePosture(posture, options).length).toBeGreaterThan(0);
      });
    }
  }

  test("keeps the implicit missing-EXECUTE check on a known private routine", () => {
    const posture = safePosture();
    posture.privateRoutines.push({
      name: "current_account_id()",
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: false,
    });
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "runtime role lacks EXECUTE on private routine current_account_id()",
    );
  });

  test("requires no runtime EXECUTE on a private trigger function or the activity revision seed", () => {
    // A trigger fires whatever the writing role holds (1968), and only the
    // activity revision trigger calls the seed, as the owner.
    const trigger = "advance_session_execution_context()";
    const seed = "ensure_workspace_session_activity_revision(text, uuid, uuid)";
    for (const routine of [
      { name: trigger, securityDefiner: false, triggerCallable: true },
      { name: seed, securityDefiner: true },
    ]) {
      const posture = safePosture();
      posture.privateRoutines = posture.privateRoutines.filter(
        (existing) => existing.name !== routine.name,
      );
      posture.privateRoutines.push({
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        ...routine,
      });
      expect(evaluateRuntimeDatabasePosture(posture, options)).not.toContain(
        `runtime role lacks EXECUTE on private routine ${routine.name}`,
      );
    }
    // The same routine, not trigger-callable, still needs the grant.
    const posture = safePosture();
    posture.privateRoutines.push({
      name: trigger,
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: false,
    });
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      `runtime role lacks EXECUTE on private routine ${trigger}`,
    );
  });

  test("rejects runtime or PUBLIC EXECUTE on an owner trigger function, and running processes report it as degraded", () => {
    // 1968 and 1989 revoke it; a trigger fires whatever the writing role holds.
    expect(safePosture().tables.some((table) => table.name === "sessions")).toBe(true);
    const baseline = evaluateRuntimeDatabasePosture(safePosture(), options);
    const trigger = {
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: false,
      triggerCallable: true,
      hasDependents: false,
      configuration: null,
    };
    const posture = safePosture();
    posture.privateRoutines.push(
      { ...trigger, name: "future_runtime_trigger()", execute: true },
      { ...trigger, name: "future_extension_trigger()", execute: true, extensionMember: true },
      { ...trigger, name: "future_foreign_trigger()", execute: true, owner: "someone_else" },
      { ...trigger, name: "future_revoked_trigger()" },
      { ...trigger, name: "future_helper()", execute: true, triggerCallable: false },
    );
    posture.targetRoutines.push({
      ...trigger,
      name: "future_public_trigger()",
      publicExecute: true,
    });
    // The activity revision seed only its trigger calls (1968, 1989).
    const seedName = "ensure_workspace_session_activity_revision(text, uuid, uuid)";
    posture.privateRoutines = posture.privateRoutines.filter(
      (routine) => routine.name !== seedName,
    );
    posture.privateRoutines.push({
      ...trigger,
      name: seedName,
      securityDefiner: true,
      triggerCallable: false,
      execute: true,
    });
    const expected = [
      "runtime role or PUBLIC can execute owner trigger function opengeni_private.future_runtime_trigger()",
      "runtime role or PUBLIC can execute owner trigger function public.future_public_trigger()",
      `runtime role or PUBLIC can execute owner routine opengeni_private.${seedName}`,
    ];
    const findings = evaluateRuntimeDatabasePosture(posture, options);
    expect(findings.filter((finding) => !baseline.includes(finding))).toEqual(expected);
    const classified = runtimePosture.classifyRuntimeDatabasePosture(posture, options);
    expect(classified.degraded).toEqual(expected);
    expect(classified.fatal).toEqual(baseline);
    // Without a sessions table there is no migration owner to judge by.
    const bare = safePosture();
    bare.tables = bare.tables.filter((table) => table.name !== "sessions");
    const bareBaseline = evaluateRuntimeDatabasePosture(bare, options);
    bare.privateRoutines.push({ ...trigger, name: "future_runtime_trigger()", execute: true });
    expect(evaluateRuntimeDatabasePosture(bare, options)).toEqual(bareBaseline);
  });

  test("retired target signatures stay known and retain their retirement violation", () => {
    const posture = safePosture();
    const name = runtimePosture.SUBSCRIPTION_RETIRED_ROUTINES.find(
      (r) => r.schema === "target",
    )!.signature;
    const retired = `routine public.${name}`;
    posture.retiredSubscriptionObjects.push(retired);
    posture.targetRoutines.push({
      name,
      owner: "opengeni_migrator",
      execute: true,
      publicExecute: false,
      securityDefiner: true,
    });
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([
      runtimePosture.retiredSubscriptionObjectViolation(retired),
    ]);
  });

  test("rejects DML on a table outside the exact runtime allowlist", () => {
    const posture = safePosture();
    posture.tables.push({
      ...posture.tables[0]!,
      name: "schema_migrations",
      rlsEnabled: false,
      rlsForced: false,
      rlsActive: false,
      policyCount: 0,
    });

    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "table schema_migrations grants excess runtime privileges: SELECT, INSERT, UPDATE, DELETE",
    );
  });

  test("accepts and enforces read-only, read-insert, and protected no-DML classes", () => {
    const posture = safePosture();
    posture.tables[0] = { ...posture.tables[0]!, update: false, delete: false };
    posture.tables.push(
      {
        ...posture.tables[0]!,
        name: "configuration_rows",
        rlsEnabled: false,
        rlsForced: false,
        rlsActive: false,
        policyCount: 0,
        insert: false,
      },
      {
        ...posture.tables[0]!,
        name: "system_rows",
        select: false,
        insert: false,
      },
    );
    const limitedOptions: RuntimeDatabasePostureOptions = {
      ...options,
      protectedTables: ["tenant_rows", "system_rows"],
      tablePrivileges: {
        tenant_rows: ["SELECT", "INSERT"],
        configuration_rows: ["SELECT"],
      },
      protectedNoDirectDmlTables: ["system_rows"],
    };

    expect(evaluateRuntimeDatabasePosture(posture, limitedOptions)).toEqual([]);

    posture.tables.find((table) => table.name === "configuration_rows")!.update = true;
    posture.tables.find((table) => table.name === "system_rows")!.select = true;
    expect(evaluateRuntimeDatabasePosture(posture, limitedOptions)).toEqual(
      expect.arrayContaining([
        "table configuration_rows grants excess runtime privileges: UPDATE",
        "table system_rows grants excess runtime privileges: SELECT",
      ]),
    );
  });

  test("accepts one explicit deny-all policy for protected no-DML tables", () => {
    const posture = safePosture();
    posture.tables = [
      ...organizationMembershipLifecycleAuthorityTables().map((table) =>
        table.name === "organization_memberships"
          ? {
              ...posture.tables[0]!,
              name: table.name,
              owner: table.owner,
              policyCount: 1,
              select: false,
              insert: false,
              update: false,
              delete: false,
            }
          : table,
      ),
      ...knowledgeAuthorityTables(),
      ...mcpOperationAuthorityTables(true),
      ...googleDriveAuthorityTables(),
      ...canonicalHumanIdentityAuthorityTables(),
      ...managedAuthSessionSetAuthorityTables(),
      ...organizationRecoveryAuthorityTables(),
      ...companyBrainPreferenceAuthorityTables(),
      ...companyProfileAgentAdminAuthorityTables(),
      ...turnHoldSummaryTables(),
    ];
    const inertOptions: RuntimeDatabasePostureOptions = {
      ...options,
      protectedTables: ["organization_memberships"],
      tablePrivileges: {},
      protectedNoDirectDmlTables: ["organization_memberships"],
    };

    expect(evaluateRuntimeDatabasePosture(posture, inertOptions)).toEqual([]);

    posture.tables.find((table) => table.name === "organization_memberships")!.policyCount = 0;
    expect(evaluateRuntimeDatabasePosture(posture, inertOptions)).toContain(
      "table organization_memberships has no RLS policy",
    );
  });

  test("rejects a protected table without an explicit privilege class", () => {
    expect(
      evaluateRuntimeDatabasePosture(safePosture(), {
        ...options,
        tablePrivileges: {},
      }),
    ).toContain("protected tables lack an explicit privilege class: tenant_rows");
  });

  test("requires the exact least-privilege target-schema knowledge authority lock", () => {
    const missing = safePosture();
    missing.targetRoutines = [];
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) is missing or ambiguous",
    );

    const invalid = safePosture();
    const knowledgeRoutineIndex = invalid.targetRoutines.findIndex(
      (routine) => routine.name === "knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
    );
    invalid.targetRoutines[knowledgeRoutineIndex] = {
      ...invalid.targetRoutines[knowledgeRoutineIndex]!,
      owner: "another_owner",
      execute: false,
      publicExecute: true,
      securityDefiner: false,
    };
    expect(evaluateRuntimeDatabasePosture(invalid, options)).toEqual(
      expect.arrayContaining([
        "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) is not SECURITY DEFINER",
        "target-schema runtime capability knowledge_source_sync_lock_authority(uuid, uuid, uuid) owner another_owner does not match authority table owner opengeni_migrator",
        "runtime role lacks target-schema capability knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
        "PUBLIC has forbidden target-schema capability knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
      ]),
    );
  });

  test("allows PUBLIC execution only for the exact shared-table policy predicate", () => {
    const missing = safePosture();
    missing.targetRoutines.find(
      (routine) =>
        routine.name === "connection_authority_convergence_audit_capability_active(uuid)",
    )!.publicExecute = false;
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "PUBLIC lacks required shared-policy predicate connection_authority_convergence_audit_capability_active(uuid)",
    );

    const excess = safePosture();
    excess.targetRoutines.find(
      (routine) =>
        routine.name ===
        "inspect_organization_connection_authority_convergence(uuid, integer, uuid)",
    )!.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(excess, options)).toContain(
      "PUBLIC has forbidden target-schema capability inspect_organization_connection_authority_convergence(uuid, integer, uuid)",
    );
  });

  test("requires the session-list visibility capability on the runtime role", () => {
    const posture = safePosture();
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => routine.name !== "session_visibility_lifecycle_capability_held()",
    );
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "target-schema runtime capability session_visibility_lifecycle_capability_held() is missing or ambiguous",
    );
  });

  test("requires a same-owner SECURITY DEFINER artifact outbox dispatcher path", () => {
    const posture = safePosture();
    posture.tables.push({
      ...posture.tables[0]!,
      name: "editable_artifact_live_outbox",
      artifactOutboxDispatcherPolicy: true,
      update: false,
      delete: false,
    });
    for (const name of [
      "claim_editable_artifact_live_outbox(text, integer, integer, name)",
      "mark_editable_artifact_live_outbox_published(text, text, integer, name)",
      "renew_editable_artifact_live_outbox(text, text, integer, integer, name)",
      "retry_editable_artifact_live_outbox(text, text, integer, integer, text, name)",
      "dead_letter_editable_artifact_live_outbox(text, text, integer, text, name)",
      "release_editable_artifact_live_outbox(text, text, integer, name)",
      "resolve_editable_artifact_data_schema(name)",
    ]) {
      posture.privateRoutines.push({
        name,
        owner: "opengeni_migrator",
        execute: name.startsWith("resolve_"),
        securityDefiner: true,
      });
    }
    const artifactOptions: RuntimeDatabasePostureOptions = {
      ...options,
      protectedTables: ["editable_artifact_live_outbox", "tenant_rows"],
      tablePrivileges: {
        editable_artifact_live_outbox: ["SELECT", "INSERT"],
        tenant_rows: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      },
    };
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual([]);

    posture.tables.find(
      (table) => table.name === "editable_artifact_live_outbox",
    )!.artifactOutboxDispatcherPolicy = false;
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("claim_editable_artifact_live_outbox("),
    )!.securityDefiner = false;
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("mark_editable_artifact_live_outbox_published("),
    )!.owner = "another_owner";
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual(
      expect.arrayContaining([
        "table editable_artifact_live_outbox lacks its owner dispatcher RLS policy",
        expect.stringContaining("is not SECURITY DEFINER"),
        expect.stringContaining("does not match table owner"),
      ]),
    );
  });

  test("requires a same-owner artifact authorization revision capability", () => {
    const posture = safePosture();
    posture.tables[0]!.name = "editable_artifacts";
    posture.privateRoutines.push({
      name: "advance_editable_artifact_authorization_revision(uuid, uuid, text, bigint, bigint, name)",
      owner: "opengeni_migrator",
      execute: true,
      securityDefiner: true,
    });
    posture.privateRoutines.push({
      name: "authorize_editable_artifact_actor(uuid, uuid, text, text, text, text, text, text, integer, text, text, name)",
      owner: "opengeni_migrator",
      execute: true,
      securityDefiner: true,
    });
    const artifactOptions: RuntimeDatabasePostureOptions = {
      ...options,
      protectedTables: ["editable_artifacts"],
      tablePrivileges: {
        editable_artifacts: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      },
    };
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual([]);
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("advance_editable_artifact_authorization_revision("),
    )!.owner = "another_owner";
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual(
      expect.arrayContaining([expect.stringContaining("does not match table owner")]),
    );
  });

  test("requires the exact owner-fenced global artifact materializer path", () => {
    const posture = safePosture();
    const materializerTables = [
      "editable_artifact_materialization_jobs",
      "editable_artifact_materialization_results",
      "editable_artifact_blob_refs",
      "editable_artifact_sequence_checkpoints",
      "editable_artifact_versions",
      "editable_artifact_idempotency_receipts",
    ];
    posture.tables = [
      ...materializerTables.map((name) => ({
        ...posture.tables[0]!,
        name,
        artifactMaterializerPolicy: true,
      })),
      ...knowledgeAuthorityTables(),
      ...mcpOperationAuthorityTables(true),
      ...googleDriveAuthorityTables(),
      ...canonicalHumanIdentityAuthorityTables(),
      ...managedAuthSessionSetAuthorityTables(),
      ...organizationRecoveryAuthorityTables(),
      ...companyBrainPreferenceAuthorityTables(),
      ...companyProfileAgentAdminAuthorityTables(),
      ...organizationMembershipLifecycleAuthorityTables(),
      ...turnHoldSummaryTables(),
    ];
    for (const name of [
      "claim_editable_artifact_materializations(text, integer, integer, name)",
      "claim_editable_artifact_conversions(text, integer, integer, name)",
      "renew_editable_artifact_materialization(uuid, uuid, text, text, text, integer, integer, name)",
      "succeed_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, text, text, bigint, text, text, timestamp with time zone, name)",
      "fail_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, name)",
    ]) {
      posture.privateRoutines.push({
        name,
        owner: "opengeni_migrator",
        execute: false,
        securityDefiner: true,
      });
    }
    const artifactOptions: RuntimeDatabasePostureOptions = {
      ...options,
      protectedTables: materializerTables,
      tablePrivileges: Object.fromEntries(
        materializerTables.map((name) => [name, ["SELECT", "INSERT", "UPDATE", "DELETE"]]),
      ),
    };
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual([]);

    // A database migrated only up to a point before the conversion claim existed: the claim
    // may be absent when a later migration creates it, and is still required otherwise.
    const withConversionClaim = posture.privateRoutines;
    posture.privateRoutines = withConversionClaim.filter(
      (routine) => !routine.name.startsWith("claim_editable_artifact_conversions("),
    );
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual([
      "artifact materializer capability claim_editable_artifact_conversions(text, integer, integer, name) is missing or ambiguous",
    ]);
    expect(
      evaluateRuntimeDatabasePosture(posture, {
        ...artifactOptions,
        routinesCreatedByLaterMigrations: ["claim_editable_artifact_conversions"],
      }),
    ).toEqual([]);
    posture.privateRoutines = withConversionClaim;

    posture.tables[0]!.artifactMaterializerPolicy = false;
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("claim_editable_artifact_materializations("),
    )!.execute = true;
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("claim_editable_artifact_conversions("),
    )!.execute = true;
    posture.privateRoutines.find((routine) =>
      routine.name.startsWith("renew_editable_artifact_materialization("),
    )!.owner = "another_owner";
    expect(evaluateRuntimeDatabasePosture(posture, artifactOptions)).toEqual(
      expect.arrayContaining([
        "table editable_artifact_materialization_jobs lacks its owner materializer RLS policy",
        expect.stringContaining("forbidden global artifact materializer capability"),
        "generic runtime role has forbidden global artifact materializer capability claim_editable_artifact_conversions(text, integer, integer, name)",
        expect.stringContaining("does not match table owner"),
      ]),
    );
  });

  test("scoped topology checks connection coherence without imposing standalone ownership", () => {
    const posture = safePosture();
    posture.identity.currentUser = "embedded_owner";
    posture.identity.sessionUser = "embedded_owner";
    posture.identity.databaseOwner = "embedded_owner";
    posture.identity.superuser = true;
    posture.identity.bypassRls = true;
    posture.identity.inherit = true;
    posture.ownedSchemas = ["embedded"];

    expect(
      evaluateRuntimeDatabasePosture(posture, {
        rlsStrategy: "scoped",
        expectedRole: "opengeni_app",
        targetSchema: "embedded",
      }),
    ).toEqual([]);
  });

  test("session-tenancy activation is universal and no longer has a startup interlock", () => {
    // Migration 0611 retired OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED:
    // neither the posture shape nor its options carry an activation switch.
    const posture = safePosture();
    expect(posture).not.toHaveProperty("sessionTenancyProductActivationPresent");
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
    expect(
      evaluateRuntimeDatabasePosture(posture, options).some((violation) =>
        violation.includes("ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED"),
      ),
    ).toBe(false);
  });

  test("rejects runtime or PUBLIC execution of the owner-internal quiescence helper", () => {
    const posture = safePosture();
    const helper = posture.targetRoutines.find(
      (routine) => routine.name === RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES[0],
    )!;
    helper.execute = true;
    helper.publicExecute = true;
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("runtime role has forbidden owner-internal helper"),
        expect.stringContaining("PUBLIC has forbidden owner-internal helper"),
      ]),
    );
  });

  test("MCP operation capability requires every authority table and matching ownership", () => {
    const missing = safePosture();
    missing.tables = missing.tables.filter((table) => table.name !== "mcp_operations");
    expect(evaluateRuntimeDatabasePosture(missing, options)).toContain(
      "MCP operation authority tables are missing: mcp_operations",
    );
    const split = safePosture();
    split.tables.find((table) => table.name === "external_link_turn_authorities")!.owner =
      "another_owner";
    expect(evaluateRuntimeDatabasePosture(split, options)).toContain(
      "MCP operation capability mcp_operation_command(jsonb, text, jsonb) authority table owners do not match",
    );
  });

  test("MCP operation internals remain owner-only with no runtime or PUBLIC execution", () => {
    for (const name of [
      "guard_mcp_operation_immutable()",
      "mcp_operation_command_scoped(jsonb, text, jsonb)",
    ]) {
      const posture = safePosture();
      const routine = {
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: false,
      };
      posture.privateRoutines.push(routine);
      expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
      routine.execute = true;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `runtime or PUBLIC has forbidden EXECUTE on MCP operation internal routine ${name}`,
      );
      routine.execute = false;
      routine.publicExecute = true;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `runtime or PUBLIC has forbidden EXECUTE on MCP operation internal routine ${name}`,
      );
      routine.publicExecute = false;
      routine.owner = "another_owner";
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `MCP operation internal routine ${name} owner does not match ledger owner`,
      );
    }
  });

  test("accepted MCP account binding helpers remain owner-only and use their exact execution modes", () => {
    for (const name of [
      "validate_mcp_account_bindings(jsonb, jsonb)",
      "fence_mcp_account_bindings()",
    ]) {
      const posture = safePosture();
      const routine = {
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: name === "fence_mcp_account_bindings()",
      };
      posture.privateRoutines.push(routine);
      expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([]);
      routine.execute = true;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `runtime or PUBLIC has forbidden EXECUTE on MCP account binding internal routine ${name}`,
      );
      routine.execute = false;
      routine.publicExecute = true;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `runtime or PUBLIC has forbidden EXECUTE on MCP account binding internal routine ${name}`,
      );
      routine.publicExecute = false;
      routine.owner = "another_owner";
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `MCP account binding internal routine ${name} owner does not match turn owner`,
      );
      routine.owner = "opengeni_migrator";
      routine.securityDefiner = !routine.securityDefiner;
      expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
        `MCP account binding internal routine ${name} has unsafe execution mode`,
      );
    }
  });
});

test("Teams wake is non-callable and uses invoker rights with a fixed search path", () => {
  const posture = safePosture();
  posture.tables.push({ ...posture.tables[0]!, name: "teams_bot_routes" });
  const routine = {
    name: "wake_teams_route_for_session_event()",
    owner: "opengeni_migrator",
    execute: false,
    publicExecute: false,
    securityDefiner: false,
    configuration: ["search_path=pg_catalog, public, pg_temp"],
  };
  posture.privateRoutines.push(routine);
  const violation = "Teams wake trigger has unsafe execution, ownership or search path";
  expect(evaluateRuntimeDatabasePosture(posture, options)).not.toContain(violation);
  for (const patch of [
    { execute: true },
    { publicExecute: true },
    { securityDefiner: true },
    { owner: "other_owner" },
    { configuration: ["search_path=pg_temp, public"] },
  ]) {
    const original = { ...routine };
    Object.assign(routine, patch);
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(violation);
    Object.assign(routine, original);
  }
});

// The title used to list every migration that grants or defers a definer, so
// each such PR rewrote it; DEFERRED_RUNTIME_PRIVATE_ROUTINES records which.
describe("runtime definers: granted ones require runtime EXECUTE, deferred ones stay withheld", () => {
  const eventTable = (name: string, granted: boolean, rls = true): RuntimeTablePosture => ({
    name,
    hasInheritance: false,
    owner: "opengeni_migrator",
    rlsEnabled: rls,
    rlsForced: rls,
    rlsActive: rls,
    policyCount: rls ? 1 : 0,
    artifactOutboxDispatcherPolicy: false,
    artifactMaterializerPolicy: false,
    select: granted,
    insert: granted,
    update: granted,
    delete: granted,
    truncate: false,
    references: false,
    trigger: false,
  });
  const routine = (name: string, execute: boolean) => ({
    name,
    owner: "opengeni_migrator",
    execute,
    publicExecute: false,
    securityDefiner: true,
    triggerCallable: false,
    hasDependents: false,
    configuration: ['search_path="$user", public'],
  });
  const deferredTables = [
    "scheduled_task_event_settings",
    "scheduled_task_event_inbox",
    "temporal_schedule_cleanup_outbox",
    "event_deliveries",
    "inbound_events",
    "recording_transcript_versions",
    "recordings",
    "recording_tracks",
    "recording_chunks",
    "mcp_event_subscriptions",
    "event_source_feeds",
    "sandboxes",
    "enrollments",
    "rigs",
    "rig_changes",
    "session_background_commands",
    "browser_sessions",
    "browser_session_associations",
    "organization_inference_residency",
    "organization_inference_residency_events",
    "task_notes",
    "host_export_outbox",
    "session_history_items_repair_audit",
    "session_goals",
    "session_goal_revisions",
    "session_message_search_texts",
    "session_content_blobs",
    "workspace_content_blobs",
    "sandbox_session_envelopes",
    "retired_session_sandbox_groups",
    "audit_events",
    "decision_cards",
    "decision_card_alerts",
    "session_events",
    "session_attempt_model_context_snapshots",
    "session_attempt_tool_catalogs",
    "session_system_updates",
    "task_note_write_capabilities",
    "auth_sessions",
    "auth_users",
    "agent_calls",
    "vaults",
    "vault_items",
    "vault_item_fields",
    "vault_field_versions",
    "vault_passkey_leases",
    "secret_approval_rules",
    "slack_agent_update_settings",
    "sandbox_leases",
    "sandbox_lease_holders",
    "usage_events",
    "session_turns",
    "session_create_idempotency_guard",
    "subscription_connections",
    "organization_memberships",
    "workspace_memberships",
    "app_notifications",
    "event_sources",
    "connections",
    "scheduled_tasks",
    "scheduled_task_blocker_reviews",
    "account_deletion_requests",
    "slack_interactions",
    "workspace_webhook_deliveries",
    "organization_webhook_deliveries",
    "scheduled_task_event_settings",
    "mcp_event_subscriptions",
    "event_source_feeds",
    "scheduled_task_schedule_outbox",
    "browser_sessions",
    "browser_session_associations",
    "interaction_operations",
    "auth_runs",
    "billing_auto_top_up_settings",
    "billing_auto_top_up_operations",
    "billing_credit_notifications",
    "plan_credit_periods",
    "credit_debit_allocations",
    "credit_ledger_entries",
    "credit_ledger_account_totals",
    // The plan routines' check looks for all of its tables once one is here.
    "organization_plans",
    "workspace_deletion_cleanup_outbox",
    "agent_task_counters",
    "agent_task_searches",
    "session_codemode_answer_files",
    "session_attempt_codemode_calls",
    "session_event_files",
    "session_event_storage",
    "session_history_files",
    "session_history_storage",
    "session_tool_call_files",
    "session_tool_call_storage",
    "session_command_output_files",
    "session_command_output_storage",
  ];
  // Private tables runtime definers own (RUNTIME_DEFINER_ROUTINE_TABLES names them with their schema).
  const definerPrivateTables = [
    "native_push_devices",
    "native_push_deliveries",
    "session_content_collections",
    "workspace_content_collections",
    "sandbox_archive_retirements",
    "knowledge_search_windows",
    "modal_inventory_read_capabilities",
    "inbox_items",
    "organization_tenancy_inventory_capabilities",
    "usage_maintenance_due",
    "maintenance_claim_capabilities",
    "insights_usage_charge_pending",
    "insights_usage_charge_call_changes",
    "insights_usage_charge_rollups",
    "insights_usage_charge_rollup_scopes",
    "insights_usage_charge_fold_cursor",
    "insights_usage_call_deltas",
    "insights_usage_attr_changes",
    "insights_usage_day_rollups",
    "insights_usage_day_rollup_scopes",
    "insights_usage_dims",
    "insights_usage_chat_dims",
    "activity_model_hours",
    "activity_usage_hours",
    "activity_dirty_hours",
    "activity_scopes",
    "activity_seed",
    "subscription_pool_notices",
    "subscription_pool_notice_sweep",
    "usage_allowance_pending",
    "usage_allowance_fold_state",
    "usage_allowance_balance_checks",
    "usage_allowance_balance_rounds",
    "signup_rule_evaluations",
    "signup_rule_changes",
    "signup_owner_email_domains",
  ];
  function eventPosture(execute: boolean): RuntimeDatabasePosture {
    const posture = safePosture();
    // The event fixture's version of a table replaces the safe posture's.
    posture.tables = posture.tables.filter((table) => !deferredTables.includes(table.name));
    posture.tables.push(
      ...deferredTables.map((name) => eventTable(name, name !== "account_deletion_requests")),
    );
    posture.privateTables.push(
      ...definerPrivateTables.map((name) => ({ ...eventTable(name, false), policyCount: 0 })),
    );
    posture.privateRoutines = posture.privateRoutines.filter(
      (entry) =>
        !(runtimePosture.RUNTIME_DEFINER_ROUTINES as readonly string[]).includes(entry.name),
    );
    posture.privateRoutines.push(
      ...runtimePosture.RUNTIME_DEFINER_ROUTINES.map((name) => routine(name, execute)),
    );
    // The Modal inventory capability (a definer's table) is checked with its
    // own granted inventory definer.
    posture.privateRoutines.push({
      ...routine("list_live_modal_sandbox_leases()", true),
      configuration: ["search_path=pg_catalog, pg_temp"],
    });
    return posture;
  }
  const eventOptions: RuntimeDatabasePostureOptions = {
    ...options,
    protectedTables: [...(options.protectedTables ?? []), ...deferredTables],
    protectedNoDirectDmlTables: ["account_deletion_requests"],
    tablePrivileges: {
      ...options.tablePrivileges,
      ...Object.fromEntries(
        deferredTables
          .filter((name) => name !== "account_deletion_requests")
          .map((name) => [name, ["SELECT", "INSERT", "UPDATE", "DELETE"] as const]),
      ),
    },
  };
  const eventViolations = (posture: RuntimeDatabasePosture, with_ = eventOptions) =>
    evaluateRuntimeDatabasePosture(posture, with_).filter((violation) =>
      /event_ingress_routes|runtime definer/.test(violation),
    );

  test("Activity requires grants on the expanded schema and rejects orphaned functions", () => {
    const posture = eventPosture(true);
    const activity = posture.privateRoutines.filter(
      (entry) => entry.name.includes("activity_") && entry.name.includes("hours_v1("),
    );
    expect(activity).toHaveLength(3);
    expect(evaluateRuntimeDatabasePosture(posture, eventOptions)).toEqual([]);
    for (const entry of activity) entry.execute = false;
    const degraded = activity.map(
      (entry) => `runtime role lacks EXECUTE on private routine ${entry.name}`,
    );
    expect(evaluateRuntimeDatabasePosture(posture, eventOptions)).toEqual(degraded);
    expect(runtimePosture.classifyRuntimeDatabasePosture(posture, eventOptions)).toEqual({
      fatal: [],
      degraded,
    });
    posture.privateTables = posture.privateTables.filter(
      (table) => !table.name.startsWith("activity_"),
    );
    for (const entry of activity) {
      expect(eventViolations(posture)).toContain(
        `runtime definer ${entry.name} owner ${entry.owner} does not match its tables' owner`,
      );
    }
    posture.privateRoutines = posture.privateRoutines.filter((entry) => !activity.includes(entry));
    expect(evaluateRuntimeDatabasePosture(posture, eventOptions)).toEqual([]);
  });

  test("every runtime definer is known, and runtime EXECUTE is required unless deferred", () => {
    const pinnedPaths = [
      'search_path="opengeni_tenant", opengeni_private, public',
      "search_path=pg_catalog, public, pg_temp",
    ];
    for (const path of pinnedPaths) {
      const posture = eventPosture(true);
      for (const entry of posture.privateRoutines) entry.configuration = [path];
      expect(
        eventViolations(posture, { ...eventOptions, targetSchema: "opengeni_tenant" }),
      ).toEqual([]);
    }
    expect(runtimePosture.RUNTIME_DEFINER_ROUTINES).toEqual([
      "list_due_event_trigger_tasks_v1(integer)",
      "list_due_event_trigger_tasks_v2(integer)",
      "sync_decision_card_pushes_v1(uuid)",
      "list_due_decision_cards_v1(integer)",
      "list_agent_task_searches_v1(integer)",
      "list_codemode_answer_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_event_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_history_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_tool_call_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_command_output_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "prune_event_intake_v1(integer, integer, integer)",
      "list_stalled_recording_work_v1(integer)",
      "list_due_mcp_event_subscriptions_v1(integer)",
      "list_due_event_source_feeds_v1(integer)",
      "list_due_recording_retention_v1(integer)",
      "session_machine_owner_subject_v1(uuid, uuid, uuid)",
      "rearm_unanswered_connected_commands(uuid, uuid, text)",
      "summarize_queued_turns_by_hold()",
      "list_agent_held_browser_sessions(integer, bigint)",
      "update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)",
      "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)",
      "redact_session_secret_cells_v1(uuid, text, jsonb)",
      "grant_subscription_account_administrator(jsonb)",
      "native_push_device_v2(text)",
      "register_native_push_device_v2(text, text, text, text, text, text[], text)",
      "claim_native_push_deliveries_v2(uuid, integer, integer)",
      "agent_call_device_count_v1(text, boolean)",
      "agent_call_ringing_v1(text)",
      "ring_agent_call_v1(uuid, boolean)",
      "read_external_identity_v1(uuid, text, text)",
      "list_organization_vaults_v1(uuid, jsonb)",
      "list_organization_member_names_v1(uuid)",
      "list_due_slack_agent_update_installations_v1(integer)",
      "list_organization_compute_v1(uuid, uuid, text)",
      "list_uncompacted_recording_tracks_v1(integer, text)",
      "end_agent_call_rings_v1(uuid)",
      "session_content_garbage_candidates_v1(integer)",
      "collect_session_content_garbage_v1(uuid, uuid, integer)",
      "cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)",
      "organization_warm_sandbox_counts_v1(uuid, text, uuid)",
      "nango_connections_in_use_v1(text[])",
      "nango_live_connection_owners_v1(text, text, text, integer)",
      "sandbox_unpaid_fleet_v1(uuid, boolean)",
      "sandbox_fleet_warm_boxes_v1()",
      "discard_refused_session_create_v1(uuid, uuid)",
      "sync_subscription_relogin_notice_v1(uuid)",
      "claim_subscription_pool_notice_sweep_v1(integer)",
      "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamp with time zone, timestamp with time zone, text, text, text, jsonb)",
      "deliver_app_notification_v1(uuid)",
      "list_shared_slack_event_sources_v2(uuid, uuid, uuid, text)",
      "sync_scheduled_task_blocker_inbox_notice_v1(uuid)",
      "account_deletion_user_v1(text, jsonb)",
      "account_deletion_work_v1(text, jsonb)",
      "request_setup_connection_v1(uuid, uuid, text, text, text, text)",
      "oauth_grant_shared_with_live_connection_v1(uuid, text, text[], text[], text, text[], text[])",
      "oauth_grant_reauth_siblings_v1(uuid, text, text[], text[], text, text[], text[])",
      "slack_interaction_delivery_open_v1()",
      "queue_earliest_due_v1(text)",
      "summarize_automation_inventory_v1()",
      "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)",
      "maintain_insights_usage_charge_rollups_v1(integer, boolean)",
      "maintain_activity_hours_v1()",
      "activity_model_hours_v1(uuid, timestamp with time zone, timestamp with time zone, boolean)",
      "activity_usage_hours_v1(uuid, timestamp with time zone, timestamp with time zone, text[])",
      "organization_large_compute_boxes_v1(uuid, uuid)",
      "workspace_content_garbage_candidates_v1(integer)",
      "collect_workspace_content_garbage_v1(uuid, integer)",
      "observe_sandbox_archive_objects_v1(jsonb, bigint)",
      "sandbox_archive_retirement_due_v1(bigint, bigint, integer)",
      "claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)",
      "settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)",
      "prune_sandbox_archive_retirements_v1(bigint, integer)",
      "sandbox_archive_retirement_summary_v1(bigint, integer)",
      "check_usage_allowance_balances_v1(integer, integer)",
      "due_auto_top_up_accounts_v1(boolean, uuid, integer)",
      "signup_rule_facts_v1(uuid, boolean)",
      "record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)",
      "unused_agent_browsers_v1(bigint, integer, uuid)",
      "list_verifying_rig_changes_v1(uuid, integer)",
      "load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)",
      "delete_published_file_v1(uuid, uuid, uuid)",
      "hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)",
      "stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)",
      "prune_knowledge_search_windows_v1(integer)",
    ]);
    expect(runtimePosture.DEFERRED_RUNTIME_PRIVATE_ROUTINES).toEqual([
      "session_machine_owner_subject_v1(uuid, uuid, uuid)",
      "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)",
      "redact_session_secret_cells_v1(uuid, text, jsonb)",
      "list_organization_member_names_v1(uuid)",
      "list_due_slack_agent_update_installations_v1(integer)",
      "end_agent_call_rings_v1(uuid)",
      "discard_refused_session_create_v1(uuid, uuid)",
      "sync_subscription_relogin_notice_v1(uuid)",
      "claim_subscription_pool_notice_sweep_v1(integer)",
      "sync_subscription_pool_notice_v1(uuid, text, text, uuid, uuid[], text, timestamp with time zone, timestamp with time zone, text, text, text, jsonb)",
      "deliver_app_notification_v1(uuid)",
      "list_shared_slack_event_sources_v2(uuid, uuid, uuid, text)",
      "summarize_automation_inventory_v1()",
      "maintain_insights_usage_charge_rollups_v1(integer, boolean)",
      "list_due_event_trigger_tasks_v2(integer)",
      "sync_decision_card_pushes_v1(uuid)",
      "check_usage_allowance_balances_v1(integer, integer)",
      "due_auto_top_up_accounts_v1(boolean, uuid, integer)",
      "signup_rule_facts_v1(uuid, boolean)",
      "record_signup_rule_matches_v1(uuid, text, bigint, jsonb, jsonb)",
      "unused_agent_browsers_v1(bigint, integer, uuid)",
      "list_verifying_rig_changes_v1(uuid, integer)",
      "load_vault_passkeys_v1(jsonb, text, integer, text, bigint, integer)",
      "list_due_decision_cards_v1(integer)",
      "list_agent_task_searches_v1(integer)",
      "list_codemode_answer_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_event_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_history_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_tool_call_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "list_session_command_output_file_work_v1(timestamp with time zone, boolean, uuid[], integer)",
      "delete_published_file_v1(uuid, uuid, uuid)",
      "hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)",
      "stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)",
      "prune_knowledge_search_windows_v1(integer)",
    ]);
    expect(evaluateRuntimeDatabasePosture(eventPosture(true), eventOptions)).toEqual([]);
    expect(evaluateRuntimeDatabasePosture(eventPosture(false), eventOptions)).toContain(
      "runtime role lacks EXECUTE on private routine update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)",
    );
    for (const granted of [
      "list_organization_vaults_v1(uuid, jsonb)",
      "list_organization_compute_v1(uuid, uuid, text)",
    ]) {
      expect(evaluateRuntimeDatabasePosture(eventPosture(false), eventOptions)).toContain(
        `runtime role lacks EXECUTE on private routine ${granted}`,
      );
    }
    expect(evaluateRuntimeDatabasePosture(eventPosture(false), eventOptions)).toContain(
      "runtime role lacks EXECUTE on private routine grant_subscription_account_administrator(jsonb)",
    );
    expect(evaluateRuntimeDatabasePosture(eventPosture(false), eventOptions)).toContain(
      "runtime role lacks EXECUTE on private routine summarize_queued_turns_by_hold()",
    );
    expect(evaluateRuntimeDatabasePosture(eventPosture(false), eventOptions)).toEqual(
      runtimePosture.RUNTIME_DEFINER_ROUTINES.filter(
        (name) =>
          !(runtimePosture.DEFERRED_RUNTIME_PRIVATE_ROUTINES as readonly string[]).includes(name),
      ).map((name) => `runtime role lacks EXECUTE on private routine ${name}`),
    );
  });

  test("each routine keeps its own definer, owner, PUBLIC, trigger and search_path checks", () => {
    for (const name of runtimePosture.RUNTIME_DEFINER_ROUTINES) {
      const cases: Array<[Partial<ReturnType<typeof routine>>, string]> = [
        [{ securityDefiner: false }, `runtime definer ${name} is not SECURITY DEFINER`],
        [{ publicExecute: true }, `PUBLIC can execute runtime definer ${name}`],
        [{ triggerCallable: true }, `runtime definer ${name} is trigger-callable`],
        [{ hasDependents: true }, `runtime definer ${name} has catalog dependents`],
        [
          { owner: "someone_else" },
          `runtime definer ${name} owner someone_else does not match its tables' owner`,
        ],
        [{ configuration: [] }, `runtime definer ${name} has no pinned search_path`],
        [
          { configuration: ["search_path=pg_temp, public"] },
          `runtime definer ${name} has no pinned search_path`,
        ],
        [
          { configuration: ["search_path=attacker, public"] },
          `runtime definer ${name} has no pinned search_path`,
        ],
        [
          { configuration: ["search_path=public, pg_temp, pg_catalog"] },
          `runtime definer ${name} has no pinned search_path`,
        ],
      ];
      for (const [unsafe, expected] of cases) {
        const posture = eventPosture(true);
        Object.assign(
          posture.privateRoutines.find((entry) => entry.name === name)!,
          unsafe,
        );
        expect(eventViolations(posture)).toContain(expected);
      }
    }
  });

  test("once a routine's tables exist, the routine must be there", () => {
    for (const name of [
      "prune_event_intake_v1(integer, integer, integer)",
      "list_stalled_recording_work_v1(integer)",
      "list_due_recording_retention_v1(integer)",
      "session_machine_owner_subject_v1(uuid, uuid, uuid)",
      "rearm_unanswered_connected_commands(uuid, uuid, text)",
      "summarize_queued_turns_by_hold()",
      "list_agent_held_browser_sessions(integer, bigint)",
      "update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)",
      "session_secret_redaction_rows_v1(uuid, uuid[], text, uuid, integer)",
      "redact_session_secret_cells_v1(uuid, text, jsonb)",
      "claim_native_push_deliveries_v2(uuid, integer, integer)",
      "ring_agent_call_v1(uuid, boolean)",
      "read_external_identity_v1(uuid, text, text)",
      "list_organization_vaults_v1(uuid, jsonb)",
      "list_organization_member_names_v1(uuid)",
      "list_due_slack_agent_update_installations_v1(integer)",
      "list_organization_compute_v1(uuid, uuid, text)",
      "list_uncompacted_recording_tracks_v1(integer, text)",
      "end_agent_call_rings_v1(uuid)",
      "session_content_garbage_candidates_v1(integer)",
      "collect_session_content_garbage_v1(uuid, uuid, integer)",
      "cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)",
      "organization_warm_sandbox_counts_v1(uuid, text, uuid)",
      "nango_connections_in_use_v1(text[])",
      "nango_live_connection_owners_v1(text, text, text, integer)",
      "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)",
      "maintain_insights_usage_charge_rollups_v1(integer, boolean)",
      "maintain_activity_hours_v1()",
      "activity_model_hours_v1(uuid, timestamp with time zone, timestamp with time zone, boolean)",
      "activity_usage_hours_v1(uuid, timestamp with time zone, timestamp with time zone, text[])",
      "organization_large_compute_boxes_v1(uuid, uuid)",
      "workspace_content_garbage_candidates_v1(integer)",
      "collect_workspace_content_garbage_v1(uuid, integer)",
      "observe_sandbox_archive_objects_v1(jsonb, bigint)",
      "sandbox_archive_retirement_due_v1(bigint, bigint, integer)",
      "claim_sandbox_archive_retirements_v1(uuid, integer, bigint, bigint)",
      "settle_sandbox_archive_retirement_v1(text, uuid, boolean, text, bigint)",
      "prune_sandbox_archive_retirements_v1(bigint, integer)",
      "sandbox_archive_retirement_summary_v1(bigint, integer)",
      "due_auto_top_up_accounts_v1(boolean, uuid, integer)",
      "sync_decision_card_pushes_v1(uuid)",
      "prune_knowledge_search_windows_v1(integer)",
    ]) {
      const posture = eventPosture(false);
      posture.privateRoutines = posture.privateRoutines.filter((entry) => entry.name !== name);
      expect(eventViolations(posture)).toEqual([`runtime definer ${name} is missing or ambiguous`]);
    }
    // A definer named after private tables is required only once they exist.
    const beforeOutbox = eventPosture(false);
    beforeOutbox.privateTables = beforeOutbox.privateTables.filter(
      (table) => table.name !== "native_push_deliveries",
    );
    beforeOutbox.privateRoutines = beforeOutbox.privateRoutines.filter(
      (entry) =>
        entry.name !== "claim_native_push_deliveries_v2(uuid, integer, integer)" &&
        entry.name !== "ring_agent_call_v1(uuid, boolean)" &&
        entry.name !== "end_agent_call_rings_v1(uuid)" &&
        entry.name !== "sync_subscription_relogin_notice_v1(uuid)" &&
        entry.name !== "deliver_app_notification_v1(uuid)" &&
        entry.name !== "sync_decision_card_pushes_v1(uuid)",
    );
    expect(eventViolations(beforeOutbox)).toEqual([]);
    // Registered before any migration creates it or its window table.
    const beforeSearchWindows = eventPosture(false);
    beforeSearchWindows.privateTables = beforeSearchWindows.privateTables.filter(
      (table) => table.name !== "knowledge_search_windows",
    );
    beforeSearchWindows.privateRoutines = beforeSearchWindows.privateRoutines.filter(
      (entry) => entry.name !== "prune_knowledge_search_windows_v1(integer)",
    );
    expect(eventViolations(beforeSearchWindows)).toEqual([]);
    const beforeRecordings = eventPosture(false);
    beforeRecordings.tables = beforeRecordings.tables.filter(
      (table) => table.name !== "recordings",
    );
    beforeRecordings.privateRoutines = beforeRecordings.privateRoutines.filter(
      (entry) =>
        entry.name !== "list_stalled_recording_work_v1(integer)" &&
        entry.name !== "list_due_recording_retention_v1(integer)" &&
        entry.name !== "list_uncompacted_recording_tracks_v1(integer, text)",
    );
    expect(eventViolations(beforeRecordings)).toEqual([]);
    // A predecessor check excuses an absent definer that a later migration
    // creates over tables that already exist; a present one is still checked.
    const beforeRingEnd = eventPosture(false);
    beforeRingEnd.privateRoutines = beforeRingEnd.privateRoutines.filter(
      (entry) => entry.name !== "end_agent_call_rings_v1(uuid)",
    );
    const laterRingEnd = {
      ...eventOptions,
      routinesCreatedByLaterMigrations: ["end_agent_call_rings_v1"],
    };
    expect(eventViolations(beforeRingEnd, laterRingEnd)).toEqual([]);
    const presentRingEnd = eventPosture(false);
    const ringEnd = presentRingEnd.privateRoutines.find(
      (entry) => entry.name === "end_agent_call_rings_v1(uuid)",
    )!;
    Object.assign(ringEnd, { securityDefiner: false });
    expect(eventViolations(presentRingEnd, laterRingEnd)).toContain(
      "runtime definer end_agent_call_rings_v1(uuid) is not SECURITY DEFINER",
    );
  });
});

describe("runtime readiness: a missing required EXECUTE grant degrades a feature, unsafe posture stays fatal", () => {
  const missing = "runtime role lacks EXECUTE on private routine current_account_id()";
  function revoked(): RuntimeDatabasePosture {
    const posture = safePosture();
    // A declared, non-deferred private routine whose runtime EXECUTE was revoked.
    posture.privateRoutines.push({
      name: "current_account_id()",
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: false,
      securityDefiner: false,
    });
    return posture;
  }

  test("the strict evaluation keeps the finding; readiness reports it as degraded", () => {
    const posture = revoked();
    expect(evaluateRuntimeDatabasePosture(posture, options)).toEqual([missing]);
    expect(runtimePosture.classifyRuntimeDatabasePosture(posture, options)).toEqual({
      fatal: [],
      degraded: [missing],
    });
    expect(runtimePosture.classifyRuntimeDatabasePosture(safePosture(), options)).toEqual({
      fatal: [],
      degraded: [],
    });
  });

  test("a revoked target-schema capability is degraded too", () => {
    const posture = safePosture();
    const capability = posture.targetRoutines.find(
      (routine) => routine.name === RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES[0],
    )!;
    capability.execute = false;
    const strict = evaluateRuntimeDatabasePosture(posture, options);
    expect(strict).toContain(`runtime role lacks target-schema capability ${capability.name}`);
    const classified = runtimePosture.classifyRuntimeDatabasePosture(posture, options);
    expect(classified.fatal).toEqual([]);
    expect(classified.degraded).toEqual(strict);
  });

  test("excess, PUBLIC and forbidden EXECUTE stay fatal next to a degraded finding", () => {
    const forbidden = revoked();
    forbidden.privateRoutines.push({
      name: "read_sender_connection(uuid, uuid, uuid, text)",
      owner: "opengeni_migrator",
      execute: true,
      publicExecute: false,
      securityDefiner: true,
    });
    expect(runtimePosture.classifyRuntimeDatabasePosture(forbidden, options)).toEqual({
      fatal: ["runtime or PUBLIC can call the internal sender connection reader"],
      degraded: [missing],
    });

    const unknownDefiner = revoked();
    unknownDefiner.privateRoutines.push({
      name: "future_definer()",
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: true,
      securityDefiner: true,
      triggerCallable: false,
      hasDependents: false,
    });
    expect(runtimePosture.classifyRuntimeDatabasePosture(unknownDefiner, options)).toEqual({
      fatal: [
        "unknown routine opengeni_private.future_definer() exposes SECURITY DEFINER execution",
      ],
      degraded: [missing],
    });

    // PUBLIC EXECUTE on a declared runtime definer whose runtime grant is
    // missing: the PUBLIC grant is fatal, only the missing grant is degraded.
    // (PostgreSQL itself reports runtime EXECUTE once PUBLIC has it; this
    // pins the evaluator, the real-PostgreSQL test covers the catalog shape.)
    const publicDefiner = safePosture();
    publicDefiner.privateRoutines.push({
      name: "list_due_event_trigger_tasks_v1(integer)",
      owner: "opengeni_migrator",
      execute: false,
      publicExecute: true,
      securityDefiner: true,
      triggerCallable: false,
      hasDependents: false,
      configuration: ["search_path=pg_catalog, pg_temp"],
    });
    const classified = runtimePosture.classifyRuntimeDatabasePosture(publicDefiner, options);
    expect(classified.fatal).toContain(
      "PUBLIC can execute runtime definer list_due_event_trigger_tasks_v1(integer)",
    );
    expect(classified.degraded).toEqual([
      "runtime role lacks EXECUTE on private routine list_due_event_trigger_tasks_v1(integer)",
    ]);
  });

  test("a combined check that also finds unsafe posture stays fatal", () => {
    const posture = safePosture();
    const capability = posture.targetRoutines.find(
      (routine) => routine.name === RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES[0],
    )!;
    // Missing runtime EXECUTE and PUBLIC EXECUTE on the same capability.
    Object.assign(capability, { execute: false, publicExecute: true });
    const strict = evaluateRuntimeDatabasePosture(posture, options);
    const classified = runtimePosture.classifyRuntimeDatabasePosture(posture, options);
    expect(classified.fatal.length).toBeGreaterThan(0);
    expect(classified.fatal.every((finding) => strict.includes(finding))).toBe(true);
    expect(classified.degraded).toEqual([
      `runtime role lacks target-schema capability ${capability.name}`,
    ]);
  });

  test("a missing grant whose grant would raise another finding stays fatal", () => {
    // A contract that both requires and forbids runtime EXECUTE on one
    // routine: granting it would raise a finding the catalog lacks, so the
    // missing grant cannot be shown to be harmless and nothing is degraded.
    const forbidden = RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES[0]!;
    const contradictory: RuntimeDatabasePostureOptions = {
      ...options,
      targetSchemaCapabilityRoutines: [...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES, forbidden],
    };
    const posture = safePosture();
    const strict = evaluateRuntimeDatabasePosture(posture, contradictory);
    expect(strict).toContain(`runtime role lacks target-schema capability ${forbidden}`);
    expect(runtimePosture.classifyRuntimeDatabasePosture(posture, contradictory)).toEqual({
      fatal: strict,
      degraded: [],
    });
  });

  test("revoking any single granted routine is degraded only; unsafe changes next to it never are", () => {
    const base = safePosture();
    const revocable = [
      ...base.privateRoutines
        .filter((routine) => routine.execute)
        .map((routine) => ({ schema: "privateRoutines" as const, name: routine.name })),
      ...base.targetRoutines
        .filter((routine) => routine.execute)
        .map((routine) => ({ schema: "targetRoutines" as const, name: routine.name })),
    ];
    expect(revocable.length).toBeGreaterThan(100);
    // Unsafe changes to the same routine. Whatever the strict evaluator finds
    // for them must stay fatal: the degraded findings stay within those of the
    // revocation alone. This catches a check gated on `execute`.
    const unsafeChanges: Record<
      string,
      Partial<RuntimeDatabasePosture["privateRoutines"][number]>
    > = {
      "runtime owner": { owner: "opengeni_app" },
      "another owner": { owner: "someone_else" },
      "PUBLIC EXECUTE": { publicExecute: true },
      "flipped SECURITY DEFINER": {},
      "no search_path": { configuration: null },
      "trigger-callable": { triggerCallable: true },
      "catalog dependents": { hasDependents: true },
    };
    for (const { schema, name } of revocable) {
      const revoke = () => {
        const posture = safePosture();
        const routine = posture[schema].find((entry) => entry.name === name)!;
        routine.execute = false;
        return { posture, routine };
      };
      const { posture } = revoke();
      const revocation = runtimePosture.classifyRuntimeDatabasePosture(posture, options);
      expect(revocation.fatal, name).toEqual([]);
      expect(revocation.degraded, name).toEqual(evaluateRuntimeDatabasePosture(posture, options));
      for (const [label, change] of Object.entries(unsafeChanges)) {
        const unsafe = revoke();
        Object.assign(unsafe.routine, change);
        if (label === "flipped SECURITY DEFINER") {
          unsafe.routine.securityDefiner = !unsafe.routine.securityDefiner;
        }
        const classified = runtimePosture.classifyRuntimeDatabasePosture(unsafe.posture, options);
        // A combined finding may move to fatal; nothing may become degraded,
        // except runtime or PUBLIC EXECUTE on an owner trigger function or the
        // activity revision seed, which always is (the unsafe change's own
        // findings stay fatal).
        expect(
          classified.degraded.filter(
            (finding) =>
              !revocation.degraded.includes(finding) &&
              !finding.startsWith("runtime role or PUBLIC can execute owner "),
          ),
          `${name}: ${label}`,
        ).toEqual([]);
      }
    }
    const owned = safePosture();
    const ownedRoutine = owned.privateRoutines.find((entry) => entry.execute)!;
    Object.assign(ownedRoutine, { execute: false, owner: "opengeni_app" });
    expect(runtimePosture.classifyRuntimeDatabasePosture(owned, options).fatal).toContain(
      `runtime role owns private routine ${ownedRoutine.name}`,
    );
  }, 180_000);

  test("a missing object stays fatal", () => {
    const posture = safePosture();
    const capability = RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES[0];
    posture.targetRoutines = posture.targetRoutines.filter(
      (routine) => routine.name !== capability,
    );
    const strict = evaluateRuntimeDatabasePosture(posture, options);
    expect(strict).toContain(
      `target-schema runtime capability ${capability} is missing or ambiguous`,
    );
    expect(runtimePosture.classifyRuntimeDatabasePosture(posture, options)).toEqual({
      fatal: strict,
      degraded: [],
    });
  });

  test("CONNECT, schema USAGE and identity findings stay fatal", () => {
    const noConnect = revoked();
    noConnect.identity.canConnectDatabase = false;
    expect(runtimePosture.classifyRuntimeDatabasePosture(noConnect, options)).toEqual({
      fatal: ["runtime role lacks CONNECT on the current database"],
      degraded: [missing],
    });

    const noUsage = revoked();
    noUsage.schemas.find((schema) => schema.name === "opengeni_private")!.usage = false;
    const usage = runtimePosture.classifyRuntimeDatabasePosture(noUsage, options);
    expect(usage.fatal).toContain("runtime role lacks USAGE on schema opengeni_private");
    expect(usage.degraded).toEqual([missing]);

    const bypass = revoked();
    bypass.identity.bypassRls = true;
    expect(runtimePosture.classifyRuntimeDatabasePosture(bypass, options)).toEqual({
      fatal: ["runtime role has BYPASSRLS"],
      degraded: [missing],
    });
  });

  test("the degraded reporter sets the gauge, warns on change and records recovery", () => {
    const gauges: number[] = [];
    const logs: { level: string; message: string; attributes: Record<string, unknown> }[] = [];
    let clock = 0;
    const report = runtimePosture.reportRuntimeDatabaseDegraded(
      {
        setGauge: (input) => gauges.push(input.value),
        warn: (message, attributes) => logs.push({ level: "warn", message, attributes }),
        info: (message, attributes) => logs.push({ level: "info", message, attributes }),
      },
      "test",
      { logIntervalMs: 1_000, now: () => clock },
    );
    report([]);
    report([missing]);
    report([missing]);
    clock = 1_000;
    report([missing]);
    report([]);
    report([]);
    expect(gauges).toEqual([0, 1, 1, 1, 0, 0]);
    expect(logs.map((log) => log.level)).toEqual(["warn", "warn", "info"]);
    expect(logs[0]!.attributes).toEqual({
      source: "test",
      findingCount: 1,
      databasePostureFindings: missing,
    });
    expect(logs[2]!.attributes).toEqual({ source: "test", previousFindingCount: 1 });

    // A blanket revoke names a bounded number of findings and keeps the count.
    const many = Array.from(
      { length: 25 },
      (_, index) => `finding ${String(index).padStart(2, "0")}`,
    );
    report(many);
    expect(gauges.at(-1)).toBe(25);
    expect(logs.at(-1)!.attributes).toEqual({
      source: "test",
      findingCount: 25,
      databasePostureFindings: `${many.slice(0, 20).join("; ")}; and 5 more`,
    });
  });

  test("the reporter names what keeps a process unready", () => {
    const logs: { level: string; message: string; attributes: Record<string, unknown> }[] = [];
    let clock = 0;
    const report = runtimePosture.reportRuntimeDatabaseDegraded(
      {
        setGauge: () => {},
        warn: (message, attributes) => logs.push({ level: "warn", message, attributes }),
        info: (message, attributes) => logs.push({ level: "info", message, attributes }),
      },
      "test",
      { logIntervalMs: 1_000, now: () => clock },
    );
    const unknown =
      "unknown routine opengeni_private.newer_v1(uuid) exposes SECURITY DEFINER execution";
    report([missing], [unknown]);
    report([missing], [unknown]);
    expect(logs.map((log) => log.attributes)).toEqual([
      { source: "test", findingCount: 1, databasePostureFindings: unknown },
      { source: "test", findingCount: 1, databasePostureFindings: missing },
    ]);
    expect(logs[0]!.message).toContain("stays unready");
    clock = 1_000;
    report([], []);
    expect(logs.slice(2).map((log) => [log.level, log.message])).toEqual([
      ["info", "Runtime database schema and roles match this version again"],
      ["info", "Runtime database posture is no longer degraded"],
    ]);

    // The line survives a role name the log boundary would refuse, and a finding of any length.
    report([], ["table x owner someone@example.com", "y".repeat(10_000)]);
    const text = logs.at(-1)!.attributes.databasePostureFindings as string;
    expect(text).toStartWith("table x owner someone?example.com; yyy");
    expect(text.length).toBeLessThanOrEqual(4_096);
  });
});

test("the catalog-only search path is accepted only with pg_temp last", () => {
  const pins = runtimePosture.pinsCatalogSearchPath;
  // 1931 moved the last routines that pinned exactly pg_catalog.
  expect(pins(["search_path=pg_catalog"])).toBe(false);
  expect(pins(["search_path=pg_catalog, pg_temp"])).toBe(true);
  expect(pins(["lock_timeout=1s", "search_path=pg_catalog, pg_temp"])).toBe(true);
  expect(pins(["search_path=pg_temp, pg_catalog"])).toBe(false);
  expect(pins(["search_path=pg_catalog, public, pg_temp"])).toBe(false);
  expect(pins(["search_path=pg_catalog, public"])).toBe(false);
  expect(pins([])).toBe(false);
  expect(pins(null)).toBe(false);
});
