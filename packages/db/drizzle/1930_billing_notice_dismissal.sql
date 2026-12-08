-- deployment-mode: rolling
-- A billing notice's recipient can dismiss it from their inbox. One nullable
-- column on their delivery row: the previous release neither reads nor writes
-- it, so its listings keep showing every notice until the new API serves them.
SET LOCAL lock_timeout = '5s';

ALTER TABLE billing_credit_notification_deliveries ADD COLUMN dismissed_at timestamptz;
