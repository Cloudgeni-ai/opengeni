import type { ToolReviewEditedFields } from "@opengeni/contracts";
import { firstMessageLine } from "@opengeni/contracts/tool-review-presentation";
import { splitEmailRecipients, toolReviewPartsText } from "@opengeni/contracts/tool-review-text";
import { sql } from "drizzle-orm";
import { readableMailboxes } from "../connections/readable-email-names";
import { type Database, rawRows } from "../database";
import { anyOf } from "../sql-arrays";

// What an approval says in the person's own stack: "Send email to Kari Berg:
// Offer for the garage" where the action's name alone says "Send email", the
// same for every email that waits. Built from what its review shows.

/** What a line has room for; the whole of it stands in the review. */
const NAME_MAX = 60;
const SUBJECT_MAX = 100;
/** Enough of a stored line to read the first name and count the rest. */
const RECIPIENTS_READ = 32_768;
const SUBJECT_READ = 1_024;
const MESSAGE_MAX = 100;
/** A call this large is not read for a line in the list. */
const CALL_READ = 65_536;

/** Whom an approved action reaches and what it is about, as its review has it. */
export type ApprovalAbout = {
  /** The email's recipients, as an address line. */
  to: string | null;
  subject: string | null;
  eventTitle: string | null;
};

/** What a waiting approval is about, and the call itself where it may start a chat. */
export type WaitingApprovalAbout = ApprovalAbout & { appAction: string | null };

/** Breaks, and the marks that would turn the rest of the line around. */
const NOT_ON_ONE_LINE = /[\s\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069]+/gu;

function oneLine(text: string, max: number): string {
  const line = text.replace(NOT_ON_ONE_LINE, " ").trim();
  const characters = [...line];
  if (characters.length <= max) return line;
  return `${characters
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
}

/** Whom one recipient is: by name, or by address where the name would pass for another address. */
function recipientName(written: string): string {
  const open = written.lastIndexOf("<");
  const address = open < 0 ? written : written.slice(open + 1).replace(/>.*$/su, "");
  const name = (open < 0 ? "" : written.slice(0, open))
    .trim()
    .replace(/^"(.*)"$/su, "$1")
    .replace(/\\(.)/gsu, "$1");
  return oneLine(name && !name.includes("@") ? name : address, NAME_MAX);
}

function recipients(line: string): string {
  const [first, ...others] = splitEmailRecipients(readableMailboxes(line));
  const name = first ? recipientName(first) : "";
  if (!name || others.length === 0) return name;
  return `${name} and ${others.length} ${others.length === 1 ? "other" : "others"}`;
}

/** The action's name with whom it reaches and what it is about, where its review says so. */
export function approvalTitle(name: string, about: ApprovalAbout | undefined): string {
  if (!about) return name;
  const to = recipients(about.to ?? "");
  const subject = oneLine(about.subject || about.eventTitle || "", SUBJECT_MAX);
  // "Reply to a message" has said "to" already.
  const reaches = to && !/\bto\b/iu.test(name) ? `${name} to ${to}` : name;
  return subject ? `${reaches}: ${subject}` : reaches;
}

/** Under that title: how the agent's first message to a new chat starts, where it asks for one. */
export const approvalBody = (body: string, about: WaitingApprovalAbout | undefined): string =>
  firstMessageLine(about?.appAction, MESSAGE_MAX) || body;

/** What the person approved: their own version of the email where they changed it. */
export function approvedAbout(
  about: ApprovalAbout,
  edits: Pick<ToolReviewEditedFields, "to" | "subject"> | null,
): ApprovalAbout {
  return {
    ...about,
    ...(edits?.to ? { to: edits.to.join(", ") } : {}),
    ...(edits?.subject ? { subject: toolReviewPartsText(edits.subject) } : {}),
  };
}

/** The columns `ApprovalAbout` is read from, of a `connector_action_requests` row named `action`. */
export const approvalAboutColumns = sql`
  left(action.review_context #>> '{email,to}', ${RECIPIENTS_READ}::int) as "to",
  left(action.review_context #>> '{email,subject}', ${SUBJECT_READ}::int) as subject,
  left(action.review_context #>> '{event,title}', ${SUBJECT_READ}::int) as "eventTitle"`;

/** Where one approval is kept, as a key. */
export const approvalKey = (sessionId: string, approvalId: string): string =>
  `${sessionId}\n${approvalId}`;

/** What these waiting approvals are about, by `approvalKey`. */
export async function readApprovalsAboutTx(
  tx: Database,
  workspaceId: string,
  approvals: ReadonlyArray<{ sessionId: string; approvalId: string }>,
): Promise<ReadonlyMap<string, WaitingApprovalAbout>> {
  if (approvals.length === 0) return new Map();
  const rows = await rawRows<WaitingApprovalAbout & { sessionId: string; approvalId: string }>(
    tx,
    sql`select distinct on (action.session_id, action.approval_id)
          action.session_id as "sessionId", action.approval_id as "approvalId",
          ${approvalAboutColumns},
          case when action.server_id = 'opengeni' and action.tool_name = 'admin_action_call'
            and octet_length(action.review_arguments) <= ${CALL_READ}::int
            then action.review_arguments end as "appAction"
        from connector_action_requests action
        where action.workspace_id = ${workspaceId}::uuid and action.status = 'pending'
          and ${anyOf(
            sql`action.session_id`,
            approvals.map((each) => each.sessionId),
            "uuid",
          )}
          and ${anyOf(
            sql`action.approval_id`,
            approvals.map((each) => each.approvalId),
            "text",
          )}
        order by action.session_id, action.approval_id, action.created_at desc`,
  );
  return new Map(rows.map((row) => [approvalKey(row.sessionId, row.approvalId), row]));
}
