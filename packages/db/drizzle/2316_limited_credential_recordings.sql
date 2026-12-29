-- deployment-mode: rolling
-- Records on a recording, and on each event it causes, that a credential
-- limited to selected workspaces made or changed it, so work the event starts
-- keeps that limit. Null means no.
ALTER TABLE recordings ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE recording_events ADD COLUMN IF NOT EXISTS limited_credential boolean;
