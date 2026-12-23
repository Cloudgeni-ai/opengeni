import { type AppRoleTarget, literal } from "./sql-text";

/** Usage allowances and limits, sign-up signals, the tenancy backfill and connection convergence. */
export function usageAndTenancyGrants({ role, schema }: AppRoleTarget): string {
  return `\
    -- Migration 0301 creates this target-schema capability before
    -- opengeni_app exists on a fresh migrate-then-provision installation. Its
    -- policy is evaluated for ordinary session-list snapshot writes, so the
    -- runtime role must be able to execute the predicate even when no
    -- visibility-transition capability is active. Re-converge the exact ACL
    -- here and keep PUBLIC revoked.
    IF to_regprocedure(
      format('%I.session_visibility_lifecycle_capability_held()', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_lifecycle_capability_held() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_lifecycle_capability_held() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.usage_allowance_command(jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.usage_allowance_capability_active(uuid,uuid) TO PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.usage_allowance_period(jsonb,timestamptz), %I.count_workspace_allowance_debit() FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.capture_usage_allowance_attribution() FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.validate_usage_allowance_config(jsonb), %I.validate_usage_allowance_rule(jsonb), %I.emit_usage_allowance_notifications(uuid,uuid,jsonb,text,timestamptz,text) FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.capture_usage_allowance_period(uuid,uuid,jsonb,timestamptz) FROM %I',${literal(schema)},${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.usage_allowance_members(uuid,uuid), %I.usage_allowance_effective_period(uuid,jsonb,timestamptz) FROM %I',${literal(schema)},${literal(schema)},${literal(role)});
      IF to_regprocedure(format('%I.reverse_video_allowance_refund()', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.reverse_video_allowance_refund() FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.count_unbilled_model_allowance_debit()', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.count_unbilled_model_allowance_debit() FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.count_unbilled_allowance_usage(uuid,uuid,text,bigint,text)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.count_unbilled_allowance_usage(uuid,uuid,text,bigint,text) FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      FOREACH runtime_table IN ARRAY ARRAY['workspace_usage_allowances','workspace_member_allowances',
        'workspace_allowance_grants','workspace_allowance_counters','workspace_allowance_notifications','workspace_allowance_periods',
        'workspace_video_allowance_allocations','usage_allowance_attribution_receipts',
        'workspace_allowance_clear_receipts']
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE opengeni_private.%I FROM %I',runtime_table,${literal(role)});
        EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.%I FROM %I',
          (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
            WHERE attrelid=format('opengeni_private.%I',runtime_table)::regclass
              AND attnum>0 AND NOT attisdropped),runtime_table,${literal(role)});
      END LOOP;
    END IF;
    -- Per-task usage limits: only the command/maintenance entry
    -- points are runtime-callable; helpers and private tables stay owner-only.
    IF to_regprocedure(format('%I.session_usage_limit_command(jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.session_usage_limit_capability_active(uuid,uuid) TO PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.session_usage_limit_state(jsonb,boolean), %I.session_usage_limit_apply_receipt(uuid,uuid,uuid,text,uuid,uuid,bigint,text,text,text), %I.session_usage_limit_import_page(uuid,uuid,uuid,integer), %I.session_usage_limit_import_step(uuid,uuid,uuid,integer), %I.session_usage_limit_meter_amount(numeric,text,numeric,numeric), %I.session_usage_limit_event_amount(jsonb), %I.seed_session_usage_limit_root(), %I.meter_session_usage_limit_event() FROM %I',
        ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      FOREACH runtime_table IN ARRAY ARRAY['session_usage_limit_roots','session_usage_limit_receipts',
        'session_usage_limit_config_receipts','session_usage_limit_capabilities']
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE opengeni_private.%I FROM %I',runtime_table,${literal(role)});
        EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.%I FROM %I',
          (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
            WHERE attrelid=format('opengeni_private.%I',runtime_table)::regclass
              AND attnum>0 AND NOT attisdropped),runtime_table,${literal(role)});
      END LOOP;
    END IF;
    -- Migration 1566's Heedeo signup scoring: the runtime reads the mode and
    -- appends verdicts (deleting only expired ones under the table's policy).
    -- The migration grants this to roles that already exist; converge it for
    -- roles provisioned after it.
    IF to_regclass('opengeni_private.signup_heedeo_mode_revisions') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.signup_heedeo_mode_revisions FROM %I', ${literal(role)});
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.signup_heedeo_mode_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.signup_heedeo_evaluations') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.signup_heedeo_evaluations FROM %I', ${literal(role)});
      EXECUTE format('GRANT INSERT, DELETE ON TABLE opengeni_private.signup_heedeo_evaluations TO %I', ${literal(role)});
    END IF;
    -- Migration 1740's farm signals: a changed schedule or model connection
    -- clears its own organization's evaluation stamp (account-scoped RLS).
    IF to_regclass('opengeni_private.farm_signal_evaluations') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.farm_signal_evaluations FROM %I', ${literal(role)});
      EXECUTE format('GRANT SELECT, DELETE ON TABLE opengeni_private.farm_signal_evaluations TO %I', ${literal(role)});
    END IF;
    -- Migration 0300's tenancy backfill ledger seam has the same shape: its
    -- own conditional GRANT block is skipped whenever opengeni_app does not
    -- yet exist, and these three live in the data schema rather than
    -- opengeni_private, so the blanket sweep above never reaches them.
    -- Re-converge them here so migrate-then-provision matches the reverse
    -- order; without this the "only write path" seam is unreachable on a
    -- green-field database.
    FOR routine_signature IN
      SELECT unnest(ARRAY[
        'open_tenancy_backfill_receipt(uuid, text, text)',
        'record_tenancy_backfill_unresolved(uuid, uuid, text)',
        'complete_tenancy_backfill_receipt(uuid, bigint, bigint, text)'
      ])
    LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature))
        IS NOT NULL
      THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)},
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- Migration 0291's classification assertion seam has the same shape: its
    -- own conditional GRANT block is skipped whenever opengeni_app does not yet
    -- exist, and it lives in the data schema rather than opengeni_private, so
    -- the blanket sweep above never reaches it. (Its inner capability predicate
    -- IS in opengeni_private and is covered by that sweep.)
    IF to_regprocedure(
      format(
        '%I.verify_organization_resource_classification(uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.verify_organization_resource_classification(uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0297's session ownership seams have the same shape: their own
    -- conditional GRANT block is skipped whenever opengeni_app does not yet
    -- exist, and they live in the data schema rather than opengeni_private, so
    -- the blanket sweep above never reaches them. (Their inner capability
    -- predicate IS in opengeni_private and is covered by that sweep.)
    IF to_regprocedure(
      format(
        '%I.classify_organization_session_ownership(uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.classify_organization_session_ownership(uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.backfill_organization_session_ownership(uuid,integer,boolean,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.backfill_organization_session_ownership(uuid, integer, boolean, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0340's bounded connection convergence and repaired parity
    -- seams, the inventory and the membership backfill's two readers also live
    -- in the data schema. Converge their exact grants for the supported
    -- migrate-then-provision order.
    FOREACH routine_signature IN ARRAY ARRAY[
      'classify_organization_connection_authority(uuid,text)',
      'backfill_organization_connection_authority(uuid,integer,boolean)',
      'inspect_organization_connection_authority_convergence(uuid,integer,uuid)',
      'check_organization_tenancy_parity(uuid,integer,integer)',
      'inventory_organization_tenancy(uuid)',
      'list_organization_membership_backfill_anchors(uuid,text[])',
      'list_organization_memberships_without_personal_workspace(uuid,integer,text)'
    ] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature))
        IS NOT NULL
      THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)},
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    IF to_regclass(
      format(
        '%I.connection_authority_convergence_audit_capabilities',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE %I.connection_authority_convergence_audit_capabilities FROM %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
`;
}
