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

test("a change that emails guests is incomplete when its event couldn't be read", () => {
  for (const [toolName, args] of [
    ["update_event", { eventId: "e1", start: "2027-01-05T10:00", sendUpdates: "all" }],
    ["delete_event", { eventId: "e1", sendUpdates: "externalOnly" }],
  ] as const) {
    expect([toolName, toolReviewReach(saved(toolName, args)).complete]).toEqual([toolName, false]);
    expect(approvableUnseen(saved(toolName, args))).toBe(false);
  }
  const quiet = saved("delete_event", { eventId: "e1", sendUpdates: "none" });
  expect(toolReviewReach(quiet).complete).toBe(true);
});

test("an invite or share that names its person by ID is never approved unseen", () => {
  for (const [toolName, args] of [
    ["invite_user", { user_id: "U1", role: "member" }],
    ["teams_add_member", { team: "T1", user: "U1" }],
    ["share_file", { file_id: "F1", user_id: "U1" }],
    ["create_permission", { fileId: "F1", principal: "U1" }],
  ] as const)
    expect([toolName, approvableUnseen(saved(toolName, args))]).toEqual([toolName, false]);
  for (const [toolName, args] of [
    ["revoke_invite", { invite_id: "I1" }],
    ["remove_team_member", { team: "T1", user: "U1" }],
    ["create_issue", { title: "Share the plan" }],
  ] as const)
    expect([toolName, approvableUnseen(saved(toolName, args))]).toEqual([toolName, true]);
});

test("a calendar call with fields left out may hide a guest; other actions stay as they were", () => {
  const many = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`option${index}`, "x"]),
  );
  const meeting = saved("create_event", { ...many, attendees: ["kari@example.com"] });
  expect(meeting.moreFields).toBeGreaterThan(0);
  expect(toolReviewReach(meeting).complete).toBe(false);
  expect(approvableUnseen(meeting)).toBe(false);
  expect(approvableUnseen(saved("create_issue", many))).toBe(true);
});

test("a call that changes an event nobody read is held back, whatever its server calls it", () => {
  const generic = (method: string, path: string, body = {}) =>
    ["call_change_operation", { method, path, body }] as const;
  for (const [toolName, args] of [
    ["me_events_event_cancel", { path: { "event-id": "m1" }, body: { Comment: "Sorry" } }],
    ["me_updateevents", { path: { "event-id": "m1" }, body: { subject: "New" } }],
    ["me_deleteevents", { path: { "event-id": "m1" } }],
    ["me_events_event_accept", { path: { "event-id": "m1" }, body: { SendResponse: true } }],
    generic("POST", "/me/events/m1/cancel"),
    generic("PATCH", "/me/events/m1", { subject: "New" }),
    generic("DELETE", "/me/events/m1"),
    ["update_event", { eventId: "e1", notificationLevel: "ALL" }],
    ["update_event", { eventId: "e1", title: "New" }],
    ["events_patch", { id: "e1", sendUpdates: "all" }],
    ["cancel_event", { eventId: "e1" }],
    ["cancel_meeting", { meeting_id: "m1" }],
  ] as const) {
    const review = saved(toolName, args);
    expect([toolName, args, toolReviewReach(review).complete, approvableUnseen(review)]).toEqual([
      toolName,
      args,
      false,
      false,
    ]);
  }
});

test("a change that says it notifies nobody is complete in its row, but not approved unseen", () => {
  for (const [toolName, args] of [
    ["update_event", { eventId: "e1", notificationLevel: "NONE" }],
    ["me_events_event_decline", { path: { "event-id": "m1" }, body: { SendResponse: false } }],
  ] as const) {
    const review = saved(toolName, args);
    expect([toolName, toolReviewReach(review).complete]).toEqual([toolName, true]);
    expect([toolName, approvableUnseen(review)]).toEqual([toolName, false]);
  }
});

test("a generic call that sends is read by its path", () => {
  for (const path of [
    "/me/messages/AAMk1/send",
    "/me/messages/AAMk1/replyAll",
    "/chats/1/messages",
  ]) {
    const review = saved("call_change_operation", { method: "POST", path, body: {} });
    expect([path, approvableUnseen(review)]).toEqual([path, false]);
  }
  const folder = { method: "POST", path: "/me/mailFolders", body: { displayName: "Receipts" } };
  expect(approvableUnseen(saved("call_change_operation", folder))).toBe(true);
});

test("invites and shares are recognised by any usual name, and look-alikes are not", () => {
  const held = [
    "add_user_to_team",
    "add_team_membership",
    "permissions_create",
    "invitations_create",
    "grant_access",
    "create_shared_link",
    "invite_member_and_list_members",
    "add_remove_members",
  ];
  const free = [
    "update_market_share",
    "add_member_field",
    "create_permission_set",
    "disable_invite_link",
    "delete_shared_link",
    "list_members",
    "create_access_token",
    "create_or_update_file",
    "update_event_type",
    "delete_meeting_notes",
  ];
  const unseen = (toolName: string) => approvableUnseen(saved(toolName, { id: "1" }));
  expect(held.filter(unseen)).toEqual([]);
  expect(free.filter((toolName) => !unseen(toolName))).toEqual([]);
});
