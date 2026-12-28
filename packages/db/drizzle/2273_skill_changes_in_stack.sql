-- deployment-mode: rolling
-- A Skill change an agent made for a person waits in the same stack as decision
-- cards (docs/decision-cards.md). The Skill's own history says whether it still
-- waits, so nothing new is written for one. Only what the person chooses for it is
-- kept here: its priority, as for the other requests, and until when they put it
-- away, which the others keep on their inbox item. Its source key is the proposed
-- version, which is never proposed again, so its row can stay until the chat goes.
--
-- Rolling: a wider check and a column the previous release never writes, and a
-- trigger that only sends a hint.
-- contract-step: the previous release is unaffected; the check only allows more, and the revoke is on a function this file creates.

SET LOCAL lock_timeout = '5s';

ALTER TABLE decision_request_priorities ADD COLUMN away_until timestamptz;

ALTER TABLE decision_request_priorities
  DROP CONSTRAINT decision_request_priorities_values_check,
  ADD CONSTRAINT decision_request_priorities_values_check CHECK (
    request_kind IN ('question', 'approval', 'access', 'goal_paused', 'skill_change')
    AND char_length(source_key) BETWEEN 1 AND 500
    AND char_length(subject_id) <= 300
    AND priority BETWEEN 1 AND 5
    AND (because IS NULL OR char_length(because) BETWEEN 1 AND 300)
    AND (because IS NULL) = (agent_session_id IS NULL)
    AND NOT (by_person AND (because IS NOT NULL OR subject_id = ''))
    AND (away_until IS NULL OR (request_kind = 'skill_change' AND subject_id <> ''))
  ) NOT VALID;

-- Hints the open apps of whoever an agent changed this Skill for to read their stack
-- again: when a change comes to wait, and when a person saves, declines or replaces
-- one. Without a hint, as for a chat this caller can't see, they read it at their own
-- pace.
DO $hint$
BEGIN
  EXECUTE format($definition$
    CREATE FUNCTION opengeni_private.skill_change_live_hint_v1() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, %1$I, pg_temp
        AS $body$
    BEGIN
      PERFORM pg_notify('opengeni_session_lists', json_build_object(
        'schema', %1$L::text, 'workspaceId', NEW.workspace_id, 'sessionId', NULL,
        'subjectId', person.subject_id, 'all', false, 'inbox', true)::text)
      FROM (
        SELECT DISTINCT CASE waiting.actor->>'kind'
            WHEN 'human' THEN waiting.actor->>'subjectId'
            ELSE coalesce(turn.initiating_human_subject_id,
              CASE WHEN turn.initiator_kind = 'subject' THEN turn.initiator_subject_id END)
          END AS subject_id
        FROM skill_write_receipts waiting
        LEFT JOIN session_turns turn ON turn.workspace_id = waiting.workspace_id
          AND turn.id = (waiting.actor->>'turnId')::uuid
        WHERE waiting.workspace_id = NEW.workspace_id
          AND waiting.receipt->>'outcome' = 'pending'
          AND waiting.receipt->>'skillId' = NEW.receipt->>'skillId'
          AND waiting.actor ? 'sessionId'
      ) person
      WHERE person.subject_id IS NOT NULL;
      RETURN NULL;
    END
    $body$
  $definition$, current_schema());
END
$hint$;

REVOKE ALL ON FUNCTION opengeni_private.skill_change_live_hint_v1() FROM PUBLIC;

CREATE TRIGGER skill_write_receipts_live_hint
  AFTER INSERT ON skill_write_receipts
  FOR EACH ROW EXECUTE FUNCTION opengeni_private.skill_change_live_hint_v1();
