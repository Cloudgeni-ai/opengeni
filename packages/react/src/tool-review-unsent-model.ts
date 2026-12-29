// A person's own version of an email that never went out, because the action
// was decided or changed first. Kept outside the card, which is gone by then.
// Renderer-neutral, shared by the web and React Native cards; no DOM here.
import type { ToolActionReview } from "@opengeni/sdk";
import { editableEmailToolSends } from "@opengeni/contracts/tool-review-text";
import { useMemo, useSyncExternalStore } from "react";
import type { OpenGeniText } from "./messages/runtime";
import { forgetOnSignOut } from "./sign-out-memory";

/** What happened to the email instead of the person's version of it. */
export type ToolReviewUnsentOutcome =
  /** Another person's or another device's version was approved. */
  | "edited"
  /** The agent's version was approved. */
  | "original"
  | "declined"
  /** It was withdrawn or changed, or the server couldn't be asked. */
  | "changed";

export type ToolReviewUnsent = {
  /** The action's id. */
  id: string;
  /** The chat it is told in. */
  scope: string | undefined;
  outcome: ToolReviewUnsentOutcome;
  /** The action as it stands now, when it could be read. */
  review: ToolActionReview | null;
  /**
   * The draft of a decision card, not an email that waited for approval: whose version
   * it was. Only their own cards tell of it, since an app can hold several accounts.
   */
  cardOf?: string | undefined;
  /** What the person wrote, field by field as they changed it, for them to copy. */
  mine?: readonly ToolReviewUnsentField[] | undefined;
};

export type ToolReviewUnsentField = {
  field: "to" | "cc" | "bcc" | "subject" | "body";
  text: string;
};

/** The oldest goes first; nobody reads more than a few of these. */
const UNSENT_KEPT = 20;

let unsent: readonly ToolReviewUnsent[] = [];
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = () => unsent;
function replace(next: readonly ToolReviewUnsent[]): void {
  unsent = next;
  for (const listener of listeners) listener();
}

export function addUnsentToolReview(entry: ToolReviewUnsent): void {
  replace([...unsent.filter(({ id }) => id !== entry.id), entry].slice(-UNSENT_KEPT));
}

export function dismissUnsentToolReview(id: string): void {
  if (unsent.some((entry) => entry.id === id)) replace(unsent.filter((entry) => entry.id !== id));
}

/** This person signs out: what they wrote on a card's draft goes with them. */
export function forgetUnsentToolReviews(cardOf: string): void {
  if (unsent.some((entry) => entry.cardOf === cardOf))
    replace(unsent.filter((entry) => entry.cardOf !== cardOf));
}

/** Forget everything, as when the person signs out on the web. */
export function clearUnsentToolReviews(): void {
  replace([]);
}
forgetOnSignOut(clearUnsentToolReviews);

/**
 * The versions that weren't sent, oldest first: those told in the chat
 * `scope`, or every one without it. While the action still waits on its card
 * (`waiting`) and nobody knows what became of it, the card itself says so.
 * What was written on a card is told where that person's cards are (`cardsOf`).
 */
export function useUnsentToolReviews({
  scope,
  waiting,
  cardsOf,
}: {
  scope?: string | undefined;
  cardsOf?: string | undefined;
  waiting?: readonly string[] | undefined;
} = {}): readonly ToolReviewUnsent[] {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(
    () =>
      all.filter(
        (entry) =>
          (scope === undefined || entry.scope === scope) &&
          (entry.cardOf === undefined || entry.cardOf === cardsOf) &&
          (entry.review !== null || !waiting?.includes(entry.id)),
      ),
    [all, cardsOf, scope, waiting],
  );
}

/** What the notice says, in the card's words. */
export function unsentToolReviewText(
  t: OpenGeniText,
  { cardOf, outcome, review }: Pick<ToolReviewUnsent, "cardOf" | "outcome" | "review">,
): { title: string; line: string } {
  const line = (() => {
    switch (outcome) {
      case "edited":
        return t("toolActionReview.unsent.edited");
      case "original":
        return t("toolActionReview.unsent.original");
      case "declined":
        return t("toolActionReview.unsent.declined");
      case "changed":
        return t("toolActionReview.unsent.changed");
    }
  })();
  return {
    title: cardOf
      ? t("decisionCards.draftNotSent")
      : review?.toolName !== undefined && !editableEmailToolSends(review.toolName)
        ? t("toolActionReview.unsent.notSaved")
        : t("toolActionReview.unsent.notSent"),
    line,
  };
}

const COPY_LABELS = {
  to: "toolActionReview.edit.to",
  cc: "toolActionReview.edit.cc",
  bcc: "toolActionReview.edit.bcc",
  subject: "toolActionReview.edit.subject",
} as const;

/**
 * The person's own words for the clipboard: the one thing they changed as it
 * is, or each with its name and the message last. Empty when nothing is left
 * to copy.
 */
export function unsentToolReviewCopyText(
  t: OpenGeniText,
  { mine = [] }: Pick<ToolReviewUnsent, "mine">,
): string {
  const written = mine.filter(({ text }) => text.trim() !== "");
  if (written.length === 1) return written[0]!.text;
  const head = written.flatMap(({ field, text }) =>
    field === "body" ? [] : [`${t(COPY_LABELS[field])}: ${text}`],
  );
  const body = written.find(({ field }) => field === "body")?.text;
  return [head.join("\n"), ...(body === undefined ? [] : [body])].join("\n\n");
}

/** The email that was approved instead, without anything to decide; null when none was. */
export function approvedInstead({ outcome, review }: ToolReviewUnsent): ToolActionReview | null {
  if (!review || (outcome !== "edited" && outcome !== "original")) return null;
  const { consequence: _, consequenceKind: _kind, samples: _samples, ...rest } = review;
  return {
    ...rest,
    // Only what the email says; its own row in the chat tells how it went.
    status: "pending",
    fields: review.fields.filter((field) => field.path.startsWith("/$email/")),
    moreFields: 0,
    effects: [],
    reason: "",
    availableActions: [],
    detailsAvailable: false,
  };
}
