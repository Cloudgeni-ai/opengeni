import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { electronStub, FakeNotification } from "./electron-stub";

mock.module("electron", () => electronStub);

import type { ListInboxResponse, OpenGeniClient } from "@opengeni/sdk";

// After the stub: the notifier imports Electron.
const { InboxNotifier } = await import("../src/main/inbox-notifier");

beforeEach(() => {
  FakeNotification.supported = true;
  FakeNotification.shown = [];
});
afterEach(() => {
  FakeNotification.supported = false;
});

const approval = {
  id: "approval",
  workspaceId: "w",
  sessionId: "s",
  sessionTitle: "Trip",
  kind: "approval",
  sourceKey: "a1",
  title: "Send email",
  subtitle: "",
  body: "",
  facts: [],
  link: null,
  eventSequence: null,
  choices: [],
  urgency: "normal",
  status: "open",
  unread: true,
  snoozedUntil: null,
  createdAt: "2026-12-08T00:00:00Z",
  updatedAt: "2026-12-08T00:00:00Z",
  resolvedAt: null,
  sessionAvailable: true,
};
const inboxOf = (items: unknown[]) =>
  ({
    items,
    notices: [],
    billingNotifications: [],
    needsYouCount: items.length,
    unreadCount: 0,
  }) as unknown as ListInboxResponse;
/** The server says which tools it knows (`knownHarmless`). */
const review = (toolName: string, fields: unknown[], knownHarmless = true) => ({
  status: "pending",
  availableActions: ["approve", "reject"],
  toolName,
  title: "",
  fields,
  moreFields: 0,
  ...(knownHarmless ? { knownHarmless } : {}),
});
const field = (key: string, preview: string) => ({
  path: `/${key}`,
  key,
  label: key,
  preview,
  truncated: false,
});
const EMAIL = review("gmail_send_message", [field("to", "kari@example.com")]);

/** A notifier that has already read an empty inbox, so what comes next is announced. */
async function notifying(
  read: () => Promise<unknown>,
  entry: object = approval,
  { settle = true, cards = false } = {},
) {
  const seen = { decisions: [] as unknown[], opened: [] as string[], items: [] as unknown[] };
  const client = {
    listInbox: async () => inboxOf(seen.items),
    listDecisionCards: async () => ({ enabled: cards, cards: [] }),
    getToolActionReview: read,
    sendApprovalDecision: async (_workspaceId: string, _sessionId: string, input: unknown) => {
      seen.decisions.push(input);
    },
  } as unknown as OpenGeniClient;
  const notifier = new InboxNotifier({
    accounts: () => [{ id: "a", label: null }],
    client: async () => client,
    open: (_accountId, item) => seen.opened.push(item.id),
    openCard: () => undefined,
    unauthorized: () => undefined,
    setBadge: () => undefined,
    readTimeoutMs: 20,
  });
  await notifier.poll();
  seen.items = [entry];
  await notifier.poll();
  if (settle) await Bun.sleep(40);
  return { seen, notifier };
}
const labels = () => FakeNotification.shown.map((each) => each.options.actions?.map((a) => a.text));

test("an email's notification opens the app instead of approving it", async () => {
  const { seen } = await notifying(async () => EMAIL);
  expect(labels()).toEqual([["Open session", "Deny"]]);
  FakeNotification.shown[0]!.press("Open session");
  await Bun.sleep(5);
  expect(seen.opened).toEqual(["approval"]);
  expect(seen.decisions).toEqual([]);
  FakeNotification.shown[0]!.press("Deny");
  await Bun.sleep(5);
  expect(seen.decisions).toEqual([{ approvalId: "a1", decision: "reject" }]);
});

test("a send whose name is one word or names only the provider isn't approved unseen", async () => {
  for (const toolName of ["sendemail", "outlook_reply"]) {
    FakeNotification.shown = [];
    await notifying(async () => review(toolName, [field("body", "Hi")]));
    expect([toolName, labels()]).toEqual([toolName, [["Open session", "Deny"]]]);
  }
});

test("an action that reaches nobody is still approved from its notification", async () => {
  const { seen } = await notifying(async () => review("create_label", [field("name", "Receipts")]));
  expect(labels()).toEqual([["Approve", "Deny"]]);
  FakeNotification.shown[0]!.press("Approve");
  await Bun.sleep(5);
  expect(seen.decisions).toEqual([{ approvalId: "a1", decision: "approve" }]);
  expect(seen.opened).toEqual([]);
});

test("a known tool that names a person opens the app", async () => {
  await notifying(async () => review("create_draft", [field("to", "kari@example.com")]));
  expect(labels()).toEqual([["Open session", "Deny"]]);
});

test("a tool the server doesn't know opens the app instead of being approved", async () => {
  for (const toolName of ["launch_campaign", "transfer_funds", "create_label"]) {
    FakeNotification.shown = [];
    await notifying(async () => review(toolName, [field("id", "1")], false));
    expect([toolName, labels()]).toEqual([toolName, [["Open session", "Deny"]]]);
  }
});

test("an email the person may have changed on its card is never approved from its notification", async () => {
  // Saving a draft nobody is named in yet reaches nobody.
  const draft = review("create_draft", [
    { ...field("textBody", "Hi"), path: "/$email/textBody", label: "Message" },
  ]);
  const editable = { kind: "email", to: [], cc: [], bcc: [], subject: [], body: [{ text: "Hi" }] };
  await notifying(async () => ({ ...draft, editable }), approval, { cards: true });
  expect(labels()).toEqual([["Open session", "Deny"]]);
  // With decision cards off nothing can be changed, and the server offers no editable part.
  FakeNotification.shown = [];
  await notifying(async () => draft);
  expect(labels()).toEqual([["Approve", "Deny"]]);
});

test("an old notification doesn't approve an email that can be changed by now", async () => {
  const draft = review("create_draft", []);
  let now: object = draft;
  const { seen } = await notifying(async () => now);
  expect(labels()).toEqual([["Approve", "Deny"]]);
  now = {
    ...draft,
    editable: { kind: "email", to: [], cc: [], bcc: [], subject: [], body: [] },
  };
  FakeNotification.shown[0]!.press("Approve");
  await Bun.sleep(5);
  expect(seen.decisions).toEqual([]);
  expect(seen.opened).toEqual(["approval"]);
});

for (const [name, read] of [
  ["can't be read", () => Promise.reject(new Error("unavailable"))],
  ["never arrive", () => new Promise(() => undefined)],
] as const)
  test(`an approval whose details ${name} is announced without Approve`, async () => {
    await notifying(read);
    expect(labels()).toEqual([["Open session", "Deny"]]);
  });

test("a change to a meeting with guests opens the app; one without guests is approved", async () => {
  const event = (...rows: [string, string][]) =>
    review(
      "update_event",
      rows.map(([key, preview]) => ({ ...field(key, preview), path: `/$event/${key}` })),
    );
  const change: [string, string][] = [
    ["event", "Planning · Tue 5 Jan 2027, 10:00–11:00"],
    ["title", "New title"],
  ];
  await notifying(async () => event(...change, ["sendUpdates", "Yes, to every guest"]));
  expect(labels()).toEqual([["Open session", "Deny"]]);
  FakeNotification.shown = [];
  await notifying(async () => event(...change));
  expect(labels()).toEqual([["Approve", "Deny"]]);
});

test("a server's question keeps its buttons without reading a review", async () => {
  let reads = 0;
  await notifying(
    async () => {
      reads += 1;
      return EMAIL;
    },
    { ...approval, serverQuestion: { kind: "confirm" } },
  );
  expect(labels()).toEqual([["Approve", "Deny"]]);
  expect(reads).toBe(0);
});

test("an approval decided while its details were read isn't announced", async () => {
  const details = Promise.withResolvers<unknown>();
  const { seen, notifier } = await notifying(() => details.promise, approval, { settle: false });
  seen.items = [];
  await notifier.poll();
  details.resolve(EMAIL);
  await Bun.sleep(5);
  expect(FakeNotification.shown).toEqual([]);
});

test("an account signed out while the details were read gets no notification", async () => {
  const details = Promise.withResolvers<unknown>();
  const { notifier } = await notifying(() => details.promise, approval, { settle: false });
  notifier.forget("a");
  details.resolve(EMAIL);
  await Bun.sleep(5);
  expect(FakeNotification.shown).toEqual([]);
});
