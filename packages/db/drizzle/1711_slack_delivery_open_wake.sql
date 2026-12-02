-- deployment-mode: rolling
-- The API's Slack delivery pump posts chat answers in their Slack threads.
-- An answer becomes due when the chat writes an event, which sends no queue
-- hint (session_events is too hot for one), so the pump keeps claiming every
-- second while any thread is open and waits for a hint only when none is.
--
--   * slack_interaction_delivery_open_v1() answers whether any thread is open,
--     from slack_interactions_delivery_idx.
--   * A thread that opens (inserted open, or reopened for a woken chat) hints
--     'slack_delivery' on opengeni_queue_wakes (1709).
--
-- Runtime EXECUTE on the check is withheld for one release: the release
-- before this one doesn't know the definer and would refuse a runtime grant
-- on it. Until a later migration grants it, the pump finds the check
-- unavailable and claims every second, as before.
--
-- Rolling: an older binary never calls the function and ignores the hint. A
-- newer binary on a database without this migration treats the missing
-- function the same way.
SET LOCAL lock_timeout = '5s';

DO $slack_delivery_open$
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.slack_interaction_delivery_open_v1() RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog'
        AS $body$
      SELECT EXISTS (
        SELECT 1
        FROM %1$I.slack_interactions I
        WHERE I.session_id IS NOT NULL
          AND I.terminal_delivery_state = 'open'
      )
    $body$
  $definition$, pg_catalog.current_schema());
END $slack_delivery_open$;

REVOKE ALL ON FUNCTION opengeni_private.slack_interaction_delivery_open_v1() FROM PUBLIC;

CREATE TRIGGER slack_interactions_delivery_open_wake_v1
  AFTER INSERT OR UPDATE OF terminal_delivery_state, session_id ON slack_interactions
  FOR EACH ROW
  WHEN (NEW.session_id IS NOT NULL AND NEW.terminal_delivery_state = 'open')
  EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('slack_delivery');
