export const UNIFIED_KNOWLEDGE_ROUTINES = [
  "knowledge_index_claim(text, integer, integer)",
  "knowledge_index_work(uuid, uuid, uuid, jsonb)",
  "knowledge_index_billing_policy(uuid, uuid, uuid, text, timestamp with time zone, bigint)",
  "knowledge_index_wait_for_funding(uuid, uuid, uuid)",
  "knowledge_index_paid_publication_guard(uuid, uuid, uuid)",
  "knowledge_visible_index_status(uuid, uuid, jsonb, jsonb, text)",
  "knowledge_entry_apply(uuid, uuid, jsonb, jsonb)",
  "knowledge_entry_confirm_legacy(uuid, uuid, jsonb, jsonb)",
  "agent_instruction_apply(uuid, uuid, jsonb, jsonb)",
  "knowledge_entry_read(uuid, uuid, jsonb, jsonb)",
  "knowledge_entry_prepare_file(uuid, uuid, jsonb, jsonb)",
  "knowledge_document_prepare(uuid, uuid, uuid, jsonb)",
  "agent_learning_manage(uuid, uuid, jsonb, jsonb)",
] as const;

export const UNIFIED_KNOWLEDGE_ROUTINE_SET = new Set<string>(UNIFIED_KNOWLEDGE_ROUTINES);

export const UNIFIED_KNOWLEDGE_AUTHORITY_TABLES = [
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
  "workspaces",
  "sessions",
  "session_turns",
  "session_turn_attempts",
  "files",
  "documents",
] as const;

/** Per-task usage limits: the only runtime entry points. */
export const SESSION_USAGE_LIMIT_CAPABILITY_PREDICATE_ROUTINE =
  "session_usage_limit_capability_active(uuid, uuid)";

export const SESSION_USAGE_LIMIT_RUNTIME_ROUTINES = [
  "maintain_session_usage_limits(integer, integer)",
  "session_usage_limit_command(jsonb)",
  SESSION_USAGE_LIMIT_CAPABILITY_PREDICATE_ROUTINE,
] as const;

export const SESSION_USAGE_LIMIT_STATE_ROUTINE = "session_usage_limit_state(jsonb, boolean)";

/** Pure amount rules shared by the event trigger and the legacy import. */
export const SESSION_USAGE_LIMIT_AMOUNT_ROUTINES = [
  "session_usage_limit_meter_amount(numeric, text, numeric, numeric)",
  "session_usage_limit_event_amount(jsonb)",
] as const;

/** Owner-internal helpers; never runtime-callable. */
export const SESSION_USAGE_LIMIT_INTERNAL_ROUTINES = [
  SESSION_USAGE_LIMIT_STATE_ROUTINE,
  "session_usage_limit_apply_receipt(uuid, uuid, uuid, text, uuid, uuid, bigint, text, text, text)",
  "session_usage_limit_import_page(uuid, uuid, uuid, integer)",
  "session_usage_limit_import_step(uuid, uuid, uuid, integer)",
  ...SESSION_USAGE_LIMIT_AMOUNT_ROUTINES,
  "seed_session_usage_limit_root()",
  "meter_session_usage_limit_event()",
] as const;

export const SUBSCRIPTION_PLAN_RUNTIME_ROUTINES = [
  "free_plan_credit_eligible(uuid)",
  "organization_plan_seats_used(uuid)",
  "upsert_organization_plan(uuid, text, text, text, timestamp with time zone, timestamp with time zone, boolean)",
  "expire_plan_credit_period(uuid, uuid, boolean)",
  "grant_plan_credit_period(uuid, text, timestamp with time zone, timestamp with time zone, text)",
  "replace_plan_credit_period(uuid, text, timestamp with time zone, timestamp with time zone, text)",
  "read_organization_plan_balance(uuid, timestamp with time zone)",
  "expire_ended_plan_credit_periods(uuid)",
  "begin_plan_credit_settlement(uuid)",
] as const;

export const BILLING_SUBSCRIPTION_OPERATION_ROUTINES = [
  "begin_billing_subscription_operation(uuid, uuid, text, jsonb, jsonb)",
  "complete_billing_subscription_operation(uuid, uuid, jsonb)",
] as const;
