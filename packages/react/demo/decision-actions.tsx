/* ----------------------------------------------------------------------------
   Decision card actions row harness.

   Every arrangement of the shared actions row (an approval's pair, a
   question's default and inline rows) in a real decision card, with short and
   long leads and labels. `window.decisionActions.measure(width)` lays every
   card out at that width and returns the painted rectangles, so the browser
   test can sweep the row breakpoint. `case=<name>` shows one card, `width=N`
   sets its starting width and `theme=dark` or `theme=light` the theme.
   -------------------------------------------------------------------------- */
import type { ToolActionReview } from "@opengeni/sdk";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  DecisionActions,
  DecisionButton,
  decisionCardClass,
  decisionCardPad,
} from "../src/components/decision-card";
import { ToolActionReviewCard } from "../src/components/tool-action-review";
import "@opengeni/react/compiled.css";

type Rect = { left: number; right: number; top: number; bottom: number };
export type DecisionActionsMeasure = {
  name: string;
  /** The room inside the card's padding. */
  room: Rect;
  /** Every painted line of the lead's text. */
  lead: Rect[];
  buttons: Array<{ label: string; box: Rect; text: Rect[] }>;
};
declare global {
  interface Window {
    decisionActions?: { measure: (width: number) => DecisionActionsMeasure[] };
  }
}

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.ogTheme = theme;
document.body.style.background = theme === "dark" ? "#141414" : "#f4f4f5";

const LONG_REASON =
  "This action can't be approved from here, because the connected account no longer allows it. Ask the person who owns the account to turn it on again, then ask for the change once more.";

const reason = (text: string) => (
  <span className="min-w-0 text-og-xs leading-relaxed text-og-fg-muted">{text}</span>
);
const details = (
  <button type="button" className="inline-flex min-h-8 items-center text-og-sm underline">
    Details
  </button>
);
const actions = (...labels: string[]) =>
  labels.map((label, index) => (
    <DecisionButton
      key={label}
      kind={index > 0 && index === labels.length - 1 ? "primary" : "secondary"}
      data-action=""
    >
      {label}
    </DecisionButton>
  ));

const cases: Record<string, ReactNode> = {
  "pair-reject": <DecisionActions pair>{actions("Decline")}</DecisionActions>,
  "pair-reject-short-lead": (
    <DecisionActions pair lead={reason("This action asks first.")}>
      {actions("Decline")}
    </DecisionActions>
  ),
  "pair-reject-long-lead": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Decline")}
    </DecisionActions>
  ),
  "pair-reject-details-long-lead": (
    <DecisionActions
      pair
      lead={
        <>
          {details}
          {reason(LONG_REASON)}
        </>
      }
    >
      {actions("Decline")}
    </DecisionActions>
  ),
  "pair-reject-long-label": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Genehmigungsanfrage ablehnen")}
    </DecisionActions>
  ),
  "pair-both": <DecisionActions pair>{actions("Decline", "Approve")}</DecisionActions>,
  "pair-both-details": (
    <DecisionActions pair lead={details}>
      {actions("Decline", "Approve")}
    </DecisionActions>
  ),
  "pair-both-details-label": (
    <DecisionActions pair lead={details}>
      {actions("Decline", "Create calendar event")}
    </DecisionActions>
  ),
  "pair-both-long-lead": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Decline", "Approve")}
    </DecisionActions>
  ),
  "pair-both-long-label": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Ablehnen", "Kalendereinladung verschicken")}
    </DecisionActions>
  ),
  "pair-both-long-labels": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Genehmigungsanfrage ablehnen", "Benachrichtigungseinstellungen aktualisieren")}
    </DecisionActions>
  ),
  "pair-three-long-lead": (
    <DecisionActions pair lead={reason(LONG_REASON)}>
      {actions("Decline", "Later", "Approve")}
    </DecisionActions>
  ),
  "default-both-lead": (
    <DecisionActions lead={details}>{actions("Decline", "Approve")}</DecisionActions>
  ),
  "default-long-lead": (
    <DecisionActions lead={reason(LONG_REASON)}>{actions("Decline", "Approve")}</DecisionActions>
  ),
  "default-three": (
    <DecisionActions lead={details}>
      {actions("Not now", "Choose another", "Connect")}
    </DecisionActions>
  ),
  "inline-lead": (
    <DecisionActions inline lead={details}>
      {actions("Back", "Next")}
    </DecisionActions>
  ),
  "inline-long-lead": (
    <DecisionActions inline lead={reason(LONG_REASON)}>
      {actions("Back", "Next")}
    </DecisionActions>
  ),
};

/** The real approval card for an action that can only be declined, with a host's reason. */
const review = {
  version: 1,
  id: "approval-1",
  actionDigest: "a".repeat(64),
  revision: "1",
  status: "pending",
  title: "Send the update to the team?",
  effects: [],
  fields: [],
  moreFields: 0,
  reason: LONG_REASON,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  approveLabel: "Send",
  availableActions: ["reject"],
  detailsAvailable: false,
} as ToolActionReview;
const REVIEW_CASE = "review-reject-long-reason";
cases[REVIEW_CASE] = <ToolActionReviewCard review={review} onReject={() => undefined} />;

const only = params.get("case");
const shown = Object.entries(cases).filter(([name]) => !only || name === only);

const rect = ({ left, right, top, bottom }: DOMRect): Rect => ({ left, right, top, bottom });
/** The painted lines of an element's own text, not its box. */
function textRects(element: Element): Rect[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const rects: Rect[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    rects.push(...[...range.getClientRects()].filter((line) => line.width > 0).map(rect));
  }
  return rects;
}

function setWidth(width: number) {
  for (const card of document.querySelectorAll<HTMLElement>("[data-case]"))
    card.style.width = `${width}px`;
}

window.decisionActions = {
  measure: (width) => {
    setWidth(width);
    return [...document.querySelectorAll<HTMLElement>("[data-case]")].map((card) => {
      const row = card.querySelector(
        "[data-og-decision-pair], [data-og-decision-inline], footer > div",
      )!;
      const buttons = [
        ...(row.matches("[data-og-decision-pair]")
          ? row.lastElementChild!.children
          : row.querySelectorAll("[data-action]")),
      ];
      const lead = [...row.children].find(
        (child) => !buttons.some((button) => child.contains(button)),
      );
      return {
        name: card.dataset.case!,
        room: rect(row.getBoundingClientRect()),
        lead: lead ? textRects(lead) : [],
        buttons: buttons.map((button) => ({
          label: button.textContent ?? "",
          box: rect(button.getBoundingClientRect()),
          text: textRects(button),
        })),
      };
    });
  },
};

createRoot(document.getElementById("root")!).render(
  <main style={{ padding: 24, display: "grid", gap: 24, justifyItems: "start" }}>
    {shown.map(([name, row]) => (
      <div key={name} data-case={name} style={{ width: Number(params.get("width") ?? 640) }}>
        {name === REVIEW_CASE ? (
          row
        ) : (
          <article className={decisionCardClass}>
            <h3 className={`m-0 pt-4 text-og-base font-semibold ${decisionCardPad}`}>
              Send the update to the team?
            </h3>
            <footer className={`py-4 ${decisionCardPad}`}>{row}</footer>
          </article>
        )}
      </div>
    ))}
  </main>,
);
