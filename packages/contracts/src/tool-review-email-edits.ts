import type { ToolReviewContext } from "./tool-action-review";
import { decodeReviewArguments, emailMessageText } from "./tool-review-presentation";
import { tokenizeSecretText } from "./secret-references";
import type {
  ToolReviewEditable,
  ToolReviewEditedFields,
  ToolReviewTextPart,
} from "./tool-review-edits";
import {
  emailRecipient,
  splitEmailRecipients,
  TOOL_REVIEW_EDIT_TEXT_MAX,
  TOOL_REVIEW_SUBJECT_MAX,
  toolReviewPartsText,
} from "./tool-review-text";

type ReviewEmail = NonNullable<ToolReviewContext["email"]>;

/** The Gmail tools whose email a person can edit, and whether running one sends it. */
const EDITABLE_EMAIL_TOOLS: Readonly<Record<string, { sends: boolean }>> = {
  send_message: { sends: true },
  send_draft: { sends: true },
  create_draft: { sends: false },
  update_draft: { sends: false },
};

export const editableEmailToolSends = (toolName: string): boolean =>
  Object.hasOwn(EDITABLE_EMAIL_TOOLS, toolName) && EDITABLE_EMAIL_TOOLS[toolName]!.sends;

const lines = (text: string) => text.replace(/\r\n?/gu, "\n");
const literal = (text: string): ToolReviewTextPart[] => (text ? [{ text }] : []);

/** A saved argument's text: what the agent escaped is text, what it referred to stays a reference. */
export function toolReviewTextParts(text: string): ToolReviewTextPart[] {
  return tokenizeSecretText(text).map((token) =>
    token.type === "text"
      ? { text: token.value }
      : { reference: token.type === "reference" ? token.reference.raw : token.raw },
  );
}

/**
 * What the person may edit in an email that waits for approval, or undefined
 * when it can only go out as it is: a tool that writes no email, a complete
 * message in its raw form, or one too large or unusual to give back whole.
 *
 * The values are the ones the card shows, read from the prepared email. Only
 * the text the call itself carries can hold a reference: words in a saved
 * draft that look like one were never looked up, and never will be.
 */
export function editableReviewEmail(
  toolName: string,
  argumentsValue: unknown,
  context: ToolReviewContext | undefined,
): ToolReviewEditable | undefined {
  const email = context?.email;
  const args = decodeReviewArguments(argumentsValue);
  if (context?.kind !== "gmail" || !email || !args) return undefined;
  if (!Object.hasOwn(EDITABLE_EMAIL_TOOLS, toolName)) return undefined;
  if (args.raw !== undefined || args.rawFile !== undefined) return undefined;
  const recipients = (line: string): string[] | undefined => {
    const entries = splitEmailRecipients(line).map(emailRecipient);
    return entries.length <= 100 && entries.every((entry) => entry !== null && entry.length <= 320)
      ? (entries as string[])
      : undefined;
  };
  const to = recipients(email.to);
  const cc = recipients(email.cc);
  const bcc = recipients(email.bcc);
  if (!to || !cc || !bcc) return undefined;
  const text = (shown: string, argument: unknown): ToolReviewTextPart[] =>
    toolName !== "send_draft" && typeof argument === "string" && argument !== ""
      ? toolReviewTextParts(lines(argument))
      : literal(lines(shown));
  const formatted = email.htmlBody.trim() !== "";
  const body = email.textBody.trim()
    ? text(email.textBody, args.body)
    : formatted
      ? emailHtmlParts(email.htmlBody, toolName === "send_draft" ? undefined : args.htmlBody)
      : [];
  if (!body) return undefined;
  const subject = text(email.subject, args.subject);
  if (
    toolReviewPartsText(subject).length > TOOL_REVIEW_SUBJECT_MAX ||
    toolReviewPartsText(body).length > TOOL_REVIEW_EDIT_TEXT_MAX ||
    subject.length + body.length > 1000
  )
    return undefined;
  return {
    kind: "email",
    to,
    cc,
    bcc,
    subject,
    body,
    ...(formatted ? { bodyLosesFormatting: true } : {}),
  };
}

/** An HTML-only email's words; undefined when they can't be read whole. */
function emailHtmlParts(html: string, argument: unknown): ToolReviewTextPart[] | undefined {
  const text = emailMessageText(html);
  if (text === undefined) return undefined;
  return typeof argument === "string" ? toolReviewTextParts(lines(text)) : literal(lines(text));
}

/** The email as the person approved it, for every surface that shows it again. */
export function editedReviewEmail(email: ReviewEmail, fields: ToolReviewEditedFields): ReviewEmail {
  return {
    ...email,
    ...(fields.to ? { to: fields.to.join(", ") } : {}),
    ...(fields.cc ? { cc: fields.cc.join(", ") } : {}),
    ...(fields.bcc ? { bcc: fields.bcc.join(", ") } : {}),
    ...(fields.subject ? { subject: toolReviewPartsText(fields.subject) } : {}),
    ...(fields.body ? { textBody: toolReviewPartsText(fields.body), htmlBody: "" } : {}),
  };
}
