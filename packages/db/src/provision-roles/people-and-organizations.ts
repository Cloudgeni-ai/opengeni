import { type AppRoleTarget, literal } from "./sql-text";

/** Source sync and Drive citations, personal workspaces, organization membership and sign-in. */
export function peopleAndOrganizationGrants({ role, schema }: AppRoleTarget): string {
  const organizationMembershipLifecycleRoutines = `ARRAY[${[
    "maintain_usage_allowances(integer,integer)",
    "usage_allowance_command(jsonb)",
    // Per-task usage limits: the runtime's only two entry points.
    "maintain_session_usage_limits(integer,integer)",
    "session_usage_limit_command(jsonb)",
    "ensure_external_identity(uuid,text,text)",
    "lookup_external_identity(uuid,text,text,text)",
    "prepare_external_workspace_membership_operation(jsonb)",
    "record_external_workspace_membership_operation(jsonb,jsonb)",
    "get_external_identity_link_reference(uuid,uuid,text)",
    "get_external_identity_link_inventory_references(uuid,uuid[])",
    "list_self_organization_memberships(text)",
    "list_self_organization_invitations(text)",
    "list_self_organization_invitations(text,uuid,integer)",
    "get_self_organization_invitation(text,uuid)",
    "list_organization_members(uuid,text)",
    "list_organization_administration_members(uuid,text)",
    "list_organization_invitations(uuid,text,uuid,integer)",
    "get_organization_administration_overview(uuid,text)",
    "get_workspace_kind(uuid,uuid)",
    "resolve_workspace_codex_subscription_source(uuid,uuid)",
    "capture_legacy_codex_turn_sources(uuid,uuid)",
    "list_organization_workspace_ids(uuid)",
    "list_organization_codex_workspace_ids(uuid)",
    "list_organization_subscription_workspace_ids(uuid)",
    "organization_workspace_command(jsonb)",
    "authorize_organization_shared_workspace_administration(uuid,uuid,text)",
    "resolve_organization_workspace_removal_subject(uuid,text,uuid)",
    "prepare_organization_workspace_member_removal(jsonb)",
    "record_organization_workspace_member_removal(jsonb,uuid,uuid)",
    "create_additional_managed_organization(text,text,text,text,uuid)",
    "create_managed_organization(text,text,text,uuid)",
    "assert_organization_shared_workspace_administrator(uuid,uuid,text)",
    // A workspace's own Who has access page (list who can be added, add,
    // change a role): migrate-then-provision installations need these too.
    "assert_workspace_member_management_candidate(uuid,uuid,text,text)",
    "list_workspace_member_management_candidates(uuid,uuid,text)",
    "open_organization_shared_workspace_administration_capability(uuid,uuid,text)",
    "close_organization_shared_workspace_administration_capability(uuid)",
    "create_organization_shared_workspace(uuid,text,text,text,text,uuid)",
    "upsert_organization_shared_workspace_member(uuid,uuid,text,uuid,text,text,jsonb,boolean)",
    "update_organization_name(uuid,text,text,timestamptz,uuid)",
    "create_organization_invitation_v2(jsonb)",
    "bind_pending_organization_invitations_for_verified_email(text,text)",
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
    "get_organization_invitation_for_administration(uuid,text,uuid)",
    "preflight_organization_user_setup(text)",
    "complete_organization_user_setup(jsonb)",
    "organization_membership_command(jsonb)",
    "prepare_organization_membership_protocol_settlements(jsonb)",
    "assert_active_managed_human_organization_membership(uuid,text)",
    "resolve_workspace_writer_grant_identity(uuid,text)",
    "lock_live_native_original_origin_v2(jsonb)",
    "modal_native_origin_member_read_active(uuid,text)",
    "prepare_workspace_membership_removal_settlements(jsonb)",
    "workspace_membership_removal_command(jsonb)",
    "get_organization_retention_policy(uuid,text)",
    "preview_organization_retention_deletions(uuid,integer)",
    "claim_organization_retention_deletion(uuid,uuid,uuid[])",
    "list_organization_retention_deletion_objects(uuid,uuid,uuid,text,integer)",
    "record_organization_retention_object_deleted(uuid,uuid,uuid,text,text,text,text)",
    "fail_organization_retention_deletion(uuid,uuid,uuid,text)",
    "finalize_organization_retention_deletion(uuid,uuid,uuid,text)",
    "complete_organization_retention_deletion(uuid,uuid,uuid,text)",
  ]
    .map(literal)
    .join(", ")}]`;
  const managedAuthSessionSetRoutines = `ARRAY[${[
    "assert_managed_sign_in_recovery(text,text,uuid,jsonb)",
    "replay_managed_sign_in_method(text,text,jsonb)",
    "mutate_managed_passkey(text,text,jsonb)",
    "claim_managed_sign_in_notification(uuid,text,text,integer)",
    "settle_managed_sign_in_notification(uuid,uuid,text)",
    "get_canonical_human_exact_login_binding(text,text)",
    "managed_auth_session_set_authority_state(text)",
    "managed_auth_session_set_snapshot(text,text,boolean,boolean,boolean)",
    "managed_auth_session_set_bootstrap(text,text,text,text,uuid,text,bigint,bigint)",
    "managed_auth_session_set_begin_transaction(text,text,text,uuid,text,bigint,uuid,bigint,text,text,uuid,uuid,text,timestamp with time zone)",
    "managed_auth_session_set_complete_transaction(text,text,uuid,text,bigint,bigint,uuid,text,text,text)",
    "managed_auth_session_set_mutate(text,text,uuid,text,bigint,bigint,text,uuid,uuid,uuid,text,text)",
    "managed_auth_actor_mutation_fence(text,bigint,uuid)",
    "managed_auth_actor_mutation_lease_acquire(text,bigint,uuid,integer)",
    "managed_auth_actor_mutation_lease_release(text,uuid)",
    "managed_auth_actor_mutation_lease_validate(text,bigint,uuid)",
    "managed_auth_adopted_session_snapshot(text)",
    "managed_auth_isolated_session_reap(integer)",
    "managed_auth_expired_session_set_reap(integer)",
    "managed_auth_session_set_operation_receipt(text,uuid,text,text)",
  ]
    .map(literal)
    .join(", ")}]`;
  const organizationRecoveryRoutines = `ARRAY[${[
    "get_organization_recovery_overview(uuid,text,jsonb,text,text)",
    "organization_recovery_command(jsonb)",
  ]
    .map(literal)
    .join(", ")}]`;
  return `\
    -- Migration 0197 creates this target-schema-local SECURITY DEFINER lock
    -- before opengeni_app may exist. Re-converge only its exact EXECUTE grant
    -- for the supported migrate-then-provision install order; keep PUBLIC
    -- revoked and do not widen table privileges.
    IF to_regprocedure(
      format(
        '%I.knowledge_source_sync_lock_authority(uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.knowledge_source_sync_lock_authority(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.knowledge_source_sync_lock_authority(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0243 adds the exact Google Drive object authorization and
    -- safe-citation projections. Re-converge both capabilities for the same
    -- supported migrate-then-provision order without granting direct mutation
    -- of their append-only ACL evidence tables.
    IF to_regprocedure(
      format(
        '%I.google_drive_file_authorized(uuid,uuid,text,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.google_drive_file_authorized(uuid, uuid, text, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.google_drive_file_authorized(uuid, uuid, text, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.google_drive_document_citation(uuid,uuid,text,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.google_drive_document_citation(uuid, uuid, text, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.google_drive_document_citation(uuid, uuid, text, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.ensure_managed_human_personal_workspace(uuid,text,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.ensure_managed_human_personal_workspace(uuid, text, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.ensure_managed_human_personal_workspace(uuid, text, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ${organizationMembershipLifecycleRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    IF to_regprocedure(format('%I.ensure_canonical_human_identity(text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.ensure_canonical_human_identity(text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.ensure_canonical_human_identity(text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.validate_canonical_human_session(text,text,boolean)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.validate_canonical_human_session(text, text, boolean) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.validate_canonical_human_session(text, text, boolean) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.get_canonical_human_identity_projection(text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_canonical_human_identity_projection(text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_canonical_human_identity_projection(text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.apply_canonical_human_identity_operation(uuid,text,bigint,text,uuid,text,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.apply_canonical_human_identity_operation(uuid, text, bigint, text, uuid, text, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.apply_canonical_human_identity_operation(uuid, text, bigint, text, uuid, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.mutate_managed_sign_in_method(text,text,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mutate_managed_sign_in_method(text,text,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ${managedAuthSessionSetRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ${organizationRecoveryRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
`;
}
