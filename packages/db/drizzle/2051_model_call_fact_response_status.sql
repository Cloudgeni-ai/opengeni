-- deployment-mode: rolling
-- A provider bills a model response that ended failed, incomplete or
-- interrupted (cancelled, disconnected or cut short by new user input), so
-- such a response is now recorded as a model call fact too, marked with how
-- it ended. An interrupted response reports no usage, so its tokens are a
-- local estimate, marked as such. Two nullable columns without defaults
-- (catalog-only changes): the previous release neither reads nor writes
-- them, and the completed calls it records leave them null. The writer
-- accepts only 'failed', 'incomplete' and 'interrupted', and stores only
-- true or null in usage_estimated.
SET LOCAL lock_timeout = '5s';

ALTER TABLE model_call_facts
  ADD COLUMN IF NOT EXISTS response_status text;
COMMENT ON COLUMN model_call_facts.response_status IS
  'How a provider response ended that did not complete: failed, incomplete, or interrupted (cancelled, disconnected or cut short by new user input). Its usage is recorded; a response the turn did not use charges nothing. Null for completed calls and calls recorded before 2051.';

ALTER TABLE model_call_facts
  ADD COLUMN IF NOT EXISTS usage_estimated boolean;
COMMENT ON COLUMN model_call_facts.usage_estimated IS
  'True when the provider billed the call but reported no usage, so its tokens are a local estimate of the request and the streamed output. Null for reported usage and calls recorded before 2051.';
