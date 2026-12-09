-- deployment-mode: rolling
-- Validates 1941's check in its own transaction, so the scan holds only
-- SHARE UPDATE EXCLUSIVE and never blocks creating or settling turns. Every
-- turn with a NULL subscription authority is settled: 1941 gave live NULLs
-- the empty value, and its fill trigger and check keep new ones out.
SET LOCAL lock_timeout = '5s';

ALTER TABLE session_turns
  VALIDATE CONSTRAINT session_turns_live_subscription_authority_check;
