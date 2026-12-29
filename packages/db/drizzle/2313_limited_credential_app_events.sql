-- deployment-mode: rolling
-- Records on an app change event, and on the sync run, sync opt-in, server code
-- run and app webhook that can write app data, that a credential limited to
-- selected workspaces caused, started or set it up, so work the event starts
-- keeps that limit. Null means no.
ALTER TABLE workspace_activity_events ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE inbound_events ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE app_sync_queue ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE app_sync_subscriptions ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE app_server_runs ADD COLUMN IF NOT EXISTS limited_credential boolean;
ALTER TABLE app_webhooks ADD COLUMN IF NOT EXISTS limited_credential boolean;
