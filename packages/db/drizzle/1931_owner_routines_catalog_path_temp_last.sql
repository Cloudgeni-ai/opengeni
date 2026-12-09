-- deployment-mode: rolling
-- Pin pg_temp last on the 27 owner routines that still pin exactly
-- `search_path=pg_catalog`: 26 SECURITY DEFINER due checks, capability
-- predicates and inventory readers, and one helper they call. With pg_temp
-- not listed, PostgreSQL resolves table, view and type names in the calling
-- session's temporary schema before pg_catalog. 1867 already names every type
-- and table in their bodies with its schema, so nothing in them is looked up
-- there today; listing pg_temp last makes that hold for any later body too.
--
-- 1866 left these 27 alone because readiness in releases before it compared
-- their path exactly to `pg_catalog`. Readiness from the release that shipped
-- 1866 (#8521, @opengeni/db 6.46.0) accepts `pg_catalog, pg_temp` as well
-- (pinsCatalogSearchPath), and both the runtime posture baseline and
-- production run such a release, so a rolling deploy can change them now. An
-- install still on @opengeni/db 6.45.1 or older must apply this release in a
-- maintenance window: its old pods would fail readiness once this commits.
-- This release's readiness still accepts both forms.
--
-- Then every other routine the migration owner owns in the data schema or an
-- opengeni_ schema that pins a path without pg_temp once and last gets the
-- same treatment as in 1866: pg_temp appended to the path it has, or, for the
-- maintenance-probe routines older readiness requires to pin exactly
-- `pg_catalog` or `pg_catalog, <data schema>, pg_temp`, the second. On an
-- install where 1866 ran cleanly this finds nothing; it is a second pass for
-- installs where 1866 left a routine alone with a warning. Routines that pin
-- no path are not swept: 1866 reviewed and pinned the definers and PL/pgSQL
-- routines among them, and a SET clause would stop PostgreSQL inlining the
-- SQL helpers.
--
-- Only the search_path entry of proconfig changes; any other setting a
-- routine carries (plan_cache_mode, join_collapse_limit) keeps its value and
-- place. No body, owner, ACL, volatility or signature changes. ALTER ROUTINE
-- locks only the routine's catalog row; statements already planned keep
-- running and later calls use the new setting. A routine whose path already
-- lists pg_temp once and last is skipped, so rerunning changes nothing. A
-- listed routine whose path is no longer exactly `pg_catalog` gets pg_temp
-- appended like any other. A listed routine that is missing, changed owner or
-- pins no path, a probe that no longer pins exactly `pg_catalog`, and any
-- routine whose path lists pg_temp (or a session's own pg_temp_N) anywhere
-- but last or cannot be parsed, is left alone with a WARNING rather than
-- blocking the release; the guard test keeps the migrated catalog in line.
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions'
      AND relation.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema))
  );
  -- `{{schema}}` stands for this install's data schema.
  catalog_only constant text[] := ARRAY[
    '{{schema}}.site_session_cancellation_capability_active(uuid,uuid,uuid,uuid)',
    'opengeni_private.automatic_session_title_fanout_due_v1()',
    'opengeni_private.browser_deadline_checkpoint_due_v1()',
    'opengeni_private.connected_command_output_release_due_v1()',
    'opengeni_private.connected_command_reconciliation_due_v1()',
    'opengeni_private.end_site_session_cancellation(uuid)',
    'opengeni_private.knowledge_index_due_v1(text,integer)',
    'opengeni_private.list_exhausted_scheduled_tasks(integer)',
    'opengeni_private.list_live_modal_sandbox_leases()',
    'opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)',
    'opengeni_private.list_pending_modal_provider_creates()',
    'opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)',
    'opengeni_private.list_scheduled_task_schedule_reconciliations(integer)',
    'opengeni_private.list_stale_compute_sandbox_enrollments(uuid)',
    'opengeni_private.list_subscription_plan_maintenance_accounts(integer)',
    'opengeni_private.maintenance_claim_active(text,text)',
    'opengeni_private.maintenance_title_event_visible(text,uuid)',
    'opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(bigint)',
    'opengeni_private.sandbox_ended_epoch_blockers_due_v1()',
    'opengeni_private.sandbox_idle_checkpoint_due_v1(bigint)',
    'opengeni_private.sandbox_lease_reaper_due_v1()',
    'opengeni_private.session_list_snapshots_expired_v1()',
    'opengeni_private.session_system_update_outbox_due_v1()',
    'opengeni_private.session_workflow_wakes_due_v1()',
    'opengeni_private.site_auth_maintenance_due_v1(bigint)',
    'opengeni_private.subscription_plan_free_anniversary(timestamp with time zone,timestamp with time zone)',
    'opengeni_private.terminal_retained_processes_due_v1()'
  ];
  -- 1866's maintenance-probe routines: exactly `pg_catalog` becomes
  -- `pg_catalog, <data schema>, pg_temp`, the other path older readiness
  -- accepts for them.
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
  listed oid[] := ARRAY[]::oid[];
  probes oid[] := ARRAY[]::oid[];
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
  FOREACH signature IN ARRAY catalog_schema LOOP
    routine := pg_catalog.to_regprocedure(signature);
    IF routine IS NOT NULL THEN
      probes := probes || routine;
    END IF;
  END LOOP;

  FOREACH signature IN ARRAY catalog_only LOOP
    resolved := pg_catalog.replace(
      signature, '{{schema}}.', pg_catalog.quote_ident(data_schema) || '.');
    routine := pg_catalog.to_regprocedure(resolved);
    IF routine IS NULL THEN
      RAISE WARNING 'owner routine % is missing; left alone', resolved;
      skipped := skipped + 1;
    ELSIF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = routine AND p.proowner = owner_oid
    ) THEN
      RAISE WARNING '% is no longer owned by the migration owner; left alone', resolved;
      skipped := skipped + 1;
    ELSE
      listed := listed || routine;
    END IF;
  END LOOP;

  -- The listed routines, and every other owner routine that pins a path.
  FOR routine, resolved, current_path, kind IN
    SELECT p.oid, p.oid::pg_catalog.regprocedure::text,
      (SELECT pg_catalog.substr(setting, 13) FROM pg_catalog.unnest(p.proconfig) setting
        WHERE setting LIKE 'search_path=%'),
      CASE WHEN p.oid = ANY (listed) THEN 'listed'
        WHEN p.oid = ANY (probes) THEN 'probe' ELSE 'pinned' END
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.oid = ANY (listed) OR (
      p.proowner = owner_oid
      AND (n.nspname = data_schema OR n.nspname LIKE 'opengeni\_%')
      AND EXISTS (
        SELECT 1 FROM pg_catalog.unnest(p.proconfig) setting WHERE setting LIKE 'search_path=%')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND d.objid = p.oid AND d.deptype = 'e'))
    ORDER BY 2
  LOOP
    IF current_path IS NULL THEN
      RAISE WARNING '% no longer pins a search_path; left alone', resolved;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    -- Parse the path as PostgreSQL does: comma-separated, unquoted names
    -- folded to lower case, quoted names taken literally.
    entries := ARRAY(
      SELECT CASE
        WHEN entry ~ '^".*"$'
          THEN pg_catalog.replace(pg_catalog.substr(entry, 2, pg_catalog.length(entry) - 2), '""', '"')
        ELSE pg_catalog.lower(entry)
      END
      FROM pg_catalog.unnest(pg_catalog.regexp_split_to_array(pg_catalog.btrim(current_path), '\s*,\s*'))
        WITH ORDINALITY parsed(entry, ordinal)
      ORDER BY parsed.ordinal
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
      SELECT parsed.ordinal::integer
      FROM pg_catalog.unnest(entries) WITH ORDINALITY parsed(entry, ordinal)
      WHERE parsed.entry = 'pg_temp' OR parsed.entry ~ '^pg_temp_[0-9]+$'
    );
    CONTINUE WHEN pg_catalog.cardinality(temp_at) = 1
      AND temp_at[1] = pg_catalog.cardinality(entries)
      AND entries[pg_catalog.cardinality(entries)] = 'pg_temp'
      AND pg_catalog.cardinality(entries) > 1;
    IF pg_catalog.cardinality(temp_at) > 0 THEN
      RAISE WARNING
        '% lists pg_temp other than once and last, or names a pg_temp_N schema: %; left alone',
        resolved, current_path;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    IF kind = 'probe' AND entries <> ARRAY['pg_catalog'] THEN
      RAISE WARNING '% no longer pins exactly pg_catalog: %; left alone', resolved, current_path;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    statements := statements || pg_catalog.format(
      'ALTER ROUTINE %I.%I(%s) SET search_path FROM CURRENT',
      (SELECT n.nspname FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = routine),
      (SELECT p.proname FROM pg_catalog.pg_proc p WHERE p.oid = routine),
      pg_catalog.pg_get_function_identity_arguments(routine)
    );
    -- The paths readiness accepts: `pg_catalog, pg_temp` for the listed
    -- routines, `pg_catalog, <data schema>, pg_temp` for the probes.
    paths := paths || CASE
      WHEN kind = 'listed' AND entries = ARRAY['pg_catalog'] THEN 'pg_catalog, pg_temp'
      WHEN kind = 'probe' THEN pg_catalog.format('pg_catalog, %I, pg_temp', data_schema)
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
