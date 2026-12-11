-- deployment-mode: rolling
-- What the recorder said about a meeting when it started, for naming it
-- once it ends: the app its call was in (`callApp` on create, such as
-- "Slack") and the calendar event it was started for (`calendarEvent`).
-- Kept apart from the product's own metadata, which the product may
-- replace at any time.
--
-- Rolling: a nullable column without a default (no rewrite). The previous
-- release neither reads nor writes it; its recordings keep NULL, which
-- names them as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE recordings ADD COLUMN IF NOT EXISTS name_hints jsonb;
