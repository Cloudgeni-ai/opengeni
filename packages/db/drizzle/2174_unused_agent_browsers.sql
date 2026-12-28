-- deployment-mode: rolling
-- online-safety-exception: table-rewrite: now() is stable, so PostgreSQL evaluates the default once and stores it in the catalog (attmissingval); no row is scanned or rewritten, which the test of this migration checks by relfilenode.
-- Lets the control worker remove agents' browsers on Connected Machines that
-- nobody has used for a while (docs/connected-machines.md, "Unused browsers").
-- The clean-up is a deployment setting and off by default.
--
-- browser_sessions.person_last_used_at records when someone other than an
-- agent last used or watched a browser, itself or through the desktop its
-- window is on, or when an agent last used a saved password or passkey in it,
-- because it may still be signed in. NULL means neither, and only such a
-- browser may be removed. Nothing recorded this before, so every
-- existing row gets the time of this migration, which means "unknown, so
-- treated as a person": no browser from before it is ever removed. The
-- constant default stores that without rewriting or scanning the table, and is
-- dropped again in the same transaction, so new rows start as NULL.
--
-- unused_agent_browsers_v1 lists the browsers every rule allows, or checks one
-- of them. It returns ids only and reads private chats too, through its own
-- maintenance claim (1800), because a private chat still in use keeps its
-- browser like any other. It reads the schedules of a workspace once and takes
-- every id they name, in any case, to keep those browsers and the browsers of
-- those chats.
--
-- Rolling: the previous release neither reads nor writes the column, so what
-- its processes do during the rollout is not recorded, also in a browser a new
-- process created. The migration that grants the routine must therefore first
-- mark every browser created before it, like this one does; nothing is removed
-- until then. The previous release's readiness refuses a runtime grant on a definer it
-- does not know, so runtime EXECUTE stays withheld for one release
-- (DEFERRED_RUNTIME_PRIVATE_ROUTINES); until a later migration grants it, the
-- clean-up removes nothing, also where it is turned on. Adding the column
-- holds ACCESS EXCLUSIVE for the length of a catalog change: each attempt
-- waits at most 300 ms for it, and a busy table is retried after a short
-- random pause.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      ALTER TABLE browser_sessions ADD COLUMN person_last_used_at timestamptz DEFAULT now();
      ALTER TABLE browser_sessions ALTER COLUMN person_last_used_at DROP DEFAULT;
      COMMENT ON COLUMN browser_sessions.person_last_used_at IS
        'When someone other than an agent last used or watched this browser, or an agent last used a saved password or passkey in it; NULL when neither happened. On rows from before migration 2174 it is that migration''s time and means: unknown, so treated as a person.';
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;

  INSERT INTO opengeni_private.maintenance_claim_grants (operation, capability)
  SELECT 'unused_browsers',
    pg_catalog.format('%s:%I.%I', grant_row.command, data_schema, grant_row.relation)
  FROM (VALUES
    ('select', 'browser_sessions'),
    ('select', 'browser_session_associations'),
    ('select', 'interaction_operations'),
    ('select', 'auth_runs'),
    ('select', 'scheduled_tasks'),
    ('select', 'sessions'),
    ('visibility', 'sessions')
  ) AS grant_row(command, relation)
  ON CONFLICT DO NOTHING;

  EXECUTE pg_catalog.format($definition$
    CREATE FUNCTION opengeni_private.unused_agent_browsers_v1(
      p_idle_seconds bigint, p_limit integer, p_browser_session_id uuid DEFAULT NULL)
    RETURNS TABLE(account_id uuid, workspace_id uuid, browser_session_id uuid)
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', %1$I, 'pg_temp'
    AS $body$
    #variable_conflict use_column
    DECLARE
      maintenance_claim uuid := opengeni_private.maintenance_claim_open('unused_browsers');
    BEGIN
      RETURN QUERY
      WITH idle AS MATERIALIZED (
        SELECT B.account_id, B.workspace_id, B.id, B.last_used_at
        FROM browser_sessions B
        WHERE (p_browser_session_id IS NULL OR B.id = p_browser_session_id)
          AND B.placement_kind = 'connected_machine'
          AND B.lifecycle IN ('active', 'suspended')
          AND B.last_used_at < clock_timestamp()
            - make_interval(secs => greatest(p_idle_seconds, 86400))
          -- No person ever used, opened or named it, no saved login was used
          -- in it, and it is not a working copy of a saved identity.
          AND B.person_last_used_at IS NULL
          AND B.created_by_subject_id LIKE 'worker:%%'
          AND B.identity_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM interaction_operations O
            WHERE O.workspace_id = B.workspace_id AND O.resource_kind = 'browser_session'
              AND O.resource_id = B.id
              AND ((O.actor_subject_id NOT LIKE 'worker:%%' AND O.actor_subject_id NOT LIKE 'system:%%')
                -- Being started, stopped or ended right now.
                OR O.state IN ('prepared', 'dispatched')))
          -- A sign-in was made in it.
          AND NOT EXISTS (
            SELECT 1 FROM auth_runs R
            WHERE R.workspace_id = B.workspace_id AND R.browser_session_id = B.id)
          -- Every chat that opened or used it is archived or gone.
          AND NOT EXISTS (
            SELECT 1 FROM browser_session_associations A
            JOIN sessions S ON S.workspace_id = A.workspace_id AND S.id = A.session_id
            WHERE A.workspace_id = B.workspace_id AND A.browser_session_id = B.id
              AND S.archived_at IS NULL)
      ), scheduled AS MATERIALIZED (
        -- The chat each schedule reuses and every id it names.
        SELECT T.workspace_id, T.reusable_session_id AS id
        FROM scheduled_tasks T
        WHERE T.deleted_at IS NULL AND T.reusable_session_id IS NOT NULL
          AND T.workspace_id IN (SELECT I.workspace_id FROM idle I)
        UNION
        SELECT T.workspace_id, found.match[1]::uuid
        FROM scheduled_tasks T
        CROSS JOIN LATERAL regexp_matches(
          lower(concat_ws(' ', T.agent_config, T.action, T.metadata)),
          '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'g') found(match)
        WHERE T.deleted_at IS NULL
          AND T.workspace_id IN (SELECT I.workspace_id FROM idle I)
      )
      SELECT I.account_id, I.workspace_id, I.id
      FROM idle I
      -- No schedule names the browser, or reuses or names one of its chats.
      WHERE NOT EXISTS (
          SELECT 1 FROM scheduled N WHERE N.workspace_id = I.workspace_id AND N.id = I.id)
        AND NOT EXISTS (
          SELECT 1 FROM browser_session_associations A
          JOIN scheduled N ON N.workspace_id = A.workspace_id AND N.id = A.session_id
          WHERE A.workspace_id = I.workspace_id AND A.browser_session_id = I.id)
      ORDER BY I.last_used_at, I.id
      LIMIT least(greatest(p_limit, 0), 100);
      IF maintenance_claim IS NOT NULL THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = maintenance_claim;
      END IF;
    END
    $body$
  $definition$, data_schema);
  REVOKE ALL ON FUNCTION opengeni_private.unused_agent_browsers_v1(bigint, integer, uuid) FROM PUBLIC;
END
$migration$;
