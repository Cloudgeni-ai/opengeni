-- deployment-mode: rolling
-- The app a meeting's call was in when the recorder noticed it, such as
-- "Slack" or "Zoom" (`callApp` on create). Opengeni reads it when the
-- recording ends, so a calendar event whose links join another service
-- never names the call. It is kept apart from the product's own metadata.
--
-- Rolling: a nullable column without a default (no rewrite). The previous
-- release neither reads nor writes it; its recordings keep NULL, which
-- names them as before.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

ALTER TABLE recordings ADD COLUMN IF NOT EXISTS call_app text;
