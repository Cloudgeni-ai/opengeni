-- deployment-mode: rolling
-- Validates 1934's state check in its own transaction, so the scan holds only
-- SHARE UPDATE EXCLUSIVE and never blocks checkpoint GC, capture or
-- publication. Every row already passed the stricter check 1934 replaced.
SET LOCAL lock_timeout = '5s';

ALTER TABLE sandbox_checkpoint_artifacts
  VALIDATE CONSTRAINT sandbox_checkpoint_artifacts_state_check;
