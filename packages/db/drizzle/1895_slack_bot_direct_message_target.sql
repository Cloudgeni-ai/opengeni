-- deployment-mode: rolling
-- An agent's prepared Slack bot message may go to one person. The server
-- checks the person when the message is prepared and stores their Slack user
-- id (U... or W...) as the message's destination; sending opens the bot's
-- direct message with them. Only the shape check changes: it now also accepts
-- a person's user id.
--
-- Rolling:
--   * The new check accepts everything the old one did, so every existing row
--     and every write from the previous release still passes. It is added NOT
--     VALID and validated in 1896, outside this file's lock.
--   * A previous-release API asked to send such a message checks the saved
--     destination as a channel; Slack names no conversation by a user id, so
--     it refuses without posting. The new release posts a person's message
--     under an operation id derived from the message id, so the previous
--     release never finds that completed post to replay either.
SET LOCAL lock_timeout = '5s';

ALTER TABLE opengeni_private.scheduled_slack_bot_messages
  ADD CONSTRAINT scheduled_slack_bot_messages_target_shape_check CHECK (
    connection_version > 0
    AND channel_id ~ '^[CGUW][A-Z0-9]{2,63}$'
    AND (thread_timestamp IS NULL OR thread_timestamp ~ '^[0-9]{1,20}\.[0-9]{1,12}$')
    AND length(message_text) BETWEEN 1 AND 40000
  ) NOT VALID,
  DROP CONSTRAINT scheduled_slack_bot_messages_shape_check;
