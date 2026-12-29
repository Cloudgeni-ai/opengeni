/* ----------------------------------------------------------------------------
   Decision card actions row harness.

   Every arrangement of the shared actions row (an approval's pair, a
   question's default and inline rows) in a real decision card, with short and
   long leads and labels. `window.decisionActions.measure(width)` lays every
   card out at that width and returns the painted rectangles, so the browser
   test can sweep the row breakpoint. `case=<name>` shows one card, `width=N`
   sets its starting width and `theme=dark` or `theme=light` the theme.
   `host=<color>` puts the cards in a chat on a host page of that background
   instead, and `window.decisionActions.ink(name)` returns a review's text as
   it is painted there.
   -------------------------------------------------------------------------- */
import type { ToolActionReview } from "@opengeni/sdk";
import { useRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  DecisionActions,
  DecisionButton,
  decisionCardClass,
  decisionCardPad,
} from "../src/components/decision-card";
import { ToolActionReviewCard } from "../src/components/tool-action-review";
import { HOST_THEME_ROOT_ATTRIBUTE, useHostTheme } from "../src/lib/host-theme";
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
type Rgb = [number, number, number];
type Ink = { color: Rgb; ground: Rgb; size: string };
declare global {
  interface Window {
    decisionActions?: {
      measure: (width: number) => DecisionActionsMeasure[];
      /** The reason beside the buttons, and the card's own body text. */
      ink: (name: string) => { reason: Ink; body: Ink };
    };
  }
}

const params = new URLSearchParams(location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const host = params.get("host");
if (!host) document.documentElement.dataset.ogTheme = theme;
document.body.style.background = host ?? (theme === "dark" ? "#141414" : "#f4f4f5");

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
  consequence: "Nothing is sent or changed.",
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
const REVIEW_LONG_WORD_CASE = "review-reject-reason-long-word";
cases[REVIEW_LONG_WORD_CASE] = (
  <ToolActionReviewCard
    review={{
      ...review,
      reason: `The account no longer allows this. Its owner can turn it on again under ${"notification-".repeat(12)}settings`,
    }}
    onReject={() => undefined}
  />
);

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

const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
/** A computed color as painted, whatever notation it is in. */
function painted(value: string): Rgb {
  canvas.fillStyle = value;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}
function inkOf(text: Element, card: Element): Ink {
  const { color, fontSize } = getComputedStyle(text);
  return {
    color: painted(color),
    ground: painted(getComputedStyle(card).backgroundColor),
    size: fontSize,
  };
}

window.decisionActions = {
  ink: (name) => {
    const card = document.querySelector(`[data-case="${name}"] article`)!;
    return {
      reason: inkOf(card.querySelector("[data-og-decision-pair] span")!, card),
      body: inkOf(card.querySelector("[data-og-review-consequence] > div")!, card),
    };
  },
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

/** The chat's own root on a host page, as an embedded chat resolves it. */
function HostedChat({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const hosted = useHostTheme(root, {});
  return (
    <div
      ref={root}
      className="og-root bg-og-bg"
      {...{ [HOST_THEME_ROOT_ATTRIBUTE]: "" }}
      data-og-theme={hosted.attribute}
      style={hosted.style}
    >
      {children}
    </div>
  );
}

const cards = (
  <main style={{ padding: 24, display: "grid", gap: 24, justifyItems: "start" }}>
    {shown.map(([name, row]) => (
      <div key={name} data-case={name} style={{ width: Number(params.get("width") ?? 640) }}>
        {name === REVIEW_CASE || name === REVIEW_LONG_WORD_CASE ? (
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
  </main>
);
createRoot(document.getElementById("root")!).render(
  host ? <HostedChat>{cards}</HostedChat> : cards,
);
