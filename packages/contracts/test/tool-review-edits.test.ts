import { describe, expect, test } from "bun:test";
import {
  changedToolReviewText,
  checkDecisionCardDraft,
  checkToolReviewEdits,
  ClientSessionEvent,
  editableReviewEmail,
  editedReviewEmail,
  emailRecipient,
  splitEmailRecipients,
  type ToolReviewContext,
  type ToolReviewEditable,
  toolReviewPartsText,
  type ToolReviewTextPart,
} from "../src/index";

const secret = (name: string) => `{{${"secret"}:${name}}}`;
const REFERENCE = secret("Mail/signature");

const context = (
  email: Partial<NonNullable<ToolReviewContext["email"]>> = {},
): ToolReviewContext => ({
  kind: "gmail",
  email: {
    from: "Mia <mia@example.test>",
    to: "Anna Berg <anna@example.test>, bo@example.test",
    cc: "",
    bcc: "",
    subject: "Friday",
    textBody: "Hi Anna,\nsee you Friday.",
    htmlBody: "",
    contentSha256: "0".repeat(64),
    attachments: [],
    ...email,
  },
});

const editable: ToolReviewEditable = {
  kind: "email",
  to: ["anna@example.test"],
  cc: [],
  bcc: [],
  subject: [{ text: "Friday" }],
  body: [{ text: "Hi,\n" }, { reference: REFERENCE }, { text: "\nMia" }],
};

describe("what a review lets a person edit", () => {
  test("gives back the whole email, with the agent's references as references", () => {
    const body = `Hi Anna,\r\n${REFERENCE}\r\nMia`;
    expect(
      editableReviewEmail(
        "send_message",
        JSON.stringify({ to: ["anna@example.test"], subject: "Friday", body }),
        context({ textBody: body }),
      ),
    ).toEqual({
      kind: "email",
      to: ["Anna Berg <anna@example.test>", "bo@example.test"],
      cc: [],
      bcc: [],
      subject: [{ text: "Friday" }],
      body: [{ text: "Hi Anna,\n" }, { reference: REFERENCE }, { text: "\nMia" }],
    });
  });

  test("reads words in a saved draft as plain text, never as a reference", () => {
    expect(
      editableReviewEmail("send_draft", { draftId: "d1" }, context({ textBody: `x ${REFERENCE}` }))
        ?.body,
    ).toEqual([{ text: `x ${REFERENCE}` }]);
  });

  test("an email with formatting says that editing the message drops it", () => {
    const formatted = context({ htmlBody: "<p>Hi <b>Anna</b></p>", textBody: "" });
    const review = editableReviewEmail("send_draft", { draftId: "d1" }, formatted);
    expect(review?.bodyLosesFormatting).toBe(true);
    expect(toolReviewPartsText(review!.body)).toContain("Hi Anna");
  });

  test.each([
    ["another tool", "trash_message", {}, context()],
    ["a complete raw message", "send_message", { raw: "x" }, context()],
    ["a raw message in a file", "create_draft", { rawFile: "x" }, context()],
    ["another connector", "send_message", {}, { ...context(), kind: "generic" }],
    ["recipients that can't be read", "send_message", {}, context({ to: "Friends: a, b;" })],
    ["unreadable arguments", "send_message", "{", context()],
  ] as const)("offers nothing for %s", (_name, tool, args, shown) => {
    expect(editableReviewEmail(tool, args, shown as ToolReviewContext)).toBeUndefined();
  });
});

describe("recipients", () => {
  test.each([
    ["anna@example.test", "anna@example.test"],
    [" Anna Berg <anna@example.test> ", "Anna Berg <anna@example.test>"],
    ['"Berg, Anna" <anna@example.test>', '"Berg, Anna" <anna@example.test>'],
    ["Berg, Anna <anna@example.test>", '"Berg, Anna" <anna@example.test>'],
    ["<anna@example.test>", "anna@example.test"],
    ["Åse <ase@example.test>", "Åse <ase@example.test>"],
  ])("reads %s", (typed, recipient) => expect(emailRecipient(typed)).toBe(recipient));

  test.each([
    "anna",
    "anna@example",
    "a@example.test, b@example.test",
    "anna@example.test\nBcc: x@example.test",
    "Anna <anna@example.test> <x@example.test>",
    "",
  ])("refuses %j", (typed) => expect(emailRecipient(typed)).toBeNull());

  test("splits a pasted line, not inside a name", () => {
    expect(
      splitEmailRecipients('"Berg, Anna" <a@example.test>; b@example.test,\nc@example.test,'),
    ).toEqual(['"Berg, Anna" <a@example.test>', "b@example.test", "c@example.test"]);
  });
});

describe("text that holds a reference", () => {
  const body = editable.body;
  const change = (next: string, current: ToolReviewTextPart[] = body) =>
    changedToolReviewText(current, next, body);

  test("keeps the reference when the words around it change", () => {
    expect(change(`Hello,\n${REFERENCE}\nMia B`, change(`Hello,\n${REFERENCE}\nMia`))).toEqual([
      { text: "Hello,\n" },
      { reference: REFERENCE },
      { text: "\nMia B" },
    ]);
  });

  test("a reference that was cut into, or typed, is plain text", () => {
    expect(change(`Hi,\n${REFERENCE.slice(1)}\nMia`)).toEqual([
      { text: `Hi,\n${REFERENCE.slice(1)}\nMia` },
    ]);
    expect(change(`Hi,\n${REFERENCE}\nMia ${REFERENCE}`)).toEqual([
      { text: "Hi,\n" },
      { reference: REFERENCE },
      { text: `\nMia ${REFERENCE}` },
    ]);
  });

  test("text put back as it was has its references again", () => {
    const cut = change("Hi,\n\nMia");
    expect(cut).toEqual([{ text: "Hi,\n\nMia" }]);
    expect(change(`Hi,\n${REFERENCE}\nMia`, cut)).toEqual(body);
  });

  test("always says exactly what the field says", () => {
    let state = 7;
    const random = (below: number) => (state = (state * 48271) % 2147483647) % below;
    let parts: ToolReviewTextPart[] = body;
    let text = toolReviewPartsText(body);
    for (let round = 0; round < 500; round += 1) {
      const from = random(text.length + 1);
      const to = from + random(text.length - from + 1);
      text = text.slice(0, from) + "ab{}🙂\n".slice(0, random(7)) + text.slice(to);
      parts = changedToolReviewText(parts, text, body);
      expect(toolReviewPartsText(parts)).toBe(text);
      if (random(10) === 0) [parts, text] = [body, toolReviewPartsText(body)];
    }
  });
});

describe("checking a person's version", () => {
  const check = (fields: Parameters<typeof checkToolReviewEdits>[1], sends = true) =>
    checkToolReviewEdits(editable, fields, { sends });

  test("keeps only what changed", () => {
    expect(
      check({
        to: ["anna@example.test"],
        subject: [{ text: "Fri" }, { text: "day" }],
        body: [{ text: "Hello" }],
      }),
    ).toEqual({ ok: true, fields: { body: [{ text: "Hello" }] } });
  });

  test("a subject stays one line", () => {
    expect(check({ subject: [{ text: "Friday\r\nBcc: x@example.test" }] })).toEqual({
      ok: true,
      fields: { subject: [{ text: "Friday Bcc: x@example.test" }] },
    });
  });

  test("refuses what can't be sent, and names it", () => {
    expect(check({ cc: ["nobody"] })).toMatchObject({
      problem: { code: "recipient_invalid", field: "cc", value: "nobody" },
    });
    expect(check({ to: [] })).toMatchObject({ problem: { code: "no_recipient" } });
    expect(check({ to: [] }, false)).toEqual({ ok: true, fields: { to: [] } });
    expect(check({ subject: [{ text: "x".repeat(999) }] })).toMatchObject({
      problem: { code: "too_long", field: "subject" },
    });
  });

  test("a recipient made to be slow to read takes no time", () => {
    const started = performance.now();
    for (const slow of [
      `a${" ".repeat(50_000)}b`,
      `a<${" ".repeat(50_000)}b`,
      `a<b${" ".repeat(50_000)}c`,
      `a@${".".repeat(50_000)} `,
      `${"<".repeat(50_000)}a@example.test>`,
      `"${"\\a".repeat(50_000)}`,
    ])
      expect(check({ to: [slow] })).toMatchObject({
        problem: { code: "recipient_invalid", field: "to" },
      });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("text the database can't hold is refused, and half a character is shown as one", () => {
    for (const field of ["subject", "body"] as const)
      expect(check({ [field]: [{ text: "a\u0000b" }] })).toEqual({
        ok: false,
        problem: { code: "invalid_character", field },
      });
    expect(check({ to: ["An\u0000na <anna@example.test>"] })).toMatchObject({
      problem: { code: "recipient_invalid", field: "to" },
    });
    expect(
      check({
        to: ["Anna \ud83d <anna@example.test>"],
        subject: [{ text: "Half \udc00" }],
        // Two halves in two parts are one whole character.
        body: [{ text: "Whole \ud83d" }, { text: "\ude42" }],
      }),
    ).toEqual({
      ok: true,
      fields: {
        to: ["Anna \ufffd <anna@example.test>"],
        subject: [{ text: "Half \ufffd" }],
        body: [{ text: "Whole 🙂" }],
      },
    });
    expect(check({ to: ["an\ud83dna@example.test"] })).toMatchObject({
      problem: { code: "recipient_invalid", field: "to" },
    });
  });

  test("a reference is only ever one the agent used in that field, as often as there", () => {
    const refused = { ok: false, problem: { code: "reference_unknown" } };
    expect(check({ subject: [{ reference: REFERENCE }] })).toMatchObject(refused);
    expect(check({ body: [{ reference: secret("Bank/pin") }] })).toMatchObject(refused);
    expect(check({ body: [{ reference: REFERENCE }, { reference: REFERENCE }] })).toMatchObject(
      refused,
    );
    expect(check({ body: [{ text: REFERENCE }] })).toEqual({
      ok: true,
      fields: { body: [{ text: REFERENCE }] },
    });
  });
});

test("an approved version replaces the shown email, formatting included", () => {
  const email = context({ htmlBody: "<p>old</p>" }).email!;
  expect(editedReviewEmail(email, { to: ["c@example.test"], body: [{ text: "New" }] })).toEqual({
    ...email,
    to: "c@example.test",
    textBody: "New",
    htmlBody: "",
  });
});

test("a decision carries edits only in their exact shape", () => {
  const event = (edits: unknown) =>
    ClientSessionEvent.safeParse({
      type: "user.approvalDecision",
      payload: { approvalId: "call-1", decision: "approve", ...(edits ? { edits } : {}) },
    }).success;
  expect(event(undefined)).toBe(true);
  expect(event({ actionDigest: "d", fields: { body: [{ text: "x" }] } })).toBe(true);
  expect(event({ actionDigest: "d", fields: { attachments: [] } })).toBe(false);
  expect(event({ actionDigest: "d", fields: { body: "x" } })).toBe(false);
  expect(event({ fields: {} })).toBe(false);
});

test("a decision carries what its card showed, as a few short facts", () => {
  const event = (shownFacts: unknown) =>
    ClientSessionEvent.safeParse({
      type: "user.approvalDecision",
      payload: { approvalId: "call-1", decision: "approve", shownFacts },
    });
  const fact = { label: "Who", value: "Anna Berg" };
  expect(event([fact]).data).toMatchObject({ payload: { shownFacts: [fact] } });
  expect(event(Array(13).fill(fact)).success).toBe(false);
  expect(event([{ ...fact, value: "x".repeat(257) }]).success).toBe(false);
  expect(event([{ ...fact, value: " " }]).success).toBe(false);
  expect(event([{ ...fact, id: "42" }]).success).toBe(false);
});

describe("a person's version of the draft on a decision card", () => {
  const draft = { to: "Ida", subject: "Offer", text: "Hi Ida,\nsix months?" };
  const check = (over: Partial<typeof draft>) =>
    checkDecisionCardDraft(draft, { ...draft, ...over });

  test("saying the same is no change, however its lines end", () => {
    expect(check({})).toEqual({ ok: true, draft: null });
    expect(check({ to: " Ida ", text: "Hi Ida,\r\nsix months?\n" })).toEqual({
      ok: true,
      draft: null,
    });
  });

  test("it is kept as written, with one line in the recipient and the subject", () => {
    expect(check({ subject: "Offer\nagain", text: "Hi Ida,\n\n  three \ud83d months." })).toEqual({
      ok: true,
      draft: { to: "Ida", subject: "Offer again", text: "Hi Ida,\n\n  three \ufffd months." },
    });
    // Only the parts the agent's draft has.
    expect(checkDecisionCardDraft({ text: "Hi" }, { to: "Ida", text: "Hello" })).toEqual({
      ok: true,
      draft: { text: "Hello" },
    });
  });

  test("a subject may go, but not the recipient or the message", () => {
    expect(check({ subject: " " })).toMatchObject({ ok: true, draft: { subject: "" } });
    for (const [field, over] of [
      ["to", { to: " " }],
      ["body", { text: "\n" }],
    ] as const) {
      expect(check(over)).toEqual({ ok: false, problem: { code: "draft_empty", field } });
    }
  });

  test("what can't be stored or is too long says where", () => {
    expect(check({ to: "I\u0000da" })).toMatchObject({
      problem: { code: "draft_invalid_character", field: "to" },
    });
    expect(check({ subject: "x".repeat(201) })).toMatchObject({
      problem: { code: "draft_too_long", field: "subject" },
    });
    expect(check({ text: "x".repeat(8_000) }).ok).toBe(true);
    expect(check({ text: "x".repeat(8_001) })).toMatchObject({
      problem: { code: "draft_too_long", field: "body" },
    });
  });
});
