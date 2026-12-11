-- deployment-mode: rolling
-- The API's webhook, automation event, app sync, event subscription, account
-- deletion and scheduled-task lifecycle pumps queried every 2 to 30 seconds on
-- every replica, mostly finding nothing. Each write that makes their work due
-- now hints on opengeni_queue_wakes (1709) when it commits, with how long
-- until it is due ("in", milliseconds, omitted when due now), so an idle pump
-- sleeps until its work is due instead of polling.
--
-- The triggers sit on the columns each pump's due check reads, so every
-- writer hints, whichever code path or database function makes the write:
--
--   workspace_webhook   deliveries inserted, retried or redelivered
--                       (next_attempt_at), a disabled webhook enabled again
--   usage_maintenance   usage_maintenance_due.due_at, membership changes
--   event_trigger       scheduled_task_event_settings.dispatch_due_at
--                       (settle delay, throttle resume, start retry)
--   event_subscription  MCP subscriptions and source feeds released with
--                       their next_action_at
--   app_sync            runs queued, or released without a lease
--   account_deletion    next_dispatch_check_at of unfinished requests
--   scheduled_task_lifecycle  schedule reconciliations (next_attempt_at),
--                       blocker notices, task status or deletion, a
--                       scheduled or event run finishing, a run-once
--                       automation completing
--
-- Row triggers, so an INSERT ... SELECT that inserts nothing (the session
-- event webhook enqueuers) sends nothing. Identical payloads in one
-- transaction are delivered once. A hint is never required: until a pump
-- finds these triggers it keeps its fixed interval, and expired claims or
-- leases (a crashed replica) wait for the pump's idle cap. Older binaries
-- ignore queues they don't know. The triggers need no grants: trigger
-- functions run without EXECUTE checks and pg_notify is public.
--
-- The trigger's exception block only catches errors raised while queueing a
-- notification. PostgreSQL adds notifications to its queue at commit, so a
-- full notification queue (a listener stuck in a long transaction) still
-- fails the writing transaction there, as with the existing session-list
-- and Slack hint triggers on the same channels' queue.
--
-- queue_earliest_due_v1(queue) reads, from each queue's due index, the
-- earliest time its work comes due later. A pump reads it when its listener
-- connects or reconnects, for due times hinted while it wasn't listening (a
-- deploy, a reconnect). Runtime EXECUTE on it is withheld for one release:
-- the release before this one doesn't know the definer and would refuse a
-- runtime grant on it. Until a later migration grants it, a pump that
-- (re)starts finds it unavailable and meets such work at its idle cap.
SET LOCAL lock_timeout = '5s';

-- TG_ARGV: queue, then optionally the due column ('' for "due now") and the
-- column naming the data schema of an opengeni_private table.
CREATE OR REPLACE FUNCTION opengeni_private.notify_queue_due_v1() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  due timestamptz;
  data_schema text;
  wait_ms bigint := 0;
  payload jsonb;
BEGIN
  BEGIN
    -- Only the named columns are read: rows such as webhook deliveries carry
    -- large payloads that converting the whole row would copy on every write.
    IF TG_NARGS > 1 AND TG_ARGV[1] <> '' THEN
      EXECUTE format('SELECT ($1).%I::timestamptz', TG_ARGV[1]) INTO due USING NEW;
      IF due IS NULL THEN
        RETURN NULL;
      END IF;
      wait_ms := greatest(0, ceil(extract(epoch FROM due - clock_timestamp()) * 1000))::bigint;
    END IF;
    payload := jsonb_build_object('queue', TG_ARGV[0]);
    IF TG_NARGS > 2 THEN
      EXECUTE format('SELECT ($1).%I::text', TG_ARGV[2]) INTO data_schema USING NEW;
      payload := payload || jsonb_build_object('schema', data_schema);
    ELSIF TG_TABLE_SCHEMA <> 'opengeni_private' THEN
      payload := payload || jsonb_build_object('schema', TG_TABLE_SCHEMA);
    END IF;
    IF wait_ms > 0 THEN
      payload := payload || jsonb_build_object('in', wait_ms);
    END IF;
    PERFORM pg_notify('opengeni_queue_wakes', payload::text);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'queue due notification skipped: %', SQLSTATE;
  END;
  RETURN NULL;
END $$;

ALTER FUNCTION opengeni_private.notify_queue_due_v1() SET search_path = pg_catalog, pg_temp;
REVOKE ALL ON FUNCTION opengeni_private.notify_queue_due_v1() FROM PUBLIC;

-- Webhook deliveries: inserted due now; a failed attempt sets its retry time;
-- a redelivery reopens a settled one. Claims don't set next_attempt_at.
CREATE TRIGGER workspace_webhook_deliveries_due_insert_v1
  AFTER INSERT ON workspace_webhook_deliveries
  FOR EACH ROW
  WHEN (NEW.delivered_at IS NULL AND NEW.failed_at IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook', 'next_attempt_at');

CREATE TRIGGER workspace_webhook_deliveries_due_update_v1
  AFTER UPDATE OF next_attempt_at, delivered_at, failed_at ON workspace_webhook_deliveries
  FOR EACH ROW
  WHEN (NEW.delivered_at IS NULL AND NEW.failed_at IS NULL
    AND (NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
      OR OLD.delivered_at IS NOT NULL OR OLD.failed_at IS NOT NULL))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook', 'next_attempt_at');

CREATE TRIGGER organization_webhook_deliveries_due_insert_v1
  AFTER INSERT ON organization_webhook_deliveries
  FOR EACH ROW
  WHEN (NEW.delivered_at IS NULL AND NEW.failed_at IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook', 'next_attempt_at');

CREATE TRIGGER organization_webhook_deliveries_due_update_v1
  AFTER UPDATE OF next_attempt_at, delivered_at, failed_at ON organization_webhook_deliveries
  FOR EACH ROW
  WHEN (NEW.delivered_at IS NULL AND NEW.failed_at IS NULL
    AND (NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at
      OR OLD.delivered_at IS NOT NULL OR OLD.failed_at IS NOT NULL))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook', 'next_attempt_at');

-- A disabled webhook's pending deliveries become due when it is enabled again.
CREATE TRIGGER workspace_webhooks_enabled_wake_v1
  AFTER UPDATE OF enabled ON workspace_webhooks
  FOR EACH ROW
  WHEN (NEW.enabled AND NOT OLD.enabled)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook');

CREATE TRIGGER organization_webhooks_enabled_wake_v1
  AFTER UPDATE OF enabled ON organization_webhooks
  FOR EACH ROW
  WHEN (NEW.enabled AND NOT OLD.enabled)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('workspace_webhook');

-- Usage allowance and per-task limit maintenance (run by the webhook pump):
-- the due projection the maintenance functions check first, and the
-- membership revisions they compare with it. Session receipts change with
-- every turn and their maintenance only recovers a crashed one, so they
-- don't hint; the pump's idle cap covers them.
CREATE TRIGGER usage_maintenance_due_wake_insert_v1
  AFTER INSERT ON opengeni_private.usage_maintenance_due
  FOR EACH ROW
  WHEN (NEW.due_at IS NOT NULL AND NEW.kind <> 'session_receipt')
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('usage_maintenance', 'due_at', 'data_schema');

CREATE TRIGGER usage_maintenance_due_wake_update_v1
  AFTER UPDATE OF due_at ON opengeni_private.usage_maintenance_due
  FOR EACH ROW
  WHEN (NEW.due_at IS NOT NULL AND NEW.due_at IS DISTINCT FROM OLD.due_at
    AND NEW.kind <> 'session_receipt')
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('usage_maintenance', 'due_at', 'data_schema');

CREATE TRIGGER usage_allowance_membership_changes_wake_v1
  AFTER INSERT OR UPDATE OF revision ON opengeni_private.usage_allowance_membership_changes
  FOR EACH ROW
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('usage_maintenance', '', 'data_schema');

-- Automation events: matching sets the settle delay, the storm guard its
-- resume time, a failed run start its retry. Only the due time is read.
CREATE TRIGGER scheduled_task_event_settings_due_insert_v1
  AFTER INSERT ON scheduled_task_event_settings
  FOR EACH ROW
  WHEN (NEW.dispatch_due_at IS NOT NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_trigger', 'dispatch_due_at');

CREATE TRIGGER scheduled_task_event_settings_due_update_v1
  AFTER UPDATE OF dispatch_due_at ON scheduled_task_event_settings
  FOR EACH ROW
  WHEN (NEW.dispatch_due_at IS NOT NULL AND NEW.dispatch_due_at IS DISTINCT FROM OLD.dispatch_due_at)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_trigger', 'dispatch_due_at');

-- Event subscriptions and source feeds: a step's release (or a wake) sets the
-- next action without a lease. Taking a lease never hints.
CREATE TRIGGER mcp_event_subscriptions_due_insert_v1
  AFTER INSERT ON mcp_event_subscriptions
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_subscription', 'next_action_at');

CREATE TRIGGER mcp_event_subscriptions_due_update_v1
  AFTER UPDATE OF next_action_at, lease_until ON mcp_event_subscriptions
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL
    AND (NEW.next_action_at IS DISTINCT FROM OLD.next_action_at OR OLD.lease_until IS NOT NULL))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_subscription', 'next_action_at');

CREATE TRIGGER event_source_feeds_due_insert_v1
  AFTER INSERT ON event_source_feeds
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_subscription', 'next_action_at');

CREATE TRIGGER event_source_feeds_due_update_v1
  AFTER UPDATE OF next_action_at, lease_until ON event_source_feeds
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL
    AND (NEW.next_action_at IS DISTINCT FROM OLD.next_action_at OR OLD.lease_until IS NOT NULL))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('event_subscription', 'next_action_at');

-- App data syncs: a queued run is due at once.
CREATE TRIGGER app_sync_queue_due_insert_v1
  AFTER INSERT ON app_sync_queue
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('app_sync');

CREATE TRIGGER app_sync_queue_due_update_v1
  AFTER UPDATE OF lease_until ON app_sync_queue
  FOR EACH ROW
  WHEN (NEW.lease_until IS NULL AND OLD.lease_until IS NOT NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('app_sync');

-- Account deletions: each dispatch check of an unfinished request.
CREATE TRIGGER account_deletion_requests_due_insert_v1
  AFTER INSERT ON account_deletion_requests
  FOR EACH ROW
  WHEN (NEW.workflow_finished_at IS NULL AND NOT NEW.terminal_failure)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('account_deletion', 'next_dispatch_check_at');

CREATE TRIGGER account_deletion_requests_due_update_v1
  AFTER UPDATE OF next_dispatch_check_at, terminal_failure, workflow_finished_at
    ON account_deletion_requests
  FOR EACH ROW
  WHEN (NEW.workflow_finished_at IS NULL AND NOT NEW.terminal_failure
    AND (NEW.next_dispatch_check_at IS DISTINCT FROM OLD.next_dispatch_check_at
      OR OLD.terminal_failure))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('account_deletion', 'next_dispatch_check_at');

-- Scheduled-task lifecycle: schedule reconciliations come due at their
-- attempt time; blocker reviews and exhausted schedules change when a
-- scheduled or event run finishes, a task is paused, resumed or deleted, a
-- notice is queued, or a run-once automation completes. Exhaustion that only
-- a clock passing makes due (a schedule's end plus a day) waits for the idle cap.
CREATE TRIGGER scheduled_task_schedule_outbox_due_insert_v1
  AFTER INSERT ON scheduled_task_schedule_outbox
  FOR EACH ROW
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle', 'next_attempt_at');

CREATE TRIGGER scheduled_task_schedule_outbox_due_update_v1
  AFTER UPDATE OF next_attempt_at ON scheduled_task_schedule_outbox
  FOR EACH ROW
  WHEN (NEW.next_attempt_at IS DISTINCT FROM OLD.next_attempt_at)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle', 'next_attempt_at');

CREATE TRIGGER scheduled_task_blocker_reviews_notice_wake_insert_v1
  AFTER INSERT ON scheduled_task_blocker_reviews
  FOR EACH ROW
  WHEN (NEW.notice_pending IS NOT NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

CREATE TRIGGER scheduled_task_blocker_reviews_notice_wake_update_v1
  AFTER UPDATE OF notice_pending ON scheduled_task_blocker_reviews
  FOR EACH ROW
  WHEN (NEW.notice_pending IS NOT NULL AND NEW.notice_pending IS DISTINCT FROM OLD.notice_pending)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

CREATE TRIGGER scheduled_tasks_lifecycle_wake_v1
  AFTER UPDATE OF status, deleted_at ON scheduled_tasks
  FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

CREATE TRIGGER scheduled_task_runs_lifecycle_wake_insert_v1
  AFTER INSERT ON scheduled_task_runs
  FOR EACH ROW
  WHEN (NEW.status IN ('succeeded', 'failed', 'skipped') AND NEW.trigger_type IN ('scheduled', 'event'))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

CREATE TRIGGER scheduled_task_runs_lifecycle_wake_update_v1
  AFTER UPDATE OF status ON scheduled_task_runs
  FOR EACH ROW
  WHEN (NEW.status IN ('succeeded', 'failed', 'skipped') AND NEW.status IS DISTINCT FROM OLD.status
    AND NEW.trigger_type IN ('scheduled', 'event'))
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

CREATE TRIGGER scheduled_task_event_settings_completed_wake_v1
  AFTER UPDATE OF completed_at ON scheduled_task_event_settings
  FOR EACH ROW
  WHEN (NEW.completed_at IS NOT NULL AND OLD.completed_at IS NULL)
  EXECUTE FUNCTION opengeni_private.notify_queue_due_v1('scheduled_task_lifecycle');

-- The earliest later due time per pump (the webhook pump also runs usage
-- maintenance). Each branch is an ordered index scan with LIMIT 1.
DO $queue_earliest_due$
BEGIN
  EXECUTE pg_catalog.format($definition$
    CREATE OR REPLACE FUNCTION opengeni_private.queue_earliest_due_v1(p_queue text) RETURNS timestamptz
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path TO 'pg_catalog'
        AS $body$
      SELECT CASE p_queue
        WHEN 'workspace_webhook' THEN LEAST(
          (SELECT D.next_attempt_at FROM %1$I.workspace_webhook_deliveries D
            WHERE D.delivered_at IS NULL AND D.failed_at IS NULL AND D.next_attempt_at > pg_catalog.now()
            ORDER BY D.next_attempt_at LIMIT 1),
          (SELECT D.next_attempt_at FROM %1$I.organization_webhook_deliveries D
            WHERE D.delivered_at IS NULL AND D.failed_at IS NULL AND D.next_attempt_at > pg_catalog.now()
            ORDER BY D.next_attempt_at LIMIT 1),
          (SELECT M.due_at FROM opengeni_private.usage_maintenance_due M
            WHERE M.data_schema = %2$L AND M.kind = 'allowance' AND M.due_at > pg_catalog.now()
            ORDER BY M.due_at LIMIT 1),
          (SELECT M.due_at FROM opengeni_private.usage_maintenance_due M
            WHERE M.data_schema = %2$L AND M.kind = 'session_import' AND M.due_at > pg_catalog.now()
            ORDER BY M.due_at LIMIT 1))
        WHEN 'event_trigger' THEN
          (SELECT S.dispatch_due_at FROM %1$I.scheduled_task_event_settings S
            WHERE S.dispatch_due_at > pg_catalog.now() ORDER BY S.dispatch_due_at LIMIT 1)
        WHEN 'event_subscription' THEN LEAST(
          (SELECT E.next_action_at FROM %1$I.mcp_event_subscriptions E
            WHERE E.next_action_at > pg_catalog.now() ORDER BY E.next_action_at LIMIT 1),
          (SELECT F.next_action_at FROM %1$I.event_source_feeds F
            WHERE F.next_action_at > pg_catalog.now() ORDER BY F.next_action_at LIMIT 1))
        WHEN 'account_deletion' THEN
          (SELECT R.next_dispatch_check_at FROM %1$I.account_deletion_requests R
            WHERE R.workflow_finished_at IS NULL AND NOT R.terminal_failure
              AND R.next_dispatch_check_at > pg_catalog.now()
            ORDER BY R.next_dispatch_check_at LIMIT 1)
        WHEN 'scheduled_task_lifecycle' THEN
          (SELECT O.next_attempt_at FROM %1$I.scheduled_task_schedule_outbox O
            WHERE O.next_attempt_at > pg_catalog.now() ORDER BY O.next_attempt_at LIMIT 1)
      END
    $body$
  $definition$, pg_catalog.current_schema(), pg_catalog.current_schema());
END $queue_earliest_due$;

REVOKE ALL ON FUNCTION opengeni_private.queue_earliest_due_v1(text) FROM PUBLIC;
