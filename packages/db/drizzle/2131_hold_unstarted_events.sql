-- deployment-mode: rolling
-- An automation's event is used up only when a run has worked on it.
--
-- Until now a run took its events for good when it was claimed, so a run that
-- ended before the model answered lost them. Now a run that fails gives them
-- back to the automation's inbox (2127 describes the columns), to be tried
-- again for 24 hours after they arrived. After that only a person starts them
-- (retry_held_events), which counts another 24 hours from then.
--
-- Two more columns say what its people know and asked for:
--   told_at       the owner was told that only a person can start the event
--                 now, or that nobody can tell whether it was handled.
--   requested_at  a person last answered for it: Run, or Dismiss.
--
-- Work has begun once the chat has agent output (text, reasoning) or a tool
-- call after the events reached it. That is decided when the run ends, in the
-- transaction that ends its turn: every write of output or a tool call locks
-- the turn first, so none can follow. Nothing is marked while a turn runs.
--
-- Never twice:
--   an attempt gives back once: its occurrence row is locked and returned_at
--   set in the same transaction as the inbox rows;
--   an attempt that gave back can't start a run any more (insert trigger);
--   one run per attempt (scheduled_task_runs_producer_key_uq, unchanged);
--   before another attempt, take_held_events locks every chat an earlier
--   attempt left the event in and checks that nobody worked there since.
--
-- Lock order: chat, run, occurrence, inbox for an ending run; settings, inbox
-- (by id), occurrence for the dispatcher, Run and Dismiss. An edit or a review
-- holds the automation's row, which a dispatcher may need, so those two skip
-- inbox rows somebody holds. The dispatcher skips both a held inbox row and a
-- locked chat: they stay due.
--
-- Rolling and rollback: the earlier release claims only 'pending' inbox rows,
-- so a held event waits for a dispatcher of this release. A run any release
-- starts and ends goes through these triggers.
ALTER TABLE scheduled_task_event_inbox
  ADD COLUMN IF NOT EXISTS told_at timestamptz,
  ADD COLUMN IF NOT EXISTS requested_at timestamptz;

DO $hold_unstarted_events$
BEGIN
  EXECUTE pg_catalog.replace(pg_catalog.replace($definition$
-- Whether the chat has agent output or a tool call from p_after_sequence on.
-- Null when the caller can't see the chat (or it is gone): the event rows
-- would then look empty.
CREATE OR REPLACE FUNCTION event_chat_has_worked(
  p_workspace_id uuid, p_session_id uuid, p_after_sequence integer
) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM sessions chat
    WHERE chat.workspace_id = p_workspace_id AND chat.id = p_session_id)
  THEN RETURN NULL; END IF;
  RETURN EXISTS (SELECT 1 FROM session_events event
      WHERE event.workspace_id = p_workspace_id AND event.session_id = p_session_id
        AND event.type IN ('agent.message.delta', 'agent.message.completed',
          'agent.reasoning.delta', 'agent.toolCall.created', 'agent.toolCall.output')
        AND event.sequence >= p_after_sequence)
    OR EXISTS (SELECT 1 FROM session_pending_tool_calls call
      WHERE call.workspace_id = p_workspace_id AND call.session_id = p_session_id);
END
$$;

-- Where in its chat the turn began that a run was for: the sequence of the
-- turn's first event. Null: the run never reached the chat.
CREATE OR REPLACE FUNCTION scheduled_run_began_at(
  p_workspace_id uuid, p_run_id uuid, p_session_id uuid
) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
DECLARE
  delivered_turn uuid;
  began integer;
BEGIN
  SELECT turn.id INTO delivered_turn FROM session_turns turn
    WHERE turn.workspace_id = p_workspace_id AND turn.scheduled_task_run_id = p_run_id;
  IF delivered_turn IS NULL THEN
    SELECT delivered.delivered_turn_id INTO delivered_turn FROM session_system_updates delivered
      WHERE delivered.workspace_id = p_workspace_id AND delivered.session_id = p_session_id
        AND delivered.scheduled_task_run_id = p_run_id AND delivered.state = 'delivered'
      LIMIT 1;
  END IF;
  IF delivered_turn IS NULL THEN RETURN NULL; END IF;
  SELECT min(event.sequence) INTO began FROM session_events event
    WHERE event.workspace_id = p_workspace_id AND event.turn_id = delivered_turn;
  RETURN coalesce(began, 0);
END
$$;

-- Give an attempt's events back unless somebody worked on them. Returns how
-- many. p_run_id is the attempt's ended run; without one, nothing is given
-- back if the attempt has a run, which then decides itself. Attempts that each
-- leave a chat behind are spaced further apart (10 minutes doubling to 4
-- hours) than ones refused before a chat exists (5 seconds to 10 minutes).
-- The latter means the automation itself can't start now, so all its events
-- that would be tried sooner wait for the same next time: however many wait,
-- one attempt finds out. Rows the dispatcher holds are left to it.
-- p_unreached: the run ended before its events reached its chat, so there is
-- nothing to look for in it.
CREATE OR REPLACE FUNCTION return_unstarted_event_occurrence(
  p_workspace_id uuid, p_occurrence_id uuid, p_reason text, p_run_id uuid DEFAULT NULL,
  p_unreached boolean DEFAULT false
) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
DECLARE
  occurrence scheduled_task_event_occurrences%ROWTYPE;
  chat uuid;
  began integer;
  worked boolean;
  returned integer;
  earliest timestamptz;
  tried integer;
  next_try timestamptz;
BEGIN
  SELECT candidate.* INTO occurrence FROM scheduled_task_event_occurrences candidate
    WHERE candidate.workspace_id = p_workspace_id AND candidate.id = p_occurrence_id
    FOR UPDATE;
  IF NOT FOUND OR occurrence.returned_at IS NOT NULL THEN RETURN 0; END IF;
  IF p_run_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM scheduled_task_runs run
      WHERE run.workspace_id = p_workspace_id
        AND run.producer_key = 'scheduled-task-event:' || p_occurrence_id::text)
    THEN RETURN 0; END IF;
  ELSIF NOT p_unreached THEN
    SELECT run.session_id INTO chat FROM scheduled_task_runs run
      WHERE run.workspace_id = p_workspace_id AND run.id = p_run_id;
  END IF;
  IF chat IS NOT NULL THEN
    began := scheduled_run_began_at(p_workspace_id, p_run_id, chat);
    worked := event_chat_has_worked(p_workspace_id, chat, coalesce(began, 2147483647));
    IF worked IS NULL THEN
      UPDATE scheduled_task_event_occurrences SET undecided_at = now() WHERE id = occurrence.id;
      UPDATE scheduled_task_event_inbox SET attempts = greatest(attempts, 1), held_reason = 'undecided'
        WHERE workspace_id = p_workspace_id AND task_id = occurrence.task_id
          AND occurrence_id = occurrence.id AND status = 'batched';
      RETURN 0;
    END IF;
    -- A tool call still open in a chat the events never reached isn't theirs.
    IF worked AND began IS NOT NULL THEN RETURN 0; END IF;
  END IF;
  UPDATE scheduled_task_event_occurrences SET returned_at = now(),
    session_id = CASE WHEN began IS NOT NULL THEN chat END, after_sequence = began,
    status = 'started', started_at = coalesce(started_at, now())
    WHERE id = occurrence.id;
  IF chat IS NULL THEN
    SELECT max(inbox.attempts) INTO tried FROM scheduled_task_event_inbox inbox
      WHERE inbox.workspace_id = p_workspace_id AND inbox.task_id = occurrence.task_id
        AND inbox.attempts > 0 AND (inbox.occurrence_id = occurrence.id OR (
          inbox.status = 'held' AND inbox.retry_at <= now() + interval '10 minutes'));
    next_try := now() + pg_catalog.make_interval(secs =>
      least(600, 5 * pg_catalog.power(2, least(coalesce(tried, 0), 8)))::double precision);
    UPDATE scheduled_task_event_inbox inbox
      SET retry_at = CASE WHEN next_try < coalesce(inbox.requested_at, inbox.created_at)
        + interval '24 hours' THEN next_try END
      WHERE inbox.id IN (SELECT waiting.id FROM scheduled_task_event_inbox waiting
        WHERE waiting.workspace_id = p_workspace_id AND waiting.task_id = occurrence.task_id
          AND waiting.attempts > 0 AND waiting.status = 'held' AND waiting.retry_at < next_try
        FOR UPDATE SKIP LOCKED);
  END IF;
  WITH due AS (
    SELECT inbox.id, coalesce(inbox.requested_at, inbox.created_at) AS since, coalesce(next_try, now() + pg_catalog.make_interval(secs =>
      least(14400, 600 * pg_catalog.power(2, least(inbox.attempts, 5)))::double precision)) AS at
    FROM scheduled_task_event_inbox inbox
    WHERE inbox.workspace_id = p_workspace_id AND inbox.task_id = occurrence.task_id
      AND inbox.occurrence_id = occurrence.id AND inbox.status = 'batched'
    ORDER BY inbox.id FOR UPDATE
  ), held AS (
    UPDATE scheduled_task_event_inbox inbox
    SET status = 'held', attempts = greatest(inbox.attempts, tried) + 1, held_reason = left(p_reason, 128),
      held_occurrence_ids = CASE WHEN began IS NULL THEN inbox.held_occurrence_ids
        ELSE coalesce(inbox.held_occurrence_ids, '{}') || occurrence.id END,
      retry_at = CASE WHEN due.at < due.since + interval '24 hours' THEN due.at END
    FROM due WHERE inbox.id = due.id
    RETURNING inbox.retry_at
  )
  SELECT count(*)::integer, min(held.retry_at) INTO returned, earliest FROM held;
  IF earliest IS NOT NULL THEN
    PERFORM pg_catalog.pg_notify('opengeni_queue_wakes', pg_catalog.jsonb_build_object(
      'queue', 'event_trigger', 'schema', '{{schema_name}}',
      'in', greatest(0, ceil(extract(epoch FROM earliest - clock_timestamp()) * 1000))::bigint
    )::text);
  END IF;
  RETURN returned;
END
$$;

-- Every way an event run ends goes through its row, so this is the one place
-- that decides. A run that failed gives its events back, and so does one
-- refused before it started for a cause that isn't a rule of the automation,
-- one whose automation paused itself first, and one the system cancelled
-- because access to its chat changed. The chat an automation keeps being
-- paused or ended is such a cause; stopping the new chat of one run is a
-- person's Stop. A run a person stopped, an overlap 'skip' and the rules that
-- leave events out (chain limit, one run per agent, owner-only) keep theirs.
-- A run can't be recorded for an attempt that already gave its events back.
CREATE OR REPLACE FUNCTION hold_unstarted_event_run() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
DECLARE occurrence uuid;
  gives_back boolean;
BEGIN
  occurrence := pg_catalog.substring(NEW.producer_key, '^scheduled-task-event:([0-9a-f-]{36})$')::uuid;
  IF occurrence IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM scheduled_task_event_occurrences attempt
      WHERE attempt.workspace_id = NEW.workspace_id AND attempt.id = occurrence
      FOR UPDATE;
    PERFORM 1 FROM scheduled_task_event_occurrences attempt
      WHERE attempt.workspace_id = NEW.workspace_id AND attempt.id = occurrence
        AND attempt.returned_at IS NOT NULL;
    IF FOUND THEN
      RAISE EXCEPTION 'this attempt already gave its events back' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF NEW.status = 'failed' THEN
    gives_back := true;
  ELSIF NEW.status <> 'skipped' OR coalesce(NEW.error, '')
    IN ('chain_limit', 'duplicate_agent_run', 'owner_only_event')
  THEN
    gives_back := false;
  ELSIF NEW.admission_refusal IS NOT NULL
    OR NEW.error IS NOT DISTINCT FROM 'scheduled_workspace_paused'
  THEN
    gives_back := true;
  ELSIF NEW.error IN ('scheduled_session_paused', 'session_cancelled') THEN
    gives_back := EXISTS (SELECT 1 FROM scheduled_tasks task
      WHERE task.workspace_id = NEW.workspace_id AND task.id = NEW.task_id
        AND task.run_mode <> 'new_session_per_run');
  ELSIF NEW.error = 'scheduled_task_paused_before_claim' THEN
    gives_back := EXISTS (SELECT 1 FROM scheduled_task_blocker_reviews review
      WHERE review.workspace_id = NEW.workspace_id AND review.task_id = NEW.task_id
        AND review.state = 'paused');
  ELSIF NEW.error = 'scheduled_turn_cancelled' THEN
    gives_back := EXISTS (SELECT 1 FROM session_turns turn
      WHERE turn.workspace_id = NEW.workspace_id AND turn.scheduled_task_run_id = NEW.id
        AND turn.cancel_reason = 'authority_changed');
  END IF;
  IF gives_back THEN
    PERFORM return_unstarted_event_occurrence(NEW.workspace_id, occurrence, NEW.error, NEW.id,
      NEW.status = 'skipped' AND NEW.error IS DISTINCT FROM 'scheduled_turn_cancelled');
  END IF;
  RETURN NULL;
END
$$;

-- The held events another attempt may take now, locked. The caller holds the
-- automation's settings row and acts for no person, who might not see every
-- chat. Each chat an earlier attempt left the event in is locked against new
-- work until the caller commits, so one call takes at most 100 events; the
-- rest stay due.
-- p_all: every event that is still tried, also before its time, for an
-- automation that runs once for all of them. An event somebody worked on there
-- since is used up; one whose chat works right now waits; one whose chat can't
-- be seen is used up as undecided.
CREATE OR REPLACE FUNCTION take_held_events(
  p_workspace_id uuid, p_task_id uuid, p_all boolean DEFAULT false
) RETURNS SETOF uuid
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
DECLARE
  held scheduled_task_event_inbox%ROWTYPE;
  attempt_id uuid;
  attempt scheduled_task_event_occurrences%ROWTYPE;
  chat_status text;
  chat_turn uuid;
  worked boolean;
  verdict text;
BEGIN
  FOR held IN
    SELECT inbox.* FROM scheduled_task_event_inbox inbox
    WHERE inbox.workspace_id = p_workspace_id AND inbox.task_id = p_task_id
      AND inbox.attempts > 0 AND inbox.status = 'held'
      AND inbox.retry_at <= CASE WHEN p_all THEN 'infinity'::timestamptz ELSE now() END
    ORDER BY inbox.id LIMIT CASE WHEN p_all THEN NULL ELSE 100 END FOR UPDATE SKIP LOCKED
  LOOP
    IF coalesce(held.requested_at, held.created_at) + interval '24 hours' <= now() THEN
      UPDATE scheduled_task_event_inbox SET retry_at = NULL WHERE id = held.id;
      CONTINUE;
    END IF;
    verdict := 'free';
    FOREACH attempt_id IN ARRAY coalesce(held.held_occurrence_ids, '{}') LOOP
      SELECT earlier.* INTO attempt FROM scheduled_task_event_occurrences earlier
        WHERE earlier.workspace_id = p_workspace_id AND earlier.id = attempt_id;
      worked := event_chat_has_worked(p_workspace_id, attempt.session_id, attempt.after_sequence);
      IF worked IS NULL THEN
        UPDATE scheduled_task_event_occurrences SET undecided_at = now()
          WHERE workspace_id = p_workspace_id AND id = attempt_id;
        verdict := 'undecided';
        EXIT;
      END IF;
      SELECT chat.status, chat.active_turn_id INTO chat_status, chat_turn FROM sessions chat
        WHERE chat.workspace_id = p_workspace_id AND chat.id = attempt.session_id
        FOR SHARE SKIP LOCKED;
      IF NOT FOUND OR chat_turn IS NOT NULL OR chat_status IN
          ('queued', 'running', 'recovering', 'waiting_capacity', 'requires_action')
        OR EXISTS (SELECT 1 FROM session_goals goal WHERE goal.workspace_id = p_workspace_id
          AND goal.session_id = attempt.session_id AND goal.status = 'active')
      THEN
        verdict := 'busy';
      -- Again under the lock: nothing can be added from here on.
      ELSIF event_chat_has_worked(p_workspace_id, attempt.session_id, attempt.after_sequence)
        IS NOT FALSE
      THEN
        verdict := 'used';
        EXIT;
      END IF;
    END LOOP;
    IF verdict = 'free' THEN
      RETURN NEXT held.id;
    ELSIF verdict <> 'busy' THEN
      UPDATE scheduled_task_event_inbox SET status = 'batched', retry_at = NULL,
        held_reason = CASE WHEN verdict = 'undecided' THEN 'undecided' ELSE held_reason END
        WHERE id = held.id;
    ELSE
      UPDATE scheduled_task_event_inbox SET retry_at = CASE
        WHEN now() + interval '10 minutes'
          < coalesce(held.requested_at, held.created_at) + interval '24 hours'
        THEN now() + interval '10 minutes' END
        WHERE id = held.id;
    END IF;
  END LOOP;
END
$$;

-- Try an automation's held events now. p_requested: a person asked, for all
-- of them, also those whose 24 hours are over; the caller holds the settings
-- row, as the dispatcher does. Otherwise the automation was edited or turned
-- on, which may have fixed what stopped them: only those still within their 24
-- hours, leaving rows a dispatcher holds to it (the caller holds the
-- automation's row, which the dispatcher may need). Returns how many.
CREATE OR REPLACE FUNCTION retry_held_events(
  p_workspace_id uuid, p_task_id uuid, p_requested boolean
) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', '{{schema}}', 'pg_temp'
    AS $$
DECLARE retried integer;
BEGIN
  IF p_requested THEN
    UPDATE scheduled_task_event_inbox
      SET retry_at = now(), requested_at = now(), told_at = NULL, attempts = 1
      WHERE id IN (SELECT held.id FROM scheduled_task_event_inbox held
        WHERE held.workspace_id = p_workspace_id AND held.task_id = p_task_id
          AND held.attempts > 0 AND held.status = 'held'
        ORDER BY held.id FOR UPDATE);
  ELSE
    UPDATE scheduled_task_event_inbox SET retry_at = now(), told_at = NULL, attempts = 1
      WHERE id IN (SELECT held.id FROM scheduled_task_event_inbox held
        WHERE held.workspace_id = p_workspace_id AND held.task_id = p_task_id
          AND held.attempts > 0 AND held.status = 'held'
          AND coalesce(held.requested_at, held.created_at) + interval '24 hours' > now()
        FOR UPDATE SKIP LOCKED);
  END IF;
  GET DIAGNOSTICS retried = ROW_COUNT;
  IF retried > 0 THEN
    PERFORM pg_catalog.pg_notify('opengeni_queue_wakes', pg_catalog.jsonb_build_object(
      'queue', 'event_trigger', 'schema', '{{schema_name}}', 'in', 0)::text);
  END IF;
  RETURN retried;
END
$$;
$definition$, '{{schema_name}}', pg_catalog.replace(current_schema()::text, '''', '''''')),
    '{{schema}}', pg_catalog.quote_ident(current_schema()));
END
$hold_unstarted_events$;

-- Only a change of status counts: deleting a chat also updates its runs, to
-- detach them, and must not give a used event back. (An event still held after
-- its earlier chat was deleted is used up as undecided: take_held_events.)
CREATE OR REPLACE TRIGGER hold_unstarted_event_run_insert_v1
  AFTER INSERT ON scheduled_task_runs FOR EACH ROW
  WHEN (NEW.trigger_type = 'event' AND NEW.producer_key IS NOT NULL)
  EXECUTE FUNCTION hold_unstarted_event_run();
CREATE OR REPLACE TRIGGER hold_unstarted_event_run_update_v1
  AFTER UPDATE OF status ON scheduled_task_runs FOR EACH ROW
  WHEN (NEW.trigger_type = 'event' AND NEW.producer_key IS NOT NULL
    AND NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION hold_unstarted_event_run();

-- The dispatcher sleeps until the earliest due time, so that counts retries too.
DO $earliest_due_counts_retries$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(
    'opengeni_private.queue_earliest_due_v1(text)'::regprocedure);
  branch constant text := 'WHEN ''event_trigger'' THEN';
  tail constant text := 'ORDER BY S.dispatch_due_at LIMIT 1)';
BEGIN
  IF strpos(definition, 'held.retry_at') > 0 THEN RETURN; END IF;
  IF (length(definition) - length(replace(definition, branch, ''))) / length(branch) <> 1
    OR (length(definition) - length(replace(definition, tail, ''))) / length(tail) <> 1 THEN
    RAISE EXCEPTION '2131 earliest due time drift' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(replace(definition, branch, branch || ' LEAST('), tail, tail || format($r$,
          (SELECT held.retry_at FROM %I.scheduled_task_event_inbox held
            WHERE held.retry_at > pg_catalog.now() ORDER BY held.retry_at LIMIT 1))$r$,
    current_schema()));
END
$earliest_due_counts_retries$;

-- A run-once automation isn't finished while its event is still held.
DO $once_waits_for_held_events$
DECLARE
  definition text;
BEGIN
  definition := pg_catalog.pg_get_functiondef(pg_catalog.format(
    '%I.scheduled_task_is_exhausted(uuid)', pg_catalog.current_schema())::regprocedure);
  IF strpos(definition, 'held.status') > 0 THEN RETURN; END IF;
  definition := replace(definition,
    'AND settings.once AND settings.completed_at IS NOT NULL',
    $r$AND settings.once AND settings.completed_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM scheduled_task_event_inbox held
          WHERE held.task_id = task.id AND held.workspace_id = task.workspace_id
            AND held.attempts > 0 AND held.status = 'held')$r$);
  IF strpos(definition, 'held.status') = 0 THEN
    RAISE EXCEPTION '2131 exhausted automation drift' USING ERRCODE = '55000';
  END IF;
  EXECUTE definition;
END
$once_waits_for_held_events$;

-- The blocker review also comes by for events its owner must be told about:
-- only a person can start them now, or nobody can tell what became of them.
DO $review_waiting_events$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(
    'opengeni_private.list_scheduled_task_blocker_reviews(integer)'::regprocedure);
  anchor constant text := 'WHERE review.notice_pending IS NOT NULL';
BEGIN
  IF strpos(definition, 'untold.told_at') > 0 THEN RETURN; END IF;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION '2131 blocker review inventory drift' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(definition, anchor, anchor || format($r$
          OR (task.deleted_at IS NULL AND task.status = 'active' AND EXISTS (
            SELECT 1 FROM %I.scheduled_task_event_inbox untold
            WHERE untold.task_id = task.id AND untold.workspace_id = task.workspace_id
              AND untold.attempts > 0 AND untold.told_at IS NULL
              AND ((untold.status = 'held' AND untold.retry_at IS NULL)
                OR (untold.status = 'batched' AND untold.held_reason = 'undecided'))))$r$,
    current_schema()));
END
$review_waiting_events$;

-- The inbox notice of an automation without a chat is one per blocked run.
-- That run can stay the same while what its owner should know changes (first
-- it is tried again, a day later it waits for them), so the notice is
-- rewritten and opened again. Only its own text changing does that.
DO $rewrite_inbox_notice$
DECLARE
  definition text := pg_catalog.pg_get_functiondef(
    'opengeni_private.sync_scheduled_task_blocker_inbox_notice_v1(uuid)'::regprocedure);
  anchor constant text := 'WHERE session_id IS NULL DO NOTHING';
BEGIN
  IF strpos(definition, 'excluded.body') > 0 THEN RETURN; END IF;
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION '2131 blocker inbox notice drift' USING ERRCODE = '55000';
  END IF;
  EXECUTE replace(definition, anchor, $r$WHERE session_id IS NULL DO UPDATE
        SET title = excluded.title, body = excluded.body, status = 'open',
          resolved_at = NULL, snoozed_until = NULL, updated_at = now(),
          content_version = item.content_version + 1
        WHERE (item.title, item.body) IS DISTINCT FROM (excluded.title, excluded.body)$r$);
END
$rewrite_inbox_notice$;

DO $grant_due_list$
DECLARE
  application_role text;
BEGIN
  FOR application_role IN
    SELECT role_value.rolname
    FROM pg_catalog.jsonb_array_elements_text(
      coalesce(nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb
    ) configured(value)
    JOIN pg_catalog.pg_roles role_value ON role_value.rolname = configured.value
    UNION SELECT 'opengeni_app'
      WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opengeni_app')
  LOOP
    EXECUTE pg_catalog.format(
      'GRANT EXECUTE ON FUNCTION opengeni_private.list_due_event_trigger_tasks_v2(integer) TO %I',
      application_role);
  END LOOP;
END
$grant_due_list$;
