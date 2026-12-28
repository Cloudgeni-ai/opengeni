import { expect, test } from "bun:test";
import type { ToolActionReview } from "../src/tool-action-review";
import { toolReviewFields } from "../src/tool-review-presentation";
import {
  approvableUnseen,
  approvalNeedsCard,
  readsAsReachingNobody,
  toolReviewReach,
} from "../src/tool-review-reach";

/** The saved review of a call, as the server words it. */
function saved(
  toolName: string,
  args: unknown,
  fields: Partial<ToolActionReview> = {},
  presentation?: Parameters<typeof toolReviewFields>[1],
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
    ...toolReviewFields(args, presentation, toolName),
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

test("an email a person can change is never approved where its text isn't shown", () => {
  const draft = saved("create_draft", {}, { fields: [row("/$email/textBody", "Message", "Hi")] });
  expect(approvableUnseen(draft)).toBe(true);
  const editable = { kind: "email" as const, to: [], cc: [], bcc: [], subject: [], body: [] };
  expect(approvableUnseen({ ...draft, editable })).toBe(false);
});

test("only an action that reaches nobody can be approved where nobody is named", () => {
  expect(approvableUnseen(saved("create_label", { name: "Receipts" }))).toBe(true);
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
  const label = { name: "Receipts" };
  for (const fields of [
    { status: "approved" },
    { availableActions: ["reject"] },
    { accessNeeded: { providers: ["gmail"] } },
    { consequenceKind: "external" },
    { toolName: undefined },
  ] as unknown as Partial<ToolActionReview>[])
    expect([fields, approvableUnseen(saved("create_label", label, fields))]).toEqual([
      fields,
      false,
    ]);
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

const said = (review: ToolActionReview) =>
  toolReviewReach(review).facts.map((fact) => [fact.label, ...fact.values]);

test("a new or deleted event names its guests, and one without guests reaches nobody", () => {
  for (const [toolName, args] of [
    ["create_event", { title: "Planning", start: "2027-01-05T10:00" }],
    ["delete_event", { eventId: "e1" }],
  ] as const) {
    const meeting = calendar(toolName, args, GUESTS);
    expect(toolReviewReach(meeting)).toMatchObject({
      facts: [
        { label: "Event", values: ["Planning"] },
        { label: "When", values: ["Tue 5 Jan 2027, 10:00–11:00"] },
        { label: "Guests", values: ["a@example.com", "b@example.com"], people: true },
      ],
      complete: true,
    });
    expect(approvableUnseen(meeting)).toBe(false);
    const alone = calendar(toolName, args, {});
    expect(said(alone)).toEqual([
      ["Event", "Planning"],
      ["When", "Tue 5 Jan 2027, 10:00–11:00"],
    ]);
    expect(toolReviewReach(alone).complete).toBe(true);
    // A deletion is approved on its card, whoever it reaches.
    expect(approvableUnseen(alone)).toBe(toolName === "create_event");
  }
});

test("a change that emails guests is complete only once it names who they are", () => {
  for (const emails of ["all", "externalOnly"]) {
    const renamed = calendar(
      "update_event",
      { eventId: "e1", title: "New" },
      { ...GUESTS, emails },
    );
    expect(said(renamed)).toEqual([
      ["Event", "Planning · Tue 5 Jan 2027, 10:00–11:00"],
      ["Title", "New"],
    ]);
    expect(toolReviewReach(renamed).complete).toBe(false);
    expect(approvableUnseen(renamed)).toBe(false);
  }
  const adds = { eventId: "e1", addAttendees: ["c@example.com"] };
  expect(toolReviewReach(calendar("update_event", adds, GUESTS))).toMatchObject({
    facts: [
      { label: "Event", values: ["Planning · Tue 5 Jan 2027, 10:00–11:00"] },
      { label: "Add guests", values: ["c@example.com"] },
    ],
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

test("a changed event says its new title and time, whoever its guests are", () => {
  const moved = { ...GUESTS, movesTo: "Wed 6 Jan 2027, 10:00–11:00", emails: "none" };
  const args = { eventId: "e1", title: "New", start: "2027-01-06T10:00", description: "Notes" };
  const changes = [
    ["Event", "Planning · Tue 5 Jan 2027, 10:00–11:00"],
    ["Title", "New"],
    ["When", "Wed 6 Jan 2027, 10:00–11:00"],
  ];
  const now = [row("/$target/0", "Guests now", "a@example.com, b@example.com")];
  const guests = calendar("update_event", args, moved, now);
  expect(said(guests)).toEqual([...changes, ["Guests now", "a@example.com", "b@example.com"]]);
  expect(approvableUnseen(guests)).toBe(false);
  const alone = calendar("update_event", args, { movesTo: moved.movesTo });
  expect(said(alone)).toEqual(changes);
  expect(approvableUnseen(alone)).toBe(true);
});

test("an event only its call describes says its new title and time", () => {
  const time = (hour: string) => ({ dateTime: `2027-01-06T${hour}:00`, timeZone: "Europe/Oslo" });
  const outlook = saved(
    "me_updateevents",
    {
      path: { "event-id": "m1" },
      body: { subject: "New", start: time("10:00"), end: time("11:00") },
    },
    {},
    { kind: "api" },
  );
  outlook.fields.unshift(row("/$target/0", "Event", "Planning"));
  expect(said(outlook)).toEqual([
    ["Event", "Planning"],
    ["Subject", "New"],
    ["Starts", "2027-01-06 10:00 (Europe/Oslo)"],
    ["Ends", "2027-01-06 11:00 (Europe/Oslo)"],
  ]);
  const google = { id: "e1", summary: "New", start: time("10:00"), sendUpdates: "none" };
  expect(said(saved("events_patch", google))).toEqual([
    ["Summary", "New"],
    ["Start · Date time", "2027-01-06T10:00:00"],
  ]);
  // Nothing here is an event's own title or time.
  for (const [toolName, args] of [
    ["create_issue", { title: "Meeting", start: "2027-01-06" }],
    ["list_events", { start: "2027-01-06", end: "2027-01-07" }],
    ["create_event_type", { title: "Webinar" }],
  ] as const)
    expect([toolName, said(saved(toolName, args))]).toEqual([toolName, []]);
  const repeats = {
    eventId: "e1",
    recurrence: { range: { type: "endDate" }, start: "x", end: "y" },
  };
  expect(said(saved("update_event", repeats))).toEqual([]);
});

test("people mentioned in a chat already read it there; anywhere else they may be missing", () => {
  const message = (path: object, tool = "chats_createmessages") =>
    saved(
      tool,
      { path, body: { body: { content: "Hi" }, mentions: [{ id: 0, mentionText: "Kari" }] } },
      {},
      { kind: "api" },
    );
  const chat = message({ "chat-id": "19:launch@thread.v2" });
  expect(said(chat)).toEqual([["Chat ID", "19:launch@thread.v2"]]);
  expect(toolReviewReach(chat).complete).toBe(true);
  expect(approvableUnseen(chat)).toBe(false);
  const channel = message({ "team-id": "t1", "channel-id": "c1" }, "teams_channels_createmessages");
  expect(toolReviewReach(channel).complete).toBe(true);
  // No chat is shown.
  expect(toolReviewReach(message({})).complete).toBe(false);
  // The chat's members couldn't be loaded, or the review left fields out.
  const unread = [row("/$unread/0", "Chat members", "Couldn't be loaded"), ...chat.fields];
  expect(toolReviewReach({ ...chat, fields: unread })).toMatchObject({
    complete: false,
    unread: ["Chat members"],
  });
  expect(toolReviewReach({ ...chat, moreFields: 1 }).complete).toBe(false);
  // Sent to one person: a mention may name someone else.
  const direct = saved("send_message", { user_id: "U1", text: "Hi", mentions: [{ a: 1, b: 2 }] });
  expect(toolReviewReach(direct).complete).toBe(false);
});

test("an email thread's ID doesn't say who gets the reply", () => {
  const mentions = [{ a: 1, b: 2 }];
  for (const [toolName, args] of [
    ["reply_to_email", { conversation_id: "<CAF1@mail.example.com>", body: "Hi" }],
    ["reply_to_email", { conversation_id: "CAF1@mail.example.com", body: "Hi" }],
    ["reply_to_message", { conversation_id: "<CAF1@mail.example.com>", text: "Hi" }],
    ["send_email", { to: "a@example.com", conversation_id: "c1", body: "Hi", mentions }],
  ] as const)
    expect([args, toolReviewReach(saved(toolName, args)).complete]).toEqual([args, false]);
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
    expect([toolName, readsAsReachingNobody(saved(toolName, args))]).toEqual([toolName, false]);
  for (const [toolName, args] of [
    ["revoke_invite", { invite_id: "I1" }],
    ["remove_team_member", { team: "T1", user: "U1" }],
    ["create_issue", { title: "Share the plan" }],
  ] as const)
    expect([toolName, readsAsReachingNobody(saved(toolName, args))]).toEqual([toolName, true]);
});

test("a calendar call with fields left out may hide a guest; other actions stay as they were", () => {
  const many = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`option${index}`, "x"]),
  );
  const meeting = saved("create_event", { ...many, attendees: ["kari@example.com"] });
  expect(meeting.moreFields).toBeGreaterThan(0);
  expect(toolReviewReach(meeting).complete).toBe(false);
  expect(readsAsReachingNobody(meeting)).toBe(false);
  expect(readsAsReachingNobody(saved("create_issue", many))).toBe(true);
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
    expect([
      toolName,
      args,
      toolReviewReach(review).complete,
      readsAsReachingNobody(review),
    ]).toEqual([toolName, args, false, false]);
  }
});

test("a change that says it notifies nobody is complete in its row, but not approved unseen", () => {
  for (const [toolName, args] of [
    ["update_event", { eventId: "e1", notificationLevel: "NONE" }],
    ["me_events_event_decline", { path: { "event-id": "m1" }, body: { SendResponse: false } }],
  ] as const) {
    const review = saved(toolName, args);
    expect([toolName, toolReviewReach(review).complete]).toEqual([toolName, true]);
    expect([toolName, readsAsReachingNobody(review)]).toEqual([toolName, false]);
  }
});

test("a generic call is held back when its path or body may reach someone it doesn't show", () => {
  // An ID that reads like a verb reaches nobody when a message is moved.
  const moved = { method: "POST", path: "/me/messages/notify-user/move", body: {} };
  expect(toolReviewReach(saved("call_change_operation", moved)).complete).toBe(true);
  const generic = (method: string, path: string, body?: object | string) =>
    saved("call_change_operation", { method, path, ...(body ? { body } : {}) });
  const id = `AAMk${"x".repeat(150)}`;
  const person = { emailAddress: { address: "kari@example.com" } };
  for (const [method, path, body] of [
    ["POST", "/me/messages/AAMk1/send"],
    ["POST", "/me/messages/AAMk1/replyAll", {}],
    ["POST", "/chats/1/messages", { body: { content: "Hi" } }],
    ["POST", "/me/events", { subject: "Lunch", attendees: [person] }],
    ["POST", "/me/events/m1/forward", { ToRecipients: [person] }],
    ["POST", "/me/calendar/calendarPermissions", { ...person, role: "read" }],
    ["POST", "/drives/d/items/i/permissions", { grantedToV2: { user: { id: "U1" } } }],
    ["PATCH", "/drives/d/items/i/permissions/1", { roles: ["write"] }],
    ["POST", "/drives/d/items/i/invite", { recipients: [person], roles: ["read"] }],
    ["POST", "/teams/t/members", { roles: ["owner"], user: { id: "U1" } }],
    ["POST", "/me/mailFolders/inbox/messageRules", { actions: { forwardTo: [person] } }],
    // The review cuts a long path before the action it ends in.
    ["POST", `/me/mailFolders/${id}/messages/${id}/send`],
    ["POST", `/me/calendars/${id}/events/${id}/cancel`],
    // The server decodes the path before it calls it.
    ["POST", "/me/events/m1/%63ancel"],
    ["PATCH", "/me/%65vents/m1", { subject: "New" }],
    ["POST", "/me/%73endMail", { message: { toRecipients: [person] } }],
    ["POST", "/me/events/%/cancel"],
    // An ID that reads like a word.
    ["DELETE", "/me/events/get"],
    ["POST", "/me/events/log-1/cancel"],
    ["POST", "/me/messages/AAMk1-get-9x/reply", { comment: "Yes" }],
    ["POST", "/me/messages/AAMk1-get-9x/forward", { ToRecipients: [person] }],
    ["POST", "/me/mailFolders/drafts/messages/m1/reply", { comment: "Yes" }],
    ["POST", "/me/messages/AAMk1-cancel/send"],
    // A body sent as text, and one that turns on automatic replies.
    ["POST", "/me/events", JSON.stringify({ attendees: [person] })],
    ["PATCH", "/me/mailboxSettings", { automaticRepliesSetting: { status: "alwaysEnabled" } }],
    ["POST", "/me/events/m1/permanentDelete"],
  ] as [string, string, (object | string)?][]) {
    const review = generic(method, path, body);
    expect([path, toolReviewReach(review).complete, readsAsReachingNobody(review)]).toEqual([
      path,
      false,
      false,
    ]);
  }
  for (const [method, path, body] of [
    ["POST", "/me/mailFolders", { displayName: "Receipts" }],
    ["POST", "/me/messages/AAMk1/move", { destinationId: "archive" }],
    ["PATCH", "/me/messages/AAMk1", { isRead: true }],
    ["DELETE", "/me/messages/AAMk1"],
    ["POST", "/me/messages/AAMk1/createReply", {}],
    ["POST", "/me/messages/AAMk1/createReplyAll", {}],
    ["POST", "/me/messages/AAMk1/createForward", { toRecipients: [person] }],
    ["POST", "/me/messages/AAMk1/attachments/createUploadSession", { AttachmentItem: { size: 1 } }],
  ] as [string, string, (object | string)?][]) {
    const review = generic(method, path, body);
    expect([path, toolReviewReach(review).complete]).toEqual([path, true]);
  }
});

test("a generic call that shares or adds a member by ID is never approved unseen", () => {
  for (const [path, body] of [
    ["/me/drive/items/i/createLink", { type: "view", scope: "anonymous" }],
    ["/teams/t/members", { userId: "U1" }],
    ["/groups/g/members/$ref", { "@odata.id": "https://graph.microsoft.com/v1.0/users/U1" }],
  ] as const) {
    const review = saved("call_change_operation", { method: "POST", path, body });
    expect([path, readsAsReachingNobody(review)]).toEqual([path, false]);
  }
});

test("reading an event is not a change to it, and cancelling one always tells its guests", () => {
  for (const toolName of ["get_event", "list_event_attendees", "track_event", "log_event"])
    expect([toolName, toolReviewReach(saved(toolName, { eventId: "e1" })).complete]).toEqual([
      toolName,
      true,
    ]);
  for (const [toolName, args] of [
    ["manage_event", { action: "delete", event_id: "e1" }],
    ["find_and_update_event", { id: "e1" }],
    ["me_events_event_cancel", { body: { SendResponse: false } }],
  ] as const)
    expect([toolName, toolReviewReach(saved(toolName, args)).complete]).toEqual([toolName, false]);
});

test("a tool that writes to or calls someone without saying send is held back; look-alikes are not", () => {
  const held = [
    "schedule_message",
    "slack_schedule_message",
    "scheduleEmail",
    "schedule_call",
    "notify_user",
    "notifyTeam",
    "pagerduty_notify",
    "make_call",
    "twilio_create_call",
    "make_phone_call",
    "call_customer",
    "text_customer",
    "email_customer",
    "email_all_users",
    "message_user",
    "dm_user",
    "find_and_email_customer",
    "make_call_to_customer",
    "create_call_with_team",
    "email_invoice",
    "remind_user",
    "ping_channel",
    "alert_team",
    "call_phone_number",
    "text_number",
  ];
  const free = [
    "list_scheduled_messages",
    "cancel_schedule_message",
    "delete_scheduled_message",
    "schedule_backup",
    "schedule_job",
    "get_call",
    "list_calls",
    "get_call_participants",
    "create_call_log",
    "make_api_call",
    "call_function",
    "call_tool",
    "text_search",
    "text_to_speech",
    "email_search",
    "create_email_contact",
    "email_contacts_list",
    "message_list",
    "get_message_recipients",
    "update_notify_settings",
    "notify_settings_update",
    "buy_phone_number",
    "release_phone_number",
    "phone_number_lookup",
    "twilio_phone_number_provision",
    "rename_text_channel",
    "archive_email_contact",
    "merge_email_contacts",
    "block_message_user",
    "download_email_invoice",
    "create_alert_group",
  ];
  const unseen = (toolName: string) => readsAsReachingNobody(saved(toolName, { ref: "1" }));
  expect(held.filter(unseen)).toEqual([]);
  expect(free.filter((toolName) => !unseen(toolName))).toEqual([]);
});

test("the fields decide when a name can be read both ways", () => {
  // "text" may be the verb or the kind of channel, and "twilio" a service or "pause" a verb.
  for (const toolName of ["twilio_text_customer", "pause_text_channel", "acme_email_contact"]) {
    const unseen = (args: object) => readsAsReachingNobody(saved(toolName, args));
    expect([toolName, unseen({ ref: "1" })]).toEqual([toolName, true]);
    for (const args of [
      { ref: "1", recipient_id: "u1" },
      { ref: "1", phone_number: "+4712345678" },
      { ref: "1", message: "On our way" },
      { customer_id: "c1", template_id: "t1" },
      { ref: "1", blocks: [{ type: "section" }, { type: "divider" }] },
    ])
      expect([toolName, args, unseen(args)]).toEqual([toolName, args, false]);
    // A field the review leaves out may be the one that says it.
    const cut = { ...saved(toolName, { ref: "1" }), moreFields: 1 };
    expect([toolName, readsAsReachingNobody(cut)]).toEqual([toolName, false]);
  }
  // Another verb settles it, whatever the fields are.
  for (const toolName of ["buy_phone_number", "rename_text_channel"])
    expect(toolReviewReach(saved(toolName, { phone_number: "+4712345678" })).complete).toBe(true);
});

test("a row says who such a tool reaches, and doesn't offer Approve when it can't", () => {
  const reach = (toolName: string, args: object) => toolReviewReach(saved(toolName, args));
  expect(reach("text_customer", { phone: "+4712345678", text: "On our way" })).toMatchObject({
    facts: [{ values: ["+4712345678"] }],
    complete: true,
  });
  expect(reach("schedule_message", { channel: "C1", text: "Hello" }).complete).toBe(true);
  expect(reach("call_customer", { ref: "1" }).complete).toBe(false);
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
    "assign_role_to_user",
    "set_file_permissions",
    "enroll_user",
    "cancel_booking",
    "postpone_meeting",
    "update_event_summary",
    "delete_calendar_item",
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
    "delete_event_hub",
    "edit_meeting_agenda",
    "update_share_price",
    "add_user_story_to_sprint",
    "delete_meeting_notes",
  ];
  const unseen = (toolName: string) => readsAsReachingNobody(saved(toolName, { id: "1" }));
  expect(held.filter(unseen)).toEqual([]);
  expect(free.filter((toolName) => !unseen(toolName))).toEqual([]);
});

type Needs = Parameters<typeof approvalNeedsCard>[0];
/** The server's answer for a call, from its whole review and the rows it keeps. */
const needsCard = (
  toolName: string,
  args: Record<string, unknown>,
  more: Partial<Needs> = {},
  context?: Parameters<typeof toolReviewFields>[1],
) =>
  approvalNeedsCard({
    toolName,
    args,
    shown: toolReviewFields(args, context, toolName).fields,
    all: toolReviewFields(args, context, toolName, Infinity).fields,
    ...more,
  });
const filler = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${index}`, `v${index}`]));
const ann = "ann@example.com";

test("an action that adds, removes or clears people is approved on its card only", () => {
  const held: [string, Record<string, unknown>, Partial<Needs>?][] = [
    ["save_record", { watchers: [], id: "1" }, { changes: [{ key: "attendees" }] }],
    ["save_record", { id: "1" }, { changes: [{ key: "body.toRecipients" }] }],
    ["add_attendees", { eventId: "e1", people: ["x"] }],
    ["set_cc", { id: "1", value: ann }],
    ["recipients_remove", { id: "1" }],
    ["removeGuest", { id: "1" }],
    ["manage_event", { eventId: "e1", addAttendees: [ann] }, { event: true }],
    ["save_event", { eventId: "e1", removeAttendees: [ann] }, { event: true }],
    // The list sent replaces the one that is there, which may name others.
    ["update_event", { eventId: "e1", attendees: [ann] }, { event: true }],
    ["update_event", { eventId: "e1", attendees: [] }, { event: true }],
    ["update_record", { id: "1", recipients: null }],
    ["update_record", { id: "1", to: [] }],
    ["update_mail", { id: "1", to: "" }],
    ["update_mail", { id: "1", to: null }],
    ["update_forward", { id: "1", to: { address: ann } }],
    ["update_forward", { id: "1", to: "+47 912 34 567" }],
    ["upsert_deal", { id: "1", participants: [] }],
    ["save_ticket", { id: "1", ccEmails: [] }],
    ["save_draft", { id: "1", to: [] }],
    ["reset_attendees", { id: "1" }],
    ["call_change_operation", { method: "PATCH", path: "/me/events/1", body: { attendees: [] } }],
    ["call_change_operation", { method: "DELETE", path: "/events/1/attendees/2" }],
    ["call_change_operation", { method: "DELETE", path: "/events/1/attendee%73/2" }],
    ["call_change_operation", { method: "DELETE", path: "/events/1/%zz/2" }],
    ["update_sms", { id: "1", to: "" }],
    ["update_notification", { id: "1", to: null }],
    ["call_change_operation", { method: "POST", path: "/events/1/guests?notify=1", body: {} }],
  ];
  for (const [toolName, args, more] of held)
    expect([toolName, args, needsCard(toolName, args, more)]).toEqual([toolName, args, true]);
});

test("people outside the rows a review keeps hold its Approve back", () => {
  const late = { ...filler(16), recipient: ann };
  expect(needsCard("create_record", late)).toBe(true);
  expect(needsCard("create_record", { ...filler(15), recipient: ann })).toBe(false);
  // Whatever the field that names them is called.
  for (const cut of [
    { emails: [ann] },
    { sharedWith: [ann] },
    { assigneeEmail: ann },
    { crew: [{ contact: `Ann <${ann}>` }] },
    { notifyEmails: `${ann}, bob@example.com` },
    { members: ["U1"] },
    { watchers: ["U1"] },
    { users: ["U1"] },
    { userIds: ["U1"] },
    { watcherIds: ["U1"] },
    { assignees: ["U1"] },
    { ["x".repeat(300)]: { watchers: ["U1"] } },
    { to: ["U1", "U2"] },
  ])
    expect([cut, needsCard("create_ticket", { ...filler(17), ...cut })]).toEqual([cut, true]);
  // Text that mentions an address, a count or a sender names nobody.
  for (const cut of [
    { notes: `Ask ${ann} about it` },
    { members: 5 },
    { watchers: [] },
    { to: "Done" },
    { from: ann },
    { image: "@2x" },
    { host: "root@10.0.0.1" },
    { package: "left-pad@1.3.0" },
    { editor: "vscode" },
  ])
    expect([cut, needsCard("create_ticket", { ...filler(17), ...cut })]).toEqual([cut, false]);
  // A message's "to" is somebody, also when it is only an ID.
  expect(needsCard("post_message", { ...filler(17), to: "U123" })).toBe(true);
  // In an API integration's request, the body's rows are cut the same way.
  const api = { kind: "api" } as Parameters<typeof toolReviewFields>[1];
  const request = { path: { id: "1" }, body: late };
  expect(needsCard("records_create", request, {}, api)).toBe(true);
  expect(needsCard("records_create", { body: { recipient: ann } }, {}, api)).toBe(false);
  // However deep the call puts them.
  let nested: Record<string, unknown> = { recipients: [ann] };
  for (let depth = 0; depth < 12; depth++) nested = { inner: nested };
  expect(needsCard("create_record", nested)).toBe(true);
  // A target the provider was asked about that no longer fits.
  expect(
    approvalNeedsCard({
      toolName: "delete_event",
      args: { eventId: "e1" },
      shown: [],
      all: [row("/$target/0", "Guests", ann)],
    }),
  ).toBe(true);
});

test("an action without recipients, or that names all of them, keeps Approve", () => {
  const free: [string, Record<string, unknown>, Partial<Needs>?][] = [
    ["save_issue", { title: "Fix login", team: "Web" }],
    ["update_issue", { ...filler(30), id: "1" }],
    ["update_guest_settings", { id: "1", theme: "dark" }],
    ["set_guest_count", { id: "1", count: 4 }],
    ["update_event", { eventId: "e1", title: "Planning" }, { event: true }],
    ["update_issue", { id: "1", to: "Done" }],
    ["update_silence", { id: "1", to: "2026-01-03T00:00:00+02:00" }],
    ["edit_file", { path: "a.ts", edits: [{ from: "x", to: "" }] }],
    ["generate_report", { from: null, to: null }],
    ["update_schedule", { id: "1", from: "2026-01-02", to: null }],
    ["close_issue", { id: "1", cc: null }],
    ["move_card", { id: "1", to: null }],
    ["delete_logs", { from: null, to: null }],
    ["sync_data", { from: null, to: null }],
    ["call_change_operation", { method: "PATCH", path: "/plans/1", body: { to: null } }],
    ["call_change_operation", { method: "DELETE", path: "/events/1" }],
    ["call_change_operation", { method: "PATCH", path: "/attendees/1/badges/2", body: {} }],
    ["update_dashboard", { id: "1", from: "now", to: "now+1h" }],
    ["update_dependency", { name: "pkg", to: "@scope/pkg@2" }],
    ["update_workflow", { id: "1", edges: [{ from: { node: "a" }, to: { node: "b" } }] }],
    ["create_workflow", { edges: [{ from: { node: "a" }, to: { node: "b" } }] }],
    ["add_designer", { id: "1" }],
    ["update_gcc", { version: "14" }],
    ["update_transition", { id: "1", to: { id: "31" } }],
    ["update_email_template_draft", { id: "1", name: "Welcome" }],
    // Making or sending something with an empty list clears nobody.
    ["create_ticket", { title: "x", cc: [] }],
    ["me_createevents", { subject: "x", attendees: [] }],
    ["reply_to_email", { messageId: "1", cc: [] }],
    ["email_customer", { text: "x", cc: [] }],
    ["modify_message", { id: "1", addLabelIds: ["STARRED"] }, { gmail: true }],
    ["batch_modify_messages", { ids: ["1"], removeLabelIds: ["INBOX"] }, { gmail: true }],
    ["modify_thread", { id: "1", addLabelIds: ["TRASH"] }, { gmail: true }],
    ["update_label", { labelId: "1", name: "Bills" }, { gmail: true }],
    ["move_card", { id: "1", from: "Todo", to: "Done" }],
    ["send_message", { to: [ann], cc: [], subject: "Hi" }],
    ["create_event", { title: "Planning", attendees: [ann] }],
    ["update_issue", { id: "1", from: ann }],
    // Emptying what an action would add or remove changes nobody.
    ["update_event", { eventId: "e1", addAttendees: [], title: "x" }, { event: true }],
    // The current list was read, and it is the same.
    ["update_record", { id: "1", recipients: [ann] }, { changes: [], current: ["recipients"] }],
    ["admin_action_call", { id: "x", body: { recipients: [ann] } }],
  ];
  for (const [toolName, args, more] of free)
    expect([toolName, args, needsCard(toolName, args, more)]).toEqual([toolName, args, false]);
});

test("a draft's update shows who it leaves out only when its current recipients were read", () => {
  const draft = { draftId: "d1", subject: "Plan" };
  expect(needsCard("update_draft", draft, { gmail: true })).toBe(true);
  expect(needsCard("update_mail_draft", draft)).toBe(true);
  expect(needsCard("update_draft", draft, { gmail: true, changes: [], current: ["to"] })).toBe(
    false,
  );
  expect(needsCard("create_draft", { to: [ann] }, { gmail: true })).toBe(false);
  expect(needsCard("update_draft_order", { id: "1" })).toBe(false);
});

test("the server's word holds back the inbox and every notification", () => {
  const held = { approveOnCard: true };
  const label = saved("create_label", { name: "Receipts" }, held);
  expect(approvableUnseen(label)).toBe(false);
  expect(toolReviewReach(label).complete).toBe(false);
  const mail = { to: [ann], subject: "Hi" };
  expect(toolReviewReach(saved("send_email", mail)).complete).toBe(true);
  expect(toolReviewReach(saved("send_email", mail, held)).complete).toBe(false);
});

test("a deeply nested call, a text of line breaks or a huge name can't hold the server up", () => {
  let nested: unknown = "x".repeat(1_000_000);
  for (let depth = 0; depth < 1_000; depth++) nested = { to: nested };
  const args = { id: "1", ...(nested as Record<string, unknown>) };
  const lines = { crew: Array.from({ length: 1_000 }, () => `${"\n".repeat(1_990)}a@b`) };
  const start = performance.now();
  approvalNeedsCard({ toolName: "create_record", args, shown: [], all: [] });
  approvalNeedsCard({ toolName: "create_record", args: lines, shown: [], all: [] });
  const many = Object.fromEntries(
    Array.from({ length: 3_000 }, (_, at) => [`watchers${at}`, "U1"]),
  );
  const long = { ["n".repeat(1_000_000)]: many };
  approvalNeedsCard({ toolName: "create_record", args: long, shown: [], all: [] });
  expect(performance.now() - start).toBeLessThan(1_500);
  // Someone named far inside is still found.
  expect(needsCard("update_record", { id: "1", to: { to: { to: ann } } })).toBe(true);
});

test("a conversation ID is a chat only where the tool says so: it may be an email thread", () => {
  for (const [toolName, args, complete] of [
    ["reply_to_message", { conversation_id: "CAF1@mail.example.com" }, false],
    ["reply_to_message", { conversation_id: "c1" }, false],
    ["send_reply", { conversationId: "c1" }, false],
    ["reply_to_conversation", { conversation_id: "c1" }, false],
    // It also goes to whoever is in the thread, not only to these.
    ["reply_to_message", { to: "kari@example.com", conversation_id: "c1" }, false],
    // The user may be who writes, or whose mailbox it is.
    ["reply_to_message", { conversation_id: "c1", user_id: "456" }, false],
    ["reply_to_conversation", { conversation_id: "c1", session_id: "s1" }, false],
    // The tool or the field names a chat.
    ["msteams_reply", { conversation_id: "19:a@thread.v2" }, true],
    ["microsoftteams_send_message", { conversation_id: "19:a@thread.v2" }, true],
    ["googlechat_send_message", { conversation_id: "c1" }, true],
    ["send_direct_message", { conversation_id: "c1" }, true],
    ["reply_to_message", { conversation_id: "c1", chat_id: "4712@c.us" }, true],
    ["reply_to_message", { user_id: "456" }, true],
    ["slack_send_message", { conversation_id: "C1" }, true],
    ["teams_reply_to_message", { conversation_id: "19:a@thread.v2" }, true],
    ["reply_to_message", { chat_id: "4712@c.us" }, true],
    ["reply_to_message", { channel_id: "C1" }, true],
    ["chats_createmessages", { path: { "chat-id": "19:a@thread.v2" } }, true],
  ] as const) {
    const reach = toolReviewReach(saved(toolName, { ...args, text: "Hi" }));
    expect([toolName, args, reach.complete]).toEqual([toolName, args, complete]);
    // Held or not, the ID it names is shown.
    expect([toolName, reach.facts.length > 0]).toEqual([toolName, true]);
  }
});

test("a send is recognised when its name is one word or names only the provider", () => {
  const unseen = (toolName: string) =>
    readsAsReachingNobody(saved(toolName, { conversation_id: "c1", body: "Hi" }));
  const offered = (toolName: string) =>
    toolReviewReach(saved(toolName, { conversation_id: "c1", body: "Hi" })).complete;
  const sends = [
    "sendemail",
    "emailsend",
    "replyemail",
    "forwardemail",
    "sendmessage",
    "postmessage",
    "sendreply",
    "outlook_reply",
    "outlook_forward",
    "outlookreply",
    "outlook_replyall",
    "acme_reply",
    "acme_sendemail",
    "sendemail_to_list",
    "sendemailv2",
    "outlook_reply_v2",
    "reply_thread",
    "reply_ticket",
    "replytothread",
    "forward_conversation",
    "sendpushnotification",
    "check_and_reply",
    "generate_and_reply",
    "outlook_reply_v2beta",
    "sendemailsms",
    // Leaving out the version never makes a send look like something else.
    "send_request_v2",
    "send_v2_request",
    "send_api_v2_request",
    "create_message_v2_batch",
  ];
  expect(sends.filter(unseen)).toEqual([]);
  expect(sends.filter(offered)).toEqual([]);
  // These work in chats, so the conversation says where it goes.
  const chats = ["teams_reply", "slack_reply", "sendsms"];
  expect(chats.filter(unseen)).toEqual([]);
  expect(chats.filter((toolName) => !offered(toolName))).toEqual([]);
});

test("a name that only looks like a send stays approvable", () => {
  const free = [
    "listsentemails",
    "get_sendemail_status",
    "search_replies",
    "port_forward",
    "browser_forward",
    "suggest_reply",
    "disable_auto_reply",
    "reply_to_comment",
    "x_reply",
    "postpone_task",
    "resender_update",
    "forwarder_restart",
    "wait_for_reply",
    "check_reply",
    "hide_reply",
    "resolve_reply",
    "roll_forward_to_version",
    "carry_forward",
    "dns_forward",
    "comment_and_reply",
    "resolve_review_thread_and_reply",
    "create_domain_forward",
    "url_forward",
  ];
  expect(
    free.filter((toolName) => !readsAsReachingNobody(saved(toolName, { id: "1", body: "Hi" }))),
  ).toEqual([]);
});

test("a name of many joined words is read quickly", () => {
  const started = performance.now();
  for (const piece of [
    "sendmail",
    "emails",
    "templated",
    "replyall",
    "invitations",
    "sendtemplatedmsteams",
  ])
    for (const times of [30, 300]) toolReviewReach(saved(`${piece.repeat(times)}x`, {}));
  expect(performance.now() - started).toBeLessThan(1_000);
});
