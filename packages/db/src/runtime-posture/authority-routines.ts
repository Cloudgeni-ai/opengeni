import { MAINTENANCE_PROBE_OWNER_ROUTINES } from "./maintenance-probes";
import { RETIRING_FEATURE_TABLES } from "./retiring-features";
import {
  ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES,
  ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES,
  ARTIFACT_OUTBOX_CAPABILITY_ROUTINES,
} from "./runtime-routines";

export const MODEL_FACT_CAPABILITY_ROUTINES = [
  [
    "insights_scoped_usage_rows(uuid, uuid, timestamp with time zone, timestamp with time zone, text, uuid[], boolean)",
    "Insights unified usage projection is missing or unsafe",
  ],
  [
    "insights_scoped_calls_rows(uuid, uuid, timestamp with time zone, timestamp with time zone, jsonb, timestamp with time zone, uuid, integer, uuid[], boolean)",
    "Insights unified visible calls projection is missing or unsafe",
  ],
  [
    "complete_workspace_insights_usage_projection(uuid, timestamp with time zone, timestamp with time zone, text[])",
    "Insights complete usage amount projection is missing or unsafe",
  ],
  [
    "workspace_insights_amount_fact_rows(uuid, timestamp with time zone, timestamp with time zone, text, text, uuid, uuid)",
    "Insights amount fact projection is missing or unsafe",
  ],
  [
    "organization_model_usage_summary(uuid, timestamp with time zone, timestamp with time zone, uuid)",
    "organization model usage aggregate is missing or unsafe",
  ],
  [
    "visible_workspace_insights_model_fact_rows(uuid, timestamp with time zone, timestamp with time zone, text, text, uuid, uuid)",
    "Insights scoped fact projection is missing or unsafe",
  ],
  [
    "private_scheduled_task_summaries(uuid, uuid, text, uuid, timestamp with time zone, integer)",
    "private schedule summary capability is missing or unsafe",
  ],
  [
    "pause_private_scheduled_task(uuid, uuid, text, uuid)",
    "private schedule pause capability is missing or unsafe",
  ],
] as const;

export const AUTOMATIC_SESSION_TITLE_FANOUT_MIGRATION_ROUTINE =
  "enqueue_automatic_session_title_fanout_v1(uuid, uuid, uuid, uuid)";

export const AUTOMATIC_SESSION_TITLE_POLICY_TRIGGER_ROUTINE =
  "enforce_automatic_session_title_policy_v1()";

export const AUTOMATIC_SESSION_TITLE_FANOUT_OUTBOX_TABLE =
  "automatic_session_title_fanout_outbox_v1";

export const SANDBOX_FILE_PUBLICATION_RUNTIME_ROUTINES = [
  "record_sandbox_file_publication(uuid, uuid, uuid, uuid)",
  "list_sandbox_file_publications(uuid, uuid, jsonb)",
  "file_private_to_another(uuid, uuid, uuid)",
] as const;

export const SANDBOX_FILE_PUBLICATIONS_TABLE = "sandbox_file_publications";

export const ARTIFACT_PIN_RUNTIME_ROUTINES = [
  "update_artifact_pin(uuid, uuid, text, text, boolean)",
  "list_artifact_pins(uuid, uuid)",
  "list_sandbox_file_publications_pinned(uuid, uuid, jsonb)",
] as const;

export const ARTIFACT_PINS_TABLE = "artifact_catalog_pins";

export const SCHEDULED_SLACK_BOT_MESSAGE_RUNTIME_ROUTINES = [
  "prepare_scheduled_slack_bot_message(uuid, uuid, uuid, uuid, uuid, integer, text, text, text)",
  "read_scheduled_slack_bot_message(uuid, uuid, uuid, uuid)",
  "set_organization_slack_bot_access(uuid, uuid, uuid, text, boolean)",
  "set_slack_bot_workspace_access(uuid, uuid, uuid, text, boolean, uuid[])",
  "read_slack_bot_workspace_access(uuid, uuid, uuid)",
  "read_organization_slack_bot_access(uuid, uuid, uuid)",
  "list_organization_slack_bots(uuid, uuid)",
  "prepare_organization_slack_bot_message(uuid, uuid, uuid, uuid, uuid, integer, uuid, bigint, text, text, text)",
  "read_organization_slack_bot_message(uuid, uuid, uuid, uuid)",
] as const;

export const SCHEDULED_SLACK_BOT_MESSAGES_TABLE = "scheduled_slack_bot_messages";

export const ORGANIZATION_SLACK_BOT_ACCESS_TABLE = "organization_slack_bot_access";

export const ORGANIZATION_SIGNUP_USE_CASE_RUNTIME_ROUTINES = [
  "record_organization_signup_use_case(uuid, text, text)",
] as const;

export const ORGANIZATION_SIGNUP_USE_CASES_TABLE = "organization_signup_use_cases";

export const SLACK_FILE_UPLOAD_OPERATIONS_TABLE = "slack_file_upload_operations";

export const AUTOMATIC_SESSION_TITLE_QUARANTINE_FENCE_ROUTINE =
  "acquire_automatic_session_title_quarantine_fences_v1(integer)";

export const MCP_OPERATION_CAPABILITY_ROUTINE = "mcp_operation_command(jsonb, text, jsonb)";

export const MCP_OPERATION_AUTHORITY_TABLES = [
  "mcp_operations",
  "sessions",
  "session_turns",
  "session_turn_attempts",
  "workspaces",
  "workspace_inference_controls",
  "organization_memberships",
  "workspace_memberships",
  "external_identity_links",
  "external_link_turn_authorities",
  "host_mcp_turn_authorities",
  "scheduled_task_runs",
] as const;

export const OWNER_INTERNAL_PRIVATE_ROUTINES = new Set<string>([
  // Migration 1557: called only behind the existing vault routine grants.
  "vault_turn_context(uuid, uuid, uuid, uuid)",
  "human_input_secret_target_reachable(jsonb, jsonb, text, uuid)",
  "human_input_secret_save_targets(jsonb, uuid, uuid)",
  "vault_secure_answer_matches(jsonb, vault_items)",
  // Migration 2060: chat-origin bookkeeping inside the vault routines.
  "vault_item_origin_after_write(vault_items, bigint, uuid, text)",
  "vault_item_origins_used(jsonb, uuid[])",
  "wake_teams_route_for_session_event()",
  // Migration 2151: writes the runtime access contract. An invoker routine:
  // only the owner of the contract and of the object it names can use it.
  "declare_runtime_access(text, text, text[], jsonb)",
  // Migration 1213: clears a new session's archive marker; triggers fire
  // without the inserting role holding EXECUTE.
  "session_insert_not_archived()",
  // Migration 1503: the sign-in stamp and needs-sign-in notice triggers on
  // subscription connections. Triggers fire without the writing role
  // holding EXECUTE.
  "stamp_subscription_connection_sign_in()",
  "subscription_connection_relogin_notice()",
  // Migration 1543: the app notification trigger (an invoker trigger that
  // calls deliver_app_notification_v1 once the runtime may). Triggers fire
  // without the inserting role holding EXECUTE.
  "deliver_app_notification()",
  // Migration 1562: the blocked automation inbox notice trigger (an invoker
  // trigger that calls sync_scheduled_task_blocker_inbox_notice_v1 once the
  // runtime may). Triggers fire without the writing role holding EXECUTE.
  "scheduled_task_blocker_inbox_notice()",
  // Migration 1957: the inbox live hint trigger (an invoker trigger that only
  // calls pg_notify). Triggers fire without the writing role holding EXECUTE.
  "inbox_items_live_hint_v1()",
  // Migration 2029: the notification origin trigger (an invoker trigger that
  // calls no other routine). Triggers fire without the writing role holding
  // EXECUTE.
  "fill_session_notification_origin_v1()",
  // Migration 2077: organization instruction history and snapshot triggers
  // (invoker triggers that call no other routine). Triggers fire without the
  // writing role holding EXECUTE.
  "organization_instruction_policy_reject_history_mutation_v1()",
  "organization_instruction_policy_fill_snapshot_v1()",
  "sync_usage_maintenance_due()",
  "arm_usage_allowances_for_membership()",
  ...MAINTENANCE_PROBE_OWNER_ROUTINES,
  "guard_session_title_operation()",
  "subscription_plan_definition(text)",
  "plan_period_usage(plan_credit_periods, timestamp with time zone)",
  "plan_general_balance(uuid)",
  "expire_refunded_plan_credit()",
  // Migration 1968: only the activity revision trigger calls it, as the owner.
  // Migration 1989 revokes the runtime grant releases before 1968 required,
  // and ownerTriggerExecuteViolations rejects it.
  "ensure_workspace_session_activity_revision(text, uuid, uuid)",
  "enforce_organization_plan_seats()",
  // Migration 0598's Claude pool activation receipt. Readiness no longer
  // requires it (the retirement migration 0751 dropped the pool routines);
  // it stays as a receipt the runtime need not execute.
  "claude_subscription_pool_protocol_v1_active()",
  // M3 PR 2b: run only by the Codex Apps routines as their owner.
  "subscription_codex_apps_designation_target(uuid, uuid)",
  // M3 PR 3b: the owner capability internals the reset-credit fence calls
  // and the revision-authority trigger function (triggers fire without the
  // inserting role holding EXECUTE).
  "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
  "drop_subscription_codex_owner_capabilities(uuid)",
  "derive_scheduled_revision_subscription_authority()",
  // Migration 0707: the provider-neutral writers' owner-only internals.
  "subscription_core_writer_context(text, uuid, uuid, text)",
  "grant_subscription_core_owner_capability(text, text, uuid, uuid, text, uuid)",
  "drop_subscription_core_owner_capabilities(text, uuid)",
  "subscription_core_connection_target(text, uuid, uuid, uuid, uuid, uuid, text, bigint)",
  // Migration 1103: the administration writer context the disconnect writer calls.
  "subscription_core_administration_context(text, uuid, uuid, text)",
  // Migration 0871: the usage-history capture triggers and the appender they
  // run as their owner (triggers fire without the writing role holding EXECUTE).
  "capture_usage_reading()",
  "append_usage_reading(uuid, uuid, jsonb)",
  "capture_usage_call()",
  // Migration 0712: owner-only trigger functions of the provider cutover
  // receipts and the provider-neutral cutover-row identity.
  "guard_subscription_provider_cutover_receipts()",
  "keep_subscription_cutover_identity()",
  // Migration 0907: the invoker-rights trigger function that kept a
  // workspace's own subscription connection serving only that workspace. Its
  // triggers were dropped in migration 1166; the function stays until a later
  // release removes it.
  "guard_subscription_workspace_owner_reach()",
  // Migration 0909: the invoker-rights trigger that mirrors a message event's
  // text into session_message_search_texts (triggers fire without the
  // writing role holding EXECUTE).
  "index_session_message_search_text()",
  // Migration 0716: the authority marker and compatibility guards, the
  // per-path source resolvers and the deferred compatibility check. The
  // triggers fire without the writing role holding EXECUTE.
  "stamp_subscription_authority_inserted_at()",
  "keep_subscription_authority_inserted_at()",
  "subscription_authority_compat_entry_valid(jsonb)",
  "guard_subscription_authority_compat()",
  "subscription_compat_turn_human(uuid, uuid)",
  "subscription_compat_v2_has_entry(jsonb, text)",
  "subscription_compat_receiver_source(uuid, uuid)",
  "subscription_compat_delivery_sources(uuid, uuid, uuid, uuid, text)",
  "subscription_compat_compaction_source(uuid, uuid)",
  "subscription_compat_scheduled_source(uuid, uuid)",
  "subscription_compat_carrier_sources(text, uuid, uuid, bigint)",
  "subscription_compat_carrier_state(text, uuid, uuid, bigint)",
  "subscription_compat_record(text, text, uuid, uuid, bigint)",
  "subscription_compat_expected(text, timestamp with time zone, uuid, text, uuid, bigint, text)",
  "subscription_compat_carrier_expected(text, timestamp with time zone, text, uuid, uuid, bigint)",
  "subscription_compat_enter_scope(uuid, uuid)",
  "subscription_compat_leave_scope(text[])",
  "subscription_compat_effective(text, text, uuid, uuid, bigint)",
  "enforce_subscription_authority_compat()",
  // Migration 0717: the fences' helpers (the v2 copy rule, a scheduled
  // firing's v2 value and the personal-entry liveness check), called only by
  // owner-run fences and functions.
  "subscription_v2_copy_matches(jsonb, jsonb)",
  "subscription_scheduled_firing_v2(uuid, uuid, uuid, bigint)",
  "subscription_personal_entry_serviceable(uuid, jsonb)",
  "subscription_scheduled_run_personal_entries(uuid, uuid, uuid)",
  // Migration 0689: the owner-only Codex cutover receipt and the trigger that
  // seeds organizations created later onto the shared core.
  "subscription_codex_cutover_v1_active()",
  "seed_subscription_codex_cutover()",
  "keep_subscription_codex_cutover_identity()",
  // 0689's plan-change and auto-assignment trigger functions, under the
  // provider-free names migration 0751 gives them.
  "record_subscription_core_plan_change()",
  "auto_assign_subscription_core_workspace()",
  "auto_assign_subscription_core_personal_workspace()",
  "read_sender_connection(uuid, uuid, uuid, text)",
  // Migration 0713: the provider-keyed auto-assignment apply path, run by
  // the two auto-assignment trigger functions as their owner.
  "apply_subscription_core_auto_assignments(text, uuid, uuid, boolean)",
  // Migration 2162: the refresh lease helpers, run by the begin, persist and
  // fail refresh writers as their owner.
  "set_subscription_refresh_row_access(text, uuid, uuid, uuid, boolean)",
  "await_subscription_refresh_lease(text, uuid, uuid, uuid)",
  "claim_subscription_refresh_lease(text, text, uuid, uuid, uuid)",
  "resume_subscription_refresh_lease(text, uuid, uuid, uuid)",
  "release_subscription_refresh_lease(text, uuid, uuid, uuid)",
  "renew_subscription_refresh_lease(text, uuid, uuid, uuid)",
  // Lifecycle fact writers (migrations 0532 and 0565): owner-run trigger
  // functions and the migration-owner backfill. Runtime roles may still hold
  // EXECUTE until a follow-up migration revokes it once no pre-0565 binary
  // can run; this binary no longer requires it.
  "capture_product_lifecycle_fact()",
  "observe_credit_grant()",
  "backfill_product_lifecycle_facts(text, integer)",
  "validate_mcp_account_bindings(jsonb, jsonb)",
  "fence_mcp_account_bindings()",
  "guard_mcp_operation_immutable()",
  "mcp_operation_command_scoped(jsonb, text, jsonb)",
  "guard_workspace_owned_skill_head_delete()",
  "guard_workspace_owned_skill_history_delete()",
  // Migration 0782: the owner-run trigger that leaves a release hold when a
  // published Site's hostname row is deleted (the app cannot write holds).
  "hold_deleted_site_hostname()",
  // Migration 1858: keeps a materialization job's PDF source fixed; triggers
  // fire without the writing role holding EXECUTE.
  "guard_editable_artifact_materialization_source()",
  ...ARTIFACT_OUTBOX_CAPABILITY_ROUTINES,
  ...ARTIFACT_MATERIALIZER_CAPABILITY_ROUTINES,
  ...ARTIFACT_LIVE_TICKET_INTERNAL_ROUTINES,
]);

export const KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_ROUTINE =
  "knowledge_source_sync_lock_authority(uuid, uuid, uuid)";

export const GOOGLE_DRIVE_FILE_AUTHORIZATION_ROUTINE =
  "google_drive_file_authorized(uuid, uuid, text, uuid)";

export const GOOGLE_DRIVE_DOCUMENT_CITATION_ROUTINE =
  "google_drive_document_citation(uuid, uuid, text, uuid, uuid)";

export const GOOGLE_DRIVE_AUTHORITY_TABLES = ["connections", "files"] as const;

export const KNOWLEDGE_SOURCE_SYNC_LOCK_AUTHORITY_TABLES = [
  "knowledge_sources",
  "knowledge_source_objects",
] as const;

export const MANAGED_HUMAN_PERSONAL_WORKSPACE_ROUTINE =
  "ensure_managed_human_personal_workspace(uuid, text, uuid)";

export const ADDITIONAL_ORGANIZATION_CREATION_ROUTINE =
  "create_additional_managed_organization(text, text, text, text, uuid)";

export const ORGANIZATION_MEMBERSHIP_LIFECYCLE_ROUTINES = [
  "get_external_identity_link_reference(uuid, uuid, text)",
  "get_external_identity_link_inventory_references(uuid, uuid[])",
  "ensure_external_identity(uuid, text, text)",
  "lookup_external_identity(uuid, text, text, text)",
  "prepare_external_workspace_membership_operation(jsonb)",
  "record_external_workspace_membership_operation(jsonb, jsonb)",
  "list_self_organization_memberships(text)",
  "list_self_organization_invitations(text)",
  "list_self_organization_invitations(text, uuid, integer)",
  "get_self_organization_invitation(text, uuid)",
  "list_organization_invitations(uuid, text, uuid, integer)",
  "list_organization_members(uuid, text)",
  "list_organization_administration_members(uuid, text)",
  "get_organization_administration_overview(uuid, text)",
  "get_workspace_kind(uuid, uuid)",
  "resolve_workspace_codex_subscription_source(uuid, uuid)",
  "capture_legacy_codex_turn_sources(uuid, uuid)",
  "list_organization_workspace_ids(uuid)",
  "list_organization_codex_workspace_ids(uuid)",
  "list_organization_subscription_workspace_ids(uuid)",
  "organization_workspace_command(jsonb)",
  "authorize_organization_shared_workspace_administration(uuid, uuid, text)",
  "resolve_organization_workspace_removal_subject(uuid, text, uuid)",
  "prepare_organization_workspace_member_removal(jsonb)",
  "record_organization_workspace_member_removal(jsonb, uuid, uuid)",
  ADDITIONAL_ORGANIZATION_CREATION_ROUTINE,
  "create_managed_organization(text, text, text, uuid)",
  "assert_organization_shared_workspace_administrator(uuid, uuid, text)",
  "open_organization_shared_workspace_administration_capability(uuid, uuid, text)",
  "close_organization_shared_workspace_administration_capability(uuid)",
  "create_organization_shared_workspace(uuid, text, text, text, text, uuid)",
  "upsert_organization_shared_workspace_member(uuid, uuid, text, uuid, text, text, jsonb, boolean)",
  "update_organization_name(uuid, text, text, timestamp with time zone, uuid)",
  "create_organization_invitation_v2(jsonb)",
  "bind_pending_organization_invitations_for_verified_email(text, text)",
  "has_pending_organization_invitation_for_subject(text)",
  "accept_organization_invitation_v2(jsonb)",
  "complete_self_service_organization_setup(jsonb)",
  "ensure_organization_user_setup_intent(jsonb)",
  "claim_organization_user_setup_delivery(jsonb)",
  "claim_organization_user_setup_delivery_v2(jsonb)",
  "prepare_organization_user_setup_delivery(jsonb)",
  "prepare_organization_user_setup_delivery_v2(jsonb)",
  "settle_organization_user_setup_delivery(jsonb)",
  "preview_organization_user_setup(text)",
  "get_organization_invitation_for_administration(uuid, text, uuid)",
  "preflight_organization_user_setup(text)",
  "complete_organization_user_setup(jsonb)",
  "organization_membership_command(jsonb)",
  "prepare_organization_membership_protocol_settlements(jsonb)",
  "assert_active_managed_human_organization_membership(uuid, text)",
  "resolve_workspace_writer_grant_identity(uuid, text)",
  "prepare_workspace_membership_removal_settlements(jsonb)",
  "workspace_membership_removal_command(jsonb)",
  "get_organization_retention_policy(uuid, text)",
  "preview_organization_retention_deletions(uuid, integer)",
  "claim_organization_retention_deletion(uuid, uuid, uuid[])",
  "list_organization_retention_deletion_objects(uuid, uuid, uuid, text, integer)",
  "record_organization_retention_object_deleted(uuid, uuid, uuid, text, text, text, text)",
  "fail_organization_retention_deletion(uuid, uuid, uuid, text)",
  "finalize_organization_retention_deletion(uuid, uuid, uuid, text)",
  "complete_organization_retention_deletion(uuid, uuid, uuid, text)",
] as const;

export const ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES = [
  "organization_invitation_binding_events",
  "organization_membership_invitations",
  "organization_membership_lifecycle_events",
  "organization_membership_operation_receipts",
  "organization_memberships",
  "organization_profile_events",
  "organization_shared_workspace_administration_capabilities",
  "organization_user_setup_deliveries",
  "organization_user_setup_delivery_attempts",
  "organization_user_setup_intents",
  "organization_user_resource_authorities",
  "organization_user_resource_grants",
  "organization_user_retention_deletion_events",
  "organization_user_retention_deletions",
  "organization_user_retention_object_deletion_receipts",
  "organization_user_retention_object_obligations",
  "organization_user_retention_policies",
  "organization_workspace_lifecycle_events",
  "organization_workspace_operation_receipts",
  "self_service_organization_setup_receipts",
] as const;

export const ADDITIONAL_ORGANIZATION_CREATION_AUTHORITY_TABLES = [
  ...ORGANIZATION_MEMBERSHIP_LIFECYCLE_AUTHORITY_TABLES,
  "additional_organization_creation_receipts",
] as const;

const PRIVATE_SESSION_CREATE_POLICY_ROUTINE = "get_private_session_create_policy(uuid, uuid, text)";

const ORGANIZATION_PRIVATE_SESSION_SETTINGS_READ_ROUTINE =
  "get_organization_private_session_settings(uuid, text)";

const ORGANIZATION_PRIVATE_SESSION_SETTINGS_UPDATE_ROUTINE =
  "update_organization_private_session_settings(uuid, text, boolean, bigint, uuid)";

export const ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES = {
  [PRIVATE_SESSION_CREATE_POLICY_ROUTINE]: [
    "organization_memberships",
    "organization_private_session_settings",
    "session_tenancy_activations",
    "workspace_memberships",
    "workspaces",
  ],
  [ORGANIZATION_PRIVATE_SESSION_SETTINGS_READ_ROUTINE]: [
    "managed_accounts",
    "organization_memberships",
    "organization_private_session_settings",
    "session_tenancy_activations",
  ],
  [ORGANIZATION_PRIVATE_SESSION_SETTINGS_UPDATE_ROUTINE]: [
    "managed_accounts",
    "organization_memberships",
    "organization_private_session_setting_events",
    "organization_private_session_settings",
    "session_tenancy_activations",
  ],
} as const;

export const ORGANIZATION_PRIVATE_SESSION_ROUTINES = Object.keys(
  ORGANIZATION_PRIVATE_SESSION_ROUTINE_AUTHORITY_TABLES,
);

export const ORGANIZATION_PRIVATE_SESSIONS_ENABLED_ROUTINE =
  "organization_private_sessions_enabled(uuid)";

/** Operator-only audited setter for the trial-credit kill switch (migration 0521). */
export const VERIFIED_SIGNUP_TRIAL_SWITCH_SETTER_ROUTINE =
  "set_verified_signup_trial_credits_enabled(boolean, text, text)";

export const VERIFIED_SIGNUP_TRIAL_SWITCH_TABLE = "verified_signup_trial_switch_revisions";

/** Operator-only audited setter for the new-account sign-up switch (migration 0585). */
export const MANAGED_AUTH_NEW_SIGNUPS_SWITCH_SETTER_ROUTINE =
  "set_managed_auth_new_signups_enabled(boolean, text, text)";

export const MANAGED_AUTH_NEW_SIGNUPS_SWITCH_TABLE = "managed_auth_new_signups_switch_revisions";

export const PREFERENCE_KNOWLEDGE_PROPOSAL_ROUTINE =
  "preference_registry_create_knowledge_proposal_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, uuid, text, text, text, text, integer, text, jsonb, timestamp with time zone, text)";

export const PREFERENCE_KNOWLEDGE_PROPOSAL_AUTHORITY_TABLES = [
  "company_brain_preference_proposal_receipts",
  "preference_registry_events",
  "preference_registry_preferences",
  "preference_registry_revisions",
  "session_attempt_interruptions",
  "session_turn_attempts",
  "session_turns",
  "sessions",
  "workspaces",
] as const;

export const MANAGED_HUMAN_PERSONAL_WORKSPACE_AUTHORITY_TABLES = [
  "organization_memberships",
  "organization_user_retention_policies",
  "organization_user_resource_authorities",
  "organization_user_resource_grants",
] as const;

export const PERSONAL_RESOURCE_ATTEMPT_RESOLVER_ROUTINE =
  "resolve_session_attempt_personal_resources(uuid, uuid, uuid)";

export const USER_RESOURCE_LIFECYCLE_ROUTINES = [
  "list_owned_connection_accounts(uuid, uuid)",
  "accept_turn_personal_resource_attachment(uuid, uuid, uuid, uuid, text, integer, boolean, integer)",
  "list_self_user_resource_authorities(uuid, uuid, text, uuid, integer)",
  "issue_self_user_resource_grant(uuid, uuid, uuid, text, text, text, uuid, integer, boolean)",
  "revoke_self_user_resource_grant(uuid, uuid, uuid)",
  "authorize_session_attempt_personal_resource_reads(uuid, uuid, uuid)",
] as const;

export const CONNECTION_CONVERGENCE_AUDIT_CAPABILITY_ROUTINE =
  "connection_authority_convergence_audit_capability_active(uuid)";

export const CONNECTION_AUTHORITY_ROUTINES = [
  CONNECTION_CONVERGENCE_AUDIT_CAPABILITY_ROUTINE,
  "resolve_accepted_connection_use(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, uuid, text, text, text, text)",
  "inspect_organization_connection_authority_convergence(uuid, integer, uuid)",
] as const;

export const PERSONAL_GITHUB_REPOSITORY_AUTHORITY_ROUTINES = [
  "get_self_personal_github_repository_selection(uuid, uuid, text, uuid)",
  "mutate_self_personal_github_repository_selection(uuid, uuid, text, uuid, bigint, bigint, text, jsonb, boolean)",
] as const;

export const PERSONAL_GITHUB_REPOSITORY_AUTHORITY_TABLES = [
  "personal_github_repository_selection_heads",
  "personal_github_repository_selection_operations",
  "personal_github_repository_selections",
] as const;

export const SCHEDULED_PERSONAL_RESOURCE_ROUTINES = [
  "freeze_scheduled_task_personal_resources(uuid, uuid, uuid, bigint)",
  "clone_scheduled_task_personal_resource_authority(uuid, uuid, uuid, bigint, bigint)",
  "create_scheduled_agent_run_with_admission(uuid, uuid, uuid, uuid, bigint, text, text, text, timestamp with time zone, timestamp with time zone, jsonb)",
  "materialize_scheduled_task_reusable_session_from_run(uuid, uuid, uuid, uuid, uuid, bigint, text)",
  "scheduled_task_run_personal_resource_authority(uuid, uuid, uuid)",
  "scheduled_task_run_connection_authority_subject(uuid, uuid, uuid)",
  "scheduled_task_personal_resource_authority_subject(uuid, uuid, uuid, bigint)",
  "record_scheduled_task_revision_authority(uuid, uuid, uuid, bigint)",
  "clone_scheduled_task_revision_authority(uuid, uuid, uuid, bigint, bigint)",
  "scheduled_task_revision_authority_subject(uuid, uuid, uuid, bigint)",
  "scheduled_task_revision_authority_snapshot(uuid, uuid, uuid, bigint)",
  "validate_scheduled_agent_run_live_authority(uuid, uuid, uuid)",
  "scheduled_scoped_rig_version_metadata(uuid, uuid, text, uuid, uuid)",
  "scheduled_variable_set_expected_generation_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid)",
  "bind_scheduled_task_run_session(uuid, uuid, uuid, uuid)",
  "transition_scheduled_agent_run(uuid, uuid, uuid, uuid, uuid, text, text)",
] as const;

export const PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE =
  "personal_resource_delegation_capability_active(text)";

export const PERSONAL_RESOURCE_CAPABILITY_TABLE = "personal_resource_delegation_capabilities";

export const SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_PREDICATE_ROUTINE =
  "scheduled_personal_resource_capability_active(text)";

export const SCHEDULED_PERSONAL_RESOURCE_CAPABILITY_TABLE =
  "scheduled_personal_resource_capabilities";

export const VARIABLE_SET_CAPABILITY_PREDICATE_ROUTINE =
  "variable_set_authority_capability_active(text)";

export const VARIABLE_SET_CAPABILITY_TABLE = "variable_set_authority_capabilities";

export const SITE_CANCELLATION_CAPABILITY_TABLE = "site_session_cancellation_capabilities";

export const SITE_CANCELLATION_PREDICATE =
  "site_session_cancellation_capability_active(uuid, uuid, uuid, uuid)";

export const SITE_CANCELLATION_PRIVATE_ROUTINES = [
  "begin_site_session_cancellation(uuid, uuid, uuid, uuid)",
  "end_site_session_cancellation(uuid)",
] as const;

export const PERSONAL_DOCUMENT_CAPABILITY_PREDICATE_ROUTINE =
  "personal_document_authority_capability_active(text)";

export const PERSONAL_DOCUMENT_CAPABILITY_TABLE = "personal_document_authority_capabilities";

export const PERSONAL_DOCUMENT_AUTHORITY_ROUTINES = [
  "create_personal_document_authority(uuid, uuid, uuid)",
  "resolve_document_original_file(uuid, uuid, text, uuid)",
  "resolve_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid)",
] as const;

export const DOCUMENT_MIGRATION_CAPABILITY_PREDICATE_ROUTINE =
  "document_migration_capability_active(text)";

export const DOCUMENT_MIGRATION_CAPABILITY_TABLE = "document_migration_capabilities";

export const DOCUMENT_MIGRATION_AUTHORITY_ROUTINES = [
  "list_document_authority_reclassifications(uuid, uuid, text, uuid, integer, timestamp with time zone, uuid)",
  "reclassify_document_authority(jsonb)",
  "run_document_default_collection_backfill(jsonb)",
  "list_document_default_collection_backfill_runs(jsonb)",
  "get_document_default_collection_backfill_audit(jsonb)",
  "list_organization_document_authority_reclassifications(jsonb)",
] as const;

export const DOCUMENT_MIGRATION_AUDIT_INTERNAL_ROUTINES = [
  "document_migration_audit_capability_active(text)",
  "assert_document_migration_audit_authority(jsonb)",
] as const;

export const VARIABLE_SET_AUTHORITY_ROUTINES = [
  "create_scoped_variable_set(uuid, uuid, text, text, text, jsonb, boolean)",
  "list_scoped_variable_sets(uuid, uuid, uuid, text, text)",
  "count_scoped_variable_sets(uuid, uuid, text)",
  "mutate_scoped_variable_set(uuid, uuid, uuid, text, text, boolean, text, boolean, text, text, boolean)",
  "read_scoped_variable_set_secret(uuid, uuid, uuid, text, text, text, uuid, uuid, uuid, integer)",
  "materialize_scoped_variable_set_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid)",
  "materialize_scoped_variable_set_for_session(uuid, uuid, uuid, uuid)",
] as const;

export const RETIRING_FEATURE_TABLE_NAMES: ReadonlySet<string> = new Set(
  Object.values(RETIRING_FEATURE_TABLES).flat(),
);

export const RETIRING_VARIABLE_SET_ROUTINES: ReadonlySet<string> = new Set([
  ...VARIABLE_SET_AUTHORITY_ROUTINES,
  "scheduled_variable_set_expected_generation_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid)",
]);

export const RETIRING_SUBSCRIPTION_TARGET_ROUTINES: ReadonlySet<string> = new Set([
  "resolve_workspace_codex_subscription_source(uuid, uuid)",
  "capture_legacy_codex_turn_sources(uuid, uuid)",
]);

/** They go together with the tables of the first Knowledge store. Nothing calls them since 2152. */
export const RETIRING_SCOPED_KNOWLEDGE_ROUTINES: ReadonlySet<string> = new Set([
  "knowledge_entry_confirm_legacy(uuid, uuid, jsonb, jsonb)",
  "knowledge_source_sync_lock_authority(uuid, uuid, uuid)",
]);

export const VAULT_CAPABILITY_PREDICATE_ROUTINE = "vault_authority_capability_active(text)";

export const VAULT_CAPABILITY_TABLE = "vault_authority_capabilities";

/** Vault routines (0739): the application role's only way into the vault tables. */
export const VAULT_RUNTIME_ROUTINES = [
  "list_vaults_for_subject(uuid, jsonb)",
  "get_vault_for_subject(uuid, jsonb)",
  "create_vault(jsonb, jsonb)",
  "update_vault(uuid, bigint, jsonb, jsonb)",
  "delete_vault(uuid, text, boolean, jsonb)",
  "ensure_default_vault(uuid, text, jsonb)",
  "ensure_task_vault(uuid, uuid, jsonb)",
  "list_vault_items(uuid, text, text, boolean, text, integer, jsonb)",
  "get_vault_item(uuid, jsonb)",
  "upsert_vault_item(jsonb, jsonb)",
  "archive_vault_item(uuid, jsonb)",
  "restore_vault_item(uuid, jsonb)",
  "delete_vault_item_permanently(uuid, jsonb)",
  "move_vault_item(uuid, uuid, text, text, jsonb)",
  "read_vault_field_ciphertext(uuid, integer, text, jsonb, jsonb)",
  "list_vault_field_versions(uuid, jsonb)",
  "resolve_secret_reference_candidates(jsonb, jsonb)",
  "record_vault_secret_use(jsonb, jsonb, jsonb)",
  "set_session_vault_policy(uuid, jsonb, jsonb)",
  "session_secrets_view(uuid, jsonb)",
  "update_passkey_sign_count(uuid, bigint, jsonb)",
  "lease_vault_passkeys(jsonb, text, integer)",
  "release_vault_passkey_leases(text, jsonb)",
  "upsert_provider_vault_items(uuid, text, jsonb, jsonb)",
  "set_vault_sync_status(uuid, jsonb, jsonb)",
  "apply_secret_answers(uuid, uuid, jsonb, jsonb)",
  "link_provider_vault(jsonb, jsonb)",
  "provider_vault_sync_target(uuid, jsonb)",
  "provider_vault_item_ref(uuid, uuid, text, jsonb)",
  "provider_connection_home_workspace(uuid)",
] as const;

/** Vault tables (0739): FORCE row security, no application-role privileges. */
export const VAULT_TABLES = [
  "vaults",
  "vault_items",
  "vault_item_fields",
  "vault_field_versions",
  "vault_item_name_aliases",
  "vault_name_aliases",
  "vault_passkey_leases",
  // 2060_vault_item_chat_origins: items a chat created and may still erase.
  "vault_item_chat_origins",
] as const;

export const SCOPED_COMPUTE_CAPABILITY_PREDICATE_ROUTINE = "scoped_compute_capability_active(text)";

export const SCOPED_COMPUTE_CAPABILITY_TABLE = "scoped_compute_capabilities";

export const CONNECTION_TENANCY_BACKFILL_CAPABILITY_TABLE =
  "connection_tenancy_backfill_capabilities";

export const CONNECTION_TENANCY_BACKFILL_CAPABILITY_PREDICATE_ROUTINE =
  "connection_tenancy_backfill_capability_active(uuid)";

export const SCOPED_COMPUTE_AUTHORITY_ROUTINES = [
  "create_scoped_rig(uuid, uuid, text, text, text, text, jsonb, boolean)",
  "list_scoped_rigs(uuid, uuid, uuid, text, text)",
  "count_scoped_rigs(uuid, uuid, text)",
  "mutate_scoped_rig(uuid, uuid, uuid, text, text, boolean, text, boolean, boolean)",
  "finalize_scoped_enrollment(uuid, uuid, text, text, boolean, boolean, text, text, text, boolean)",
  "list_scoped_enrollments(uuid, uuid, uuid, text)",
  "get_scoped_sandbox(uuid, uuid, uuid)",
  "get_session_machine_access(uuid, uuid, uuid)",
  "authorize_scoped_sandbox_attach(uuid, uuid, uuid)",
  "materialize_scoped_rig_version_for_attempt(uuid, uuid, uuid, uuid, uuid, integer)",
  "authorize_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid)",
  "assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean)",
  "consent_session_turn_personal_machine(uuid, uuid, uuid, uuid)",
  "get_session_attempt_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, boolean, boolean)",
  "list_scoped_machine_dependent_sessions(uuid, uuid, uuid)",
  "detach_scoped_machine_dependent_sessions(uuid, uuid, uuid)",
  "preview_connected_machine_audience_change(uuid, uuid, uuid, text, text, boolean)",
  "change_connected_machine_audience(uuid, uuid, uuid, bigint, text, text, boolean)",
] as const;

export const CANONICAL_HUMAN_IDENTITY_ROUTINES = [
  "mutate_managed_sign_in_method(text, text, jsonb)",
  "mutate_managed_passkey(text, text, jsonb)",
  "assert_managed_sign_in_recovery(text, text, uuid, jsonb)",
  "replay_managed_sign_in_method(text, text, jsonb)",
  "claim_managed_sign_in_notification(uuid, text, text, integer)",
  "settle_managed_sign_in_notification(uuid, uuid, text)",
  "ensure_canonical_human_identity(text, text)",
  "validate_canonical_human_session(text, text, boolean)",
  "get_canonical_human_identity_projection(text)",
  "apply_canonical_human_identity_operation(uuid, text, bigint, text, uuid, text, text, text)",
] as const;

export const CANONICAL_HUMAN_IDENTITY_AUTHORITY_TABLES = [
  "canonical_human_identities",
  "canonical_human_identity_subjects",
  "canonical_human_login_bindings",
  "canonical_human_identity_operations",
] as const;

export const MANAGED_AUTH_SESSION_SET_ROUTINES = [
  "get_canonical_human_exact_login_binding(text, text)",
  "managed_auth_session_set_authority_state(text)",
  "managed_auth_session_set_snapshot(text, text, boolean, boolean, boolean)",
  "managed_auth_session_set_bootstrap(text, text, text, text, uuid, text, bigint, bigint)",
  "managed_auth_session_set_begin_transaction(text, text, text, uuid, text, bigint, uuid, bigint, text, text, uuid, uuid, text, timestamp with time zone)",
  "managed_auth_session_set_complete_transaction(text, text, uuid, text, bigint, bigint, uuid, text, text, text)",
  "managed_auth_session_set_mutate(text, text, uuid, text, bigint, bigint, text, uuid, uuid, uuid, text, text)",
  "managed_auth_actor_mutation_fence(text, bigint, uuid)",
  "managed_auth_actor_mutation_lease_acquire(text, bigint, uuid, integer)",
  "managed_auth_actor_mutation_lease_release(text, uuid)",
  "managed_auth_actor_mutation_lease_validate(text, bigint, uuid)",
  "managed_auth_adopted_session_snapshot(text)",
  "managed_auth_isolated_session_reap(integer)",
  "managed_auth_expired_session_set_reap(integer)",
  "managed_auth_session_set_operation_receipt(text, uuid, text, text)",
] as const;

export const MANAGED_AUTH_SESSION_SET_AUTHORITY_TABLES = [
  "managed_auth_actor_mutation_leases",
  "managed_auth_browser_installations",
  "managed_auth_session_sets",
  "managed_auth_login_slots",
  "managed_auth_login_return_intents",
  "managed_auth_login_transaction_rate_limits",
  "managed_auth_login_transactions",
  "managed_auth_session_set_operations",
] as const;

export const ORGANIZATION_RECOVERY_ROUTINES = [
  "get_organization_recovery_overview(uuid, text, jsonb, text, text)",
  "organization_recovery_command(jsonb)",
] as const;

export const ORGANIZATION_RECOVERY_AUTHORITY_TABLES = [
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

export const SESSION_PRIVATE_ACTOR_VISIBLE_ROUTINE =
  "session_private_actor_visible(uuid, uuid, uuid, text)";

export const SESSION_PRIVATE_ACTOR_VISIBLE_KEYS_ROUTINE = "session_private_actor_visible_keys()";

export const SESSION_REFERENCE_VISIBLE_ROUTINE = "session_reference_visible(uuid, uuid, uuid)";

export const TASK_NOTE_CAPABILITY_ROUTINES = [
  "create_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, integer)",
  "archive_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, integer, text)",
  "list_task_notes_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, boolean, integer)",
  "replace_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, integer, text, text, integer, text)",
  "resolve_task_note_knowledge_promotion_source(uuid, uuid, uuid, uuid, uuid, integer, uuid, integer, text, text, text)",
] as const;

export const WORK_CLAIM_CAPABILITY_ROUTINES = [
  "upsert_session_work_claim_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, integer, text, text, text, text, text, text, text)",
  "release_session_work_claim_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, integer, text)",
] as const;

export const COMPANY_BRAIN_CONTEXT_SELECTION_ROUTINE =
  "company_brain_context_get_or_create_selection(uuid, uuid, uuid, uuid, uuid, integer)";

export const COMPANY_BRAIN_CONTEXT_INSPECTION_ROUTINE =
  "company_brain_inspect_context_receipts(uuid, uuid, text, uuid, timestamp with time zone, uuid, integer)";

export const GOVERNED_LEARNING_EVALUATION_ROUTINE =
  "evaluate_governed_learning_proposal(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, uuid)";

export const GOVERNED_LEARNING_ACTIVATION_ROUTINES = [
  "undo_governed_learning_activation(uuid, uuid, uuid, uuid)",
] as const;

export const GOVERNED_LEARNING_INSPECTION_ROUTINES = [
  "inspect_governed_learning_decisions(uuid, uuid, text, integer)",
  "inspect_governed_learning_activations(uuid, uuid, text, integer)",
  "inspect_governed_learning_activation_undos(uuid, uuid, text, integer)",
] as const;

export const GOVERNED_LEARNING_INSPECTION_AUTHORITY_TABLES = [
  "governed_learning_decision_receipts",
  "governed_learning_activation_receipts",
  "governed_learning_activation_undo_receipts",
  "sessions",
] as const;

export const COMPANY_PROFILE_AGENT_ADMIN_ROUTINES = [
  "propose_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, text)",
  "propose_company_profile_for_attempt_v2(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, text, text, text)",
  "confirm_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid)",
  "get_company_profile_agent_policy(uuid, uuid, text)",
  "update_company_profile_agent_policy(uuid, uuid, text, text, bigint, uuid)",
] as const;

export const COMPANY_PROFILE_AGENT_ADMIN_AUTHORITY_TABLES = [
  "company_profile_activation_events",
  "company_profile_agent_automatic_activation_receipts",
  "company_profile_agent_confirmation_receipts",
  "company_profile_agent_proposal_receipts",
  "company_profile_heads",
  "company_profile_revisions",
  "managed_accounts",
  "organization_company_profile_agent_policies",
  "organization_company_profile_agent_policy_events",
  "organization_memberships",
  "session_human_input_requests",
  "session_turn_attempts",
  "session_turns",
  "sessions",
  "workspaces",
] as const;

export const GOVERNED_LEARNING_EVALUATION_AUTHORITY_TABLES = [
  "document_chunks",
  "documents",
  "governed_learning_decision_receipts",
  "knowledge_change_proposals",
  "knowledge_claim_evidence",
  "knowledge_claim_relations",
  "knowledge_claim_reviews",
  "knowledge_claims",
  "knowledge_document_versions",
  "knowledge_providers",
  "knowledge_source_acl_versions",
  "knowledge_source_objects",
  "knowledge_sources",
  "session_attempt_interruptions",
  "session_turn_attempts",
  "session_turns",
  "sessions",
  "task_notes",
  "workspace_learning_policy_snapshots",
  "workspaces",
] as const;

export const GOVERNED_LEARNING_ACTIVATION_AUTHORITY_TABLES = [
  "document_chunks",
  "documents",
  "governed_learning_decision_receipts",
  "session_attempt_interruptions",
  "session_turn_attempts",
  "session_turns",
  "sessions",
  "task_notes",
  "workspace_learning_policy_snapshots",
  "workspaces",
  "company_brain_preference_proposal_receipts",
  "governed_learning_activation_receipts",
  "governed_learning_activation_undo_receipts",
  "preference_registry_events",
  "preference_registry_preferences",
  "preference_registry_revisions",
  "remember_knowledge_confirmation_receipts",
  "remember_knowledge_memory_materializations",
  "session_human_input_requests",
  "workspace_instruction_policy_activation_events",
  "workspace_instruction_policy_deactivation_events",
  "workspace_instruction_policy_heads",
  "workspace_instruction_policy_onboarding_proposals",
  "workspace_instruction_policy_revisions",
  "workspace_learning_policy_heads",
  "workspace_learning_policy_revisions",
] as const;

export const TRANSITION_SESSION_VISIBILITY_ROUTINE =
  "transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer)";

/** Migration 0768: owner-only read of what a private change would still refuse. */
export const SESSION_VISIBILITY_CHANGE_BLOCKER_ROUTINE =
  "session_visibility_change_blocker(uuid, uuid, uuid)";

/** Migration 0769: owner-only counts of other people's access a private change drops. */
export const SESSION_VISIBILITY_FOREIGN_AUTHORITY_ITEMS_ROUTINE =
  "session_visibility_foreign_authority_items(uuid, uuid, uuid)";

export const LEGACY_FORK_SESSION_CONTENT_ROUTINE =
  "fork_session_content(uuid, uuid, uuid, text, uuid, text, text, text, integer)";

export const FORK_SESSION_CONTENT_ROUTINE =
  "fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer)";

export const MESSAGE_FORK_SESSION_CONTENT_ROUTINE =
  "fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid)";

export const REPLAY_APPLIED_SESSION_FORK_ROUTINE =
  "replay_applied_session_fork(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer)";

export const SESSION_TENANCY_ACTIVATED_ROUTINE = "session_tenancy_product_activated(uuid, integer)";

export const SESSION_TENANCY_ANY_ACTIVATION_ROUTINE = "session_tenancy_any_product_activation()";

export const SESSION_TENANCY_QUIESCENCE_ROUTINE =
  "assert_session_tenancy_quiescent(uuid, uuid, uuid, boolean)";

export const TENANCY_BACKFILL_ACTIVATION_EVIDENCE_ROUTINE =
  "check_tenancy_backfill_activation_evidence(uuid)";

export const GREENFIELD_SESSION_TENANCY_ACTIVATION_ROUTINE =
  "activate_greenfield_session_tenancy_from_setup(text)";

export const ADDITIONAL_ORGANIZATION_SESSION_TENANCY_ACTIVATION_ROUTINE =
  "activate_session_tenancy_from_additional_organization(uuid)";

export const SESSION_VISIBILITY_LIFECYCLE_CAPABILITY_ROUTINE =
  "session_visibility_lifecycle_capability_held()";

export const PRIVATE_SESSION_CREATE_CAPABILITY_ROUTINES = [
  "open_private_session_create_capability(uuid, uuid, uuid, text)",
  "open_private_child_session_create_capability(uuid, uuid, uuid, uuid, uuid, uuid, integer)",
  "close_private_session_create_capability(uuid)",
] as const;

export const SESSION_AUTHORITY_ROUTINES = new Set<string>([
  "create_agent_child_session(uuid, uuid, uuid, uuid, uuid, integer, jsonb)",
  "lock_live_native_original_origin_v2(jsonb)",
  "modal_native_origin_member_read_active(uuid, text)",
  LEGACY_FORK_SESSION_CONTENT_ROUTINE,
  FORK_SESSION_CONTENT_ROUTINE,
  MESSAGE_FORK_SESSION_CONTENT_ROUTINE,
  REPLAY_APPLIED_SESSION_FORK_ROUTINE,
  SESSION_TENANCY_ACTIVATED_ROUTINE,
  SESSION_TENANCY_ANY_ACTIVATION_ROUTINE,
  SESSION_TENANCY_QUIESCENCE_ROUTINE,
  PERSONAL_RESOURCE_ATTEMPT_RESOLVER_ROUTINE,
  ...USER_RESOURCE_LIFECYCLE_ROUTINES,
  ...CONNECTION_AUTHORITY_ROUTINES,
  ...SCHEDULED_PERSONAL_RESOURCE_ROUTINES,
  SESSION_PRIVATE_ACTOR_VISIBLE_ROUTINE,
  SESSION_PRIVATE_ACTOR_VISIBLE_KEYS_ROUTINE,
  SESSION_REFERENCE_VISIBLE_ROUTINE,
  SESSION_VISIBILITY_LIFECYCLE_CAPABILITY_ROUTINE,
  ...PRIVATE_SESSION_CREATE_CAPABILITY_ROUTINES,
  TRANSITION_SESSION_VISIBILITY_ROUTINE,
  SESSION_VISIBILITY_CHANGE_BLOCKER_ROUTINE,
  SESSION_VISIBILITY_FOREIGN_AUTHORITY_ITEMS_ROUTINE,
  ...TASK_NOTE_CAPABILITY_ROUTINES,
  ...WORK_CLAIM_CAPABILITY_ROUTINES,
  COMPANY_BRAIN_CONTEXT_SELECTION_ROUTINE,
  COMPANY_BRAIN_CONTEXT_INSPECTION_ROUTINE,
]);
