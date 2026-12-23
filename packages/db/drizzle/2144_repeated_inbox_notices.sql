-- deployment-mode: rolling
-- One rule for an inbox item that is posted again.
--
-- Posting under a key the person had dismissed changed the hidden item and
-- told nobody: a new "it failed" under the key of a dismissed "it started"
-- never appeared, and the agent was told it was delivered. Approvals and
-- replies each had their own exception.
--
-- `inbox_item_reopens_v1` now decides for every kind: an item that was
-- settled or withdrawn opens again, and a dismissed one opens again exactly
-- when the post has something new to read (or became time-sensitive). An
-- unchanged repeat stays dismissed. `open_inbox_item_v2` locks the item,
-- applies the rule and says what happened: opened, updated or
-- still_dismissed. It takes the parts of an item v1 left to its callers
-- (subtitle, facts, link, server question), because they count as content.
-- An item that opens again drops an old snooze, so what alerts is visible.
--
-- The projection leaves a posted notification's outcome in the
-- transaction-local setting `opengeni_inbox.notice_outcome`, which the
-- posting tool reads before it commits; a schedule's note that is filed at
-- once under a newer run's note says so (`filed_late`), because nobody sees
-- it. App notices, which have no chat, follow the same rule. Notices Opengeni
-- keeps in step with a state by itself (sign-in needed, subscription running
-- out, blocked schedules, setup requests) have one item per episode and stay
-- as they are. Its notice of a chat waiting for capacity is posted again when
-- what it says changes: a new reason follows the rule, but one that only
-- names another time (`onlyTimeChanged`) never reopens a dismissed item.
--
-- Bodies are the latest definitions (inbox projection 1957, app notices
-- 1543) plus the 2144 hunks; same signatures, so owners and grants stay.
-- Rolling: no table changes. The previous release calls the same functions
-- and never reads the setting; items it wrote are compared as they are.

CREATE FUNCTION opengeni_private.inbox_item_reopens_v1(
  p_status text, p_urgency text, p_next_urgency text, p_content jsonb, p_next_content jsonb
) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT p_status IN ('resolved', 'withdrawn')
    OR (p_status = 'dismissed' AND (
      p_content IS DISTINCT FROM p_next_content
      OR (p_next_urgency = 'time_sensitive' AND p_urgency IS DISTINCT FROM 'time_sensitive')))
$$;

-- An invoker: only the inbox's owner-run writers call it. `p_details` holds
-- subtitle, facts, link, serverQuestion and replySequence; a key it leaves
-- out keeps what the item has. `onlyTimeChanged` says the post tells nothing
-- new, though its text names another time.
CREATE FUNCTION opengeni_private.open_inbox_item_v2(
  p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_recipient text, p_kind text,
  p_source_key text, p_title text, p_body text, p_urgency text, p_choices jsonb,
  p_details jsonb
) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_title text := left(coalesce(nullif(btrim(p_title), ''), 'Needs you'), 200);
  v_body text := left(coalesce(btrim(p_body), ''), 2000);
  v_urgency text := coalesce(p_urgency, 'normal');
  v_choices jsonb := coalesce(p_choices, '[]'::jsonb);
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_subtitle text := coalesce(v_details ->> 'subtitle', '');
  v_facts jsonb := coalesce(nullif(v_details -> 'facts', 'null'::jsonb), '[]'::jsonb);
  v_link jsonb := nullif(v_details -> 'link', 'null'::jsonb);
  v_server_question jsonb := nullif(v_details -> 'serverQuestion', 'null'::jsonb);
  v_reply_sequence integer := (v_details ->> 'replySequence')::integer;
  v_prior opengeni_private.inbox_items%ROWTYPE;
  v_content jsonb;
  v_prior_content jsonb;
  v_opens boolean;
BEGIN
  INSERT INTO opengeni_private.inbox_items (
    account_id, workspace_id, session_id, recipient_subject_id, kind, source_key,
    title, body, urgency, choices, subtitle, facts, link, server_question
  ) VALUES (
    p_account_id, p_workspace_id, p_session_id, p_recipient, p_kind, p_source_key,
    v_title, v_body, v_urgency, v_choices, v_subtitle, v_facts, v_link, v_server_question
  )
  ON CONFLICT (session_id, kind, source_key, recipient_subject_id) DO NOTHING;
  IF FOUND THEN
    RETURN 'opened';
  END IF;
  SELECT item.* INTO v_prior FROM opengeni_private.inbox_items item
  WHERE item.session_id = p_session_id AND item.kind = p_kind
    AND item.source_key = p_source_key AND item.recipient_subject_id = p_recipient
  FOR UPDATE;
  IF NOT v_details ? 'subtitle' THEN v_subtitle := v_prior.subtitle; END IF;
  IF NOT v_details ? 'facts' THEN v_facts := v_prior.facts; END IF;
  IF NOT v_details ? 'link' THEN v_link := v_prior.link; END IF;
  IF NOT v_details ? 'serverQuestion' THEN
    v_server_question := v_prior.server_question;
  END IF;
  v_content := jsonb_build_object(
    'title', v_title, 'body', v_body, 'choices', v_choices,
    'subtitle', v_subtitle, 'facts', v_facts, 'link', v_link,
    'serverQuestion', v_server_question, 'replySequence', v_reply_sequence);
  v_prior_content := CASE WHEN v_details @> '{"onlyTimeChanged": true}' THEN v_content
    ELSE jsonb_build_object(
      'title', v_prior.title, 'body', v_prior.body, 'choices', v_prior.choices,
      'subtitle', v_prior.subtitle, 'facts', v_prior.facts, 'link', v_prior.link,
      -- A question that went away leaves nothing new to read.
      'serverQuestion', CASE WHEN v_server_question IS NOT NULL
        THEN v_prior.server_question END,
      'replySequence', CASE WHEN v_reply_sequence IS NOT NULL
        THEN v_prior.event_sequence END) END;
  v_opens := opengeni_private.inbox_item_reopens_v1(
    v_prior.status, v_prior.urgency, v_urgency, v_prior_content, v_content);
  UPDATE opengeni_private.inbox_items item SET
    title = v_title,
    body = v_body,
    choices = v_choices,
    urgency = v_urgency,
    subtitle = v_subtitle,
    facts = v_facts,
    link = v_link,
    server_question = v_server_question,
    status = CASE WHEN v_opens THEN 'open' ELSE item.status END,
    resolved_at = CASE WHEN v_opens THEN NULL ELSE item.resolved_at END,
    snoozed_until = CASE WHEN v_opens THEN NULL ELSE item.snoozed_until END,
    content_version = item.content_version + 1,
    updated_at = now()
  WHERE item.id = v_prior.id;
  RETURN CASE WHEN v_opens THEN 'opened'
    WHEN v_prior.status = 'dismissed' THEN 'still_dismissed' ELSE 'updated' END;
END
$$;

REVOKE ALL ON FUNCTION opengeni_private.inbox_item_reopens_v1(text, text, text, jsonb, jsonb)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION opengeni_private.open_inbox_item_v2(uuid, uuid, uuid, text, text, text, text, text, text, jsonb, jsonb)
  FROM PUBLIC;

-- Same signature, owner and grants; the callers that only have a title, a
-- message and choices keep it.
CREATE OR REPLACE FUNCTION opengeni_private.open_inbox_item_v1(
  p_account_id uuid, p_workspace_id uuid, p_session_id uuid, p_recipient text, p_kind text,
  p_source_key text, p_title text, p_body text, p_urgency text, p_choices jsonb DEFAULT '[]'::jsonb
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $$
BEGIN
  RETURN opengeni_private.open_inbox_item_v2(
    p_account_id, p_workspace_id, p_session_id, p_recipient, p_kind, p_source_key,
    p_title, p_body, p_urgency, p_choices, '{}'::jsonb) = 'opened';
END
$$;

CREATE OR REPLACE FUNCTION opengeni_private.project_inbox_for_session_event_v1() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path FROM CURRENT
    AS $_$BEGIN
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
  v_recipient text;
  v_question jsonb;
  v_count integer;
  v_approval jsonb;
  v_new boolean;
  v_outcome text;
  v_only_time_changed boolean;
  v_choices jsonb;
  v_sub_agent boolean;
  v_reply text;
  v_reply_title text;
  v_reply_sequence integer;
  v_target text;
  v_sender_label text;
  v_shared boolean;
  v_approval_title text;
  v_approval_source text;
  v_server_question jsonb;
  v_held record;
  v_held_recipient text;
  v_held_sequence integer;
  v_thread_task uuid;
  v_thread_mode text;
  v_thread_run_at timestamptz;
  v_thread_run_id uuid;
  v_thread text;
  v_newer uuid;
  v_newer_run_at timestamptz;
  v_late boolean;
  v_item record;
  v_repeat boolean;
  v_push boolean;
  v_prior_title text;
  v_prior_body text;
  v_prior_alerted boolean;
  v_thread_lock text;
  v_urgent boolean;
  v_snooze timestamptz;
  v_replaced integer;
BEGIN
  -- 1553: a sub-agent's question goes first to the agent that started it
  -- (held_for_agent). It reaches the person (inbox item and phone push) when
  -- the agent's turn that received it ends with it still open, when an agent
  -- turn fails or is cancelled before seeing it, or when the same sub-agent's
  -- pause also asks the person something.
  IF (NEW.type IN ('turn.completed', 'turn.failed', 'turn.cancelled', 'turn.superseded')
      AND NEW.turn_id IS NOT NULL)
    OR NEW.type IN ('session.requiresAction', 'session.humanInput.requested') THEN
    BEGIN
      FOR v_held IN
        UPDATE session_human_input_requests request
        SET held_for_agent = false, updated_at = now()
        FROM (
          -- Pauses whose notice the agent this event is about received; the
          -- key names the exact pause,
          -- child-requires-action:<session>:<turn>:<generation>.
          SELECT
            split_part(keyed.dedupe_key, ':', 2)::uuid AS session_id,
            split_part(keyed.dedupe_key, ':', 3)::uuid AS turn_id,
            split_part(keyed.dedupe_key, ':', 4)::integer AS turn_generation
          FROM (
            SELECT notice.dedupe_key
            FROM session_system_updates notice
            WHERE NEW.type LIKE 'turn.%'
              AND notice.workspace_id = NEW.workspace_id
              AND notice.session_id = NEW.session_id
              AND notice.delivered_turn_id = NEW.turn_id
              AND notice.kind = 'child_requires_action'
              AND notice.dedupe_key ~
                '^child-requires-action:[0-9a-f-]{36}:[0-9a-f-]{36}:[0-9]{1,9}$'
            UNION
            SELECT notice.dedupe_key
            FROM session_system_updates notice
            WHERE NEW.type IN ('turn.failed', 'turn.cancelled')
              AND notice.workspace_id = NEW.workspace_id
              AND notice.session_id = NEW.session_id
              AND notice.state = 'pending'
              AND notice.kind = 'child_requires_action'
              AND notice.dedupe_key ~
                '^child-requires-action:[0-9a-f-]{36}:[0-9a-f-]{36}:[0-9]{1,9}$'
            OFFSET 0
          ) keyed
          UNION
          -- This sub-agent's pause asks the person too: the whole pause goes to them.
          SELECT asked.session_id, asked.turn_id, asked.turn_generation
          FROM session_human_input_requests asked
          WHERE NEW.type IN ('session.requiresAction', 'session.humanInput.requested')
            AND asked.workspace_id = NEW.workspace_id
            AND asked.session_id = NEW.session_id
            AND asked.status = 'pending'
            AND asked.held_for_agent
            AND NOT EXISTS (
              SELECT 1 FROM session_human_input_requests mine
              WHERE mine.workspace_id = NEW.workspace_id
                AND mine.session_id = NEW.session_id
                AND mine.id::text = NEW.payload #>> '{request,id}'
                AND mine.held_for_agent
            )
        ) released
        WHERE request.workspace_id = NEW.workspace_id
          AND request.session_id = released.session_id
          AND request.turn_id = released.turn_id
          AND request.turn_generation = released.turn_generation
          AND request.status = 'pending'
          AND request.held_for_agent
        RETURNING request.id, request.session_id, request.turn_id, request.questions
      LOOP
        SELECT opengeni_private.session_person_v1(session.workspace_id, session.id,
            session.owner_subject_id, session.created_by_subject_id)
          INTO v_held_recipient
        FROM sessions session WHERE session.id = v_held.session_id;
        SELECT event.sequence INTO v_held_sequence
        FROM session_events event
        WHERE event.workspace_id = NEW.workspace_id
          AND event.session_id = v_held.session_id
          AND event.turn_id = v_held.turn_id
          AND event.type = 'session.humanInput.requested'
          AND event.payload #>> '{request,id}' = v_held.id::text
        ORDER BY event.sequence DESC
        LIMIT 1;
        v_question := v_held.questions -> 0;
        v_count := greatest(jsonb_array_length(v_held.questions), 1);
        v_choices := '[]'::jsonb;
        IF v_count = 1 AND v_question ->> 'kind' = 'single_select'
          AND jsonb_typeof(v_question -> 'options') = 'array'
          AND jsonb_array_length(v_question -> 'options') BETWEEN 2 AND 4 THEN
          SELECT coalesce(jsonb_agg(jsonb_build_object(
              'id', option.value ->> 'id', 'label', left(option.value ->> 'label', 40))
              ORDER BY option.ordinality), '[]'::jsonb)
            INTO v_choices
          FROM jsonb_array_elements(v_question -> 'options') WITH ORDINALITY AS option(value, ordinality)
          WHERE option.value ->> 'id' IS NOT NULL AND option.value ->> 'label' IS NOT NULL;
        END IF;
        IF v_held_recipient IS NOT NULL THEN
          PERFORM opengeni_private.open_inbox_item_v1(
            NEW.account_id, NEW.workspace_id, v_held.session_id, v_held_recipient, 'question',
            v_held.id::text,
            coalesce(v_question ->> 'prompt', 'The agent has a question for you'),
            CASE WHEN v_count > 1 THEN (v_count - 1)::text || CASE WHEN v_count = 2
              THEN ' more question' ELSE ' more questions' END ELSE '' END,
            'normal', v_choices);
          IF v_held_sequence IS NOT NULL THEN
            PERFORM opengeni_private.mark_inbox_item_event_v1(
              v_held.session_id, 'question', v_held.id::text, v_held_sequence);
          END IF;
        END IF;
        PERFORM opengeni_private.enqueue_native_push_v2(
          v_held.session_id, 'needs_input', 'held-question:' || v_held.id::text, NULL,
          left(coalesce(v_question ->> 'prompt', 'The agent has a question for you.'), 240),
          'session.humanInput.requested',
          jsonb_strip_nulls(jsonb_build_object('sequence', v_held_sequence)));
        -- Lists re-read the session: it now waits on the person.
        PERFORM pg_notify('opengeni_session_lists', json_build_object(
          'schema', TG_TABLE_SCHEMA, 'workspaceId', NEW.workspace_id,
          'sessionId', v_held.session_id, 'subjectId', NULL, 'all', false)::text);
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      -- Lists still show the question once the turn has ended.
      RAISE WARNING 'held question release skipped for event %: %', NEW.id, SQLSTATE;
    END;
  END IF;
  BEGIN
    IF NEW.type = 'turn.started' THEN
      -- Only a turn's first start: a resume after an approval or an answer
      -- continues the same turn, whose cards are not posted again.
      IF NEW.turn_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM session_events earlier
        WHERE earlier.workspace_id = NEW.workspace_id AND earlier.turn_id = NEW.turn_id
          AND earlier.type = 'turn.started' AND earlier.id <> NEW.id) THEN
        RETURN NULL;
      END IF;
      -- The agent works again: it no longer waits on the chat's connection
      -- cards, and one it still needs is posted again by this turn.
      UPDATE opengeni_private.inbox_items item
      SET status = 'withdrawn', resolved_at = now(), updated_at = now()
      WHERE item.session_id = NEW.session_id AND item.kind = 'notification'
        AND starts_with(item.source_key, 'connection-card:')
        AND item.status IN ('open', 'dismissed');
      RETURN NULL;
    END IF;
    SELECT opengeni_private.session_person_v1(session.workspace_id, session.id,
        session.owner_subject_id, session.created_by_subject_id),
      session.parent_session_id IS NOT NULL,
      session.visibility = 'workspace_shared'
      INTO v_recipient, v_sub_agent, v_shared
    FROM sessions session WHERE session.id = NEW.session_id;
    IF NEW.type IN ('session.notification.posted', 'session.notification.withdrawn')
      AND NEW.turn_id IS NOT NULL THEN
      SELECT opengeni_private.session_person_v1(NEW.workspace_id, NULL,
        turn.initiating_human_subject_id, turn.initiating_human_subject_id)
      INTO v_recipient FROM session_turns turn
      WHERE turn.id = NEW.turn_id AND turn.session_id = NEW.session_id
        AND turn.workspace_id = NEW.workspace_id;
    END IF;
    IF v_recipient IS NULL THEN
      RETURN NULL;
    END IF;

    CASE NEW.type
    WHEN 'session.humanInput.requested' THEN
      -- 1553: held for the agent that started this sub-agent; see above.
      IF EXISTS (
        SELECT 1 FROM session_human_input_requests request
        WHERE request.workspace_id = NEW.workspace_id
          AND request.session_id = NEW.session_id
          AND request.id::text = NEW.payload #>> '{request,id}'
          AND request.held_for_agent
      ) THEN
        RETURN NULL;
      END IF;
      v_question := NEW.payload #> '{request,questions,0}';
      v_count := coalesce(jsonb_array_length(NEW.payload #> '{request,questions}'), 1);
      v_choices := '[]'::jsonb;
      IF v_count = 1 AND v_question ->> 'kind' = 'single_select'
        AND jsonb_typeof(v_question -> 'options') = 'array'
        AND jsonb_array_length(v_question -> 'options') BETWEEN 2 AND 4 THEN
        SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', option.value ->> 'id', 'label', left(option.value ->> 'label', 40))
            ORDER BY option.ordinality), '[]'::jsonb)
          INTO v_choices
        FROM jsonb_array_elements(v_question -> 'options') WITH ORDINALITY AS option(value, ordinality)
        WHERE option.value ->> 'id' IS NOT NULL AND option.value ->> 'label' IS NOT NULL;
      END IF;
      PERFORM opengeni_private.open_inbox_item_v1(
        NEW.account_id, NEW.workspace_id, NEW.session_id, v_recipient, 'question',
        NEW.payload #>> '{request,id}',
        coalesce(v_question ->> 'prompt', 'The agent has a question for you'),
        CASE WHEN v_count > 1 THEN (v_count - 1)::text || CASE WHEN v_count = 2
          THEN ' more question' ELSE ' more questions' END ELSE '' END,
        'normal', v_choices);
      PERFORM opengeni_private.mark_inbox_item_event_v1(
        NEW.session_id, 'question', NEW.payload #>> '{request,id}', NEW.sequence);
    WHEN 'session.requiresAction' THEN
      FOR v_approval IN SELECT value FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(NEW.payload -> 'approvals') = 'array'
          THEN NEW.payload -> 'approvals' ELSE '[]'::jsonb END)
      LOOP
        IF v_approval ->> 'id' IS NOT NULL THEN
          v_approval_title := opengeni_private.inbox_approval_title_v1(v_approval);
          v_approval_source := opengeni_private.inbox_approval_source_v1(v_approval);
          v_server_question := opengeni_private.inbox_server_question_v1(v_approval);
          IF v_server_question IS NOT NULL THEN
            -- The tool's MCP server asks the person mid-call: the item is
            -- its question, under the call it belongs to. A question asked
            -- again after an answer has no display details; it keeps the
            -- call's title the item already shows.
            IF jsonb_typeof(v_approval -> 'display') IS DISTINCT FROM 'object' THEN
              SELECT coalesce(nullif(item.body, ''), v_approval_title) INTO v_approval_source
              FROM opengeni_private.inbox_items item
              WHERE item.session_id = NEW.session_id AND item.kind = 'approval'
                AND item.source_key = v_approval ->> 'id'
                AND item.recipient_subject_id = v_recipient;
              IF NOT FOUND THEN
                v_approval_source := v_approval_title;
              END IF;
            ELSE
              v_approval_source := v_approval_title;
            END IF;
            v_approval_title := opengeni_private.inbox_server_question_text_v1(v_approval);
          -- A later pause of the same turn names its remaining approvals
          -- without display details; keep what the open item already says.
          ELSIF jsonb_typeof(v_approval -> 'display') IS DISTINCT FROM 'object' THEN
            SELECT item.title, item.body INTO v_approval_title, v_approval_source
            FROM opengeni_private.inbox_items item
            WHERE item.session_id = NEW.session_id AND item.kind = 'approval'
              AND item.source_key = v_approval ->> 'id'
              AND item.recipient_subject_id = v_recipient
              AND item.status IN ('open', 'dismissed');
            IF NOT FOUND THEN
              v_approval_title := opengeni_private.inbox_approval_title_v1(v_approval);
              v_approval_source := opengeni_private.inbox_approval_source_v1(v_approval);
            END IF;
          END IF;
          -- 2144: a new question from the server is new content, so it
          -- reopens an item the person set aside for an earlier one.
          PERFORM opengeni_private.open_inbox_item_v2(
            NEW.account_id, NEW.workspace_id, NEW.session_id, v_recipient, 'approval',
            v_approval ->> 'id',
            v_approval_title, v_approval_source,
            'normal', '[]'::jsonb,
            jsonb_build_object('serverQuestion', v_server_question));
          PERFORM opengeni_private.mark_inbox_item_event_v1(
            NEW.session_id, 'approval', v_approval ->> 'id', NEW.sequence);
        END IF;
      END LOOP;
    WHEN 'user.humanInputResponse' THEN
      PERFORM opengeni_private.close_inbox_items_v1(
        NEW.session_id, ARRAY['question'], NEW.payload ->> 'requestId', 'resolved');
    WHEN 'user.approvalDecision' THEN
      PERFORM opengeni_private.close_inbox_items_v1(
        NEW.session_id, ARRAY['approval'], NEW.payload ->> 'approvalId', 'resolved');
    WHEN 'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.superseded' THEN
      -- A finished turn can no longer take an answer or a decision,
      -- except Opengeni's own secret approval cards, which outlive it.
      UPDATE opengeni_private.inbox_items item
      SET status = 'resolved', resolved_at = now(), updated_at = now()
      WHERE item.session_id = NEW.session_id
        AND item.kind IN ('question', 'approval')
        AND item.status IN ('open', 'dismissed')
        AND NOT (item.kind = 'question' AND EXISTS (
          SELECT 1 FROM session_human_input_requests request
          WHERE request.session_id = NEW.session_id
            AND request.id::text = item.source_key
            AND request.origin = 'secret_use_approval'
            AND request.status = 'pending'));
      -- For people who keep replies in their inbox, a finished reply in a
      -- top-level session refreshes that session's one reply item. It stays,
      -- read or not, until the person clears it; a later reply brings a
      -- cleared one back.
      IF NEW.type = 'turn.completed' AND NEW.turn_id IS NOT NULL
        AND NOT coalesce(v_sub_agent, false)
        AND opengeni_private.session_hands_back_v1(NEW.session_id, NEW.turn_id)
        AND NOT opengeni_private.session_replies_muted_v1(NEW.session_id)
        AND EXISTS (
          SELECT 1 FROM opengeni_private.inbox_settings settings
          WHERE settings.account_id = NEW.account_id
            AND settings.subject_id = v_recipient
            AND settings.replies
        ) THEN
        SELECT event.payload ->> 'text', event.sequence INTO v_reply, v_reply_sequence
        FROM session_events event
        WHERE event.workspace_id = NEW.workspace_id
          AND event.session_id = NEW.session_id
          AND event.type = 'agent.message.completed'
          AND event.turn_id = NEW.turn_id
          AND event.sequence < NEW.sequence
          -- 1289: the answer, as the chat and the phone push show it.
          AND coalesce(event.payload ->> 'phase', '') <> 'commentary'
          AND nullif(btrim(event.payload ->> 'text'), '') IS NOT NULL
        ORDER BY event.sequence DESC
        LIMIT 1;
        -- 1289: an answer that is the no-reply token is nothing for the
        -- person, so a quiet turn opens no item.
        IF v_reply IS NOT NULL AND NOT opengeni_private.no_reply_text_v1(v_reply) THEN
          v_reply := regexp_replace(v_reply, '^\s+|\s+$', '', 'g');
          v_reply_title := btrim(regexp_replace(
            split_part(v_reply, E'\n', 1), '^[#>*\-\s]+|[*_`]', '', 'g'));
          -- 2144: each reply is a new message, even one in the same words.
          PERFORM opengeni_private.open_inbox_item_v2(
            NEW.account_id, NEW.workspace_id, NEW.session_id, v_recipient, 'reply', 'reply',
            left(coalesce(nullif(v_reply_title, ''), 'The agent replied'), 160),
            left(regexp_replace(substr(v_reply, char_length(split_part(v_reply, E'\n', 1)) + 1),
              '^\s+|\s+$', '', 'g'), 600),
            'normal', '[]'::jsonb,
            jsonb_build_object('replySequence', v_reply_sequence));
          PERFORM opengeni_private.mark_inbox_item_event_v1(
            NEW.session_id, 'reply', 'reply', v_reply_sequence);
        END IF;
      END IF;
    WHEN 'goal.paused' THEN
      -- Only an agent's pause in a top-level session waits on the person; a
      -- person's own pause does not, and a sub-agent's waits on its parent.
      -- ...and only for people who asked to see paused goals in their inbox.
      IF NEW.payload ->> 'actor' = 'agent' AND NOT coalesce(v_sub_agent, false)
        AND EXISTS (
          SELECT 1 FROM opengeni_private.inbox_settings settings
          WHERE settings.account_id = NEW.account_id
            AND settings.subject_id = v_recipient
            AND settings.paused_goals
        ) THEN
        PERFORM opengeni_private.open_inbox_item_v1(
          NEW.account_id, NEW.workspace_id, NEW.session_id, v_recipient, 'goal_paused',
          'goal', coalesce(nullif(btrim(NEW.payload ->> 'rationale'), ''),
            'The goal is paused until you step in'),
          '', 'normal');
        PERFORM opengeni_private.mark_inbox_item_event_v1(
          NEW.session_id, 'goal_paused', 'goal', NEW.sequence);
      END IF;
    WHEN 'goal.resumed', 'goal.cleared', 'goal.completed', 'goal.set' THEN
      PERFORM opengeni_private.close_inbox_items_v1(
        NEW.session_id, ARRAY['goal_paused'], 'goal', 'resolved');
    WHEN 'session.notification.posted' THEN
      v_target := coalesce(nullif(NEW.payload ->> 'recipientSubjectId', ''), v_recipient);
      IF v_target <> v_recipient THEN
        -- Another member: only while they belong to this workspace and allow it.
        IF NOT EXISTS (
            SELECT 1 FROM workspace_memberships membership
            WHERE membership.workspace_id = NEW.workspace_id
              AND membership.subject_id = v_target)
          OR NOT opengeni_private.member_notifications_allowed_v1(NEW.workspace_id, v_target)
        THEN
          RETURN NULL;
        END IF;
        v_sender_label := left(coalesce(nullif(btrim(NEW.payload #>> '{sender,label}'), ''),
          'A teammate'), 200);
      END IF;
      -- 1957: a note the person's own schedule posts belongs to the
      -- schedule's thread: the posting turn's timed, manual or first run,
      -- else the run the scheduler started this chat for, while it is the
      -- schedule's latest. Event runs never thread (each event is its own
      -- alert). A connection card waits on the person and never joins one.
      v_thread_task := NULL;
      v_thread_mode := NULL;
      v_thread_run_at := NULL;
      v_thread_run_id := NULL;
      IF v_target = v_recipient AND NEW.turn_id IS NOT NULL
        AND NOT starts_with(coalesce(NEW.payload ->> 'key', ''), 'connection-card:') THEN
        SELECT run.task_id, task.run_mode, run.created_at, run.id
          INTO v_thread_task, v_thread_mode, v_thread_run_at, v_thread_run_id
        FROM session_turns turn
        JOIN scheduled_task_runs run
          ON run.workspace_id = turn.workspace_id AND run.id = turn.scheduled_task_run_id
        JOIN scheduled_tasks task ON task.workspace_id = run.workspace_id AND task.id = run.task_id
        WHERE turn.id = NEW.turn_id AND turn.workspace_id = NEW.workspace_id
          AND turn.session_id = NEW.session_id
          AND run.trigger_type IN ('scheduled', 'manual', 'initial');
        IF v_thread_task IS NULL THEN
          SELECT run.task_id, task.run_mode, run.created_at, run.id
          INTO v_thread_task, v_thread_mode, v_thread_run_at, v_thread_run_id
          FROM sessions session
          JOIN scheduled_task_runs run
            ON run.workspace_id = session.workspace_id
            AND run.id = CASE WHEN session.created_by_context ->> 'scheduledTaskRunId'
                ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN (session.created_by_context ->> 'scheduledTaskRunId')::uuid END
            AND run.session_id = session.id
          JOIN scheduled_tasks task ON task.workspace_id = run.workspace_id AND task.id = run.task_id
          WHERE session.id = NEW.session_id AND session.workspace_id = NEW.workspace_id
            AND session.created_by_kind = 'service'
            AND session.created_by_subject_id = 'scheduler'
            AND task.run_mode = 'new_session_per_run'
            AND run.trigger_type IN ('scheduled', 'manual', 'initial')
            AND NOT EXISTS (
              SELECT 1 FROM scheduled_task_runs later
              WHERE later.workspace_id = run.workspace_id
                AND later.task_id = run.task_id
                AND later.created_at > run.created_at
                AND later.trigger_type IN ('scheduled', 'manual', 'initial'));
        END IF;
      END IF;
      v_thread := CASE WHEN v_thread_task IS NOT NULL THEN 'schedule:' || v_thread_task::text END;
      v_urgent := coalesce(NEW.payload ->> 'urgency', 'normal') = 'time_sensitive';
      -- One note at a time per thread, taken before this note's row is
      -- written or updated, so the thread lock always comes before any of
      -- its rows' locks and concurrent runs cannot deadlock.
      IF v_thread IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(
          'inbox-thread:' || NEW.account_id::text || ':' || v_target || ':' || v_thread, 0));
        -- What this key's note said, and whether the phone showed it still
        -- unread, before this post updates it in place (null when there is
        -- none). An alert the person already read is no longer on the phone.
        SELECT item.title, item.body,
            item.seen_version < item.content_version
              AND item.thread_alerted_version IS NOT DISTINCT FROM item.content_version
          INTO v_prior_title, v_prior_body, v_prior_alerted
        FROM opengeni_private.inbox_items item
        WHERE item.session_id = NEW.session_id AND item.kind = 'notification'
          AND item.source_key = NEW.payload ->> 'key'
          AND item.recipient_subject_id = v_target;
      END IF;
      -- 2144: the capacity notice records the facts its text is built from.
      -- When they differ from its last post's only in the reset, the wait is
      -- the one the person already knows about.
      v_only_time_changed := false;
      IF NEW.payload @> '{"origin": {"kind": "platform", "type": "capacity_wait"}}' THEN
        SELECT (posted.payload -> 'origin') #- '{facts,resetsAt}'
            IS NOT DISTINCT FROM (NEW.payload -> 'origin') #- '{facts,resetsAt}'
          INTO v_only_time_changed
        FROM opengeni_private.inbox_items item
        JOIN session_events posted ON posted.workspace_id = item.workspace_id
          AND posted.session_id = item.session_id AND posted.sequence = item.event_sequence
        WHERE item.session_id = NEW.session_id AND item.kind = 'notification'
          AND item.source_key = NEW.payload ->> 'key'
          AND item.recipient_subject_id = v_target;
      END IF;
      v_outcome := opengeni_private.open_inbox_item_v2(
        NEW.account_id, NEW.workspace_id, NEW.session_id, v_target, 'notification',
        NEW.payload ->> 'key', NEW.payload ->> 'title', NEW.payload ->> 'body',
        coalesce(NEW.payload ->> 'urgency', 'normal'), '[]'::jsonb,
        jsonb_build_object(
          'subtitle', left(coalesce(btrim(NEW.payload ->> 'subtitle'), ''), 120),
          'facts', CASE WHEN jsonb_typeof(NEW.payload -> 'facts') = 'array'
            AND jsonb_array_length(NEW.payload -> 'facts') <= 4
            THEN NEW.payload -> 'facts' ELSE '[]'::jsonb END,
          'link', CASE WHEN jsonb_typeof(NEW.payload -> 'link') = 'object'
            THEN NEW.payload -> 'link' END,
          'onlyTimeChanged', coalesce(v_only_time_changed, false)));
      v_new := v_outcome = 'opened';
      UPDATE opengeni_private.inbox_items item SET
        event_sequence = NEW.sequence,
        sender_subject_id = CASE WHEN v_target <> v_recipient THEN v_recipient END,
        sender_label = v_sender_label,
        thread_key = v_thread,
        posted_turn_id = NEW.turn_id,
        -- Never earlier than a newer run whose note it took over (below).
        thread_run_at = CASE WHEN v_thread IS NOT NULL
          THEN greatest(item.thread_run_at, v_thread_run_at) END,
        thread_run_id = CASE WHEN v_thread IS NOT NULL THEN v_thread_run_id END,
        superseded_by_item_id = NULL,
        thread_aware = true
      FROM opengeni_private.inbox_items prior
      WHERE prior.id = item.id
        AND item.session_id = NEW.session_id AND item.kind = 'notification'
        AND item.source_key = NEW.payload ->> 'key'
        AND item.recipient_subject_id = v_target
      RETURNING item.id, item.status, item.title, item.body,
        prior.superseded_by_item_id IS NOT NULL AS reopened
        INTO v_item;
      -- 1957: the thread's current note replaces its open notes from other
      -- turns (a run's own notes stay side by side). They are resolved, not
      -- removed: each stays in its chat and is listed on this note. Notes
      -- from before 1954 have no thread; those in chats this schedule
      -- started for one of its timed, manual or first runs are replaced too.
      -- The thread lock taken above keeps concurrent runs from both staying
      -- open.
      v_repeat := false;
      v_snooze := NULL;
      v_replaced := 0;
      v_late := false;
      v_newer := NULL;
      v_newer_run_at := NULL;
      IF v_thread IS NOT NULL AND v_item.status = 'open' THEN
        -- A note from an older run posted after a newer run's note (runs may
        -- overlap) is history under the newer note: it replaces nothing and
        -- alerts no phone. A time-sensitive one still replaces it and alerts.
        -- A note from before 1954 has no run time: its chat's run gives it.
        -- The newer note is locked and checked still open before this note
        -- files under it. A Dismiss (the person's or an agent's) takes no
        -- thread lock, so one in flight is waited for, and a note it closed
        -- is passed over for the next newer one: this note never hides
        -- behind a note that is leaving the inbox.
        LOOP
          SELECT candidate.id, candidate.run_at INTO v_newer, v_newer_run_at
          FROM (
            SELECT item.id, item.thread_run_at AS run_at, item.created_at
            FROM opengeni_private.inbox_items item
            WHERE item.account_id = NEW.account_id
              AND item.recipient_subject_id = v_target
              AND item.status = 'open'
              AND item.kind = 'notification'
              AND item.id <> v_item.id
              AND item.thread_key = v_thread
              -- A run's own notes stay side by side, never late.
              AND item.thread_run_id IS DISTINCT FROM v_thread_run_id
              AND item.thread_run_at > v_thread_run_at
            UNION ALL
            SELECT item.id, legacy_run.run_at, item.created_at
            FROM opengeni_private.inbox_items item
            CROSS JOIN LATERAL (
              SELECT max(run.created_at) AS run_at
              FROM scheduled_task_runs run
              WHERE run.workspace_id = item.workspace_id
                AND run.session_id = item.session_id
                AND run.task_id = v_thread_task
                AND run.trigger_type IN ('scheduled', 'manual', 'initial')) legacy_run
            WHERE v_thread_mode = 'new_session_per_run'
              AND item.account_id = NEW.account_id
              AND item.recipient_subject_id = v_target
              AND item.status = 'open'
              AND item.kind = 'notification'
              AND item.sender_subject_id IS NULL
              AND NOT starts_with(item.source_key, 'connection-card:')
              AND item.thread_key IS NULL AND item.posted_turn_id IS NULL
              AND item.thread_aware IS NULL
              AND item.source_key <> 'schedule-' || v_thread_task::text
              AND item.session_id IS NOT NULL AND item.session_id <> NEW.session_id
              AND item.workspace_id = NEW.workspace_id
              AND legacy_run.run_at > v_thread_run_at
          ) candidate
          ORDER BY candidate.run_at DESC, candidate.created_at DESC
          LIMIT 1;
          EXIT WHEN v_newer IS NULL;
          PERFORM 1 FROM opengeni_private.inbox_items item
          WHERE item.id = v_newer AND item.status = 'open'
          FOR NO KEY UPDATE;
          EXIT WHEN FOUND;
        END LOOP;
        v_late := v_newer IS NOT NULL AND NOT v_urgent;
      END IF;
      IF v_late THEN
        UPDATE opengeni_private.inbox_items item
        SET status = 'resolved', resolved_at = now(), updated_at = now(),
          superseded_by_item_id = v_newer
        WHERE item.id = v_item.id
        RETURNING coalesce(item.thread_earlier_count, 0) INTO v_replaced;
        -- A reopened note was counted when it was first replaced.
        -- A newer note from before 1954 joins the thread, with its run time.
        UPDATE opengeni_private.inbox_items item
        SET thread_earlier_count = CASE WHEN v_item.reopened THEN item.thread_earlier_count
            ELSE coalesce(item.thread_earlier_count, 0) + 1 + v_replaced END,
          thread_key = v_thread,
          thread_run_at = greatest(item.thread_run_at, v_newer_run_at)
        WHERE item.id = v_newer;
      ELSIF v_thread IS NOT NULL AND v_item.status = 'open' THEN
        WITH replaced AS (
          UPDATE opengeni_private.inbox_items item
          SET status = 'resolved', resolved_at = now(), updated_at = now(),
            superseded_by_item_id = v_item.id,
            thread_key = v_thread
          WHERE item.account_id = NEW.account_id
            AND item.recipient_subject_id = v_target
            AND item.status = 'open'
            AND item.kind = 'notification'
            AND item.id <> v_item.id
            AND item.sender_subject_id IS NULL
            AND NOT starts_with(item.source_key, 'connection-card:')
            AND (
              (item.thread_key = v_thread
                AND item.posted_turn_id IS DISTINCT FROM NEW.turn_id
                -- A chat started for one run is that run, whatever its turns.
                AND NOT (v_thread_mode = 'new_session_per_run'
                  AND item.session_id = NEW.session_id))
              OR (v_thread_mode = 'new_session_per_run'
                AND item.thread_key IS NULL AND item.posted_turn_id IS NULL
                AND item.thread_aware IS NULL
                -- The schedule's blocker notice clears with its blocker.
                AND item.source_key <> 'schedule-' || v_thread_task::text
                AND item.session_id IS NOT NULL AND item.session_id <> NEW.session_id
                AND item.workspace_id = NEW.workspace_id
                AND EXISTS (
                  SELECT 1 FROM scheduled_task_runs run
                  WHERE run.workspace_id = item.workspace_id
                    AND run.session_id = item.session_id
                    AND run.task_id = v_thread_task
                    AND run.trigger_type IN ('scheduled', 'manual', 'initial')))
            )
          RETURNING item.title, item.body,
            -- Unread, and its current content is what the phone was alerted
            -- with: not changed in place since (never null, so bool_and
            -- below skips no row).
            item.seen_version < item.content_version
              AND item.thread_alerted_version IS NOT DISTINCT FROM item.content_version
              AS repeatable,
            item.snoozed_until, item.thread_earlier_count, item.thread_run_at
        )
        -- A repeat only when every note it replaces says the same and one of
        -- them is the thread's last alert, unread and unchanged since: the
        -- phone keeps one alert per thread, the last one sent, and only that
        -- note carries `thread_alerted_version` (each push clears the
        -- others'). So a note that repeats only one of several replaced
        -- notes, or a note its run changed in place without an alert, alerts.
        SELECT coalesce(bool_and(replaced.title = v_item.title AND replaced.body = v_item.body)
              AND bool_or(replaced.repeatable), false),
            CASE WHEN bool_and(replaced.title = v_item.title AND replaced.body = v_item.body)
              THEN max(replaced.snoozed_until) FILTER (WHERE replaced.snoozed_until > now()) END,
            coalesce(sum(1 + coalesce(replaced.thread_earlier_count, 0)), 0)::integer,
            greatest(max(replaced.thread_run_at), v_newer_run_at)
          INTO v_repeat, v_snooze, v_replaced, v_newer_run_at
        FROM replaced;
        -- Nor while the phone may show a newer alert of a note that left
        -- the inbox without being replaced (withdrawn or dismissed) and
        -- that no later alert of the thread has replaced. A statement of
        -- its own, so a withdrawal the replace above waited for is seen.
        IF v_repeat AND EXISTS (
          SELECT 1 FROM opengeni_private.inbox_items stranded
          WHERE stranded.account_id = NEW.account_id
            AND stranded.recipient_subject_id = v_target
            AND stranded.thread_key = v_thread
            AND stranded.thread_key IS NOT NULL
            AND stranded.superseded_by_item_id IS NULL
            AND stranded.status <> 'open'
            AND stranded.thread_alerted_version IS NOT NULL
        ) THEN
          v_repeat := false;
        END IF;
        -- A repeat keeps the snooze of the note it repeats; a changed or
        -- time-sensitive note breaks through.
        IF v_urgent THEN
          v_snooze := NULL;
        END IF;
        -- The current note stands for the newest run it replaced: a
        -- time-sensitive note from an older run that replaced a newer run's
        -- note takes that run's time, so a run between the two that reports
        -- later is still late and can't bury the alert.
        IF v_newer_run_at > v_thread_run_at THEN
          UPDATE opengeni_private.inbox_items item
          SET thread_run_at = greatest(item.thread_run_at, v_newer_run_at)
          WHERE item.id = v_item.id;
        END IF;
        -- How many notes the thread has replaced, carried on the current
        -- note so the inbox list never counts the thread: each replaced note
        -- plus the ones it had replaced. A note that replaced this one and is
        -- now replaced by it again already counts it once.
        IF v_replaced > 0 OR v_snooze IS NOT NULL THEN
          UPDATE opengeni_private.inbox_items item
          SET thread_earlier_count = CASE
              WHEN v_replaced = 0 THEN item.thread_earlier_count
              WHEN v_item.reopened
                THEN greatest(coalesce(item.thread_earlier_count, 0), v_replaced - 1)
              ELSE coalesce(item.thread_earlier_count, 0) + v_replaced END,
            snoozed_until = CASE WHEN v_snooze IS NOT NULL
                AND (item.snoozed_until IS NULL OR item.snoozed_until < v_snooze)
              THEN v_snooze ELSE item.snoozed_until END
          WHERE item.id = v_item.id;
        END IF;
      END IF;
      -- An update in place is silent; only a new notification alerts the phone.
      -- 1957: so is a thread's note that only repeats an unread one it
      -- replaced (unless time-sensitive) or keeps a replaced note's snooze;
      -- another replaces the thread's earlier notification on the phone.
      v_push := v_new AND NOT v_late AND NOT (v_repeat AND NOT v_urgent) AND v_snooze IS NULL;
      -- A thread's note that alerts, or silently repeats notes the phone
      -- shows, is what the phone shows now. An update in place moves past
      -- it unless it leaves the title and message as the phone shows them.
      IF v_thread IS NOT NULL AND (v_push OR (v_new AND NOT v_late AND v_repeat)
          OR (NOT v_new AND coalesce(v_prior_alerted, false)
            AND v_item.title = v_prior_title AND v_item.body = v_prior_body)) THEN
        UPDATE opengeni_private.inbox_items item
        SET thread_alerted_version = item.content_version
        WHERE item.id = v_item.id;
      END IF;
      -- This alert replaces the thread's last one on the phone, whichever
      -- note it came from: open (the same run's other note) or one that left
      -- the inbox since.
      IF v_push AND v_thread IS NOT NULL THEN
        UPDATE opengeni_private.inbox_items stranded
        SET thread_alerted_version = NULL
        WHERE stranded.account_id = NEW.account_id
          AND stranded.recipient_subject_id = v_target
          AND stranded.thread_key = v_thread
          AND stranded.thread_key IS NOT NULL
          AND stranded.superseded_by_item_id IS NULL
          AND stranded.status <> 'open'
          AND stranded.thread_alerted_version IS NOT NULL;
        UPDATE opengeni_private.inbox_items sibling
        SET thread_alerted_version = NULL
        WHERE sibling.account_id = NEW.account_id
          AND sibling.recipient_subject_id = v_target
          AND sibling.status = 'open'
          AND sibling.thread_key = v_thread
          AND sibling.thread_alerted_version IS NOT NULL
          AND sibling.id <> v_item.id;
      END IF;
      IF v_push THEN
        PERFORM opengeni_private.enqueue_native_push_v3(
          NEW.session_id, 'agent',
          CASE WHEN v_target = v_recipient THEN NEW.id::text
            ELSE NEW.id::text || ':' || v_target END,
          NEW.payload ->> 'title',
          coalesce(nullif(NEW.payload ->> 'body', ''), NEW.payload ->> 'title'), NEW.type,
          jsonb_strip_nulls(jsonb_build_object(
            'subtitle', CASE WHEN v_target = v_recipient
              THEN nullif(btrim(NEW.payload ->> 'subtitle'), '')
              ELSE left('From ' || v_sender_label || coalesce(
                ' · ' || nullif(btrim(NEW.payload ->> 'subtitle'), ''), ''), 160) END,
            'facts', CASE WHEN jsonb_typeof(NEW.payload -> 'facts') = 'array'
              THEN NEW.payload -> 'facts' END,
            'urgency', NEW.payload ->> 'urgency',
            'sequence', CASE WHEN v_target = v_recipient OR coalesce(v_shared, false)
              THEN NEW.sequence END,
            'collapseKey', v_thread,
            'threadOrder', CASE WHEN v_thread IS NOT NULL
              THEN nextval('opengeni_private.native_push_thread_order_seq') END)),
          v_target,
          -- Another member's private session would not open for them.
          v_target = v_recipient OR coalesce(v_shared, false));
      END IF;
      -- 2144: what became of this post, for the poster to read in this
      -- transaction: '<event id>:<outcome>'.
      PERFORM set_config('opengeni_inbox.notice_outcome', NEW.id::text || ':'
        || CASE WHEN v_late THEN 'filed_late'
          WHEN v_new AND NOT v_push THEN 'opened_quietly' ELSE v_outcome END, true);
    WHEN 'session.notification.withdrawn' THEN
      -- 1957: a thread's note is withdrawn under its thread's lock, taken
      -- before the note's row as when posting, so a withdrawal and another
      -- run's note can't deadlock (one of them would be dropped). A note
      -- from before 1954 in a schedule's run chat takes that schedule's
      -- lock too: an older run's late post may file itself under it, and
      -- must see whether it was withdrawn.
      FOR v_thread_lock IN
        WITH withdrawn AS (
          SELECT item.account_id, item.recipient_subject_id, item.workspace_id,
            item.session_id, item.thread_key,
            item.thread_aware IS NULL AND item.posted_turn_id IS NULL AS legacy
          FROM opengeni_private.inbox_items item
          WHERE item.session_id = NEW.session_id AND item.kind = 'notification'
            AND item.status IN ('open', 'dismissed')
            AND CASE WHEN nullif(NEW.payload ->> 'recipientSubjectId', '') IS NULL
              THEN NEW.payload ->> 'key' IS NULL OR item.source_key = NEW.payload ->> 'key'
              ELSE item.source_key = NEW.payload ->> 'key'
                AND item.recipient_subject_id = NEW.payload ->> 'recipientSubjectId' END
        )
        SELECT 'inbox-thread:' || note.account_id::text || ':'
            || note.recipient_subject_id || ':' || note.thread
        FROM (
          SELECT withdrawn.account_id, withdrawn.recipient_subject_id,
            withdrawn.thread_key AS thread
          FROM withdrawn
          WHERE withdrawn.thread_key IS NOT NULL
          UNION
          -- Only a note from before 1954 looks up its chat's schedule runs
          -- (filtered before the join); the withdrawal closes it, so it is
          -- looked up once.
          SELECT withdrawn.account_id, withdrawn.recipient_subject_id,
            'schedule:' || legacy_run.task_id::text
          FROM withdrawn
          JOIN scheduled_task_runs legacy_run
            ON legacy_run.workspace_id = withdrawn.workspace_id
              AND legacy_run.session_id = withdrawn.session_id
              AND legacy_run.trigger_type IN ('scheduled', 'manual', 'initial')
          WHERE withdrawn.thread_key IS NULL AND withdrawn.legacy
        ) note
        ORDER BY 1
      LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended(v_thread_lock, 0));
      END LOOP;
      IF nullif(NEW.payload ->> 'recipientSubjectId', '') IS NULL THEN
        PERFORM opengeni_private.close_inbox_items_v1(
          NEW.session_id, ARRAY['notification'], NEW.payload ->> 'key', 'withdrawn');
      ELSE
        UPDATE opengeni_private.inbox_items item
        SET status = 'withdrawn', resolved_at = now(), updated_at = now()
        WHERE item.session_id = NEW.session_id AND item.kind = 'notification'
          AND item.source_key = NEW.payload ->> 'key'
          AND item.recipient_subject_id = NEW.payload ->> 'recipientSubjectId'
          AND item.status IN ('open', 'dismissed');
      END IF;
    ELSE
      NULL;
    END CASE;
  EXCEPTION WHEN OTHERS THEN
    -- The inbox must never abort the lifecycle transaction that caused it.
    RAISE WARNING 'inbox projection skipped for event %: %', NEW.id, SQLSTATE;
  END;
  RETURN NULL;
END;
END
$_$;

DO $repeated_inbox_notices$
DECLARE
  data_schema text := current_schema();
BEGIN
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.project_inbox_for_session_event_v1() SET search_path = pg_catalog, %I, pg_temp',
    data_schema
  );
  EXECUTE format(
    'ALTER FUNCTION opengeni_private.open_inbox_item_v1(uuid,uuid,uuid,text,text,text,text,text,text,jsonb) SET search_path = pg_catalog, %I, pg_temp',
    data_schema
  );

  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.deliver_app_notification_v1(p_notification uuid)
    RETURNS integer
    LANGUAGE plpgsql
    VOLATILE
    SECURITY DEFINER
    SET search_path = pg_catalog, %1$I, pg_temp
    AS $body$
    DECLARE
      v_sent app_notifications%%ROWTYPE;
      v_recipient text;
      v_key text;
      v_opens boolean;
      v_prior opengeni_private.inbox_items%%ROWTYPE;
      v_item uuid;
      v_version integer;
      v_from_other boolean;
      v_delivered integer := 0;
    BEGIN
      -- Only a send made in this transaction, read under the caller's
      -- workspace row security: an old send is never delivered again.
      SELECT sent.* INTO v_sent FROM app_notifications sent
      WHERE sent.id = p_notification AND sent.created_at = now();
      IF NOT FOUND THEN
        RETURN 0;
      END IF;
      v_key := 'app:' || v_sent.site_id::text || ':' || v_sent.notice_key;
      FOREACH v_recipient IN ARRAY v_sent.recipients LOOP
        BEGIN
          v_from_other := v_recipient IS DISTINCT FROM v_sent.sender_subject_id;
          -- The same key updates the person's notice in place, like an
          -- agent's notification, under the same rule (2144).
          SELECT item.* INTO v_prior FROM opengeni_private.inbox_items item
          WHERE item.account_id = v_sent.account_id AND item.recipient_subject_id = v_recipient
            AND item.kind = 'notification' AND item.source_key = v_key
            AND item.session_id IS NULL
          FOR UPDATE;
          v_opens := NOT FOUND OR opengeni_private.inbox_item_reopens_v1(
            v_prior.status, v_prior.urgency, 'normal',
            jsonb_build_object('title', v_prior.title, 'body', v_prior.body, 'link', v_prior.link),
            jsonb_build_object('title', left(v_sent.title, 200), 'body', left(v_sent.body, 2000),
              'link', jsonb_build_object('url', v_sent.link, 'label', 'Open app')));
          INSERT INTO opengeni_private.inbox_items AS item (
            account_id, workspace_id, session_id, recipient_subject_id, kind, source_key,
            title, subtitle, body, link, urgency, sender_subject_id, sender_label
          ) VALUES (
            v_sent.account_id, v_sent.workspace_id, NULL, v_recipient, 'notification', v_key,
            left(v_sent.title, 200), left(v_sent.app_title, 120), left(v_sent.body, 2000),
            jsonb_build_object('url', v_sent.link, 'label', 'Open app'), 'normal',
            CASE WHEN v_from_other THEN v_sent.sender_subject_id END,
            CASE WHEN v_from_other THEN left(v_sent.sender_label, 200) END
          )
          ON CONFLICT (account_id, recipient_subject_id, kind, source_key)
            WHERE session_id IS NULL DO UPDATE SET
            workspace_id = excluded.workspace_id,
            title = excluded.title,
            subtitle = excluded.subtitle,
            body = excluded.body,
            link = excluded.link,
            sender_subject_id = excluded.sender_subject_id,
            sender_label = excluded.sender_label,
            status = CASE WHEN v_opens THEN 'open' ELSE item.status END,
            resolved_at = CASE WHEN v_opens THEN NULL ELSE item.resolved_at END,
            snoozed_until = CASE WHEN v_opens THEN NULL ELSE item.snoozed_until END,
            content_version = item.content_version + 1,
            updated_at = now()
          RETURNING item.id, item.content_version INTO v_item, v_version;
          -- A phone alert only for a new or reopened notice; an update in
          -- place changes what the inbox shows without alerting again.
          IF v_opens THEN
            INSERT INTO opengeni_private.native_push_deliveries (auth_session_id, dedupe_key, rule, payload)
            SELECT device.auth_session_id, 'app-notice:' || v_item::text || ':' || v_version::text,
              'agent',
              jsonb_strip_nulls(jsonb_build_object(
                'rule', 'agent',
                'eventType', 'app.notification',
                'workspaceId', v_sent.workspace_id,
                'subjectId', device.subject_id,
                'title', left(v_sent.title, 120),
                'subtitle', left(CASE WHEN v_from_other
                  THEN v_sent.app_title || ' · ' || v_sent.sender_label ELSE v_sent.app_title END, 160),
                'body', left(nullif(v_sent.body, ''), 1000),
                'link', v_sent.link))
            FROM opengeni_private.native_push_devices device
            JOIN auth_sessions auth ON auth.id = device.auth_session_id AND auth.expires_at > now()
            WHERE device.subject_id = v_recipient AND 'agent' = ANY (device.rules)
            ON CONFLICT (auth_session_id, dedupe_key) DO NOTHING;
          END IF;
          v_delivered := v_delivered + 1;
        EXCEPTION WHEN OTHERS THEN
          -- One person's notice never fails the others or the send.
          RAISE WARNING 'app notification skipped for a recipient of %%: %%', v_sent.id, SQLERRM;
        END;
      END LOOP;
      -- Sends older than a day no longer count toward any rate limit.
      DELETE FROM app_notifications sent
      WHERE sent.workspace_id = v_sent.workspace_id AND sent.site_id = v_sent.site_id
        AND sent.created_at < now() - interval '1 day';
      RETURN v_delivered;
    END
    $body$
  $definition$, data_schema);
END
$repeated_inbox_notices$;
