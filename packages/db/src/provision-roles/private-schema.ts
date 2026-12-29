import { DEFERRED_RUNTIME_PRIVATE_ROUTINES } from "../runtime-posture/runtime-routines";
import {
  SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES,
  SUBSCRIPTION_RETIRED_ROUTINES,
  SUBSCRIPTION_RENAMED_ROUTINES,
} from "../runtime-posture/subscription-objects";
import { MAINTENANCE_PROBE_OWNER_ROUTINES } from "../runtime-posture/maintenance-probes";
import { type AppRoleTarget, identifier, literal } from "./sql-text";

/** The `opengeni_private` schema: every routine is granted, then the owner-only ones are taken back. */
export function privateRoutineGrants({ role, schema }: AppRoleTarget): string {
  // Provisioning may run before retirement. Keep the old owner-only ACLs
  // through the same atomic DO statement as the schema-wide EXECUTE grant;
  // a later readiness failure cannot undo a committed privilege exposure.
  // Derive the signatures from the retirement inventory, not a second list
  // of dead names. After retirement these conditional revokes are no-ops.
  const twins = new Set<string>(SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES);
  const retiringOwnerOnlyRoutines = `ARRAY[${[
    ...SUBSCRIPTION_RETIRED_ROUTINES.filter(
      ({ schema: home, signature }) =>
        home !== "target" && !twins.has(signature) && !signature.endsWith("()"),
    ).map(({ schema: home, signature }) => `${home}.${signature}`),
    ...SUBSCRIPTION_RENAMED_ROUTINES.map(({ schema: home, from }) => `${home}.${from}`),
  ]
    .map(literal)
    .join(", ")}]::text[]`;
  return `\
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL PRIVILEGES ON TABLES FROM %I',
      owner_role,
      ${literal(schema)},
      ${literal(role)}
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I',
      owner_role,
      ${literal(schema)},
      ${literal(role)}
    );
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'opengeni_private') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA opengeni_private TO %I', ${literal(role)});
    EXECUTE format('REVOKE CREATE ON SCHEMA opengeni_private FROM %I', ${literal(role)});
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA opengeni_private TO %I', ${literal(role)});
    FOREACH routine_signature IN ARRAY ARRAY[${MAINTENANCE_PROBE_OWNER_ROUTINES.map(literal).join(",")} ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- Deferred definers stay withheld until the previous release knows them
    -- (DEFERRED_RUNTIME_PRIVATE_ROUTINES; empty when none is withheld).
    FOREACH routine_signature IN ARRAY ARRAY[${DEFERRED_RUNTIME_PRIVATE_ROUTINES.map(literal).join(",")} ]::text[] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- An upgraded provisioner can run before migrations. Do not start a
    -- worker on an earlier implementation of the Spend fold. Keep this in
    -- the same transaction as the schema-wide grant above.
    IF to_regprocedure('opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)') IS NOT NULL THEN
      IF to_regclass(format('%I.schema_migrations', ${literal(schema)})) IS NOT NULL THEN
        SELECT EXISTS (SELECT 1 FROM ${identifier(schema)}.schema_migrations
          WHERE name = '2317_insights_usage_charge_rollups_runtime_grant.sql') INTO spend_fold_granted;
      END IF;
      IF NOT spend_fold_granted THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean) FROM %I', ${literal(role)});
      END IF;
    END IF;
    FOREACH routine_signature IN ARRAY ${retiringOwnerOnlyRoutines} LOOP
      IF to_regprocedure(routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ARRAY[
      'subscription_connection_visible(uuid,uuid,uuid,text,text,uuid,text,text)',
      'authorize_subscription_ownerless_session_access(uuid,uuid,uuid,uuid)',
      'authorize_subscription_personal_placement_access(uuid,uuid,uuid,uuid,text,uuid,bigint,text,text)',
      'subscription_codex_refresh_write_allowed(uuid,uuid,uuid)',
      'resolve_subscription_codex_apps_designation(uuid,uuid)',
      'read_subscription_codex_apps_credential(uuid,uuid,uuid)',
      'begin_subscription_codex_apps_refresh(uuid,uuid,uuid)',
      'persist_subscription_codex_apps_refresh(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'fail_subscription_codex_apps_refresh(uuid,uuid,uuid,bigint,text)',
      'subscription_codex_reset_authority(uuid,uuid,uuid,text)',
      'subscription_codex_reset_credit_fence(uuid,uuid,uuid,text,text,uuid)',
      'subscription_codex_owner_capability_held(uuid,text[],text,uuid,boolean)',
      'subscription_codex_owner_membership_held(uuid,uuid)',
      'subscription_core_owner_capability_held(text,uuid,text[],text,uuid,boolean)',
      'subscription_core_owner_membership_held(uuid,uuid)',
      'subscription_core_refresh_write_allowed(text,uuid,uuid,uuid)',
      'begin_subscription_core_refresh(text,uuid,uuid,uuid,uuid,text,text,uuid,text,bigint)',
      'persist_subscription_core_refresh(text,uuid,uuid,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'persist_subscription_core_refresh_with_plan(text,uuid,uuid,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz,text)',
      'fail_subscription_core_refresh(text,uuid,uuid,uuid,uuid,uuid,bigint,text)',
      'quarantine_subscription_core_connection(text,uuid,uuid,uuid,uuid,uuid,text,bigint,bigint,text,text,timestamptz)',
      'recover_subscription_core_connection_health(text,uuid,uuid,uuid,uuid)',
      'subscription_core_acceptance_authority_v2(text,uuid,uuid,uuid,text)',
      'subscription_core_task_authority_v2(text,uuid,uuid,uuid,text)',
      'subscription_core_revision_authority_v2(uuid,uuid,uuid,bigint)',
      'read_subscription_core_connection_credential(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'begin_subscription_core_connection_refresh(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'persist_subscription_core_connection_refresh(text,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'fail_subscription_core_connection_refresh(text,uuid,uuid,uuid,bigint,text)',
      'connect_subscription_core_personal(text,uuid,uuid,text,text,text,text,text,jsonb,timestamptz,timestamptz,text,text,text)',
      'connect_subscription_core_personal(text,uuid,uuid,text,text,text,text,text,jsonb,timestamptz,timestamptz,text,text,text,text)',
      'subscription_authority_carrier_inserted_now(text,uuid,uuid,bigint)',
      'disconnect_subscription_core_connection(text,uuid,uuid,text,uuid)',
      'manage_subscription_core_personal(text,uuid,uuid,text,uuid,text,text,boolean,integer)',
      'subscription_core_personal_connections(text,uuid,uuid,text)',
      'subscription_core_personal_connection_versions(text,uuid,uuid,text)',
      'subscription_core_personal_sharing(text,uuid,text,uuid,integer)',
      'read_subscription_core_owned_connection_credential(text,uuid,uuid,text,uuid)',
      'begin_subscription_core_owned_connection_refresh(text,uuid,uuid,text,uuid)',
      'record_subscription_core_owned_connection_quota(text,uuid,uuid,text,uuid,bigint,bigint,jsonb,timestamptz)',
      'subscription_core_reach(text,uuid,uuid)',
      'set_subscription_core_reach(text,uuid,uuid,boolean,boolean)',
      'set_subscription_core_reach_allocator(text,uuid,uuid,boolean)',
      'subscription_provider_cutover_committed(text)',
      'copy_subscription_authority_compat(text,text,uuid,uuid,bigint)',
      'read_subscription_authority_compat(text,text,uuid,uuid,bigint)',
      'subscription_authority_compat_providers()',
      'subscription_organization_admin(uuid)',
      'subscription_people_assignment_visible(uuid,uuid,uuid,text,text)',
      'subscription_person_preference_visible(uuid,uuid,text,text)',
      'subscription_apps_designation_allowed(uuid,uuid,uuid)',
      'subscription_apps_designation_manage_allowed(uuid,uuid,uuid)',
      'authorize_subscription_service_session_access(uuid,uuid,uuid,uuid,text)'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.%s TO %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- The Codex Apps designation target helper returns a full connection row;
    -- only its owner-run callers may execute it, never the runtime role.
    IF to_regprocedure('opengeni_private.subscription_codex_apps_designation_target(uuid,uuid)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.subscription_codex_apps_designation_target(uuid,uuid) FROM %I',
        ${literal(role)}
      );
    END IF;
    -- M3 PR 3b: the capability internals and the revision-authority trigger
    -- function are owner-only. Migration 0707: the neutral writers' caller
    -- check, capability internals and connection target are owner-only.
    -- Migration 0713: the provider-keyed auto-assignment apply path is
    -- owner-only.
    -- Triggers fire without the caller holding EXECUTE.
    FOREACH routine_signature IN ARRAY ARRAY[
      'grant_subscription_codex_owner_capability(text,uuid,uuid,text,uuid)',
      'drop_subscription_codex_owner_capabilities(uuid)',
      'derive_scheduled_revision_subscription_authority()',
      'subscription_core_writer_context(text,uuid,uuid,text)',
      'grant_subscription_core_owner_capability(text,text,uuid,uuid,text,uuid)',
      'drop_subscription_core_owner_capabilities(text,uuid)',
      'subscription_core_connection_target(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'apply_subscription_core_auto_assignments(text,uuid,uuid,boolean)',
      -- Migration 0716: the authority marker and compatibility guards,
      -- resolvers and deferred check are owner-only.
      'stamp_subscription_authority_inserted_at()',
      'keep_subscription_authority_inserted_at()',
      'subscription_authority_compat_entry_valid(jsonb)',
      'guard_subscription_authority_compat()',
      'subscription_compat_turn_human(uuid,uuid)',
      'subscription_compat_v2_has_entry(jsonb,text)',
      'subscription_compat_receiver_source(uuid,uuid)',
      'subscription_compat_delivery_sources(uuid,uuid,uuid,uuid,text)',
      'subscription_compat_compaction_source(uuid,uuid)',
      'subscription_compat_scheduled_source(uuid,uuid)',
      'subscription_compat_carrier_sources(text,uuid,uuid,bigint)',
      'subscription_compat_carrier_state(text,uuid,uuid,bigint)',
      'subscription_compat_record(text,text,uuid,uuid,bigint)',
      'subscription_compat_expected(text,timestamptz,uuid,text,uuid,bigint,text)',
      'subscription_compat_carrier_expected(text,timestamptz,text,uuid,uuid,bigint)',
      'subscription_compat_enter_scope(uuid,uuid)',
      'subscription_compat_leave_scope(text[])',
      'subscription_compat_effective(text,text,uuid,uuid,bigint)',
      'enforce_subscription_authority_compat()',
      -- Migration 0717: the fences' helpers are owner-only.
      'subscription_v2_copy_matches(jsonb,jsonb)',
      'subscription_scheduled_firing_v2(uuid,uuid,uuid,bigint)',
      'subscription_personal_entry_serviceable(uuid,jsonb)',
      'subscription_scheduled_run_personal_entries(uuid,uuid,uuid)'
    ] LOOP
      IF to_regprocedure('opengeni_subscription_internal.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION opengeni_subscription_internal.%s FROM %I',
          routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    -- The drained cutover uses private routines: no previous binary remains.
    -- Migration 0751 gives the plan-change and auto-assignment trigger
    -- functions provider-free names.
    FOREACH routine_signature IN ARRAY ARRAY[
      'subscription_codex_cutover_v1_active()',
      'seed_subscription_codex_cutover()',
      'record_subscription_core_plan_change()',
      'keep_subscription_codex_cutover_identity()',
      'auto_assign_subscription_core_workspace()',
      'auto_assign_subscription_core_personal_workspace()'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- This exact content-free repair inventory shares the existing global
    -- wake dispatcher's authority. Converge custom-role and migrate-then-
    -- provision installs without opening a generic owner/posture exception.
    IF to_regprocedure('opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) OWNER TO %I',
        (SELECT pg_get_userbyid(proowner) FROM pg_proc
          WHERE oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure));
      REVOKE ALL ON FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) FROM PUBLIC;
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) TO %I', ${literal(role)});
    END IF;
    IF to_regprocedure('opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) OWNER TO %I',
        (SELECT pg_get_userbyid(proowner) FROM pg_proc
          WHERE oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure));
      REVOKE ALL ON FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) FROM PUBLIC;
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) TO %I', ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[
      'opengeni_private.list_subscription_plan_maintenance_accounts(integer)',
      'opengeni_private.subscription_plan_free_anniversary(timestamp with time zone,timestamp with time zone)',
      'opengeni_private.list_exhausted_scheduled_tasks(integer)',
      'opengeni_private.list_scheduled_task_schedule_reconciliations(integer)',
      format('%I.scheduled_task_is_exhausted(uuid)', ${literal(schema)})
    ] LOOP
      IF to_regprocedure(routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- Read-only maintenance work checks (0730, 0732) carry exactly the authority of
    -- the claim each one previews: same owner, no PUBLIC, runtime EXECUTE.
    DECLARE
      work_probe record;
    BEGIN
      FOR work_probe IN
        SELECT * FROM (VALUES
          ('opengeni_private.session_workflow_wakes_due_v1()',
            'opengeni_private.claim_session_workflow_wakes(integer)'),
          ('opengeni_private.automatic_session_title_fanout_due_v1()',
            'opengeni_private.claim_automatic_session_title_fanout_v1(integer)'),
          ('opengeni_private.knowledge_index_due_v1(text,integer)',
            format('%I.knowledge_index_claim(text,integer,integer)', ${literal(schema)})),
          ('opengeni_private.site_auth_maintenance_due_v1(bigint)',
            'opengeni_private.claim_site_auth_maintenance(bigint,integer)'),
          ('opengeni_private.sandbox_lease_reaper_due_v1()',
            'opengeni_private.reap_sandbox_leases(bigint,bigint,bigint,bigint)'),
          ('opengeni_private.sandbox_idle_checkpoint_due_v1(bigint)',
            'opengeni_private.list_idle_checkpoint_candidates(integer,bigint)'),
          ('opengeni_private.browser_deadline_checkpoint_due_v1()',
            'opengeni_private.list_browser_deadline_checkpoints(integer)'),
          ('opengeni_private.session_system_update_outbox_due_v1()',
            'opengeni_private.claim_session_system_update_outbox_v2(integer)'),
          ('opengeni_private.session_list_snapshots_expired_v1()',
            'opengeni_private.reap_expired_session_list_snapshots(integer)'),
          ('opengeni_private.connected_command_reconciliation_due_v1()',
            'opengeni_private.claim_connected_machine_background_commands(uuid,integer,bigint,timestamp with time zone)'),
          ('opengeni_private.connected_command_output_release_due_v1()',
            'opengeni_private.claim_connected_command_output_releases(uuid,integer,bigint,timestamp with time zone)'),
          ('opengeni_private.terminal_retained_processes_due_v1()',
            'opengeni_private.claim_terminal_retained_processes(uuid,integer,bigint)'),
          ('opengeni_private.sandbox_ended_epoch_blockers_due_v1()',
            'opengeni_private.list_sandbox_ended_epoch_blockers(integer)'),
          ('opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(bigint)',
            'opengeni_private.claim_sandbox_checkpoint_artifacts(uuid,integer,bigint)')
        ) AS probes(signature, claim)
      LOOP
        IF to_regprocedure(work_probe.signature) IS NOT NULL
          AND to_regprocedure(work_probe.claim) IS NOT NULL THEN
          EXECUTE format('ALTER FUNCTION %s OWNER TO %I', work_probe.signature,
            (SELECT pg_get_userbyid(proowner) FROM pg_proc
              WHERE oid = to_regprocedure(work_probe.claim)));
          EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', work_probe.signature);
          EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', work_probe.signature, ${literal(role)});
        END IF;
      END LOOP;
    END;
`;
}

/** Tables in `opengeni_private` that the runtime may read, or reach only through a routine. */
export function privateTableGrants({ role, schema }: AppRoleTarget): string {
  return `\
    IF to_regclass('opengeni_private.session_import_batches') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.session_import_batches FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.session_import_batches FROM %I',
        (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
          WHERE attrelid='opengeni_private.session_import_batches'::regclass AND attnum>0 AND NOT attisdropped),
        ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.session_import_batches FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.modal_inventory_read_capabilities') IS NOT NULL THEN
      -- Inventory is the only capability mint. Reprovisioning must repair
      -- accidental table and column grants, never expose its private ledger.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.modal_inventory_read_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (backend_pid, transaction_id, data_schema) ON TABLE opengeni_private.modal_inventory_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.modal_inventory_read_capabilities FROM PUBLIC;
      REVOKE ALL (backend_pid, transaction_id, data_schema) ON TABLE opengeni_private.modal_inventory_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.list_live_modal_sandbox_leases() FROM PUBLIC;
      IF to_regprocedure('opengeni_private.list_pending_modal_provider_creates()') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.list_pending_modal_provider_creates() FROM PUBLIC;
      END IF;
      IF to_regprocedure('opengeni_private.list_stale_compute_sandbox_enrollments(uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.list_stale_compute_sandbox_enrollments(uuid) FROM PUBLIC;
      END IF;
    END IF;
    IF to_regclass('opengeni_private.modal_native_origin_read_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM %I',
        (SELECT string_agg(quote_ident(attname), ',') FROM pg_attribute
          WHERE attrelid='opengeni_private.modal_native_origin_read_capabilities'::regclass AND attnum>0 AND NOT attisdropped), ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname), ',') FROM pg_attribute
          WHERE attrelid='opengeni_private.modal_native_origin_read_capabilities'::regclass AND attnum>0 AND NOT attisdropped));
    END IF;
    IF to_regclass('opengeni_private.sandbox_recovery_rollout') IS NOT NULL THEN
      -- Migration may precede this role's creation. Converge only read access;
      -- runtime identities and PUBLIC never receive recovery activation writes.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.sandbox_recovery_rollout FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (singleton, consent_enabled, release_evidence) ON TABLE opengeni_private.sandbox_recovery_rollout FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.sandbox_recovery_rollout FROM PUBLIC;
      REVOKE ALL (singleton, consent_enabled, release_evidence) ON TABLE opengeni_private.sandbox_recovery_rollout FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.sandbox_recovery_rollout TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.credit_promotion_policy_revisions') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.credit_promotion_policy_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.credit_promotion_policy_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.credit_promotion_policy_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.subscription_plan_catalog_revisions') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.subscription_plan_catalog_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.subscription_plan_catalog_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.subscription_plan_catalog_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.verified_signup_trial_switch_revisions') IS NOT NULL THEN
      -- Read-only for the operator gauge. Only the owner-only audited setter
      -- appends revisions; runtime identities and PUBLIC never write them.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.verified_signup_trial_switch_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.verified_signup_trial_switch_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.verified_signup_trial_switch_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.managed_auth_new_signups_switch_revisions') IS NOT NULL THEN
      -- Read-only so the API can decide each sign-up. Only the owner-only
      -- audited setter appends revisions; runtime identities and PUBLIC never write them.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.organization_usage_read_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_usage_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_usage_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.organization_usage_summary(uuid,timestamptz,timestamptz,text,uuid,boolean) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.organization_model_usage_summary(uuid,timestamptz,timestamptz,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.organization_model_usage_summary(uuid,timestamptz,timestamptz,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.visible_workspace_insights_model_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.visible_workspace_insights_model_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.complete_workspace_insights_usage_projection(uuid,timestamptz,timestamptz,text[])') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.complete_workspace_insights_usage_projection(uuid,timestamptz,timestamptz,text[]) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.workspace_insights_amount_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.workspace_insights_amount_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.private_scheduled_task_summaries(uuid,uuid,text,uuid,timestamptz,integer)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.private_scheduled_task_summaries(uuid,uuid,text,uuid,timestamptz,integer) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.pause_private_scheduled_task(uuid,uuid,text,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_scoped_calls_rows(uuid,uuid,timestamptz,timestamptz,jsonb,timestamptz,uuid,integer,uuid[],boolean) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_raw_amount_inputs(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_usage_payer(text,text), opengeni_private.insights_usage_filter(jsonb,jsonb) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.insights_site_usage(uuid,uuid,timestamptz,timestamptz,text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.insights_site_usage(uuid,uuid,timestamptz,timestamptz,text) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.site_session_cancellation_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.site_session_cancellation_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.site_session_cancellation_capabilities FROM %I',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.site_session_cancellation_capabilities'::regclass AND attnum>0 AND NOT attisdropped), ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.site_session_cancellation_capabilities FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.site_session_cancellation_capabilities FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.site_session_cancellation_capabilities'::regclass AND attnum>0 AND NOT attisdropped));
      REVOKE ALL ON FUNCTION opengeni_private.begin_site_session_cancellation(uuid,uuid,uuid,uuid),
        opengeni_private.end_site_session_cancellation(uuid) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_allowance_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_allowance_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (backend_pid,transaction_id,data_schema,account_id,workspace_id) ON TABLE opengeni_private.usage_allowance_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_allowance_capabilities FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_maintenance_due') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_maintenance_due FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (data_schema,kind,workspace_id,source_id,due_at,account_id,seen_membership_revision,membership_ready) ON TABLE opengeni_private.usage_maintenance_due FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_maintenance_due FROM PUBLIC;
      REVOKE ALL (data_schema,kind,workspace_id,source_id,due_at,account_id,seen_membership_revision,membership_ready) ON TABLE opengeni_private.usage_maintenance_due FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_allowance_membership_changes') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_allowance_membership_changes FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (data_schema,account_id,revision,changed_at) ON TABLE opengeni_private.usage_allowance_membership_changes FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_allowance_membership_changes FROM PUBLIC;
      REVOKE ALL (data_schema,account_id,revision,changed_at) ON TABLE opengeni_private.usage_allowance_membership_changes FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.session_file_attachments') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.session_file_attachments, opengeni_private.session_file_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.session_file_attachments, opengeni_private.session_file_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.session_file_read_allowed(uuid,uuid,uuid), opengeni_private.accept_session_file_attachments(uuid,uuid,uuid,uuid,text,uuid[]), opengeni_private.read_session_file_attachments(uuid,uuid,uuid,integer,uuid[],jsonb) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.sandbox_file_publications') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.sandbox_file_publications FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.sandbox_file_publications FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.record_sandbox_file_publication(uuid,uuid,uuid,uuid) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.list_sandbox_file_publications(uuid,uuid,jsonb) FROM PUBLIC;
      IF to_regprocedure('opengeni_private.file_private_to_another(uuid,uuid,uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.file_private_to_another(uuid,uuid,uuid) FROM PUBLIC;
      END IF;
    END IF;
    IF to_regclass('opengeni_private.artifact_catalog_pins') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.artifact_catalog_pins FROM %I', ${literal(role)});
      -- Table revocation does not remove column ACLs. Reconcile every current
      -- column for both the runtime and PUBLIC, including future additions.
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.artifact_catalog_pins FROM %I',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.artifact_catalog_pins'::regclass AND attnum>0 AND NOT attisdropped),
        ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.artifact_catalog_pins FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.artifact_catalog_pins FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.artifact_catalog_pins'::regclass AND attnum>0 AND NOT attisdropped));
      REVOKE ALL ON FUNCTION opengeni_private.update_artifact_pin(uuid,uuid,text,text,boolean),
        opengeni_private.list_artifact_pins(uuid,uuid),
        opengeni_private.list_sandbox_file_publications_pinned(uuid,uuid,jsonb) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.slack_file_upload_operations') IS NOT NULL THEN
      -- Ordinary RLS repositories own the upload CAS, not owner capabilities.
      -- Never allow deletion/truncation to erase its durable completion fence.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.slack_file_upload_operations FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.slack_file_upload_operations FROM PUBLIC;
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE opengeni_private.slack_file_upload_operations TO %I', ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.guard_slack_file_upload_operation() FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.guard_slack_file_upload_operation() FROM PUBLIC', ${literal(schema)});
    END IF;
    IF to_regclass('opengeni_private.scheduled_slack_bot_messages') IS NOT NULL THEN
      -- Prepared scheduled bot posts are reachable only through their two
      -- capabilities, so a saved destination can never be rewritten directly.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.scheduled_slack_bot_messages FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.scheduled_slack_bot_messages FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.prepare_scheduled_slack_bot_message(uuid,uuid,uuid,uuid,uuid,integer,text,text,text) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.read_scheduled_slack_bot_message(uuid,uuid,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.organization_signup_use_cases') IS NOT NULL THEN
      -- A signup answer is reachable only through its record capability, so a
      -- stored answer can be neither rewritten nor read for another tenant.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_signup_use_cases FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_signup_use_cases FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.record_organization_signup_use_case(uuid,text,text) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.organization_signup_current_use_cases') IS NOT NULL THEN
      -- The person's current signup answer (1007): ordinary row access under
      -- FORCE RLS to the tenant, never DELETE or schema authority.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_signup_current_use_cases FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_signup_current_use_cases FROM PUBLIC;
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE opengeni_private.organization_signup_current_use_cases TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.organization_slack_bot_access') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_slack_bot_access FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_slack_bot_access FROM PUBLIC;
      REVOKE ALL ON FUNCTION
        opengeni_private.set_organization_slack_bot_access(uuid,uuid,uuid,text,boolean),
        opengeni_private.read_organization_slack_bot_access(uuid,uuid,uuid),
        opengeni_private.list_organization_slack_bots(uuid,uuid),
        opengeni_private.prepare_organization_slack_bot_message(uuid,uuid,uuid,uuid,uuid,integer,uuid,bigint,text,text,text),
        opengeni_private.read_organization_slack_bot_message(uuid,uuid,uuid,uuid) FROM PUBLIC;
      -- Selected-workspace access arrived after the base organization bot
      -- table. Historical schema provisioning must use the installed routine
      -- inventory, not migration receipts (upgrade fixtures withhold bodies).
      FOREACH routine_signature IN ARRAY ARRAY[
        'set_slack_bot_workspace_access(uuid,uuid,uuid,text,boolean,uuid[])',
        'read_slack_bot_workspace_access(uuid,uuid,uuid)'
      ] LOOP
        IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        END IF;
      END LOOP;
    END IF;
`;
}

/** Capability checks, title fan-out and settings the runtime calls by exact signature. */
export function privateCapabilityGrants({ role }: AppRoleTarget): string {
  return `\
    FOREACH routine_signature IN ARRAY ARRAY[
      'set_promotion_decision(uuid,text,text,text,jsonb,text,bigint)',
      'set_promotion_enforcement(boolean,text,text,boolean)',
      'evaluate_promotion_abuse(uuid)',
      'set_promotion_detector_mode(text,text)',
      'clear_promotion_hold_with_card(uuid)',
      'set_free_credit_signup_cutoff(timestamptz,text,text,bigint)',
      'set_seat_exempt_email_domains(text[],text,text,bigint)',
      'seat_exempt_email_domains()',
      'seat_exempt_subject(text,text[])',
      'seat_exempt_invitation(text,text,text[])',
      'set_signup_network_velocity(jsonb,text,text,bigint)',
      'evaluate_signup_network_velocity(uuid)',
      'signup_network_velocity_settings(text)',
      'evaluate_signup_denied_network(uuid)',
      'record_signup_owner_session_networks(text,uuid,text)',
      'capture_flagged_owner_session_networks(text,uuid)',
      'capture_all_flagged_owner_session_networks(text)',
      'signup_network_session_hash(text,text)',
      'signup_network_exact_unit(text)',
      'signup_rule_groups(text,uuid)',
      'note_signup_rule_change(text,uuid)',
      'signup_slow_domain_hold(text,uuid)',
      'signup_rule_evaluation_stands(uuid)',
      'signup_rule_owner(text,uuid)',
      'signup_rule_record(text,uuid,text[])',
      'wake_teams_route_for_session_event()',
      'sync_usage_maintenance_due()',
      'arm_usage_allowances_for_membership()',
      'read_sender_connection(uuid,uuid,uuid,text)',
      'validate_mcp_account_bindings(jsonb,jsonb)',
      'fence_mcp_account_bindings()',
      'guard_mcp_operation_immutable()',
      'mcp_operation_command_scoped(jsonb,text,jsonb)',
      'guard_workspace_owned_skill_head_delete()',
      'guard_workspace_owned_skill_history_delete()'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA opengeni_private REVOKE EXECUTE ON FUNCTIONS FROM %I',
      owner_role,
      ${literal(role)}
    );
    IF to_regprocedure('opengeni_private.personal_resource_delegation_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.personal_resource_delegation_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.personal_resource_delegation_capability_active(text) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.scheduled_personal_resource_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.scheduled_personal_resource_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.scheduled_personal_resource_capability_active(text) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.vault_authority_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.vault_authority_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.vault_authority_capability_active(text) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.vault_authority_capabilities FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.session_variable_set_attachments_protocol_v1_active()') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.session_variable_set_attachments_protocol_v1_active()
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.session_variable_set_attachments_protocol_v1_active() TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.scoped_compute_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.scoped_compute_capability_active(text) FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.scoped_compute_capability_active(text) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.scoped_compute_capabilities FROM %I',
        ${literal(role)}
      );
    END IF;
    -- The automatic-title migration helper and policy trigger deliberately
    -- retain role-scoped EXECUTE for pre-policy startup/readiness
    -- compatibility. Both are SECURITY INVOKER and PUBLIC remains revoked; RLS
    -- and the private-table ACL deny app-role enqueue writes, while PostgreSQL
    -- refuses direct trigger calls, so neither grant conveys data authority.
    IF to_regclass('opengeni_private.automatic_session_title_fanout_outbox_v1') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.automatic_session_title_fanout_outbox_v1 FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.enqueue_automatic_session_title_fanout_v1(uuid,uuid,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.enqueue_automatic_session_title_fanout_v1(uuid, uuid, uuid, uuid) TO %I',
        ${literal(role)}
      );
    END IF;
`;
}

/** Effective subscription settings and schedule connector cleanup. */
export function settingsAndCleanupGrants({ role, schema }: AppRoleTarget): string {
  return `\
    IF to_regprocedure(format('%I.subscription_effective_settings(uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.subscription_effective_settings(uuid,uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[
      'complete_temporal_schedule_connector_cleanup(uuid,uuid)',
      'upgrade_temporal_schedule_connector_cleanup(uuid,uuid,text,uuid,text,jsonb,uuid)',
      'complete_workspace_temporal_connector_cleanups(uuid,uuid)'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC',
          routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.%s TO %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
`;
}
