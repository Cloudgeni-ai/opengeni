-- deployment-mode: rolling
-- A reply's phone push opens the chat at the answer, and a person who is
-- already reading that chat, on any device, gets none.
--
-- 1. The reply_ready push carries the sequence of the answer it shows (its
--    agent.message.completed event) instead of the turn.completed event's,
--    so a tap lands on the answer itself. Apps read `sequence` as before.
-- 2. enqueue_native_push_v2 queues a reply_ready push due 10 seconds after
--    the reply. When it comes due, the API's dispatcher settles it without
--    sending it if the recipient's read marker for the chat
--    (session_pins.acknowledged_sequence, which the web and phone apps
--    advance while the chat is on screen) already covers the answer. An
--    older API binary sends it after the wait, as it sent it before.
-- 3. A held push hints the native_push pump when it comes due (as 1714 does
--    for webhook retries), so an idle pump sends it on time.
--
-- Bodies are the latest definitions (trigger 1553, enqueue the baseline)
-- plus the 1982 hunks; same signatures, so owners and grants stay. The
-- trigger function keeps the owner-table guard 1968 put first in every
-- SECURITY DEFINER trigger function, around its body as a nested block.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE OR REPLACE FUNCTION opengeni_private.enqueue_native_push_for_session_event_v1() RETURNS trigger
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

DECLARE
  v_rule text;
  v_body text;
  v_title text;
  v_source text;
  v_question text;
  v_question_kind text;
  v_answer text;
  v_answer_sequence integer;
BEGIN
  BEGIN
    IF NEW.type = 'session.requiresAction' THEN
      v_title := opengeni_private.inbox_approval_title_v1(
        coalesce(NEW.payload #> '{approvals,0}', '{}'::jsonb));
      v_source := nullif(opengeni_private.inbox_approval_source_v1(
        coalesce(NEW.payload #> '{approvals,0}', '{}'::jsonb)), '');
      v_question := opengeni_private.inbox_server_question_text_v1(
        NEW.payload #> '{approvals,0}');
      v_question_kind := (SELECT max(opengeni_private.inbox_server_question_v1(approval.value)
          ->> 'kind')
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.payload -> 'approvals') = 'array'
          THEN NEW.payload -> 'approvals' ELSE '[]'::jsonb END) approval);
    END IF;
    v_rule := CASE NEW.type
      WHEN 'session.humanInput.requested' THEN 'needs_input'
      WHEN 'session.requiresAction' THEN 'needs_input'
      WHEN 'turn.completed' THEN 'reply_ready'
      WHEN 'turn.failed' THEN 'failed'
    END;
    v_body := CASE NEW.type
      WHEN 'session.humanInput.requested' THEN coalesce(
        NEW.payload #>> '{request,questions,0,prompt}', 'The agent has a question for you.')
      -- A title that already asks ("Invite … to your organization?") stands alone.
      -- An MCP server's question about the call reads as that question.
      WHEN 'session.requiresAction' THEN CASE
        WHEN v_question IS NOT NULL THEN coalesce(
          opengeni_private.inbox_server_question_v1(NEW.payload #> '{approvals,0}') ->> 'server',
          'The server') || ' asks: ' || v_question
        WHEN v_title LIKE '%?'
        THEN v_title || coalesce(' (' || v_source || ')', '')
        ELSE 'Needs your approval: ' || v_title || coalesce(' (' || v_source || ')', '') END
      WHEN 'turn.failed' THEN 'The agent ran into a problem. Open the session to retry.'
    END;
    IF v_rule IN ('reply_ready', 'failed') AND EXISTS (
      SELECT 1 FROM sessions session
      WHERE session.id = NEW.session_id AND session.parent_session_id IS NOT NULL
    ) THEN
      v_rule := NULL;
    END IF;
    -- 1553: a sub-agent's question held for the agent that started it alerts
    -- no phone yet; the inbox trigger alerts it if that agent leaves it open.
    IF NEW.type = 'session.humanInput.requested' AND EXISTS (
      SELECT 1 FROM session_human_input_requests request
      WHERE request.workspace_id = NEW.workspace_id
        AND request.session_id = NEW.session_id
        AND request.id::text = NEW.payload #>> '{request,id}'
        AND request.held_for_agent
    ) THEN
      v_rule := NULL;
    END IF;
    -- A person who muted this session hears no replies from it.
    IF v_rule = 'reply_ready' AND opengeni_private.session_replies_muted_v1(NEW.session_id) THEN
      v_rule := NULL;
    END IF;
    IF v_rule = 'reply_ready' AND NEW.turn_id IS NOT NULL
      AND NOT opengeni_private.session_hands_back_v1(NEW.session_id, NEW.turn_id) THEN
      v_rule := NULL;
    END IF;
    -- 1289: a finished turn's push says what the chat shows, its answer. A
    -- turn with no answer, or whose answer is the no-reply token (nothing
    -- for the person), sends none.
    IF v_rule = 'reply_ready' THEN
      IF NEW.turn_id IS NOT NULL THEN
        -- 1982: and opens the chat at that answer.
        SELECT regexp_replace(event.payload ->> 'text', '^\s+|\s+$', '', 'g'), event.sequence
          INTO v_answer, v_answer_sequence
        FROM session_events event
        WHERE event.workspace_id = NEW.workspace_id
          AND event.session_id = NEW.session_id
          AND event.turn_id = NEW.turn_id
          AND event.type = 'agent.message.completed'
          AND event.sequence < NEW.sequence
          AND coalesce(event.payload ->> 'phase', '') <> 'commentary'
          AND nullif(btrim(event.payload ->> 'text'), '') IS NOT NULL
        ORDER BY event.sequence DESC
        LIMIT 1;
      END IF;
      IF nullif(v_answer, '') IS NULL OR opengeni_private.no_reply_text_v1(v_answer) THEN
        v_rule := NULL;
      END IF;
      v_body := v_answer;
    END IF;
    IF v_rule IS NOT NULL AND NEW.session_id IS NOT NULL THEN
      PERFORM opengeni_private.enqueue_native_push_v2(
        NEW.session_id, v_rule, NEW.id::text, NULL,
        left(v_body, CASE WHEN v_rule = 'reply_ready' THEN 1000 ELSE 240 END), NEW.type,
        jsonb_build_object('sequence', coalesce(v_answer_sequence, NEW.sequence))
          -- A server question is answered in the app, where it is shown,
          -- never on the lock screen.
          || CASE WHEN v_question_kind IS NOT NULL
            THEN jsonb_build_object('serverQuestionKind', v_question_kind)
            ELSE '{}'::jsonb END);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'native push enqueue skipped for event %: %', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END;
END
$$;

CREATE OR REPLACE FUNCTION opengeni_private.enqueue_native_push_v2(p_session_id uuid, p_rule text, p_dedupe_key text, p_title text, p_body text, p_event_type text, p_extra jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
DECLARE
  v_session record;
  v_recipient text;
  v_urgency jsonb := '{}'::jsonb;
  v_count integer;
BEGIN
  SELECT session.id, session.account_id, session.workspace_id, session.created_by_subject_id,
      session.owner_subject_id, session.title
    INTO v_session
  FROM sessions session
  WHERE session.id = p_session_id
    AND session.account_id = opengeni_private.current_account_id()
    AND session.workspace_id = opengeni_private.current_workspace_id();
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  -- Needs-you and the agent's own notifications reach the owner; replies and
  -- failures only the person who started the session.
  v_recipient := CASE WHEN p_rule IN ('needs_input', 'agent')
    THEN opengeni_private.session_person_v1(v_session.workspace_id, v_session.id,
      v_session.owner_subject_id, v_session.created_by_subject_id)
    ELSE opengeni_private.session_recipient_v1(NULL, v_session.created_by_subject_id)
  END;
  IF v_recipient IS NULL THEN
    RETURN 0;
  END IF;
  IF p_rule = 'needs_input' AND EXISTS (
    SELECT 1 FROM opengeni_private.inbox_settings settings
    WHERE settings.account_id = v_session.account_id
      AND settings.subject_id = v_recipient
      AND settings.time_sensitive_needs_you
  ) THEN
    v_urgency := jsonb_build_object('urgency', 'time_sensitive');
  END IF;
  INSERT INTO opengeni_private.native_push_deliveries (
    auth_session_id, dedupe_key, rule, payload, next_attempt_at)
  SELECT device.auth_session_id, p_dedupe_key, p_rule,
    jsonb_strip_nulls(jsonb_build_object(
      'rule', p_rule,
      'eventType', p_event_type,
      'sessionId', p_session_id,
      'workspaceId', v_session.workspace_id,
      'subjectId', device.subject_id,
      'title', left(coalesce(nullif(btrim(p_title), ''), nullif(btrim(v_session.title), '')), 120),
      'body', left(nullif(btrim(p_body), ''), 1000)
    )) || coalesce(p_extra, '{}'::jsonb) || v_urgency,
    -- 1982: a reply waits long enough for a reader's device to mark it
    -- read (see the dispatcher's reply check); every other push is due now.
    CASE WHEN p_rule = 'reply_ready' THEN now() + interval '10 seconds' ELSE now() END
  FROM opengeni_private.native_push_devices device
  JOIN auth_sessions auth ON auth.id = device.auth_session_id AND auth.expires_at > now()
  WHERE device.subject_id = v_recipient AND p_rule = ANY (device.rules)
  ON CONFLICT (auth_session_id, dedupe_key) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$$;

DO $pin$
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.enqueue_native_push_for_session_event_v1() SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.enqueue_native_push_v2(uuid, text, text, text, text, text, jsonb) SET search_path = pg_catalog, %I, pg_temp',
    current_schema()
  );
END
$pin$;

-- A push queued to come due later (a held reply) hints the native_push pump
-- with how long until it is due. Pushes due now keep the statement hint (1709).
CREATE TRIGGER native_push_deliveries_due_insert_v1
  AFTER INSERT ON opengeni_private.native_push_deliveries
  FOR EACH ROW
  WHEN (NEW.next_attempt_at > NEW.created_at)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('native_push', 'next_attempt_at');
