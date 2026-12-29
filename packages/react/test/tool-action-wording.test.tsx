import { afterEach, expect, test } from "bun:test";
import { toolReviewAction } from "@opengeni/contracts";
import type { ToolActionReview } from "@opengeni/sdk";
import { pendingApprovalReview } from "../src/approval-review-model";
import { englishMessages } from "../src/messages/en";
import {
  createOpenGeniText,
  OpenGeniMessagesProvider,
  type OpenGeniMessages,
} from "../src/messages/runtime";
import { toolDisplayName } from "../src/timeline/tool-display-name";
import { noticeDisplayText } from "../src/timeline/notice-presentation";
import { toolActionTitleInWords, wordedToolActionReview } from "../src/tool-action-wording";
import { flush, registerDom, renderComponent, type RenderedComponent } from "./render-hook";

registerDom();

// Radix picks its layout-effect implementation at import time: load after the DOM exists.
const { ToolActionReviewCard } = await import("../src/components/tool-action-review");

// One host's words, in its own language: the catalog's keys plus its names
// for one connector action and its fields.
const NORWEGIAN: OpenGeniMessages = {
  "approvalSurface.approveAction": "Godkjenn handlingen",
  "toolActionReview.reason.asksByDefault": "Denne handlingen spør først som standard.",
  "toolAction.me_calendar_createevents.title": "Opprett en kalenderavtale",
  "toolAction.me_calendar_createevents.field.start": "Starter",
  "toolField.subject": "Emne",
  "toolField.isReminderOn": "Påminnelse",
  "toolActionReview.yes": "Ja",
  "timeline.noticePresentation.youApprovedTitle": "Du godkjente «{title}».",
};

const saved: ToolActionReview = {
  version: 1,
  id: "approval-1",
  actionDigest: "digest",
  revision: "revision-1",
  status: "pending",
  title: "Create a calendar event",
  toolName: "me_calendar_createevents",
  accountLabel: "kari@example.test",
  effects: [],
  fields: [
    {
      path: "/body/subject",
      key: "subject",
      label: "Subject",
      preview: "Planning",
      truncated: false,
    },
    {
      path: "/body/start",
      key: "start",
      label: "Starts",
      preview: "12 Nov 09:00",
      truncated: false,
    },
    {
      path: "/body/isReminderOn",
      key: "isReminderOn",
      label: "Is reminder on",
      preview: "Yes",
      booleanValue: true,
      truncated: false,
    },
    { path: "/body/showAs", key: "showAs", label: "Show as", preview: "busy", truncated: false },
  ],
  moreFields: 0,
  reason: "This action asks first by default.",
  reasonCode: "asks_by_default",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  approveLabel: "Approve action",
  approveLabelCode: "approve_action",
  availableActions: ["approve", "reject"],
  detailsAvailable: true,
};

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await current.unmount();
});

async function render(messages?: OpenGeniMessages, review = saved): Promise<string> {
  const card = (
    <ToolActionReviewCard review={review} onApprove={() => undefined} onReject={() => undefined} />
  );
  mounted = await renderComponent(
    messages ? (
      <OpenGeniMessagesProvider messages={messages}>{card}</OpenGeniMessagesProvider>
    ) : (
      card
    ),
  );
  await flush();
  return mounted.container.textContent ?? "";
}

test("a saved review reads in the host's words: title, fields, reason and button", async () => {
  const text = await render(NORWEGIAN);
  for (const own of [
    "Opprett en kalenderavtale",
    "Emne",
    "Starter",
    "Påminnelse",
    "Ja",
    "Denne handlingen spør først som standard.",
    "Godkjenn handlingen",
  ])
    expect(text).toContain(own);
  for (const english of [
    "Create a calendar event",
    "Subject",
    "Starts",
    "Is reminder on",
    "asks first by default",
    "Approve action",
  ])
    expect(text).not.toContain(english);
  // A field the host did not name keeps the server's label.
  expect(text).toContain("Show as");
});

test("without host words the card reads as the server wrote it", async () => {
  const text = await render();
  for (const english of [
    "Create a calendar event",
    "Subject",
    "Starts",
    "This action asks first by default.",
    "Approve action",
  ])
    expect(text).toContain(english);
});

test("the card shows an event's start as a readable time, leaving the saved review alone", async () => {
  const fields = saved.fields.map((field) =>
    field.key === "start" ? { ...field, preview: "2027-01-05 10:00 (Europe/Oslo)" } : field,
  );
  const text = (await render(undefined, { ...saved, fields })).replaceAll("\u00a0", " ");
  expect(text).toContain("Tue 5 Jan 2027, 10:00 Oslo time");
  expect(fields[1]!.preview).toBe("2027-01-05 10:00 (Europe/Oslo)");
});

test("a label that names the action and a reason without a code stay as saved", () => {
  const t = createOpenGeniText({ messages: NORWEGIAN });
  const named = wordedToolActionReview(
    {
      ...saved,
      toolName: "trash_message",
      approveLabel: "Move to Trash",
      approveLabelCode: undefined,
      reason: "Saved before codes",
      reasonCode: undefined,
    } as ToolActionReview,
    t,
  );
  expect(named.approveLabel).toBe("Move to Trash");
  expect(named.reason).toBe("Saved before codes");
  expect(named.title).toBe("Create a calendar event");
});

test("the same host title names the step in the chat and the pending approval", () => {
  const t = createOpenGeniText({ messages: NORWEGIAN });
  const display = {
    toolName: "me_calendar_createevents",
    title: "Create a calendar event",
    connector: "Outlook Calendar",
  };
  expect(toolDisplayName(t, "mcp_calendar__me_calendar_createevents", display)).toBe(
    "Opprett en kalenderavtale",
  );
  // Without display facts the step falls back to the tool's own name, which the host names too.
  expect(toolDisplayName(t, "mcp_calendar__me_calendar_createevents")).toBe(
    "Opprett en kalenderavtale",
  );
  expect(toolDisplayName(createOpenGeniText(), "mcp_calendar__me_calendar_createevents")).toBe(
    "Me calendar createevents",
  );
  const pending = wordedToolActionReview(
    pendingApprovalReview(
      {
        id: "approval-1",
        name: "mcp_calendar__me_calendar_createevents",
        display,
        arguments: { body: { subject: "Planning" } },
      },
      { formatToolName: (name) => toolDisplayName(t, name), approveLabel: "Godkjenn" },
    ),
    t,
  );
  expect(pending.title).toBe("Opprett en kalenderavtale");
  // The approval list gives its own approve word; it is kept.
  expect(pending.approveLabel).toBe("Godkjenn");
  expect(pending.fields.map((field) => field.label)).toEqual(["Body · Subject"]);
});

test("the history line after a decision names the action in the host's words", () => {
  const notice = {
    text: "Approval needed",
    approval: true as const,
    resolvedAt: "2026-01-01T00:01:00Z",
    approvalActions: [
      {
        id: "approval-1",
        title: "Create a calendar event",
        toolName: "me_calendar_createevents",
        decision: "approve" as const,
      },
    ],
  };
  expect(noticeDisplayText(createOpenGeniText({ messages: NORWEGIAN }), notice)).toBe(
    "Du godkjente «Opprett en kalenderavtale».",
  );
  expect(noticeDisplayText(createOpenGeniText(), notice)).toBe(
    "You approved “Create a calendar event”.",
  );
});

// Every Gmail action, as the server titles it for one, several and an unknown number.
const GMAIL_TITLES = [
  "send_message",
  "send_draft",
  "create_draft",
  "update_draft",
  "delete_draft",
  "create_label",
  "update_label",
  "delete_label",
  "batch_modify_messages",
  "modify_message",
  "modify_thread",
  "label_message",
  "label_thread",
  "unlabel_message",
  "unlabel_thread",
  "trash_message",
  "restore_message",
  "trash_thread",
  "restore_thread",
].flatMap((toolName) =>
  [
    {},
    { messageId: "a", threadId: "a" },
    { messageIds: ["a", "b"] },
    { messageIds: Array.from({ length: 1240 }, (_, index) => `m${index}`) },
    { messageId: "a", threadId: "a", labelIds: ["TRASH"], addLabelIds: ["TRASH"] },
    { addLabelIds: ["TRASH"] },
  ].map((args) => ({
    toolName,
    title: toolReviewAction(toolName, args, { kind: "gmail", title: "Fallback" }).title,
  })),
);

test("every title the server writes for Gmail can be translated, and reads the same in English", () => {
  const titles = [...new Set(GMAIL_TITLES.map(({ title }) => title))];
  expect(titles).toContain("Move 1,240 messages to Trash");
  expect(titles).toContain("Remove 1 conversation from Trash");
  expect(titles).not.toContain("Fallback");
  const english = createOpenGeniText();
  const marked = createOpenGeniText({
    messages: Object.fromEntries(
      Object.entries(englishMessages)
        .filter(([key]) => key.startsWith("toolActionReview.title."))
        .map(([key, value]) => [key, `[${value}]`]),
    ),
  });
  for (const { toolName, title } of GMAIL_TITLES)
    expect(toolActionTitleInWords(marked, `gmail__${toolName}`, title)).toStartWith("[");
  for (const title of titles) {
    // A number keeps the word after it on its line.
    expect(toolActionTitleInWords(english, undefined, title).replaceAll("\u00a0", " ")).toBe(title);
    expect(toolActionTitleInWords(marked, undefined, title).replaceAll("\u00a0", " ")).toBe(
      `[${title}]`,
    );
  }
});

test("a Gmail action reads in the host's language on its card and in the line after the answer", () => {
  const t = createOpenGeniText({
    messages: {
      ...NORWEGIAN,
      "toolActionReview.title.deleteDraft": "Slett e-postutkast",
      "toolActionReview.title.updateMessages": "Oppdater e-poster",
      "toolActionReview.title.trashMessageCount_one": "Flytt {number} e-post til papirkurven",
      "toolActionReview.title.trashMessageCount_other": "Flytt {number} e-poster til papirkurven",
    },
    locale: "nb-NO",
  });
  const line = (title: string, toolName: string) =>
    noticeDisplayText(t, {
      text: "Approval needed",
      approval: true,
      resolvedAt: "2026-01-01T00:01:00Z",
      approvalActions: [{ id: "a", title, toolName, decision: "approve" }],
    }).replaceAll("\u00a0", " ");
  expect(line("Delete email draft", "delete_draft")).toBe("Du godkjente «Slett e-postutkast».");
  expect(line("Move 1 message to Trash", "trash_message")).toBe(
    "Du godkjente «Flytt 1 e-post til papirkurven».",
  );
  expect(line("Move 1,240 messages to Trash", "batch_modify_messages")).toBe(
    "Du godkjente «Flytt 1 240 e-poster til papirkurven».",
  );
  const card = wordedToolActionReview(
    { ...saved, toolName: "delete_draft", title: "Delete email draft" },
    t,
  );
  expect(card.title).toBe("Slett e-postutkast");
  expect(wordedToolActionReview(card, t).title).toBe("Slett e-postutkast");
  // Another service's messages aren't emails, though its tool's name reads the same.
  expect(toolActionTitleInWords(t, "teams__update_messages", "Update messages")).toBe(
    "Update messages",
  );
  // Anything else stays as it was saved, also when it only begins alike.
  for (const title of ["Move 2 messages to Archive", "Update 2 labels", "Send email to Kari", ""])
    expect(toolActionTitleInWords(t, undefined, title)).toBe(title);
});
