import { afterEach, expect, test } from "bun:test";
import type { ToolActionReview, ToolReviewDetailsPage } from "@opengeni/sdk";
import { act } from "react";
import { OpenGeniMessagesProvider } from "../src/messages/runtime";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

// Radix picks its layout-effect implementation at import time: load after the DOM exists.
const { ToolActionReviewCard, ToolActionReviewDetails } =
  await import("../src/components/tool-action-review");

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

const before = Array.from({ length: 20 }, (_, index) => `Rule ${index + 1}.`).join("\n");
const after = before.replace("Rule 12.", "Rule 12.\nFix what is broken, not the symptom.");

function review(overrides: Partial<ToolActionReview> = {}): ToolActionReview {
  return {
    version: 1,
    id: "approval-1",
    actionDigest: "digest",
    revision: "revision-1",
    status: "pending",
    title: "Update agent “Engineer”?",
    toolName: "admin_action_call",
    effects: [],
    fields: [
      { path: "/$target/0", label: "Instructions", preview: "+1 line", truncated: false },
      { path: "/$target/1", label: "Memory", preview: "Off → On", truncated: false },
    ],
    moreFields: 0,
    reason: "This action asks first by default.",
    createdAt: "2026-12-03T00:00:00Z",
    updatedAt: "2026-12-03T00:00:00Z",
    approveLabel: "Allow",
    availableActions: ["approve", "reject"],
    changes: [
      { key: "instructions", label: "Instructions", format: "text", before, after },
      { key: "memoryEnabled", label: "Memory", format: "value", before: "Off", after: "On" },
    ],
    changeKind: "update",
    detailsAvailable: true,
    ...overrides,
  } as ToolActionReview;
}

const sentPage: ToolReviewDetailsPage = {
  version: 1,
  id: "approval-1",
  actionDigest: "digest",
  path: "",
  items: [
    { label: "Action", value: "Update agent" },
    { label: "Expected version", value: "3" },
  ],
  total: 2,
  nextOffset: null,
};

test("the card lists what changes, with counts, and no Created row", async () => {
  mounted = await renderComponent(
    <ToolActionReviewCard review={review()} onApprove={() => {}} onReject={() => {}} />,
  );
  await flush();
  const text = mounted.container.textContent ?? "";
  expect(text).toContain("Instructions");
  expect(text).toContain("+1 line");
  expect(text).toContain("Off → On");
  expect(text).not.toContain("Created");
  // The count reads in the diff's colours.
  expect(mounted.container.querySelector(".text-og-status-idle")?.textContent).toBe("+1");
  expect(mounted.container.querySelector("[data-og-review-stale]")).toBeNull();
});

test("a card whose record moved on says so before anyone allows it", async () => {
  mounted = await renderComponent(
    <ToolActionReviewCard
      review={review({ changedSinceRequested: true })}
      onApprove={() => {}}
      onReject={() => {}}
    />,
  );
  await flush();
  expect(mounted.container.querySelector("[data-og-review-stale]")?.textContent).toContain(
    "Changed since this was requested",
  );
  // Allowing it won't apply, so Cancel leads and Allow steps back.
  const buttons = [...mounted.container.querySelectorAll("button")];
  const allow = buttons.find((button) => button.textContent === "Allow")!;
  const decline = buttons.find((button) => button.textContent === "Decline")!;
  expect(decline.classList.contains("bg-og-fg")).toBe(true);
  expect(allow.classList.contains("bg-og-fg")).toBe(false);
});

test("only the review's own changes are counted in colour", async () => {
  mounted = await renderComponent(
    <ToolActionReviewCard
      review={review({
        changes: undefined,
        fields: [{ path: "/$target/0", label: "Notes", preview: "+3 lines", truncated: false }],
      })}
      onApprove={() => {}}
      onReject={() => {}}
    />,
  );
  await flush();
  expect(mounted.container.textContent).toContain("+3 lines");
  expect(mounted.container.querySelector(".text-og-status-idle")).toBeNull();
});

test("Details shows a line diff with unchanged lines folded, the sent values one tap away", async () => {
  let loads = 0;
  mounted = await renderComponent(
    <ToolActionReviewDetails
      review={review()}
      load={async () => {
        loads += 1;
        return sentPage;
      }}
      onBack={() => {}}
      manageFocus={false}
    />,
  );
  await flush();
  const container = mounted.container;
  const changes = container.querySelector("[data-og-review-changes]");
  expect(changes).not.toBeNull();
  // The added line is shown; the 19 lines around it mostly fold away.
  expect(changes!.textContent).toContain("Fix what is broken, not the symptom.");
  expect(changes!.textContent).not.toContain("Rule 3.");
  expect(changes!.textContent).toMatch(/unchanged lines/);
  // The short value reads on one row, the old value struck through.
  const row = changes!.querySelector("[data-og-review-value-change]")!;
  expect(row.querySelector("dt")!.textContent).toBe("Memory");
  expect(row.querySelector("del")!.textContent).toBe("Off");
  expect(row.querySelector("dd")!.textContent).toContain("On");
  // No line diff for it, and no subtitle restating what the diff shows.
  expect(changes!.querySelectorAll("[data-og-review-value-change]")).toHaveLength(1);
  expect(container.textContent).not.toContain("compared with now");
  // The raw values are hidden until asked for.
  expect(container.textContent).not.toContain("Expected version");
  const toggle = container.querySelector<HTMLButtonElement>("[data-og-review-sent-toggle]")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => toggle.click());
  await flush();
  expect(container.textContent).toContain("Expected version");
  expect(loads).toBeGreaterThan(0);
});

test("Details of a create or a delete is labelled New or Removes, with its values shown", async () => {
  for (const [changeKind, label] of [
    ["create", "New"],
    ["delete", "Removes"],
  ] as const) {
    mounted = await renderComponent(
      <ToolActionReviewDetails
        review={review({ changes: undefined, changeKind })}
        load={async () => sentPage}
        onBack={() => {}}
        manageFocus={false}
      />,
    );
    await flush();
    expect(
      mounted.container.querySelector(`[data-og-review-change-kind="${changeKind}"]`)?.textContent,
    ).toBe(label);
    expect(mounted.container.textContent).toContain("Expected version");
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
});

test("where Details is in a long list reads in the host's language", async () => {
  const page = {
    ...sentPage,
    items: Array.from({ length: 25 }, (_, index) => ({ label: `Field ${index}`, value: "x" })),
    total: 1240,
    nextOffset: 25,
  };
  const shown = async (messages: Record<string, string>, locale: string) => {
    mounted = await renderComponent(
      <OpenGeniMessagesProvider messages={messages} locale={locale}>
        <ToolActionReviewDetails
          review={review({ changes: undefined })}
          load={async () => page}
          onBack={() => {}}
          manageFocus={false}
        />
      </OpenGeniMessagesProvider>,
    );
    await flush();
    const text = mounted.container.querySelector("nav > span")?.textContent;
    const current = mounted;
    mounted = null;
    await current.unmount();
    return text?.replace(/[\u00a0\u202f]/gu, " ");
  };
  expect(await shown({}, "en-US")).toBe("1–25 of 1,240");
  expect(await shown({ "toolActionReview.itemsOfTotal": "{from}–{to} av {total}" }, "nb-NO")).toBe(
    "1–25 av 1 240",
  );
});

test("Details names the fields it also sets and shows their sent values from the start", async () => {
  mounted = await renderComponent(
    <ToolActionReviewDetails
      review={review({ otherFields: ["Vault policy", "Pinned accounts"] })}
      load={async () => sentPage}
      onBack={() => {}}
      manageFocus={false}
    />,
  );
  await flush();
  const container = mounted.container;
  expect(container.querySelector("[data-og-review-other-fields]")?.textContent).toContain(
    "Vault policy, Pinned accounts",
  );
  const toggle = container.querySelector<HTMLButtonElement>("[data-og-review-sent-toggle]")!;
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent).toContain("Expected version");
  // The person's choice then sticks.
  await act(async () => toggle.click());
  await flush();
  expect(container.textContent).not.toContain("Expected version");
});

test("a list's unchanged items fold even when only one is left", async () => {
  const { buildDiffRows } = await import("../src/ui/diff-view");
  const lines = [
    { kind: "removed" as const, text: "Update deal: Ask" },
    { kind: "added" as const, text: "Update deal: Allow" },
    { kind: "context" as const, text: "Delete deal: Allow" },
  ];
  expect(buildDiffRows(lines, 0).at(-1)).toMatchObject({ type: "collapsed" });
  // With context asked for, one line isn't worth a fold.
  expect(buildDiffRows(lines, 2).at(-1)).toMatchObject({ type: "line" });
});
