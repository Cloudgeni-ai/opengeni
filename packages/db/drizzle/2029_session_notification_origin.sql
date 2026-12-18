-- deployment-mode: rolling
-- Session notifications record who wrote them: `payload.origin`.
--
-- A host subscribed to `session.notification.posted` / `.withdrawn` could not
-- tell an agent's notice (notify_user) from one Opengeni writes about its own
-- workings (a chat waiting for capacity, a connection card, a blocked
-- automation or schedule, a missed call): the payloads were identical but for
-- the key. The writing code now records `origin` on the event:
-- `{"kind":"agent"}` or `{"kind":"platform","type":<snake_case>,"facts":{...}}`
-- (NOTIFICATION_PLATFORM_ORIGIN_TYPES in @opengeni/contracts).
--
-- * `session_events_notification_origin_v1`: a BEFORE INSERT OR UPDATE OF
--   payload trigger on notification events without an origin. A posted
--   notice gets the origin its key family stands for (only the previous
--   release, while both run, and rows stored before this change lack one). A
--   withdrawal gets the origin of the notification it withdraws: the chat's
--   latest notice under that key before it (its recorded origin, else its key
--   family's). Every writer of a withdrawal (the agent, inbox tidying, a
--   released wait, a cleared blocker) therefore names what it withdrew
--   without knowing it. Each key family needs its exact shape (a UUID, or the
--   connection card's 16-hex hash), so an agent's own key such as
--   `schedule-weekly` stays an agent's; an inferred origin's facts hold only
--   the identifiers in the key. 2032 fills stored rows through the same
--   trigger by rewriting their payload unchanged.
-- * `integration_webhook_payload_v1`: 1712's payload plus `data.origin` on
--   both notification types, copied as recorded (kind, type, at most 16
--   scalar facts, strings bounded to 1000 characters).
-- * An owner-only policy on session_events for 2032's batched fill of stored
--   notifications (2030 adds the one on sessions it also needs; each file
--   locks one table, so neither waits for a lock while holding the other);
--   2033 and 2034 drop them.
--
-- Rolling: the previous release never reads `origin` (its payload parsers
-- run only on what it writes), its notices are filled by the trigger, and its
-- webhook deliveries simply gain a field. The trigger function is SECURITY
-- INVOKER with a pinned search path and calls no other routine of ours, so
-- the writing role needs no new EXECUTE grant.
SET LOCAL statement_timeout = '1min';

-- 2032's batches read and update notification events as the migration
-- owner, which FORCE RLS otherwise binds to the GUC-scoped workspace policy;
-- session_events' restrictive visibility policy also reads the event's
-- session (2030). Only the exact table owner with the transaction-local
-- setting migrate.ts gives that file passes; the application role never
-- does. Dropped by 2034. First, as it takes the strongest lock this file
-- takes on session_events.
CREATE POLICY session_events_notification_origin_backfill ON session_events
  AS PERMISSIVE FOR ALL
  USING (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_events'::regclass)
    AND pg_catalog.current_setting('opengeni.session_notification_origin_backfill', true) = '1'
  )
  WITH CHECK (
    current_user = (SELECT pg_catalog.pg_get_userbyid(relation.relowner)
      FROM pg_catalog.pg_class relation WHERE relation.oid = 'session_events'::regclass)
    AND pg_catalog.current_setting('opengeni.session_notification_origin_backfill', true) = '1'
  );

CREATE FUNCTION opengeni_private.fill_session_notification_origin_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT
AS $fill$
DECLARE
  id_pattern constant text :=
    '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';
  notice_key text;
  notice jsonb := NEW.payload;
  recorded jsonb;
  origin jsonb;
  found text[];
BEGIN
  IF jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object' OR NEW.payload ? 'origin' THEN
    RETURN NEW;
  END IF;
  notice_key := coalesce(NEW.payload ->> 'key', '');
  IF NEW.type = 'session.notification.withdrawn' THEN
    -- The notice it withdraws, through
    -- session_events_workspace_session_type_sequence_idx. Its recorded origin
    -- is copied whole only when both rows use the same payload codec;
    -- otherwise its key family's (identifier-only) origin is used.
    SELECT CASE WHEN post.payload_codec_version IS NOT DISTINCT FROM NEW.payload_codec_version
        THEN post.payload ELSE post.payload - 'origin' END
      INTO notice
      FROM session_events post
      WHERE post.workspace_id = NEW.workspace_id AND post.session_id = NEW.session_id
        AND post.type = 'session.notification.posted'
        AND (NEW.sequence IS NULL OR post.sequence < NEW.sequence)
        AND post.payload ->> 'key' = notice_key
      ORDER BY post.sequence DESC
      LIMIT 1;
  END IF;
  recorded := CASE WHEN jsonb_typeof(notice) = 'object' THEN notice -> 'origin' END;
  IF jsonb_typeof(recorded) = 'object' AND recorded ->> 'kind' = 'agent' THEN
    origin := jsonb_build_object('kind', 'agent');
  ELSIF jsonb_typeof(recorded) = 'object' AND recorded ->> 'kind' = 'platform'
    AND jsonb_typeof(recorded -> 'type') = 'string'
  THEN
    origin := jsonb_build_object('kind', 'platform', 'type', recorded -> 'type',
      'facts', CASE WHEN jsonb_typeof(recorded -> 'facts') = 'object'
        THEN recorded -> 'facts' ELSE '{}'::jsonb END);
  ELSIF notice_key ~ ('^capacity-wait:' || id_pattern || '$') THEN
    origin := jsonb_build_object('kind', 'platform', 'type', 'capacity_wait',
      'facts', jsonb_build_object('turnId', lower(substr(notice_key, 15))));
  ELSIF notice_key ~ '^connection-card:[0-9a-f]{16}$' THEN
    origin := jsonb_build_object('kind', 'platform', 'type', 'connection_card',
      'facts', '{}'::jsonb);
  ELSIF notice_key ~ ('^connection-reconnect-' || id_pattern || '$') THEN
    origin := jsonb_build_object('kind', 'platform', 'type', 'connection_reconnect',
      'facts', jsonb_build_object('connectionId', lower(substr(notice_key, 22))));
  ELSIF notice_key ~ ('^automation-(throttle|chain-limit|owner-only|trigger)-' || id_pattern || '$')
  THEN
    found := regexp_match(notice_key, '^automation-([a-z-]+)-(' || id_pattern || ')$');
    origin := jsonb_build_object('kind', 'platform',
      'type', 'automation_' || replace(found[1], '-', '_'),
      'facts', jsonb_build_object('taskId', lower(found[2])));
  ELSIF notice_key ~ ('^schedule-' || id_pattern || '$') THEN
    -- The one fixed title a self-paused schedule's notice always had.
    origin := jsonb_build_object('kind', 'platform',
      'type', CASE WHEN jsonb_typeof(notice) = 'object'
          AND notice ->> 'title' = 'Schedule paused itself'
        THEN 'schedule_paused' ELSE 'schedule_blocked' END,
      'facts', jsonb_build_object('taskId', lower(substr(notice_key, 10))));
  ELSIF notice_key ~ ('^call:' || id_pattern || '$') THEN
    origin := jsonb_build_object('kind', 'platform', 'type', 'missed_call',
      'facts', jsonb_build_object('callId', lower(substr(notice_key, 6))));
  ELSE
    origin := jsonb_build_object('kind', 'agent');
  END IF;
  NEW.payload := NEW.payload || jsonb_build_object('origin', origin);
  RETURN NEW;
END $fill$;
REVOKE ALL ON FUNCTION opengeni_private.fill_session_notification_origin_v1() FROM PUBLIC;

DO $session_notification_origin_path$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.fill_session_notification_origin_v1()
    SET search_path = pg_catalog, %I, pg_temp', current_schema());
END $session_notification_origin_path$;

CREATE TRIGGER session_events_notification_origin_v1
  BEFORE INSERT OR UPDATE OF payload ON session_events
  FOR EACH ROW
  WHEN (NEW.type IN ('session.notification.posted', 'session.notification.withdrawn')
    AND (NEW.payload -> 'origin') IS NULL)
  EXECUTE FUNCTION opengeni_private.fill_session_notification_origin_v1();

CREATE OR REPLACE FUNCTION opengeni_private.integration_webhook_payload_v1(
  p_account uuid, p_workspace uuid, p_event uuid, p_type text, p_session uuid,
  p_turn uuid, p_sequence bigint, p_occurred timestamptz, p_payload jsonb,
  p_lane text DEFAULT 'workspace'
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path FROM CURRENT
AS $payload$
DECLARE workspace_value jsonb; subject_value text; human_value jsonb; data_value jsonb;
  usage_value jsonb; person_value text; person_label text;
BEGIN
  IF p_lane NOT IN ('workspace', 'organization') OR p_lane IS NULL
    OR p_account IS DISTINCT FROM opengeni_private.current_account_id()
    OR p_workspace IS DISTINCT FROM opengeni_private.current_workspace_id()
  THEN RAISE EXCEPTION 'integration payload scope invalid' USING ERRCODE = '42501'; END IF;
  SELECT jsonb_build_object('id', id, 'externalSource', external_source, 'externalId', external_id)
    INTO workspace_value FROM workspaces WHERE id = p_workspace AND account_id = p_account;
  IF p_type IN ('turn.completed', 'turn.failed', 'turn.cancelled', 'turn.superseded')
    AND p_turn IS NOT NULL
  THEN
    SELECT initiating_human_subject_id INTO subject_value FROM session_turns
      WHERE id = p_turn AND session_id = p_session AND workspace_id = p_workspace AND account_id = p_account;
    human_value := opengeni_private.resolve_integration_initiating_human_v1(p_account, p_workspace, subject_value, p_turn);
  END IF;
  IF p_type IN ('session.notification.posted', 'session.notification.withdrawn') THEN
    data_value := jsonb_strip_nulls(jsonb_build_object(
      'key', CASE WHEN jsonb_typeof(p_payload->'key') = 'string' THEN left(p_payload->>'key', 120) END,
      'recipientSubjectId', CASE WHEN jsonb_typeof(p_payload->'recipientSubjectId') = 'string'
        THEN left(p_payload->>'recipientSubjectId', 300) END
    ));
    IF p_type = 'session.notification.posted' THEN
      data_value := data_value || jsonb_strip_nulls(jsonb_build_object(
        'title', CASE WHEN jsonb_typeof(p_payload->'title') = 'string' THEN left(p_payload->>'title', 80) END,
        'subtitle', CASE WHEN jsonb_typeof(p_payload->'subtitle') = 'string' THEN left(p_payload->>'subtitle', 80) END,
        'body', CASE WHEN jsonb_typeof(p_payload->'body') = 'string' THEN left(p_payload->>'body', 1000) END,
        'urgency', CASE WHEN p_payload->>'urgency' IN ('normal', 'time_sensitive') THEN p_payload->>'urgency' END,
        'replaced', CASE WHEN jsonb_typeof(p_payload->'replaced') = 'boolean' THEN p_payload->'replaced' END,
        'facts', CASE WHEN jsonb_typeof(p_payload->'facts') = 'array' THEN (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'label', left(fact->>'label', 24), 'value', left(fact->>'value', 80)
          ) ORDER BY position), '[]'::jsonb)
          FROM jsonb_array_elements(p_payload->'facts') WITH ORDINALITY AS facts(fact, position)
          WHERE position <= 4 AND jsonb_typeof(fact->'label') = 'string'
            AND jsonb_typeof(fact->'value') = 'string'
        ) END,
        'link', CASE WHEN jsonb_typeof(p_payload->'link'->'url') = 'string'
          AND jsonb_typeof(p_payload->'link'->'label') = 'string' THEN jsonb_build_object(
            'url', left(p_payload->'link'->>'url', 2000), 'label', left(p_payload->'link'->>'label', 40)
          ) END,
        'sender', CASE WHEN jsonb_typeof(p_payload->'sender'->'subjectId') = 'string'
          AND jsonb_typeof(p_payload->'sender'->'label') = 'string' THEN jsonb_build_object(
            'subjectId', left(p_payload->'sender'->>'subjectId', 300), 'label', left(p_payload->'sender'->>'label', 200)
          ) END,
        'undeliveredReason', CASE WHEN p_payload->>'undeliveredReason' IN ('no_human_recipient')
          THEN p_payload->>'undeliveredReason' END
      ));
      -- 1712: a notice to the person the chat works for names that person,
      -- resolved as the inbox projection resolves it (1553).
      IF nullif(p_payload->>'recipientSubjectId', '') IS NULL
        AND nullif(p_payload->>'undeliveredReason', '') IS NULL
      THEN
        IF p_turn IS NOT NULL THEN
          SELECT opengeni_private.session_person_v1(p_workspace, NULL,
              turn.initiating_human_subject_id, turn.initiating_human_subject_id)
            INTO person_value FROM session_turns turn
            WHERE turn.id = p_turn AND turn.session_id = p_session
              AND turn.workspace_id = p_workspace AND turn.account_id = p_account;
        ELSE
          SELECT opengeni_private.session_person_v1(session.workspace_id, session.id,
              session.owner_subject_id, session.created_by_subject_id)
            INTO person_value FROM sessions session
            WHERE session.id = p_session AND session.workspace_id = p_workspace
              AND session.account_id = p_account;
        END IF;
        IF person_value IS NOT NULL THEN
          SELECT left(coalesce(
              (SELECT nullif(btrim(member.subject_label), '') FROM workspace_memberships member
                WHERE member.account_id = p_account AND member.workspace_id = p_workspace
                  AND member.subject_id = person_value
                LIMIT 1),
              CASE WHEN starts_with(person_value, 'user:') THEN (
                SELECT coalesce(nullif(btrim(account_user.name), ''), nullif(btrim(account_user.email), ''))
                FROM auth_users account_user WHERE account_user.id = substr(person_value, 6)) END,
              'A teammate'), 200)
            INTO person_label;
          data_value := data_value || jsonb_build_object(
            'recipientSubjectId', left(person_value, 300),
            'sender', jsonb_build_object('subjectId', left(person_value, 300), 'label', person_label));
        END IF;
      END IF;
    END IF;
    -- 2029: who wrote it, as recorded on the event (outside
    -- jsonb_strip_nulls: a fact may be null).
    IF p_payload -> 'origin' ->> 'kind' = 'agent' THEN
      data_value := data_value || jsonb_build_object('origin', jsonb_build_object('kind', 'agent'));
    ELSIF p_payload -> 'origin' ->> 'kind' = 'platform'
      AND jsonb_typeof(p_payload -> 'origin' -> 'type') = 'string'
    THEN
      data_value := data_value || jsonb_build_object('origin', jsonb_build_object(
        'kind', 'platform',
        'type', left(p_payload -> 'origin' ->> 'type', 64),
        'facts', coalesce((
          SELECT jsonb_object_agg(fact.name, CASE WHEN jsonb_typeof(fact.value) = 'string'
            THEN to_jsonb(left(fact.value #>> '{}', 1000)) ELSE fact.value END)
          FROM (
            SELECT entry.key AS name, entry.value
            FROM jsonb_each(CASE WHEN jsonb_typeof(p_payload -> 'origin' -> 'facts') = 'object'
              THEN p_payload -> 'origin' -> 'facts' ELSE '{}'::jsonb END) AS entry
            WHERE length(entry.key) <= 64
              AND jsonb_typeof(entry.value) IN ('string', 'number', 'boolean', 'null')
            ORDER BY entry.key
            LIMIT 16
          ) fact), '{}'::jsonb)));
    END IF;
  ELSIF p_type IN ('session.agentCall.ringing', 'session.agentCall.settled') THEN
    data_value := jsonb_strip_nulls(jsonb_build_object(
      'callId', CASE WHEN jsonb_typeof(p_payload->'callId') = 'string' THEN left(p_payload->>'callId', 64) END,
      'calleeSubjectId', CASE WHEN jsonb_typeof(p_payload->'calleeSubjectId') = 'string'
        THEN left(p_payload->>'calleeSubjectId', 300) END,
      'callerLabel', CASE WHEN jsonb_typeof(p_payload->'callerLabel') = 'string'
        THEN left(p_payload->>'callerLabel', 200) END,
      'reason', CASE WHEN jsonb_typeof(p_payload->'reason') = 'string' THEN left(p_payload->>'reason', 200) END,
      'ringUntil', CASE WHEN jsonb_typeof(p_payload->'ringUntil') = 'string' THEN left(p_payload->>'ringUntil', 40) END,
      'outcome', CASE WHEN p_payload->>'outcome' IN ('answered', 'declined', 'missed', 'cancelled')
        THEN p_payload->>'outcome' END
    ));
  ELSE
    data_value := jsonb_strip_nulls(jsonb_build_object(
      'status', CASE WHEN jsonb_typeof(p_payload -> 'status') = 'string' THEN left(p_payload ->> 'status', 64) END,
      'reason', CASE WHEN jsonb_typeof(p_payload -> 'reason') = 'string' THEN left(p_payload ->> 'reason', 200) END
    ));
    IF p_type IN ('turn.completed', 'turn.failed', 'turn.cancelled', 'turn.superseded')
      AND jsonb_typeof(p_payload -> 'usage') = 'object'
    THEN
      usage_value := p_payload -> 'usage';
      data_value := data_value || jsonb_build_object('usage', jsonb_build_object(
        'creditsMicros', CASE WHEN jsonb_typeof(usage_value -> 'creditsMicros') = 'number'
          THEN usage_value -> 'creditsMicros' ELSE 'null'::jsonb END,
        'tokens', jsonb_build_object(
          'input', CASE WHEN jsonb_typeof(usage_value -> 'tokens' -> 'input') = 'number'
            THEN usage_value -> 'tokens' -> 'input' ELSE '0'::jsonb END,
          'output', CASE WHEN jsonb_typeof(usage_value -> 'tokens' -> 'output') = 'number'
            THEN usage_value -> 'tokens' -> 'output' ELSE '0'::jsonb END
        ),
        'breakdown', jsonb_build_object(
          'model', CASE WHEN jsonb_typeof(usage_value -> 'breakdown' -> 'model') = 'number'
            THEN usage_value -> 'breakdown' -> 'model' ELSE '0'::jsonb END,
          'webSearch', CASE WHEN jsonb_typeof(usage_value -> 'breakdown' -> 'webSearch') = 'number'
            THEN usage_value -> 'breakdown' -> 'webSearch' ELSE '0'::jsonb END,
          'imageGeneration', CASE WHEN jsonb_typeof(usage_value -> 'breakdown' -> 'imageGeneration') = 'number'
            THEN usage_value -> 'breakdown' -> 'imageGeneration' ELSE '0'::jsonb END,
          'other', CASE WHEN jsonb_typeof(usage_value -> 'breakdown' -> 'other') = 'number'
            THEN usage_value -> 'breakdown' -> 'other' ELSE '0'::jsonb END
        )
      ));
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'id', p_event, 'type', p_type, 'lane', p_lane, 'workspaceId', p_workspace, 'workspace', workspace_value,
    'sessionId', p_session, 'turnId', p_turn, 'initiatingHuman', human_value,
    'sequence', p_sequence,
    'occurredAt', to_char(p_occurred AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'data', data_value
  );
END $payload$;
REVOKE ALL ON FUNCTION opengeni_private.integration_webhook_payload_v1(uuid,uuid,uuid,text,uuid,uuid,bigint,timestamptz,jsonb,text) FROM PUBLIC;
DO $session_notification_origin_webhook_path$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.integration_webhook_payload_v1(uuid,uuid,uuid,text,uuid,uuid,bigint,timestamptz,jsonb,text)
    SET search_path=pg_catalog,%I,pg_temp',current_schema());
END $session_notification_origin_webhook_path$;

RESET statement_timeout;
