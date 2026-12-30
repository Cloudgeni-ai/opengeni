import {
  mcpElicitationKind,
  type McpElicitationApprovalRequest,
  type McpElicitationKind,
  type ToolActionReview,
} from "@opengeni/contracts";
import type { SlackMessageBlock } from "./slack-bot/messages";

/**
 * An MCP server's question, as plain text from the approval event itself so a
 * replayed post has the same bytes. Slack answers a plain confirmation when it
 * is short enough to show whole. Anything to fill in is answered in the
 * session, because a Slack form needs a modal opened within three seconds of
 * the click and decisions here go through the durable action queue.
 */
export function slackServerQuestion(question: McpElicitationApprovalRequest): {
  block: SlackMessageBlock;
  kind: McpElicitationKind;
  answerableInSlack: boolean;
} {
  const text = [
    `${question.server} asks:`,
    ...question.requests.map((request) => request.message.trim()).filter(Boolean),
  ].join("\n");
  const fits = text.length <= 2800;
  const kind = mcpElicitationKind(question);
  return {
    block: {
      type: "section",
      text: { type: "plain_text", text: fits ? text : `${text.slice(0, 2799)}…` },
    },
    kind,
    answerableInSlack: fits && kind === "confirm",
  };
}

/** Shared review facts, projected only into a proven private bot conversation. */
export function slackToolReviewCanDecide(review: ToolActionReview): boolean {
  // Delivery retries belong to the original review event. Its content must not
  // change when a later decision changes status, revision or availableActions.
  // Access the account lacks is asked for in the chat, before approving.
  return (
    review.detailsAvailable &&
    !review.accessNeeded &&
    reviewLines(review).every((line) => line.length <= 2800) &&
    JSON.stringify({
      title: review.title,
      account: review.accountLabel,
      consequence: review.consequence,
      effects: review.effects,
      samples: review.samples,
      fields: review.fields,
      moreFields: review.moreFields,
      reason: review.reason,
    }).length <= 6000
  );
}

export function slackToolReviewBlocks(
  review: ToolActionReview,
  privateAudience: boolean,
): SlackMessageBlock[] {
  if (!privateAudience || !slackToolReviewCanDecide(review))
    return [
      {
        type: "section",
        text: {
          type: "plain_text",
          text: "An action needs review. Open the task to review its private details.",
        },
      },
    ];
  const lines = reviewLines(review);
  const blocks: SlackMessageBlock[] = [];
  let text = "";
  for (const line of lines) {
    if (text && text.length + line.length + 1 > 2800) {
      blocks.push({ type: "section", text: { type: "plain_text", text } });
      text = "";
    }
    text += `${text ? "\n" : ""}${line}`;
  }
  if (text) blocks.push({ type: "section", text: { type: "plain_text", text } });
  return blocks;
}

// Rows about what the server found, or what an update changes, that say only how
// much ("3 guests", "+6 −2 lines") or which fields, never the content itself.
const COUNT_ONLY_FACT =
  /^(?:Changed|(?:At least )?[\d,]+ (?:guests?|person|people)|[+−][\d,]+(?: −[\d,]+)? (?:items?|lines?)|[\d,]+ more changes? in Details)$/u;
// Text cut at its end, on either side of a change ("Old… → New…"), or the rest
// of a list of addresses given as a number. No fact is cut below 78 characters,
// so a short one ending in "…" was written that way.
const CUT_FACT = /^.{78,}…(?: → |$)|^(?:Added|Removed) [\d,]+ more$/m;
// What the agent sent, on one line, with a long value cut ("Prompt: … · Name: …")
// or the whole line cut, which leaves at least 159 characters.
const CUT_SENT_LINE =
  /(?:^Sent by the agent: | · )(?:(?! · ).){40,}…(?: · |$)|^Sent by the agent: .{159,}…$/;
const EMAIL_PARTS_LEFT_OUT =
  /^(?:This (?:email|message) has pictures or parts that only some|Same words, but pictures, styling or hidden parts)/u;
const FIELD_NAMES_ONLY = new Set(["Sets", "Also sets"]);
// The start of a key is all anyone is shown of it, in Details too.
const KEY_START = "Starts with";

// "Labels: 0 items" is all there is.
const EMPTY_VALUE = /^0 (?:items|fields)$/u;

/** Whether Details holds something this card gives only as a count, cut short or left out. */
export function slackToolReviewShortened(review: ToolActionReview): boolean {
  const samples = review.samples?.length ?? 0;
  return (
    review.moreFields > 0 ||
    (samples > 0 && (review.selectionCount ?? 0) > samples) ||
    // Its line says "Its ID is in Details". A long subject is cut there as well.
    Boolean(review.samples?.some((sample) => sample.unread)) ||
    CUT_SENT_LINE.test(review.consequence ?? "") ||
    review.fields.some(
      (field) =>
        (field.truncated && !EMPTY_VALUE.test(field.preview)) ||
        EMAIL_PARTS_LEFT_OUT.test(field.preview) ||
        (field.path.startsWith("/$target/") &&
          (COUNT_ONLY_FACT.test(field.preview) ||
            FIELD_NAMES_ONLY.has(field.label) ||
            (field.label !== KEY_START && CUT_FACT.test(field.preview)))),
    )
  );
}

/** Line breaks, other controls and invisible format characters (joiners kept) read as one space. */
function oneLine(text: string): string {
  return text.replace(/(?![\u200c\u200d])\p{Cf}/gu, "").replace(/[\s\p{Cc}\u2028\u2029]+/gu, " ");
}

function reviewLines(review: ToolActionReview): string[] {
  const fieldLine = (field: ToolActionReview["fields"][number]) =>
    `${field.label}: ${field.preview}`;
  // What the server found about the target comes right under the question,
  // before anything the agent sent. An event's own rows say it in their order.
  const event = review.fields.some((field) => field.path.startsWith("/$event/"));
  const found = (field: ToolActionReview["fields"][number]) =>
    !event && field.path.startsWith("/$target/");
  return (
    [
      review.title,
      ...review.fields.filter(found).map(fieldLine),
      review.accountLabel,
      review.consequence,
      ...review.effects,
      ...(review.samples ?? []).map((sample) =>
        [sample.title, sample.subtitle].filter(Boolean).join(" — "),
      ),
      ...review.fields.filter((field) => !found(field)).map(fieldLine),
      review.moreFields ? `${review.moreFields} more fields in full details.` : null,
      review.reason,
    ]
      .filter((line): line is string => Boolean(line))
      // One line each, so no value or name can add a line that reads as another.
      .map(oneLine)
  );
}
