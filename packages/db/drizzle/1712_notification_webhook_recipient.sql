-- deployment-mode: rolling
-- Webhook `session.notification.posted` names the person it is for.
--
-- An agent's notification to the person it works for (`notify_user` without a
-- recipient, and every notice Opengeni posts itself) carries no
-- `recipientSubjectId` or `sender` on its event: the native inbox resolves
-- that person when it projects the event. A webhook integration that delivers
-- notifications itself could not, so it saw no recipient for them.
--
-- The payload now resolves that person the way the inbox projection does
-- (1553, project_inbox_for_session_event_v1):
--   * an event of a turn goes only to the turn's initiating human, through
--     session_person_v1(workspace, NULL, human, human); a turn with no person
--     names nobody, never the chat's owner;
--   * an event outside a turn goes to session_person_v1 of the chat (owner,
--     else creator, else its scheduled task's owner).
-- and adds `data.recipientSubjectId` and `data.sender {subjectId, label}`
-- with that person (an agent's own notice is sent on its person's behalf).
-- The label is the person's workspace member label, else their account name
-- or email, else "A teammate", as notify_user labels a sender.
--
-- Unchanged: an explicit recipient and sender (a notice to another member);
-- a notice recorded `undeliveredReason: no_human_recipient`, which names
-- nobody; and `session.notification.withdrawn`, whose absent recipient means
-- every copy of that key in the chat, so no one is added to it. The native
-- events, inbox routing and every other webhook type are unchanged.
--
-- Everything else is 1497's payload as it was.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';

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
DO $notification_webhook_recipient_path$
BEGIN
  EXECUTE format('ALTER FUNCTION opengeni_private.integration_webhook_payload_v1(uuid,uuid,uuid,text,uuid,uuid,bigint,timestamptz,jsonb,text)
    SET search_path=pg_catalog,%I,pg_temp',current_schema());
END $notification_webhook_recipient_path$;

RESET statement_timeout;
RESET lock_timeout;
