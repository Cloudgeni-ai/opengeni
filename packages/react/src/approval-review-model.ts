// What a pending tool approval says to the person before they decide: a
// readable title, the account it acts on, its plain consequence and its
// fields, with the answer buttons in their words. Renderer-neutral, so the
// web approval card and the React Native one read the same; no DOM here.
import { toolReviewAction, toolReviewFields, type ToolActionReview } from "@opengeni/sdk";
import {
  decodeReviewArguments,
  reviewFirstMessageLine,
  TOOL_REVIEW_FIRST_MESSAGE_PATH,
} from "@opengeni/contracts/tool-review-presentation";
import {
  APP_ACTION_TOOL_NAME,
  toolReviewReach,
  type ToolReviewReach,
  type ToolReviewReachFact,
} from "@opengeni/contracts/tool-review-reach";
import { dequal } from "dequal";
import type { ApprovalAccessNeeded } from "./approval-access";
import type { PendingApproval } from "./approvals";
import type { OpenGeniText } from "./messages/runtime";
import { toolDisplayName } from "./timeline/tool-display-name";
import { builtInToolStep } from "./timeline/tool-steps";
import {
  toolActionTitle,
  toolActionTitleInWords,
  wordedToolActionReview,
} from "./tool-action-wording";

export { accessAlreadyAllowed, type ApprovalAccessNeeded } from "./approval-access";
export {
  accessNeededNotice,
  accessNeededWording,
  type ApprovalAccessAllowedIn,
} from "./auth-needed-presentation";
export { APP_ACTION_TOOL_NAME, splitRecipients } from "@opengeni/contracts/tool-review-reach";
export { wordedToolActionReview } from "./tool-action-wording";
export {
  editedToolReview,
  settleToolReviewDraft,
  showToolReviewProblem,
  toolReviewDraftEdits,
  toolReviewEmailHeader,
  toolReviewEmailLabel,
  toolReviewPartsText,
  toolReviewProblemField,
  toolReviewProblemText,
  useChangedToolReviews,
  useToolReviewEdit,
  type ToolReviewDraft,
  type ToolReviewEdit,
  type ToolReviewEmailField,
} from "./tool-review-edit-model";
export {
  useToolReviewPartsState,
  type ToolReviewParts,
  type ToolReviewPartsAction,
  type ToolReviewPartsOptions,
  type ToolReviewPartsState,
} from "./tool-review-parts-model";
export { settleEditConflict } from "./tool-review-conflict";
export {
  approvedInstead,
  dismissUnsentToolReview,
  unsentToolReviewCopyText,
  unsentToolReviewText,
  useUnsentToolReviews,
  type ToolReviewUnsent,
  type ToolReviewUnsentOutcome,
} from "./tool-review-unsent-model";

const TARGET_PATH = "/$target/";
/** Fields that only identify the selection; the count, examples and details cover them. */
const SELECTION_PATHS = new Set([
  "/messageIds",
  "/messageId",
  "/threadId",
  "/addLabelIds",
  "/removeLabelIds",
  "/labelIds",
]);
/** Those of them that say which messages or conversation it is. */
const SELECTED_PATHS = ["/messageIds", "/messageId", "/threadId"];
/** Only shorten a review when the full set is one tap away in Details. */
export const VISIBLE_REVIEW_FIELDS = 6;
/** A card names at most this many of the records an action acts on. */
export const VISIBLE_REVIEW_SAMPLES = 3;
/** Long text on a card (a value, the consequence) shows this many lines, then "Show all". */
export const REVIEW_CLAMP_LINES = 6;
/** An email's text, or a new chat's first message, is what the person approves, so far more of it shows at once. */
const REVIEW_MESSAGE_CLAMP_LINES = 16;
/** How many lines a field's value shows before "Show all". */
export function reviewFieldLines(field: { path: string }): number {
  return [
    "/$email/textBody",
    "/$email/htmlBody",
    "/$event/description",
    TOOL_REVIEW_FIRST_MESSAGE_PATH,
  ].includes(field.path)
    ? REVIEW_MESSAGE_CLAMP_LINES
    : REVIEW_CLAMP_LINES;
}

/** The small icon beside each named record: chosen by what kind of records they are. */
export type ReviewSampleIcon = "mail" | "conversation" | "record";
/** The icon of the consequence line: a warning for some kinds, otherwise a plain note. */
export type ReviewConsequenceIcon = "irreversible" | "external" | "note";

export function reviewSampleIcon(
  review: Pick<ToolActionReview, "selectionKind" | "samples">,
): ReviewSampleIcon {
  if (review.selectionKind === "threads") return "conversation";
  // A mailbox names only emails; a host's own records may be anything.
  return review.selectionKind === "messages" ||
    review.samples?.some((sample) => sample.provenance === "provider_metadata")
    ? "mail"
    : "record";
}

/**
 * A request that can only be declined does nothing, so its line is a plain
 * note whatever kind of action it was. One the account's owner decides can
 * still happen, and keeps its kind. The review's own `consequenceKind` is
 * untouched: it still keeps the action out of Approve all.
 */
export function reviewConsequenceIcon(
  review: Pick<ToolActionReview, "consequenceKind" | "availableActions" | "approvedBy">,
): ReviewConsequenceIcon {
  const declineOnly =
    review.availableActions.includes("reject") && !review.availableActions.includes("approve");
  if (declineOnly && review.approvedBy !== "account_owner") return "note";
  return review.consequenceKind ?? "note";
}

/**
 * The full arguments behind a card's details, indented for reading. Arguments
 * that arrive JSON-encoded are decoded once, so details never show an escaped
 * string; anything else is shown as it came.
 */
export function approvalArgumentsText(approval: PendingApproval): string {
  const value = approval.arguments ?? approval.raw ?? {};
  const decoded = decodeReviewArguments(value);
  if (decoded) return JSON.stringify(decoded, null, 2);
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/**
 * The facts a review card lists, in the card's order: the records it acts on
 * (`samples`, with how many more the selection holds), the effects the title
 * does not already name, the fields shown and how many more aren't shown.
 * `selection` is the field behind a counted selection, which the card opens
 * as "View all"; the fields that only identify it are left out.
 */
export function reviewFacts(review: ToolActionReview) {
  const selection =
    review.selectionCount === undefined
      ? undefined
      : review.fields.find((field) => SELECTED_PATHS.includes(field.path));
  const fields = selection
    ? review.fields.filter((field) => !SELECTION_PATHS.has(field.path))
    : review.fields;
  // Every part of an email or event is what the person approves: none waits in Details.
  const parts = fields.filter(({ path }) => /^\/\$(email|event)\//.test(path));
  const event = parts.some(({ path }) => path.startsWith("/$event/"));
  // Whom an event reaches is stated beside the event's own rows.
  const part = (field: (typeof fields)[number]) =>
    parts.includes(field) || (event && field.path.startsWith("/$target/"));
  // A reply's own message can be a row of the call instead, after the email's.
  const messageElsewhere =
    parts.length > 0 &&
    !event &&
    !parts.some(({ path }) => path === "/$email/textBody" || path === "/$email/htmlBody");
  const limit = VISIBLE_REVIEW_FIELDS + (messageElsewhere ? parts.length : 0);
  const shown = review.detailsAvailable
    ? fields.filter((field, index) => index < limit || part(field))
    : fields;
  const samples = (review.samples ?? []).slice(0, VISIBLE_REVIEW_SAMPLES);
  return {
    selection,
    samples,
    /** Records the selection holds beyond the named ones ("and 12 more"). */
    moreSamples:
      samples.length > 0 ? Math.max(0, (review.selectionCount ?? 0) - samples.length) : 0,
    sampleIcon: reviewSampleIcon(review),
    shown,
    hiddenFields: fields.length - shown.length + review.moreFields,
    // The title already names the main effect; list only the remaining ones.
    effects: review.effects.filter(
      (effect) => effect !== review.approveLabel && !review.title.startsWith(effect),
    ),
  };
}

/** Fits on its label's line, as a sender or a subject does and a message doesn't. */
export const fitsBesideLabel = (field: { label: string; preview: string }): boolean =>
  field.label.length <= 14 && field.preview.length <= 120 && !field.preview.includes("\n");

/** What one read of an approval's review settled to, as its card shows it. */
export type ApprovalReviewOutcome =
  | { kind: "review"; review: ToolActionReview }
  | { kind: "legacy" }
  | { kind: "denied" }
  | { kind: "failed" };

/** What reading an approval's review came to: the review, or the status it failed with. */
export function approvalReviewOutcome(
  approvalId: string,
  settled: { review: ToolActionReview | null | undefined } | { status: number | undefined },
): ApprovalReviewOutcome {
  if ("status" in settled) {
    if (settled.status === 404) return { kind: "legacy" };
    if (settled.status === 401 || settled.status === 403) return { kind: "denied" };
    return { kind: "failed" };
  }
  const { review } = settled;
  if (review === null || review === undefined) return { kind: "legacy" };
  return review.id === approvalId ? { kind: "review", review } : { kind: "failed" };
}

/** Still waiting, but its review offers no decision yet: worth reading again. */
export function reviewUndecidable(
  review: ToolActionReview | undefined,
): review is ToolActionReview {
  return (
    review?.status === "pending" &&
    !review.availableActions.includes("approve") &&
    !review.availableActions.includes("reject")
  );
}

/** One line of who an action reaches: people one by one, or plain text. */
export type ApprovalReachFact = ToolReviewReachFact;

/**
 * Who an action reaches and about what, in the card's words: the shared rules
 * over the review as this person reads it. When `complete` is false somebody
 * may be missing, and the surface must not offer Approve.
 */
export function approvalReach(review: ToolActionReview, t: OpenGeniText): ToolReviewReach {
  return toolReviewReach(wordedToolActionReview(review, t));
}

/** How much of an email's subject a row shows, so its sender always follows. */
const ROW_SUBJECT_LIMIT = 100;

/** Which emails or conversations an action works on, as its row's first facts. */
function sampleFacts(review: ToolActionReview, t: OpenGeniText): ApprovalReachFact[] {
  const { samples, sampleIcon } = reviewFacts(review);
  if (sampleIcon === "record") return [];
  const label = t(
    sampleIcon === "conversation" ? "toolActionReview.conversation" : "toolActionReview.email",
  );
  return samples.map(({ id, title, subtitle, unread }) => {
    const letters = [...title];
    const subject =
      letters.length > ROW_SUBJECT_LIMIT
        ? `${letters
            .slice(0, ROW_SUBJECT_LIMIT - 1)
            .join("")
            .trimEnd()}…`
        : title;
    return {
      // Read from the provider, so never clipped: the address stays with the name.
      path: `${TARGET_PATH}sample/${id}`,
      label,
      values: [unread || !subtitle ? subject : `${subject} · ${subtitle}`],
      people: false,
      about: true,
    };
  });
}

/** How much of a new chat's first message a row shows; the chat shows the rest. */
const ROW_MESSAGE_LIMIT = 240;

/** What an inbox row says and offers for what reading its review came to. */
export type InboxApprovalState = {
  facts: ApprovalReachFact[];
  /** How the first message of a chat the agent asks to start begins. */
  message?: string;
  /** What the card warns of or explains ("This can't be undone"). */
  consequence?: string;
  /** Why Approve isn't offered. */
  note?: string;
  /** What the row leaves out ("Read the message in the chat"); pressing it opens the chat. */
  more?: string;
  approve: "loading" | "offered" | "open-session" | "none";
  deny: boolean;
};

/**
 * What the row leaves out of an action it can approve, and the chat's card
 * shows: an email's message, or whatever else the action holds.
 */
function leftOutOfRow(
  review: ToolActionReview,
  facts: ApprovalReachFact[],
  t: OpenGeniText,
): string | undefined {
  const shown = new Set(facts.map((fact) => fact.path));
  const samples = review.samples ?? [];
  const named = samples.filter(({ id }) => shown.has(`${TARGET_PATH}sample/${id}`)).length;
  const selects = Math.max(review.selectionCount ?? 0, samples.length);
  // Every email it works on is named, so its IDs say nothing more.
  if (named > 0 && named === selects) for (const path of SELECTED_PATHS) shown.add(path);
  const leftOut =
    review.moreFields > 0 ||
    named < selects ||
    review.fields.some(
      (field) =>
        field.truncated ||
        (!shown.has(field.path) &&
          // The row's own line names the account that sends.
          field.path !== "/$email/from" &&
          field.count !== 0 &&
          !/^(None|0 fields)?$/.test(field.preview.trim())),
    );
  if (!leftOut) return undefined;
  return review.fields.some((field) => field.path.startsWith("/$email/"))
    ? t("approvalReach.readTheMessage")
    : t("approvalReach.seeWhatItChanges");
}

/**
 * One state for the web's and the phone's inbox row; `undefined` while the
 * review is read. `changed` when the person has changed the action and not
 * sent it yet: the review holds the agent's version, so the row shows none of
 * it and leaves approving to the chat.
 */
export function inboxApprovalState(
  outcome: ApprovalReviewOutcome | undefined,
  t: OpenGeniText,
  { changed = false }: { changed?: boolean | undefined } = {},
): InboxApprovalState {
  if (!outcome) return { facts: [], approve: "loading", deny: true };
  if (outcome.kind === "denied") {
    return {
      facts: [],
      note: t("approvalSurface.youDonTHaveAccess"),
      approve: "none",
      deny: false,
    };
  }
  if (outcome.kind !== "review") {
    return {
      facts: [],
      note: t("toolActionReview.couldnTLoadTheseDetails"),
      approve: "open-session",
      deny: true,
    };
  }
  const review = wordedToolActionReview(outcome.review, t);
  const reach = toolReviewReach(review);
  const { complete, unread } = reach;
  const facts = [...sampleFacts(review, t), ...reach.facts];
  const unreadSample = review.samples?.find((sample) => sample.unread)?.unread;
  if (review.status !== "pending") return { facts, approve: "none", deny: false };
  const warns = review.consequence?.trim();
  const starts = changed ? undefined : reviewFirstMessageLine(review, ROW_MESSAGE_LIMIT);
  const says = {
    ...(starts ? { message: starts } : {}),
    ...(warns ? { consequence: warns } : {}),
  };
  if (review.availableActions.length === 0) {
    return {
      facts,
      ...says,
      note: t("approvalSurface.thisActionCanTBeDecided"),
      approve: "open-session",
      deny: false,
    };
  }
  const deny = review.availableActions.includes("reject");
  if (!review.availableActions.includes("approve")) {
    return {
      facts,
      ...says,
      note: declineOnlyNote(review, t),
      approve: "open-session",
      deny,
    };
  }
  if (changed) {
    return {
      facts: [],
      ...says,
      note: t("approvalReach.youChangedThisEmail"),
      approve: "open-session",
      deny,
    };
  }
  if (!complete) {
    return {
      facts,
      ...says,
      note:
        unread.length > 0
          ? t("approvalReach.couldntLoadNames", { names: unread.join(", ") })
          : unreadSample
            ? t(
                unreadSample === "conversation"
                  ? "approvalReach.checkWhichConversation"
                  : "approvalReach.checkWhichEmail",
              )
            : review.approveOnCard
              ? t("approvalReach.seeWhatItChanges")
              : reach.facts.some((fact) => fact.people || isTargetFact(fact))
                ? t("approvalReach.someRecipientsArentShown")
                : t("approvalReach.couldntLoadTheRecipients"),
      approve: "open-session",
      deny,
    };
  }
  const more = leftOutOfRow(review, facts, t);
  return { facts, ...says, ...(more ? { more } : {}), approve: "offered", deny };
}

function declineOnlyNote(review: ToolActionReview, t: OpenGeniText): string {
  if (review.approvedBy !== "account_owner") return t("toolActionReview.theDetailsOfThisOlder");
  return review.accountOwnerLabel
    ? t("toolActionReview.onlyNameCanApprove", { name: review.accountOwnerLabel })
    : t("toolActionReview.onlyTheAccountOwnerCanApprove");
}

/**
 * What the review read from the provider: an event and its guests, a chat and
 * its members, an email and its sender. It may list people, so it is never clipped.
 */
export function isTargetFact(fact: Pick<ApprovalReachFact, "path">): boolean {
  return fact.path.startsWith(TARGET_PATH);
}

/** A longer list starts with this many recipients, and says how many more there are. */
const VISIBLE_RECIPIENTS = 3;

/** The recipients a row starts with. Never cut to hide just one name. */
export function shortRecipients(values: readonly string[]): { shown: string[]; more: number } {
  const shown =
    values.length > VISIBLE_RECIPIENTS + 1 ? values.slice(0, VISIBLE_RECIPIENTS) : [...values];
  return { shown, more: values.length - shown.length };
}

/** Quiet re-reads of a review that couldn't be loaded, or offers no decision yet. */
const REVIEW_RETRY_DELAYS_MS = [3_000, 10_000, 30_000];

/**
 * Read an inbox approval's review, and again a few times while it couldn't be
 * loaded or can't be decided yet. Returns what stops it.
 */
export function followApprovalReview(
  approvalId: string,
  read: () => Promise<ToolActionReview>,
  settled: (outcome: ApprovalReviewOutcome) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (index: number) => {
    const outcome = await read().then(
      (review) => approvalReviewOutcome(approvalId, { review }),
      (error: unknown) =>
        approvalReviewOutcome(approvalId, {
          status: (error as { status?: number } | null)?.status,
        }),
    );
    if (stopped) return;
    settled(outcome);
    const again =
      outcome.kind === "failed" || (outcome.kind === "review" && reviewUndecidable(outcome.review));
    const delay = REVIEW_RETRY_DELAYS_MS[index];
    if (again && delay !== undefined) timer = setTimeout(() => void attempt(index + 1), delay);
  };
  void attempt(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/**
 * The access an action's account still lacks, read before a surface without
 * the provider's consent step (the inbox) approves it: approving such an
 * action would use the decision up on a call that is sure to fail. Null when
 * nothing is missing, or when the server keeps no review of the action.
 */
export async function approvalAccessMissing(
  client: {
    getToolActionReview: (
      workspaceId: string,
      sessionId: string,
      approvalId: string,
    ) => Promise<ToolActionReview>;
  },
  approval: { workspaceId: string; sessionId: string; approvalId: string },
): Promise<ApprovalAccessNeeded | null> {
  try {
    const review = await client.getToolActionReview(
      approval.workspaceId,
      approval.sessionId,
      approval.approvalId,
    );
    return review.accessNeeded ?? null;
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return null;
    throw error;
  }
}

/**
 * Which bulk decisions include an approval: exactly the buttons its own card
 * offers without asking for anything more. `outcome` is undefined while its
 * review is still being read, which includes it in neither.
 */
export function bulkApprovalDecisions(
  approval: PendingApproval,
  review: { loader: boolean; outcome?: ApprovalReviewOutcome | undefined },
  /** Access the person already allowed here since the review was read. */
  accessAllowed: (access: ApprovalAccessNeeded) => boolean = () => false,
): { approve: boolean; reject: boolean } {
  // A server's question is answered on its own card; it can only be declined in bulk.
  if (approval.elicitation) return { approve: false, reject: true };
  const recoverable = approval.arguments !== undefined;
  if (!review.loader) return { approve: recoverable, reject: true };
  const outcome = review.outcome;
  if (!outcome || outcome.kind === "denied") return { approve: false, reject: false };
  if (outcome.kind === "legacy") return { approve: recoverable, reject: true };
  if (outcome.kind === "failed") return { approve: false, reject: true };
  const saved = outcome.review;
  if (saved.status !== "pending") return { approve: false, reject: false };
  return {
    // Access its account lacks is asked for on the action's own card.
    approve:
      saved.availableActions.includes("approve") &&
      (!saved.accessNeeded || accessAllowed(saved.accessNeeded)),
    reject: saved.availableActions.includes("reject"),
  };
}

/**
 * Whether a stack of waiting actions offers Approve all. Never while any of
 * their reviews says its action can't be undone or reaches outside
 * (`consequenceKind`): each of those is approved on its own card. A host's
 * `allowApproveAll` can only hide it further (`false` hides it always).
 * Decline all is unaffected.
 */
export function approveAllOffered(
  outcomes: Iterable<ApprovalReviewOutcome | undefined>,
  allowApproveAll = true,
): boolean {
  if (!allowApproveAll) return false;
  for (const outcome of outcomes) {
    if (outcome?.kind === "review" && outcome.review.consequenceKind !== undefined) return false;
  }
  return true;
}

/**
 * The action a bulk run decides next, as the person saw it when they pressed
 * Approve all or Decline all: `undefined` once it has gone from `waiting` or
 * changed in any way since (its arguments, its question), so a run never
 * decides something nobody reviewed.
 */
export function unchangedApproval(
  seen: PendingApproval,
  waiting: readonly PendingApproval[],
): PendingApproval | undefined {
  const current = waiting.find((approval) => approval.id === seen.id);
  return current && dequal(current, seen) ? current : undefined;
}

/** A tool's readable name: "batch_modify_messages" → "Modify messages". */
export function formatApprovalToolName(t: OpenGeniText, name: string): string {
  return name.includes("__") || /^[a-f0-9]{64}$/.test(name) || builtInToolStep(name)
    ? toolDisplayName(t, name, undefined, "running")
    : humanToolName(name.replaceAll("_", " ").replaceAll(".", " › "));
}

/** "batch modify messages" → "Modify messages": how a call is grouped is not what it does. */
function humanToolName(name: string): string {
  const phrase = name.replace(/^batch\s+/i, "").trim();
  return phrase ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : name;
}

/** The tool the approval is for, as the runtime displays it. */
export function approvalToolName(approval: PendingApproval): string {
  return approval.display?.toolName ?? approval.name;
}

/**
 * An app action's card asks the person a plain question ("Invite … to your
 * organization?"), so its buttons answer it: Allow or Cancel. Null for other
 * tools, which keep the host's approve and decline words.
 */
export function approvalAnswerLabels(
  t: OpenGeniText,
  toolName: string,
): { approve: string; reject: string } | null {
  return toolName === APP_ACTION_TOOL_NAME
    ? { approve: t("approvalSurface.allow"), reject: t("approvalSurface.cancel") }
    : null;
}

/**
 * The facts the server read about what an app action changes, carried beside
 * the approval's display (`targetFacts`), bounded as the review saves them.
 */
function approvalTargetFacts(approval: PendingApproval): {
  targetFacts?: Array<{ label: string; value: string }>;
} {
  const raw = approval.raw;
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { targetFacts?: unknown }).targetFacts)
      ? ((raw as { targetFacts: unknown[] }).targetFacts as unknown[])
      : [];
  const targetFacts = list.slice(0, 12).flatMap((fact) => {
    const { label, value } = (fact ?? {}) as { label?: unknown; value?: unknown };
    return typeof label === "string" &&
      typeof value === "string" &&
      label.trim() &&
      value.trim() &&
      label.length <= 64 &&
      value.length <= 256
      ? [{ label: label.trim(), value: value.trim() }]
      : [];
  });
  return targetFacts.length > 0 ? { targetFacts } : {};
}

/**
 * The review a pending approval shows from its own arguments, before (or
 * without) the server's versioned review. It never changes what is approved.
 */
export function pendingApprovalReview(
  approval: PendingApproval,
  options: {
    formatToolName: (name: string) => string;
    approveLabel: string;
    /** While loading, use the host's words and account without deriving facts from the call. */
    titleOnly?: { t: OpenGeniText; hasHostFormatter: boolean } | undefined;
  },
): ToolActionReview {
  const toolName = approvalToolName(approval);
  const { titleOnly, formatToolName } = options;
  const args = titleOnly ? undefined : approval.arguments;
  // A host formatter can localize a supplied title. The SDK's default humanizer
  // cannot, so it must not replace a title the runtime already supplied.
  const hostTitle =
    titleOnly &&
    (toolActionTitle(titleOnly.t, toolName) ??
      (titleOnly.hasHostFormatter ? formatToolName(toolName).trim() : undefined));
  const context = {
    kind: "generic" as const,
    title:
      hostTitle ||
      ((titleOnly
        ? toolActionTitleInWords(titleOnly.t, toolName, approval.display?.title)
        : approval.display?.title) ??
        (titleOnly ? formatApprovalToolName(titleOnly.t, toolName) : formatToolName(toolName))),
    ...(!titleOnly && approvalTargetFacts(approval)),
  };
  // The host's approve word is given here, so the plain default's code is not kept.
  const { approveLabelCode: _plainDefault, ...action } = toolReviewAction(toolName, args, context);
  return {
    version: 1,
    id: approval.id,
    actionDigest: "",
    revision: "legacy",
    status: "pending",
    ...action,
    toolName,
    ...(approval.display?.accountLabel ? { accountLabel: approval.display.accountLabel } : {}),
    ...toolReviewFields(args, context, toolName),
    reason: "",
    createdAt: "",
    updatedAt: "",
    approveLabel: options.approveLabel,
    availableActions: approval.arguments === undefined ? [] : ["approve", "reject"],
    detailsAvailable: args !== undefined,
  };
}
