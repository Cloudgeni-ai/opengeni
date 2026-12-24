import { expect, test } from "bun:test";
import type { ToolActionReview } from "../src/tool-action-review";
import { toolReviewFields } from "../src/tool-review-presentation";
import { approvableUnseen, toolReviewReach } from "../src/tool-review-reach";

/** The saved review of a call, as the server words it. */
function saved(
  toolName: string,
  args: unknown,
  fields: Partial<ToolActionReview> = {},
): ToolActionReview {
  return {
    version: 1,
    id: "call-1",
    actionDigest: "digest",
    revision: "1",
    status: "pending",
    title: "Run",
    toolName,
    effects: [],
    ...toolReviewFields(args, undefined, toolName),
    reason: "",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    approveLabel: "Approve action",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...fields,
  } as ToolActionReview;
}
const row = (path: string, label: string, preview: string) => ({
  path,
  label,
  preview,
  truncated: false,
});

test("only an action that reaches nobody can be approved where nobody is named", () => {
  const issue = { title: "Fix login", team: "Web" };
  expect(approvableUnseen(saved("save_issue", issue))).toBe(true);
  for (const [toolName, args] of [
    ["send_email", { to: "kari@example.com", subject: "Lunch" }],
    // Nothing says who gets it.
    ["me_messages_message_send", { path: { "message-id": "AAMk" } }],
    ["slack_send_message", { channel: "C1", text: "Hello" }],
    ["create_event", { title: "Lunch", attendees: ["kari@example.com"] }],
  ] as const)
    expect([toolName, approvableUnseen(saved(toolName, args))]).toEqual([toolName, false]);
});

test("an action that is decided, lacks access or isn't named is never approved unseen", () => {
  const issue = { title: "Fix login" };
  for (const fields of [
    { status: "approved" },
    { availableActions: ["reject"] },
    { accessNeeded: { providers: ["gmail"] } },
    { consequenceKind: "external" },
    { toolName: undefined },
  ] as unknown as Partial<ToolActionReview>[])
    expect([fields, approvableUnseen(saved("save_issue", issue, fields))]).toEqual([fields, false]);
});

test("an app action is approved unseen unless its question names a person", () => {
  const ask = (title: string) =>
    approvableUnseen(saved("admin_action_call", {}, { title, fields: [], moreFields: 0 }));
  expect(ask("Rename this workspace to Acme?")).toBe(true);
  expect(ask("Invite kari@example.com to this workspace?")).toBe(false);
});

test("facts read from the provider name guests one by one, and say what is missing", () => {
  const fields = [
    row("/$target/0", "Event", "Planning"),
    row("/$target/1", "Guests", "a@example.com, b@example.com"),
  ];
  const known = saved("delete_event", {}, { fields, moreFields: 0 });
  expect(toolReviewReach(known)).toMatchObject({
    facts: [
      { label: "Event", values: ["Planning"], people: false },
      { label: "Guests", values: ["a@example.com", "b@example.com"], people: true },
    ],
    complete: true,
    unread: [],
  });
  expect(approvableUnseen(known)).toBe(false);
  const missing = saved(
    "delete_event",
    {},
    { fields: [row("/$unread/0", "Event", "Couldn't be loaded")], moreFields: 0 },
  );
  expect(toolReviewReach(missing)).toEqual({ facts: [], complete: false, unread: ["Event"] });
  expect(approvableUnseen(missing)).toBe(false);
});

/** A calendar event's card, as the server words it from the event it read. */
const calendar = (
  toolName: string,
  args: object,
  event: object,
  extra: ReturnType<typeof row>[] = [],
) => {
  const context = { event: { title: "Planning", when: "Tue 5 Jan 2027, 10:00–11:00", ...event } };
  const { fields, moreFields } = toolReviewFields(args, context as never, toolName);
  return saved(toolName, {}, { fields: [...fields, ...extra], moreFields });
};
const GUESTS = { guests: ["a@example.com", "b@example.com"], emails: "all" };

test("a new or deleted event names its guests, and one without guests reaches nobody", () => {
  for (const [toolName, args] of [
    ["create_event", { title: "Planning", start: "2027-01-05T10:00" }],
    ["delete_event", { eventId: "e1" }],
  ] as const) {
    const meeting = calendar(toolName, args, GUESTS);
    expect(toolReviewReach(meeting)).toMatchObject({
      facts: [
        { label: "Event", values: ["Planning"] },
        { label: "Guests", values: ["a@example.com", "b@example.com"], people: true },
      ],
      complete: true,
    });
    expect(approvableUnseen(meeting)).toBe(false);
    const alone = calendar(toolName, args, {});
    expect(toolReviewReach(alone)).toEqual({ facts: [], complete: true, unread: [] });
    expect(approvableUnseen(alone)).toBe(true);
  }
});

test("a change that emails guests is complete only once it names who they are", () => {
  for (const emails of ["all", "externalOnly"]) {
    const renamed = calendar(
      "update_event",
      { eventId: "e1", title: "New" },
      { ...GUESTS, emails },
    );
    expect(toolReviewReach(renamed)).toEqual({ facts: [], complete: false, unread: [] });
    expect(approvableUnseen(renamed)).toBe(false);
  }
  const adds = { eventId: "e1", addAttendees: ["c@example.com"] };
  expect(toolReviewReach(calendar("update_event", adds, GUESTS))).toMatchObject({
    facts: [{ label: "Add guests", values: ["c@example.com"] }],
    complete: false,
  });
  const now = [row("/$target/0", "Guests now", "a@example.com, b@example.com")];
  expect(toolReviewReach(calendar("update_event", adds, GUESTS, now)).complete).toBe(true);
  // Naming only the organizer leaves the guests out.
  const organizer = [row("/$target/0", "Organizer", "kari@example.com")];
  expect(toolReviewReach(calendar("update_event", adds, GUESTS, organizer)).complete).toBe(false);
});

test("a change nobody is emailed about can be approved in its row, but not unseen", () => {
  const args = { eventId: "e1", title: "New" };
  const quiet = calendar("update_event", args, { ...GUESTS, emails: "none" });
  expect(toolReviewReach(quiet).complete).toBe(true);
  expect(approvableUnseen(quiet)).toBe(false);
  expect(approvableUnseen(calendar("update_event", args, {}))).toBe(true);
});
