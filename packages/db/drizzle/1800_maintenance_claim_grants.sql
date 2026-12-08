-- deployment-mode: rolling
-- online-safety-exception: unbatched-data: the INSERT SELECT reads only the pg_policy catalog rows of this database, never tenant data.
-- online-safety-exception: constraint-validation: maintenance_claim_capabilities only holds rows of routine calls in progress, so validating the format check scans a handful of rows.
-- online-safety-exception: nonconcurrent-index: maintenance_claim_capabilities only holds rows of routine calls in progress, so the index builds at once under the retried 300 ms lock timeout.
-- One registry for what each maintenance operation may do, so a new
-- operation is a few rows here instead of a new policy on every table it
-- touches (sessions and session_events carried one per operation).
--
-- A SECURITY DEFINER maintenance routine that reads or writes every tenant's
-- rows opens a claim (a maintenance_claim_capabilities row for its own
-- backend and transaction) for its operation. Until now each operation had
-- its own policy per table and command, maintenance_<operation>_<command>,
-- admitting the routines' owner while the claim is open. From here on:
--   maintenance_claim_grants  lists, per operation, the capabilities a claim
--                             grants: '<command>:<schema>.<table>' for
--                             select, insert, update and delete, and
--                             'visibility:<schema>.<table>' to pass a
--                             table's restrictive visibility policies
--                             (sessions, files).
--   maintenance_claim_active  (same signature, owner, ACL and search_path)
--                             also admits a capability granted to a claim
--                             the transaction holds, besides the claim's
--                             own operation as before.
--   zz_maintenance_claim_<command>
--                             one owner-only policy per table and command
--                             (1801-1848), testing its capability, replaces
--                             that table's per-operation policies.
--   maintenance_claim_open    (owner-only) writes the claim of an operation
--                             only when row security applies to the owner on
--                             a table the operation is granted, and returns
--                             its id (NULL otherwise), for the routines that
--                             1852 gives a claim.
-- An operation with no grant admits nothing, so the operation list in
-- maintenance_claim_capabilities' check constraint gives way to a format check
-- (the registry's own): an operation is a lower-case name, never a capability
-- string. A new operation is now a few registry rows; the older pattern of
-- extending that check constraint (1681, 1717) no longer applies. The claim
-- table also gets an index on (backend_pid, transaction_id), which every
-- maintenance_claim_active call looks up: it now runs first in every claim
-- policy, and on an owner without BYPASSRLS claims are written on hot paths.
--
-- The registry starts with what every per-operation policy admits today,
-- read from the catalog (so its rows match this database's tables exactly),
-- and the restrictive session policies' seven operations. It then adds the
-- operations 1852 introduces. The per-table migrations drop a per-operation
-- policy only once its capability is registered and the table's
-- zz_maintenance_claim_ policy for that command exists, in one transaction,
-- so the owner is admitted to exactly the rows it was before.
--
-- Rolling: maintenance_claim_active only answers true more often for
-- capability strings, which no policy of the previous release tests, so every
-- existing policy answers as before. The previous release never reads the
-- registry. The new table and helper are owner-only (no runtime privilege),
-- and the helper is SECURITY INVOKER, so the previous release's readiness
-- accepts them. Every operation the previous release writes passes the format
-- check. Replacing the check and adding the index hold ACCESS EXCLUSIVE on the
-- claim table alone (a row lives there only during one routine call); each
-- attempt waits at most 300 ms for it and a busy table is retried after a
-- short random pause (under 20 s in all). Rerunning changes nothing.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      CREATE TABLE IF NOT EXISTS opengeni_private.maintenance_claim_grants (
        operation text NOT NULL CHECK (operation ~ '^[a-z][a-z0-9_]*$'),
        capability text NOT NULL
          CHECK (capability ~ '^(select|insert|update|delete|visibility):[^:]+$'),
        PRIMARY KEY (operation, capability)
      );
      COMMENT ON TABLE opengeni_private.maintenance_claim_grants IS
        'What a maintenance claim of each operation admits: <command>:<schema>.<table>, or visibility:<schema>.<table> past restrictive visibility policies. Tested by maintenance_claim_active in the owner-only zz_maintenance_claim_ policies.';
      REVOKE ALL ON opengeni_private.maintenance_claim_grants FROM PUBLIC;

      -- Every per-operation policy whose whole test is the claim of one
      -- operation becomes that operation's grant.
      INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
      SELECT DISTINCT matched.parts[1],
        pg_catalog.format('%s:%I.%I',
          CASE policy.polcmd WHEN 'r' THEN 'select' WHEN 'a' THEN 'insert'
            WHEN 'w' THEN 'update' WHEN 'd' THEN 'delete' END,
          namespace.nspname, relation.relname)
      FROM pg_catalog.pg_policy policy
      JOIN pg_catalog.pg_class relation ON relation.oid = policy.polrelid
      JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
      CROSS JOIN LATERAL pg_catalog.regexp_match(
        pg_catalog.pg_get_expr(COALESCE(policy.polqual, policy.polwithcheck), policy.polrelid),
        '^\( SELECT (?:opengeni_private\.)?maintenance_claim_active\(\(CURRENT_USER\)::text, ''([a-z_]+)''::text\) AS maintenance_claim_active\)$'
      ) AS matched(parts)
      WHERE matched.parts IS NOT NULL
        AND namespace.nspname = data_schema
        AND policy.polpermissive
        AND policy.polcmd IN ('r', 'a', 'w', 'd')
        AND (policy.polqual IS NULL OR policy.polwithcheck IS NULL)
      ON CONFLICT DO NOTHING;

      -- The restrictive session visibility policies' escape hatch (1849
      -- rewrites it to test this capability), and the grants of the
      -- operations 1852 adds. A table the owner reads freely already needs
      -- no grant.
      INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
      SELECT grant_row.operation,
        pg_catalog.format('%s:%I.%I', grant_row.command, data_schema, grant_row.relation)
      FROM (VALUES
        ('wakes', 'visibility', 'sessions'),
        ('titles', 'visibility', 'sessions'),
        ('site_auth', 'visibility', 'sessions'),
        ('updates', 'visibility', 'sessions'),
        ('ended_epoch', 'visibility', 'sessions'),
        ('inventory', 'visibility', 'sessions'),
        ('workspace_commands', 'visibility', 'sessions'),
        ('slack_installation', 'select', 'slack_installation_bindings'),
        ('slack_installation', 'select', 'connections'),
        ('slack_interaction_routing', 'select', 'sessions'),
        ('slack_interaction_routing', 'visibility', 'sessions'),
        ('device_enrollment', 'select', 'device_enrollment_requests'),
        ('session_archive', 'select', 'sessions'),
        ('session_archive', 'select', 'session_turns'),
        ('session_archive', 'select', 'session_human_input_requests'),
        ('session_archive', 'select', 'session_goals'),
        ('session_archive', 'select', 'session_system_updates'),
        ('session_archive', 'select', 'session_system_update_outbox'),
        ('session_archive', 'select', 'session_background_commands'),
        ('session_archive', 'select', 'scheduled_tasks'),
        ('session_archive', 'select', 'site_auth_connections'),
        ('session_archive', 'visibility', 'sessions'),
        ('warm_lease_metering', 'select', 'sandbox_leases'),
        ('file_upload_cleanup', 'select', 'file_uploads'),
        ('file_upload_cleanup', 'update', 'file_uploads'),
        ('file_upload_cleanup', 'select', 'files'),
        ('file_upload_cleanup', 'update', 'files'),
        ('file_upload_cleanup', 'visibility', 'files'),
        ('session_content', 'select', 'session_attempt_tool_catalogs'),
        ('session_content', 'select', 'session_attempt_model_context_snapshots'),
        ('session_content', 'select', 'sessions'),
        ('session_content', 'visibility', 'sessions'),
        ('video_generation', 'select', 'video_generation_operations'),
        ('video_generation', 'update', 'video_generation_operations'),
        ('video_generation', 'select', 'video_generation_references'),
        ('video_generation', 'select', 'sessions'),
        ('video_generation', 'visibility', 'sessions'),
        ('title_workflows', 'select', 'session_title_operations'),
        ('title_workflows', 'update', 'session_title_operations'),
        ('title_workflows', 'visibility', 'session_title_operations'),
        ('title_workflows', 'select', 'sessions'),
        ('title_workflows', 'visibility', 'sessions'),
        ('queue_metrics', 'select', 'session_turns'),
        ('queue_metrics', 'select', 'sessions'),
        ('queue_metrics', 'select', 'session_turn_attempts'),
        ('queue_metrics', 'select', 'session_attempt_interruptions'),
        ('queue_metrics', 'select', 'session_events'),
        ('queue_metrics', 'select', 'workspace_inference_controls'),
        ('queue_metrics', 'visibility', 'sessions'),
        ('screenshot_maintenance', 'select', 'retained_screenshot_artifacts'),
        ('screenshot_maintenance', 'update', 'retained_screenshot_artifacts'),
        ('screenshot_maintenance', 'select', 'files'),
        ('screenshot_maintenance', 'visibility', 'files'),
        ('screenshot_maintenance', 'select', 'sessions'),
        ('screenshot_maintenance', 'visibility', 'sessions'),
        ('credit_balances', 'select', 'credit_ledger_entries'),
        ('archived_chat_sandboxes', 'select', 'sandbox_leases'),
        ('archived_chat_sandboxes', 'select', 'sessions'),
        ('archived_chat_sandboxes', 'visibility', 'sessions'),
        ('browser_holds', 'select', 'browser_session_associations')
      ) AS grant_row(operation, command, relation)
      WHERE pg_catalog.to_regclass(pg_catalog.format('%I.%I', data_schema, grant_row.relation)) IS NOT NULL
      ON CONFLICT DO NOTHING;

      CREATE OR REPLACE FUNCTION opengeni_private.maintenance_claim_active(p_actor text, p_operation text)
      RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path TO 'pg_catalog'
      AS $body$
        SELECT p_actor = current_user AND EXISTS (
          SELECT 1 FROM opengeni_private.maintenance_claim_capabilities c
          WHERE c.backend_pid = pg_backend_pid()
            AND c.transaction_id = pg_current_xact_id_if_assigned()
            AND (c.operation = p_operation OR EXISTS (
              SELECT 1 FROM opengeni_private.maintenance_claim_grants g
              WHERE g.operation = c.operation AND g.capability = p_operation
            ))
        )
      $body$;

      CREATE OR REPLACE FUNCTION opengeni_private.maintenance_claim_open(p_operation text)
      RETURNS uuid
      LANGUAGE plpgsql VOLATILE SECURITY INVOKER
      SET search_path TO 'pg_catalog'
      AS $body$
      DECLARE claim_id uuid;
      BEGIN
        -- row_security_active is a catalog check: true for the owner only
        -- while it does not bypass row security, so an owner that does
        -- (production's) writes nothing and assigns no transaction id.
        IF EXISTS (
          SELECT 1 FROM opengeni_private.maintenance_claim_grants g
          WHERE g.operation = p_operation
            AND row_security_active(to_regclass(split_part(g.capability, ':', 2)))
        ) THEN
          claim_id := gen_random_uuid();
          INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
            (claim_id, pg_backend_pid(), pg_current_xact_id(), p_operation);
        END IF;
        RETURN claim_id;
      END
      $body$;
      REVOKE ALL ON FUNCTION opengeni_private.maintenance_claim_open(text) FROM PUBLIC;

      ALTER TABLE opengeni_private.maintenance_claim_capabilities
        DROP CONSTRAINT IF EXISTS maintenance_claim_capabilities_operation_check;
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint existing
        WHERE existing.conrelid = 'opengeni_private.maintenance_claim_capabilities'::regclass
          AND existing.conname = 'maintenance_claim_capabilities_operation_format'
      ) THEN
        ALTER TABLE opengeni_private.maintenance_claim_capabilities
          ADD CONSTRAINT maintenance_claim_capabilities_operation_format
          CHECK (operation ~ '^[a-z][a-z0-9_]*$');
      END IF;
      CREATE INDEX IF NOT EXISTS maintenance_claim_capabilities_backend_transaction_idx
        ON opengeni_private.maintenance_claim_capabilities (backend_pid, transaction_id);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
