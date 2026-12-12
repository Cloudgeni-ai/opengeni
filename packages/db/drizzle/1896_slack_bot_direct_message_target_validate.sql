-- deployment-mode: rolling
-- Validates 1895's shape check in its own transaction, so the scan holds only
-- SHARE UPDATE EXCLUSIVE and never blocks preparing or sending bot messages.
-- Every row already passed the stricter check 1895 replaced.
SET LOCAL lock_timeout = '5s';

ALTER TABLE opengeni_private.scheduled_slack_bot_messages
  VALIDATE CONSTRAINT scheduled_slack_bot_messages_target_shape_check;
