import { sql } from "drizzle-orm";
import { SESSION_WAITING_ON_REASON_MAX_LENGTH } from "@opengeni/contracts";
import { rawRows, withRlsContext, type Database } from "./database";

/**
 * What an open approval or question asks of the person, in one plain line,
 * from the pause's own card: the approval's display title (the review card's
 * title, as the inbox and the phone push show it) and where it runs, or the
 * question's first label, else its prompt, as its card titles it. It becomes
 * `waitingOn.reason` while the chat waits
 * on that person, so every surface that already shows who a chat waits on
 * (the chat, the session list, its hover card) also says what for.
 */
export type SessionInputWaitPause =
  | {
      kind: "approval";
      /** The first waiting approval's display, or the newest earlier one for the same call. */
      title: string | null;
      toolName: string | null;
      connector: string | null;
      accountLabel: string | null;
      serverName: string | null;
      count: number;
    }
  | { kind: "question"; prompt: string | null; count: number };

function clean(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/gu, " ").trim();
}

/**
 * A tool name as words, the way the inbox titles an approval with no display
 * title (`opengeni_private.inbox_approval_title_v1`, 1067):
 * "mcp_gmail__batch_modify_messages" → "Modify messages".
 */
export function readableApprovalToolName(name: string | null | undefined): string {
  let words = clean(name);
  if (!words || words === "tool" || /^[a-f0-9]{64}$/u.test(words)) return "A tool call";
  words = words.replace(/^.*__/u, "").replace(/^batch[_-]+(?=[A-Za-z])/iu, "");
  words = words
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_.\-\s]+/gu, " ")
    .trim()
    .toLowerCase();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "A tool call";
}

function bounded(text: string): string {
  if (text.length <= SESSION_WAITING_ON_REASON_MAX_LENGTH) return text;
  return `${text.slice(0, SESSION_WAITING_ON_REASON_MAX_LENGTH - 1).trimEnd()}…`;
}

/** The line for one pause; null when the pause names nothing to show. */
export function sessionInputWaitReason(pause: SessionInputWaitPause | null): string | null {
  if (!pause) return null;
  const more = pause.count > 1 ? ` (+${pause.count - 1} more)` : "";
  if (pause.kind === "question") {
    const prompt = clean(pause.prompt);
    return prompt ? bounded(`${prompt}${more}`) : null;
  }
  const title = clean(pause.title) || readableApprovalToolName(pause.toolName);
  const source =
    [clean(pause.connector), clean(pause.accountLabel)].filter(Boolean).join(" · ") ||
    clean(pause.serverName);
  return bounded(`${title}${source ? ` (${source})` : ""}${more}`);
}

type PauseRecord = {
  turnId: string;
  subjectId: string | null;
  approvalSequence: number | null;
  approvalCount: number | null;
  reviewTitle: string | null;
  approvalTitle: string | null;
  approvalToolName: string | null;
  approvalConnector: string | null;
  approvalAccountLabel: string | null;
  approvalServerName: string | null;
  earlierTitle: string | null;
  earlierConnector: string | null;
  earlierAccountLabel: string | null;
  earlierServerName: string | null;
  questionSequence: number | null;
  questionCount: number | null;
  questionPrompt: string | null;
};

function pauseOf(row: PauseRecord): SessionInputWaitPause | null {
  const approval = row.approvalSequence === null ? null : Number(row.approvalSequence);
  const question = row.questionSequence === null ? null : Number(row.questionSequence);
  if (question !== null && (approval === null || question > approval)) {
    return {
      kind: "question",
      prompt: row.questionPrompt,
      count: Math.max(1, Number(row.questionCount ?? 1)),
    };
  }
  if (approval === null) return null;
  // The card's own title (its review) leads. A later pause of the same turn
  // names its remaining approvals without their display; the call keeps the
  // words its first pause showed.
  const earlier = !clean(row.approvalTitle) && clean(row.earlierTitle);
  return {
    kind: "approval",
    title: clean(row.reviewTitle) || (earlier ? row.earlierTitle : row.approvalTitle),
    toolName: row.approvalToolName,
    connector: earlier ? row.earlierConnector : row.approvalConnector,
    accountLabel: earlier ? row.earlierAccountLabel : row.approvalAccountLabel,
    serverName: earlier ? row.earlierServerName : row.approvalServerName,
    count: Math.max(1, Number(row.approvalCount ?? 1)),
  };
}

/**
 * For each turn waiting in `requires_action`: the person it works for and
 * what its newest pause asks of them. One query in the caller's RLS scope;
 * each turn reads only its own newest approval and question events (and, for
 * a later pause without display, the newest earlier one for the same call)
 * through `session_events_workspace_turn_type_idx`, the first waiting call's
 * review title through `connector_action_requests_identity_uq`, and only the
 * few fields the line needs, never the arguments.
 */
export async function sessionInputWaitFacts(
  db: Database,
  workspaceId: string,
  turnIds: readonly string[],
): Promise<Map<string, { subjectId: string | null; reason: string | null }>> {
  const unique = [...new Set(turnIds)];
  if (unique.length === 0) return new Map();
  const rows = await rawRows<PauseRecord>(
    db,
    sql`
      select turn.id as "turnId", turn.initiating_human_subject_id as "subjectId",
        approval.sequence as "approvalSequence", approval.count as "approvalCount",
        review.title as "reviewTitle",
        approval.title as "approvalTitle", approval.tool_name as "approvalToolName",
        approval.connector as "approvalConnector",
        approval.account_label as "approvalAccountLabel",
        approval.server_name as "approvalServerName",
        earlier.title as "earlierTitle", earlier.connector as "earlierConnector",
        earlier.account_label as "earlierAccountLabel", earlier.server_name as "earlierServerName",
        question.sequence as "questionSequence", question.count as "questionCount",
        question.prompt as "questionPrompt"
      from session_turns turn
      left join lateral (
        select event.sequence, event.payload
        from session_events event
        where event.workspace_id = turn.workspace_id
          and event.turn_id = turn.id
          and event.type = 'session.requiresAction'
          and event.session_id = turn.session_id
          and event.duplicate_of_event_id is null
          and jsonb_typeof(event.payload -> 'approvals') = 'array'
          and jsonb_array_length(event.payload -> 'approvals') > 0
        order by event.sequence desc
        limit 1
      ) pause on true
      left join lateral (
        -- The pause's approvals nobody has decided yet; the first one leads.
        select pause.sequence, waiting.count,
          waiting.first ->> 'id' as approval_id,
          waiting.first #>> '{display,title}' as title,
          coalesce(nullif(btrim(waiting.first #>> '{display,toolName}'), ''),
            nullif(btrim(waiting.first ->> 'name'), ''),
            nullif(btrim(waiting.first ->> 'toolName'), ''),
            nullif(btrim(waiting.first #>> '{rawItem,name}'), ''),
            waiting.first #>> '{raw,name}') as tool_name,
          waiting.first #>> '{display,connector}' as connector,
          waiting.first #>> '{display,accountLabel}' as account_label,
          waiting.first #>> '{display,serverName}' as server_name
        from (
          select count(*) as count,
            (array_agg(item.value order by item.position))[1] as first
          from jsonb_array_elements(pause.payload -> 'approvals')
            with ordinality as item(value, position)
          where not exists (
            select 1 from session_events decision
            where decision.workspace_id = turn.workspace_id
              and decision.turn_id = turn.id
              and decision.type = 'user.approvalDecision'
              and decision.session_id = turn.session_id
              and decision.sequence > pause.sequence
              and decision.payload ->> 'approvalId' = item.value ->> 'id'
          )
        ) waiting
        where waiting.count > 0
      ) approval on true
      left join lateral (
        -- The title the call's approval card shows once its review loads
        -- (a Gmail review words its own title from the arguments).
        select request.review_context ->> 'title' as title
        from connector_action_requests request
        where request.workspace_id = turn.workspace_id
          and request.session_id = turn.session_id
          and request.turn_id = turn.id
          and request.approval_id = approval.approval_id
          and request.review_context ->> 'kind' is distinct from 'gmail'
        limit 1
      ) review on true
      left join lateral (
        select candidate.value #>> '{display,title}' as title,
          candidate.value #>> '{display,connector}' as connector,
          candidate.value #>> '{display,accountLabel}' as account_label,
          candidate.value #>> '{display,serverName}' as server_name
        from session_events event
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(event.payload -> 'approvals') = 'array'
            then event.payload -> 'approvals' else '[]'::jsonb end) candidate
        where nullif(btrim(approval.title), '') is null
          and approval.approval_id is not null
          and event.workspace_id = turn.workspace_id
          and event.turn_id = turn.id
          and event.type = 'session.requiresAction'
          and event.session_id = turn.session_id
          and event.sequence < approval.sequence
          and event.duplicate_of_event_id is null
          and candidate.value ->> 'id' = approval.approval_id
          and nullif(btrim(candidate.value #>> '{display,title}'), '') is not null
        order by event.sequence desc
        limit 1
      ) earlier on true
      left join lateral (
        select event.sequence,
          case when jsonb_typeof(event.payload #> '{request,questions}') = 'array'
            then jsonb_array_length(event.payload #> '{request,questions}') else 1 end as count,
          coalesce(
            nullif(btrim(event.payload #>> '{request,questions,0,label}'), ''),
            event.payload #>> '{request,questions,0,prompt}'
          ) as prompt
        from session_events event
        where event.workspace_id = turn.workspace_id
          and event.turn_id = turn.id
          and event.type = 'session.humanInput.requested'
          and event.session_id = turn.session_id
          and event.duplicate_of_event_id is null
        order by event.sequence desc
        limit 1
      ) question on true
      where turn.workspace_id = ${workspaceId}::uuid
        and turn.id = any(${`{${unique.join(",")}}`}::uuid[])
    `,
  );
  return new Map(
    rows.map((row) => [
      row.turnId,
      { subjectId: row.subjectId ?? null, reason: sessionInputWaitReason(pauseOf(row)) },
    ]),
  );
}

/**
 * The titles a turn's approval cards show, by call id, from the reviews its
 * gate saved for them (a Gmail review words its own title from the
 * arguments, so it has none here). The worker names each approval of a pause
 * with it, so the inbox item and the phone push say what the card says.
 * Reads through `connector_action_requests_identity_uq`.
 */
export async function approvalReviewTitles(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    approvalIds: readonly string[];
  },
): Promise<Map<string, string>> {
  const ids = [...new Set(input.approvalIds)];
  if (ids.length === 0) return new Map();
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  const rows = await withRlsContext(db, scope, async (scoped) =>
    rawRows<{ approvalId: string; title: string }>(
      scoped,
      sql`
      select request.approval_id as "approvalId",
        btrim(request.review_context ->> 'title') as title
      from connector_action_requests request
      where request.account_id = ${input.accountId}::uuid
        and request.workspace_id = ${input.workspaceId}::uuid
        and request.session_id = ${input.sessionId}::uuid
        and request.turn_id = ${input.turnId}::uuid
        and request.approval_id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )})
        and request.review_context ->> 'kind' is distinct from 'gmail'
        and nullif(btrim(request.review_context ->> 'title'), '') is not null
    `,
    ),
  );
  return new Map(rows.map((row) => [row.approvalId, row.title]));
}
