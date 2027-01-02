import {
  ARTIFACT_PINS_TABLE,
  AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE,
  DOCUMENT_MIGRATION_CAPABILITY_TABLE,
  MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE,
  ORGANIZATION_SIGNUP_USE_CASES_TABLE,
  ORGANIZATION_SLACK_BOT_ACCESS_TABLE,
  PERSONAL_DOCUMENT_CAPABILITY_TABLE,
  PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SANDBOX_FILE_PUBLICATIONS_TABLE,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SCHEDULED_SLACK_BOT_MESSAGES_TABLE,
  SCOPED_COMPUTE_CAPABILITY_TABLE,
  SITE_CANCELLATION_CAPABILITY_TABLE,
  SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
  VARIABLE_SET_CAPABILITY_TABLE,
  VAULT_CAPABILITY_TABLE,
  VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE,
} from "./authority-routines";
import { MAINTENANCE_PRIVATE_TABLES } from "./maintenance-probes";

/** The runtime rights migrations declare (2151); the runtime only reads it. */
export const RUNTIME_ACCESS_CONTRACT_TABLE = "runtime_access_contract";

/** Private per-task usage accounting; FORCE-RLS, owner-only. */
export const RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES = [
  "session_usage_limit_roots",
  "session_usage_limit_receipts",
  "session_usage_limit_config_receipts",
] as const;

/** Additive private inventory; absent from older binaries' exact data tables. */
export const RUNTIME_ALLOWANCE_PRIVATE_TABLES = [
  "workspace_usage_allowances",
  "workspace_member_allowances",
  "workspace_allowance_grants",
  "workspace_allowance_counters",
  "workspace_allowance_periods",
  "workspace_allowance_notifications",
  "usage_allowance_attribution_receipts",
  "workspace_video_allowance_allocations",
  "workspace_allowance_clear_receipts",
] as const;

// This was the private-table inspection filter before forward compatibility.
// Keep the exact named checks below for every member; only other private tables
// are eligible for the generic additive rule.
export const DECLARED_PRIVATE_TABLES = new Set<string>([
  // Provisioning explicitly grants this historical non-RLS rollout receipt
  // SELECT; it is a known contract even though readiness did not inventory it.
  "sandbox_recovery_rollout",
  RUNTIME_ACCESS_CONTRACT_TABLE,
  PERSONAL_RESOURCE_CAPABILITY_TABLE,
  SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE,
  VARIABLE_SET_CAPABILITY_TABLE,
  SITE_CANCELLATION_CAPABILITY_TABLE,
  VAULT_CAPABILITY_TABLE,
  PERSONAL_DOCUMENT_CAPABILITY_TABLE,
  DOCUMENT_MIGRATION_CAPABILITY_TABLE,
  SCOPED_COMPUTE_CAPABILITY_TABLE,
  CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE,
  SANDBOX_FILE_PUBLICATIONS_TABLE,
  ARTIFACT_PINS_TABLE,
  SCHEDULED_SLACK_BOT_MESSAGES_TABLE,
  ORGANIZATION_SLACK_BOT_ACCESS_TABLE,
  ORGANIZATION_SIGNUP_USE_CASES_TABLE,
  SLACK_FILE_UPLOAD_OPERATIONS_TABLE,
  AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE,
  VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE,
  MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE,
  "organization_usage_read_capabilities",
  "usage_allowance_capabilities",
  "usage_maintenance_due",
  "usage_allowance_membership_changes",
  "session_usage_limit_capabilities",
  "session_file_attachments",
  "session_file_read_capabilities",
  "session_import_batches",
  "modal_inventory_read_capabilities",
  "modal_native_origin_read_capabilities",
  "credit_promotion_policy_revisions",
  "subscription_plan_catalog_revisions",
  ...MAINTENANCE_PRIVATE_TABLES,
  ...RUNTIME_ALLOWANCE_PRIVATE_TABLES,
  ...RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES,
]);

// These exact existing contracts forbid every SELECT/INSERT/UPDATE column
// grant. Historically the inspector folded those ACLs into their deny flags.
// Preserve their named violations while keeping required table grants (catalog,
// credit policy, Slack ledger) separate from column grants in the inspector.
export const COLUMN_DENIED_PRIVATE_TABLES = new Set<string>([
  "modal_native_origin_read_capabilities",
  "modal_inventory_read_capabilities",
  "usage_allowance_capabilities",
  "usage_maintenance_due",
  "usage_allowance_membership_changes",
  "session_import_batches",
  ARTIFACT_PINS_TABLE,
  SITE_CANCELLATION_CAPABILITY_TABLE,
  ...MAINTENANCE_PRIVATE_TABLES,
  ...RUNTIME_ALLOWANCE_PRIVATE_TABLES,
  ...RUNTIME_SESSION_USAGE_LIMIT_PRIVATE_TABLES,
  "session_usage_limit_capabilities",
]);
