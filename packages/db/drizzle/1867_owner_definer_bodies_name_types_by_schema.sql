-- deployment-mode: rolling
-- Close the temporary-schema hijack on the 27 owner routines that still pin
-- exactly `search_path=pg_catalog` (OWNER_ROUTINES_TEMP_PATH_PENDING in
-- owner-rls-definers-reviewed.ts): 26 SECURITY DEFINER due checks,
-- capability predicates and inventory readers, and one helper they call.
-- With pg_temp not listed, PostgreSQL resolves table, view and type names
-- in the calling session's temporary schema before pg_catalog (functions and
-- operators never). A session that can create temporary objects could put a
-- domain named `uuid` or `text`, whose CHECK runs any function, in place of a
-- type one of these routines names, and have the owner run it.
--
-- 1866 closed this for every other owner routine by listing pg_temp last.
-- These 27 keep exactly `pg_catalog`, because readiness in releases before
-- 1866 (still serving during a rolling deploy) requires exactly that path for
-- them. Instead, each type name these bodies resolve through the path is
-- now written schema-qualified (`::pg_catalog.uuid`, `v pg_catalog.text;`), so
-- no name in them is looked up in the temporary schema at all: every table
-- they read is already qualified, and their regclass literals name a schema.
-- 13 bodies change; the other 14 already name nothing through the path.
--
-- Each routine is recreated from its installed definition
-- (pg_get_functiondef) with exactly the listed text replacements, so the
-- install's own schema names and OIDs in the body stay as they are. CREATE
-- OR REPLACE keeps the routine's OID, owner, grants, comment, signature,
-- return type, volatility, SECURITY DEFINER, its SET clauses (so the path
-- stays exactly `pg_catalog`) and every dependency on it. `pg_catalog.uuid`
-- is the type `uuid` resolved to before, so results are identical.
-- Statements already running keep their plan; later calls use the new body.
--
-- Rerunning changes nothing: a routine whose body already holds every
-- replacement and none of the originals is skipped. A routine that is
-- missing, changed owner, or whose body does not hold each original the
-- listed number of times is left alone with a WARNING rather than blocking
-- the release; the guard test (owner-rls-definer-guard-postgres.test.ts) fails
-- CI on any body in that list that still names a type or table through the
-- path.
--
-- Rolling deploys: readiness never reads routine bodies (it checks name,
-- owner, grants, SECURITY DEFINER and settings), and none of those change.
DO $migration$
DECLARE
  data_schema constant text := pg_catalog.current_schema();
  owner_oid constant oid := (
    SELECT relation.relowner FROM pg_catalog.pg_class relation
    WHERE relation.relname = 'sessions'
      AND relation.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(data_schema))
  );
  -- (routine, original text, replacement, times the original occurs).
  -- `{{schema}}` stands for this install's data schema.
  edits constant text[][] := ARRAY[
    ['opengeni_private.browser_deadline_checkpoint_due_v1()', '::text', '::pg_catalog.text', '1'],
    ['opengeni_private.end_site_session_cancellation(uuid)', '::oid', '::pg_catalog.oid', '1'],
    ['opengeni_private.knowledge_index_due_v1(text,integer)', 'previous text :=', 'previous pg_catalog.text :=', '1'],
    ['opengeni_private.list_exhausted_scheduled_tasks(integer)', 'inventory_id uuid;', 'inventory_id pg_catalog.uuid;', '1'],
    ['opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)', '::text', '::pg_catalog.text', '1'],
    ['opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)', '::regclass', '::pg_catalog.regclass', '5'],
    ['opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)', 'capability_id uuid :=', 'capability_id pg_catalog.uuid :=', '1'],
    ['opengeni_private.list_pending_modal_provider_creates()', '::jsonb', '::pg_catalog.jsonb', '1'],
    ['opengeni_private.list_pending_modal_provider_creates()', '::timestamptz', '::pg_catalog.timestamptz', '2'],
    ['opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)', '::uuid', '::pg_catalog.uuid', '1'],
    ['opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)', '::regclass', '::pg_catalog.regclass', '7'],
    ['opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)', 'capability_id uuid :=', 'capability_id pg_catalog.uuid :=', '1'],
    ['opengeni_private.list_scheduled_task_schedule_reconciliations(integer)', 'inventory_id uuid;', 'inventory_id pg_catalog.uuid;', '1'],
    ['opengeni_private.list_stale_compute_sandbox_enrollments(uuid)', '::text', '::pg_catalog.text', '1'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', '::text', '::pg_catalog.text', '2'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', '::regnamespace', '::pg_catalog.regnamespace', '1'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', '::timestamptz', '::pg_catalog.timestamptz', '1'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', 'inventory_id uuid;', 'inventory_id pg_catalog.uuid;', '1'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', 'sweep_time timestamptz :=', 'sweep_time pg_catalog.timestamptz :=', '1'],
    ['opengeni_private.list_subscription_plan_maintenance_accounts(integer)', 'signup_not_before timestamptz;', 'signup_not_before pg_catalog.timestamptz;', '1'],
    ['opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(bigint)', '::text', '::pg_catalog.text', '2'],
    ['opengeni_private.sandbox_idle_checkpoint_due_v1(bigint)', 'due_before timestamptz;', 'due_before pg_catalog.timestamptz;', '1'],
    ['{{schema}}.site_session_cancellation_capability_active(uuid,uuid,uuid,uuid)', '::uuid', '::pg_catalog.uuid', '2'],
    ['{{schema}}.site_session_cancellation_capability_active(uuid,uuid,uuid,uuid)', '::oid', '::pg_catalog.oid', '1']
  ];
  signature text;
  resolved text;
  routine regprocedure;
  definition text;
  original text;
  replacement text;
  expected integer;
  done boolean;
  changed boolean;
  index integer;
  statements text[] := ARRAY[]::text[];
  skipped integer := 0;
  original_path constant text := pg_catalog.current_setting('search_path');
  original_lock_timeout constant text := pg_catalog.current_setting('lock_timeout');
BEGIN
  IF owner_oid IS NULL THEN
    RAISE EXCEPTION 'no sessions table in schema %', data_schema;
  END IF;
  PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);
  -- Render the definitions with every non-built-in name schema-qualified, and
  -- resolve the recreated headers to the same types.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  FOR signature IN
    SELECT DISTINCT listed.signature
    FROM pg_catalog.generate_subscripts(edits, 1) row_index,
      LATERAL (SELECT edits[row_index][1] AS signature) listed
    ORDER BY listed.signature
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
      SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = routine AND p.proowner = owner_oid
    ) THEN
      RAISE WARNING '% is no longer owned by the migration owner; left alone', resolved;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    definition := pg_catalog.pg_get_functiondef(routine);
    done := true;
    changed := true;
    FOR index IN 1..pg_catalog.array_length(edits, 1) LOOP
      CONTINUE WHEN edits[index][1] <> signature;
      original := edits[index][2];
      replacement := edits[index][3];
      expected := edits[index][4]::integer;
      -- How often each text occurs in the whole definition.
      done := done
        AND pg_catalog.strpos(definition, original) = 0
        AND (pg_catalog.length(definition)
          - pg_catalog.length(pg_catalog.replace(definition, replacement, '')))
          = expected * pg_catalog.length(replacement);
      changed := changed
        AND (pg_catalog.length(definition)
          - pg_catalog.length(pg_catalog.replace(definition, original, '')))
          = expected * pg_catalog.length(original);
    END LOOP;
    CONTINUE WHEN done;
    IF NOT changed THEN
      RAISE WARNING '% no longer has the body this migration expects; left alone', resolved;
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    FOR index IN 1..pg_catalog.array_length(edits, 1) LOOP
      CONTINUE WHEN edits[index][1] <> signature;
      definition := pg_catalog.replace(definition, edits[index][2], edits[index][3]);
    END LOOP;
    statements := statements || definition;
  END LOOP;
  FOREACH definition IN ARRAY statements LOOP
    EXECUTE definition;
  END LOOP;
  IF skipped > 0 THEN
    RAISE WARNING '% owner routines still name types through the search path; see the warnings above',
      skipped;
  END IF;
  PERFORM pg_catalog.set_config('search_path', original_path, true);
  PERFORM pg_catalog.set_config('lock_timeout', original_lock_timeout, true);
END
$migration$;
