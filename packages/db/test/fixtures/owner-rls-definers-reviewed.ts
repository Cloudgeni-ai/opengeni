// Reviewed SECURITY DEFINER routines that name row-secured tables without
// opening a capability, and why each is safe under an owner without BYPASSRLS
// (see owner-rls-definer-guard-postgres.test.ts). Add a routine here only with
// the reason its callers always run it in the tenant's own scope; a routine that
// reads every tenant's rows must open a maintenance claim instead (owner_rls_maintenance_definers).

const SCOPE =
  "Reads its tenant from the caller's opengeni.* settings, which also admit the owner to that tenant's rows.";
const TENANT =
  "Takes its tenant as arguments, and its callers run it in that tenant's scope (opengeni.* settings).";
const CALLER_SCOPE =
  "Its callers run it in their own tenant's scope (opengeni.* settings) and it reads only that tenant's rows.";
const TENANT_WRITE =
  "Runs from a trigger or routine on the tenant's own write, inside that tenant's scope.";
const INNER =
  "Runs inside the maintenance claim its outer routine opens.";
const UNUSED =
  "Superseded overload with no caller; open a maintenance claim before giving it one.";
const OWN_POLICY =
  "Its table admits the owner through its own sweep policy (slack_agent_update_settings_sweep_inventory).";
const PROJECTION_TRIGGER =
  "Names editable_artifact_replica_leases only as the trigger's own table (TG_TABLE_NAME); every table it reads admits the owner outright (editable_artifact*_owner_read).";

const POLICY_HELPER =
  "A policy check: the policies and routines that call it evaluate it in their caller's own tenant scope, over that tenant's rows.";
const INNER_CAPABILITY =
  "Runs only from routines that open the usage allowance or usage limit capability its tables' policies test.";
const DYNAMIC_NAMED =
  "Its dynamic SQL only schema-qualifies tables it names in its source, none of them hidden from the owner.";

export const OWNER_RLS_DEFINERS_REVIEWED: Readonly<Record<string, string>> = {
  "<data>.activate_governed_learning_decision(uuid,uuid,uuid,uuid)": SCOPE,
  "<data>.activate_human_confirmed_learning_decision(uuid,uuid,uuid,uuid,uuid)": SCOPE,
  "<data>.agent_instruction_apply(uuid,uuid,jsonb,jsonb)": TENANT,
  "<data>.agent_instruction_apply_0462_unsafe(uuid,uuid,jsonb,jsonb)": SCOPE,
  "<data>.agent_learning_manage(uuid,uuid,jsonb,jsonb)": TENANT,
  "<data>.assert_scoped_variable_set_attempt(uuid,uuid,uuid,uuid,uuid,integer)": SCOPE,
  "<data>.assert_scoped_variable_set_materialization_attempt(uuid,uuid,uuid,uuid,uuid,integer)": SCOPE,
  "<data>.authorize_session_attempt_personal_resource_reads(uuid,uuid,uuid)": SCOPE,
  "<data>.begin_billing_subscription_operation(uuid,uuid,text,jsonb,jsonb)": TENANT,
  "<data>.begin_plan_credit_settlement(uuid)": TENANT,
  "<data>.bind_scheduled_task_run_connection_authorities(uuid,uuid,uuid,uuid)": SCOPE,
  "<data>.bind_session_site_audience()": TENANT_WRITE,
  "<data>.capture_usage_allowance_period_at(uuid,uuid,jsonb,timestamp with time zone,timestamp with time zone,bigint)":
    INNER_CAPABILITY,
  "<data>.clone_scheduled_task_revision_authority(uuid,uuid,uuid,bigint,bigint)": SCOPE,
  "<data>.company_brain_inspect_context_receipts(uuid,uuid,text,uuid,timestamp with time zone,uuid,integer)": TENANT,
  "<data>.company_profile_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)": SCOPE,
  "<data>.complete_billing_subscription_operation(uuid,uuid,jsonb)": TENANT,
  "<data>.confirm_remember_knowledge_claim(uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid)": SCOPE,
  "<data>.connected_machine_audience_workspaces(uuid,uuid,uuid)": TENANT,
  "<data>.create_scheduled_agent_run_with_admission(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamp with time zone,timestamp with time zone,jsonb)": SCOPE,
  "<data>.emit_usage_allowance_notifications(uuid,uuid,jsonb,text,timestamp with time zone,text)": INNER_CAPABILITY,
  "<data>.evaluate_governed_learning_proposal(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,uuid)": SCOPE,
  "<data>.expire_ended_plan_credit_periods(uuid)": TENANT,
  "<data>.expire_plan_credit_period(uuid,uuid,boolean)": TENANT,
  "<data>.fence_child_session_authority()": TENANT_WRITE,
  "<data>.fence_scheduled_agent_run_delete()": TENANT_WRITE,
  "<data>.fence_scheduled_occurrence_evidence_delete()": TENANT_WRITE,
  "<data>.fence_scheduled_task_run_connection_session_identity()": TENANT_WRITE,
  "<data>.fence_terminal_scheduled_occurrence_delivery()": TENANT_WRITE,
  "<data>.free_plan_credit_eligible(uuid)": TENANT,
  "<data>.get_self_personal_github_repository_selection(uuid,uuid,text,uuid)": SCOPE,
  "<data>.governed_learning_apply_instruction_policy(text,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text)": TENANT,
  "<data>.grant_plan_credit_period(uuid,text,timestamp with time zone,timestamp with time zone,text)": TENANT,
  "<data>.guard_company_brain_context_selection_receipt()": TENANT_WRITE,
  "<data>.guard_company_brain_turn_context_snapshot()": TENANT_WRITE,
  "<data>.guard_private_session_visibility_transition()": TENANT_WRITE,
  "<data>.guard_session_work_claim_mutation()": TENANT_WRITE,
  "<data>.guard_session_work_claim_revision_mutation()": TENANT_WRITE,
  "<data>.guard_task_note_event_mutation()": TENANT_WRITE,
  "<data>.guard_task_note_mutation()": TENANT_WRITE,
  "<data>.inspect_governed_learning_activation_undos(uuid,uuid,text,integer)": SCOPE,
  "<data>.inspect_governed_learning_activations(uuid,uuid,text,integer)": SCOPE,
  "<data>.inspect_governed_learning_decisions(uuid,uuid,text,integer)": SCOPE,
  "<data>.issue_self_user_resource_grant(uuid,uuid,uuid,text,text,text,uuid,boolean)": SCOPE,
  "<data>.knowledge_collection_activity_rebuild(uuid)": TENANT,
  "<data>.knowledge_entry_apply(uuid,uuid,jsonb,jsonb)": TENANT,
  "<data>.knowledge_entry_prepare_file(uuid,uuid,jsonb,jsonb)": TENANT,
  "<data>.knowledge_entry_read(uuid,uuid,jsonb,jsonb)": SCOPE,
  "<data>.knowledge_index_work(uuid,uuid,uuid,jsonb)": TENANT,
  "<data>.knowledge_source_sync_lock_authority(uuid,uuid,uuid)": TENANT,
  "<data>.list_document_authority_reclassifications(uuid,uuid,text,uuid,integer,timestamp with time zone,uuid)": SCOPE,
  "<data>.list_self_user_resource_authorities(uuid)": SCOPE,
  "<data>.live_session_turn_machine_consent(uuid)": CALLER_SCOPE,
  "<data>.mutate_self_personal_github_repository_selection(uuid,uuid,text,uuid,bigint,bigint,text,jsonb,boolean)": SCOPE,
  "<data>.organization_private_sessions_enabled(uuid)": SCOPE,
  "<data>.organization_recovery_lock_policy_evidence(uuid,uuid)": CALLER_SCOPE,
  "<data>.organization_usage_policy_capability_active(text)": POLICY_HELPER,
  "<data>.organization_workspace_command(jsonb)": CALLER_SCOPE,
  "<data>.personal_machine_grant_covers_descendant(uuid,uuid,uuid,uuid)": CALLER_SCOPE,
  "<data>.personal_machine_turn_consent_covers_descendant(uuid,uuid,uuid)": CALLER_SCOPE,
  "<data>.preference_registry_activation_authority(uuid,uuid[])": TENANT,
  "<data>.preference_registry_lock_heads(uuid[])": SCOPE,
  "<data>.prepare_organization_user_setup_delivery_v2(jsonb)": CALLER_SCOPE,
  "<data>.private_session_cancels_foreign_update()": TENANT_WRITE,
  "<data>.read_organization_plan_balance(uuid,timestamp with time zone)": TENANT,
  "<data>.reject_task_note_replacement_receipt_mutation()": TENANT_WRITE,
  "<data>.replace_plan_credit_period(uuid,text,timestamp with time zone,timestamp with time zone,text)": TENANT,
  "<data>.replace_task_note_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,integer,text,text,integer,text)": TENANT,
  "<data>.resolve_connection_use_authority_legacy_0256(uuid,uuid,uuid,jsonb)": SCOPE,
  "<data>.revoke_self_user_resource_grant(uuid,uuid)": SCOPE,
  "<data>.scheduled_task_revision_authority_snapshot(uuid,uuid,uuid,bigint)": SCOPE,
  "<data>.scheduled_task_revision_authority_subject(uuid,uuid,uuid,bigint)": SCOPE,
  "<data>.scheduled_task_run_connection_authority_subject(uuid,uuid,uuid)": SCOPE,
  "<data>.scoped_compute_actor_membership(uuid,uuid)": SCOPE,
  "<data>.scoped_knowledge_guard_acl_insert()": TENANT_WRITE,
  "<data>.scoped_knowledge_guard_sync_insert()": TENANT_WRITE,
  "<data>.scoped_knowledge_guard_version_insert()": TENANT_WRITE,
  "<data>.scoped_rig_json(uuid)": CALLER_SCOPE,
  "<data>.scoped_variable_set_actor_membership(uuid,uuid)": SCOPE,
  "<data>.session_usage_limit_apply_receipt(uuid,uuid,uuid,text,uuid,uuid,bigint,text,text,text)": INNER_CAPABILITY,
  "<data>.session_usage_limit_import_page(uuid,uuid,uuid,integer)": TENANT,
  "<data>.session_usage_limit_import_step(uuid,uuid,uuid,integer)": INNER_CAPABILITY,
  "<data>.session_visibility_change_blocker(uuid,uuid,uuid)": TENANT,
  "<data>.session_visibility_foreign_authority_items(uuid,uuid,uuid)": TENANT,
  "<data>.strip_private_session_list_snapshots()": TENANT_WRITE,
  "<data>.undo_governed_learning_activation(uuid,uuid,uuid,uuid)": SCOPE,
  "<data>.upsert_organization_plan(uuid,text,text,text,timestamp with time zone,timestamp with time zone,boolean)": TENANT,
  "<data>.upsert_organization_shared_workspace_member(uuid,uuid,text,uuid,text,text,jsonb,boolean)": TENANT,
  "<data>.usage_allowance_boundary_between(uuid,timestamp with time zone,timestamp with time zone)":
    INNER_CAPABILITY,
  "<data>.usage_allowance_effective_period(uuid,jsonb,timestamp with time zone)": INNER_CAPABILITY,
  "<data>.usage_allowance_members(uuid,uuid)": TENANT,
  "<data>.usage_allowance_read(jsonb,uuid,uuid)": INNER_CAPABILITY,
  "<data>.validate_scheduled_occurrence_accepted_execution()": TENANT_WRITE,
  "<data>.workspace_instruction_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)": SCOPE,
  "<data>.workspace_learning_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)": SCOPE,
  "opengeni_private.accept_session_file_attachments(uuid,uuid,uuid,uuid,text,uuid[])": SCOPE,
  "opengeni_private.advance_editable_artifact_authorization_revision(uuid,uuid,text,bigint,bigint,name)": DYNAMIC_NAMED,
  "opengeni_private.advance_editable_artifact_scope_authorization_revision(uuid,uuid,bigint,bigint,name)": DYNAMIC_NAMED,
  "opengeni_private.advance_session_execution_context()": TENANT_WRITE,
  "opengeni_private.append_subscription_usage_reading(uuid,uuid,text,jsonb)": SCOPE,
  "opengeni_private.arm_usage_allowances_for_membership()": TENANT_WRITE,
  "opengeni_private.bind_connection_authority()": TENANT_WRITE,
  "opengeni_private.capture_scheduled_turn_connection_authorities()": TENANT_WRITE,
  "opengeni_private.claim_connected_machine_background_commands(uuid,integer,bigint)": UNUSED,
  "opengeni_private.claim_editable_artifact_conversions(text,integer,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.claim_editable_artifact_live_outbox(text,integer,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.claim_editable_artifact_materializations(text,integer,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.claim_session_system_update_outbox(integer)": UNUSED,
  "opengeni_private.cleanup_expired_editable_artifact_live_tickets(integer,name)": DYNAMIC_NAMED,
  "opengeni_private.collect_session_content_garbage_v1(uuid,uuid,integer)": TENANT,
  "opengeni_private.compact_session_content_row(text,uuid,uuid,jsonb,jsonb)": TENANT,
  "opengeni_private.consume_editable_artifact_live_ticket(text,name)": DYNAMIC_NAMED,
  "opengeni_private.copy_subscription_authority_compat(text,text,uuid,uuid,bigint)": SCOPE,
  "opengeni_private.dead_letter_editable_artifact_live_outbox(text,text,integer,text,name)": DYNAMIC_NAMED,
  "opengeni_private.deliver_app_notification_v1(uuid)": TENANT_WRITE,
  "opengeni_private.discard_refused_session_create_v1(uuid,uuid)": TENANT,
  "opengeni_private.enqueue_host_session_event_export()": TENANT_WRITE,
  "opengeni_private.enqueue_host_usage_event_export()": TENANT_WRITE,
  "opengeni_private.enqueue_native_push_for_session_event_v1()": TENANT_WRITE,
  "opengeni_private.enqueue_native_push_v2(uuid,text,text,text,text,text,jsonb)": TENANT_WRITE,
  "opengeni_private.enqueue_native_push_v3(uuid,text,text,text,text,text,jsonb,text,boolean)": TENANT_WRITE,
  "opengeni_private.enqueue_session_archive_object_deletion()":
    "Names its tables only as the trigger's own table (TG_TABLE_NAME). It reads the row it is given and writes only the deletion queue, which has no row security.",
  "opengeni_private.ensure_editable_artifact_scope_authorization_head(uuid,uuid,name)": DYNAMIC_NAMED,
  "opengeni_private.expire_refunded_plan_credit()": TENANT_WRITE,
  "opengeni_private.external_workspace_service_permissions(uuid,text)": TENANT,
  "opengeni_private.fail_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,name)": DYNAMIC_NAMED,
  "opengeni_private.fence_inbox_execution_context()": TENANT_WRITE,
  "opengeni_private.fence_mcp_account_bindings()": TENANT_WRITE,
  "opengeni_private.fence_session_execution_context()": TENANT_WRITE,
  "opengeni_private.guard_scheduled_admission_diagnostic()": TENANT_WRITE,
  "opengeni_private.guard_scheduled_admission_refusal()": TENANT_WRITE,
  "opengeni_private.guard_scheduled_run_owner()": TENANT_WRITE,
  "opengeni_private.guard_subscription_designation_disconnect()": TENANT_WRITE,
  "opengeni_private.guard_subscription_disconnect_admission()": TENANT_WRITE,
  "opengeni_private.guard_subscription_operation_lease_reference()": TENANT_WRITE,
  "opengeni_private.hold_deleted_site_hostname()": TENANT_WRITE,
  "opengeni_private.host_export_session_root(uuid,uuid)": TENANT,
  "opengeni_private.list_artifact_pins(uuid,uuid)": SCOPE,
  "opengeni_private.list_due_slack_agent_update_installations_v1(integer)": OWN_POLICY,
  "opengeni_private.list_sandbox_file_publications(uuid,uuid,jsonb)": SCOPE,
  "opengeni_private.list_sandbox_file_publications_pinned(uuid,uuid,jsonb)": SCOPE,
  "opengeni_private.lock_nested_agent_workspace_policy_update()": TENANT_WRITE,
  "opengeni_private.maintenance_claim_site_auth_inner(bigint,integer)": INNER,
  "opengeni_private.maintenance_claim_snapshots_inner(integer)": INNER,
  "opengeni_private.maintenance_claim_titles_inner(integer)": INNER,
  "opengeni_private.maintenance_claim_updates_inner(integer)": INNER,
  "opengeni_private.maintenance_claim_wakes_inner(integer)": INNER,
  "opengeni_private.maintenance_inventory_draining_inner()": INNER,
  "opengeni_private.maintenance_inventory_retained_inner()": INNER,
  "opengeni_private.maintenance_schedule_cleanup_claim_inner(uuid,integer,integer)": INNER,
  "opengeni_private.maintenance_schedule_cleanup_connector_inner(uuid,uuid)": INNER,
  "opengeni_private.maintenance_schedule_cleanup_settle_inner(uuid,uuid,text)": INNER,
  "opengeni_private.maintenance_workspace_commands_prepare_inner(uuid,uuid)": INNER,
  "opengeni_private.maintenance_workspace_commands_prune_inner(uuid,uuid)": INNER,
  "opengeni_private.make_room_for_retained_screenshot(uuid,uuid,bigint)": TENANT,
  "opengeni_private.mark_editable_artifact_live_outbox_published(text,text,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.mark_session_turn_deltas_folded(uuid,uuid,integer,integer)": TENANT,
  "opengeni_private.prepare_scheduled_slack_bot_message(uuid,uuid,uuid,uuid,uuid,integer,text,text,text)": TENANT,
  "opengeni_private.project_inbox_for_session_event_v1()": TENANT_WRITE,
  "opengeni_private.put_editable_artifact_live_ticket(text,uuid,uuid,text,text,text,text,text,text,text,text,integer,text,boolean,integer,timestamp with time zone,timestamp with time zone,name)": DYNAMIC_NAMED,
  "opengeni_private.read_archived_session_import_batch(uuid,uuid,uuid,text,text,text)": TENANT,
  "opengeni_private.read_fork_session_runtime(uuid,uuid,uuid,uuid,text,text)": TENANT,
  "opengeni_private.read_organization_slack_bot_access(uuid,uuid,uuid)": TENANT,
  "opengeni_private.read_organization_slack_bot_message(uuid,uuid,uuid,uuid)": TENANT,
  "opengeni_private.read_scheduled_slack_bot_message(uuid,uuid,uuid,uuid)": TENANT,
  "opengeni_private.read_slack_bot_workspace_access(uuid,uuid,uuid)": TENANT,
  "opengeni_private.read_subscription_codex_apps_credential(uuid,uuid,uuid)": TENANT,
  "opengeni_private.read_subscription_core_connection_credential(text,uuid,uuid,uuid,uuid,uuid,text,bigint)": TENANT,
  "opengeni_private.read_subscription_usage_history(uuid,uuid,text,text,uuid[])": SCOPE,
  "opengeni_private.record_organization_signup_use_case(uuid,text,text)": TENANT,
  "opengeni_private.record_sandbox_file_publication(uuid,uuid,uuid,uuid)": SCOPE,
  "opengeni_private.record_sandbox_recovery_operator_event(uuid,text)": SCOPE,
  "opengeni_private.reject_memory_slack_immutable_mutation()": TENANT_WRITE,
  "opengeni_private.release_editable_artifact_live_outbox(text,text,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.renew_editable_artifact_live_outbox(text,text,integer,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.renew_editable_artifact_materialization(uuid,uuid,text,text,text,integer,integer,name)": DYNAMIC_NAMED,
  "opengeni_private.retry_editable_artifact_live_outbox(text,text,integer,integer,text,name)": DYNAMIC_NAMED,
  "opengeni_private.session_create_idempotency_guard_insert()": TENANT_WRITE,
  "opengeni_private.session_delta_fold_candidates(bigint,integer)": UNUSED,
  "opengeni_private.session_depth_policy_defaults()": TENANT_WRITE,
  "opengeni_private.session_hands_back_v1(uuid,uuid)": TENANT_WRITE,
  "opengeni_private.session_replies_muted_v1(uuid)": TENANT_WRITE,
  "opengeni_private.session_spawn_denials_append_only()": TENANT_WRITE,
  "opengeni_private.session_tenancy_account_activated(uuid)": SCOPE,
  "opengeni_private.set_organization_slack_bot_access(uuid,uuid,uuid,text,boolean)": SCOPE,
  "opengeni_private.set_session_replies_muted_v1(uuid,uuid,uuid,text,boolean)": TENANT,
  "opengeni_private.set_slack_bot_workspace_access(uuid,uuid,uuid,text,boolean,uuid[])": TENANT,
  "opengeni_private.set_subscription_core_reach(text,uuid,uuid,boolean,boolean)": TENANT,
  "opengeni_private.set_subscription_core_reach_allocator(text,uuid,uuid,boolean)": TENANT,
  "opengeni_private.subscription_codex_owner_membership_held(uuid,uuid)": POLICY_HELPER,
  "opengeni_private.subscription_codex_reset_authority(uuid,uuid,uuid,text)": SCOPE,
  "opengeni_private.subscription_connection_visible(uuid,uuid,uuid,text,text,uuid,text,text)": POLICY_HELPER,
  "opengeni_private.subscription_core_owner_membership_held(uuid,uuid)": POLICY_HELPER,
  "opengeni_private.subscription_core_revision_authority_v2(uuid,uuid,uuid,bigint)": SCOPE,
  "opengeni_private.subscription_organization_admin(uuid)": POLICY_HELPER,
  "opengeni_private.subscription_people_assignment_visible(uuid,uuid,uuid,text,text)": POLICY_HELPER,
  "opengeni_private.subscription_person_preference_visible(uuid,uuid,text,text)": POLICY_HELPER,
  "opengeni_private.subscription_personal_connection_visible(uuid,uuid,uuid,text,text,text)": POLICY_HELPER,
  "opengeni_private.succeed_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,text,text,bigint,text,text,timestamp with time zone,name)": DYNAMIC_NAMED,
  "opengeni_private.sync_decision_card_pushes_v1(uuid)": SCOPE,
  "opengeni_private.sync_scheduled_task_blocker_inbox_notice_v1(uuid)": TENANT_WRITE,
  "opengeni_private.update_artifact_pin(uuid,uuid,text,text,boolean)": SCOPE,
  "opengeni_private.update_organization_integration_policy(uuid,text,jsonb)": TENANT,
  "opengeni_private.upgrade_temporal_schedule_connector_cleanup(uuid,uuid,text,uuid,text,jsonb,uuid)": SCOPE,
  "opengeni_private.validate_editable_artifact_projection()": PROJECTION_TRIGGER,
  "opengeni_private.validate_user_resource_grant_action()": TENANT_WRITE,
  "opengeni_subscription_internal.apply_subscription_core_auto_assignments(text,uuid,uuid,boolean)": CALLER_SCOPE,
  "opengeni_subscription_internal.enforce_subscription_authority_compat()": TENANT_WRITE,
  "opengeni_subscription_internal.subscription_core_connection_target(text,uuid,uuid,uuid,uuid,uuid,text,bigint)": CALLER_SCOPE,
};

// Routines that open a maintenance claim or the fence inventory and also
// reach tables it does not admit, only in their caller's own tenant scope.
export const OWNER_CLAIM_ROUTINES_TENANT_ACCESS: Readonly<
  Record<string, { access: readonly string[]; reason: string }>
> = {
  "<data>.capture_company_brain_turn_context_snapshot()": {
    access: [
      "insert:company_brain_turn_context_snapshots",
      "select:company_brain_turn_context_snapshots",
      "select:sessions",
    ],
    reason:
      "Runs on its own turn's write, in that turn's tenant scope; the open claim only adds that workspace's private chats.",
  },
  "<data>.connected_machine_audience_inventory(uuid,uuid,uuid,text,text,boolean)": {
    access: ["select:enrollments", "select:organization_memberships", "select:sandboxes"],
    reason:
      "Reads the machine, its enrollment and its owner's membership in its caller's tenant scope, before it opens the fence inventory for the audience's chats.",
  },
  "<data>.replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)": {
    access: ["select:organization_memberships", "select:session_command_receipts"],
    reason:
      "Reads its caller's membership and the fork's receipt in its caller's tenant scope; the open claim only adds that workspace's private chats, and it returns none its caller may not see.",
  },
  "opengeni_private.claim_sandbox_archive_retirements_v1(uuid,integer,bigint,bigint)": {
    access: ["select:sandbox_leases"],
    reason:
      "Locks its own workspace's leases of the claimed groups FOR SHARE in its caller's tenant scope (workspace_isolation admits exactly that account and workspace), before it opens the claim for the reference check.",
  },
  "opengeni_private.hidden_chat_scheduled_tasks_v1(uuid,uuid,integer)": {
    access: ["select:scheduled_task_runs", "select:scheduled_tasks", "select:sessions"],
    reason:
      "Lists its caller's own automations in its caller's tenant scope (it refuses any other account or workspace, and workspace_isolation admits exactly that one); the open claim only adds that workspace's private chats, and it returns nothing about them.",
  },
  "opengeni_private.observe_sandbox_archive_objects_v1(jsonb,bigint)": {
    access: [
      "select:retired_session_sandbox_groups",
      "select:sandbox_leases",
      "select:sessions",
    ],
    reason:
      "Says why nothing names its own workspace's unreferenced groups (a lease row, a deleted chat, the group's chats) in its caller's tenant scope (workspace_isolation admits exactly that account and workspace); the open claim only adds that workspace's private chats.",
  },
  "opengeni_private.sync_slack_installation_binding()": {
    access: ["insert:slack_installation_bindings", "update:slack_installation_bindings"],
    reason:
      "Its claim covers only the check for another tenant's binding; the trigger writes its own tenant's binding in that tenant's scope.",
  },
};

// What a routine does that no policy admits it to by itself (`read:table` and
// `delete`, `lock` and `update`), because somebody else holds the access or the
// statement needs none.
const GOVERNED =
  "Locks two tables that have no UPDATE policy; no caller in the product.";
const SETUP_MARKER =
  "Runs only inside the routine that creates the organization, which holds the setup marker its table's policies ask for.";
const LOCK_TABLE =
  "Names these only in LOCK TABLE, which row security has no say in.";
const ALLOWANCE =
  "Every routine that calls it opens the usage allowance access these policies ask for.";
const OLD =
  "Replaced overload the runtime role may not execute.";
const COMPUTE =
  "Every caller holds the scoped compute access these policies ask for.";
const COVERS =
  "Refuses unless its caller holds the scoped compute access these policies ask for.";
const REVISION =
  "Reads the personal resources only for a person whose revision authority the same query also reads, in the tenant's scope; the two name the same people.";
const USAGE =
  "Every routine that calls it opens the session usage limit access these policies ask for.";

export const OWNER_DEFINERS_ACCESS_ELSEWHERE: Readonly<
  Record<string, { access: readonly string[]; reason: string }>
> = {
  "<data>.activate_governed_learning_decision(uuid,uuid,uuid,uuid)": {
    access: ["lock:knowledge_document_versions", "lock:knowledge_source_acl_versions"],
    reason: GOVERNED,
  },
  "<data>.activate_greenfield_session_tenancy_from_setup(text)": {
    access: ["lock:self_service_organization_setup_receipts", "read:self_service_organization_setup_receipts"],
    reason: SETUP_MARKER,
  },
  "<data>.activate_human_confirmed_learning_decision(uuid,uuid,uuid,uuid,uuid)": {
    access: ["lock:knowledge_document_versions", "lock:knowledge_source_acl_versions"],
    reason: GOVERNED,
  },
  "<data>.activate_session_tenancy_from_additional_organization(uuid)": {
    access: ["lock:additional_organization_creation_receipts", "read:additional_organization_creation_receipts"],
    reason: SETUP_MARKER,
  },
  "<data>.activate_session_tenancy_product(uuid,text,text,text,text[])": {
    access: ["read:organization_user_resource_authorities", "read:organization_user_resource_grants", "read:tenancy_backfill_receipts", "read:tenancy_backfill_unresolved_rows"],
    reason: LOCK_TABLE,
  },
  "<data>.capture_usage_allowance_period_at(uuid,uuid,jsonb,timestamp with time zone,timestamp with time zone,bigint)": {
    access: ["read:workspace_allowance_grants", "read:workspace_allowance_periods", "read:workspace_member_allowances", "update:workspace_allowance_periods"],
    reason: ALLOWANCE,
  },
  "<data>.emit_usage_allowance_notifications(uuid,uuid,jsonb,text,timestamp with time zone,text)": {
    access: ["read:workspace_allowance_counters", "read:workspace_allowance_grants", "read:workspace_allowance_notifications", "read:workspace_allowance_periods", "read:workspace_member_allowances"],
    reason: ALLOWANCE,
  },
  "<data>.evaluate_governed_learning_proposal(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,uuid)": {
    access: ["lock:knowledge_document_versions", "lock:knowledge_source_acl_versions"],
    reason: GOVERNED,
  },
  "<data>.fence_scheduled_task_run_connection_session_identity()": {
    access: ["read:scheduled_task_run_personal_resource_admissions"],
    reason: "Reads the admissions only for a change that is allowed solely while its writer holds the run lifecycle access, which admits the read.",
  },
  "<data>.issue_self_user_resource_grant(uuid,uuid,uuid,text,text,text,uuid,boolean)": {
    access: ["lock:organization_user_resource_authorities", "read:organization_user_resource_authorities", "read:organization_user_resource_grants", "update:organization_user_resource_grants"],
    reason: OLD,
  },
  "<data>.list_self_user_resource_authorities(uuid)": {
    access: ["read:organization_user_resource_authorities", "read:organization_user_resource_grants"],
    reason: OLD,
  },
  "<data>.live_session_turn_machine_consent(uuid)": {
    access: ["read:organization_user_resource_authorities", "read:organization_user_resource_grants", "read:session_turn_machine_consents"],
    reason: COMPUTE,
  },
  "<data>.organization_membership_command(jsonb)": {
    access: ["read:scheduled_task_personal_resource_authorities"],
    reason: REVISION,
  },
  "<data>.personal_machine_grant_covers_descendant(uuid,uuid,uuid,uuid)": {
    access: ["read:organization_user_resource_authorities", "read:organization_user_resource_grants", "read:session_attempt_connected_machine_authorizations"],
    reason: COVERS,
  },
  "<data>.personal_machine_turn_consent_covers_descendant(uuid,uuid,uuid)": {
    access: ["read:organization_user_resource_grants", "read:session_attempt_machine_consents", "read:session_turn_machine_consents"],
    reason: COVERS,
  },
  "<data>.prepare_organization_user_setup_delivery_v2(jsonb)": {
    access: ["read:organization_user_setup_deliveries", "update:organization_user_setup_deliveries"],
    reason: "Reads after the routine it calls has set the setup delivery marker, which stays set for the transaction.",
  },
  "<data>.prepare_workspace_membership_removal_settlements(jsonb)": {
    access: ["read:scheduled_task_personal_resource_authorities"],
    reason: REVISION,
  },
  "<data>.record_scheduled_task_revision_authority(uuid,uuid,uuid,bigint)": {
    access: ["read:scheduled_task_personal_resource_authorities"],
    reason: "Looks only for a receipt it would otherwise write; a person's is written either way, and a writer who is no person is refused when the resources are frozen.",
  },
  "<data>.resolve_connection_use_authority_legacy_0256(uuid,uuid,uuid,jsonb)": {
    access: ["lock:organization_user_resource_grants", "read:organization_user_resource_authorities", "read:organization_user_resource_grants", "update:organization_user_resource_grants"],
    reason: "Superseded; no caller.",
  },
  "<data>.revoke_self_user_resource_grant(uuid,uuid)": {
    access: ["read:organization_user_resource_authorities", "read:organization_user_resource_grants", "update:organization_user_resource_grants"],
    reason: OLD,
  },
  "<data>.session_usage_limit_apply_receipt(uuid,uuid,uuid,text,uuid,uuid,bigint,text,text,text)": {
    access: ["update:session_usage_limit_receipts", "update:session_usage_limit_roots"],
    reason: USAGE,
  },
  "<data>.session_usage_limit_import_page(uuid,uuid,uuid,integer)": {
    access: ["update:session_usage_limit_roots"],
    reason: USAGE,
  },
  "<data>.session_usage_limit_import_step(uuid,uuid,uuid,integer)": {
    access: ["update:session_usage_limit_roots"],
    reason: USAGE,
  },
  "<data>.usage_allowance_boundary_between(uuid,timestamp with time zone,timestamp with time zone)": {
    access: ["read:workspace_allowance_grants"],
    reason: ALLOWANCE,
  },
  "<data>.usage_allowance_members(uuid,uuid)": {
    access: ["read:external_identities"],
    reason: ALLOWANCE,
  },
  "<data>.usage_allowance_read(jsonb,uuid,uuid)": {
    access: ["read:external_identities", "read:workspace_allowance_counters", "read:workspace_allowance_grants", "read:workspace_allowance_periods", "read:workspace_member_allowances"],
    reason: ALLOWANCE,
  },
  "<data>.workspace_membership_removal_command(jsonb)": {
    access: ["read:scheduled_task_personal_resource_authorities"],
    reason: REVISION,
  },
  "opengeni_private.bind_connection_authority()": {
    access: ["read:organization_user_resource_authorities"],
    reason: "Reads authorities only for the backfill transition, whose caller holds the access.",
  },
  "opengeni_private.capture_product_lifecycle_fact()": {
    access: ["read:additional_organization_creation_receipts", "read:self_service_organization_setup_receipts"],
    reason: "Names the tables only as the trigger's own table (TG_TABLE_NAME).",
  },
  "opengeni_private.validate_user_resource_grant_action()": {
    access: ["read:organization_user_resource_authorities"],
    reason: "Runs on a write to grants; every access that may write one also admits the authority.",
  },
};
