-- deployment-mode: rolling
-- Resume asks `list_continuable_sessions` which chats have work to go on with,
-- while it holds the workspace's control lock, so every Send, Steer, claim and
-- settlement in the workspace waits for the answer. The function read every
-- chat of the workspace, walked the whole tree down from its roots, and then
-- looked for work chat by chat. Its joins between intermediate results had no
-- statistics, so PostgreSQL could also compare every chat with every other: in
-- a workspace with 16,000 chats that took minutes.
--
-- It now starts from the open work, which is little however many chats there
-- are: unsettled interruptions, current and queued turns, capacity waits,
-- active goals, pending updates and requested compactions, each through its
-- own index. For those chats only, it walks up to the root to see whether a
-- pause applies. The answer is the same, in the same order.
--
-- CREATE OR REPLACE keeps the owner, ACL and signature.
SET LOCAL lock_timeout = '5s';

DO $continuable_sessions$
DECLARE
  data_schema constant text := pg_catalog.quote_ident(current_schema());
BEGIN
  EXECUTE pg_catalog.replace($definition$
CREATE OR REPLACE FUNCTION opengeni_private.list_continuable_sessions(p_workspace_id uuid, p_root_session_id uuid)
 RETURNS TABLE(account_id uuid, workspace_id uuid, session_id uuid, temporal_workflow_id text, reasons text[])
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $body$
      -- One row per chat and kind of open work; `place` orders the reasons.
      WITH RECURSIVE open_work(session_id, place, reason) AS (
        SELECT interruption.session_id, 1, 'interruption_settlement'::text
        FROM {{schema}}.session_attempt_interruptions interruption
        WHERE interruption.workspace_id = p_workspace_id
          AND interruption.state IN ('pending', 'delivered', 'acknowledged')
        UNION
        SELECT turn.session_id, 2, 'queued_human'
        FROM {{schema}}.session_turns turn
        WHERE turn.workspace_id = p_workspace_id
          AND turn.status = 'queued'
          AND turn.source IN ('user', 'api')
        UNION
        SELECT turn.session_id, 3, 'recovering_turn'
        FROM {{schema}}.session_turns turn
        JOIN {{schema}}.sessions session
          ON session.workspace_id = turn.workspace_id
         AND session.id = turn.session_id
         AND session.active_turn_id = turn.id
        WHERE turn.workspace_id = p_workspace_id
          AND turn.status = 'recovering'
        UNION
        SELECT waiter.session_id, 4, 'capacity_wait'
        FROM {{schema}}.subscription_capacity_waiters waiter
        WHERE waiter.workspace_id = p_workspace_id
        UNION
        SELECT turn.session_id, 4, 'capacity_wait'
        FROM {{schema}}.session_turns turn
        JOIN {{schema}}.sessions session
          ON session.workspace_id = turn.workspace_id
         AND session.id = turn.session_id
         AND session.active_turn_id = turn.id
        WHERE turn.workspace_id = p_workspace_id
          AND turn.status = 'waiting_capacity'
        UNION
        SELECT turn.session_id, 5, 'decided_approval'
        FROM {{schema}}.session_turns turn
        JOIN {{schema}}.sessions session
          ON session.workspace_id = turn.workspace_id
         AND session.id = turn.session_id
         AND session.active_turn_id = turn.id
        JOIN {{schema}}.session_events trigger_event
          ON trigger_event.workspace_id = turn.workspace_id
         AND trigger_event.id = turn.trigger_event_id
        WHERE turn.workspace_id = p_workspace_id
          AND turn.status = 'requires_action'
          AND EXISTS (
            SELECT 1 FROM {{schema}}.session_events decision
            WHERE decision.workspace_id = turn.workspace_id
              AND decision.session_id = turn.session_id
              AND decision.sequence > trigger_event.sequence
              AND decision.type = 'user.approvalDecision'
          )
        UNION
        SELECT goal.session_id, 6, 'active_goal'
        FROM {{schema}}.session_goals goal
        WHERE goal.workspace_id = p_workspace_id
          AND goal.status = 'active'
        UNION
        SELECT update_row.session_id, 7, 'pending_internal_updates'
        FROM {{schema}}.session_system_updates update_row
        WHERE update_row.workspace_id = p_workspace_id
          AND update_row.state = 'pending'
        UNION
        SELECT session.id, 8, 'compaction_requested'
        FROM {{schema}}.sessions session
        WHERE session.workspace_id = p_workspace_id
          AND session.compact_requested
      ), branch AS (
        -- From each of these chats up to its root. A pause and a run override
        -- on any chat above it count, and the newest of the two decides.
        SELECT session.id AS session_id, session.parent_session_id,
               session.direct_pause_revision AS max_pause_revision,
               session.subtree_run_override_revision AS max_override_revision,
               p_root_session_id IS NULL OR session.id = p_root_session_id AS in_scope,
               0::integer AS depth
        FROM (SELECT DISTINCT open_work.session_id FROM open_work) candidate
        JOIN {{schema}}.sessions session
          ON session.workspace_id = p_workspace_id AND session.id = candidate.session_id
        UNION ALL
        SELECT child.session_id, parent.parent_session_id,
               greatest(child.max_pause_revision, parent.direct_pause_revision),
               greatest(child.max_override_revision, parent.subtree_run_override_revision),
               child.in_scope OR parent.id = p_root_session_id,
               child.depth + 1
        FROM branch child
        JOIN {{schema}}.sessions parent
          ON parent.workspace_id = p_workspace_id AND parent.id = child.parent_session_id
        WHERE child.depth < 10000
      ), control_state AS (
        SELECT branch.session_id,
               greatest(control.workspace_pause_revision, branch.max_pause_revision) IS NOT NULL
                 AND (
                   branch.max_override_revision IS NULL
                   OR greatest(control.workspace_pause_revision, branch.max_pause_revision)
                        >= branch.max_override_revision
                 ) AS blocked
        FROM branch
        JOIN {{schema}}.workspace_inference_controls control
          ON control.workspace_id = p_workspace_id
        WHERE branch.parent_session_id IS NULL AND branch.in_scope
      )
      SELECT session.account_id, session.workspace_id, session.id,
             coalesce(session.temporal_workflow_id, 'session-' || session.id::text),
             open_reasons.reasons
      FROM (
        SELECT open_work.session_id,
               array_agg(open_work.reason ORDER BY open_work.place) AS reasons
        FROM open_work
        JOIN control_state ON control_state.session_id = open_work.session_id
        WHERE open_work.place = 1 OR NOT control_state.blocked
        GROUP BY open_work.session_id
      ) open_reasons
      JOIN {{schema}}.sessions session
        ON session.workspace_id = p_workspace_id AND session.id = open_reasons.session_id
      ORDER BY session.workspace_id, session.id
$body$
$definition$, '{{schema}}', data_schema);
END;
$continuable_sessions$;
