-- deployment-mode: rolling
-- The API's delivery pumps (native pushes, Slack interactions and App Home
-- refreshes, memory Slack publications, Temporal schedule cleanups) claimed
-- every second on every replica, mostly finding nothing. Each insert
-- statement into their queues now sends one hint when it commits; the API's
-- listener wakes that pump at once, so an idle pump can wait longer between
-- claims without delaying new work. A hint is never required: pumps still
-- claim on a timer, and every second while the listener is down. Older
-- binaries ignore the channel.
--
-- Upserts (App Home refreshes) are insert statements, so they hint too.
-- Claims and settlements are updates and never hint. A queue in
-- opengeni_private names no data schema; the listener accepts it for any.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION opengeni_private.notify_queue_wake_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  BEGIN
    PERFORM pg_notify('opengeni_queue_wakes', CASE
      WHEN TG_TABLE_SCHEMA = 'opengeni_private' THEN json_build_object('queue', TG_ARGV[0])
      ELSE json_build_object('schema', TG_TABLE_SCHEMA, 'queue', TG_ARGV[0])
    END::text);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'queue wake notification skipped: %', SQLSTATE;
  END;
  RETURN NULL;
END $$;

ALTER FUNCTION opengeni_private.notify_queue_wake_v1() SET search_path = pg_catalog, pg_temp;
REVOKE ALL ON FUNCTION opengeni_private.notify_queue_wake_v1() FROM PUBLIC;

CREATE TRIGGER native_push_deliveries_wake_v1
  AFTER INSERT ON opengeni_private.native_push_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('native_push');

CREATE TRIGGER slack_interaction_inbox_wake_v1
  AFTER INSERT ON slack_interaction_inbox
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('slack_interaction');

CREATE TRIGGER slack_app_home_refreshes_wake_v1
  AFTER INSERT ON slack_app_home_refreshes
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('slack_app_home');

CREATE TRIGGER memory_slack_publications_wake_v1
  AFTER INSERT ON memory_slack_publications
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('memory_slack');

CREATE TRIGGER temporal_schedule_cleanup_outbox_wake_v1
  AFTER INSERT ON temporal_schedule_cleanup_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION opengeni_private.notify_queue_wake_v1('temporal_schedule_cleanup');
