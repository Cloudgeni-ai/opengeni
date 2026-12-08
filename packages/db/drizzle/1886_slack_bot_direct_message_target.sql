-- deployment-mode: rolling
-- An agent's prepared Slack bot message may go to one person. The server
-- checks the person and opens the bot's direct message with them when the
-- message is prepared, and stores that conversation's id (D...) as the
-- message's channel. Only the shape check changes: it now also accepts a
-- direct-message conversation id.
--
-- Rolling:
--   * The new check accepts everything the old one did, so every existing row
--     and every write from the previous release still passes. It is added NOT
--     VALID and validated in 1887, outside this file's lock.
--   * Agents never supply a D id: the tool still accepts only C/G channel ids,
--     and the D id comes from Slack's conversations.open for the checked person.
--   * A previous-release API that sends such a prepared message posts it
--     through the same post ledger and the same direct-message conversation
--     check it already uses for private task replies, with the same bytes and
--     the same operation id, so a send that moves between releases never
--     posts twice.
SET LOCAL lock_timeout = '5s';

ALTER TABLE opengeni_private.scheduled_slack_bot_messages
  ADD CONSTRAINT scheduled_slack_bot_messages_target_shape_check CHECK (
    connection_version > 0
    AND channel_id ~ '^[CGD][A-Z0-9]{2,63}$'
    AND (thread_timestamp IS NULL OR thread_timestamp ~ '^[0-9]{1,20}\.[0-9]{1,12}$')
    AND length(message_text) BETWEEN 1 AND 40000
  ) NOT VALID,
  DROP CONSTRAINT scheduled_slack_bot_messages_shape_check;
