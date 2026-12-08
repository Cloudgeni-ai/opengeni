-- deployment-mode: rolling
-- This validates original stored attribution, including truthfully unattributed
-- historical rows. It does not derive authority for them or change any history.
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '5min';

ALTER TABLE session_turns VALIDATE CONSTRAINT session_turns_creation_attribution_chk;
