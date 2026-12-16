-- deployment-mode: rolling
-- Direct messages an agent sends to a person as the workspace Slack bot.
-- Preparing one records the person and their Slack name, which the bot-send
-- approval card shows. Sending it records the bot's direct-message
-- conversation and the thread the message starts (or replies in): a reply in
-- that thread goes to the chat that sent it, and that chat may read the
-- thread back. The row lives with the bot's own connection (the installation's
-- home workspace), where Slack events arrive; the sending chat is named by
-- session and may live in another workspace that shares the bot.
--
-- Rolling: a new FORCE-RLS table with runtime DML only. The previous release
-- never reads or writes it: its approval card keeps showing the person's
-- user id, and a reply in a bot direct-message thread with no Slack task
-- mapped to it is dropped, as before. A rollback leaves the rows unused.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '1min';

CREATE TABLE slack_bot_direct_messages (
  account_id uuid NOT NULL,
  -- The bot connection's (home) workspace.
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  -- The prepared bot message (scheduled_slack_bot_messages.id).
  message_id uuid NOT NULL,
  session_workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  slack_user_id text NOT NULL,
  slack_user_name text,
  -- Set once the message is posted.
  slack_channel_id text,
  slack_thread_ts text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT slack_bot_direct_messages_pkey PRIMARY KEY (message_id),
  CONSTRAINT slack_bot_direct_messages_workspace_account_fk FOREIGN KEY (workspace_id, account_id)
    REFERENCES workspaces(id, account_id) ON DELETE CASCADE,
  CONSTRAINT slack_bot_direct_messages_session_fk FOREIGN KEY (session_workspace_id, session_id)
    REFERENCES sessions(workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT slack_bot_direct_messages_shape_check CHECK (
    slack_user_id ~ '^[UW][A-Z0-9]{2,63}$'
    AND (slack_user_name IS NULL OR char_length(slack_user_name) BETWEEN 1 AND 256)
    AND (slack_channel_id IS NULL) = (slack_thread_ts IS NULL)
    AND (slack_channel_id IS NULL OR slack_channel_id ~ '^D[A-Z0-9]{2,63}$')
    AND (slack_thread_ts IS NULL OR slack_thread_ts ~ '^[0-9]{1,20}\.[0-9]{1,12}$')
  )
);
CREATE INDEX slack_bot_direct_messages_thread_idx
  ON slack_bot_direct_messages (connection_id, slack_channel_id, slack_thread_ts)
  WHERE slack_channel_id IS NOT NULL;
CREATE INDEX slack_bot_direct_messages_session_idx
  ON slack_bot_direct_messages (session_workspace_id, session_id);
COMMENT ON TABLE slack_bot_direct_messages IS 'Direct messages agents sent to people as the Slack bot: the person, and the thread whose replies go back to the sending chat.';

ALTER TABLE slack_bot_direct_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE slack_bot_direct_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY slack_bot_direct_messages_workspace_scope ON slack_bot_direct_messages
  USING (opengeni_private.workspace_rls_visible(account_id, workspace_id))
  WITH CHECK (opengeni_private.workspace_rls_visible(account_id, workspace_id));

REVOKE ALL ON TABLE slack_bot_direct_messages FROM PUBLIC;
DO $$
DECLARE application_role text;
BEGIN
  FOR application_role IN
    SELECT r.rolname
    FROM jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_roles r ON r.rolname = configured.value
    UNION SELECT 'opengeni_app' WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE slack_bot_direct_messages FROM %I', application_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE slack_bot_direct_messages TO %I', application_role);
  END LOOP;
END $$;
