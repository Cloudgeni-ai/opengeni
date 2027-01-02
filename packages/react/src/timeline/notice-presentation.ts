import { formatClockTime } from "../lib/clock-time";
import { formatElapsed } from "./turn-summary-model";
import type { NoticeItem } from "./types";
import { durationBetween } from "./work-presentation";
import { type OpenGeniText } from "../messages/runtime";
import { toolActionTitleInWords } from "../tool-action-wording";

/** An approval notice that no longer waits, answered or not. */
export function noticeIsResolvedApproval(
  item: Pick<NoticeItem, "approval" | "resolvedAt">,
): boolean {
  return Boolean(item.resolvedAt && item.approval);
}

/**
 * A resolved approval wait with a recorded answer. One that ended without
 * any (the turn moved on before it was answered) is resolved but not
 * answered, and never reads as the person's response.
 */
export function noticeApprovalAnswered(
  item: Pick<NoticeItem, "approval" | "resolvedAt" | "approvalActions" | "unmatchedDecision">,
): boolean {
  return (
    noticeIsResolvedApproval(item) &&
    (item.unmatchedDecision !== undefined ||
      (item.approvalActions ?? []).some((action) => action.decision !== undefined))
  );
}

/**
 * What an approval asked, as history: its question without the question mark
 * or anything after it ("Remove the Gmail connection for anna@example.com?
 * …" → "Remove the Gmail connection for anna@example.com"). A quoted name
 * (“…”) keeps its own punctuation.
 */
export function approvalHistoryTitle(title: string): string {
  // A question cut short lost its own "?": an earlier one is a name's.
  if (title.trimEnd().endsWith("…")) return title.trim();
  let quoted = 0;
  let end = -1;
  for (let index = 0; index < title.length; index += 1) {
    const char = title[index];
    if (char === "“") quoted += 1;
    else if (char === "”") quoted = Math.max(0, quoted - 1);
    // The question ends at the last "?" that ends the title or starts
    // another sentence, so a "?" inside a name doesn't cut it short.
    else if (char === "?" && quoted === 0 && /^(\s+\p{Lu}|\s*$)/u.test(title.slice(index + 1)))
      end = index;
  }
  return (end < 0 ? title : title.slice(0, end)).trim();
}

type ApprovalAction = NonNullable<NoticeItem["approvalActions"]>[number];

/**
 * "Added: 2 Oct 2026, 10:12 UTC": the first of this action's facts whose
 * value differs from every other alike action's, or undefined when none do.
 */
function tellingFact(action: ApprovalAction, alike: ApprovalAction[]): string | undefined {
  const valueOf = (other: ApprovalAction, label: string) =>
    other.facts?.find((fact) => fact.label === label)?.value;
  const fact = action.facts?.find((candidate) =>
    alike.every((other) => other === action || valueOf(other, candidate.label) !== candidate.value),
  );
  return fact ? `${fact.label}: ${fact.value}` : undefined;
}

/**
 * A resolved approval notice reads as history, saying what the person
 * decided for each action whose answer is known, one line each: "You
 * approved “Remove the Gmail connection for anna@example.com”." Actions it
 * asked about without a recorded answer are left out; with none answered it
 * reads "Not answered.". Two that would read the same get the first fact that
 * tells them apart: "(Added: 2 Oct 2026, 10:12 UTC)". One whose decision says
 * what the app's card showed names the first three facts.
 */
export function noticeDisplayText(
  t: OpenGeniText,
  item: Pick<
    NoticeItem,
    "text" | "approval" | "resolvedAt" | "approvalActions" | "unmatchedDecision"
  >,
): string {
  if (!noticeIsResolvedApproval(item)) return item.text;
  const actions = item.approvalActions ?? [];
  const decided = actions.filter((action) => action.decision !== undefined);
  const said = (action: ApprovalAction) =>
    action.declinedSaying
      ? ` ${t("timeline.noticePresentation.youSaid", { words: action.declinedSaying })}`
      : "";
  if (decided.length === 0) {
    // Answered by a decision that named none of its actions (an older
    // request): say only that it was answered, and by whom.
    if (item.unmatchedDecision === "automatic")
      return t("timeline.noticePresentation.declinedAutomatically");
    if (item.unmatchedDecision === "person")
      return t("timeline.noticePresentation.youRespondedToThisApproval");
    // No answer was recorded (the turn moved on without one).
    return t("timeline.noticePresentation.notAnswered");
  }
  // Each answered action, by what it asked, in the host's words when it named the action.
  const titleOf = (action: ApprovalAction) =>
    toolActionTitleInWords(t, action.toolName, action.title ?? undefined);
  if (decided.every((action) => titleOf(action))) {
    const titled = decided.map((action) => ({
      action,
      title: approvalHistoryTitle(titleOf(action)!),
    }));
    const line = ({ action, title }: (typeof titled)[number]) => {
      const alike = titled.filter((other) => other.title === title).map((other) => other.action);
      // Alike requests asked at different times have a line each, so what the
      // app's card showed is named even when nothing here reads the same.
      const detail = action.factsShown
        ? action.facts
            ?.slice(0, 3)
            .map((fact) => `${fact.label}: ${fact.value}`)
            .join(" · ")
        : alike.length > 1
          ? tellingFact(action, alike)
          : undefined;
      if (detail)
        return action.decision === "approve"
          ? t("timeline.noticePresentation.youApprovedTitleWithDetail", { title, detail })
          : action.decision === "reject"
            ? t("timeline.noticePresentation.youRejectedTitleWithDetail", { title, detail })
            : t("timeline.noticePresentation.declinedAutomaticallyTitleWithDetail", {
                title,
                detail,
              });
      return action.decision === "approve"
        ? t("timeline.noticePresentation.youApprovedTitle", { title })
        : action.decision === "reject"
          ? t("timeline.noticePresentation.youRejectedTitle", { title })
          : t("timeline.noticePresentation.declinedAutomaticallyTitle", { title });
    };
    return titled.map((each) => `${line(each)}${said(each.action)}`).join("\n");
  }
  return `${countedDecisions(t, decided)}${decided.map(said).join("")}`;
}

/** Answered actions that can't all be named: how many went which way. */
function countedDecisions(t: OpenGeniText, decided: readonly ApprovalAction[]): string {
  // Declined by Opengeni rather than the person: never say "You".
  const automatic = decided.filter((action) => action.decision === "automatic_reject").length;
  if (automatic === decided.length) return t("timeline.noticePresentation.declinedAutomatically");
  if (automatic > 0) return t("timeline.noticePresentation.youRespondedToThisApproval");
  const approved = decided.filter((action) => action.decision === "approve").length;
  const rejected = decided.length - approved;
  if (decided.length === 1)
    return approved === 1
      ? t("timeline.noticePresentation.youApprovedThis")
      : t("timeline.noticePresentation.youRejectedThis");
  if (rejected === 0)
    return t("timeline.noticePresentation.youApprovedActions", { count: approved });
  if (approved === 0)
    return t("timeline.noticePresentation.youRejectedActions", { count: rejected });
  return t("timeline.noticePresentation.youApprovedAndRejected", { approved, rejected });
}

/** Notice pill tone: failures stay red, an open wait keeps the waiting hue. */
export function noticeTone(
  item: Pick<NoticeItem, "tone" | "resolvedAt">,
): "failed" | "waiting" | "neutral" {
  return item.tone === "failed"
    ? "failed"
    : item.tone === "waiting" && !item.resolvedAt
      ? "waiting"
      : "neutral";
}

/**
 * Plain-text summary of a recorded agent wait, as web's quiet disclosure reads
 * it: "Waited for 2 agents · 3m 5s" once later input ended the wait, otherwise
 * "Waiting · since 10:32" (with the date on a later day).
 */
export function recordedWaitSummaryText(
  t: OpenGeniText,
  item: Pick<NoticeItem, "occurredAt" | "waitingAgents" | "waitEndedAt">,
  now: Date = new Date(),
): string {
  const agents = item.waitingAgents ?? 0;
  const waitedMs = item.waitEndedAt
    ? durationBetween(item.occurredAt, item.waitEndedAt)
    : undefined;
  if (waitedMs !== undefined) {
    const elapsed = formatElapsed(t, waitedMs);
    return agents > 0
      ? t("timeline.noticePresentation.waitedForAgentsElapsed", { count: agents, elapsed })
      : t("timeline.noticePresentation.waitedElapsed", { elapsed });
  }
  const started = new Date(item.occurredAt);
  const since =
    started.toDateString() === now.toDateString()
      ? formatClockTime(t, item.occurredAt)
      : started.toLocaleString(t.locale, { dateStyle: "medium", timeStyle: "short" });
  if (item.waitEndedAt)
    return agents > 0
      ? t("timeline.noticePresentation.waitedForAgentsSince", { count: agents, since })
      : t("timeline.noticePresentation.waitedSince", { since });
  return agents > 0
    ? t("timeline.noticePresentation.waitingForAgentsSince", { count: agents, since })
    : t("timeline.noticePresentation.waitingSince", { since });
}
