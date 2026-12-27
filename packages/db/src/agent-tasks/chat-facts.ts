// What the chats' own records say about whether a chat goes on with its tasks.
// Nothing here is stored a second time. Read without a viewer: a chat that a
// person can't see still stops or goes on.
import { type SQL, sql } from "drizzle-orm";
import {
  CAPACITY_WAIT_NOTICE_KEY,
  CAPACITY_WAIT_PARENT_NOTICE_KEY,
} from "../capacity-wait-attention";
import { CODEX_CAPACITY_RECOVERY_KEY } from "../codex-capacity-recovery";
import { SESSION_ANCESTRY_LIMIT } from "../session-control/types";
import { sessionInputWaitDecidingTurnSql } from "../sessions/input-wait-state";
import type { AgentTaskChatFacts } from "./facts";

/** A goal the engine paused because the work may not be paid for, or its model used. */
const REFUSED_GOAL = sql`(
  'limits', 'credits', 'budget', 'usage_limit', 'usage_policy', 'allowance',
  'session_usage_limit', 'model_unavailable', 'model_policy')`;

/**
 * Event `e` says that its turn ended at a limit, without an answer. Only an
 * answer makes this event large, so a large one is never read.
 */
const AT_LIMIT = sql`(e.type = 'turn.completed'
  and case when pg_column_size(e.payload) < 2000 then e.payload ? 'segmentLimit' end)`;

/** What the event that closed turn `last` says of its end. */
const lastEvent = (where: SQL) => sql`exists (
  select 1 from session_events e
  where e.workspace_id = s.workspace_id and e.turn_id = last.id and ${where})`;

/**
 * The pause that holds chat `s`: its own, or one of a chat above it that no later
 * start of a chat below that one overrides (as in session-control/effective-control.ts).
 * A paused workspace isn't a stop, since everything in it resumes together.
 */
const pause = sql`case
  when s.direct_control_state = 'paused' then s.id || '.' || s.direct_pause_revision
  when s.parent_session_id is not null then (
    with recursive up (id, parent, state, pause, started, depth) as (
      select s.id, s.parent_session_id, 'active', null::bigint, s.subtree_run_override_revision, 0
      union all
      select a.id, a.parent_session_id, a.direct_control_state, a.direct_pause_revision,
        greatest(up.started, a.subtree_run_override_revision), up.depth + 1
      from up join sessions a on a.workspace_id = s.workspace_id and a.id = up.parent
      where up.depth < ${SESSION_ANCESTRY_LIMIT}
    )
    select up.id || '.' || up.pause from up
    where up.state = 'paused'
      and not exists (select 1 from up below where below.depth < up.depth and below.started > up.pause)
    order by up.depth limit 1)
  end`;

/** Turn `t` ends the wait of chat `s`, by the engine's own rule: a person's message doesn't. */
const decidesWait = sessionInputWaitDecidingTurnSql(
  {
    id: sql`t.id`,
    source: sql`t.source`,
    workspaceId: sql`t.workspace_id`,
    sessionId: sql`t.session_id`,
    finishedAt: sql`t.finished_at`,
    metadata: sql`t.metadata`,
  },
  sql`s.input_wait_turn_id`,
);

/** The turn in which chat `s` chose to wait, while it still does. */
const wait = (over: string | null) => sql`case when s.input_wait_turn_id is not null
  ${over === null ? sql`` : sql`and s.id <> ${over}`}
  and not exists (select 1 from session_turns t
    where t.workspace_id = s.workspace_id and t.id = s.active_turn_id and ${decidesWait})
  and s.input_wait_turn_id = (select t.id from session_turns t
    where t.workspace_id = s.workspace_id and t.session_id = s.id and t.finished_at is not null
      and ${decidesWait}
    order by t.finished_at desc, t.position desc, t.created_at desc limit 1)
  then s.input_wait_turn_id end`;

/** A person hasn't answered this chat yet. */
const WAITING_CARD = sql`(card.workspace_id = s.workspace_id and card.session_id = s.id
  and card.state = 'waiting' and card.kind = 'decision')`;
/** Chat `s` waits for a person to answer a decision card. */
export const asksPerson = sql`exists (select 1 from decision_cards card where ${WAITING_CARD})`;

const chats = (waitOver: string | null) => sql`(
  select s.workspace_id, s.id, stop.stopped, s.active_turn_id as turn_id,
    array(
      select wait.turn where wait.turn is not null
      union all
      select card.posted_turn_id from decision_cards card
        where ${WAITING_CARD} and card.posted_turn_id is not null) as wait_turn_ids,
    case when stop.stopped is null and s.status = 'idle' and s.active_turn_id is null
        and wait.turn is null and s.awaiting_connection_since is null
        and (goal.status = 'paused'
          or last.status = 'cancelled' and goal.status is distinct from 'active'
          or goal.status = 'active' and (
          goal.continuation_suppressed_turn_id = last.id
          or last.status = 'failed' and ${lastEvent(sql`e.type = 'turn.failed'
            and e.payload ->> 'code' = 'context_compaction_failed'`)}))
        and not ${asksPerson}
      then case
        -- A person stopped it. That stays so if they clear the goal it paused.
        when last.status = 'cancelled' and goal.status is distinct from 'active' then 'stop:' || last.id
        when goal.status = 'paused' then concat_ws('.', 'goal:' || goal.version, last.id)
        else 'held:' || last.id end
      end as gave_up
  from sessions s
  left join session_goals goal on goal.workspace_id = s.workspace_id and goal.session_id = s.id
  left join lateral (
    select t.workspace_id, t.id, t.status, t.finished_at from session_turns t
    where t.workspace_id = s.workspace_id and t.session_id = s.id and t.finished_at is not null
    order by t.finished_at desc, t.position desc, t.created_at desc limit 1) last on true
  cross join lateral (select ${pause} as pause offset 0) held
  cross join lateral (select ${wait(waitOver)} as turn offset 0) wait
  cross join lateral (select case
    when s.status = 'cancelled' then 'cancelled'
    when s.archived_at is not null then 'archived:' || extract(epoch from s.archived_at)
    when s.content_archive_state is not null or s.imported_archive_import_id is not null then 'archived'
    when held.pause is not null then 'paused:' || held.pause
    when s.admission_block is not null then 'blocked:' || (s.admission_block ->> 'attemptId')
    when s.status = 'failed' then concat('failed:', last.id)
    when s.status = 'waiting_capacity' then (
      -- The notice keeps its key while the same shortage is checked again. At the top it is
      -- also the same for the turn's next shortage, but the generation rises in between.
      -- With an API key each check raises it, so there it says nothing.
      select 'capacity:' || coalesce(t.metadata -> ${CAPACITY_WAIT_PARENT_NOTICE_KEY}::text ->> 'key',
        t.metadata -> ${CAPACITY_WAIT_NOTICE_KEY}::text ->> 'key'
          || case when t.metadata -> ${CODEX_CAPACITY_RECOVERY_KEY}::text ->> 'apiKeyRecheck' = 'true'
            then '' else '.' || t.execution_generation end) from session_turns t
      where t.workspace_id = s.workspace_id and t.id = s.active_turn_id)
    when s.status = 'idle' and goal.status is distinct from 'active' then case
      -- A turn that worked since shows that the limit is gone, though its goal is still paused.
      when goal.status = 'paused' and goal.paused_reason in ${REFUSED_GOAL}
        and (last.status = 'completed' and last.finished_at > goal.updated_at) is not true
        then 'limit:' || goal.version
      -- Only a message starts it again, and that turn may fail the same way.
      when last.status = 'failed' and wait.turn is null and s.awaiting_connection_since is null
        and not ${asksPerson} then 'failed:' || last.id
      when last.status = 'completed'
        and ${lastEvent(sql`${AT_LIMIT} and e.payload ->> 'segmentLimit' <> 'max_turns'`)}
        then 'limit:' || last.id end
    end as stopped offset 0) stop)`;

const turns = sql`(
  select t.workspace_id, t.id, case
    when t.status in ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity') then null
    when t.status <> 'completed' then 'cut_off'
    else (
      select case when bool_or(${AT_LIMIT}) then 'cut_off'
        when bool_or(e.type = 'session.wait.started') or exists (
          select 1 from decision_cards card
          where card.workspace_id = t.workspace_id and card.session_id = t.session_id
            and card.posted_turn_id = t.id and card.kind = 'decision') then 'waited'
        else 'done' end
      from session_events e
      where e.workspace_id = t.workspace_id and e.turn_id = t.id
        and e.type in ('turn.completed', 'session.wait.started'))
    end as ended
  from session_turns t)`;

/** The facts as the chats keep them, for every query of agent tasks. */
export const AGENT_TASK_CHAT_FACTS: AgentTaskChatFacts = { chats: chats(null), turns };

/** The same when a turn is about to start in this chat that ends the wait it chose. */
export const agentTaskChatFactsAsWaitEnds = (chatId: string): AgentTaskChatFacts => ({
  chats: chats(chatId),
  turns,
});
