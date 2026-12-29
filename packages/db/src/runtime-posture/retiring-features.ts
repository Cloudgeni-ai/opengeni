/**
 * Release N of removed-feature retirement: these relations are no longer read
 * by their application features. Keep their exact ACL/RLS contracts while
 * present, but allow release N+1 to drop them. This inventory is deliberately
 * explicit; a prefix match must never make a new, live table optional.
 */
export const RETIRING_FEATURE_TABLES = {
  automations: [
    "automation_run_event_links",
    "automation_runs",
    "automation_sources",
    "automation_trigger_events",
    "automation_trigger_revisions",
    "automation_triggers",
    "automation_webhook_endpoints",
  ],
  prReview: [
    "pr_review_app_registrations",
    "pr_review_managed_github_authority_nonces",
    "pr_review_managed_github_routes",
    "pr_review_repository_bindings",
  ],
  transcriptionRecordings: [
    "transcription_recording_chunks",
    "transcription_recording_objects",
    "transcription_recording_segments",
    "transcription_recordings",
  ],
  subscription: [
    "claude_capacity_waiters",
    "claude_credential_leases",
    "claude_rotation_settings",
    "claude_session_account_pins",
    "claude_subscription_account_usage",
    "claude_subscription_credentials",
    "codex_capacity_waiters",
    "codex_apps_settings",
    "codex_credential_leases",
    "codex_rotation_settings",
    "codex_subscription_credentials",
    "codex_turn_source_bindings",
    "organization_codex_rotation_settings",
    "subscription_provider_cutovers",
    "workspace_codex_subscription_preferences",
    "xai_capacity_waiters",
    "xai_credential_leases",
    "xai_rotation_settings",
    "xai_session_account_pins",
    "xai_subscription_credentials",
  ],
  variableSets: [
    "session_variable_set_attachments",
    "workspace_variable_set_variables",
    "workspace_variable_sets",
  ],
  // Migration 2011's GitHub webhook reconciler state (attempt ids rounded
  // past 2^53). 2023's github_webhook_redelivery_states replaced it, and no
  // release since reads or writes it. Drop it only once a production release
  // contains this entry and the readiness baseline pin points at it.
  githubWebhookDeliveryStates: ["github_webhook_delivery_states"],
  // The first Knowledge store. Since 2152 no worker and no routine that stays
  // reads or writes these tables. Drop them, together with the routines in
  // RETIRING_SCOPED_KNOWLEDGE_ROUTINES, only once a production release contains
  // this entry and the readiness baseline pin points at it.
  scopedKnowledge: [
    "knowledge_change_proposals",
    "knowledge_claim_evidence",
    "knowledge_claim_relations",
    "knowledge_claim_reviews",
    "knowledge_claims",
    "knowledge_document_versions",
    "knowledge_entities",
    "knowledge_entity_aliases",
    "knowledge_facts",
    "knowledge_lifecycle_events",
    "knowledge_operation_receipts",
    "knowledge_providers",
    "knowledge_source_acl_versions",
    "knowledge_source_objects",
    "knowledge_sources",
    "knowledge_sync_runs",
  ],
} as const;
