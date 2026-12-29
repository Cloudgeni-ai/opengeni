import { describe, expect, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/sdk";
import { toolReviewFields } from "@opengeni/contracts/tool-review-presentation";
import {
  approvalArgumentsText,
  approvalReach,
  approvalReviewOutcome,
  inboxApprovalState,
  isTargetFact,
  pendingApprovalReview,
  splitRecipients,
} from "../src/approval-review-model";
import type { PendingApproval } from "../src/approvals";
import { createOpenGeniText } from "../src/messages/runtime";

function approval(fields: Partial<PendingApproval>): PendingApproval {
  return { id: "call-1", name: "example_tool", ...fields };
}

test("a title-only review also defers the call's target facts without changing its decisions", () => {
  const call = approval({
    arguments: { cardId: "card-1" },
    raw: { targetFacts: [{ label: "Card", value: "card-1" }] },
  });
  const options = { formatToolName: () => "Move card", approveLabel: "Move" };
  const full = pendingApprovalReview(call, options);
  expect(full.fields[0]?.preview).toBe("card-1");
  const titleOnly = { t: createOpenGeniText(), hasHostFormatter: true };
  expect(pendingApprovalReview(call, { ...options, titleOnly })).toMatchObject({
    title: "Move card",
    fields: [],
    moreFields: 0,
    detailsAvailable: false,
    availableActions: full.availableActions,
  });
});

test("only compact loading prefers a host formatter, and a blank name keeps the runtime title", () => {
  const call = approval({ display: { toolName: "move_card", title: "Move to backlog" } });
  const options = { formatToolName: () => "Flytt kort", approveLabel: "Move" };
  const titleOnly = { t: createOpenGeniText(), hasHostFormatter: true };
  expect(pendingApprovalReview(call, options).title).toBe("Move to backlog");
  expect(pendingApprovalReview(call, { ...options, titleOnly }).title).toBe("Flytt kort");
  expect(
    pendingApprovalReview(call, { ...options, titleOnly, formatToolName: () => " " }).title,
  ).toBe("Move to backlog");
});

test("details show object arguments indented", () => {
  expect(approvalArgumentsText(approval({ arguments: { email: "anna@example.com" } }))).toBe(
    '{\n  "email": "anna@example.com"\n}',
  );
});

test("details decode JSON-encoded arguments once instead of showing an escaped string", () => {
  const text = approvalArgumentsText(
    approval({ arguments: JSON.stringify({ body: { role: "member" } }) }),
  );
  expect(text).toBe('{\n  "body": {\n    "role": "member"\n  }\n}');
  expect(text).not.toContain('\\"');
});

test("details keep text that is not JSON as it came", () => {
  expect(approvalArgumentsText(approval({ arguments: "plain words" }))).toBe("plain words");
});

const t = createOpenGeniText();
function saved(
  toolName: string,
  args: unknown,
  context?: Parameters<typeof toolReviewFields>[1],
): ToolActionReview {
  return {
    version: 1,
    id: "call-1",
    actionDigest: "digest",
    revision: "1",
    status: "pending",
    title: "Send",
    toolName,
    effects: [],
    ...toolReviewFields(args, context, toolName),
    reason: "",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    approveLabel: "Approve action",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
  } as ToolActionReview;
}
const gmail = (fields: Record<string, string>) =>
  ({
    kind: "gmail",
    email: {
      from: "sam@example.com",
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      textBody: "Hi",
      htmlBody: "",
      contentSha256: "a".repeat(64),
      attachments: [],
      ...fields,
    },
  }) as unknown as Parameters<typeof toolReviewFields>[1];
const lines = (review: ToolActionReview) =>
  approvalReach(review, t).facts.map((fact) => [fact.label, ...fact.values]);

test("recipients split into people, and nobody is dropped", () => {
  expect(splitRecipients('Kari <kari@example.com>, "Berg, Ola" <ola@example.com>')).toEqual([
    "Kari <kari@example.com>",
    '"Berg, Ola" <ola@example.com>',
  ]);
  expect(splitRecipients("Berg, Ola <ola@example.com>; eva@example.com")).toEqual([
    "Berg, Ola <ola@example.com>",
    "eva@example.com",
  ]);
  expect(splitRecipients('"A \\", B" <a@example.com>, b@example.com')).toEqual([
    '"A \\", B" <a@example.com>',
    "b@example.com",
  ]);
  // Text that can't be told apart stays whole, and a trailing name stays listed.
  expect(splitRecipients('"Ola <ola@example.com>, eva@example.com')).toEqual([
    '"Ola <ola@example.com>, eva@example.com',
  ]);
  expect(splitRecipients("eva@example.com, Board")).toEqual(["eva@example.com", "Board"]);
  expect(splitRecipients(" , ")).toEqual([]);
});

test("an email reaches its To, Cc and Bcc, and says its subject", () => {
  const review = saved(
    "send_draft",
    { draftId: "r-1" },
    gmail({
      to: "Kari <kari@example.com>, ola@example.com",
      cc: "board@example.com",
      bcc: "archive@example.com",
      subject: "Lunch",
    }),
  );
  expect(lines(review)).toEqual([
    ["To", "Kari <kari@example.com>", "ola@example.com"],
    ["Cc", "board@example.com"],
    ["Bcc", "archive@example.com"],
    ["Subject", "Lunch"],
  ]);
  expect(approvalReach(review, t).complete).toBe(true);
});

test("a saved draft that sends its replies elsewhere says where, though the call names only the draft", () => {
  const review = saved(
    "send_draft",
    { draftId: "r-1" },
    gmail({ to: "kari@example.com", replyTo: "Ola <ola@example.net>", subject: "Lunch" }),
  );
  expect(lines(review)).toEqual([
    ["To", "kari@example.com"],
    ["Reply to", "Ola <ola@example.net>"],
    ["Subject", "Lunch"],
  ]);
  expect(approvalReach(review, t).complete).toBe(true);
  const cut = gmail({ to: "kari@example.com", replyTo: `${"a".repeat(5000)}@example.net` });
  expect(approvalReach(saved("send_draft", { draftId: "r-1" }, cut), t).complete).toBe(false);
});

test("a recipient list that was cut names only whole recipients and is not complete", () => {
  const to = Array.from({ length: 400 }, (_, index) => `person${index}@example.com`);
  const review = saved("send_message", {}, gmail({ to: to.join(", "), subject: "Hi" }));
  const { facts, complete } = approvalReach(review, t);
  expect(complete).toBe(false);
  expect(facts[0]!.values.length).toBeGreaterThan(10);
  expect(facts[0]!.values).toEqual(to.slice(0, facts[0]!.values.length));
});

test("a draft's added and removed recipients read one by one", () => {
  const review = saved("update_draft", { draftId: "d1", to: ["new@example.com"] });
  const fields = review.fields.map((field) => {
    if (field.key !== "to") return field;
    // As the review names them for the person who asked: no count of its own.
    const { count: _count, ...row } = field;
    return { ...row, preview: "Added new@example.com\nRemoved old@example.com" };
  });
  const reach = approvalReach({ ...review, fields }, t);
  expect(reach.facts.find((fact) => fact.label === "To")?.values).toEqual([
    "Added new@example.com",
    "Removed old@example.com",
  ]);
  expect(reach.complete).toBe(true);
});

test("a send that names nobody is not complete, and an action that sends nothing is", () => {
  const draft = saved("me_messages_message_send", { path: { "message-id": "AAMk" } });
  expect(approvalReach(draft, t)).toEqual({ facts: [], complete: false, unread: [] });
  const issue = saved("save_issue", { title: "Fix login", team: "Web" });
  expect(approvalReach(issue, t)).toEqual({ facts: [], complete: true, unread: [] });
});

const reaches = (toolName: string, args: unknown) => {
  const { facts, complete } = approvalReach(saved(toolName, args), t);
  return { complete, people: facts.filter((fact) => fact.people).flatMap((fact) => fact.values) };
};

test("recipients are found under the names other mail tools use", () => {
  const [a, b, c] = ["a@example.com", "b@example.com", "c@example.com"];
  for (const [toolName, args, people] of [
    ["send_email", { to: a, cc_emails: [b], subject: "Hi" }, [a, b]],
    ["send_message", { to: a, cc_emails: [b], bcc_addresses: c }, [a, b, c]],
    ["send_email", { to: a, "reply-to": b }, [a, b]],
    ["send_email", { recipient: a, subject: "Hi" }, [a]],
    ["sendEmail", { toEmail: a, additional_copy: b }, [a, b]],
    [
      "send_email",
      { to: a, copy_to: "Bob <b@example.com>", mail_from: c },
      [a, "Bob <b@example.com>"],
    ],
    ["create_event", { title: "Kickoff", participants: [a, b] }, [a, b]],
    ["create_event", { title: "Kickoff", emails: [a] }, [a]],
    ["send_email", { to: a, from: c, user_google_email: b }, [a]],
    ["send_email", { to: "a@example.com\nb@example.com" }, [a, b]],
    ["invite_user", { email: a, role: "member" }, [a]],
    ["send_email", { message: { to: a, subject: "Hi" } }, [a]],
  ] as const) {
    expect([toolName, reaches(toolName, args)]).toEqual([
      toolName,
      { complete: true, people: [...people] },
    ]);
  }
});

test("a send whose recipients the review may hide is not complete", () => {
  const many = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`option${index}`, 1]));
  for (const args of [
    { message: { to: ["a@example.com"], subject: "Hi" } },
    { to: "a@example.com", message: { cc: ["b@example.com"] } },
    { ...many, to: "a@example.com" },
    { to: "a@example.com", ...many },
    { to: [{ email: "a@example.com" }] },
    { to: [], subject: "Hi" },
    { raw: "VG86IGE=" },
  ]) {
    expect([args, reaches("send_email", args).complete]).toEqual([args, false]);
  }
  // Files on a message hide nobody.
  expect(
    reaches("send_email", { to: "a@example.com", attachments: [{ name: "a.pdf" }] }).complete,
  ).toBe(true);
});

test("a copy, an answer address or a sender never stands in for the recipient", () => {
  const cc = "b@example.com";
  for (const [toolName, args] of [
    ["reply_to_email", { message_id: "1", cc, body: "Hi" }],
    ["reply_to_email", { message_id: "1", to: "a@example.com", body: "Hi" }],
    ["reply_to_email", { chat_id: "1", reply_all: true }],
    ["me_messages_message_replyall", { to: "a@example.com" }],
    ["send_email", { contact_id: "7", reply_to: cc, subject: "Hi" }],
    ["send_email", { to: "", contact_id: "7", subject: "Hi" }],
    ["send_email", { to: null, cc }],
    ["send_email", { to: "a@example.com", headers: [{ name: "Bcc", value: cc }] }],
    ["send_message", { channel: "sms", number: "+4712345678", text: "Hi" }],
    ["send_text", { number: "+4712345678", text: "Hi" }],
    ["send_whatsapp", { contact: "7", text: "Hi" }],
    ["send_notification", { team: "Web", text: "Hi" }],
    ["reply_to_message", { inboxId: "agent@example.com", messageId: "1", text: "Hi" }],
    ["reply_to_email", { email_id: "1", to: "a@example.com", body: "Hi" }],
    ["create_message_reply", { message_id: "1", text: "Hi" }],
    ["send_email", { user_id: "primary", template_id: "7" }],
    ["send_email", { from: { email: "a@example.com" }, contact_id: "7" }],
    ["send_money_request", { payer_email: "a@example.com" }],
  ] as const) {
    expect([toolName, args, reaches(toolName, args).complete]).toEqual([toolName, args, false]);
  }
  expect(
    reaches("reply_to_message", { inboxId: "agent@example.com", messageId: "1", text: cc }).people,
  ).toEqual([]);
});

test("a sending tool shows every field that isn't known to name nobody", () => {
  const shown = (toolName: string, args: unknown) =>
    approvalReach(saved(toolName, args), t).facts.map((fact) => [fact.path, ...fact.values]);
  expect(shown("send_email", { to: "a@example.com", cc_user_ids: ["U1"], body: "Hi" })).toEqual([
    ["/to", "a@example.com"],
    ["/cc_user_ids", "U1"],
  ]);
  expect(shown("send_email", { to: "a@example.com", audience: "Everyone" })).toEqual([
    ["/to", "a@example.com"],
    ["/audience", "Everyone"],
  ]);
  expect(shown("send_message", { chat_id: "42", cc: null, text: "b@example.com" })).toEqual([
    ["/chat_id", "42"],
  ]);
  expect(shown("send_message", { chat_id: "42", to: "a@example.com", text: "Hi" })).toEqual([
    ["/chat_id", "42"],
    ["/to", "a@example.com"],
  ]);
  // A request sent to a person is a message too, and a flag can name everyone.
  expect(shown("send_signature_request", { signers: ["a@example.com"] })).toEqual([
    ["/signers", "a@example.com"],
  ]);
  expect(shown("send_friend_request", { user_id: "42" })).toEqual([["/user_id", "42"]]);
  expect(
    shown("send_message", { channel: "C1", notify_everyone: true, track_opens: true }).map(
      ([path]) => path,
    ),
  ).toEqual(["/channel", "/notify_everyone"]);
  expect(
    shown("send_email", { to: "a@example.com", bcc: { account_id: "5" }, label_ids: ["VIP"] }).map(
      ([path]) => path,
    ),
  ).toEqual(["/to", "/bcc/account_id", "/label_ids"]);
});

test("sharing, pushing and public replies say who they reach", () => {
  const read = (toolName: string, args: unknown) => {
    const { facts, complete } = approvalReach(saved(toolName, args), t);
    return [complete, ...facts.map((fact) => `${fact.path}=${fact.values.join("|")}`)];
  };
  const file = { fileId: "f1" };
  expect(
    read("create_permission", {
      ...file,
      type: "user",
      role: "writer",
      emailAddress: "a@example.com",
    }),
  ).toEqual([true, "/type=user", "/role=writer", "/emailAddress=a@example.com"]);
  expect(read("create_permission", { ...file, type: "anyone", role: "reader" })).toEqual([
    true,
    "/type=anyone",
    "/role=reader",
  ]);
  expect(
    read("create_permission", { ...file, type: "domain", role: "reader", domain: "example.com" }),
  ).toEqual([true, "/type=domain", "/role=reader", "/domain=example.com"]);
  expect(
    read("social_post_reply", { connectionId: "c1", inReplyToId: "t3_1", text: "Hi" }),
  ).toEqual([true, "/inReplyToId=t3_1", "/text=Hi"]);
  expect(read("push_text_message", { userId: "U1", message: { text: "Hi" } })).toEqual([
    true,
    "/userId=U1",
  ]);
  expect(read("broadcast_text_message", { message: { text: "Hi" } })).toEqual([false]);
  expect(read("im_v1_message_create", { receive_id: "ou_1", content: "Hi" })).toEqual([
    true,
    "/receive_id=ou_1",
  ]);
  // A record's own addresses reach nobody, however many there are.
  const emails = Array.from({ length: 9 }, (_, index) => `p${index}@example.com`);
  expect(read("update_contact", { emails })[0]).toBe(true);
  expect(read("add_member", { email: "a@example.com" })).toEqual([true, "/email=a@example.com"]);
});

test("a send whose recipient is shown keeps Approve whatever else it carries", () => {
  const long = "Long ".repeat(80);
  for (const [toolName, args] of [
    ["send_message", { space_id: "spaces/A", text: "Hi" }],
    ["forward_message", { to_chat_id: "1", from_chat_id: "2", message_id: "3" }],
    ["send_sms", { to_number: "+4712345678", body: "Hi" }],
    ["send_sms", { toPhoneNumber: "+4712345678", body: "Hi" }],
    ["send_sms", { phoneNumbers: ["+4712345678"], body: "Hi" }],
    ["send_email", { to: "a@example.com", tags: [{ name: "kind", value: "news" }] }],
    ["send_email", { to: "a@example.com", templateModel: { items: [1] }, references: long }],
    ["send_photo_message", { chat_id: "1", caption: long }],
  ] as const)
    expect([toolName, args, reaches(toolName, args).complete]).toEqual([toolName, args, true]);
  // WhatsApp's phone number ID is the sender's own.
  expect(reaches("send_message", { phone_number_id: "1", text: "Hi" }).complete).toBe(false);
});

test("a cut field that may name somebody withholds Approve", () => {
  const ids = Array.from({ length: 4 }, (_, index) => `${"x".repeat(70)}${index}`);
  for (const key of ["list_ids", "cc_names", "also_send_to"])
    expect([key, reaches("send_email", { to: "a@example.com", [key]: ids }).complete]).toEqual([
      key,
      false,
    ]);
  const long = "Long ".repeat(80);
  expect(reaches("send_email", { to: "a@example.com", subject: long, body: long }).complete).toBe(
    true,
  );
});

test("tools that send nobody a message keep Approve", () => {
  for (const toolName of [
    "send_http_request",
    "send_custom_request",
    "send_control_character",
    "terminal_send_text",
    "create_message_template",
    "create_commit_message",
    "create_draft_reply",
    "draft_reply",
    "create_reply_draft",
    "create_draft_reply_all",
    "update_message_reply",
    "delete_message_reply",
    "cancel_send_message",
    "undo_send_email",
    "port_forward",
    "kubectl_port_forward",
    "fast_forward",
    "send_request",
    "send_keys",
    "create_issue_comment",
    "add_comment_reply",
    "update_draft",
    "delete_message",
  ])
    expect([toolName, approvalReach(saved(toolName, { id: "1" }), t)]).toEqual([
      toolName,
      { facts: [], complete: true, unread: [] },
    ]);
});

test("a cut list never half names its last recipient", () => {
  const to = Array.from({ length: 4 }, (_, index) => `${"p".repeat(70)}${index}@example.com`);
  const cut = reaches("send_email", { to });
  expect(cut.complete).toBe(false);
  expect(cut.people).toEqual(to.slice(0, cut.people.length));
});

test("a message to a channel or a chat is complete without people", () => {
  const slack = approvalReach(saved("slack_send_message", { channel: "C1", text: "Hello" }), t);
  expect(slack.complete).toBe(true);
  expect(slack.facts.map((fact) => fact.values[0])).toEqual(["C1", "Hello"]);
  const chat = approvalReach(saved("send_message", { chat_id: "42", body: "Hello" }), t);
  expect(chat.complete).toBe(true);
  expect(chat.facts.map((fact) => fact.values[0])).toEqual(["42"]);
  // Gmail's own user field is the sender, and a public reply is no email.
  for (const userId of ["me", "sam@example.com"])
    expect(reaches("send_message", { userId, raw: "VG86IGE=" }).complete).toBe(false);
  expect(reaches("x_post_reply", { postId: "1", text: "Thanks" }).complete).toBe(true);
});

test("an empty list names nobody and hides nobody", () => {
  const mail = { to: "a@example.com", cc: [], subject: "Hi" };
  expect(approvalReach(saved("send_email", mail), t).facts.map((fact) => fact.path)).toEqual([
    "/to",
    "/subject",
  ]);
  expect(reaches("send_email", mail).complete).toBe(true);
  expect(approvalReach(saved("create_event", { title: "Focus", attendees: [] }), t)).toEqual({
    facts: [{ path: "/title", label: "Title", values: ["Focus"], people: false, about: true }],
    complete: true,
    unread: [],
  });
});

test("an Outlook email and a repeating Outlook meeting stay complete", () => {
  const api = { kind: "api" } as Parameters<typeof toolReviewFields>[1];
  const person = { emailAddress: { address: "kari@example.com" } };
  const mail = { body: { message: { subject: "Hi", toRecipients: [person], ccRecipients: [] } } };
  expect(approvalReach(saved("me_sendmail", mail, api), t).complete).toBe(true);
  const meeting = {
    body: {
      subject: "Weekly",
      attendees: [person],
      recurrence: { pattern: { type: "weekly" }, range: { type: "noEnd" } },
    },
  };
  expect(approvalReach(saved("me_calendar_createevents", meeting, api), t).complete).toBe(true);
});

test("a meeting's guests are listed one by one with its title and time", () => {
  const review = saved("create_event", {
    title: "Kickoff",
    start: "2027-01-05T10:00",
    attendees: ["kari@example.com", "ola@example.com"],
  });
  const { facts, complete } = approvalReach(review, t);
  expect(complete).toBe(true);
  expect(facts.find((fact) => fact.people)?.values).toEqual([
    "kari@example.com",
    "ola@example.com",
  ]);
  expect(facts.some((fact) => fact.values.includes("Kickoff"))).toBe(true);
  // More guests than the review names: only their number is known.
  const many = saved("create_event", {
    title: "All hands",
    attendees: Array.from({ length: 9 }, (_, index) => `p${index}@example.com`),
  });
  expect(approvalReach(many, t).complete).toBe(false);
});

/** A review that also says what the call's ids reach, and what of that couldn't be read. */
function reaching(
  toolName: string,
  args: unknown,
  facts: [label: string, value: string][],
  unread: string[] = [],
): ToolActionReview {
  const own = saved(toolName, args);
  return {
    ...own,
    fields: [
      ...facts.map(([label, preview], index) => ({
        path: `/$target/${index}`,
        label,
        preview,
        truncated: false,
      })),
      ...unread.map((label, index) => ({
        path: `/$unread/${index}`,
        label,
        preview: "Couldn't be loaded",
        truncated: false,
      })),
      ...own.fields,
    ],
  };
}

test("what a call's ids reach is shown, and what couldn't be loaded withholds Approve", () => {
  const shown = (review: ToolActionReview) => {
    const { facts, ...rest } = approvalReach(review, t);
    return { facts: facts.map((fact) => [fact.label, ...fact.values]), ...rest };
  };
  const event: [string, string] = ["Event", "Budget review"];
  const guests = 'Kari <kari@example.com>, "Berg, Ola" <ola@example.com>';
  // Everyone but the account's owner sees counts.
  expect(
    shown(reaching("delete_event", { eventId: "e1" }, [event, ["Guests", "3 guests"]])),
  ).toEqual({ facts: [event, ["Guests", "3 guests"]], complete: true, unread: [] });
  expect(shown(reaching("delete_event", { eventId: "e1" }, [event, ["Guests", guests]]))).toEqual({
    facts: [event, ["Guests", "Kari <kari@example.com>", '"Berg, Ola" <ola@example.com>']],
    complete: true,
    unread: [],
  });
  // A list that isn't only addresses keeps its own words and count.
  for (const list of [
    `${guests} and 12 more`,
    `${guests} (the list is incomplete)`,
    "Kari, Ola <ola@example.com>, eva@example.com",
  ])
    expect(shown(reaching("delete_event", {}, [["Guests", list]])).facts).toEqual([
      ["Guests", list],
    ]);
  expect(shown(reaching("delete_event", { eventId: "e1" }, [event], ["Organizer"]))).toEqual({
    facts: [event],
    complete: false,
    unread: ["Organizer"],
  });
  for (const [tool, label] of [
    ["delete_event", "Event"],
    ["me_messages_message_send", "Recipients"],
    ["chats_createmessages", "Chat members"],
  ] as const)
    expect(shown(reaching(tool, {}, [], [label]))).toEqual({
      facts: [],
      complete: false,
      unread: [label],
    });
});

test("an update shows the guests it adds, and withholds Approve when they may be cut", () => {
  const now: [string, string][] = [
    ["Event", "Budget review"],
    ["Guests now", "3 guests"],
  ];
  const adds = reaching("update_event", { eventId: "e1", attendees: ["eva@example.com"] }, now);
  const { facts, complete } = approvalReach(adds, t);
  expect(complete).toBe(true);
  expect(facts.filter((fact) => fact.people).map((fact) => fact.values)).toEqual([
    ["eva@example.com"],
  ]);
  const cut = { ...reaching("update_event", { eventId: "e1" }, now), moreFields: 2 };
  expect(approvalReach(cut, t).complete).toBe(false);
});

test("a calendar event is named when its guests are target rows or aren't known", () => {
  const event = (path: string, label: string, preview: string) => ({
    path: `/$event/${path}`,
    label,
    preview,
    truncated: false,
  });
  const labels = (review: ToolActionReview, row: ReturnType<typeof event>) =>
    approvalReach({ ...review, fields: [row, ...review.fields] }, t).facts.map((fact) => [
      fact.label,
      ...fact.values,
    ]);
  const args = { eventId: "e1" };
  const title = event("title", "Event", "Budget review");
  for (const guests of ["150 guests", "Guest list not available"])
    expect(labels(reaching("delete_event", args, [["Guests", guests]]), title)).toEqual([
      ["Event", "Budget review"],
      ["Guests", guests],
    ]);
  const moved = reaching("update_event", { ...args, start: "2026-12-29T10:00:00Z" }, [
    ["Guests now", "3 guests"],
  ]);
  expect(labels(moved, event("event", "Event", "Budget review"))).toEqual([
    ["Event", "Budget review"],
    ["Guests now", "3 guests"],
  ]);
});

test("setting up notifications or batches isn't a send, but creating a message is", () => {
  const complete = (tool: string, args: unknown) => approvalReach(saved(tool, args), t).complete;
  for (const tool of [
    "signoz_create_notification_channel",
    "signoz_create_notification_policy",
    "create_notification_subscription",
    "create_alert_notification",
    "create_push_notification_config",
    "set_push_notification_settings",
    "create_message_batch",
    "create_message_thread",
    "create_sms_campaign",
  ])
    expect([tool, complete(tool, { name: "Alerts", config: { kind: "slack" } })]).toEqual([
      tool,
      true,
    ]);
  for (const tool of [
    "create_notification",
    "push_notification",
    "post_message_to_channel",
    "create_message_in_thread",
    "send_notification",
  ])
    expect([tool, complete(tool, { name: "Alerts" })]).toEqual([tool, false]);
});

test("a template's values are content, never who the email reaches", () => {
  const reach = (args: unknown) => approvalReach(saved("send_email_with_template", args), t);
  const to = "kari@example.com";
  for (const values of [
    { intro: "x".repeat(400) },
    { support_email: "help@example.com", to: "eva@example.com", user_id: "5" },
    { rows: Array.from({ length: 30 }, () => ({ name: "x" })) },
  ])
    for (const key of ["templateModel", "template_data", "dynamic_template_data"]) {
      const { facts, complete } = reach({ to, [key]: values });
      expect(complete).toBe(true);
      expect(facts.map((fact) => fact.values)).toEqual([[to]]);
    }
  expect(reach({ template_id: "1", template_data: { email: to } })).toMatchObject({
    facts: [],
    complete: false,
  });
  expect(reach({ template_id: "1", template_data: { user_id: "5" } }).complete).toBe(false);
});

test("Microsoft's own tool names show where a message goes and who a file is shared with", () => {
  const api = { kind: "api" } as Parameters<typeof toolReviewFields>[1];
  const reach = (tool: string, args: unknown) => approvalReach(saved(tool, args, api), t);
  const values = (tool: string, args: unknown) =>
    reach(tool, args).facts.flatMap((fact) => fact.values);
  const body = { body: { content: "Hi" } };
  const channel = { "team-id": "team-1", "channel-id": "channel-1" };
  expect(values("chats_createmessages", { path: { "chat-id": "19:x" }, body })).toContain("19:x");
  for (const tool of ["teams_channels_createmessages", "teams_channels_messages_createreplies"])
    expect(values(tool, { path: channel, body })).toEqual(
      expect.arrayContaining(["team-1", "channel-1"]),
    );
  expect(reach("chats_createmessages", { body }).complete).toBe(false);
  // These save a draft, so nobody is reached yet.
  for (const tool of ["me_createmessages", "me_messages_message_createreply"])
    expect([tool, reach(tool, { body: { subject: "Hi" } }).complete]).toEqual([tool, true]);
  expect(
    values("drives_items_invite", {
      body: { recipients: [{ email: "eva@example.com" }], roles: ["write"] },
    }),
  ).toEqual(expect.arrayContaining(["eva@example.com", "write"]));
  expect(values("drives_items_createlink", { body: { type: "edit", scope: "anonymous" } })).toEqual(
    expect.arrayContaining(["edit", "anonymous"]),
  );
});

test("a notification created for a person shows that person", () => {
  for (const tool of ["create_push_notification", "create_notification_for_user"])
    expect(
      approvalReach(saved(tool, { user_id: "U1", title: "Hi" }), t).facts.flatMap(
        (fact) => fact.values,
      ),
    ).toContain("U1");
});

test("a meeting's times read as dates in the event's own zone", () => {
  const read = (review: ToolActionReview) =>
    approvalReach(review, t)
      .facts.filter((fact) => !fact.people)
      .map((fact) => fact.values[0]!.replaceAll("\u00a0", " "));
  const times = (args: Record<string, unknown>) =>
    read(saved("create_event", { attendees: ["kari@example.com"], ...args }));
  expect(times({ start: "2027-01-05T10:00", end: "2027-01-05T11:00" })).toEqual([
    "Tue 5 Jan 2027, 10:00",
    "Tue 5 Jan 2027, 11:00",
  ]);
  expect(times({ start: "2027-01-05T10:00", timeZone: "Europe/Oslo" })).toEqual([
    "Tue 5 Jan 2027, 10:00 Oslo time",
  ]);
  expect(times({ start: "2027-01-05T10:00", time_zone: "Europe/Oslo" })).toEqual([
    "Tue 5 Jan 2027, 10:00 Oslo time",
  ]);
  expect(times({ start: "2027-01-05T10:00", timeZone: null })).toEqual(["Tue 5 Jan 2027, 10:00"]);
  // Google's own API nests each time with its zone.
  const nested = { start: { dateTime: "2027-01-05T10:00:00", timeZone: "Europe/Oslo" } };
  expect(times(nested)).toEqual(["Tue 5 Jan 2027, 10:00 Oslo time"]);
  expect(times({ start: { date: "2027-01-05" } })).toEqual(["5 Jan 2027"]);
  // Outlook keeps a zone in each time; a title is never read as one.
  const outlook = {
    body: {
      subject: "2027-01-05",
      start: { dateTime: "2027-01-05T10:00:00", timeZone: "Europe/Oslo" },
      attendees: [{ emailAddress: { address: "kari@example.com" }, type: "required" }],
    },
  };
  const api = { kind: "api" } as Parameters<typeof toolReviewFields>[1];
  expect(read(saved("me_calendar_createevents", outlook, api))).toEqual([
    "2027-01-05",
    "Tue 5 Jan 2027, 10:00 Oslo time",
  ]);
});

describe("what an inbox row leaves out of an action it can approve", () => {
  const field = (path: string, preview: string, more = {}) => ({
    path,
    key: path.split("/").pop()!,
    label: "",
    preview,
    truncated: false,
    ...more,
  });
  const to = field("/$email/to", "kari@example.com");
  const subject = field("/$email/subject", "Offer");
  const read = "Read the message in the chat";
  const see = "See what it changes in the chat";
  const base = { fields: [], samples: [], moreFields: 0, availableActions: ["approve", "reject"] };
  const row = (tool: string, review: object, changed = false) =>
    inboxApprovalState(
      {
        kind: "review",
        review: { ...saved(tool, {}), ...base, ...review } as unknown as ToolActionReview,
      },
      t,
      { changed },
    );

  test.each([
    ["an email's message", "send_message", { fields: [to, field("/$email/textBody", "Hi")] }, read],
    [
      "an email's attachments",
      "send_message",
      { fields: [to, field("/$email/attachments", "offer.pdf (12 KB)")] },
      read,
    ],
    [
      "the rest of a cut subject",
      "send_message",
      { fields: [to, field("/$email/subject", "Offer", { truncated: true })] },
      read,
    ],
    ["fields the review only counts", "save_issue", { moreFields: 2 }, see],
    ["which messages it moves", "trash_messages", { selectionCount: 3 }, see],
    ["a field nobody is reached by", "save_issue", { fields: [field("/title", "Late")] }, see],
    [
      "nothing",
      "send_message",
      { fields: [field("/$email/from", "me@example.com"), to, subject] },
      undefined,
    ],
    [
      "nothing, with an empty message",
      "send_message",
      { fields: [to, field("/$email/textBody", "")] },
      undefined,
    ],
    ["nothing at all to say", "save_issue", {}, undefined],
  ] as [string, string, object, string | undefined][])("%s", (_name, tool, review, more) => {
    expect(row(tool, review)).toMatchObject({ approve: "offered", deny: true });
    expect(row(tool, review).more).toBe(more);
  });

  test("a change of recipients is approved in the chat, which names them all", () => {
    const review = { fields: [to, subject], approveOnCard: true };
    expect(row("send_message", review)).toMatchObject({
      note: "See what it changes in the chat",
      approve: "open-session",
      deny: true,
    });
  });

  test("an app action a notification can't approve is still approved here", () => {
    const review = { fields: [], title: "Change this workspace's settings?", approveOnCard: true };
    expect(row("admin_action_call", review)).toMatchObject({ approve: "offered", deny: true });
  });

  test("a version the person changed is approved in the chat, which shows it", () => {
    const review = { fields: [to, subject], consequence: "It can't be unsent." };
    expect(row("send_message", review, true)).toEqual({
      facts: [],
      consequence: "It can't be unsent.",
      note: "You changed this email. Open the chat to read and send your version.",
      approve: "open-session",
      deny: true,
    });
    // One that was decided elsewhere has nothing left to open.
    expect(row("send_message", { ...review, status: "completed" }, true).approve).toBe("none");
  });
});

describe("an inbox row for an email the action names only by its ID", () => {
  const email = (more: object = {}) => ({
    id: "m1",
    title: "Roof offer",
    subtitle: "Kari Nordmann <kari@example.com>",
    provenance: "provider_metadata" as const,
    ...more,
  });
  const row = (samples: object[], more: object = {}, tool = "me_deletemessages") =>
    inboxApprovalState(
      {
        kind: "review",
        review: { ...saved(tool, {}), samples, ...more } as unknown as ToolActionReview,
      },
      t,
    );

  test("says which it is, and offers Approve", () => {
    expect(row([email()])).toEqual({
      facts: [
        {
          path: "/$target/sample/m1",
          label: "Email",
          values: ["Roof offer · Kari Nordmann <kari@example.com>"],
          people: false,
          about: true,
        },
      ],
      approve: "offered",
      deny: true,
    });
    const conversation = row(
      [email()],
      { selectionKind: "threads", selectionCount: 1 },
      "trash_thread",
    );
    expect(conversation.facts[0]?.label).toBe("Conversation");
    expect(conversation).not.toHaveProperty("more");
  });

  test("a move also says where it goes", () => {
    const target = { path: "/$target/0", label: "To folder", preview: "Archive", truncated: false };
    expect(row([email()], { fields: [target] }).facts.map((fact) => fact.label)).toEqual([
      "Email",
      "To folder",
    ]);
  });

  test("the chat shows the rest of a longer selection", () => {
    const samples = ["m1", "m2", "m3"].map((id) => email({ id }));
    expect(row(samples, { selectionCount: 12 }).more).toBe("See what it changes in the chat");
    expect(row(samples, { selectionCount: 3 })).not.toHaveProperty("more");
  });

  test("one that couldn't be read is approved in the chat, where its ID is", () => {
    const unread = email({
      title: "Couldn't read this email",
      subtitle: "Its ID is in Details.",
      unread: "message",
    });
    const state = row([unread], { approveOnCard: true });
    expect(state).toMatchObject({
      note: "Check which email it is in the chat.",
      approve: "open-session",
      deny: true,
    });
    expect(state.facts[0]?.values).toEqual(["Couldn't read this email"]);
  });

  test("a long subject never pushes the sender's address out", () => {
    const [fact] = row([email({ title: "🏠".repeat(100) })]).facts;
    expect(fact!.values[0]).toBe(`${"🏠".repeat(100)} · Kari Nordmann <kari@example.com>`);
    const [cut] = row([email({ title: "🏠".repeat(101) })]).facts;
    expect(cut!.values[0]).toBe(`${"🏠".repeat(99)}… · Kari Nordmann <kari@example.com>`);
    expect(isTargetFact(cut!)).toBe(true);
  });

  test("a host's own records aren't called emails", () => {
    expect(row([email({ provenance: "host" })]).facts).toEqual([]);
  });
});

test("reading a review settles to what its card can show", () => {
  const review = saved("save_issue", {});
  expect(approvalReviewOutcome("call-1", { review })).toEqual({ kind: "review", review });
  expect(approvalReviewOutcome("other", { review })).toEqual({ kind: "failed" });
  expect(approvalReviewOutcome("call-1", { review: null })).toEqual({ kind: "legacy" });
  expect(
    [404, 401, 403, 500, undefined].map(
      (status) => approvalReviewOutcome("call-1", { status }).kind,
    ),
  ).toEqual(["legacy", "denied", "denied", "failed", "failed"]);
});

test("a reply that may go to an email thread is approved in the chat, a chat's own isn't", () => {
  const state = (toolName: string, args: object) =>
    inboxApprovalState({ kind: "review", review: saved(toolName, args) }, t);
  for (const toolName of ["reply_to_message", "sendemail", "outlook_reply"])
    expect(state(toolName, { conversation_id: "CAF1@mail.example.com", body: "Hi" })).toMatchObject(
      { approve: "open-session", deny: true, note: "Couldn't load the recipients." },
    );
  expect(state("teams_reply", { chat_id: "19:a@thread.v2", body: "Hi" }).approve).toBe("offered");
});

test("a row says how a new chat's first message starts, so two of them can be told apart", () => {
  const start = (initialMessage: string, options?: { changed: boolean }) =>
    inboxApprovalState(
      {
        kind: "review",
        review: saved("admin_action_call", { id: "createSession", body: { initialMessage } }),
      },
      t,
      options,
    );
  expect(start("Delete every old branch.\n\nThen tell me which.")).toMatchObject({
    message: "First message, written by the agent: Delete every old branch. Then tell me which.",
    approve: "offered",
  });
  const long = start("branch ".repeat(100)).message!;
  expect(long).toEndWith(" branch…");
  expect(long.length).toBeLessThan(300);
  expect(start("Delete every old branch.", { changed: true })).not.toHaveProperty("message");
  // Any other action has none.
  const other = saved("admin_action_call", { id: "updateWorkspace", body: { name: "Acme" } });
  expect(inboxApprovalState({ kind: "review", review: other }, t)).not.toHaveProperty("message");
});
