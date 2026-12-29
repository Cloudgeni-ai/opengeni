// A person's own version of an email that waits for approval, or of the draft on a
// decision card (decision-card-draft-model.ts), while they write it: kept per review
// outside the card, so paging to another card, a remount or a decision that failed to
// send never loses a word. Renderer-neutral, shared by the web and React Native cards;
// no DOM here.
import type {
  ToolActionReview,
  ToolReviewEditable,
  ToolReviewEditedFields,
  ToolReviewEdits,
} from "@opengeni/sdk";
import {
  changedToolReviewText,
  checkDecisionCardDraft,
  checkToolReviewEdits,
  editableEmailToolSends,
  hasToolReviewEdits,
  splitEmailRecipients,
  toolReviewPartsText,
  type DecisionCardDraftProblem,
  type DecisionCardDraftText,
  type ToolReviewEditProblem as EmailEditProblem,
  type ToolReviewEmailField,
} from "@opengeni/contracts/tool-review-text";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { OpenGeniText } from "./messages/runtime";
import { forgetOnSignOut } from "./sign-out-memory";
import { toolActionFieldLabel } from "./tool-action-wording";
import { dismissUnsentToolReview, type ToolReviewUnsentField } from "./tool-review-unsent-model";

type TextParts = ToolReviewEditable["subject"];

/** Why a version can't be sent as it is. */
export type ToolReviewEditProblem = EmailEditProblem | DecisionCardDraftProblem;

/** What the fields hold now: recipients as typed, text with the agent's references marked. */
export type ToolReviewDraft = {
  to: string;
  cc: string;
  bcc: string;
  subject: TextParts;
  body: TextParts;
};

type Entry = {
  reviewId: string;
  actionDigest: string;
  toolName: string;
  accountLabel: string | undefined;
  original: ToolReviewEditable;
  /**
   * A decision card's draft: plain text with the parts it has, to whoever the
   * agent named in its own words. Null for an email.
   */
  plain: DecisionCardDraftText | null;
  draft: ToolReviewDraft;
  editing: boolean;
  problem: ToolReviewEditProblem | null;
  /** Decided from here; its text is never offered again. */
  settled: boolean;
};

/** Enough for every email someone works on at once; the oldest goes first. */
const DRAFTS_KEPT = 50;

let drafts: ReadonlyMap<string, Entry> = new Map();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = () => drafts;

function update(change: (next: Map<string, Entry>) => void): void {
  const next = new Map(drafts);
  change(next);
  for (const key of next.keys()) {
    if (next.size <= DRAFTS_KEPT) break;
    next.delete(key);
  }
  drafts = next;
  for (const listener of listeners) listener();
}

type ReviewKey = Pick<ToolActionReview, "id" | "actionDigest">;
/** A draft belongs to exactly the action the person read. */
const keyOf = (review: ReviewKey) => `${review.id}\n${review.actionDigest}`;

const line = (recipients: readonly string[]) => recipients.join(", ");
const draftOf = (original: ToolReviewEditable): ToolReviewDraft => ({
  to: line(original.to),
  cc: line(original.cc),
  bcc: line(original.bcc),
  subject: original.subject,
  body: original.body,
});

function draftFields(draft: ToolReviewDraft): ToolReviewEditedFields {
  return {
    to: splitEmailRecipients(draft.to),
    cc: splitEmailRecipients(draft.cc),
    bcc: splitEmailRecipients(draft.bcc),
    subject: draft.subject,
    body: draft.body,
  };
}

const PLAIN_FIELDS = ["to", "subject", "body"] as const satisfies ToolReviewEmailField[];
/** The parts a card's draft has, in order. */
const plainFields = (plain: DecisionCardDraftText) =>
  PLAIN_FIELDS.filter((field) => field === "body" || plain[field] !== undefined);
const plainText = (draft: ToolReviewDraft) => ({
  to: draft.to,
  subject: toolReviewPartsText(draft.subject),
  body: toolReviewPartsText(draft.body),
});

/** The fields that differ from what the agent wrote, also ones that can't be sent yet. */
function changedFields(entry: Entry): ToolReviewEmailField[] {
  const original = draftOf(entry.original);
  if (entry.plain) {
    const [then, now] = [original, entry.draft].map(plainText);
    return plainFields(entry.plain).filter((field) => then![field].trim() !== now![field].trim());
  }
  const changed: ToolReviewEmailField[] = [];
  for (const field of ["to", "cc", "bcc"] as const) {
    if (
      JSON.stringify(splitEmailRecipients(entry.draft[field])) !==
      JSON.stringify(splitEmailRecipients(original[field]))
    )
      changed.push(field);
  }
  for (const field of ["subject", "body"] as const) {
    if (JSON.stringify(entry.draft[field]) !== JSON.stringify(original[field])) changed.push(field);
  }
  return changed;
}

/** What the card's answer takes along: its draft in the person's version, checked. */
function plainVersion(entry: Entry): ReturnType<typeof checkDecisionCardDraft> {
  const { to, subject, body } = plainText(entry.draft);
  return checkDecisionCardDraft(entry.plain!, { to, subject, text: body });
}

/**
 * The person's version of the draft on this card, as they read it: null when they
 * changed nothing.
 */
export function plainDraftVersion(review: ReviewKey): ReturnType<typeof checkDecisionCardDraft> {
  const entry = drafts.get(keyOf(review));
  return entry?.plain ? plainVersion(entry) : { ok: true, draft: null };
}

/** The drafts of decision cards the person has changed: the card's id, and what they wrote. */
export function changedPlainDrafts(): { reviewId: string; mine: ToolReviewUnsentField[] }[] {
  return [...drafts.values()].flatMap((entry) =>
    entry.plain && changedFields(entry).length > 0
      ? [{ reviewId: entry.reviewId, mine: plainWords(entry) }]
      : [],
  );
}

const plainWords = (entry: Entry): ToolReviewUnsentField[] => {
  const text = plainText(entry.draft);
  return changedFields(entry).map((field) => ({
    field,
    text: text[field as (typeof PLAIN_FIELDS)[number]],
  }));
};

/** Whether this action is open for editing now. */
export function useToolReviewEditing(review: ReviewKey | null): boolean {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return review !== null && all.get(keyOf(review))?.editing === true;
}

/** Back to reading; stays open when something can't be sent. */
const finished = (entry: Entry): Partial<Entry> => {
  const resolved = entryEdits(entry);
  return resolved.ok
    ? { editing: false, problem: null }
    : { editing: true, problem: resolved.problem };
};

/** The same as its Done button. */
export function finishToolReviewEditing(review: ReviewKey): void {
  update((next) => {
    const entry = next.get(keyOf(review));
    if (entry?.editing) next.set(keyOf(review), { ...entry, ...finished(entry) });
  });
}

/** The answer is on its way: its card is to be read, not written on. */
export function closeToolReviewEditing(reviewId: string): void {
  if (![...drafts.values()].some((entry) => entry.reviewId === reviewId && entry.editing)) return;
  update((next) => {
    for (const [key, entry] of next)
      if (entry.reviewId === reviewId) next.set(key, { ...entry, editing: false });
  });
}

/** A card's version went out, or has nowhere to go: the same card can wait again as the agent wrote it. */
export function dropToolReviewDraft(reviewId: string): void {
  if (![...drafts.values()].some((entry) => entry.reviewId === reviewId)) return;
  update((next) => {
    for (const [key, entry] of next) if (entry.reviewId === reviewId) next.delete(key);
  });
}

export type ToolReviewDraftEdits =
  | { ok: true; edits: ToolReviewEdits | null }
  | { ok: false; problem: ToolReviewEditProblem };

function entryEdits(entry: Entry): ToolReviewDraftEdits {
  // Nothing changed: the agent's version is approved as it is.
  if (changedFields(entry).length === 0) return { ok: true, edits: null };
  if (entry.plain) {
    const checked = plainVersion(entry);
    return checked.ok ? { ok: true, edits: null } : checked;
  }
  const checked = checkToolReviewEdits(entry.original, draftFields(entry.draft), {
    sends: editableEmailToolSends(entry.toolName),
  });
  if (!checked.ok) return checked;
  return {
    ok: true,
    edits: hasToolReviewEdits(checked.fields)
      ? { actionDigest: entry.actionDigest, fields: checked.fields }
      : null,
  };
}

/**
 * What the person changed in the action with this id and has not decided yet:
 * null edits when they changed nothing. A surface that approves without
 * showing the card (an inbox) asks here, so it never sends the agent's text
 * over the person's own.
 */
export function toolReviewDraftEdits(reviewId: string): ToolReviewDraftEdits {
  for (const entry of [...drafts.values()].reverse()) {
    if (entry.reviewId === reviewId && !entry.settled) return entryEdits(entry);
  }
  return { ok: true, edits: null };
}

/**
 * Whether the person has changed the action with this id and not sent it yet,
 * for a list that shows the agent's version of it. Follows what they write.
 */
export function useChangedToolReviews(): (reviewId: string) => boolean {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => {
    const changed = new Set(
      [...all.values()]
        .filter((entry) => !entry.settled && changedFields(entry).length > 0)
        .map((entry) => entry.reviewId),
    );
    return (reviewId) => changed.has(reviewId);
  }, [all]);
}

/** What the person has written in the fields they changed, also after a decision. */
export function toolReviewDraftWords(reviewId: string): ToolReviewUnsentField[] {
  const entry = [...drafts.values()].reverse().find((one) => one.reviewId === reviewId);
  if (!entry) return [];
  return changedFields(entry).map((field) => ({
    field,
    text:
      field === "subject" || field === "body"
        ? toolReviewPartsText(entry.draft[field])
        : splitEmailRecipients(entry.draft[field]).join(", "),
  }));
}

/**
 * The action was decided from here. Its card keeps showing the person's
 * version until the host takes it away, and the text is not offered again.
 */
export function settleToolReviewDraft(reviewId: string): void {
  // Sent after all, by a later press.
  dismissUnsentToolReview(reviewId);
  if (![...drafts.values()].some((entry) => entry.reviewId === reviewId && !entry.settled)) return;
  update((next) => {
    for (const [key, entry] of next) {
      if (entry.reviewId === reviewId)
        next.set(key, { ...entry, settled: true, editing: false, problem: null });
    }
  });
}

/** Shows why a version can't be sent on its card, opened for editing. */
export function showToolReviewProblem(reviewId: string, problem: ToolReviewEditProblem): void {
  update((next) => {
    for (const [key, entry] of next) {
      if (entry.reviewId === reviewId && !entry.settled)
        next.set(key, { ...entry, editing: true, problem });
    }
  });
}

/** Forget everything, as when the person signs out on the web. */
export function clearToolReviewDrafts(): void {
  update((next) => next.clear());
}
forgetOnSignOut(clearToolReviewDrafts);

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** An unsent version of what this email replaced: same account, and the same people or subject. */
function earlierVersion(
  all: ReadonlyMap<string, Entry>,
  review: ToolActionReview,
  waiting: readonly string[],
  plain: boolean,
): Entry | undefined {
  const editable = review.editable;
  if (!editable) return undefined;
  if (plain) {
    return [...all.values()]
      .reverse()
      .find(
        (entry) =>
          entry.reviewId === review.id &&
          entry.actionDigest !== review.actionDigest &&
          changedFields(entry).length > 0,
      );
  }
  const subject = toolReviewPartsText(editable.subject);
  return [...all.values()].reverse().find(
    (entry) =>
      !entry.settled &&
      // A card's draft is only ever an earlier version of the same card's.
      entry.plain === null &&
      (entry.reviewId === review.id
        ? entry.actionDigest !== review.actionDigest
        : !waiting.includes(entry.reviewId)) &&
      entry.accountLabel === review.accountLabel &&
      (sameText(line(entry.original.to), line(editable.to)) ||
        (subject.trim() !== "" &&
          sameText(toolReviewPartsText(entry.original.subject), subject))) &&
      changedFields(entry).length > 0,
  );
}

/** The person's changes on top of a newer version; a reference it no longer has is plain text. */
function carriedOver(from: Entry, to: ToolReviewEditable): ToolReviewDraft {
  const draft = draftOf(to);
  for (const field of changedFields(from)) {
    if (field === "to" || field === "cc" || field === "bcc") {
      draft[field] = from.draft[field];
      continue;
    }
    const left = to[field].flatMap((part) => ("reference" in part ? [part.reference] : []));
    draft[field] = from.draft[field].map((part) => {
      if (!("reference" in part)) return part;
      const at = left.indexOf(part.reference);
      if (at < 0) return { text: part.reference };
      left.splice(at, 1);
      return part;
    });
  }
  return draft;
}

/** One person's version of a waiting email, and what its card can do with it. */
export type ToolReviewEdit = {
  /** The draft of a decision card: plain text, to whoever the agent named in its own words. */
  plain: boolean;
  /** What can be changed, in order. */
  fields: readonly ToolReviewEmailField[];
  editing: boolean;
  draft: ToolReviewDraft;
  changed: readonly ToolReviewEmailField[];
  problem: ToolReviewEditProblem | null;
  /** The message was changed and goes out without the formatting it had. */
  losesFormatting: boolean;
  /** A secret reference in the person's own text, which is sent as it is written. */
  plainReference: boolean;
  /** The agent's references still in the text; looked up when the action runs. */
  references: readonly string[];
  start: () => void;
  /** Back to reading; stays open when something can't be sent. */
  finish: () => void;
  undo: () => void;
  set: (field: ToolReviewEmailField, value: string) => void;
  /** What to send with Approve. Says what is wrong on the card when it can't be sent. */
  resolve: () => { ok: true; edits: ToolReviewEdits | null } | { ok: false };
  /** Changes to an earlier version of this email that never went out. */
  earlier: { use: () => void; dismiss: () => void } | null;
};

/**
 * The person's version of `review`, or null when it can't be edited here: the
 * server offers no `editable` part, it was decided, or the host can't send
 * edits (`enabled` false). `waiting` names the other actions still waiting,
 * whose own drafts are not offered here.
 */
export function useToolReviewEdit(
  review: ToolActionReview,
  {
    enabled,
    waiting = [],
    plain = null,
  }: {
    enabled: boolean;
    waiting?: readonly string[] | undefined;
    /** For a decision card's draft, which `review` stands for. */
    plain?: DecisionCardDraftText | null | undefined;
  },
): ToolReviewEdit | null {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  const editable = review.editable;
  const offered =
    enabled &&
    review.status === "pending" &&
    editable !== undefined &&
    review.availableActions.includes("approve");
  const key = keyOf(review);
  const stored = all.get(key);
  const entry = useMemo<Entry | null>(
    () =>
      offered
        ? (stored ?? {
            reviewId: review.id,
            actionDigest: review.actionDigest,
            toolName: review.toolName ?? "",
            accountLabel: review.accountLabel,
            original: editable!,
            plain,
            draft: draftOf(editable!),
            editing: false,
            problem: null,
            settled: false,
          })
        : null,
    [offered, stored, review, editable, plain],
  );
  const change = useCallback(
    (next: (entry: Entry) => Partial<Entry>) => {
      if (!entry) return;
      update((map) => {
        // Typed characters can land before a render: always from the latest.
        const current = map.get(key) ?? entry;
        if (current.settled) return;
        // Last worked on is last out.
        map.delete(key);
        map.set(key, { ...current, ...next(current) });
      });
    },
    [entry, key],
  );
  if (!entry || !editable) return null;
  const changed = changedFields(entry);
  const text = [...entry.draft.subject, ...entry.draft.body];
  const earlier =
    changed.length === 0 ? earlierVersion(all, review, waiting, entry.plain !== null) : undefined;
  const drop = (map: Map<string, Entry>) =>
    void map.delete(keyOf({ id: earlier!.reviewId, actionDigest: earlier!.actionDigest }));
  return {
    plain: entry.plain !== null,
    fields: entry.plain ? plainFields(entry.plain) : ["to", "cc", "bcc", "subject", "body"],
    editing: entry.editing,
    draft: entry.draft,
    changed,
    problem: entry.problem,
    losesFormatting: editable.bodyLosesFormatting === true && changed.includes("body"),
    // A card's draft is only ever text.
    plainReference:
      entry.plain === null &&
      text.some((part) => "text" in part && /\{\{\s*secret:/u.test(part.text)),
    references: text.flatMap((part) => ("reference" in part ? [part.reference] : [])),
    start: () => change(() => ({ editing: true })),
    finish: () => change(finished),
    undo: () => change((current) => ({ draft: draftOf(current.original), problem: null })),
    set: (field, value) =>
      change((current) => {
        const written = field === "subject" || field === "body";
        // iOS reports a field's text again when it loses focus: nothing was
        // written, so what is wrong with it still is.
        if (value === (written ? toolReviewPartsText(current.draft[field]) : current.draft[field]))
          return {};
        return {
          problem: null,
          draft: {
            ...current.draft,
            [field]: written
              ? changedToolReviewText(current.draft[field], value, current.original[field])
              : value,
          },
        };
      }),
    resolve: () => {
      const resolved = entryEdits(drafts.get(key) ?? entry);
      if (resolved.ok) return resolved;
      change(() => ({ editing: true, problem: resolved.problem }));
      return { ok: false };
    },
    earlier: earlier
      ? {
          use: () =>
            update((map) => {
              drop(map);
              map.set(key, { ...entry, draft: carriedOver(earlier, editable), problem: null });
            }),
          dismiss: () => update(drop),
        }
      : null,
  };
}

/** A problem in the card's words, and the field it is about. */
export function toolReviewProblemText(t: OpenGeniText, problem: ToolReviewEditProblem): string {
  switch (problem.code) {
    case "recipient_invalid":
      return t("toolActionReview.edit.recipientInvalid", { value: problem.value });
    case "no_recipient":
      return t("toolActionReview.edit.noRecipient");
    case "too_long":
      return t(
        problem.field === "subject"
          ? "toolActionReview.edit.subjectTooLong"
          : "toolActionReview.edit.messageTooLong",
      );
    case "invalid_character":
      return t(
        problem.field === "subject"
          ? "toolActionReview.edit.subjectInvalidCharacter"
          : "toolActionReview.edit.messageInvalidCharacter",
      );
    case "reference_unknown":
      return t("toolActionReview.edit.referenceUnknown");
    case "draft_empty":
      return t(
        problem.field === "to" ? "decisionCards.draftNoRecipient" : "decisionCards.draftNoMessage",
      );
    case "draft_too_long":
      return t(
        problem.field === "to"
          ? "decisionCards.draftRecipientTooLong"
          : problem.field === "subject"
            ? "toolActionReview.edit.subjectTooLong"
            : "toolActionReview.edit.messageTooLong",
      );
    case "draft_invalid_character":
      return t(
        problem.field === "to"
          ? "decisionCards.draftRecipientInvalidCharacter"
          : problem.field === "subject"
            ? "toolActionReview.edit.subjectInvalidCharacter"
            : "toolActionReview.edit.messageInvalidCharacter",
      );
  }
}

export function toolReviewProblemField(problem: ToolReviewEditProblem): ToolReviewEmailField {
  return problem.code === "no_recipient" ? "to" : problem.field;
}

/** Written out, so the catalog's check for unused text finds them. */
const EMAIL_LABEL_KEYS = {
  to: "toolActionReview.edit.to",
  cc: "toolActionReview.edit.cc",
  bcc: "toolActionReview.edit.bcc",
  subject: "toolActionReview.edit.subject",
  body: "toolActionReview.edit.body",
} as const satisfies Record<ToolReviewEmailField, string>;

/** The label of an email field: the host's, the review's own, then the catalog's. */
export function toolReviewEmailLabel(
  t: OpenGeniText,
  review: ToolActionReview,
  field: ToolReviewEmailField,
): string {
  const key = field === "body" ? "textBody" : field;
  return (
    review.fields.find((entry) => entry.path === `/$email/${key}`)?.label ??
    toolActionFieldLabel(t, review.toolName, key) ??
    t(EMAIL_LABEL_KEYS[field])
  );
}

/** The email's parts in the order a card shows them. */
const EMAIL_ORDER = [
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "inReplyTo",
  "textBody",
  "htmlBody",
  "attachments",
].map((key) => `/$email/${key}`);

/** Everything of the email a person can change, by the review field that shows it. */
const EDITED_PATHS: Readonly<Record<string, ToolReviewEmailField>> = {
  "/$email/to": "to",
  "/$email/cc": "cc",
  "/$email/bcc": "bcc",
  "/$email/subject": "subject",
  "/$email/textBody": "body",
  "/$email/htmlBody": "body",
};

/** What stands above the fields of the form: who sends it, and what it answers. */
const BEFORE_FORM = new Set(["/$email/from", "/$email/inReplyTo"]);
export function toolReviewEmailHeader(review: ToolActionReview): ToolActionReview["fields"] {
  return review.fields.filter((field) => BEFORE_FORM.has(field.path) && !field.protected);
}

/**
 * The review as its card shows it with the person's changes. While they edit,
 * the form has the email's header and the fields they can change. `parts` holds the text of a
 * changed field, where only `reference` parts are references.
 */
export function editedToolReview(
  t: OpenGeniText,
  review: ToolActionReview,
  edit: ToolReviewEdit | null,
): { review: ToolActionReview; parts: Readonly<Record<string, TextParts>> } {
  if (!edit || (!edit.editing && edit.changed.length === 0)) return { review, parts: {} };
  if (edit.editing)
    return {
      review: {
        ...review,
        fields: review.fields.filter(
          (field) => !EDITED_PATHS[field.path] && (field.protected || !BEFORE_FORM.has(field.path)),
        ),
      },
      parts: {},
    };
  const parts: Record<string, TextParts> = {};
  const fields = review.fields.filter((field) => {
    const email = EDITED_PATHS[field.path];
    return !email || !edit.changed.includes(email);
  });
  for (const field of edit.changed) {
    const value: TextParts =
      field === "subject" || field === "body"
        ? edit.draft[field]
        : [{ text: splitEmailRecipients(edit.draft[field]).join(", ") }];
    const preview = toolReviewPartsText(value);
    if (preview.trim() === "") continue;
    const key = field === "body" ? "textBody" : field;
    const path = `/$email/${key}`;
    parts[path] = value;
    fields.push({
      path,
      key,
      label: toolReviewEmailLabel(t, review, field),
      preview,
      truncated: false,
    });
  }
  const rank = (path: string) => {
    const at = EMAIL_ORDER.indexOf(path);
    return at < 0 ? EMAIL_ORDER.length : at;
  };
  return {
    review: { ...review, fields: fields.sort((a, b) => rank(a.path) - rank(b.path)) },
    parts,
  };
}

export { toolReviewPartsText };
export type { ToolReviewEmailField };
