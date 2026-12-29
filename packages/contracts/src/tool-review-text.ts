import type {
  ToolReviewEditable,
  ToolReviewEditedFields,
  ToolReviewTextPart,
} from "./tool-review-edits";

/**
 * Reading and changing a person's version of an email, for the card that edits
 * it and the server that checks it. No schema library, so a client can load it.
 */

/** The fields of an email a person may edit, in the order a card shows them. */
export const TOOL_REVIEW_EMAIL_FIELDS = ["to", "cc", "bcc", "subject", "body"] as const;
export type ToolReviewEmailField = (typeof TOOL_REVIEW_EMAIL_FIELDS)[number];

/** The Gmail tools whose email a person can edit, and whether running one sends it. */
export const EDITABLE_EMAIL_TOOLS: Readonly<Record<string, { sends: boolean }>> = {
  send_message: { sends: true },
  send_draft: { sends: true },
  create_draft: { sends: false },
  update_draft: { sends: false },
};

export const editableEmailToolSends = (toolName: string): boolean =>
  Object.hasOwn(EDITABLE_EMAIL_TOOLS, toolName) && EDITABLE_EMAIL_TOOLS[toolName]!.sends;

export const TOOL_REVIEW_SUBJECT_MAX = 998;
/** As much text as a review can hold; a longer email is approved as it is. */
export const TOOL_REVIEW_EDIT_TEXT_MAX = 262_144;

const EMAIL_ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+\.[^\s<>@,;:"()[\]\\]+$/u;

/** Longer than any address a mail server takes. */
const EMAIL_ADDRESS_MAX = 320;
const isEmailAddress = (value: string) =>
  value.length <= EMAIL_ADDRESS_MAX && EMAIL_ADDRESS.test(value);

/**
 * One recipient as a mail program writes it, "anna@example.com" or
 * "Anna Berg <anna@example.com>", or null when it isn't one.
 */
export function emailRecipient(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) return null;
  const text = value.trim();
  if (isEmailAddress(text)) return text;
  // Found by position: a pattern over the whole text tries every run of spaces.
  const open = text.lastIndexOf("<");
  if (open < 0 || !text.endsWith(">")) return null;
  const address = text.slice(open + 1, -1).trim();
  if (!isEmailAddress(address)) return null;
  const written = text.slice(0, open).trimEnd();
  const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(written);
  const name = (quoted ? quoted[1]!.replace(/\\(.)/gu, "$1") : written).trim();
  if (!name) return address;
  if (/[<>]/u.test(name)) return null;
  // A name with a character that has a meaning in an address list is quoted.
  return /[",;:()@[\]\\.]/u.test(name)
    ? `"${name.replace(/["\\]/gu, "\\$&")}" <${address}>`
    : `${name} <${address}>`;
}

/** A recipient line split at its commas, semicolons and line breaks, outside names and brackets. */
export function splitEmailRecipients(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let bracket = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (quoted && character === "\\" && index + 1 < line.length) {
      current += character + line[(index += 1)]!;
      continue;
    }
    if (character === '"') quoted = !quoted;
    else if (!quoted && character === "<") bracket = true;
    else if (!quoted && character === ">") bracket = false;
    else if (!quoted && !bracket && /[,;\r\n]/u.test(character)) {
      out.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  out.push(current);
  return out.map((entry) => entry.trim()).filter(Boolean);
}

/** The text as a card shows it: a reference by its own words, never its value. */
export function toolReviewPartsText(parts: readonly ToolReviewTextPart[]): string {
  return parts.map((part) => ("text" in part ? part.text : part.reference)).join("");
}

/**
 * The parts after one change in a text field, whose whole text is now `next`.
 * Only what the change left alone keeps its references: the same words typed
 * or pasted are plain text, and a reference that was cut into is no longer one.
 * Text back as it was `original`ly has its references again.
 */
export function changedToolReviewText(
  current: readonly ToolReviewTextPart[],
  next: string,
  original: readonly ToolReviewTextPart[] = current,
): ToolReviewTextPart[] {
  if (next === toolReviewPartsText(original)) return joined(original);
  const before = toolReviewPartsText(current);
  const shorter = Math.min(before.length, next.length);
  let start = 0;
  while (start < shorter && before[start] === next[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before[before.length - 1 - end] === next[next.length - 1 - end])
    end += 1;
  const cutTo = before.length - end;
  const head: ToolReviewTextPart[] = [];
  const tail: ToolReviewTextPart[] = [];
  let at = 0;
  for (const part of current) {
    const text = "text" in part ? part.text : part.reference;
    const from = at;
    at += text.length;
    if (at <= start) head.push(part);
    else if (from >= cutTo) tail.push(part);
    else {
      if (from < start) head.push({ text: text.slice(0, start - from) });
      if (at > cutTo) tail.push({ text: text.slice(cutTo - from) });
    }
  }
  return joined([...head, { text: next.slice(start, next.length - end) }, ...tail]);
}

const sameParts = (a: readonly ToolReviewTextPart[], b: readonly ToolReviewTextPart[]) =>
  JSON.stringify(joined(a)) === JSON.stringify(joined(b));

/** Neighbouring stretches of text as one, and no empty ones. */
function joined(parts: readonly ToolReviewTextPart[]): ToolReviewTextPart[] {
  const out: ToolReviewTextPart[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if ("reference" in part) out.push({ reference: part.reference });
    else if (part.text === "") continue;
    else if (last && "text" in last) last.text += part.text;
    else out.push({ text: part.text });
  }
  return out;
}

/** Half of a character, such as a cut emoji, as the review itself shows it. */
const wellFormed = (text: string) => text.replace(/\p{Surrogate}/gu, "\ufffd");

/** Why an edited email can't be sent as it is, as a code a host words itself. */
export type ToolReviewEditProblem =
  | { code: "recipient_invalid"; field: "to" | "cc" | "bcc"; value: string }
  | { code: "no_recipient" }
  | { code: "too_long"; field: "subject" | "body" }
  | { code: "invalid_character"; field: "subject" | "body" }
  | { code: "reference_unknown"; field: "subject" | "body" };

/**
 * The person's version checked against what the review offered: recipients as a
 * mail program writes them, only the agent's own references, and only the
 * fields that really changed.
 */
export function checkToolReviewEdits(
  editable: ToolReviewEditable,
  fields: ToolReviewEditedFields,
  options: { sends: boolean },
): { ok: true; fields: ToolReviewEditedFields } | { ok: false; problem: ToolReviewEditProblem } {
  const changed: ToolReviewEditedFields = {};
  for (const field of ["to", "cc", "bcc"] as const) {
    const next = fields[field];
    if (next === undefined) continue;
    const recipients: string[] = [];
    for (const value of next) {
      const recipient = emailRecipient(wellFormed(value));
      if (!recipient || recipient.slice(recipient.lastIndexOf("<") + 1).includes("\ufffd"))
        return { ok: false, problem: { code: "recipient_invalid", field, value } };
      recipients.push(recipient);
    }
    if (JSON.stringify(recipients) !== JSON.stringify(editable[field])) changed[field] = recipients;
  }
  for (const field of ["subject", "body"] as const) {
    const next = fields[field];
    if (next === undefined) continue;
    // A subject is one line; a pasted line break reads as a space.
    const parts = joined(
      field === "subject"
        ? next.map((part) =>
            "text" in part ? { text: part.text.replace(/[\r\n]+/gu, " ") } : part,
          )
        : next,
    ).map((part) => ("text" in part ? { text: wellFormed(part.text) } : part));
    if (parts.some((part) => "text" in part && part.text.includes("\u0000")))
      return { ok: false, problem: { code: "invalid_character", field } };
    if (sameParts(parts, editable[field])) continue;
    if (
      toolReviewPartsText(parts).length >
      (field === "subject" ? TOOL_REVIEW_SUBJECT_MAX : TOOL_REVIEW_EDIT_TEXT_MAX)
    )
      return { ok: false, problem: { code: "too_long", field } };
    const left = editable[field].flatMap((part) => ("reference" in part ? [part.reference] : []));
    for (const part of parts) {
      if (!("reference" in part)) continue;
      const at = left.indexOf(part.reference);
      if (at < 0) return { ok: false, problem: { code: "reference_unknown", field } };
      left.splice(at, 1);
    }
    changed[field] = parts;
  }
  const recipients = (["to", "cc", "bcc"] as const).flatMap(
    (field) => changed[field] ?? editable[field],
  );
  if (options.sends && recipients.length === 0)
    return { ok: false, problem: { code: "no_recipient" } };
  return { ok: true, fields: changed };
}

/** One sentence per problem, for the API's own error. */
export function toolReviewEditProblemText(problem: ToolReviewEditProblem): string {
  switch (problem.code) {
    case "recipient_invalid":
      return `"${problem.value}" is not an email address`;
    case "no_recipient":
      return "The email needs at least one recipient";
    case "too_long":
      return `The ${problem.field === "subject" ? "subject" : "message"} is too long`;
    case "invalid_character":
      return `The ${problem.field === "subject" ? "subject" : "message"} has an invisible character that can't be sent (NUL); remove it`;
    case "reference_unknown":
      return `The ${problem.field === "subject" ? "subject" : "message"} refers to a secret the agent did not use there`;
  }
}

/** The text a decision card asks a yes for: who it goes to in the agent's own words, and plain text. */
export type DecisionCardDraftText = {
  to?: string | undefined;
  subject?: string | undefined;
  text: string;
};

export const DECISION_CARD_DRAFT_LINE_MAX_CHARS = 200;
export const DECISION_CARD_DRAFT_TEXT_MAX_CHARS = 8_000;

/** Why a person's version of a card's draft can't be sent as it is. */
export type DecisionCardDraftProblem = {
  code: "draft_empty" | "draft_too_long" | "draft_invalid_character";
  field: "to" | "subject" | "body";
};

/**
 * The person's version of a card's draft, checked against the agent's. It has
 * the parts the draft has. Null when it says the same: then nothing was changed.
 */
export function checkDecisionCardDraft(
  original: DecisionCardDraftText,
  version: DecisionCardDraftText,
):
  | { ok: true; draft: DecisionCardDraftText | null }
  | { ok: false; problem: DecisionCardDraftProblem } {
  const oneLine = (text: string) =>
    wellFormed(text)
      .replace(/[\r\n]+/gu, " ")
      .trim();
  const clean = (draft: DecisionCardDraftText): DecisionCardDraftText => ({
    ...(original.to === undefined ? {} : { to: oneLine(draft.to ?? "") }),
    ...(original.subject === undefined ? {} : { subject: oneLine(draft.subject ?? "") }),
    text: wellFormed(draft.text).replace(/\r\n?/gu, "\n").trim(),
  });
  const draft = clean(version);
  const problem = (code: DecisionCardDraftProblem["code"], field: "to" | "subject" | "body") =>
    ({ ok: false, problem: { code, field } }) as const;
  for (const [field, text, max] of [
    ["to", draft.to, DECISION_CARD_DRAFT_LINE_MAX_CHARS],
    ["subject", draft.subject, DECISION_CARD_DRAFT_LINE_MAX_CHARS],
    ["body", draft.text, DECISION_CARD_DRAFT_TEXT_MAX_CHARS],
  ] as const) {
    if (text === undefined) continue;
    // An email can go out without a subject, but not to nobody or with nothing in it.
    if (text === "" && field !== "subject") return problem("draft_empty", field);
    if (text.includes("\u0000")) return problem("draft_invalid_character", field);
    if (text.length > max) return problem("draft_too_long", field);
  }
  return {
    ok: true,
    draft: JSON.stringify(draft) === JSON.stringify(clean(original)) ? null : draft,
  };
}

export const hasToolReviewEdits = (fields: ToolReviewEditedFields | null | undefined): boolean =>
  TOOL_REVIEW_EMAIL_FIELDS.some((field) => fields?.[field] !== undefined);
