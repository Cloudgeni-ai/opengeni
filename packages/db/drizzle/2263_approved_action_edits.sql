-- deployment-mode: rolling
-- A person may change an email before approving it (docs/decision-cards.md,
-- "Edited text"). connector_action_requests keeps their version beside the
-- call the agent wrote:
--
-- * approved_edits: the fields the person changed, null when the action was
--   approved as it was.
-- * call_fingerprint: the fingerprint of the agent's own call, set only with
--   approved_edits. action_fingerprint is then the approved version's.
--
-- Both are nullable without a default, so no row is rewritten. The previous
-- release never sets them. It compares action_fingerprint with the call it
-- resumes, so it refuses to run an edited action instead of running the text
-- the person replaced.
SET LOCAL lock_timeout = '5s';
ALTER TABLE connector_action_requests ADD COLUMN IF NOT EXISTS approved_edits jsonb;
ALTER TABLE connector_action_requests ADD COLUMN IF NOT EXISTS call_fingerprint text;
