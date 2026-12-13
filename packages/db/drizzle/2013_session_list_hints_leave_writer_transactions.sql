-- deployment-mode: rolling
-- Session-list hints leave the writer's transaction (docs/architecture.md,
-- "Session-list hints").
--
-- notify_session_list_change() runs on every write that changes what a
-- session list shows (a session's status, title, turn, pins, projects,
-- members and the rest; 22 triggers) and called pg_notify inside that
-- write. A transaction that has called pg_notify takes one database-wide
-- lock at commit and holds it until its commit record is flushed, so every
-- such commit in the cluster waits for the one before it: on PostgreSQL 17,
-- 32 writers changing a listed column committed 658-789 times a second, the
-- same writers changing an unlisted column 2,152-2,172 times a second, and
-- with this change and a listener draining, 1,803-1,843 times a second
-- (scripts/operator/bench-session-list-hints.ts). Every turn on either
-- orchestrator makes several such writes, so this was the first limit on
-- turns per second.
--
-- Now, while an API process is draining (a row in session_list_hint_pumps
-- that has not expired), the trigger queues the same hint in
-- session_list_hint_outbox instead, which takes no shared lock. Each API
-- process's notification listener drains the queue about once a second in one
-- short autocommit statement that sends every distinct queued hint with
-- pg_notify, unchanged, on the same channel, so every listener (older
-- binaries' too) receives the same payloads, one commit later. Hints are
-- invalidations that make a stream re-read its list, and streams send them on
-- at most every 15 seconds, so the extra second changes nothing a client sees;
-- a queued hint is sent only once its write has committed.
--
-- Without a live pump (a database whose binaries predate this release, an
-- install without a notification listener, or every API process gone) the
-- trigger notifies in the transaction as before, and the first such write
-- also sends whatever an expired pump left queued, so no hint is lost.
-- A role without access to the two tables also notifies as before.
--
-- A writer can queue while a pump is live and commit after the last pump has
-- left and drained (an API process stopping in a rollback, with older
-- binaries' listeners still connected). So a transaction that queued a hint
-- asks again as it commits, once (a deferred constraint trigger on the
-- outbox, armed by its first queued hint): with no live pump left, it sends
-- what is queued, its own hints included, itself. A leaving pump unregisters
-- before it waits for the writers that saw it, so a commit either sees no
-- pump or comes from a writer that pump waits for before its last drain.
--
-- Both tables are UNLOGGED: they write no WAL, and a crash or failover that
-- empties them also disconnects every listener, whose reconnect makes every
-- stream reconcile its whole list. They hold only hint payloads (schema,
-- workspace, session and subject ids), never content; the runtime drains
-- every install-wide row, so the policies admit every row to it, like the
-- orchestrator's coordination tables.
--
-- Rolling: two new tables, which the previous release's posture check
-- tolerates and never reads, and a new body for an existing trigger function
-- with the same signature, owner, ACL, language and search path. Until a
-- new API process registers as a pump, the function behaves as before.
SET LOCAL lock_timeout = '5s';

CREATE UNLOGGED TABLE session_list_hint_outbox (
  payload text NOT NULL
) WITH (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 10000);
COMMENT ON TABLE session_list_hint_outbox IS
  'Session-list hints queued by notify_session_list_change() while an API process drains them; each is sent with pg_notify after its write commits (migration 2013).';

CREATE UNLOGGED TABLE session_list_hint_pumps (
  pump_id uuid PRIMARY KEY,
  alive_until timestamptz NOT NULL
);
COMMENT ON TABLE session_list_hint_pumps IS
  'API processes that drain session_list_hint_outbox; the trigger queues hints only while one has not expired (migration 2013).';

ALTER TABLE session_list_hint_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_list_hint_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE session_list_hint_pumps ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_list_hint_pumps FORCE ROW LEVEL SECURITY;
CREATE POLICY session_list_hint_outbox_delivery
  ON session_list_hint_outbox USING (true) WITH CHECK (true);
CREATE POLICY session_list_hint_pumps_delivery
  ON session_list_hint_pumps USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE session_list_hint_outbox FROM PUBLIC;
REVOKE ALL ON TABLE session_list_hint_pumps FROM PUBLIC;

DO $session_list_hint_grants$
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
    EXECUTE format('REVOKE ALL ON TABLE session_list_hint_outbox FROM %I', application_role);
    -- UPDATE only for FOR UPDATE SKIP LOCKED, so two drains never wait on each other.
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_list_hint_outbox TO %I',
      application_role);
    EXECUTE format('REVOKE ALL ON TABLE session_list_hint_pumps FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_list_hint_pumps TO %I',
      application_role);
  END LOOP;
END
$session_list_hint_grants$;

-- The same body as before up to the hint; then queue it while a pump drains.
-- The privilege checks come first and in their own statements: a statement
-- naming a table the role cannot read fails as it starts, whatever its
-- conditions would have short-circuited.
DO $session_list_hint_trigger$
DECLARE
  data_schema constant text := current_schema();
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION %1$I.notify_session_list_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
    AS $body$
    DECLARE
      workspace uuid;
      session uuid;
      subject text;
      all_scopes boolean := false;
      hint text;
      flushed integer;
      batch integer;
    BEGIN
      -- The commit check (trigger session_list_hint_outbox_commit_check): this
      -- transaction queued hints and is committing. A live pump sends them;
      -- with none left, send what is queued, its own hints included, now:
      -- every batch, since this check runs once per transaction however many
      -- hints it queued. A short batch means the outbox is empty but for rows
      -- another transaction is sending.
      IF TG_TABLE_NAME = 'session_list_hint_outbox' THEN
        IF has_table_privilege(%2$L, 'SELECT') THEN
          IF NOT EXISTS (SELECT 1 FROM %1$I.session_list_hint_pumps WHERE alive_until > clock_timestamp())
              AND has_table_privilege(%3$L, 'SELECT') AND has_table_privilege(%3$L, 'UPDATE')
              AND has_table_privilege(%3$L, 'DELETE') THEN
            LOOP
              WITH queued AS (
                DELETE FROM %1$I.session_list_hint_outbox
                WHERE ctid = ANY (ARRAY(
                  SELECT ctid FROM %1$I.session_list_hint_outbox LIMIT 10000 FOR UPDATE SKIP LOCKED))
                RETURNING payload
              )
              SELECT (SELECT count(*) FROM queued)::integer,
                (SELECT count(pg_notify('opengeni_session_lists', distinct_queued.payload))
                  FROM (SELECT DISTINCT payload FROM queued) distinct_queued)::integer
              INTO batch, flushed;
              EXIT WHEN batch < 10000;
            END LOOP;
          END IF;
        END IF;
        RETURN NULL;
      END IF;
      IF TG_TABLE_NAME = 'sessions' THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id;
          all_scopes := true;
        ELSE
          workspace := NEW.workspace_id;
          session := NEW.id;
          IF TG_OP = 'UPDATE' THEN
            -- The former audience cannot resolve a revoked row. A workspace-only
            -- reconciliation hint removes it without disclosing the private ID.
            all_scopes := ROW(OLD.visibility, OLD.owner_subject_id, OLD.channel_id,
              OLD.parent_session_id, OLD.root_session_id, OLD.site_access_root_id,
              OLD.scope_subject_id, OLD.created_by_kind, OLD.created_by_subject_id, OLD.site_id)
              IS DISTINCT FROM ROW(NEW.visibility, NEW.owner_subject_id, NEW.channel_id,
              NEW.parent_session_id, NEW.root_session_id, NEW.site_access_root_id,
              NEW.scope_subject_id, NEW.created_by_kind, NEW.created_by_subject_id, NEW.site_id);
          END IF;
        END IF;
      ELSIF TG_TABLE_NAME = 'session_pins' THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id; subject := OLD.subject_id; session := OLD.session_id;
        ELSE
          workspace := NEW.workspace_id; subject := NEW.subject_id; session := NEW.session_id;
        END IF;
      ELSIF TG_TABLE_NAME IN ('session_background_commands', 'sandbox_retained_processes', 'session_turns') THEN
        IF TG_OP = 'DELETE' THEN
          workspace := OLD.workspace_id; session := OLD.session_id;
        ELSE
          workspace := NEW.workspace_id; session := NEW.session_id;
        END IF;
      ELSE
        IF TG_OP = 'DELETE' THEN workspace := OLD.workspace_id;
        ELSE workspace := NEW.workspace_id;
        END IF;
        all_scopes := true;
      END IF;
      IF workspace IS NULL THEN
        RETURN NULL;
      END IF;
      hint := json_build_object(
        'schema', TG_TABLE_SCHEMA, 'workspaceId', workspace,
        'sessionId', CASE WHEN all_scopes THEN NULL ELSE session END,
        'subjectId', subject, 'all', all_scopes OR session IS NULL)::text;
      IF has_table_privilege(%2$L, 'SELECT') THEN
        IF EXISTS (SELECT 1 FROM %1$I.session_list_hint_pumps WHERE alive_until > clock_timestamp()) THEN
          IF has_table_privilege(%3$L, 'INSERT') THEN
            INSERT INTO %1$I.session_list_hint_outbox (payload) VALUES (hint);
            -- The first queued hint arms the commit check; later ones skip it.
            IF current_setting('opengeni.session_list_hint_queued', true) IS DISTINCT FROM 'on' THEN
              PERFORM set_config('opengeni.session_list_hint_queued', 'on', true);
            END IF;
            RETURN NULL;
          END IF;
        -- No live pump: send what an expired one left queued, skipping rows
        -- another transaction is sending.
        ELSIF has_table_privilege(%3$L, 'SELECT') AND has_table_privilege(%3$L, 'UPDATE')
            AND has_table_privilege(%3$L, 'DELETE') THEN
          IF EXISTS (SELECT 1 FROM %1$I.session_list_hint_outbox) THEN
            WITH queued AS (
              DELETE FROM %1$I.session_list_hint_outbox
              WHERE ctid = ANY (ARRAY(
                SELECT ctid FROM %1$I.session_list_hint_outbox LIMIT 10000 FOR UPDATE SKIP LOCKED))
              RETURNING payload
            )
            SELECT count(pg_notify('opengeni_session_lists', distinct_queued.payload))::integer
            INTO flushed
            FROM (SELECT DISTINCT payload FROM queued) distinct_queued;
          END IF;
        END IF;
      END IF;
      PERFORM pg_notify('opengeni_session_lists', hint);
      RETURN NULL;
    END
    $body$
  $definition$,
    data_schema,
    pg_catalog.format('%I.session_list_hint_pumps', data_schema),
    pg_catalog.format('%I.session_list_hint_outbox', data_schema));
END
$session_list_hint_trigger$;

-- Once per transaction that queued a hint, as it commits. The condition is
-- evaluated as each hint is queued, before that hint arms the flag, so only
-- the first one queues the deferred check; a rolled-back savepoint takes
-- both its check and its flag with it.
CREATE CONSTRAINT TRIGGER session_list_hint_outbox_commit_check
  AFTER INSERT ON session_list_hint_outbox
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (pg_catalog.current_setting('opengeni.session_list_hint_queued', true) IS DISTINCT FROM 'on')
  EXECUTE FUNCTION notify_session_list_change();
