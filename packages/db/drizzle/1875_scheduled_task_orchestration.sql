-- deployment-mode: rolling
-- User scheduled tasks on the Postgres orchestrator (docs/postgres-orchestrator.md
-- §2.4 and §3). With OPENGENI_ORCHESTRATOR=postgres a task's schedule is no
-- longer a Temporal Schedule: control workers tick due rows of this table and
-- start each nominal fire as a job whose id is the workflow id Temporal gives
-- that action (`<temporal schedule id>-workflow-<UTC second>Z`).
--
-- scheduled_task_orchestration holds one row per task the orchestrator has
-- taken over (a task without a row is still owned by Temporal):
--   backend               temporal or postgres, the recorded owner; a
--                         handover flips it in one compare-and-set
--   temporal_schedule_id  the task's Temporal schedule id, the fire key prefix
--   applied_schedule, overlap_policy, paused
--                         the schedule as last applied by a sync, like a
--                         Temporal Schedule's spec, policy and state; the
--                         tick reads this copy, never the live task row
--   processed_through, spec_updated_at, buffered_fire_at, remaining_actions
--                         the Temporal scheduler's LastProcessedTime,
--                         UpdateTime, BUFFER_ONE entry and remaining actions
--   running_fire_key      the last started fire, for the overlap policies
--   next_fire_at          when the tick next looks at the row
--   claim_until           a tick's short claim, so ticks do not collide
--   handover              an unfinished handover's resumable state
-- It is a side table rather than columns on scheduled_tasks: that table has
-- many BEFORE UPDATE triggers and change notifications, and the tick writes
-- its row on every fire.
--
-- Ticks on any worker claim due rows across workspaces through
-- claim_due_scheduled_task_fires_v1, and the handover sweep lists tasks owned
-- by the other backend through list_scheduled_task_handover_candidates_v1.
-- Both are SECURITY DEFINER and open a maintenance claim for their own
-- operation (1800), which the owner-only zz_maintenance_claim_ policies admit
-- (created here for the new table; scheduled_tasks and sessions have theirs).
--
-- Rolling: nothing in the previous release reads or writes the table, and
-- with the default OPENGENI_ORCHESTRATOR=temporal no binary does. The table is
-- new (FORCE RLS, workspace isolation), so the previous release's readiness
-- accepts it. The previous release rejects an unknown definer the runtime can
-- execute, so both definers are created without runtime EXECUTE
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES); a later migration grants it once a
-- release that knows them is the previous one. Until then the tick and the
-- sweep report themselves unavailable. Creating the foreign key takes a
-- SHARE ROW EXCLUSIVE lock on scheduled_tasks for an instant (the new table
-- is empty); each attempt of the definer block waits at most 300 ms for any
-- lock and a busy catalog is retried after a short random pause.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE scheduled_task_orchestration (
  task_id uuid PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  backend text NOT NULL CHECK (backend IN ('temporal', 'postgres')),
  temporal_schedule_id text NOT NULL CHECK (length(temporal_schedule_id) BETWEEN 1 AND 512),
  applied_schedule jsonb NOT NULL CHECK (jsonb_typeof(applied_schedule) = 'object'),
  overlap_policy text NOT NULL CHECK (overlap_policy IN ('skip', 'buffer_one', 'allow_all')),
  paused boolean NOT NULL DEFAULT false,
  next_fire_at timestamptz,
  processed_through timestamptz NOT NULL,
  spec_updated_at timestamptz NOT NULL,
  buffered_fire_at timestamptz,
  running_fire_key text CHECK (length(running_fire_key) BETWEEN 1 AND 600),
  remaining_actions integer CHECK (remaining_actions >= 0),
  claim_until timestamptz,
  handover jsonb CHECK (handover IS NULL OR jsonb_typeof(handover) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- The tick's claim: due rows the Postgres orchestrator owns.
CREATE INDEX scheduled_task_orchestration_due_idx
  ON scheduled_task_orchestration (next_fire_at, task_id)
  WHERE backend = 'postgres' AND next_fire_at IS NOT NULL;
COMMENT ON TABLE scheduled_task_orchestration IS
  'Postgres orchestrator state of a scheduled task: owning backend, the applied schedule and the Temporal-scheduler bookkeeping its tick advances (docs/postgres-orchestrator.md §2.4).';

ALTER TABLE scheduled_task_orchestration ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_task_orchestration FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON scheduled_task_orchestration
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE scheduled_task_orchestration FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    -- Older databases can still have default grants for newly created tables.
    EXECUTE format('REVOKE ALL ON TABLE scheduled_task_orchestration FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE scheduled_task_orchestration TO %I',
      application_role);
  END LOOP;
END $$;

DO $migration$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
  target constant regclass := 'scheduled_task_orchestration'::regclass;
  relation_name text;
  owner_role name;
  command text;
  application_role text;
  attempt integer;
BEGIN
  SELECT pg_catalog.format('%I.%I', namespace.nspname, relation.relname) INTO STRICT relation_name
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
  WHERE relation.oid = target;
  SELECT pg_catalog.pg_get_userbyid(routine.proowner) INTO STRICT owner_role
  FROM pg_catalog.pg_proc routine
  WHERE routine.oid = 'opengeni_private.maintenance_claim_active(text,text)'::regprocedure;
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      -- What each new maintenance operation's claim admits (1800).
      INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
      SELECT grant_row.operation,
        pg_catalog.format('%s:%I.%I', grant_row.command, current_schema(), grant_row.relation)
      FROM (VALUES
        ('scheduled_task_fires', 'select', 'scheduled_task_orchestration'),
        ('scheduled_task_fires', 'update', 'scheduled_task_orchestration'),
        ('scheduled_task_handover', 'select', 'scheduled_task_orchestration'),
        ('scheduled_task_handover', 'select', 'scheduled_tasks'),
        ('scheduled_task_handover', 'select', 'sessions'),
        ('scheduled_task_handover', 'visibility', 'sessions')
      ) AS grant_row(operation, command, relation)
      ON CONFLICT DO NOTHING;

      -- The new table's owner-only claim policies, exactly as 1801-1848 shape them.
      FOREACH command IN ARRAY ARRAY['select', 'update'] LOOP
        IF NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy existing
          WHERE existing.polrelid = target
            AND existing.polname = 'zz_maintenance_claim_' || command
        ) THEN
          EXECUTE pg_catalog.format(
            'CREATE POLICY %I ON %s FOR %s TO %I USING ((SELECT '
            'opengeni_private.maintenance_claim_active((CURRENT_USER)::text, %L::text)))',
            'zz_maintenance_claim_' || command, target, pg_catalog.upper(command), owner_role,
            command || ':' || relation_name);
        END IF;
      END LOOP;

      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.claim_due_scheduled_task_fires_v1(p_limit integer, p_lease_seconds integer)
 RETURNS TABLE(account_id uuid, workspace_id uuid, task_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500
    OR p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 5 AND 600
  THEN
    RAISE EXCEPTION 'invalid scheduled task fire claim request';
  END IF;
  maintenance_claim := opengeni_private.maintenance_claim_open('scheduled_task_fires');
  RETURN QUERY
  WITH candidates AS (
    SELECT orchestration.task_id
    FROM {{schema}}.scheduled_task_orchestration AS orchestration
    WHERE orchestration.backend = 'postgres'
      AND orchestration.next_fire_at <= clock_timestamp()
      AND (orchestration.claim_until IS NULL OR orchestration.claim_until <= clock_timestamp())
    ORDER BY orchestration.next_fire_at, orchestration.task_id
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  ), claimed AS (
    UPDATE {{schema}}.scheduled_task_orchestration AS orchestration
    SET claim_until = clock_timestamp() + make_interval(secs => p_lease_seconds)
    FROM candidates
    WHERE orchestration.task_id = candidates.task_id
    RETURNING orchestration.account_id, orchestration.workspace_id, orchestration.task_id
  )
  SELECT claimed.account_id, claimed.workspace_id, claimed.task_id FROM claimed;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END;
$body$;
$definition$, '{{schema}}', data_schema);

      -- Live tasks with a schedule whose recorded owner (Temporal when there
      -- is no row) is not p_backend, or whose handover is unfinished; keyset
      -- pages by task id.
      EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_scheduled_task_handover_candidates_v1(p_backend text, p_after uuid, p_limit integer)
 RETURNS TABLE(account_id uuid, workspace_id uuid, task_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', '{{schema}}', 'opengeni_private', 'pg_temp'
AS $body$
#variable_conflict use_column
DECLARE maintenance_claim uuid;
BEGIN
  IF p_backend IS NULL OR p_backend NOT IN ('temporal', 'postgres')
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500
  THEN
    RAISE EXCEPTION 'invalid scheduled task handover listing request';
  END IF;
  maintenance_claim := opengeni_private.maintenance_claim_open('scheduled_task_handover');
  RETURN QUERY
  SELECT task.account_id, task.workspace_id, task.id
  FROM {{schema}}.scheduled_tasks AS task
  LEFT JOIN {{schema}}.scheduled_task_orchestration AS orchestration
    ON orchestration.task_id = task.id
  WHERE (p_after IS NULL OR task.id > p_after)
    AND (
      orchestration.handover IS NOT NULL
      OR (
        task.deleted_at IS NULL
        AND task.schedule ->> 'type' IS DISTINCT FROM 'manual'
        AND coalesce(orchestration.backend, 'temporal') <> p_backend
      )
    )
  ORDER BY task.id
  LIMIT p_limit;
  IF maintenance_claim IS NOT NULL THEN
    DELETE FROM opengeni_private.maintenance_claim_capabilities claim
    WHERE claim.id = maintenance_claim;
  END IF;
END;
$body$;
$definition$, '{{schema}}', data_schema);

      -- Withheld from the runtime until a release that knows them is the
      -- previous one (DEFERRED_RUNTIME_PRIVATE_ROUTINES).
      REVOKE ALL ON FUNCTION opengeni_private.claim_due_scheduled_task_fires_v1(integer, integer)
        FROM PUBLIC;
      REVOKE ALL ON FUNCTION
        opengeni_private.list_scheduled_task_handover_candidates_v1(text, uuid, integer) FROM PUBLIC;
      FOR application_role IN
        SELECT role_value.rolname
        FROM pg_catalog.jsonb_array_elements_text(
          coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
        ) configured(value)
        JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
        UNION SELECT 'opengeni_app'
          WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
      LOOP
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION opengeni_private.claim_due_scheduled_task_fires_v1(integer, integer) FROM %I',
          application_role);
        EXECUTE pg_catalog.format(
          'REVOKE ALL ON FUNCTION opengeni_private.list_scheduled_task_handover_candidates_v1(text, uuid, integer) FROM %I',
          application_role);
      END LOOP;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
