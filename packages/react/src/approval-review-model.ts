// What a pending tool approval says to the person before they decide: a
// readable title, the account it acts on, its plain consequence and its
// fields, with the answer buttons in their words. Renderer-neutral, so the
// web approval card and the React Native one read the same; no DOM here.
import { toolReviewAction, toolReviewFields, type ToolActionReview } from "@opengeni/sdk";
import { decodeReviewArguments } from "@opengeni/contracts/tool-review-presentation";
import { dequal } from "dequal";
import { useEffect, useRef, useState } from "react";
import type { PendingApproval } from "./approvals";
import type { OpenGeniText } from "./messages/runtime";
import { toolDisplayName } from "./timeline/tool-display-name";
import { builtInToolStep } from "./timeline/tool-steps";
import { toolActionTitle } from "./tool-action-wording";

export { accessNeededWording } from "./auth-needed-presentation";

/** The tool a settings-through-chat action calls; its card asks a plain question. */
export const APP_ACTION_TOOL_NAME = "admin_action_call";

/** Fields that only identify the selection; the count, examples and details cover them. */
const SELECTION_PATHS = new Set([
  "/messageIds",
  "/messageId",
  "/threadId",
  "/addLabelIds",
  "/removeLabelIds",
  "/labelIds",
]);
/** Only shorten a review when the full set is one tap away in Details. */
export const VISIBLE_REVIEW_FIELDS = 6;
/** A card names at most this many of the records an action acts on. */
export const VISIBLE_REVIEW_SAMPLES = 3;
/** Long text on a card (a value, the consequence) shows this many lines, then "Show all". */
export const REVIEW_CLAMP_LINES = 6;
/** An email's text is what the person approves, so far more of it shows at once. */
const REVIEW_MESSAGE_CLAMP_LINES = 16;
/** How many lines a field's value shows before "Show all". */
export function reviewFieldLines(field: { path: string }): number {
  return field.path === "/$email/textBody" || field.path === "/$email/htmlBody"
    ? REVIEW_MESSAGE_CLAMP_LINES
    : REVIEW_CLAMP_LINES;
}

/** The small icon beside each named record: chosen by what kind of records they are. */
export type ReviewSampleIcon = "mail" | "conversation" | "record";
/** The icon of the consequence line: a warning for some kinds, otherwise a plain note. */
export type ReviewConsequenceIcon = "irreversible" | "external" | "note";

export function reviewSampleIcon(
  review: Pick<ToolActionReview, "selectionKind">,
): ReviewSampleIcon {
  return review.selectionKind === "messages"
    ? "mail"
    : review.selectionKind === "threads"
      ? "conversation"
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
      : review.fields.find((field) =>
          ["/messageIds", "/messageId", "/threadId"].includes(field.path),
        );
  const fields = selection
    ? review.fields.filter((field) => !SELECTION_PATHS.has(field.path))
    : review.fields;
  // Every part of an email is what the person approves: none waits in Details.
  const shown = review.detailsAvailable
    ? fields.filter(
        (field, index) => index < VISIBLE_REVIEW_FIELDS || field.path.startsWith("/$email/"),
      )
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

/** What one read of an approval's review settled to, as its card shows it. */
export type ApprovalReviewOutcome =
  | { kind: "review"; review: ToolActionReview }
  | { kind: "legacy" }
  | { kind: "denied" }
  | { kind: "failed" };

/** One thing a waiting action does, as an inbox row names it ("To: kari@example.com"). */
export type ApprovalSummaryLine = { label?: string | undefined; value: string };

/**
 * What a waiting action would do, for a surface that shows a row instead of a
 * card: the records it acts on and the fields its card shows. Approving from a
 * row then approves something the person has seen.
 */
export function approvalSummary(t: OpenGeniText, review: ToolActionReview): ApprovalSummaryLine[] {
  const facts = reviewFacts(review);
  return [
    ...facts.samples.map((sample) => ({
      value: [sample.title, sample.subtitle].filter(Boolean).join(" · "),
    })),
    ...(facts.moreSamples > 0
      ? [
          {
            value: `${t("toolActionReview.and")} ${facts.moreSamples.toLocaleString(t.locale)} ${t("toolActionReview.more")}`,
          },
        ]
      : []),
    ...facts.effects.map((effect) => ({ value: effect })),
    ...facts.shown.map((field) => ({
      label: field.label,
      value: field.protected ? t("toolActionReview.hidden") : field.preview.trim(),
    })),
  ].filter((line) => line.value !== "");
}

/** What an inbox row shows of a waiting action before it is read whole in its chat. */
const ROW_LINES = 8;
const ROW_VALUE_CHARS = 280;
const ROW_VALUE_LINES = 6;

/**
 * `approvalSummary` cut to a row's size. `cut` says that something the person
 * would approve isn't in these lines: the row says so, and its Approve opens
 * the chat, where all of it can be read.
 */
export function approvalRowSummary(
  t: OpenGeniText,
  review: ToolActionReview,
): { lines: ApprovalSummaryLine[]; cut: boolean } {
  const whole = approvalSummary(t, review);
  const facts = reviewFacts(review);
  // What the review itself left out: text the server shortened, or fields it only counts.
  let cut =
    whole.length > ROW_LINES ||
    facts.hiddenFields > 0 ||
    facts.shown.some((field) => field.truncated && !field.protected);
  const lines = whole.slice(0, ROW_LINES).map((line) => {
    const start = line.value.split("\n").slice(0, ROW_VALUE_LINES).join("\n");
    const letters = [...start];
    if (start === line.value && letters.length <= ROW_VALUE_CHARS) return line;
    cut = true;
    return { ...line, value: `${letters.slice(0, ROW_VALUE_CHARS).join("").trimEnd()}…` };
  });
  return { lines, cut };
}

/** An approval listed outside its chat: the listed row's id and where its review is. */
export type ListedApproval = {
  id: string;
  workspaceId: string;
  sessionId: string;
  approvalId: string;
};

/**
 * The reviews of approvals listed outside their chats (the inbox), by row id,
 * each read once. A row whose review can't be read, or has none, stays
 * absent: it still names the action and opens its chat.
 */
export function useListedApprovalReviews(
  client: {
    getToolActionReview?:
      | ((workspaceId: string, sessionId: string, approvalId: string) => Promise<ToolActionReview>)
      | undefined;
  },
  approvals: readonly ListedApproval[],
): Readonly<Record<string, ToolActionReview>> {
  const [held, setHeld] = useState<{
    client: unknown;
    reviews: Readonly<Record<string, ToolActionReview>>;
  }>({ client, reviews: {} });
  const asked = useRef<{ client: unknown; ids: Set<string> }>({ client, ids: new Set() });
  useEffect(() => {
    if (asked.current.client !== client) asked.current = { client, ids: new Set() };
    const { ids } = asked.current;
    for (const approval of approvals) {
      if (!client.getToolActionReview || ids.has(approval.id)) continue;
      ids.add(approval.id);
      client
        .getToolActionReview(approval.workspaceId, approval.sessionId, approval.approvalId)
        .then((review) => {
          // A reused call id can return an earlier turn's review, which no longer waits.
          if (asked.current.client !== client || review.status !== "pending") return;
          setHeld((current) => ({
            client,
            reviews: {
              ...(current.client === client ? current.reviews : {}),
              [approval.id]: review,
            },
          }));
        })
        .catch(() => undefined);
    }
  }, [client, approvals]);
  return held.client === client ? held.reviews : NO_REVIEWS;
}

const NO_REVIEWS: Readonly<Record<string, ToolActionReview>> = {};

/** Access an action's account lacks, which approving asks its provider for first. */
export type ApprovalAccessNeeded = NonNullable<ToolActionReview["accessNeeded"]>;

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
 * Whether access a review asked for was since allowed on the same account. A
 * review is read once, so after the first consent the other waiting actions
 * on that account no longer ask the provider again.
 */
export function accessAlreadyAllowed(
  access: ApprovalAccessNeeded,
  allowed: Readonly<Record<string, readonly string[]>>,
): boolean {
  const scopes = allowed[access.connectionId];
  return scopes !== undefined && access.scopes.every((scope) => scopes.includes(scope));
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
      (approval.display?.title ??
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
