-- deployment-mode: rolling
-- Validates 1941's checks in its own transaction, so the scan holds only
-- SHARE UPDATE EXCLUSIVE and never blocks creating or settling turns. Every
-- turn with a NULL subscription authority is settled: 1941 gave live NULLs
-- the empty value, and its fill trigger and check keep new ones out.
-- Existing turns already satisfy the attribution check (1941 records the
-- production count); validating it changes no row.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_turns
  VALIDATE CONSTRAINT session_turns_live_subscription_authority_check;
ALTER TABLE session_turns
  VALIDATE CONSTRAINT session_turns_creation_attribution_check;
