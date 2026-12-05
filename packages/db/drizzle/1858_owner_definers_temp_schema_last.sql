-- deployment-mode: rolling
-- Pin pg_temp last on 233 older owner SECURITY DEFINER routines. Without it,
-- PostgreSQL resolves a table or type name in the calling session's temporary
-- schema before any schema on the routine's path, so a session that can
-- create temporary objects could put its own table or view in place of one
-- the routine names and have the owner read or write it.
--
-- Each routine keeps the path it has on this install, with pg_temp appended:
-- `pg_catalog` becomes `pg_catalog, pg_temp`, `"$user", public` becomes
-- `"$user", public, pg_temp`, and so on. Paths captured FROM CURRENT differ
-- between installs, which is why the path is read from the catalog here
-- rather than written out. Every other schema keeps its place, so each name
-- the routine resolves today resolves to the same object; only the temporary
-- schema moves from first to last. The nine routines that pinned no path (and
-- so used the caller's) get pg_catalog, the data schema and pg_temp, which is
-- what the runtime's path resolves their names to.
--
-- Only proconfig changes: no body, owner, ACL, volatility or signature.
-- ALTER FUNCTION locks only the routine's catalog row; statements already
-- planned keep running and later calls use the new setting. A routine that
-- already ends in pg_temp is skipped, so rerunning changes nothing. A missing
-- or changed routine stops the migration rather than being skipped.
--
-- Rolling deploys: readiness in every release that may still be serving
-- accepts the new path of each routine listed here
-- (runtime-posture-compatibility-postgres.test.ts runs those releases' checks
-- against this schema). Those releases still require exactly
-- `pg_catalog` for 44 maintenance probes, due checks and capability
-- predicates, so those are not listed: this release's readiness accepts both
-- forms, and a later migration pins them once production runs it
-- (OWNER_DEFINERS_TEMP_PATH_PENDING in owner-rls-definers-reviewed.ts).
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions'
      AND relation.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema))
  );
  -- `{{schema}}` stands for this install's data schema.
  signatures constant text[] := ARRAY[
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
  signature text;
  routine oid;
  current_path text;
  statements text[] := ARRAY[]::text[];
  paths text[] := ARRAY[]::text[];
  index integer;
  original_path constant text := pg_catalog.current_setting('search_path');
BEGIN
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'no sessions table in schema %', data_schema;
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
  -- Render every name fully qualified before the path changes below.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  FOREACH signature IN ARRAY signatures LOOP
    routine := pg_catalog.to_regprocedure(pg_catalog.replace(
      signature, '{{schema}}.', pg_catalog.quote_ident(data_schema) || '.'));
    IF routine IS NULL THEN
      RAISE EXCEPTION 'owner definer % is missing', signature;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = routine AND p.prosecdef AND p.proowner = owner_oid
    ) THEN
      RAISE EXCEPTION '% is no longer a SECURITY DEFINER owned by the migration owner', signature;
    END IF;
    SELECT pg_catalog.substr(setting, 13) INTO current_path
    FROM pg_catalog.pg_proc p, pg_catalog.unnest(p.proconfig) setting
    WHERE p.oid = routine AND setting LIKE 'search_path=%';
    CONTINUE WHEN current_path ~ '(^|, )pg_temp$';
    IF current_path ~ '(^|, )"?pg_temp"?(,|$)' THEN
      RAISE EXCEPTION '% lists pg_temp before other schemas: %', signature, current_path;
    END IF;
    statements := statements || pg_catalog.format(
      'ALTER FUNCTION %I.%I(%s) SET search_path FROM CURRENT',
      (SELECT n.nspname FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = routine),
      (SELECT p.proname FROM pg_catalog.pg_proc p WHERE p.oid = routine),
      pg_catalog.pg_get_function_identity_arguments(routine)
    );
    paths := paths || CASE
      WHEN current_path IS NULL
        THEN pg_catalog.format('pg_catalog, %I, pg_temp', data_schema)
      ELSE current_path || ', pg_temp'
    END;
  END LOOP;
  FOR index IN 1..coalesce(pg_catalog.array_length(statements, 1), 0) LOOP
    PERFORM pg_catalog.set_config('search_path', paths[index], true);
    EXECUTE statements[index];
  END LOOP;
  PERFORM pg_catalog.set_config('search_path', original_path, true);
END
$migration$;
