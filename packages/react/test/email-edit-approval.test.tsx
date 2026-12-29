import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { OpenGeniApiError, type ToolActionReview, type ToolReviewEdits } from "@opengeni/sdk";
import {
  ApprovalSurface,
  UnsentToolReviewNotices,
  useToolReviewParts,
  type ToolReviewPartsOptions,
} from "../src";
import type { PendingApproval } from "../src/approvals";
import { toolReviewPartsText } from "@opengeni/contracts/tool-review-text";
import {
  clearToolReviewDrafts,
  toolReviewDraftEdits,
  useToolReviewEdit,
} from "../src/tool-review-edit-model";
import { clearUnsentToolReviews, unsentToolReviewCopyText } from "../src/tool-review-unsent-model";
import { createOpenGeniText } from "../src/messages/runtime";
import {
  actRun,
  registerDom,
  renderComponent,
  renderHook,
  type RenderedComponent,
} from "./render-hook";

/*
 * A person edits an email on the card that approves it: exactly their version
 * goes with the approval, and nothing they wrote is ever lost or replaced
 * without a word.
 */
registerDom();

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  const current = mounted;
  mounted = null;
  await current?.unmount();
  clearToolReviewDrafts();
  clearUnsentToolReviews();
});

const reference = (name: string) => `{{${"secret"}:${name}}}`;
const approval = (id: string): PendingApproval => ({
  id,
  name: "gmail.send_message",
  arguments: { to: "anna@example.com", subject: "Offer", body: "Hello Anna" },
});

function email(id: string, overrides: Partial<ToolActionReview> = {}): ToolActionReview {
  return {
    version: 1,
    id,
    actionDigest: `digest-${id}`,
    revision: "1",
    status: "pending",
    title: "Send an email",
    toolName: "send_message",
    accountLabel: "me@example.com",
    effects: [],
    fields: [
      { path: "/$email/to", key: "to", label: "To", preview: "anna@example.com", truncated: false },
      {
        path: "/$email/subject",
        key: "subject",
        label: "Subject",
        preview: "Offer",
        truncated: false,
      },
      {
        path: "/$email/textBody",
        key: "textBody",
        label: "Message",
        preview: "Hello Anna",
        truncated: false,
      },
      {
        path: "/$email/attachments",
        key: "attachments",
        label: "Attachments",
        preview: "offer.pdf (12 KB)",
        truncated: false,
      },
    ],
    editable: {
      kind: "email",
      to: ["anna@example.com"],
      cc: [],
      bcc: [],
      subject: [{ text: "Offer" }],
      body: [{ text: "Hello Anna" }],
    },
    moreFields: 0,
    reason: "",
    createdAt: "2026-12-24T10:00:00Z",
    updatedAt: "2026-12-24T10:00:00Z",
    approveLabel: "Send email",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...overrides,
  };
}

const root = () => mounted!.container;
const settle = async () => {
  for (let index = 0; index < 6; index++) await act(async () => await Promise.resolve());
};
const button = (label: string) =>
  [...root().querySelectorAll("button")].find((entry) => entry.textContent === label);
const press = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`No "${label}" in: ${root().textContent}`);
  await act(async () => target.click());
  await settle();
};
const input = (name: string) =>
  root().querySelector<HTMLTextAreaElement | HTMLInputElement>(`[data-og-review-edit="${name}"]`);
const type = async (name: string, value: string) => {
  const node = input(name)!;
  const props = Object.keys(node).find((key) => key.startsWith("__reactProps$"))!;
  await act(async () =>
    (node as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({
      target: { value },
    }),
  );
};

type Sent = { how: "approve" | "edited" | "reject"; id: string; edits?: ToolReviewEdits };
async function surface(
  reviews: ToolActionReview[],
  options: { edits?: boolean; send?: () => Promise<void>; allow?: () => Promise<boolean> } = {},
) {
  const sent: Sent[] = [];
  const send = options.send ?? (async () => undefined);
  const byId = new Map(reviews.map((review) => [review.id, review]));
  const loadReview = async (waiting: PendingApproval) => byId.get(waiting.id)!;
  const element = (ids: string[]) =>
    createElement(ApprovalSurface, {
      approvals: ids.map(approval),
      loadReview,
      onApprove: async (waiting) => {
        await send();
        sent.push({ how: "approve", id: waiting.id });
      },
      ...(options.edits === false
        ? {}
        : {
            onApproveEdited: async (waiting: PendingApproval, edits: ToolReviewEdits) => {
              await send();
              sent.push({ how: "edited", id: waiting.id, edits });
            },
          }),
      onReject: async (waiting) => void sent.push({ how: "reject", id: waiting.id }),
      ...(options.allow ? { onAllowAccess: options.allow } : {}),
    });
  const show = async (ids: string[]) => {
    if (mounted) await mounted.rerender(element(ids));
    else mounted = await renderComponent(element(ids));
    await settle();
  };
  return { sent, show };
}

describe("editing an email before approving it", () => {
  test("with a mouse, writing goes on where the text ends", async () => {
    const saved = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(pointer: fine)",
    })) as unknown as typeof window.matchMedia;
    try {
      const { show } = await surface([email("a")]);
      await show(["a"]);
      await press("Edit");
      const body = input("body") as HTMLTextAreaElement;
      expect(document.activeElement).toBe(body);
      expect(body.value.length).toBeGreaterThan(0);
      expect([body.selectionStart, body.selectionEnd]).toEqual([
        body.value.length,
        body.value.length,
      ]);
    } finally {
      window.matchMedia = saved;
    }
  });

  test("sends exactly the changed fields, tied to the review that was read", async () => {
    const { sent, show } = await surface([email("a")]);
    await show(["a"]);
    expect(button("Edit")!.getAttribute("aria-expanded")).toBe("false");
    await press("Edit");
    expect(button("Done")!.getAttribute("aria-expanded")).toBe("true");
    await type("body", "Hello Anna,\nsee you Friday");
    await type("to", "anna@example.com, Bo Berg <bo@example.com>");
    // What can't be edited stays in view meanwhile.
    expect(root().textContent).toContain("offer.pdf (12 KB)");
    await press("Done");
    expect(root().textContent).toContain("see you Friday");
    expect(root().textContent).toContain("Bo Berg <bo@example.com>");
    expect(root().textContent).toContain("You changed this email.");
    await press("Send email");
    expect(sent).toEqual([
      {
        how: "edited",
        id: "a",
        edits: {
          actionDigest: "digest-a",
          fields: {
            to: ["anna@example.com", "Bo Berg <bo@example.com>"],
            body: [{ text: "Hello Anna,\nsee you Friday" }],
          },
        },
      },
    ]);
  });

  test("approving straight from the fields sends the edited version", async () => {
    const { sent, show } = await surface([email("a")]);
    await show(["a"]);
    await press("Edit");
    await type("subject", "New offer");
    await press("Send email");
    expect(sent[0]?.edits?.fields).toEqual({ subject: [{ text: "New offer" }] });
  });

  test("text typed back to what it was is no edit", async () => {
    const { sent, show } = await surface([email("a")]);
    await show(["a"]);
    await press("Edit");
    await type("subject", "New offer");
    await type("subject", "Offer");
    await press("Send email");
    expect(sent).toEqual([{ how: "approve", id: "a" }]);
  });

  test("nothing about editing shows without the server's or the host's part", async () => {
    const { editable: _off, ...plain } = email("a");
    const off = await surface([plain]);
    await off.show(["a"]);
    const html = root().innerHTML;
    expect(button("Edit")).toBeUndefined();
    await mounted!.unmount();
    mounted = null;
    const oldHost = await surface([email("a")], { edits: false });
    await oldHost.show(["a"]);
    expect(button("Edit")).toBeUndefined();
    // Ids differ per render; everything else is the same card.
    const same = (value: string) => value.replace(/(id|aria-labelledby)="[^"]*"/gu, "");
    expect(same(root().innerHTML)).toBe(same(html));
  });

  test("a recipient that isn't an address is named, and nothing is sent", async () => {
    const { sent, show } = await surface([email("a")]);
    await show(["a"]);
    await press("Edit");
    await type("to", "anna@example.com, bo");
    await press("Send email");
    expect(sent).toEqual([]);
    expect(root().querySelector('[role="alert"]')?.textContent).toBe(
      "“bo” isn't an email address.",
    );
    expect(input("to")!.getAttribute("aria-invalid")).toBe("true");
    await type("to", "");
    await press("Done");
    expect(root().querySelector('[role="alert"]')?.textContent).toBe("Add at least one recipient.");
  });

  test("a field that reports the text it already has keeps the reason it can't be sent", async () => {
    const review = email("a");
    const view = await renderHook(() => useToolReviewEdit(review, { enabled: true }), undefined);
    const edit = () => view.result.current!;
    await actRun(() => edit().start());
    await actRun(() => edit().set("to", ""));
    await actRun(() => edit().finish());
    expect(edit()).toMatchObject({ editing: true, problem: { code: "no_recipient" } });
    // An iPhone does this for the field that loses focus when Done is pressed.
    await actRun(() => edit().set("to", ""));
    await actRun(() => edit().set("body", toolReviewPartsText(edit().draft.body)));
    expect(edit().problem).toMatchObject({ code: "no_recipient" });
    await actRun(() => edit().set("to", "anna@example.com"));
    expect(edit().problem).toBeNull();
    await view.unmount();
  });

  test("a decision that fails keeps the text, and Try again sends what the card shows now", async () => {
    let fail = true;
    const { sent, show } = await surface([email("a")], {
      send: async () => {
        if (fail) throw new Error("offline");
      },
    });
    await show(["a"]);
    await press("Edit");
    await type("body", "First version");
    await press("Send email");
    expect(root().textContent).toContain("Couldn't approve");
    expect(input("body")!.value).toBe("First version");
    await type("body", "Second version");
    fail = false;
    await press("Try again");
    expect(sent.map((entry) => entry.edits?.fields.body)).toEqual([[{ text: "Second version" }]]);
  });

  test("the text survives paging to another email and is never offered there", async () => {
    const { show } = await surface([email("a"), email("b")]);
    await show(["a", "b"]);
    await press("Edit");
    await type("body", "Mine");
    await act(async () =>
      root().querySelector<HTMLButtonElement>('[data-og-pager="next"]')!.click(),
    );
    await settle();
    expect(root().textContent).toContain("Hello Anna");
    expect(root().querySelector("[data-og-review-earlier]")).toBeNull();
    await act(async () =>
      root().querySelector<HTMLButtonElement>('[data-og-pager="previous"]')!.click(),
    );
    await settle();
    expect(input("body")!.value).toBe("Mine");
  });

  test("a new draft from the agent never replaces the person's text in silence", async () => {
    const next = email("b", {
      editable: { ...email("b").editable!, body: [{ text: "Hello Anna, version two" }] },
    });
    const { sent, show } = await surface([email("a"), next]);
    await show(["a"]);
    await press("Edit");
    await type("subject", "My subject");
    await type("body", "My words");
    await show(["b"]);
    expect(root().querySelector("[data-og-review-earlier]")).not.toBeNull();
    await press("Use my changes");
    expect(root().textContent).toContain("My words");
    await press("Send email");
    expect(sent[0]).toEqual({
      how: "edited",
      id: "b",
      edits: {
        actionDigest: "digest-b",
        fields: { subject: [{ text: "My subject" }], body: [{ text: "My words" }] },
      },
    });
  });

  test("what was sent from here is not offered on the next email", async () => {
    const { show } = await surface([email("a"), email("b")]);
    await show(["a"]);
    await press("Edit");
    await type("body", "Mine");
    await press("Send email");
    await show(["b"]);
    expect(root().querySelector("[data-og-review-earlier]")).toBeNull();
  });

  test("the edited version goes along when access is asked for first", async () => {
    const { sent, show } = await surface(
      [
        email("a", {
          accessNeeded: {
            connectionId: "c1",
            providerDomain: "gmail.com",
            scopes: ["compose"],
          } as unknown as NonNullable<ToolActionReview["accessNeeded"]>,
        }),
      ],
      { allow: async () => true },
    );
    await show(["a"]);
    await press("Edit");
    await type("body", "Mine");
    await press("Send email");
    expect(sent.map((entry) => entry.edits?.fields.body)).toEqual([[{ text: "Mine" }]]);
  });

  test("after the access is given, Try again sends the changed text without asking for it again", async () => {
    let asked = 0;
    let fail = true;
    const { sent, show } = await surface(
      [
        email("a", {
          accessNeeded: {
            connectionId: "c1",
            providerDomain: "gmail.com",
            scopes: ["compose"],
          } as unknown as NonNullable<ToolActionReview["accessNeeded"]>,
        }),
      ],
      {
        allow: async () => {
          asked += 1;
          return true;
        },
        send: async () => {
          if (fail) throw new Error("offline");
        },
      },
    );
    await show(["a"]);
    await press("Edit");
    await type("body", "First version");
    await press("Send email");
    expect(asked).toBe(1);
    expect(root().textContent).toContain("Couldn't approve");
    expect(input("body")!.value).toBe("First version");
    await type("body", "Second version");
    fail = false;
    await press("Try again");
    expect(asked).toBe(1);
    expect(sent.map((entry) => entry.edits?.fields.body)).toEqual([[{ text: "Second version" }]]);
  });

  test("the agent's reference stays one; the same characters typed are text", async () => {
    const key = reference("Door/code");
    const { sent, show } = await surface([
      email("a", {
        editable: {
          ...email("a").editable!,
          body: [{ text: "Code: " }, { reference: key }, { text: "." }],
        },
      }),
    ]);
    await show(["a"]);
    await press("Edit");
    await type("body", `Code: ${key}. Also ${key}`);
    expect(root().textContent).toContain("sent as you see it, not filled in");
    await press("Send email");
    expect(sent[0]?.edits?.fields.body).toEqual([
      { text: "Code: " },
      { reference: key },
      { text: `. Also ${key}` },
    ]);
  });

  test("a place that approves without the card gets the person's version", async () => {
    const { show } = await surface([email("a")]);
    await show(["a"]);
    expect(toolReviewDraftEdits("a")).toEqual({ ok: true, edits: null });
    await press("Edit");
    await type("subject", "Mine");
    expect(toolReviewDraftEdits("a")).toEqual({
      ok: true,
      edits: { actionDigest: "digest-a", fields: { subject: [{ text: "Mine" }] } },
    });
  });
});

describe("useToolReviewParts", () => {
  function Host(props: ToolReviewPartsOptions) {
    const parts = useToolReviewParts(props);
    return createElement(
      "section",
      { "data-editing": String(parts.editing) },
      createElement("h2", null, parts.title),
      parts.content,
      parts.actions.map((action) =>
        createElement(
          "button",
          { key: action.id, disabled: !action.allowed, onClick: action.run },
          action.label,
        ),
      ),
    );
  }
  const render = async (props: ToolReviewPartsOptions) => {
    mounted = await renderComponent(createElement(Host, props));
    await settle();
  };

  test("gives the buttons and content apart, and the edits to the decision", async () => {
    const decided: unknown[] = [];
    await render({
      review: email("a"),
      onDecide: async (...decision) => void decided.push(decision),
    });
    expect(
      [...root().querySelectorAll("section > button")].map((node) => node.textContent),
    ).toEqual(["Decline", "Edit", "Send email"]);
    await press("Edit");
    expect(root().querySelector("section")!.dataset.editing).toBe("true");
    await type("subject", "Mine");
    await press("Send email");
    expect(decided).toEqual([
      ["approve", { actionDigest: "digest-a", fields: { subject: [{ text: "Mine" }] } }],
    ]);
  });

  test("an Undo leaves the card waiting with the text and no message", async () => {
    await render({
      review: email("a"),
      onDecide: async () => {
        throw new DOMException("Undone", "AbortError");
      },
    });
    await press("Edit");
    await type("body", "Mine");
    await press("Send email");
    expect(root().querySelector('[role="alert"]')).toBeNull();
    expect(input("body")!.value).toBe("Mine");
    expect(button("Send email")!.disabled).toBe(false);
  });

  test("a failure that comes after the card was put away shows when it is back", async () => {
    let refuse!: (cause: Error) => void;
    const options: ToolReviewPartsOptions = {
      review: email("a"),
      onDecide: () => new Promise((_resolve, reject) => (refuse = reject)),
    };
    await render(options);
    await press("Send email");
    await mounted!.unmount();
    await act(async () => refuse(new Error("offline")));
    await render(options);
    expect(root().querySelector('[role="alert"]')?.textContent).toContain("Couldn't approve");
  });

  test("one press is one decision", async () => {
    let calls = 0;
    await render({
      review: email("a"),
      onDecide: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
    });
    const send = button("Send email")!;
    await act(async () => {
      send.click();
      send.click();
    });
    expect(calls).toBe(1);
  });
});

describe("a version that wasn't sent because the email was decided first", () => {
  const conflict = () => new OpenGeniApiError(409, "This action was already decided");
  /** Waiting until the first decision arrives; then what the server says it became. */
  async function decidedFirst(
    now: (id: string) => ToolActionReview | Error,
    options: { ids?: string[]; showUnsentEdits?: boolean } = {},
  ) {
    const ids = options.ids ?? ["a"];
    const refused = new Set<string>();
    const agents: string[] = [];
    const element = (waiting: string[]) =>
      createElement(ApprovalSurface, {
        approvals: waiting.map(approval),
        unsentEditsScope: "chat",
        showUnsentEdits: options.showUnsentEdits,
        loadReview: async ({ id }: PendingApproval) => {
          if (!refused.has(id)) return email(id);
          const review = now(id);
          if (review instanceof Error) throw review;
          return review;
        },
        onApprove: async ({ id }: PendingApproval) => void agents.push(id),
        onApproveEdited: async ({ id }: PendingApproval) => {
          refused.add(id);
          throw conflict();
        },
        onReject: async () => undefined,
      });
    mounted = await renderComponent(element(ids));
    await settle();
    await press("Edit");
    await type("body", "My own words");
    return {
      agents,
      waiting: async (left: string[]) => {
        await mounted!.rerender(element(left));
        await settle();
      },
    };
  }
  const approvedText = (id: string, text: string, edited: boolean) =>
    email(id, {
      status: "completed",
      availableActions: [],
      editable: undefined,
      ...(edited ? { edited: true } : {}),
      fields: email(id).fields.map((field) =>
        field.key === "textBody" ? { ...field, preview: text } : field,
      ),
    });
  const notice = () => root().querySelector("[data-og-unsent-review]");

  test("says so and shows the version that was approved, until it is dismissed", async () => {
    const { waiting } = await decidedFirst((id) => approvedText(id, "From my phone", true));
    await press("Send email");
    await waiting([]);
    expect(notice()?.textContent).toContain("Your version of this email wasn't sent");
    expect(notice()?.textContent).toContain("Another version was approved first");
    expect(notice()?.textContent).toContain("From my phone");
    expect(notice()?.textContent).not.toContain("My own words");
    expect(button("Send email")).toBeUndefined();
    await press("Dismiss");
    expect(notice()).toBeNull();
  });

  test("the person's own words can be copied before the notice goes", async () => {
    const copied: string[] = [];
    const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    try {
      const { waiting } = await decidedFirst((id) => approvedText(id, "From my phone", true));
      await press("Send email");
      await waiting([]);
      await press("Copy my version");
      expect(copied).toEqual(["My own words"]);
      expect(button("Copied")).toBeDefined();
      expect(notice()).not.toBeNull();
    } finally {
      if (before) Object.defineProperty(navigator, "clipboard", before);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  test("several changes are copied with their names, the message last", () => {
    const t = createOpenGeniText();
    const mine = [
      { field: "to", text: "anna@example.test, bo@example.test" },
      { field: "cc", text: "" },
      { field: "subject", text: "Monday" },
      { field: "body", text: "Hi\n\nMia" },
    ] as const;
    expect(unsentToolReviewCopyText(t, { mine })).toBe(
      "To: anna@example.test, bo@example.test\nSubject: Monday\n\nHi\n\nMia",
    );
    expect(unsentToolReviewCopyText(t, { mine: [mine[2]] })).toBe("Monday");
    expect(unsentToolReviewCopyText(t, {})).toBe("");
  });

  test("tells the agent's version and a decline apart", async () => {
    const first = await decidedFirst((id) => approvedText(id, "Hello Anna", false));
    await press("Send email");
    await first.waiting([]);
    expect(notice()?.textContent).toContain("The agent's version was approved first");
    await press("Dismiss");
    await mounted!.unmount();
    clearToolReviewDrafts();
    const second = await decidedFirst((id) =>
      email(id, { status: "rejected", availableActions: [], editable: undefined }),
    );
    await press("Send email");
    await second.waiting([]);
    expect(notice()?.textContent).toContain("It was declined first.");
    expect(notice()?.textContent).not.toContain("Hello Anna");
  });

  test("a chat opened again still says it, and another chat never does", async () => {
    const { waiting } = await decidedFirst((id) => approvedText(id, "From my phone", true), {
      showUnsentEdits: false,
    });
    await press("Send email");
    await waiting([]);
    expect(notice()).toBeNull();
    await mounted!.unmount();
    mounted = await renderComponent(createElement(UnsentToolReviewNotices, { scope: "other" }));
    expect(notice()).toBeNull();
    await mounted.unmount();
    mounted = await renderComponent(createElement(UnsentToolReviewNotices, { scope: "chat" }));
    expect(notice()?.textContent).toContain("From my phone");
  });

  test("an email that changed but still waits keeps the text, and never sends it blindly", async () => {
    await decidedFirst((id) => email(id, { actionDigest: "digest-new" }));
    await press("Send email");
    expect(notice()).toBeNull();
    expect(root().textContent).toContain("Couldn't approve");
    expect(button("Try again")).toBeUndefined();
    expect(root().textContent).toContain("You changed an earlier version of this email");
    await press("Use my changes");
    expect(toolReviewDraftEdits("a")).toEqual({
      ok: true,
      edits: { actionDigest: "digest-new", fields: { body: [{ text: "My own words" }] } },
    });
  });

  test("when the server can't be asked, it is told once the card is gone", async () => {
    const { waiting } = await decidedFirst(() => new Error("offline"));
    await press("Send email");
    expect(notice()).toBeNull();
    expect(root().querySelector('[role="alert"]')).not.toBeNull();
    await waiting([]);
    expect(notice()?.textContent).toContain("It had already been decided, changed or withdrawn.");
  });

  test("Approve all never counts it as approved", async () => {
    const { agents, waiting } = await decidedFirst(
      (id) => approvedText(id, "From my phone", true),
      { ids: ["a", "b"] },
    );
    await press("Done");
    await press("Approve all 2");
    expect(agents).toEqual(["b"]);
    expect(notice()?.textContent).toContain("From my phone");
    expect(root().textContent).not.toContain("Approving");
    await waiting([]);
    expect(notice()).not.toBeNull();
  });

  test("a card in a host's own frame tells it the same way", async () => {
    let decided = false;
    function Host() {
      const parts = useToolReviewParts({
        review: email("a"),
        scope: "chat",
        loadReview: async () => approvedText("a", "From my phone", true),
        onDecide: async () => {
          decided = true;
          throw conflict();
        },
      });
      return createElement(
        "div",
        null,
        createElement(UnsentToolReviewNotices, { scope: "chat" }),
        parts.content,
        ...parts.actions.map((action) =>
          createElement("button", { key: action.id, onClick: action.run }, action.label),
        ),
      );
    }
    mounted = await renderComponent(createElement(Host));
    await settle();
    await press("Edit");
    await type("body", "My own words");
    await press("Send email");
    expect(decided).toBe(true);
    expect(notice()?.textContent).toContain("From my phone");
    expect(root().textContent).not.toContain("Couldn't approve");
  });
});
