-- deployment-mode: rolling
-- A provider bills the tokens a failed or incomplete model response reports,
-- so such a response is now recorded as a model call fact too, marked with
-- how it ended. One nullable column without a default (a catalog-only
-- change): the previous release neither reads nor writes it, and the
-- completed calls it records leave it null. The writer accepts only 'failed'
-- and 'incomplete'.
SET LOCAL lock_timeout = '5s';

ALTER TABLE model_call_facts
  ADD COLUMN IF NOT EXISTS response_status text;
COMMENT ON COLUMN model_call_facts.response_status IS
  'How an unsuccessful provider response ended (failed or incomplete); its reported usage is recorded, nothing is charged. Null for completed calls and calls recorded before 2051.';
