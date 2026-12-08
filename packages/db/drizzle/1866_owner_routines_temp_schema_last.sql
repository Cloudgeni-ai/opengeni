-- deployment-mode: rolling
-- Pin pg_temp last on the search_path of older routines owned by the
-- migration owner: 233 SECURITY DEFINER routines, 151 invoker helpers and
-- trigger functions that pin a path, 97 PL/pgSQL invoker routines that pin
-- none, and 20 maintenance-probe routines (below). Unless pg_temp is listed
-- last, PostgreSQL resolves table,
-- view and type names in the calling session's temporary schema first. A
-- session that can create temporary objects could then put its own table,
-- view or domain in place of one these routines name, and a view or a domain
-- CHECK runs arbitrary functions. An owner definer, and any helper or trigger
-- that runs inside one, would run that code as the owner.
--
-- Each routine keeps the path it has on this install, with pg_temp appended:
-- `pg_catalog` becomes `pg_catalog, pg_temp`, `"$user", public` becomes
-- `"$user", public, pg_temp`, and so on. Paths captured FROM CURRENT differ
-- between installs, which is why the path is read from the catalog here
-- rather than written out. Every other schema keeps its place, so each name
-- the routine resolves today resolves to the same object; only the temporary
-- schema moves from first to last. The nine definers that pinned no path (and
-- so used the caller's) get pg_catalog, the data schema and pg_temp, which is
-- what the runtime's path resolves their names to.
--
-- The same goes for 97 PL/pgSQL invoker routines (91 of them triggers) that
-- pin no path. PL/pgSQL resolves a function's declared variable types once
-- per session, on its first call, and keeps them. A runtime session could
-- call such a routine, or fire its trigger, while its own temporary domain is
-- in place, and an owner definer calling it later in that session would run
-- the domain's CHECK as the owner. Their bodies name only data-schema and
-- built-in objects, schema-qualify the rest and never read the path.
-- SQL-language routines without a path are not listed: PostgreSQL 17 resolves
-- their names on each call, under the calling definer's pinned path, and a
-- SET clause would stop the planner inlining them. (PostgreSQL 18 caches
-- their plans but plans again when the search path changes.)
--
-- Older readiness requires the 20 maintenance-probe routines (the probe
-- triggers, maintenance_claim_open, the output-runner check and the
-- checkpoint reference validators) to pin exactly `pg_catalog` or exactly
-- `pg_catalog, <data schema>, pg_temp`, so they get the second. Their bodies
-- qualify every table; the one function they call by bare name that also
-- exists in the data schema, gen_random_uuid(), has the same signature in
-- pg_catalog, which comes first.
--
-- Only proconfig changes: no body, owner, ACL, volatility or signature.
-- ALTER ROUTINE locks only the routine's catalog row; statements already
-- planned keep running and later calls use the new setting. A routine whose
-- path already lists pg_temp once and last is skipped, so rerunning changes
-- nothing. A routine that is missing, changed owner or kind, or has a path
-- that lists pg_temp anywhere else is left alone with a WARNING rather than
-- blocking the release; the guard test keeps the migrated catalog in line.
--
-- Rolling deploys: readiness in the production baseline, live production,
-- staging, every main revision since the baseline and the maintenance-claim
-- release before this one (1800-1857) accepts the new path of each routine
-- listed here (runtime-posture-compatibility-postgres.test.ts runs the
-- baseline's and live production's checks against this schema; the others
-- were checked the same way by hand). Those releases still require exactly
-- `pg_catalog` for 26 definers (due checks and capability predicates) and one
-- helper, so those are not listed: this release's readiness accepts both
-- forms, and a later migration pins them once production runs it
-- (OWNER_ROUTINES_TEMP_PATH_PENDING in owner-rls-definers-reviewed.ts).
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions'
      AND relation.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema))
  );
  -- `{{schema}}` stands for this install's data schema.
  definers constant text[] := ARRAY[
    '{{schema}}.acquire_automatic_session_title_quarantine_fences_v1(integer)',
    '{{schema}}.acquire_session_tenancy_fence(uuid)',
    '{{schema}}.admit_session_attempt_personal_documents()',
    '{{schema}}.admit_session_attempt_personal_resources()',
    '{{schema}}.apply_canonical_human_identity_operation(uuid,text,bigint,text,uuid,text,text,text)',
    '{{schema}}.assert_managed_sign_in_recovery(text,text,uuid,jsonb)',
    '{{schema}}.assert_scoped_variable_set_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.assert_scoped_variable_set_materialization_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.assert_workspace_member_management_candidate(uuid,uuid,text,text)',
    '{{schema}}.begin_billing_subscription_operation(uuid,uuid,text,jsonb,jsonb)',
    '{{schema}}.bind_managed_social_account()',
    '{{schema}}.capture_company_brain_turn_context_snapshot()',
    '{{schema}}.claim_managed_sign_in_notification(uuid,text,text,integer)',
    '{{schema}}.company_brain_context_get_or_create_selection(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.company_profile_apply_activation(uuid,text,uuid,uuid,uuid,uuid,bigint,text,text,text,text)',
    '{{schema}}.company_profile_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.complete_billing_subscription_operation(uuid,uuid,jsonb)',
    '{{schema}}.complete_tenancy_backfill_receipt(uuid,bigint,bigint,text)',
    '{{schema}}.create_personal_document_authority(uuid,uuid,uuid)',
    '{{schema}}.ensure_canonical_human_identity(text,text)',
    '{{schema}}.ensure_external_identity(uuid,text,text)',
    '{{schema}}.ensure_managed_human_personal_workspace(uuid,text,uuid)',
    '{{schema}}.get_canonical_human_identity_projection(text)',
    '{{schema}}.get_external_identity_link_inventory_references(uuid,uuid[])',
    '{{schema}}.get_external_identity_link_reference(uuid,uuid,text)',
    '{{schema}}.get_session_machine_access(uuid,uuid,uuid)',
    '{{schema}}.google_drive_document_citation(uuid,uuid,text,uuid,uuid)',
    '{{schema}}.google_drive_file_authorized(uuid,uuid,text,uuid)',
    '{{schema}}.guard_company_brain_context_selection_receipt()',
    '{{schema}}.guard_company_brain_turn_context_snapshot()',
    '{{schema}}.guard_managed_social_account()',
    '{{schema}}.guard_session_work_claim_mutation()',
    '{{schema}}.guard_session_work_claim_revision_mutation()',
    '{{schema}}.guard_tenancy_backfill_unresolved_row()',
    '{{schema}}.insights_fact_read_policy_capability_active(text,text,text)',
    '{{schema}}.inventory_organization_tenancy(uuid)',
    '{{schema}}.knowledge_index_billing_policy(uuid,uuid,uuid,text,timestamp with time zone,bigint)',
    '{{schema}}.knowledge_index_paid_publication_guard(uuid,uuid,uuid)',
    '{{schema}}.knowledge_index_wait_for_funding(uuid,uuid,uuid)',
    '{{schema}}.knowledge_source_sync_lock_authority(uuid,uuid,uuid)',
    '{{schema}}.knowledge_visible_index_status(uuid,uuid,jsonb,jsonb,text)',
    '{{schema}}.list_scoped_enrollments(uuid,uuid,uuid,text)',
    '{{schema}}.list_workspace_member_management_candidates(uuid,uuid,text)',
    '{{schema}}.lock_nested_agent_depth_configuration()',
    '{{schema}}.lookup_external_identity(uuid,text,text,text)',
    '{{schema}}.managed_sign_in_method_authority(text,text,jsonb)',
    '{{schema}}.modal_inventory_read_capability_active()',
    '{{schema}}.modal_native_origin_member_read_active(uuid,text)',
    '{{schema}}.mutate_managed_passkey(text,text,jsonb)',
    '{{schema}}.mutate_managed_sign_in_method(text,text,jsonb)',
    '{{schema}}.open_tenancy_backfill_receipt(uuid,text,text)',
    '{{schema}}.organization_usage_policy_capability_active(text)',
    '{{schema}}.preference_registry_apply_lifecycle(text,uuid,integer,uuid,uuid,text,uuid,text,text)',
    '{{schema}}.preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.preference_registry_lock_heads(uuid[])',
    '{{schema}}.prepare_external_workspace_membership_operation(jsonb)',
    '{{schema}}.prepare_session_attempt_personal_document_reads(uuid,uuid,uuid,uuid)',
    '{{schema}}.record_external_workspace_membership_operation(jsonb,jsonb)',
    '{{schema}}.record_tenancy_backfill_unresolved(uuid,uuid,text)',
    '{{schema}}.release_session_work_claim_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,integer,text)',
    '{{schema}}.replay_managed_sign_in_method(text,text,jsonb)',
    '{{schema}}.resolve_document_original_file(uuid,uuid,text,uuid)',
    '{{schema}}.resolve_session_attempt_personal_document_reads(uuid,uuid,uuid,uuid)',
    '{{schema}}.resolve_session_attempt_personal_resources_legacy_0305(uuid,uuid,uuid)',
    '{{schema}}.resolve_session_work_claim_attempt_authority(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.revoke_personal_document_authority_after_delete()',
    '{{schema}}.scoped_knowledge_advance_object_version(uuid,uuid,bigint,bigint,uuid,text,text,text,text,text,text)',
    '{{schema}}.scoped_knowledge_advance_source_acl(uuid,uuid,bigint,bigint,uuid,text,text,text,text,text,text)',
    '{{schema}}.scoped_knowledge_apply_lifecycle(uuid,text,uuid,text,bigint,text,text,text,text,text,text)',
    '{{schema}}.scoped_knowledge_complete_sync(uuid,uuid,text,text,timestamp with time zone,jsonb,text,text,text)',
    '{{schema}}.scoped_knowledge_guard_acl_insert()',
    '{{schema}}.scoped_knowledge_guard_sync_insert()',
    '{{schema}}.scoped_knowledge_guard_version_insert()',
    '{{schema}}.scoped_rig_json(uuid)',
    '{{schema}}.scoped_variable_set_actor_membership(uuid,uuid)',
    '{{schema}}.session_tenancy_fence_owner_policy_active(text,text,oid,uuid,boolean)',
    '{{schema}}.session_tenancy_fence_target_schema()',
    '{{schema}}.session_tenancy_product_activated(uuid,integer)',
    '{{schema}}.settle_active_session_work_claims(uuid,uuid,uuid,text,text)',
    '{{schema}}.settle_managed_sign_in_notification(uuid,uuid,text)',
    '{{schema}}.settle_session_work_claims_on_goal_completion()',
    '{{schema}}.settle_session_work_claims_on_session_terminal()',
    '{{schema}}.skill_apply_lifecycle(uuid,uuid,jsonb,jsonb)',
    '{{schema}}.slack_task_policy_update(uuid,text,uuid,uuid,jsonb,uuid,bigint,text,text)',
    '{{schema}}.strip_private_session_list_snapshots()',
    '{{schema}}.upsert_session_work_claim_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,integer,text,text,text,text,text,text,text)',
    '{{schema}}.validate_canonical_human_session(text,text,boolean)',
    '{{schema}}.workspace_instruction_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
    '{{schema}}.workspace_learning_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
    'opengeni_host_export.ack_host_export_batch(text,text,uuid)',
    'opengeni_host_export.allocate_host_export_cursors(text,integer)',
    'opengeni_host_export.claim_host_export_batch(text,text,uuid,text,integer,integer,integer)',
    'opengeni_host_export.dead_letter_host_export_head(text,text,uuid,bigint,text)',
    'opengeni_host_export.disable_host_export_consumer(text,text)',
    'opengeni_host_export.fail_host_export_batch(text,text,uuid,text,integer)',
    'opengeni_host_export.fail_host_export_batch(text,text,uuid,text,integer,integer)',
    'opengeni_host_export.host_export_claim_analytics_sidecars(text,text,uuid)',
    'opengeni_host_export.host_export_claim_sidecars(text,text,uuid)',
    'opengeni_host_export.host_export_consumer_status(text,text)',
    'opengeni_host_export.host_export_consumer_status_sidecar(text,text)',
    'opengeni_host_export.host_export_cursor_roots(text,text,uuid)',
    'opengeni_host_export.prune_host_export_outbox(text,integer,integer)',
    'opengeni_host_export.register_host_export_consumer(text,text)',
    'opengeni_host_export.resume_host_export_consumer(text,text)',
    'opengeni_host_export.retire_host_export_consumer(text,text)',
    'opengeni_host_export.rewind_host_export_consumer(text,text,bigint)',
    'opengeni_private.abandon_session_content_archive(uuid,uuid)',
    'opengeni_private.active_external_owning_subject(uuid,text)',
    'opengeni_private.backfill_product_lifecycle_facts(text,integer)',
    'opengeni_private.browser_deadline_checkpoint(jsonb,boolean,boolean)',
    'opengeni_private.capture_host_export_root_session()',
    'opengeni_private.capture_product_lifecycle_fact()',
    'opengeni_private.check_organization_tenancy_parity_pre_0340(uuid,integer,integer)',
    'opengeni_private.claim_automatic_session_title_fanout_v1(integer)',
    'opengeni_private.claim_browser_state_artifact_cleanup(bigint,integer)',
    'opengeni_private.claim_browser_state_upload_cleanup(bigint,integer)',
    'opengeni_private.claim_connected_command_output_releases(uuid,integer,bigint,timestamp with time zone)',
    'opengeni_private.claim_connected_machine_background_commands(uuid,integer,bigint)',
    'opengeni_private.claim_connected_machine_background_commands(uuid,integer,bigint,timestamp with time zone)',
    'opengeni_private.claim_memory_slack_publication(uuid,integer)',
    'opengeni_private.claim_sandbox_checkpoint_artifacts(uuid,integer,bigint)',
    'opengeni_private.claim_session_system_update_outbox(integer)',
    'opengeni_private.claim_session_system_update_outbox_v2(integer)',
    'opengeni_private.claim_session_workflow_wakes(integer)',
    'opengeni_private.claim_site_auth_maintenance(bigint,integer)',
    'opengeni_private.claim_slack_app_home_refresh(uuid,integer)',
    'opengeni_private.claim_slack_interaction_delivery(uuid,integer)',
    'opengeni_private.claim_slack_interaction_inbox(uuid,integer)',
    'opengeni_private.claim_temporal_schedule_cleanups(uuid,integer,integer)',
    'opengeni_private.claim_workspace_webhook_deliveries_v1(uuid,integer,integer)',
    'opengeni_private.classify_connected_command_ops(uuid,uuid,text,text[])',
    'opengeni_private.clear_context_compaction_pending_attempt()',
    'opengeni_private.clear_context_compaction_pending_turn()',
    'opengeni_private.close_session_tenancy_fence_inventory(uuid)',
    'opengeni_private.close_session_tenancy_fenced_access(uuid)',
    'opengeni_private.codex_organization_admin_visible(uuid)',
    'opengeni_private.codex_organization_scope_visible(uuid)',
    'opengeni_private.compact_session_content_row(text,uuid,uuid,jsonb,jsonb)',
    'opengeni_private.complete_temporal_schedule_connector_cleanup(uuid,uuid)',
    'opengeni_private.complete_workspace_temporal_connector_cleanups(uuid,uuid)',
    'opengeni_private.connection_tenancy_backfill_capability_active(uuid)',
    'opengeni_private.context_compaction_pending_summary()',
    'opengeni_private.count_active_retained_processes_by_owner_state()',
    'opengeni_private.count_expired_draining_sandbox_leases()',
    'opengeni_private.count_sandbox_leases_by_liveness()',
    'opengeni_private.document_migration_capability_active(text)',
    'opengeni_private.enforce_organization_codex_runtime_update()',
    'opengeni_private.enforce_session_inference_claim()',
    'opengeni_private.enqueue_host_session_event_export()',
    'opengeni_private.enqueue_host_usage_event_export()',
    'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)',
    'opengeni_private.external_membership_service_authority(jsonb)',
    'opengeni_private.external_workspace_service_permissions(uuid,text)',
    'opengeni_private.fold_session_event_delta_run(uuid,uuid,uuid,integer,integer,uuid[],jsonb,integer)',
    'opengeni_private.google_drive_object_acl_capability_active()',
    'opengeni_private.host_export_session_root(uuid,uuid)',
    'opengeni_private.initialize_workspace_session_activity_revision()',
    'opengeni_private.lifecycle_backfill_read_active()',
    'opengeni_private.list_browser_deadline_checkpoints(integer)',
    'opengeni_private.list_due_event_source_feeds_v1(integer)',
    'opengeni_private.list_due_event_trigger_tasks_v1(integer)',
    'opengeni_private.list_due_mcp_event_subscriptions_v1(integer)',
    'opengeni_private.list_due_recording_retention_v1(integer)',
    'opengeni_private.list_due_workspace_pause_timers(integer)',
    'opengeni_private.list_idle_checkpoint_candidates(integer,bigint)',
    'opengeni_private.list_legacy_modal_checkpoint_slots(integer)',
    'opengeni_private.list_sandbox_ended_epoch_blockers(integer)',
    'opengeni_private.list_sandbox_ended_epoch_setup_uncertainties(integer)',
    'opengeni_private.list_sandbox_viewer_force_drain_workspaces()',
    'opengeni_private.list_scheduled_task_blocker_reviews(integer)',
    'opengeni_private.list_stalled_recording_work_v1(integer)',
    'opengeni_private.locate_connected_command_completion(uuid,uuid,text,text)',
    'opengeni_private.lock_nested_agent_workspace_policy_update()',
    'opengeni_private.make_room_for_retained_screenshot(uuid,uuid,bigint)',
    'opengeni_private.mark_automatic_session_title_fanout_delivered_v1(uuid,uuid)',
    'opengeni_private.mark_automatic_session_title_fanout_failed_v1(uuid,uuid,text)',
    'opengeni_private.mark_session_turn_deltas_folded(uuid,uuid,integer,integer)',
    'opengeni_private.normalize_legacy_member_connection_read_0516()',
    'opengeni_private.observe_credit_grant()',
    'opengeni_private.open_session_tenancy_fence_inventory(oid)',
    'opengeni_private.open_session_tenancy_fenced_access(oid)',
    'opengeni_private.organization_model_provider_scope_visible(uuid)',
    'opengeni_private.organization_subscription_model_scope_visible(uuid)',
    'opengeni_private.organization_tenancy_inventory_capability_active()',
    'opengeni_private.organization_tenancy_parity_capability_active()',
    'opengeni_private.personal_document_authority_capability_active(text)',
    'opengeni_private.personal_resource_delegation_capability_active(text)',
    'opengeni_private.prepare_workspace_background_command_deletion(uuid,uuid)',
    'opengeni_private.project_context_compaction_event()',
    'opengeni_private.prune_deleted_sandbox_checkpoint_artifacts(bigint,integer)',
    'opengeni_private.prune_event_intake_v1(integer,integer,integer)',
    'opengeni_private.prune_settled_cross_workspace_background_commands(uuid,uuid)',
    'opengeni_private.prune_workspace_webhook_deliveries_v1(integer,integer)',
    'opengeni_private.purge_archived_session_content(uuid,uuid,text,integer)',
    'opengeni_private.queue_earliest_due_v1(text)',
    'opengeni_private.read_external_identity_v1(uuid,text,text)',
    'opengeni_private.reap_expired_session_list_snapshots(integer)',
    'opengeni_private.reap_mcp_oauth_state(integer)',
    'opengeni_private.reap_sandbox_leases(bigint,bigint)',
    'opengeni_private.rearm_unanswered_connected_commands(uuid,uuid,text)',
    'opengeni_private.register_mcp_oauth_client(text,jsonb,text,jsonb,jsonb,text)',
    'opengeni_private.reject_memory_slack_immutable_mutation()',
    'opengeni_private.require_session_tenancy_fence()',
    'opengeni_private.resolve_document_index_authority(uuid,uuid,uuid)',
    'opengeni_private.resolve_slack_action_handle_tenancy(uuid,uuid)',
    'opengeni_private.resolve_slack_action_handle_tenancy(uuid,uuid,uuid)',
    'opengeni_private.resource_classification_capability_active()',
    'opengeni_private.sandbox_checkpoint_artifact_inventory()',
    'opengeni_private.sandbox_checkpoint_staleness()',
    'opengeni_private.sandbox_rotation_backlog()',
    'opengeni_private.sandbox_rotation_interaction_blocked()',
    'opengeni_private.scheduled_personal_resource_capability_active(text)',
    'opengeni_private.scoped_compute_capability_active(text)',
    'opengeni_private.session_archive_preference_snapshot_rows(uuid,uuid,uuid,integer)',
    'opengeni_private.session_create_idempotency_guard_insert()',
    'opengeni_private.session_delta_fold_candidates(bigint,integer)',
    'opengeni_private.session_depth_policy_defaults()',
    'opengeni_private.session_machine_owner_subject_v1(uuid,uuid,uuid)',
    'opengeni_private.session_ownership_capability_active()',
    'opengeni_private.session_spawn_denials_append_only()',
    'opengeni_private.session_tenancy_fence_inventory_capability_active(oid)',
    'opengeni_private.session_tenancy_fenced_access_capability_active(oid)',
    'opengeni_private.session_work_claim_capability_active()',
    'opengeni_private.settle_sandbox_checkpoint_artifact(uuid,uuid,boolean,text,bigint)',
    'opengeni_private.settle_temporal_schedule_cleanup(uuid,uuid,text)',
    'opengeni_private.settle_workspace_webhook_delivery_v1(uuid,uuid,integer,text,integer)',
    'opengeni_private.slack_interaction_delivery_open_v1()',
    'opengeni_private.slack_routing_capability_active()',
    'opengeni_private.stamp_document_index_completion()',
    'opengeni_private.sync_external_membership_lifecycle()',
    'opengeni_private.sync_slack_action_handle_tenancy()',
    'opengeni_private.upgrade_temporal_schedule_connector_cleanup(uuid,uuid,text,uuid,text,jsonb,uuid)',
    'opengeni_private.vault_authority_capability_active(text)'
  ];
  helpers constant text[] := ARRAY[
    'opengeni_insights_internal.insights_usage_hour_lock(uuid,timestamp with time zone)',
    'opengeni_insights_internal.insights_usage_hourly_value({{schema}}.model_call_facts)',
    'opengeni_private.analytics_model_provider(text)',
    'opengeni_private.attached_browser_devices_update_guard()',
    'opengeni_private.bound_workspace_control_event()',
    'opengeni_private.browser_identities_update_guard()',
    'opengeni_private.browser_state_artifacts_update_guard()',
    'opengeni_private.browser_state_uploads_update_guard()',
    'opengeni_private.browser_system_checkpoint_digest(text,uuid,uuid,uuid,bigint,text,text,text)',
    'opengeni_private.browser_system_checkpoint_operation_id(text)',
    'opengeni_private.claude_subscription_pool_protocol_v1_active()',
    'opengeni_private.clear_command_containment_reason()',
    'opengeni_private.clear_deadline_forced_admissions()',
    'opengeni_private.clear_unobservable_command_drain()',
    'opengeni_private.clear_untracked_writer_since()',
    'opengeni_private.codex_cooldown_revision_guard()',
    'opengeni_private.company_brain_legacy_instruction_projection(text)',
    'opengeni_private.company_brain_memory_selections_valid(jsonb)',
    'opengeni_private.connected_output_runner_eligible_v1(uuid,uuid,text)',
    'opengeni_private.connection_account_intent_is_valid(jsonb)',
    'opengeni_private.credit_grant_class(text,text)',
    'opengeni_private.default_interaction_device_workspace()',
    'opengeni_private.enforce_automatic_session_title_policy_v1()',
    'opengeni_private.enforce_model_connection_access_update()',
    'opengeni_private.enforce_rig_platform_base_only_v1()',
    'opengeni_private.enforce_sandbox_checkpoint_artifact_immutability()',
    'opengeni_private.enqueue_automatic_session_title_fanout_v1(uuid,uuid,uuid,uuid)',
    'opengeni_private.farm_signal_connection_matches(text,text)',
    'opengeni_private.farm_signal_endpoint_host(text)',
    'opengeni_private.farm_signal_masked_host(text)',
    'opengeni_private.farm_signal_schedule_seconds(jsonb,jsonb)',
    'opengeni_private.farm_signal_source_changed()',
    'opengeni_private.farm_signal_tunnel_suffix(text)',
    'opengeni_private.fence_legacy_lossless_content_update()',
    'opengeni_private.free_credit_card_ok(uuid,boolean)',
    'opengeni_private.governed_learning_reason_codes_valid(text[])',
    'opengeni_private.guard_connect_attempt_origin()',
    'opengeni_private.guard_external_identity_link_lifecycle()',
    'opengeni_private.guard_external_link_work_snapshot()',
    'opengeni_private.guard_host_mcp_binding_update()',
    'opengeni_private.guard_host_mcp_child_turn_authority()',
    'opengeni_private.guard_host_mcp_delegation()',
    'opengeni_private.guard_host_mcp_inherited_turn_authority()',
    'opengeni_private.guard_host_mcp_resolver_write()',
    'opengeni_private.guard_host_mcp_scheduled_turn_authority()',
    'opengeni_private.guard_host_mcp_task_authority()',
    'opengeni_private.guard_host_mcp_turn_authority()',
    'opengeni_private.guard_mcp_operation_immutable()',
    'opengeni_private.guard_pending_tool_event_output_delete()',
    'opengeni_private.guard_subscription_disconnect_history()',
    'opengeni_private.guard_subscription_request_history()',
    'opengeni_private.guard_unresolved_provider_create()',
    'opengeni_private.guard_workspace_session_activity_revision()',
    'opengeni_private.inbox_approval_source_v1(jsonb)',
    'opengeni_private.inbox_approval_title_v1(jsonb)',
    'opengeni_private.inbox_server_question_text_v1(jsonb)',
    'opengeni_private.inbox_server_question_v1(jsonb)',
    'opengeni_private.index_session_message_search_text()',
    'opengeni_private.informational_update_origin_human_v1(uuid,uuid,uuid,text,jsonb)',
    'opengeni_private.insights_usage_filter(jsonb,jsonb)',
    'opengeni_private.insights_usage_payer(text,text)',
    'opengeni_private.keep_subscription_codex_cutover_identity()',
    'opengeni_private.list_continuable_sessions(uuid,uuid)',
    'opengeni_private.mark_session_activity_pending()',
    'opengeni_private.model_context_contributions_valid(jsonb)',
    'opengeni_private.no_reply_text_v1(text)',
    'opengeni_private.normalize_api_key_credential_kind()',
    'opengeni_private.organization_membership_row_json({{schema}}.organization_memberships)',
    'opengeni_private.organization_user_setup_delivery_json({{schema}}.organization_user_setup_deliveries)',
    'opengeni_private.preserve_credit_grant_scope()',
    'opengeni_private.prevent_connection_account_intent_mutation()',
    'opengeni_private.product_lifecycle_auth_method(text)',
    'opengeni_private.product_lifecycle_connection_class(text)',
    'opengeni_private.product_lifecycle_fact_valid(text,text)',
    'opengeni_private.project_session_event_payload(jsonb)',
    'opengeni_private.refresh_concurrent_capture_takeover()',
    'opengeni_private.reject_session_turn_surface_mutation()',
    'opengeni_private.reject_unfinalized_session_activity()',
    'opengeni_private.sandbox_checkpoint_staleness_at(text)',
    'opengeni_private.session_depth_snapshot_immutable()',
    'opengeni_private.session_variable_set_attachments_protocol_v1_active()',
    'opengeni_private.settle_background_command_from_retained_process()',
    'opengeni_private.signup_email_domain_hash(text,text)',
    'opengeni_private.signup_email_domain_key(text)',
    'opengeni_private.signup_email_domain_kind(text)',
    'opengeni_private.signup_email_domain_provider(text)',
    'opengeni_private.signup_network_exact_unit(text)',
    'opengeni_private.signup_network_session_hash(text,text)',
    'opengeni_private.signup_network_velocity_settings(text)',
    'opengeni_private.stamp_sandbox_drain_teardown_fence()',
    'opengeni_private.stamp_sandbox_lease_holders_changed()',
    'opengeni_private.stamp_session_workflow_control_revision()',
    'opengeni_private.subscription_codex_cutover_v1_active()',
    'opengeni_private.supervised_command_blocker_guard()',
    'opengeni_private.supervised_command_capture_guard()',
    'opengeni_private.supervised_command_guard()',
    'opengeni_private.supervised_provider_loss_commit_guard()',
    'opengeni_private.tenancy_activation_canonical_json(jsonb)',
    'opengeni_private.truncate_workspace_control_text(text,integer)',
    'opengeni_private.validate_mcp_account_bindings(jsonb,jsonb)',
    'opengeni_private.validate_sandbox_retained_process_v2()',
    'opengeni_private.validate_usage_event_execution_context()',
    'opengeni_private.vault_capability_close()',
    'opengeni_private.vault_capability_open(text)',
    'opengeni_private.vault_name_is_valid(text)',
    'opengeni_private.vault_policy_ids(jsonb)',
    'opengeni_private.vault_policy_intersect(jsonb,jsonb)',
    'opengeni_private.vault_policy_is_valid(jsonb)',
    'opengeni_private.vault_sanitize_legacy_name(text)',
    'opengeni_private.vault_workspace_set(uuid[])',
    'opengeni_private.workspace_member_custom_permissions_valid(jsonb)',
    'opengeni_private.workspace_member_legacy_permissions_0516()',
    'opengeni_private.workspace_member_legacy_permissions_0555()',
    'opengeni_private.workspace_member_legacy_permissions_0865()',
    'opengeni_private.workspace_member_role(text,jsonb)',
    'opengeni_private.workspace_member_role_permissions(text)',
    '{{schema}}.bump_social_connection_version()',
    '{{schema}}.channel_audience_guard()',
    '{{schema}}.clear_subscription_connection_health_retry()',
    '{{schema}}.enforce_subscription_refresh_generation()',
    '{{schema}}.fence_background_command_launch_identity()',
    '{{schema}}.guard_agent_instructions_claim_protocol()',
    '{{schema}}.guard_api_key_capacity_claim_protocol()',
    '{{schema}}.guard_billing_auto_top_up()',
    '{{schema}}.guard_meeting_summary_session_shape()',
    '{{schema}}.guard_org_agent_claim_protocol()',
    '{{schema}}.guard_session_admission_block()',
    '{{schema}}.guard_session_agent_id_immutable()',
    '{{schema}}.knowledge_file_owner_immutable()',
    '{{schema}}.knowledge_memory_plan_hash(jsonb)',
    '{{schema}}.knowledge_memory_stable_jsonb(jsonb)',
    '{{schema}}.model_fact_reconciliation_enqueue()',
    '{{schema}}.notify_session_list_change()',
    '{{schema}}.prevent_subscription_authority_v2_mutation()',
    '{{schema}}.reject_legacy_claude_subscription_credentials()',
    '{{schema}}.session_attempt_interruption_fill_quiescence_hint()',
    '{{schema}}.session_events_fill_tool_identity()',
    '{{schema}}.session_events_fill_usage_source_key()',
    '{{schema}}.session_project_audience_fit()',
    '{{schema}}.session_site_actor_visible(uuid,uuid,uuid,text,text)',
    '{{schema}}.session_turn_attempt_propagate_quiescence_hint()',
    '{{schema}}.session_work_claim_subject_digest(text,text,text)',
    '{{schema}}.set_credit_promotion_policy(jsonb,text,text)',
    '{{schema}}.set_subscription_plan_catalog(jsonb,text,text)',
    '{{schema}}.site_audience_leaves_private_project()',
    '{{schema}}.site_placement_project_audience_fit()',
    '{{schema}}.skill_files_valid(jsonb)',
    '{{schema}}.skill_guard_legacy_activation()',
    '{{schema}}.skill_guard_legacy_revision()',
    '{{schema}}.stamp_session_activity_xid()',
    '{{schema}}.vault_name_key(text)'
  ];
  -- PL/pgSQL invoker routines that pin no path: they get the data schema.
  unpinned constant text[] := ARRAY[
    '{{schema}}.capability_plugin_versions_restrict_update()',
    '{{schema}}.capability_v2_reject_immutable_update()',
    '{{schema}}.capability_v2_validate_component_owner()',
    '{{schema}}.capability_v2_validate_facet_binding()',
    '{{schema}}.capability_v2_validate_facet_binding_owner()',
    '{{schema}}.capability_v2_validate_facet_installation()',
    '{{schema}}.capability_v2_validate_plugin_installation()',
    '{{schema}}.company_profile_guard_head_mutation()',
    '{{schema}}.company_profile_reject_history_mutation()',
    '{{schema}}.company_profile_reject_snapshot_mutation()',
    '{{schema}}.company_profile_validate_event()',
    '{{schema}}.company_profile_validate_head()',
    '{{schema}}.company_profile_validate_revision()',
    '{{schema}}.company_profile_validate_snapshot()',
    '{{schema}}.derive_session_execution_authority_epoch()',
    '{{schema}}.managed_auth_session_set_operations_append_only()',
    '{{schema}}.normalize_session_variable_set_selection()',
    '{{schema}}.preference_registry_canonical_snapshot_at(uuid,uuid,text,timestamp with time zone)',
    '{{schema}}.preference_registry_guard_head_mutation()',
    '{{schema}}.preference_registry_reject_history_mutation()',
    '{{schema}}.preference_registry_require_proposal_event()',
    '{{schema}}.preference_registry_validate_head()',
    '{{schema}}.preference_registry_validate_snapshot()',
    '{{schema}}.prevent_claude_snapshot_mutation()',
    '{{schema}}.prevent_codex_provider_account_authority_snapshot_mutation()',
    '{{schema}}.prevent_xai_snapshot_mutation()',
    '{{schema}}.reject_managed_auth_new_signups_switch_revision_mutation()',
    '{{schema}}.reject_remember_knowledge_memory_materialization_mutation()',
    '{{schema}}.reject_verified_signup_trial_switch_revision_mutation()',
    '{{schema}}.scoped_knowledge_guard_head_insert()',
    '{{schema}}.scoped_knowledge_guard_object_mutation()',
    '{{schema}}.scoped_knowledge_guard_provider_mutation()',
    '{{schema}}.scoped_knowledge_guard_source_mutation()',
    '{{schema}}.scoped_knowledge_guard_sync_mutation()',
    '{{schema}}.scoped_knowledge_reject_immutable_mutation()',
    '{{schema}}.scoped_knowledge_validate_bridge()',
    '{{schema}}.scoped_knowledge_validate_claim_relation()',
    '{{schema}}.session_document_inspection_receipt_immutable()',
    '{{schema}}.session_document_inspection_receipt_retained()',
    '{{schema}}.session_goal_freeze_report_requirements()',
    '{{schema}}.session_goal_freeze_turn_snapshot()',
    '{{schema}}.session_goal_normalize_root_constraints(jsonb)',
    '{{schema}}.session_goal_normalize_root_constraints_before_write()',
    '{{schema}}.session_goal_prompt_projection(text,integer)',
    '{{schema}}.session_goal_reject_turn_snapshot_mutation()',
    '{{schema}}.session_goal_report_requirements_before_delete()',
    '{{schema}}.session_goal_report_requirements_before_write()',
    '{{schema}}.session_goal_revision_after_write()',
    '{{schema}}.session_goal_revision_before_write()',
    '{{schema}}.session_goal_revision_bound_insert()',
    '{{schema}}.session_goal_revision_reject_mutation()',
    '{{schema}}.session_turn_attempts_fill_authority_snapshot()',
    '{{schema}}.session_turn_attempts_guard_authority_snapshot_immutable()',
    '{{schema}}.slack_shared_task_origin_forbid_mutation()',
    '{{schema}}.slack_task_policy_forbid_mutation()',
    '{{schema}}.slack_task_policy_guard_head_mutation()',
    '{{schema}}.slack_task_policy_valid(jsonb)',
    '{{schema}}.subscription_personal_authority_v2_valid(jsonb)',
    '{{schema}}.sync_session_history_items_ordered()',
    '{{schema}}.sync_session_pending_tool_calls_ordered()',
    '{{schema}}.validate_personal_codex_credential_authority()',
    '{{schema}}.workspace_artifact_reject_history_mutation()',
    '{{schema}}.workspace_artifact_validate_current()',
    '{{schema}}.workspace_artifact_validate_event_links()',
    '{{schema}}.workspace_governance_reject_turn_human_mutation()',
    '{{schema}}.workspace_governance_snapshot_reject_mutation()',
    '{{schema}}.workspace_instruction_policy_reject_session_role_mutation()',
    '{{schema}}.workspace_instruction_policy_validate_revision_link()',
    '{{schema}}.workspace_instruction_policy_validate_snapshot()',
    '{{schema}}.workspace_learning_policy_guard_head_mutation()',
    '{{schema}}.workspace_learning_policy_reject_history_mutation()',
    '{{schema}}.workspace_learning_policy_reject_snapshot_mutation()',
    '{{schema}}.workspace_learning_policy_source_overrides_valid(jsonb)',
    '{{schema}}.workspace_learning_policy_validate_event()',
    '{{schema}}.workspace_learning_policy_validate_head()',
    '{{schema}}.workspace_learning_policy_validate_revision_link()',
    '{{schema}}.workspace_learning_policy_validate_snapshot()',
    'opengeni_private.enforce_sandbox_recovery_protocol_v2()',
    'opengeni_private.fence_new_session_draft_project_provenance_v1()',
    'opengeni_private.fence_slack_bot_post_claim_mode()',
    'opengeni_private.guard_memory_slack_publication_identity()',
    'opengeni_private.immutable_memory_lifecycle_event()',
    'opengeni_private.invalidate_stale_verified_install()',
    'opengeni_private.knowledge_memory_relationship_guard()',
    'opengeni_private.knowledge_memory_row_guard()',
    'opengeni_private.prevent_connector_action_request_identity_mutation()',
    'opengeni_private.prevent_scheduled_task_creator_mutation()',
    'opengeni_private.prevent_session_creator_mutation()',
    'opengeni_private.prevent_session_turn_initiator_mutation()',
    'opengeni_private.prevent_workspace_control_revision_rollback()',
    'opengeni_private.queue_detached_retained_screenshot()',
    'opengeni_private.reject_document_migration_receipt_mutation()',
    'opengeni_private.reject_session_turn_prompt_routing_mutation()',
    'opengeni_private.reject_skill_config_receipt_mutation()',
    'opengeni_private.session_insert_not_archived()',
    'opengeni_private.validate_sandbox_pty_process_v2()',
    'opengeni_private.validate_session_parent_turn()'
  ];
  -- Routines older readiness requires to pin exactly pg_catalog or exactly
  -- pg_catalog, the data schema and pg_temp: they get the second.
  catalog_schema constant text[] := ARRAY[
    'opengeni_private.maintenance_claim_open(text)',
    'opengeni_private.maintenance_probe_browser_sessions_sync()',
    'opengeni_private.maintenance_probe_enrollments_sync()',
    'opengeni_private.maintenance_probe_output_runner_eligible_v1(uuid,uuid,text)',
    'opengeni_private.maintenance_probe_rig_changes_sync()',
    'opengeni_private.maintenance_probe_rig_versions_sync()',
    'opengeni_private.maintenance_probe_sandbox_checkpoint_artifacts_sync()',
    'opengeni_private.maintenance_probe_sandbox_lease_holders_sync()',
    'opengeni_private.maintenance_probe_sandbox_leases_sync()',
    'opengeni_private.maintenance_probe_sandbox_retained_processes_sync()',
    'opengeni_private.maintenance_probe_sandbox_workspace_mutation_admissions_sync()',
    'opengeni_private.maintenance_probe_session_background_commands_sync()',
    'opengeni_private.maintenance_probe_session_list_snapshots_sync()',
    'opengeni_private.maintenance_probe_session_system_update_outbox_sync()',
    'opengeni_private.maintenance_probe_session_turns_sync()',
    'opengeni_private.maintenance_probe_session_workflow_wake_outbox_sync()',
    'opengeni_private.maintenance_probe_sessions_sync()',
    'opengeni_private.maintenance_probe_site_auth_connections_sync()',
    'opengeni_private.validate_sandbox_checkpoint_artifact_refs()',
    'opengeni_private.validate_sandbox_checkpoint_refs()'
  ];
  signature text;
  kind text;
  resolved text;
  routine oid;
  current_path text;
  entries text[];
  temp_at integer[];
  statements text[] := ARRAY[]::text[];
  paths text[] := ARRAY[]::text[];
  skipped integer := 0;
  index integer;
  original_path constant text := pg_catalog.current_setting('search_path');
  original_lock_timeout constant text := pg_catalog.current_setting('lock_timeout');
BEGIN
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'no sessions table in schema %', data_schema;
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
  -- Render every name fully qualified before the path changes below.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  FOR signature, kind IN
    SELECT listed.signature, 'definer' FROM pg_catalog.unnest(definers) listed(signature)
    UNION ALL
    SELECT listed.signature, 'helper' FROM pg_catalog.unnest(helpers) listed(signature)
    UNION ALL
    SELECT listed.signature, 'unpinned' FROM pg_catalog.unnest(unpinned) listed(signature)
    UNION ALL
    SELECT listed.signature, 'catalog_schema' FROM pg_catalog.unnest(catalog_schema) listed(signature)
  LOOP
    resolved := pg_catalog.replace(
      signature, '{{schema}}.', pg_catalog.quote_ident(data_schema) || '.');
    routine := pg_catalog.to_regprocedure(resolved);
    IF routine IS NULL THEN
      RAISE WARNING 'owner routine % is missing; left alone', resolved;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = routine AND p.proowner = owner_oid
        AND (kind = 'catalog_schema' OR p.prosecdef = (kind = 'definer'))
        AND (kind <> 'unpinned' OR p.prolang = (
          SELECT language.oid FROM pg_catalog.pg_language language
          WHERE language.lanname = 'plpgsql'))
    ) THEN
      RAISE WARNING '% is no longer % owned by the migration owner; left alone', resolved,
        CASE kind WHEN 'definer' THEN 'a SECURITY DEFINER'
          WHEN 'unpinned' THEN 'a PL/pgSQL SECURITY INVOKER routine'
          WHEN 'helper' THEN 'a SECURITY INVOKER routine' ELSE 'a routine' END;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    SELECT pg_catalog.substr(setting, 13) INTO current_path
    FROM pg_catalog.pg_proc p, pg_catalog.unnest(p.proconfig) setting
    WHERE p.oid = routine AND setting LIKE 'search_path=%';
    IF current_path IS NULL AND kind IN ('helper', 'catalog_schema') THEN
      RAISE WARNING '% no longer pins a search_path; left alone', resolved;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    IF current_path IS NOT NULL THEN
      -- Parse the path as PostgreSQL does: comma-separated, unquoted names
      -- folded to lower case, quoted names taken literally.
      entries := ARRAY(
        SELECT CASE
          WHEN entry ~ '^".*"$'
            THEN pg_catalog.replace(pg_catalog.substr(entry, 2, pg_catalog.length(entry) - 2), '""', '"')
          ELSE pg_catalog.lower(entry)
        END
        FROM pg_catalog.unnest(pg_catalog.regexp_split_to_array(pg_catalog.btrim(current_path), '\s*,\s*'))
          WITH ORDINALITY listed(entry, ordinal)
        ORDER BY listed.ordinal
      );
      IF EXISTS (
        SELECT 1 FROM pg_catalog.unnest(entries) entry
        WHERE entry = '' OR entry ~ '^"' OR entry ~ '"$'
      ) THEN
        RAISE WARNING '% has a search_path this migration cannot parse: %; left alone',
          resolved, current_path;
        skipped := skipped + 1;
        CONTINUE;
      END IF;
      temp_at := ARRAY(
        SELECT listed.ordinal::integer
        FROM pg_catalog.unnest(entries) WITH ORDINALITY listed(entry, ordinal)
        WHERE listed.entry = 'pg_temp'
      );
      CONTINUE WHEN pg_catalog.cardinality(temp_at) = 1
        AND temp_at[1] = pg_catalog.cardinality(entries)
        AND pg_catalog.cardinality(entries) > 1;
      IF pg_catalog.cardinality(temp_at) > 0 THEN
        RAISE WARNING '% lists pg_temp other than once and last: %; left alone',
          resolved, current_path;
        skipped := skipped + 1;
        CONTINUE;
      END IF;
      IF kind = 'catalog_schema' AND entries <> ARRAY['pg_catalog'] THEN
        RAISE WARNING '% no longer pins exactly pg_catalog: %; left alone', resolved, current_path;
        skipped := skipped + 1;
        CONTINUE;
      END IF;
    END IF;
    statements := statements || pg_catalog.format(
      'ALTER ROUTINE %I.%I(%s) SET search_path FROM CURRENT',
      (SELECT n.nspname FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = routine),
      (SELECT p.proname FROM pg_catalog.pg_proc p WHERE p.oid = routine),
      pg_catalog.pg_get_function_identity_arguments(routine)
    );
    paths := paths || CASE
      WHEN current_path IS NULL OR kind = 'catalog_schema'
        THEN pg_catalog.format('pg_catalog, %I, pg_temp', data_schema)
      ELSE current_path || ', pg_temp'
    END;
  END LOOP;
  FOR index IN 1..coalesce(pg_catalog.array_length(statements, 1), 0) LOOP
    PERFORM pg_catalog.set_config('search_path', paths[index], true);
    EXECUTE statements[index];
  END LOOP;
  IF skipped > 0 THEN
    RAISE WARNING '% owner routines were left without pg_temp last; see the warnings above',
      skipped;
  END IF;
  PERFORM pg_catalog.set_config('search_path', original_path, true);
  PERFORM pg_catalog.set_config('lock_timeout', original_lock_timeout, true);
END
$migration$;
