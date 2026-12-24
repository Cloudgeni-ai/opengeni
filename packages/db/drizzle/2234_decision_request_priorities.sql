-- deployment-mode: rolling
-- Questions a turn waits on, tool approvals, access an agent waits for and
-- paused goals stand in the same stack as decision cards
-- (docs/decision-cards.md). Each stays the record it is; the stack only reads
-- it. What none of them has is a priority, so that is all this table keeps:
-- one row that counts for everyone the request asks (`subject_id` ''), and one
-- per person where they, or another chat's agent for them, chose another.
--
-- A request without a row has the default. Rows name the request the way the
-- inbox does (kind and source key). Triggers remove them when the request
-- settles, because the next one may have the same name: a chat's next
-- paused goal, or an approval whose call id the provider uses again.
--
-- Rolling: a new table the previous release never reads, and two triggers on what
-- it writes that only touch that table.
-- contract-step: the previous release is unaffected; every revoke below is on an object this file creates.

SET LOCAL lock_timeout = '5s';

CREATE TABLE decision_request_priorities (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  request_kind text NOT NULL,
  -- The question's or approval's own id, a connection card's key, or 'goal'.
  source_key text NOT NULL,
  -- '' for the number its own agent gave it.
  subject_id text NOT NULL,
  priority smallint NOT NULL,
  -- The person chose it themselves, so agents no longer change it.
  by_person boolean NOT NULL DEFAULT false,
  -- Why an agent chose it, for the person to read, and the chat it did so from.
  because text,
  agent_session_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_request_priorities_pkey
    PRIMARY KEY (workspace_id, session_id, request_kind, source_key, subject_id),
  CONSTRAINT decision_request_priorities_values_check CHECK (
    request_kind IN ('question', 'approval', 'access', 'goal_paused')
    AND char_length(source_key) BETWEEN 1 AND 500
    AND char_length(subject_id) <= 300
    AND priority BETWEEN 1 AND 5
    AND (because IS NULL OR char_length(because) BETWEEN 1 AND 300)
    AND (because IS NULL) = (agent_session_id IS NULL)
    AND NOT (by_person AND (because IS NOT NULL OR subject_id = ''))
  ),
  -- Workspaces before sessions, the usual lock order.
  CONSTRAINT decision_request_priorities_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT decision_request_priorities_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE decision_request_priorities IS 'The priority of a question, approval, access request or paused goal in the stack, where someone chose one.';

ALTER TABLE decision_request_priorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_request_priorities FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON decision_request_priorities
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
-- A private chat's requests are seen only by those who can see the chat.
CREATE POLICY session_visibility_isolation ON decision_request_priorities AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));

-- Hints the person's open apps to read their stack again, like a card's place
-- (2143). A new request's own number needs none: opening the request hints.
DO $hint$
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION opengeni_private.decision_request_priorities_live_hint_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$BEGIN
      PERFORM pg_notify('opengeni_session_lists', json_build_object(
        'schema', %1$L::text, 'workspaceId', NEW.workspace_id, 'sessionId', NULL,
        'subjectId', NEW.subject_id, 'all', false, 'inbox', true)::text);
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$hint$;

REVOKE ALL ON FUNCTION opengeni_private.decision_request_priorities_live_hint_v1() FROM PUBLIC;

CREATE TRIGGER decision_request_priorities_live_hint
  AFTER INSERT OR UPDATE ON decision_request_priorities
  FOR EACH ROW WHEN (NEW.subject_id <> '')
  EXECUTE FUNCTION opengeni_private.decision_request_priorities_live_hint_v1();

-- What someone chose for a request ends with it. An account to connect is taken
-- back whenever a turn starts and asked for again under the same key, so there the
-- choice stays until its card is done, which the chat's own event says. The
-- caller's row security applies: it wrote what settles the request.
DO $forget$
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION opengeni_private.forget_request_priorities_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$BEGIN
      IF TG_TABLE_NAME = 'session_events' THEN
        DELETE FROM decision_request_priorities chosen
        WHERE chosen.workspace_id = NEW.workspace_id AND chosen.session_id = NEW.session_id
          AND chosen.request_kind = 'access' AND chosen.source_key = NEW.payload ->> 'key';
      ELSE
        DELETE FROM decision_request_priorities chosen
        WHERE chosen.workspace_id = NEW.workspace_id AND chosen.session_id = NEW.session_id
          AND chosen.request_kind = NEW.kind AND chosen.source_key = NEW.source_key;
      END IF;
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$forget$;

REVOKE ALL ON FUNCTION opengeni_private.forget_request_priorities_v1() FROM PUBLIC;

CREATE TRIGGER inbox_items_forget_request_priorities
  AFTER UPDATE ON opengeni_private.inbox_items
  FOR EACH ROW WHEN (
    NEW.kind IN ('question', 'approval', 'goal_paused')
    AND NEW.status IN ('resolved', 'withdrawn') AND NEW.status IS DISTINCT FROM OLD.status
  )
  EXECUTE FUNCTION opengeni_private.forget_request_priorities_v1();

CREATE TRIGGER session_events_forget_access_priority
  AFTER INSERT ON session_events
  FOR EACH ROW WHEN (
    NEW.type = 'session.notification.withdrawn'
    AND starts_with(NEW.payload ->> 'key', 'connection-card:')
  )
  EXECUTE FUNCTION opengeni_private.forget_request_priorities_v1();

DO $grants$
DECLARE
  application_role text;
BEGIN
  REVOKE ALL ON TABLE decision_request_priorities FROM PUBLIC;
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE decision_request_priorities FROM %I', application_role);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE decision_request_priorities TO %I', application_role);
  END LOOP;
END
$grants$;
