import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import type { ToolActionReview } from "@opengeni/sdk";
import { ApprovalSurface, OpenGeniMessagesProvider } from "../src";
import type { PendingApproval } from "../src/approvals";
import { approveAllOffered, reviewFacts, reviewFieldLines } from "../src/approval-review-model";
import { registerDom, renderComponent, type RenderedComponent } from "./render-hook";

/*
 * The standard approval card (6 Dec 2026): a quiet status line, the action as
 * the heading, the records it acts on, one calm consequence line, then its
 * values label over value; Decline and Approve side by side; long text cut
 * to six lines; several waiting as one stack with a pager.
 */
registerDom();

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

const item = (id: string): PendingApproval => ({
  id,
  name: "cards.archive",
  arguments: { cardIds: ["c1", "c2", "c3", "c4", "c5"] },
});

function hostReview(id: string, overrides: Partial<ToolActionReview> = {}): ToolActionReview {
  return {
    version: 1,
    id,
    actionDigest: `digest-${id}`,
    revision: "1",
    status: "pending",
    title: `Archive 5 cards (${id})`,
    consequence: "Archived cards can't be restored.",
    consequenceKind: "irreversible",
    effects: [],
    selectionCount: 5,
    samples: [
      { id: "c1", title: "Fix the login page", provenance: "host" },
      { id: "c2", title: "Update the pricing table", subtitle: "Marketing", provenance: "host" },
      { id: "c3", title: "Plan the launch", provenance: "host" },
    ],
    fields: [{ path: "/board", label: "Board", preview: "Product", truncated: false }],
    moreFields: 0,
    reason: "",
    createdAt: "2026-12-06T10:00:00Z",
    updatedAt: "2026-12-06T10:00:00Z",
    approveLabel: "Archive",
    availableActions: ["approve", "reject"],
    detailsAvailable: false,
    ...overrides,
  };
}

const settle = async () => {
  for (let index = 0; index < 4; index++) await act(async () => await Promise.resolve());
};
const frame = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 20)));
const root = () => mounted!.container;
const buttons = () => [...root().querySelectorAll("button")];
const buttonNamed = (label: string) => buttons().find((button) => button.textContent === label);
const noDecision = () => undefined;
const reviewFields = [
  ...Array.from({ length: 6 }, (_, index) => ({
    path: `/tag${index}`,
    label: `Tag ${index}`,
    preview: `Value ${index}`,
    truncated: false,
  })),
  { path: "/key", label: "Key", preview: "private value", protected: true, truncated: false },
  { path: "/notify", label: "Notify", preview: "Email the owner", truncated: false },
];

function precedes(first: Element | null, second: Element | null): boolean {
  expect(first).not.toBeNull();
  expect(second).not.toBeNull();
  return Boolean(first!.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe("the standard approval card", () => {
  for (const detailsAvailable of [false, true]) {
    test(`without a details handler all supplied fields stay on the card (detailsAvailable: ${detailsAvailable})`, async () => {
      const sent: string[] = [];
      mounted = await renderComponent(
        createElement(ApprovalSurface, {
          approvals: [item("a")],
          loadReview: async () =>
            hostReview("a", {
              fields: reviewFields,
              detailsAvailable,
              moreFields: detailsAvailable ? 1 : 0,
            }),
          onApprove: (approval: PendingApproval) => {
            sent.push(approval.id);
          },
          onReject: noDecision,
        }),
      );
      await settle();
      const fields = root().querySelectorAll("[data-og-review-field]");
      expect(fields).toHaveLength(8);
      expect(fields[6]?.textContent).toContain("Hidden");
      expect(fields[7]?.textContent).toContain("Email the owner");
      expect(root().textContent).not.toContain("private value");
      expect(root().textContent).not.toContain("in details");
      expect(/1\smore value/.test(root().textContent ?? "")).toBe(detailsAvailable);
      expect(buttonNamed("Details")).toBeUndefined();
      await act(async () => buttonNamed("Archive")!.click());
      expect(sent).toEqual(["a"]);
    });
  }

  test("a request that can only be declined has a plain note, not a warning icon", async () => {
    const kinds = async (overrides: Partial<ToolActionReview>) => {
      mounted = await renderComponent(
        createElement(ApprovalSurface, {
          approvals: [item("a")],
          loadReview: async () => hostReview("a", overrides),
          onApprove: noDecision,
          onReject: noDecision,
        }),
      );
      await settle();
      const kind = root()
        .querySelector("[data-og-review-consequence]")
        ?.getAttribute("data-og-review-consequence");
      await mounted.unmount();
      mounted = null;
      return kind;
    };
    for (const consequenceKind of ["external", "irreversible"] as const) {
      const consequence = "Nothing is sent or changed.";
      expect(await kinds({ consequence, consequenceKind, availableActions: ["reject"] })).toBe(
        "note",
      );
      expect(await kinds({ consequenceKind })).toBe(consequenceKind);
      // The account's owner can still approve it, so what it does stays true.
      expect(
        await kinds({
          consequenceKind,
          availableActions: ["reject"],
          approvedBy: "account_owner",
        }),
      ).toBe(consequenceKind);
    }
    // The kind itself is kept: such an action still counts against Approve all.
    expect(
      approveAllOffered([
        {
          kind: "review",
          review: hostReview("a", { consequenceKind: "external", availableActions: ["reject"] }),
        },
      ]),
    ).toBe(false);
  });

  test("the six-field summary still opens the full details when available", async () => {
    const opened: string[] = [];
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () => hostReview("a", { fields: reviewFields, detailsAvailable: true }),
        onViewDetails: (review: ToolActionReview) => {
          opened.push(review.id);
        },
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    expect(root().querySelectorAll("[data-og-review-field]")).toHaveLength(6);
    expect(root().textContent).toMatch(/2\smore values in details/);
    await act(async () => buttonNamed("Details")!.click());
    expect(opened).toEqual(["a"]);
  });

  test("an email shows its subject, whole sender and time; one that couldn't be read stands out", async () => {
    const sender = `Kari <${"k".repeat(100)}@example.com>`;
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () =>
          hostReview("a", {
            selectionCount: undefined,
            detailsAvailable: true,
            samples: [
              {
                id: "m1",
                title: "<b>Roof offer</b>",
                subtitle: sender,
                provenance: "provider_metadata",
              },
              {
                id: "m2",
                title: "Couldn't read this email",
                subtitle: "Its ID is in Details.",
                provenance: "provider_metadata",
                unread: "message",
              },
            ],
          }),
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    const [read, unread] = root().querySelectorAll("[data-og-review-samples] li");
    expect(read!.querySelector('[data-og-sample-icon="mail"]')).not.toBeNull();
    // A stranger's text is only text, and the address is never cut.
    expect(read!.textContent).toBe(`<b>Roof offer</b>${sender}`);
    expect(read!.querySelector(".truncate")).toBeNull();
    expect(unread!.getAttribute("data-og-sample-unread")).toBe("message");
    expect(unread!.querySelector('[data-og-sample-icon="unread"]')).not.toBeNull();
    expect(unread!.textContent).toBe("Couldn't read this emailIts ID is in Details.");
    expect(buttonNamed("Archive")).toBeDefined();
  });

  test("reads top to bottom: status, heading, records, consequence, values", async () => {
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () => hostReview("a"),
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    const status = root().querySelector("[data-og-review-status-line]");
    const heading = root().querySelector("h3");
    const samples = root().querySelector("[data-og-review-samples]");
    const consequence = root().querySelector("[data-og-review-consequence]");
    const field = root().querySelector("[data-og-review-field]");
    expect(status?.textContent).toContain("Approval needed");
    expect(heading?.textContent).toBe("Archive 5 cards (a)");
    expect(precedes(status, heading)).toBe(true);
    expect(precedes(heading, samples)).toBe(true);
    expect(precedes(samples, consequence)).toBe(true);
    expect(precedes(consequence, field)).toBe(true);
    // Up to three named records, each with the icon its kind takes, and the rest counted.
    expect(samples?.querySelectorAll("li")).toHaveLength(3);
    expect(samples?.querySelector("[data-og-review-more]")?.textContent).toBe("and 2 more");
    expect(samples?.textContent).toContain("Update the pricing table");
    expect(samples?.textContent).toContain("Marketing");
    expect(samples?.textContent).toContain("and 2 more");
    expect(samples?.querySelectorAll('[data-og-sample-icon="record"]')).toHaveLength(3);
    // The hint picks the consequence's icon; the card's layout stays the same.
    expect(consequence?.getAttribute("data-og-review-consequence")).toBe("irreversible");
    expect(field?.querySelector("dt")?.textContent).toBe("Board");
    expect(field?.querySelector("dd")?.textContent).toBe("Product");
  });

  test("an email shows every part, and more of its text than other values", () => {
    const parts = ["from", "to", "cc", "bcc", "subject", "inReplyTo", "textBody", "attachments"];
    const field = (path: string) => ({ path, label: path, preview: "x", truncated: false });
    const email = reviewFacts(
      hostReview("a", {
        detailsAvailable: true,
        fields: parts.map((part) => field(`/$email/${part}`)),
      }),
    );
    expect(email.shown).toHaveLength(8);
    expect(email.hiddenFields).toBe(0);
    const other = reviewFacts(
      hostReview("a", {
        detailsAvailable: true,
        fields: parts.map((part) => field(`/${part}`)),
      }),
    );
    expect(other.shown).toHaveLength(6);
    expect(other.hiddenFields).toBe(2);
    expect(reviewFieldLines({ path: "/$email/textBody" })).toBeGreaterThan(
      reviewFieldLines({ path: "/textBody" }),
    );
  });

  test("a reply's own message stays visible after all the email's rows", () => {
    const paths = ["from", "to", "cc", "bcc", "replyTo", "subject"].map(
      (part) => `/$email/${part}`,
    );
    const facts = reviewFacts(
      hostReview("a", {
        detailsAvailable: true,
        fields: [...paths, "/body/comment"].map((path) => ({
          path,
          label: path,
          preview: "x",
          truncated: false,
        })),
      }),
    );
    expect(facts.shown.at(-1)?.path).toBe("/body/comment");
    expect(facts.hiddenFields).toBe(0);
  });

  test("whom an event reaches stays visible after all the event's rows", () => {
    const rows = ["event", "title", "when", "location", "description", "sendUpdates"];
    const facts = reviewFacts(
      hostReview("a", {
        detailsAvailable: true,
        fields: [...rows.map((row) => `/$event/${row}`), "/$target/0", "/conference"].map(
          (path) => ({ path, label: path, preview: "x", truncated: false }),
        ),
      }),
    );
    expect(facts.shown.map(({ path }) => path).slice(6)).toEqual(["/$target/0"]);
    expect(facts.hiddenFields).toBe(1);
  });

  test("a consequence without a hint is a plain note, and mail takes the mail icon", () => {
    const facts = reviewFacts(hostReview("a", { selectionKind: "messages" }));
    expect(facts.sampleIcon).toBe("mail");
    expect(facts.samples).toHaveLength(3);
    expect(facts.moreSamples).toBe(2);
    expect(reviewFacts(hostReview("a", { selectionKind: "threads" })).sampleIcon).toBe(
      "conversation",
    );
  });

  test("a plain consequence keeps its note icon", async () => {
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () => hostReview("a", { consequenceKind: undefined }),
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    expect(
      root()
        .querySelector("[data-og-review-consequence]")
        ?.getAttribute("data-og-review-consequence"),
    ).toBe("note");
  });

  test("Decline and Approve sit side by side, Approve on the trailing side, 44 px tall", async () => {
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () => hostReview("a"),
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    const pair = root().querySelector("[data-og-decision-pair]");
    const row = pair?.lastElementChild;
    const [first, second] = [...(row?.querySelectorAll("button") ?? [])];
    expect(first?.textContent).toBe("Decline");
    expect(second?.textContent).toBe("Archive");
    // One row of equal columns at every width, never a stack.
    expect(row?.className).toContain("grid-flow-col");
    expect(row?.className).toContain("[&>button]:min-h-11");
  });

  test("long text shows six lines with Show all", async () => {
    const long = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");
    // Clamped text reports more content than it shows.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-og-clamped") && (this.textContent ?? "").includes("Line 12")
          ? 240
          : 20;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 20,
    });
    try {
      mounted = await renderComponent(
        createElement(ApprovalSurface, {
          approvals: [item("a")],
          loadReview: async () =>
            hostReview("a", {
              fields: [{ path: "/body", label: "Body", preview: long, truncated: false }],
            }),
          onApprove: noDecision,
          onReject: noDecision,
        }),
      );
      await settle();
      expect(root().querySelector("[data-og-review-field] [data-og-clamped]")).not.toBeNull();
      const toggles = [...root().querySelectorAll("[data-og-clamp-toggle]")];
      // Only the long value overflows; the short consequence has no toggle.
      expect(toggles).toHaveLength(1);
      expect(toggles[0]!.textContent).toBe("Show all");
      await act(async () => (toggles[0] as HTMLButtonElement).click());
      expect(root().querySelector("[data-og-review-field] [data-og-clamped]")).toBeNull();
      expect(root().querySelector("[data-og-clamp-toggle]")?.textContent).toBe("Show less");
    } finally {
      // The DOM's own measurements live further up the prototype chain.
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  test("several waiting read as one stack: N waiting, a pager, edges behind and the bulk decisions", async () => {
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a"), item("b"), item("c")],
        loadReview: async (approval: PendingApproval) =>
          hostReview(approval.id, { consequenceKind: undefined }),
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    const status = () => root().querySelector("[data-og-review-status-line]");
    expect(status()?.textContent).toMatch(/3\swaiting/u);
    expect(status()?.querySelector("[data-og-approval-pager]")?.textContent).toMatch(/1\sof\s3/u);
    expect(root().querySelectorAll("[data-og-approval-stack-edge]")).toHaveLength(2);
    expect(buttonNamed("Decline all")).toBeDefined();
    expect(buttonNamed("Approve all 3")).toBeDefined();
    const next = root().querySelector<HTMLButtonElement>('[data-og-pager="next"]')!;
    next.focus();
    await act(async () => next.click());
    await frame();
    expect(root().querySelector("h3")?.textContent).toBe("Archive 5 cards (b)");
    expect(status()?.textContent).toMatch(/2\sof\s3/u);
    // Paging draws the next card; focus stays on the pager.
    expect((document.activeElement as HTMLElement | null)?.getAttribute("data-og-pager")).toBe(
      "next",
    );
  });

  test("Approve all hides itself while any waiting action can't be undone or reaches outside", async () => {
    for (const kind of ["irreversible", "external"] as const) {
      mounted = await renderComponent(
        createElement(ApprovalSurface, {
          approvals: [item("a"), item("b"), item("c")],
          loadReview: async (approval: PendingApproval) =>
            hostReview(approval.id, {
              consequenceKind: approval.id === "b" ? kind : undefined,
            }),
          onApprove: noDecision,
          onReject: noDecision,
        }),
      );
      await settle();
      expect(buttons().some((button) => button.textContent?.startsWith("Approve all"))).toBe(false);
      expect(buttonNamed("Decline all")).toBeDefined();
      await mounted.unmount();
      mounted = null;
    }
  });

  test("the host can turn off Approve all; Decline all stays", async () => {
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a"), item("b")],
        loadReview: async (approval: PendingApproval) =>
          hostReview(approval.id, { consequenceKind: undefined }),
        allowApproveAll: false,
        onApprove: noDecision,
        onReject: noDecision,
      }),
    );
    await settle();
    expect(buttons().some((button) => button.textContent?.startsWith("Approve all"))).toBe(false);
    expect(buttonNamed("Decline all")).toBeDefined();
  });

  test("while the review loads, the card shows what the call says and Approve waits", async () => {
    const decided: string[] = [];
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: () => new Promise<ToolActionReview>(() => {}),
        onApprove: noDecision,
        onReject: (approval: PendingApproval) => {
          decided.push(approval.id);
        },
      }),
    );
    await settle();
    const card = root().querySelector("[data-og-tool-review-loading]");
    expect(card).not.toBeNull();
    // The call's own values, never a skeleton.
    expect(card?.textContent).toContain("Card IDs");
    const statuses = Array.from(card?.querySelectorAll('[role="status"]') ?? []).map(
      (status) => status.textContent ?? "",
    );
    expect(statuses.some((text) => text.includes("Loading action details"))).toBe(true);
    const approve = root().querySelector<HTMLButtonElement>("[data-og-review-approve]");
    expect(approve?.disabled).toBe(true);
    const decline = buttonNamed("Decline")!;
    expect(decline.disabled).toBe(false);
    await act(async () => decline.click());
    await settle();
    expect(decided).toEqual(["a"]);
  });

  test.each(["catalog", "formatter"])(
    "a compact card prefers the host %s to the supplied title",
    async (source) => {
      const catalog = source === "catalog";
      mounted = await renderComponent(
        <OpenGeniMessagesProvider
          messages={catalog ? { "toolAction.move_card.title": "Flytt kort" } : {}}
        >
          <ApprovalSurface
            approvals={[
              { ...item("a"), display: { toolName: "boards__move_card", title: "Move card" } },
            ]}
            messages={{ formatToolName: () => "Flytt oppgave" }}
            loadReview={() => new Promise<ToolActionReview>(() => {})}
            showArgumentsWhileLoading={false}
            onApprove={noDecision}
            onReject={noDecision}
          />
        </OpenGeniMessagesProvider>,
      );
      expect(root().querySelector("h3")?.textContent).toBe(
        catalog ? "Flytt kort" : "Flytt oppgave",
      );
    },
  );

  test("approving shows a spinner in the button; a failed send offers the same decision again", async () => {
    const sent: string[] = [];
    let gate: { resolve: () => void; reject: (error: unknown) => void } | null = null;
    mounted = await renderComponent(
      createElement(ApprovalSurface, {
        approvals: [item("a")],
        loadReview: async () => hostReview("a"),
        onApprove: (approval: PendingApproval) =>
          new Promise<void>((resolve, reject) => {
            sent.push(approval.id);
            gate = { resolve, reject };
          }),
        onReject: noDecision,
      }),
    );
    await settle();
    await act(async () => buttonNamed("Archive")!.click());
    const approving = root().querySelector<HTMLButtonElement>("[data-og-review-approve]")!;
    expect(approving.getAttribute("aria-busy")).toBe("true");
    expect(approving.querySelector("svg.animate-og-tw-spin")).not.toBeNull();
    await act(async () => gate!.reject(new Error("The network is down")));
    await settle();
    const failure = root().querySelector("[data-og-approval-send-failed]");
    expect(failure?.getAttribute("role")).toBe("alert");
    expect(failure?.textContent).toContain("Couldn't approve:");
    // Shown on the card, not repeated under it.
    expect(root().querySelectorAll('[role="alert"]')).toHaveLength(1);
    const retry = [...(failure?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === "Try again",
    )!;
    await act(async () => retry.click());
    expect(sent).toEqual(["a", "a"]);
    await act(async () => gate!.resolve());
    await settle();
    expect(root().querySelector("[data-og-approval-send-failed]")).toBeNull();
  });
});
