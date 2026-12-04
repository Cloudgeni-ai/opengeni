-- deployment-mode: rolling
-- Three SECURITY DEFINER routines read every tenant's rows but opened no
-- capability, so under an owner without BYPASSRLS (the posture
-- docs/deployment.md describes) FORCE ROW LEVEL SECURITY hid every row from
-- their owner. Production's owner bypasses row security, so only such installs
-- were affected:
--   claim_slack_interaction_delivery  claimed no Slack thread, so chat
--                                     answers were never posted in Slack
--   slack_interaction_delivery_open_v1 (1711) said no thread was open, so
--                                     the answer pump slept until a hint
--   queue_earliest_due_v1 (1714)      found no due schedule reconciliation,
--                                     so a (re)started scheduled-task
--                                     lifecycle pump waited for its idle cap
--
-- The two Slack routines now open their own 'slack_delivery' maintenance
-- claim (1717) for their own call, which the owner-only policies of 1718-1720
-- admit on slack_interactions, session_events and sessions. The due reader's
-- scheduled-task lifecycle branch opens the session tenancy fence inventory
-- that list_scheduled_task_schedule_reconciliations, the same pump's own
-- inventory, already opens; scheduled_task_schedule_outbox's existing
-- exhausted_schedule_inventory_read policy admits the owner under it. Its
-- other branches read tables whose owner policies already admit the owner.
--
-- A routine opens its capability only when row security applies to its owner
-- on a table it reads (row_security_active, a catalog check that writes
-- nothing). Every such table is FORCE ROW LEVEL SECURITY and owned by the
-- routine's owner, so the check is true under an owner without BYPASSRLS and
-- false under one that bypasses row security (production's). Production
-- therefore writes no capability row and assigns no transaction id that it
-- did not before: each call stays read-only, and results and plans are
-- unchanged. When opened, the capability row is written after the argument
-- checks and deleted before the routine returns; an error rolls it back with
-- the (sub)transaction that inserted it, so no exception block (and no
-- subtransaction) is needed. The capability admits only the transaction that
-- wrote it, and the runtime role cannot write one.
--
-- The open check and the due reader become PL/pgSQL (and so VOLATILE) to
-- write and remove the capability around the same query; each query is
-- otherwise unchanged. Their callers only select them, once per pass or per
-- listener (re)connect, never in a read-only transaction: there, under an
-- owner without BYPASSRLS, the capability write fails (25006), which both
-- callers treat as "unavailable". Under such an owner the restrictive
-- session visibility policies still apply on top of the claim, so a caller
-- must not set opengeni.subject_id around these calls (the pumps don't).
--
-- Rolling: the previous release calls the same signatures and gets the same
-- rows. CREATE OR REPLACE keeps the owner, ACL and signature, so runtime
-- EXECUTE (1715) is unchanged. CREATE OR REPLACE FUNCTION takes no table
-- lock; each attempt still waits at most 300 ms for any lock and a busy
-- catalog is retried after a short random pause.
DO $migration$
DECLARE
  data_schema constant text := current_schema();
  attempt integer;
BEGIN
  FOR attempt IN 1..30 LOOP
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '300ms', true);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.claim_slack_interaction_delivery(p_holder uuid, p_lease_ms integer) RETURNS SETOF %1$I.slack_interactions
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $body$
    DECLARE capability_id uuid := gen_random_uuid();
      claim_needed constant boolean :=
        row_security_active('%1$I.slack_interactions'::regclass)
        OR row_security_active('%1$I.session_events'::regclass)
        OR row_security_active('%1$I.sessions'::regclass);
    BEGIN
      IF p_lease_ms < 1000 OR p_lease_ms > 300000 THEN
        RAISE EXCEPTION 'invalid Slack delivery claim lease';
      END IF;
      IF claim_needed THEN
        INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
          (capability_id, pg_backend_pid(), pg_current_xact_id(), 'slack_delivery');
      END IF;
      RETURN QUERY
      WITH candidate AS (
        SELECT I.id
        FROM %1$I.slack_interactions I
        WHERE I.session_id IS NOT NULL
          AND I.terminal_delivery_state = 'open'
          AND (I.delivery_retry_at IS NULL OR I.delivery_retry_at <= now())
          AND (I.delivery_claim_holder_id IS NULL OR I.delivery_claim_expires_at <= now())
          AND NOT (
            I.visibility = 'private'
            AND I.triggering_provider_event_id LIKE 'shortcut:%%'
            AND I.ack_slack_message_ts IS NULL
          )
          AND EXISTS (
            SELECT 1
            FROM %1$I.session_events E
            WHERE E.workspace_id = I.workspace_id
              AND E.session_id = I.session_id
              AND E.sequence > I.last_delivered_session_event_sequence
              AND E.type IN (
                'agent.message.completed',
                'session.humanInput.requested',
                'turn.completed',
                'turn.failed',
                'turn.cancelled',
                'session.status.changed',
                'system.update.pending',
                'goal.paused'
              )
          )
        ORDER BY I.delivery_retry_at NULLS FIRST, I.updated_at, I.id
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE %1$I.slack_interactions I
      SET delivery_claim_holder_id = p_holder,
          delivery_claim_expires_at = now() + make_interval(secs => p_lease_ms::double precision / 1000),
          delivery_attempt_count = I.delivery_attempt_count + 1,
          updated_at = now()
      FROM candidate C
      WHERE I.id = C.id
      RETURNING I.*;
      IF claim_needed THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = capability_id;
      END IF;
    END
    $body$;
      $create$, data_schema);

      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.slack_interaction_delivery_open_v1() RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $body$
    DECLARE capability_id uuid := gen_random_uuid();
      claim_needed constant boolean :=
        row_security_active('%1$I.slack_interactions'::regclass)
        OR row_security_active('%1$I.sessions'::regclass);
      thread_open boolean;
    BEGIN
      IF claim_needed THEN
        INSERT INTO opengeni_private.maintenance_claim_capabilities VALUES
          (capability_id, pg_backend_pid(), pg_current_xact_id(), 'slack_delivery');
      END IF;
      SELECT EXISTS (
        SELECT 1
        FROM %1$I.slack_interactions I
        WHERE I.session_id IS NOT NULL
          AND I.terminal_delivery_state = 'open'
      ) INTO thread_open;
      IF claim_needed THEN
        DELETE FROM opengeni_private.maintenance_claim_capabilities claim
        WHERE claim.id = capability_id;
      END IF;
      RETURN thread_open;
    END
    $body$;
      $create$, data_schema);

      -- The earliest later due time per pump (the webhook pump also runs
      -- usage maintenance). Each branch is an ordered index scan with LIMIT 1.
      EXECUTE pg_catalog.format($create$
CREATE OR REPLACE FUNCTION opengeni_private.queue_earliest_due_v1(p_queue text) RETURNS timestamptz
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $body$
    DECLARE inventory_id uuid;
      due timestamptz;
    BEGIN
      IF p_queue = 'scheduled_task_lifecycle'
        AND row_security_active('%1$I.scheduled_task_schedule_outbox'::regclass) THEN
        inventory_id := opengeni_private.open_session_tenancy_fence_inventory(
          %1$I.session_tenancy_fence_target_schema());
      END IF;
      due := CASE p_queue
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
      END;
      IF inventory_id IS NOT NULL THEN
        PERFORM opengeni_private.close_session_tenancy_fence_inventory(inventory_id);
      END IF;
      RETURN due;
    END
    $body$;
      $create$, data_schema, data_schema);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      -- Nothing is held after the rollback to this block; wait and retry.
      IF attempt = 30 THEN RAISE; END IF;
      PERFORM pg_catalog.pg_sleep(pg_catalog.random() * least(0.05 * attempt, 0.4));
    END;
  END LOOP;
END
$migration$;
