-- deployment-mode: rolling
-- The previous binary already supplies these fields (or historical SQL gets
-- the honest 'unattributed-legacy' default). Do not fill a missing human or
-- provider authority from mutable session state. Install the check without
-- scanning the turn table under the writer lock.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1min';

ALTER TABLE session_turns ADD CONSTRAINT session_turns_creation_attribution_chk CHECK (
  source IS NOT NULL AND source IN ('user', 'scheduled_task', 'api', 'goal', 'system', 'compaction')
  AND initiator_kind IS NOT NULL AND initiator_kind IN ('subject', 'service')
  AND initiator_subject_id IS NOT NULL AND btrim(initiator_subject_id) <> ''
  AND initiator_context IS NOT NULL AND jsonb_typeof(initiator_context) = 'object'
) NOT VALID;
