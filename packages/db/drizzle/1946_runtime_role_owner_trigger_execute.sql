-- deployment-mode: rolling
-- contract-step: the previous release is unaffected: no code calls a trigger function, and readiness from the pinned baseline on requires EXECUTE only on the kept list below
-- The runtime role and PUBLIC lose EXECUTE on the trigger functions the
-- migration owner owns in the data schema and the opengeni_ schemas. A
-- trigger fires its function with the rights the function declares whatever
-- the writing role holds, so no write needs that grant. It only lets a role
-- run CREATE TRIGGER with the function on a table of its own.
--
-- Readiness in releases before this one requires the runtime role to hold
-- EXECUTE on the private trigger functions listed below (it reads the grant;
-- the triggers never needed it), so they keep it until a later release.
-- Meanwhile every SECURITY DEFINER trigger function the migration owner owns
-- first refuses to run for a table whose owner lacks the function owner's
-- rights (owns it, is a member of it, or is a superuser), so a grant left in
-- place or restored later lends no owner rights. Every trigger Opengeni
-- creates is on a table the migration owner owns. The body is otherwise
-- unchanged and runs as a nested block; owner, ACL, SET clauses, volatility,
-- comments and triggers stay as they are.
--
-- ensure_workspace_session_activity_revision, which older readiness also
-- requires the runtime role to execute, now accepts only a schema whose
-- workspace_session_activity_revisions table has such an owner. Also revoked:
-- resolve_session_attempt_personal_resources_legacy_0305, an old SECURITY
-- DEFINER overload that only another definer calls, as the owner.
--
-- Only grants to PUBLIC and to the application roles (opengeni_app and
-- opengeni.migration_application_roles) are revoked; the owner keeps its own.
-- Rerunning changes nothing. A SECURITY DEFINER trigger function that cannot
-- be wrapped (not PL/pgSQL, a block that does not end in END, or a trigger on
-- a table whose owner lacks the migration owner's rights) is left as it is with a WARNING,
-- and loses its EXECUTE grants even if listed below. The guard test keeps the
-- migrated catalog in line.
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  data_namespace constant oid := pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema));
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions' AND relation.relnamespace = data_namespace
  );
  -- Trigger functions whose runtime EXECUTE older readiness requires.
  kept constant text[] := ARRAY[
    'opengeni_private.advance_session_execution_context()',
    'opengeni_private.apply_document_authority()',
    'opengeni_private.apply_document_chunk_authority()',
    'opengeni_private.assign_managed_self_organization_owner()',
    'opengeni_private.attached_browser_devices_update_guard()',
    'opengeni_private.bind_connection_authority()',
    'opengeni_private.bound_workspace_control_event()',
    'opengeni_private.browser_identities_update_guard()',
    'opengeni_private.browser_state_artifacts_update_guard()',
    'opengeni_private.browser_state_uploads_update_guard()',
    'opengeni_private.capture_accepted_turn_connection_authorities()',
    'opengeni_private.capture_host_export_root_session()',
    'opengeni_private.capture_scheduled_turn_connection_authorities()',
    'opengeni_private.clear_command_containment_reason()',
    'opengeni_private.clear_context_compaction_pending_attempt()',
    'opengeni_private.clear_context_compaction_pending_turn()',
    'opengeni_private.clear_deadline_forced_admissions()',
    'opengeni_private.clear_subscription_settings_locked_overrides()',
    'opengeni_private.clear_unobservable_command_drain()',
    'opengeni_private.clear_untracked_writer_since()',
    'opengeni_private.codex_cooldown_revision_guard()',
    'opengeni_private.enforce_automatic_session_title_policy_v1()',
    'opengeni_private.enforce_model_connection_access_update()',
    'opengeni_private.enforce_organization_codex_runtime_update()',
    'opengeni_private.enforce_rig_platform_base_only_v1()',
    'opengeni_private.enforce_sandbox_checkpoint_artifact_immutability()',
    'opengeni_private.enforce_sandbox_recovery_protocol_v2()',
    'opengeni_private.enforce_session_inference_claim()',
    'opengeni_private.enqueue_host_session_event_export()',
    'opengeni_private.enqueue_host_usage_event_export()',
    'opengeni_private.enqueue_native_push_for_session_event_v1()',
    'opengeni_private.enqueue_organization_webhook_deliveries_v1()',
    'opengeni_private.enqueue_session_archive_object_deletion()',
    'opengeni_private.enqueue_workspace_webhook_deliveries_v1()',
    'opengeni_private.fence_inbox_execution_context()',
    'opengeni_private.fence_legacy_lossless_content_update()',
    'opengeni_private.fence_new_session_draft_project_provenance_v1()',
    'opengeni_private.fence_session_execution_context()',
    'opengeni_private.fence_slack_bot_post_claim_mode()',
    'opengeni_private.grant_verified_signup_trial_credit()',
    'opengeni_private.guard_activated_tenancy_writer()',
    'opengeni_private.guard_connect_attempt_origin()',
    'opengeni_private.guard_editable_artifact_mutable_state()',
    'opengeni_private.guard_editable_artifact_transaction_child_insert()',
    'opengeni_private.guard_editable_artifact_update()',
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
    'opengeni_private.guard_memory_slack_publication_identity()',
    'opengeni_private.guard_pending_tool_event_output_delete()',
    'opengeni_private.guard_scheduled_admission_diagnostic()',
    'opengeni_private.guard_scheduled_admission_refusal()',
    'opengeni_private.guard_scheduled_run_owner()',
    'opengeni_private.guard_scheduled_task_owner()',
    'opengeni_private.guard_subscription_binding_provider()',
    'opengeni_private.guard_subscription_connection_reference()',
    'opengeni_private.guard_subscription_connection_scope()',
    'opengeni_private.guard_subscription_designation_disconnect()',
    'opengeni_private.guard_subscription_disconnect_admission()',
    'opengeni_private.guard_subscription_disconnect_history()',
    'opengeni_private.guard_subscription_operation_lease_reference()',
    'opengeni_private.guard_subscription_provider_connection_kind()',
    'opengeni_private.guard_subscription_provider_registry()',
    'opengeni_private.guard_subscription_request_history()',
    'opengeni_private.guard_subscription_settings_identity()',
    'opengeni_private.guard_subscription_settings_locked_overrides()',
    'opengeni_private.guard_subscription_turn_session_reference()',
    'opengeni_private.guard_unresolved_provider_create()',
    'opengeni_private.guard_workspace_session_activity_revision()',
    'opengeni_private.immutable_memory_lifecycle_event()',
    'opengeni_private.initialize_workspace_session_activity_revision()',
    'opengeni_private.invalidate_stale_verified_install()',
    'opengeni_private.knowledge_memory_relationship_guard()',
    'opengeni_private.knowledge_memory_row_guard()',
    'opengeni_private.lock_nested_agent_workspace_policy_update()',
    'opengeni_private.mark_session_activity_pending()',
    'opengeni_private.normalize_api_key_credential_kind()',
    'opengeni_private.normalize_legacy_member_connection_read_0516()',
    'opengeni_private.organization_membership_history_immutable()',
    'opengeni_private.preserve_credit_grant_scope()',
    'opengeni_private.prevent_connection_account_intent_mutation()',
    'opengeni_private.prevent_connector_action_request_identity_mutation()',
    'opengeni_private.prevent_personal_connection_authority_mutation()',
    'opengeni_private.prevent_scheduled_task_creator_mutation()',
    'opengeni_private.prevent_session_creator_mutation()',
    'opengeni_private.prevent_session_turn_initiator_mutation()',
    'opengeni_private.prevent_workspace_control_revision_rollback()',
    'opengeni_private.project_context_compaction_event()',
    'opengeni_private.project_inbox_for_session_event_v1()',
    'opengeni_private.queue_detached_retained_screenshot()',
    'opengeni_private.reclaim_finished_subscription_runtime_capabilities()',
    'opengeni_private.refresh_concurrent_capture_takeover()',
    'opengeni_private.reject_document_migration_receipt_mutation()',
    'opengeni_private.reject_editable_artifact_history_mutation()',
    'opengeni_private.reject_memory_slack_immutable_mutation()',
    'opengeni_private.reject_session_turn_prompt_routing_mutation()',
    'opengeni_private.reject_session_turn_surface_mutation()',
    'opengeni_private.reject_skill_config_receipt_mutation()',
    'opengeni_private.reject_unfinalized_session_activity()',
    'opengeni_private.require_session_tenancy_fence()',
    'opengeni_private.reset_subscription_binding_cache_clock()',
    'opengeni_private.session_create_idempotency_guard_insert()',
    'opengeni_private.session_depth_policy_defaults()',
    'opengeni_private.session_depth_snapshot_immutable()',
    'opengeni_private.session_spawn_denials_append_only()',
    'opengeni_private.settle_background_command_from_retained_process()',
    'opengeni_private.stamp_document_index_completion()',
    'opengeni_private.stamp_sandbox_drain_teardown_fence()',
    'opengeni_private.stamp_sandbox_lease_holders_changed()',
    'opengeni_private.stamp_session_workflow_control_revision()',
    'opengeni_private.supervised_command_blocker_guard()',
    'opengeni_private.supervised_command_capture_guard()',
    'opengeni_private.supervised_command_guard()',
    'opengeni_private.supervised_provider_loss_commit_guard()',
    'opengeni_private.sync_external_membership_lifecycle()',
    'opengeni_private.sync_slack_action_handle_tenancy()',
    'opengeni_private.sync_slack_installation_binding()',
    'opengeni_private.validate_editable_artifact_projection()',
    'opengeni_private.validate_editable_artifact_transaction_commit()',
    'opengeni_private.validate_editable_artifact_version_projection()',
    'opengeni_private.validate_sandbox_pty_process_v2()',
    'opengeni_private.validate_sandbox_retained_process_v2()',
    'opengeni_private.validate_session_parent_turn()',
    'opengeni_private.validate_usage_event_execution_context()',
    'opengeni_private.validate_user_resource_grant_action()'
  ];
  guard constant text :=
    E'BEGIN\n'
    '  -- Opengeni: an owner trigger lends its owner''s rights to no other table owner.\n'
    '  IF NOT EXISTS (\n'
    '    SELECT 1 FROM pg_catalog.pg_class relation\n'
    '    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID\n'
    '      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, ''USAGE'')\n'
    '  ) THEN\n'
    '    RAISE EXCEPTION ''trigger % runs only on tables whose owner holds its function''''s rights'', TG_NAME\n'
    '      USING ERRCODE = ''42501'';\n'
    '  END IF;\n';
  owner_schemas oid[];
  application_roles text[];
  application_role text;
  routine record;
  body text;
  definition text;
  unwrapped oid[] := ARRAY[]::oid[];
  revoked integer := 0;
  wrapped integer := 0;
  original_path constant text := pg_catalog.current_setting('search_path');
  original_lock_timeout constant text := pg_catalog.current_setting('lock_timeout');
BEGIN
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'no sessions table in schema %', data_schema;
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
  -- Render every name fully qualified.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);

  SELECT pg_catalog.array_agg(namespace.oid) INTO owner_schemas
  FROM pg_catalog.pg_namespace namespace
  WHERE namespace.oid = data_namespace OR namespace.nspname LIKE 'opengeni\_%';

  SELECT pg_catalog.array_agg(DISTINCT role.rolname::text) INTO application_roles
  FROM pg_catalog.pg_roles role
  WHERE role.rolname = 'opengeni_app'
    OR role.rolname IN (
      SELECT configured.value FROM pg_catalog.jsonb_array_elements_text(
        coalesce(nullif(pg_catalog.current_setting('opengeni.migration_application_roles', true), ''),
          '[]')::pg_catalog.jsonb
      ) configured(value)
    );
  application_roles := coalesce(application_roles, ARRAY[]::text[]);

  -- 1. Every owner SECURITY DEFINER trigger function refuses other owners' tables.
  FOR routine IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure::text AS signature, p.prosrc AS source,
      language.lanname AS language,
      EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger binding
        JOIN pg_catalog.pg_class relation ON relation.oid = binding.tgrelid
        WHERE binding.tgfoid = p.oid
          AND NOT pg_catalog.pg_has_role(relation.relowner, owner_oid, 'USAGE')
      ) AS foreign_table
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_language language ON language.oid = p.prolang
    WHERE p.proowner = owner_oid
      AND p.pronamespace = ANY (owner_schemas)
      AND p.prosecdef
      AND p.prorettype = 'pg_catalog.trigger'::pg_catalog.regtype
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND dependency.objid = p.oid AND dependency.deptype = 'e'
      )
    ORDER BY 2
  LOOP
    IF pg_catalog.starts_with(routine.source, guard) THEN
      CONTINUE;
    END IF;
    body := pg_catalog.rtrim(routine.source, E' \t\r\n');
    definition := pg_catalog.pg_get_functiondef(routine.oid);
    IF routine.foreign_table OR routine.language <> 'plpgsql' OR body ~ '(^|\n)\s*#'
      OR body !~* '(^|\s)END(\s+[a-z_][a-z0-9_]*)?\s*;?$'
      -- The body appears in its definition exactly once, between dollar quotes.
      OR pg_catalog.strpos(definition, routine.source) = 0
      OR pg_catalog.strpos(
        pg_catalog.substr(definition, pg_catalog.strpos(definition, routine.source) + 1),
        routine.source) <> 0
    THEN
      RAISE WARNING 'SECURITY DEFINER trigger function % cannot be wrapped; left as it is',
        routine.signature;
      unwrapped := unwrapped || routine.oid;
      CONTINUE;
    END IF;
    IF pg_catalog.right(body, 1) <> ';' THEN
      body := body || ';';
    END IF;
    EXECUTE pg_catalog.replace(definition, routine.source, guard || body || E'\nEND\n');
    wrapped := wrapped + 1;
  END LOOP;

  -- 2. Revoke what no readiness requires, and any definer left unwrapped.
  FOR routine IN
    SELECT p.oid::pg_catalog.regprocedure::text AS signature
    FROM pg_catalog.pg_proc p
    WHERE p.proowner = owner_oid
      AND p.pronamespace = ANY (owner_schemas)
      AND (
        (p.prorettype IN ('pg_catalog.trigger'::pg_catalog.regtype,
            'pg_catalog.event_trigger'::pg_catalog.regtype)
          AND (NOT (p.oid::pg_catalog.regprocedure::text = ANY (kept))
            OR p.oid = ANY (unwrapped)))
        OR (p.pronamespace = data_namespace
          AND p.proname = 'resolve_session_attempt_personal_resources_legacy_0305')
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND dependency.objid = p.oid AND dependency.deptype = 'e'
      )
      AND (
        EXISTS (
          SELECT 1 FROM pg_catalog.aclexplode(
            coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
          WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
        )
        OR EXISTS (
          SELECT 1 FROM pg_catalog.unnest(application_roles) candidate(name)
          WHERE pg_catalog.has_function_privilege(candidate.name, p.oid, 'EXECUTE')
        )
      )
    ORDER BY 1
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', routine.signature);
    FOREACH application_role IN ARRAY application_roles LOOP
      EXECUTE pg_catalog.format(
        'REVOKE EXECUTE ON FUNCTION %s FROM %I', routine.signature, application_role);
      -- Through a role membership or another grantor's grant, EXECUTE survives.
      IF pg_catalog.has_function_privilege(
        application_role, pg_catalog.to_regprocedure(routine.signature), 'EXECUTE')
      THEN
        RAISE WARNING '% keeps EXECUTE on % through a membership or another grantor',
          application_role, routine.signature;
      END IF;
    END LOOP;
    revoked := revoked + 1;
  END LOOP;

  -- 3. The activity revision seed accepts only a schema whose table has such an owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure(
        'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)')
      AND p.proowner = owner_oid
  ) THEN
    RAISE WARNING 'ensure_workspace_session_activity_revision is missing or not owned by the migration owner; left as it is';
  ELSIF pg_catalog.strpos(
    (SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure(
      'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)')),
    'workspace session activity revisions live in a data schema') = 0
  THEN
    CREATE OR REPLACE FUNCTION opengeni_private.ensure_workspace_session_activity_revision(
      target_schema text, target_workspace_id uuid, target_account_id uuid
    ) RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $function$
DECLARE
  previous_account_id text := current_setting('opengeni.account_id', true);
  previous_workspace_id text := current_setting('opengeni.workspace_id', true);
BEGIN
  -- Only a data schema: one whose revisions table has the owner's rights.
  IF target_schema IS NULL OR pg_catalog.starts_with(target_schema, 'pg_') OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = target_schema
      AND relation.relname = 'workspace_session_activity_revisions'
      AND relation.relkind IN ('r', 'p')
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'workspace session activity revisions live in a data schema'
      USING ERRCODE = '42501';
  END IF;
  -- FORCE RLS applies to supported non-bypass table owners too. Establish only
  -- the row's own trusted scope, then restore the caller's transaction-local
  -- context so structural initialization cannot leak authority downstream.
  PERFORM set_config('opengeni.account_id', target_account_id::text, true);
  PERFORM set_config('opengeni.workspace_id', target_workspace_id::text, true);
  EXECUTE format(
    'INSERT INTO %I.workspace_session_activity_revisions '
    || '(workspace_id, account_id, revision) VALUES ($1, $2, 0) '
    || 'ON CONFLICT (workspace_id) DO NOTHING',
    target_schema
  )
  USING target_workspace_id, target_account_id;
  PERFORM set_config('opengeni.account_id', coalesce(previous_account_id, ''), true);
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace_id, ''), true);
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('opengeni.account_id', coalesce(previous_account_id, ''), true);
  PERFORM set_config('opengeni.workspace_id', coalesce(previous_workspace_id, ''), true);
  RAISE;
END;
$function$;
  END IF;

  PERFORM pg_catalog.set_config('search_path', original_path, true);
  PERFORM pg_catalog.set_config('lock_timeout', original_lock_timeout, true);
  RAISE NOTICE 'owner trigger EXECUTE: % revoked, % definers wrapped, % left as they are',
    revoked, wrapped, pg_catalog.cardinality(unwrapped);
END
$migration$;
