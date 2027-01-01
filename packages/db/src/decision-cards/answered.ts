import {
  DECISION_CARD_SETTLED_HOURS,
  type AnsweredDecisionCardRequest,
  type HumanInputQuestion,
  type HumanInputResponse,
  type SessionAvatar,
  type ToolReviewEditedFields,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import { readableApprovalToolName } from "../session-input-wait-reason";
import { personsDeclineWordsByEvent } from "../sessions/approval-decisions";
import {
  type ApprovalAbout,
  approvalAboutColumns,
  approvalTitle,
  approvedAbout,
} from "./approval-titles";

// Questions and approvals the person answered themselves, in the stack or in the
// chat, for the stack's own "Earlier". The answer is read where it is kept; an
// approval counts only where the chat records who decided it, which is for the
// actions of connected apps.

/** The newest this many of a workspace; "Earlier" is for looking back a little. */
const ANSWERED_MAX = 50;

/** What the person answered lately in these workspaces, newest first. */
export async function listAnsweredStackRequests(
  db: Database,
  subjectId: string,
  workspaceIds: ReadonlySet<string>,
): Promise<AnsweredDecisionCardRequest[]> {
  const found: AnsweredDecisionCardRequest[] = [];
  for (const workspaceId of workspaceIds) {
    found.push(...(await readAnswered(db, subjectId, workspaceId)));
  }
  return found.sort((a, b) => b.answeredAt.localeCompare(a.answeredAt));
}

type Chat = {
  sessionId: string;
  sessionTitle: string | null;
  sessionAvatar: SessionAvatar | null;
  agentId: string | null;
  sourceKey: string;
  createdAt: Date | string;
  answeredAt: Date | string;
};

async function readAnswered(
  db: Database,
  subjectId: string,
  workspaceId: string,
): Promise<AnsweredDecisionCardRequest[]> {
  const lately = sql`now() - make_interval(hours => ${DECISION_CARD_SETTLED_HOURS})`;
  const chat = sql`chat.id as "sessionId", chat.title as "sessionTitle",
    chat.avatar as "sessionAvatar", chat.agent_id as "agentId"`;
  const open = sql`chat.archived_at is null and chat.content_archive_state is null`;
  const found = await withWorkspaceSubjectRls(db, workspaceId, subjectId, async (tx) => {
    const questions = await rawRows<
      Chat & { questions: HumanInputQuestion[]; response: HumanInputResponse }
    >(
      tx,
      sql`select ${chat}, asked.id as "sourceKey", asked.questions, asked.response,
            asked.created_at as "createdAt", asked.responded_at as "answeredAt"
          from session_human_input_requests asked
          join sessions chat on chat.workspace_id = asked.workspace_id and chat.id = asked.session_id
          where asked.workspace_id = ${workspaceId}::uuid and asked.responded_by = ${subjectId}
            and asked.responded_at > ${lately} and asked.status in ('answered', 'skipped')
            and asked.response is not null and ${open}
          order by asked.responded_at desc
          limit ${ANSWERED_MAX}`,
    );
    const approvals = await rawRows<
      Chat &
        ApprovalAbout & {
          decision: "approve" | "reject";
          edits: Pick<ToolReviewEditedFields, "to" | "subject"> | null;
          decisionEventId: string | null;
          title: string | null;
          toolName: string;
        }
    >(
      tx,
      sql`select ${chat}, action.approval_id as "sourceKey", action.decision,
            case when action.approved_edits is not null
              then action.approved_edits - 'body' end as edits,
            ${approvalAboutColumns}, asked.title,
            action.decision_event_id as "decisionEventId",
            action.tool_name as "toolName", action.created_at as "createdAt",
            action.decided_at as "answeredAt"
          from connector_action_requests action
          join sessions chat on chat.workspace_id = action.workspace_id and chat.id = action.session_id
          left join lateral (
            -- Only the first pause for a call says what it is.
            select approval.value #>> '{display,title}' as title
            from session_events event
            cross join lateral jsonb_array_elements(
              case when jsonb_typeof(event.payload -> 'approvals') = 'array'
                then event.payload -> 'approvals' else '[]'::jsonb end) approval
            where event.workspace_id = action.workspace_id and event.turn_id = action.turn_id
              and event.type in ('session.requiresAction', 'session.approval.waiting') and event.session_id = action.session_id
              and approval.value ->> 'id' = action.approval_id
              and approval.value #>> '{display,title}' is not null
            order by event.sequence
            limit 1
          ) asked on true
          where action.workspace_id = ${workspaceId}::uuid
            and action.decision_by_subject_id = ${subjectId} and action.decision is not null
            and action.decided_at > ${lately} and action.status <> 'pending' and ${open}
          order by action.decided_at desc
          limit ${ANSWERED_MAX}`,
    );
    const declined = await personsDeclineWordsByEvent(
      tx,
      workspaceId,
      approvals.map((row) => (row.decision === "reject" ? row.decisionEventId : null)),
    );
    return { approvals, declined, questions };
  });
  const at = (row: Chat) => ({
    workspaceId,
    sessionId: row.sessionId,
    sessionTitle: row.sessionTitle,
    sessionAvatar: row.sessionAvatar,
    agentId: row.agentId,
    sourceKey: row.sourceKey,
    createdAt: new Date(row.createdAt).toISOString(),
    answeredAt: new Date(row.answeredAt).toISOString(),
  });
  return [
    ...found.questions.map((row) => ({
      ...at(row),
      kind: "question" as const,
      title: row.questions[0]?.prompt ?? "",
      answer: {
        // Only what the answer is put in words with.
        questions: row.questions.map(({ id, kind, options, required, validation }) => ({
          id,
          kind,
          required,
          validation: validation ?? null,
          options: options.map((option) => ({ id: option.id, label: option.label })),
        })),
        response: row.response,
      },
    })),
    ...found.approvals.map((row) => {
      const words = row.decisionEventId ? found.declined.get(row.decisionEventId) : undefined;
      return {
        ...at(row),
        kind: "approval" as const,
        title: approvalTitle(
          row.title?.trim() || readableApprovalToolName(row.toolName),
          approvedAbout(row, row.edits),
        ),
        answer: {
          decision: row.decision,
          ...(row.edits ? { edited: true as const } : {}),
          ...(words ? { words } : {}),
        },
      };
    }),
  ];
}
