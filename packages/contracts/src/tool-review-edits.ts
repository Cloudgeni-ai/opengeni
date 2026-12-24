import { defineSchema } from "./define-schema";
import * as primitives from "./primitives";
import { tokenizeSecretText } from "./secret-references";
import { z } from "zod";

/**
 * A person's own version of an email they approve (docs/decision-cards.md,
 * "Edited text"). The review names what may be edited, the decision carries
 * the new values with the review's `actionDigest`, and the stored version is
 * what runs. The call the agent wrote is never rewritten.
 */

/** The fields of an email a person may edit, in the order a card shows them. */
export const TOOL_REVIEW_EMAIL_FIELDS = ["to", "cc", "bcc", "subject", "body"] as const;
export type ToolReviewEmailField = (typeof TOOL_REVIEW_EMAIL_FIELDS)[number];

const SUBJECT_MAX = 998;
/** As much text as a review can hold; a longer email is approved as it is. */
export const TOOL_REVIEW_EDIT_TEXT_MAX = 262_144;
const ADDRESSES_MAX = 100;
const ADDRESS_MAX = 320;

/**
 * A stretch of an edited text. `text` goes out character for character, also
 * when it looks like a secret reference. `reference` is a reference the agent
 * wrote in this field and the person kept; only it is looked up when the
 * action runs.
 */
export const ToolReviewTextPart = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ text: z.string().max(TOOL_REVIEW_EDIT_TEXT_MAX) }).strict(),
    z.object({ reference: z.string().min(1).max(300) }).strict(),
  ]),
);
export type ToolReviewTextPart = z.infer<typeof ToolReviewTextPart>;

const textParts = () => z.array(ToolReviewTextPart).max(1000);
const addresses = () => z.array(z.string().min(1).max(ADDRESS_MAX)).max(ADDRESSES_MAX);

/** What a person may edit before approving, with its whole current value. */
export const ToolReviewEditable = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("email"),
      to: addresses(),
      cc: addresses(),
      bcc: addresses(),
      subject: textParts(),
      body: textParts(),
      /** The email has formatting that an edited message is sent without. */
      bodyLosesFormatting: primitives.optionalBoolean,
    })
    .strict(),
);
export type ToolReviewEditable = z.infer<typeof ToolReviewEditable>;

/** The fields a person changed; a field that is absent goes out as it was. */
export const ToolReviewEditedFields = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      to: addresses().optional(),
      cc: addresses().optional(),
      bcc: addresses().optional(),
      subject: textParts().optional(),
      body: textParts().optional(),
    })
    .strict(),
);
export type ToolReviewEditedFields = z.infer<typeof ToolReviewEditedFields>;

/** The person's version, tied to the exact action whose review they read. */
export const ToolReviewEdits = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      actionDigest: z.string().min(1).max(256),
      fields: ToolReviewEditedFields,
    })
    .strict(),
);
export type ToolReviewEdits = z.infer<typeof ToolReviewEdits>;

const EMAIL_ADDRESS = /^[^\s<>@,;:"()[\]\\]+@[^\s<>@,;:"()[\]\\]+\.[^\s<>@,;:"()[\]\\]+$/u;

/**
 * One recipient as a mail program writes it, "anna@example.com" or
 * "Anna Berg <anna@example.com>", or null when it isn't one.
 */
export function emailRecipient(value: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(value)) return null;
  const text = value.trim();
  if (EMAIL_ADDRESS.test(text)) return text;
  const named = /^(.*?)\s*<\s*([^<>]+?)\s*>$/u.exec(text);
  if (!named || !EMAIL_ADDRESS.test(named[2]!)) return null;
  const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(named[1]!);
  const name = (quoted ? quoted[1]!.replace(/\\(.)/gu, "$1") : named[1]!).trim();
  if (!name) return named[2]!;
  if (/[<>]/u.test(name)) return null;
  // A name with a character that has a meaning in an address list is quoted.
  return /[",;:()@[\]\\.]/u.test(name)
    ? `"${name.replace(/["\\]/gu, "\\$&")}" <${named[2]!}>`
    : `${name} <${named[2]!}>`;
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

/** A saved argument's text: what the agent escaped is text, what it referred to stays a reference. */
export function toolReviewTextParts(text: string): ToolReviewTextPart[] {
  return tokenizeSecretText(text).map((token) =>
    token.type === "text"
      ? { text: token.value }
      : { reference: token.type === "reference" ? token.reference.raw : token.raw },
  );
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
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === next[next.length - 1 - end]
  )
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

/** Why an edited email can't be sent as it is, as a code a host words itself. */
export type ToolReviewEditProblem =
  | { code: "recipient_invalid"; field: "to" | "cc" | "bcc"; value: string }
  | { code: "no_recipient" }
  | { code: "too_long"; field: "subject" | "body" }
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
      const recipient = emailRecipient(value);
      if (!recipient) return { ok: false, problem: { code: "recipient_invalid", field, value } };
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
    );
    if (sameParts(parts, editable[field])) continue;
    if (
      toolReviewPartsText(parts).length >
      (field === "subject" ? SUBJECT_MAX : TOOL_REVIEW_EDIT_TEXT_MAX)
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
  const after = { ...editable, ...changed };
  if (options.sends && after.to.length + after.cc.length + after.bcc.length === 0)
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
    case "reference_unknown":
      return `The ${problem.field === "subject" ? "subject" : "message"} refers to a secret the agent did not use there`;
  }
}

export const hasToolReviewEdits = (fields: ToolReviewEditedFields | null | undefined): boolean =>
  TOOL_REVIEW_EMAIL_FIELDS.some((field) => fields?.[field] !== undefined);
