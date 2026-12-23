-- deployment-mode: rolling
-- Decision cards: what agents need a person for, as one ordered stack
-- (docs/decision-cards.md). An agent posts a card in its own chat; answering
-- it sends that chat an ordinary message.
--
-- 1. decision_cards: a chat's cards. Row security is the chat's: a card is
--    seen only by those who can see its chat.
-- 2. decision_card_answers: every answer a card got, kept when it returns.
-- 3. decision_card_places: where a card stands in each decider's stack. A
--    stack spans the account's workspaces, so a place is readable in the
--    whole account; it holds ids, times and a sort key, never a card's text.
-- 4. decision_card_alerts: one row per phone alert. Its trigger queues the
--    push, due when the row says, and drops an unsent one with the row.
-- 5. decision_card_settings: the agent a person lets keep their whole stack.
--
-- contract-step: the previous release is unaffected; every revoke below is on a table this file creates.

CREATE TABLE decision_cards (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  -- The agent's own name for the card; posting it again updates the card.
  card_key text NOT NULL,
  kind text NOT NULL,
  state text NOT NULL DEFAULT 'waiting',
  -- Grows with every change of what the card asks; an answer names the one it saw.
  revision integer NOT NULL DEFAULT 1,
  title text NOT NULL,
  content jsonb NOT NULL,
  decide_by timestamptz,
  -- The answer that settled the current revision.
  answer_id uuid,
  -- The chat event that posted or last updated it.
  event_sequence integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT decision_cards_key_unique UNIQUE (workspace_id, session_id, card_key),
  CONSTRAINT decision_cards_scope_unique UNIQUE (workspace_id, id),
  CONSTRAINT decision_cards_values_check CHECK (
    kind IN ('decision', 'fyi')
    AND state IN ('waiting', 'answered', 'withdrawn')
    AND (state = 'waiting') = (settled_at IS NULL)
    AND (state = 'answered') = (answer_id IS NOT NULL)
    AND revision > 0
    AND char_length(card_key) BETWEEN 1 AND 120
    AND char_length(title) BETWEEN 1 AND 160
    AND jsonb_typeof(content) = 'object'
    AND pg_column_size(content) <= 65536
  ),
  -- Workspaces before sessions, the usual lock order.
  CONSTRAINT decision_cards_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT decision_cards_session_fk FOREIGN KEY (workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE decision_cards IS 'What an agent needs a person for, posted in its chat and shown in the person''s stack.';

CREATE TABLE decision_card_answers (
  -- Made by the device or agent that answers, so a resend is the same answer.
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  card_id uuid NOT NULL,
  card_revision integer NOT NULL,
  -- The decider whose answer it is.
  subject_id text NOT NULL,
  -- Set when an agent answered for them, from what they said in that chat.
  agent_session_id uuid,
  answer text NOT NULL,
  choice_id text,
  -- What the chat reads: the button's words, or what the person wrote or said.
  said text NOT NULL,
  -- The turn the answer started or joined; none when no message was needed.
  turn_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_card_answers_values_check CHECK (
    answer IN ('yes', 'no', 'choice', 'words', 'seen')
    AND (answer = 'choice') = (choice_id IS NOT NULL)
    AND card_revision > 0
    AND char_length(subject_id) BETWEEN 1 AND 300
    AND (choice_id IS NULL OR char_length(choice_id) BETWEEN 1 AND 40)
    AND char_length(said) <= 20000
  ),
  CONSTRAINT decision_card_answers_card_fk FOREIGN KEY (workspace_id, card_id)
    REFERENCES decision_cards(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX decision_card_answers_card_idx
  ON decision_card_answers (workspace_id, card_id, created_at);
CREATE INDEX decision_card_answers_turn_idx
  ON decision_card_answers (workspace_id, turn_id) WHERE turn_id IS NOT NULL;
COMMENT ON TABLE decision_card_answers IS 'Every answer a decision card got, oldest first.';

CREATE TABLE decision_card_places (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  card_id uuid NOT NULL,
  subject_id text NOT NULL,
  -- Mirrors the card, so the order is known without reading its text.
  kind text NOT NULL,
  open boolean NOT NULL DEFAULT true,
  -- Lower is nearer the top. A move picks a number between two neighbours, under
  -- the person's stack lock; it means nothing by itself and no one is shown it.
  place bigint NOT NULL,
  -- The person put it away until then.
  away_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_card_places_pkey PRIMARY KEY (workspace_id, card_id, subject_id),
  CONSTRAINT decision_card_places_values_check CHECK (
    kind IN ('decision', 'fyi')
    AND char_length(subject_id) BETWEEN 1 AND 300
  ),
  CONSTRAINT decision_card_places_card_fk FOREIGN KEY (workspace_id, card_id)
    REFERENCES decision_cards(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX decision_card_places_stack_idx
  ON decision_card_places (account_id, subject_id, place) WHERE open;
COMMENT ON TABLE decision_card_places IS 'Where a card stands in each decider''s stack. Ids and a sort key only, never a card''s text.';

CREATE TABLE decision_card_alerts (
  account_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  card_id uuid NOT NULL,
  subject_id text NOT NULL,
  -- The card revision that alerts, or the moment it returns to the stack.
  alert_key text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  event_sequence integer,
  due_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_card_alerts_pkey PRIMARY KEY (workspace_id, card_id, subject_id, alert_key),
  CONSTRAINT decision_card_alerts_values_check CHECK (
    char_length(alert_key) BETWEEN 1 AND 60
    AND char_length(title) BETWEEN 1 AND 160
    AND char_length(body) <= 400
  ),
  CONSTRAINT decision_card_alerts_card_fk FOREIGN KEY (workspace_id, card_id)
    REFERENCES decision_cards(workspace_id, id) ON DELETE CASCADE
);
COMMENT ON TABLE decision_card_alerts IS 'One row per phone alert about a decision card; its triggers queue and drop the push.';

CREATE TABLE decision_card_settings (
  account_id uuid NOT NULL REFERENCES managed_accounts(id) ON DELETE CASCADE,
  subject_id text NOT NULL,
  -- The chat whose agent may see and order every card in the person's stack.
  keeper_workspace_id uuid,
  keeper_session_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_card_settings_pkey PRIMARY KEY (account_id, subject_id),
  CONSTRAINT decision_card_settings_values_check CHECK (
    char_length(subject_id) BETWEEN 1 AND 300
    AND (keeper_workspace_id IS NULL) = (keeper_session_id IS NULL)
  )
);
COMMENT ON TABLE decision_card_settings IS 'A person''s own decision-card settings in one account.';

ALTER TABLE decision_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_cards FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_card_answers FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_card_alerts FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_places ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_card_places FORCE ROW LEVEL SECURITY;
ALTER TABLE decision_card_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE decision_card_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY workspace_isolation ON decision_cards
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY workspace_isolation ON decision_card_answers
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
CREATE POLICY workspace_isolation ON decision_card_alerts
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));
-- A private chat's cards are seen only by those who can see the chat.
CREATE POLICY session_visibility_isolation ON decision_cards AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));
CREATE POLICY session_visibility_isolation ON decision_card_answers AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));
CREATE POLICY session_visibility_isolation ON decision_card_alerts AS RESTRICTIVE
  USING (session_reference_visible(account_id, workspace_id, session_id))
  WITH CHECK (session_reference_visible(account_id, workspace_id, session_id));
CREATE POLICY account_isolation ON decision_card_places
  USING (account_id = opengeni_private.current_account_id())
  WITH CHECK (account_id = opengeni_private.current_account_id());
CREATE POLICY account_isolation ON decision_card_settings
  USING (account_id = opengeni_private.current_account_id())
  WITH CHECK (account_id = opengeni_private.current_account_id());

-- Queues an alert's push on the person's own phones, due when the alert is.
CREATE FUNCTION opengeni_private.enqueue_decision_card_push_v1() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO opengeni_private.native_push_deliveries (
    auth_session_id, dedupe_key, rule, payload, next_attempt_at)
  SELECT device.auth_session_id,
    'card:' || NEW.card_id || ':' || NEW.alert_key, 'needs_input',
    jsonb_strip_nulls(jsonb_build_object(
      'rule', 'needs_input',
      'eventType', 'session.card.posted',
      'sessionId', NEW.session_id,
      'workspaceId', NEW.workspace_id,
      'subjectId', device.subject_id,
      'cardId', NEW.card_id,
      'title', NEW.title,
      'body', nullif(NEW.body, ''),
      'sequence', NEW.event_sequence,
      'collapseKey', 'card:' || NEW.card_id,
      'urgency', CASE WHEN EXISTS (
        SELECT 1 FROM opengeni_private.inbox_settings settings
        WHERE settings.account_id = NEW.account_id
          AND settings.subject_id = NEW.subject_id
          AND settings.time_sensitive_needs_you
      ) THEN 'time_sensitive' END
    )),
    NEW.due_at
  FROM opengeni_private.native_push_devices device
  JOIN auth_sessions auth ON auth.id = device.auth_session_id AND auth.expires_at > now()
  WHERE device.subject_id = NEW.subject_id AND 'needs_input' = ANY (device.rules)
  ON CONFLICT (auth_session_id, dedupe_key) DO NOTHING;
  RETURN NULL;
END
$$;

-- Drops an alert's push that no phone has yet: the card was answered,
-- withdrawn or brought back before it was due.
CREATE FUNCTION opengeni_private.drop_decision_card_push_v1() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$BEGIN
  -- Opengeni: an owner trigger lends its owner's rights to no other table owner.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
    WHERE relation.oid OPERATOR(pg_catalog.=) TG_RELID
      AND pg_catalog.pg_has_role(relation.relowner, CURRENT_USER, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'trigger % runs only on tables whose owner holds its function''s rights', TG_NAME
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM opengeni_private.native_push_deliveries delivery
  USING opengeni_private.native_push_devices device
  WHERE device.subject_id = OLD.subject_id
    AND delivery.auth_session_id = device.auth_session_id
    AND delivery.dedupe_key = 'card:' || OLD.card_id || ':' || OLD.alert_key
    AND delivery.delivered_at IS NULL
    AND delivery.claim_id IS NULL;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION opengeni_private.enqueue_decision_card_push_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.drop_decision_card_push_v1() FROM PUBLIC;

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.enqueue_decision_card_push_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.drop_decision_card_push_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END
$pin$;

-- Hints the person's open apps to read their stack again. It names only them,
-- like the inbox's hint (1957), and shares its message.
DO $hint$
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION opengeni_private.decision_card_places_live_hint_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$DECLARE
      changed record := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    BEGIN
      PERFORM pg_notify('opengeni_session_lists', json_build_object(
        'schema', %1$L::text, 'workspaceId', changed.workspace_id, 'sessionId', NULL,
        'subjectId', changed.subject_id, 'all', false, 'inbox', true)::text);
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$hint$;

REVOKE ALL ON FUNCTION opengeni_private.decision_card_places_live_hint_v1() FROM PUBLIC;

CREATE TRIGGER decision_card_places_live_hint AFTER INSERT OR UPDATE OR DELETE ON decision_card_places
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.decision_card_places_live_hint_v1();
CREATE TRIGGER decision_card_alerts_enqueue_push AFTER INSERT ON decision_card_alerts
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.enqueue_decision_card_push_v1();
CREATE TRIGGER decision_card_alerts_drop_push AFTER DELETE ON decision_card_alerts
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.drop_decision_card_push_v1();

DO $grants$
DECLARE
  application_role text;
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'decision_cards', 'decision_card_answers', 'decision_card_places',
    'decision_card_alerts', 'decision_card_settings'
  ] LOOP
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', relation);
    FOR application_role IN
      SELECT r.rolname
      FROM jsonb_array_elements_text(
        coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
      ) configured(value)
      JOIN pg_roles r ON r.rolname = configured.value
      UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', relation, application_role);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO %I', relation, application_role);
    END LOOP;
  END LOOP;
END
$grants$;
