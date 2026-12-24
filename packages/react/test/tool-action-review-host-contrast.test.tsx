import { afterEach, expect, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/sdk";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

// Radix picks its layout-effect implementation at import time: load after the DOM exists.
const { ToolActionReviewCard } = await import("../src/components/tool-action-review");
const { STOCK_COLOR_TOKENS, contrastRatio, parseTokenColor, resolveHostThemeState } =
  await import("../src/lib/host-theme");

/*
 * A pending review that can only be declined, with a host's own plain reason
 * (no reasonCode), shows that reason beside Decline as its only explanation.
 * It has to stay readable on the card in a dark host theme, whose surfaces are
 * blended from the host's own background and can sit closer to the secondary
 * text than the stock dark surfaces do.
 */

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  document.body.innerHTML = "";
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

const REASON = "Only you can turn this connector back on.";
const review = {
  version: 1,
  id: "approval-1",
  actionDigest: "digest",
  revision: "revision-1",
  status: "pending",
  title: "Post a message to the channel",
  accountLabel: "team@example.test",
  effects: [],
  samples: [],
  fields: [],
  moreFields: 0,
  reason: REASON,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  approveLabel: "Post",
  availableActions: ["reject"],
  detailsAvailable: false,
} as unknown as ToolActionReview;

type Rgb = { r: number; g: number; b: number };
const color = (value: string): Rgb => parseTokenColor(value)!;
const stock = (token: string, theme: "dark" | "light") =>
  color(STOCK_COLOR_TOKENS[token]![theme === "dark" ? 0 : 1]);
/** `color-mix(in srgb, top percent%, bottom)`. */
const mix = (top: Rgb, percent: number, bottom: Rgb): Rgb => ({
  r: Math.round((top.r * percent + bottom.r * (100 - percent)) / 100),
  g: Math.round((top.g * percent + bottom.g * (100 - percent)) / 100),
  b: Math.round((top.b * percent + bottom.b * (100 - percent)) / 100),
});

/** A warm dark host page; the dark theme blends 5% of its text into it for cards. */
const DARK_HOST = { r: 42, g: 40, b: 38 };

async function shownReason(shown: ToolActionReview): Promise<Element> {
  mounted = await renderComponent(
    <ToolActionReviewCard review={shown} onApprove={() => undefined} onReject={() => undefined} />,
  );
  await flush();
  const reason = mounted.container.querySelector("[data-og-decision-pair] span");
  expect(reason?.textContent).toBeTruthy();
  return reason!;
}

async function reasonInkToken(): Promise<string> {
  const reason = await shownReason(review);
  const ink = [...reason.classList]
    .map((name) => /^text-og-(fg(?:-[a-z]+)?)$/.exec(name)?.[1])
    .find((token) => token !== undefined);
  expect(ink).toBeDefined();
  return `--og-color-${ink}`;
}

test("a decline-only review's plain reason is readable on a dark host's card", async () => {
  const ink = await reasonInkToken();
  const fg = stock("--og-color-fg", "dark");
  // The card (surface-1) and a bare card on the page itself.
  const grounds = { "surface-1": mix(fg, 5, DARK_HOST), page: DARK_HOST };
  for (const [where, ground] of Object.entries(grounds)) {
    const ratio = contrastRatio(stock(ink, "dark"), ground);
    expect([ink, where, ratio >= 4.5]).toEqual([ink, where, true]);
  }
  // And on the stock surfaces of both themes.
  for (const theme of ["dark", "light"] as const) {
    const ratio = contrastRatio(stock(ink, theme), stock("--og-color-surface-1", theme));
    expect([ink, theme, ratio >= 4.5]).toEqual([ink, theme, true]);
  }
});

const BODY = ["text-og-sm", "text-og-fg"];
const ASIDE = ["text-og-xs", "text-og-fg-muted"];
for (const [name, change, expected] of [
  ["the only explanation", {}, BODY],
  ["beside Approve", { availableActions: ["approve", "reject"] }, ASIDE],
  ["a coded reason, under the neutral line", { reasonCode: "asks_by_default" }, ASIDE],
  ["when the account's owner can approve", { approvedBy: "account_owner" }, ASIDE],
] as const)
  test(`a plain reason is body text only as the only explanation: ${name}`, async () => {
    const reason = await shownReason({ ...review, ...change } as unknown as ToolActionReview);
    const steps = [...reason.classList].filter((item) => [...BODY, ...ASIDE].includes(item));
    expect(steps).toEqual([...expected]);
  });

test("in the resolved dark host theme every text step reads on the card", () => {
  document.body.innerHTML = `<div style="background-color: rgb(42, 40, 38)"><div data-embed></div></div>`;
  const embed = document.querySelector("[data-embed]")!;
  const state = resolveHostThemeState(embed, "auto", "host");
  expect(state.theme).toBe("dark");
  const card = mix(stock("--og-color-fg", "dark"), 5, DARK_HOST);
  for (const token of ["--og-color-fg-muted", "--og-color-fg-subtle"]) {
    const value = state.style?.[token];
    const ink = value ? color(value) : stock(token, "dark");
    expect([token, contrastRatio(ink, card) >= 4.5]).toEqual([token, true]);
  }
});
