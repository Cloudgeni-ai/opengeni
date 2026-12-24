import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  editableReviewEmail,
  editedReviewEmail,
  type ToolReviewContext,
  type ToolReviewEditedFields,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { createStaticSecretResolver } from "@opengeni/vaults/testing";
import { readableMailboxes } from "../src/gmail-rest-mcp/mailboxes";
import PostalMime from "postal-mime";
import { prepareAgentTools } from "../src/index";
import { GmailRestMcpServer } from "../src/gmail-rest-mcp";

// A person may change an email before approving it. Exactly their version
// reaches Gmail, whatever way the approved call takes to get there.
const operationId = "12345678-1234-4123-8123-123456789abc";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const secret = (name: string) => `{{${"secret"}:${name}}}`;
const KEPT = secret("Token");
const VALUE = "resolved-token-value";
const picture = Buffer.from([0, 255, 10, 13, 26]);

const connectionRef = {
  providerDomain: "gmailmcp.googleapis.com",
  kind: "oauth2" as const,
  subjectScope: "subject" as const,
};

/** Gmail with one saved draft and one message to reply to. */
function mailbox(draft?: Buffer) {
  const written: Array<{ path: string; raw: Buffer; threadId?: string }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if ((init?.method ?? "GET") !== "GET") {
      const body = JSON.parse(String(init?.body));
      const message = body.message ?? body;
      written.push({
        path: url.pathname.split("/users/me")[1]!,
        raw: Buffer.from(message.raw, "base64url"),
        ...(message.threadId ? { threadId: message.threadId } : {}),
      });
      return Response.json({ id: "sent-1", threadId: "thread-1", message: { id: "sent-1" } });
    }
    if (url.pathname.endsWith("/settings/sendAs"))
      return Response.json({ sendAs: [{ sendAsEmail: "owner@example.test", isPrimary: true }] });
    if (url.pathname.includes("/drafts/"))
      return Response.json({
        id: "draft-1",
        message: { id: "m-1", threadId: "thread-1", raw: draft!.toString("base64url") },
      });
    return Response.json({
      id: "m-0",
      threadId: "thread-1",
      payload: {
        headers: [
          { name: "Message-ID", value: "<first@example.test>" },
          { name: "Subject", value: "Friday" },
          { name: "From", value: "anna@example.test" },
        ],
      },
    });
  };
  return { written, fetchImpl: fetchImpl as typeof fetch };
}

/** The review the person reads, then the approved call through the attempt's own gateway. */
async function approve(input: {
  toolName: string;
  args: Record<string, unknown>;
  edits?: ToolReviewEditedFields;
  draft?: Buffer;
  refuse?: boolean;
  secrets?: Record<string, string>;
  /** A host whose policy tells of the person's version only when the call starts. */
  knownAtStart?: boolean;
}) {
  const { written, fetchImpl } = mailbox(input.draft);
  const outcomes: string[] = [];
  const readGmailFile = async () => picture;
  const reviewer = new GmailRestMcpServer({
    workspaceId: "workspace",
    serverId: "gmail",
    subjectId: "owner",
    connectionRef,
    resolveCredential: async () => ({ status: "ok", headers: {}, connectionId: "connection" }),
    fetchImpl,
    readGmailFile,
  } as ConstructorParameters<typeof GmailRestMcpServer>[0]);
  const context = {
    ...(await reviewer.reviewContext(input.toolName, input.args)),
    kind: "gmail",
  } as ToolReviewContext;
  const prepared = await prepareAgentTools(
    testSettings({
      mcpServers: [
        {
          id: "gmail",
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          allowedTools: [input.toolName],
          connectionRef,
        },
      ],
    }),
    [{ kind: "mcp", id: "gmail" }],
    {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionId: "33333333-3333-4333-8333-333333333333",
      turnId: "44444444-4444-4444-8444-444444444444",
      attemptId: "55555555-5555-4555-8555-555555555555",
      executionGeneration: 1,
      credentialSubjectId: "owner",
      resolveCredential: async () => ({ status: "ok", headers: {}, connectionId: "connection" }),
      mcpFetchImpl: input.refuse
        ? async (request, init) =>
            (init?.method ?? "GET") === "GET"
              ? await fetchImpl(request, init)
              : Response.json({ error: { message: "no" } }, { status: 400 })
        : fetchImpl,
      readGmailFile,
      secretResolver: createStaticSecretResolver(input.secrets ?? { Token: VALUE }),
      // The worker checks its attempt around every call, as it does in a turn.
      authorizeAttemptExecution: async () => {},
      connectorActionPolicy: {
        prepare: async () => ({ managed: true, decision: "allow" }),
        ...(input.knownAtStart ? {} : { approvedEdits: async () => input.edits ?? null }),
        begin: async () => ({
          allowed: true,
          managed: true,
          requestId: operationId,
          ...(input.edits ? { approvedEdits: input.edits } : {}),
        }),
        complete: async ({ outcome }) => {
          outcomes.push(outcome);
        },
      },
    },
  );
  try {
    const call = () =>
      prepared.attemptToolEnvironment!.call({
        operationId,
        catalogDigest: prepared.attemptToolCatalog!.digest,
        identity: { serverId: "gmail", toolName: input.toolName },
        arguments: input.args as never,
        caller: { kind: "codemode", subjectId: "owner" },
      });
    let result: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: any };
    let error: unknown;
    try {
      result = (await call()) as typeof result;
    } catch (reason) {
      error = reason;
      result = {};
    }
    return {
      result,
      error,
      outcomes,
      written,
      editable: editableReviewEmail(input.toolName, input.args, context),
      shown: input.edits ? editedReviewEmail(context.email!, input.edits) : context.email!,
    };
  } finally {
    await prepared.close();
  }
}

const people = (list?: Array<{ address?: string }>) => (list ?? []).map(({ address }) => address);
const text = (value: string | undefined) => (value ?? "").replace(/\r\n/gu, "\n").trimEnd();

const send = {
  to: ["Anna <anna@example.test>"],
  subject: "Friday",
  body: `Hi Anna,\n${KEPT}\nMia`,
};

describe("an email the person edited before approving it", () => {
  test("goes out with exactly their words, and tells the agent what they changed", async () => {
    const typed = `Hello Åse 🙂,\n\n.\nFrom: me\n${KEPT}`;
    const { written, result, outcomes, shown } = await approve({
      toolName: "send_message",
      args: send,
      edits: {
        to: ['"Berg, Åse" <ase@example.test>'],
        bcc: ["me@example.test"],
        subject: [{ text: `Møte ${KEPT}` }],
        body: [{ text: typed }],
      },
    });
    expect(written).toHaveLength(1);
    const sent = await PostalMime.parse(written[0]!.raw);
    // A reference the person typed is text: nothing is ever looked up for it.
    expect(text(sent.text)).toBe(typed);
    expect(sent.subject).toBe(`Møte ${KEPT}`);
    expect(sent.to?.[0]).toMatchObject({ name: "Berg, Åse", address: "ase@example.test" });
    expect(people(sent.bcc)).toEqual(["me@example.test"]);
    expect(text(sent.text)).toBe(text(shown.textBody));
    expect(outcomes).toEqual(["completed"]);
    const note = result.structuredContent?.changedByPerson;
    expect(note).toEqual({
      note: expect.stringContaining("edited this email"),
      to: ['"Berg, Åse" <ase@example.test>'],
      bcc: ["me@example.test"],
      subject: `Møte ${KEPT}`,
      body: typed,
    });
    expect(result.content?.[0]?.text).toContain("changedByPerson");
  });

  test("a reference the person kept is looked up, and never told to the agent", async () => {
    const { written, result } = await approve({
      toolName: "send_message",
      args: send,
      edits: { body: [{ text: `${KEPT} is typed, this is kept: ` }, { reference: KEPT }] },
    });
    const sent = await PostalMime.parse(written[0]!.raw);
    expect(text(sent.text)).toBe(`${KEPT} is typed, this is kept: ${VALUE}`);
    // What they left alone is the agent's own.
    expect(people(sent.to)).toEqual(["anna@example.test"]);
    expect(sent.subject).toBe("Friday");
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  test("a reference the person took out is never looked up", async () => {
    const edits = { body: [{ text: "Hi Anna" }] };
    const input = { toolName: "send_message", args: send, edits, secrets: {} };
    const { written, outcomes } = await approve(input);
    expect(text((await PostalMime.parse(written[0]!.raw)).text)).toBe("Hi Anna");
    expect(outcomes).toEqual(["completed"]);
    // Without that knowledge nothing goes out, rather than the agent's text.
    expect((await approve({ ...input, knownAtStart: true })).written).toEqual([]);
  });

  test("a reply they left without a subject goes out without one", async () => {
    for (const toolName of ["send_message", "create_draft"]) {
      const args = { to: ["anna@example.test"], replyToMessageId: "m-0", body: "Yes" };
      const emptied = await approve({ toolName, args, edits: { subject: [] } });
      expect((await PostalMime.parse(emptied.written[0]!.raw)).subject ?? "").toBe("");
      expect(emptied.written[0]!.threadId).toBe("thread-1");
      // The agent leaving it out still means the conversation's own.
      const plain = await approve({ toolName, args: { ...args, subject: "" } });
      expect((await PostalMime.parse(plain.written[0]!.raw)).subject).toBe("Re: Friday");
    }
  });

  test("a reply stays in its thread, keeps its attachment and loses its old formatting", async () => {
    const { written } = await approve({
      toolName: "send_message",
      args: {
        to: ["anna@example.test"],
        replyToMessageId: "m-0",
        body: "Old words",
        htmlBody: "<p>Old <b>words</b></p>",
        attachments: [{ file: { path: "a.bin", sha256: digest(picture) }, filename: "a.bin" }],
      },
      edits: { body: [{ text: "New words" }] },
    });
    const sent = await PostalMime.parse(written[0]!.raw);
    expect(written[0]!.threadId).toBe("thread-1");
    expect(sent.inReplyTo).toBe("<first@example.test>");
    expect(text(sent.text)).toBe("New words");
    expect(sent.html).toBeUndefined();
    expect(written[0]!.raw.toString("latin1")).not.toContain("Old");
    expect(sent.attachments.map(({ filename }) => filename)).toEqual(["a.bin"]);
    expect(Buffer.from(sent.attachments[0]!.content as ArrayBuffer)).toEqual(picture);
  });

  test.each(["create_draft", "update_draft"])("%s saves their version", async (toolName) => {
    const draft = Buffer.from("To: anna@example.test\r\nSubject: Friday\r\n\r\nOld");
    const { written } = await approve({
      toolName,
      draft,
      args: {
        ...(toolName === "update_draft"
          ? { draftId: "draft-1", expectedContentSha256: digest(draft) }
          : {}),
        to: ["anna@example.test"],
        subject: "Friday",
        body: "Theirs",
      },
      edits: { body: [{ text: "Mine" }] },
    });
    expect(written.map(({ path }) => path)).toEqual([
      toolName === "create_draft" ? "/drafts" : "/drafts/draft-1",
    ]);
    expect(text((await PostalMime.parse(written[0]!.raw)).text)).toBe("Mine");
  });
});

describe("a saved draft the person edited before it is sent", () => {
  const boundary = "outer";
  const draft = Buffer.from(
    [
      "From: owner@example.test",
      "To: anna@example.test,",
      " bo@example.test",
      "Bcc: hidden@example.test",
      "Subject: =?UTF-8?B?TcO4dGU=?=",
      "In-Reply-To: <first@example.test>",
      "References: <zero@example.test>",
      " <first@example.test>",
      "X-Custom: kept",
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      'Content-Type: text/html; charset="UTF-8"',
      "",
      "<p>Old words</p>",
      `--${boundary}`,
      'Content-Type: application/octet-stream; name="a.bin"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="a.bin"',
      "",
      picture.toString("base64"),
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
  const args = { draftId: "draft-1", expectedContentSha256: digest(draft) };

  test("keeps every part they left alone, byte for byte", async () => {
    const { written, editable } = await approve({
      toolName: "send_draft",
      args,
      draft,
      edits: { to: ["anna@example.test"], subject: [{ text: "Ny tid" }] },
    });
    expect(editable).toMatchObject({
      to: ["anna@example.test", "bo@example.test"],
      bcc: ["hidden@example.test"],
      subject: [{ text: "Møte" }],
      bodyLosesFormatting: true,
    });
    const raw = written[0]!.raw;
    const bodyOf = (bytes: Buffer) => bytes.subarray(bytes.indexOf("\r\n\r\n"));
    expect(bodyOf(raw)).toEqual(bodyOf(draft));
    const sent = await PostalMime.parse(raw);
    expect(sent.subject).toBe("Ny tid");
    expect(people(sent.to)).toEqual(["anna@example.test"]);
    expect(people(sent.bcc)).toEqual(["hidden@example.test"]);
    expect(raw.toString()).toContain("X-Custom: kept");
    expect(raw.toString()).toContain("References: <zero@example.test>\r\n <first@example.test>");
  });

  test("an address outside ASCII goes to that address, and adds no header", async () => {
    const to = [
      "łukasz@example.test",
      "Åse Berg <post@blåbær.no>",
      "bĺc@example.test",
      "aĊb@example.test",
    ];
    const { written } = await approve({ toolName: "send_draft", args, draft, edits: { to } });
    const raw = written[0]!.raw;
    const sent = await PostalMime.parse(raw);
    expect(people(sent.to)).toEqual([
      "łukasz@example.test",
      "post@blåbær.no",
      "bĺc@example.test",
      "aĊb@example.test",
    ]);
    expect(sent.to?.[1]?.name).toBe("Åse Berg");
    // Valid UTF-8, with the same header lines as before.
    const head = (bytes: Buffer) =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, bytes.indexOf("\r\n\r\n")),
      );
    const names = (bytes: Buffer) =>
      head(bytes)
        .split(/\r\n(?![ \t])/u)
        .map((header) => header.split(":")[0]);
    expect(names(raw)).toEqual(names(draft));
    expect(people(sent.bcc)).toEqual(["hidden@example.test"]);
  });

  test("shows names as they read, and keeps an attachment's own type", async () => {
    const encode = (name: string) => `=?UTF-8?B?${Buffer.from(name).toString("base64")}?=`;
    const csv = Buffer.from("navn;by\nÅse;Bodø\n", "latin1");
    const invitation = Buffer.from(
      "BEGIN:VCALENDAR\r\nSUMMARY:Møte\r\nEND:VCALENDAR\r\n",
      "latin1",
    );
    const part = (type: string, content: Buffer, name: string) => [
      "--b",
      `Content-Type: ${type}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${name}"`,
      "",
      content.toString("base64"),
    ];
    const named = Buffer.from(
      [
        `From: ${encode("Mia Ødegård")} <owner@example.test>`,
        `To: ${encode("Åse Berg")} <ase@example.test>, "${encode("Bø, Kåre")}" <kare@example.test>,`,
        " Anna <anna@example.test>, bo@example.test",
        `Cc: ${encode("Møre")} ${encode(" og")} Romsdal <mr@example.test>`,
        "Subject: Friday",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="b"',
        "",
        "--b",
        "Content-Type: text/plain",
        "",
        "Old words",
        ...part('text/csv; charset=iso-8859-1; header=present; name="liste.csv"', csv, "liste.csv"),
        ...part("text/calendar; charset=iso-8859-1; method=REQUEST", invitation, "invite.ics"),
        "--b--",
        "",
      ].join("\r\n"),
    );
    const { written, editable, shown } = await approve({
      toolName: "send_draft",
      args: { draftId: "draft-1", expectedContentSha256: digest(named) },
      draft: named,
      edits: { body: [{ text: "Nye ord" }] },
    });
    expect(editable).toMatchObject({
      to: [
        "Åse Berg <ase@example.test>",
        '"Bø, Kåre" <kare@example.test>',
        "Anna <anna@example.test>",
        "bo@example.test",
      ],
      cc: ["Møre og Romsdal <mr@example.test>"],
    });
    expect(shown.from).toBe("Mia Ødegård <owner@example.test>");
    const raw = written[0]!.raw.toString("latin1").replace(/\r\n[ \t]+/gu, " ");
    expect(raw).toContain('Content-Type: text/csv; charset="iso-8859-1"; header="present"\r\n');
    // The parser turned the invitation into UTF-8, so that is what it says.
    expect(raw).toContain('Content-Type: text/calendar; charset="UTF-8"; method="REQUEST"\r\n');
    const sent = await PostalMime.parse(written[0]!.raw);
    expect(Buffer.from(sent.attachments[0]!.content as ArrayBuffer)).toEqual(csv);
    expect(Buffer.from(sent.attachments[1]!.content as Uint8Array).toString()).toContain("Møte");
  });

  test("names are decoded where they stand, and the rest of the line stays as written", () => {
    const ase = "=?UTF-8?B?w4VzZQ==?=";
    for (const [line, shown] of [
      [
        `"Berg, ${ase}" <ase@example.test>, Bo <bo@example.test>`,
        '"Berg, Åse" <ase@example.test>, Bo <bo@example.test>',
      ],
      [
        `"A \\"B\\" ${ase}" <ase@example.test>;Bo <bo@example.test>`,
        '"A \\"B\\" Åse" <ase@example.test>;Bo <bo@example.test>',
      ],
      [
        `Team: ${ase} <ase@example.test>, bo@example.test;`,
        "Team: Åse <ase@example.test>, bo@example.test;",
      ],
      ['"Berg, Bo" <bo@example.test>', '"Berg, Bo" <bo@example.test>'],
      // Nothing that could pass for another address or an unfinished name.
      [
        "=?UTF-8?Q?a_=3Cb=40c=2Ed=3E?= <x@example.test>",
        "=?UTF-8?Q?a_=3Cb=40c=2Ed=3E?= <x@example.test>",
      ],
      [`"${ase} <ase@example.test>`, `"${ase} <ase@example.test>`],
      [`${ase}, bo@example.test`, `${ase}, bo@example.test`],
    ] as const)
      expect(readableMailboxes(line)).toBe(shown);
  });

  test("a line made to be slow to read takes no time", () => {
    const started = performance.now();
    for (const piece of [
      "=?",
      "=?a?b?",
      "=?a?q??=",
      "=?a?b??= ",
      '"=?',
      "=?<",
      " ",
      '\\"=?',
      ",=?",
    ])
      for (const end of ["", "@example.test", " <a@example.test>"])
        readableMailboxes(`=?${piece.repeat(20_000)}${end}`);
    // The old pattern needed over a minute for 1,000 characters of "=?".
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("new words replace the message, and the attachment stays", async () => {
    const { written, shown } = await approve({
      toolName: "send_draft",
      args,
      draft,
      edits: { bcc: [], body: [{ text: `Nye ord\n${KEPT}` }] },
    });
    const sent = await PostalMime.parse(written[0]!.raw);
    expect(text(sent.text)).toBe(`Nye ord\n${KEPT}`);
    expect(text(sent.text)).toBe(text(shown.textBody));
    expect(sent.html).toBeUndefined();
    expect(written[0]!.raw.toString()).not.toContain("Old words");
    expect(sent.bcc ?? []).toEqual([]);
    expect(sent.subject).toBe("Møte");
    expect(sent.inReplyTo).toBe("<first@example.test>");
    expect(Buffer.from(sent.attachments[0]!.content as ArrayBuffer)).toEqual(picture);
  });
});

describe("when their version can't go out", () => {
  test("Gmail's refusal still tells the agent what they changed", async () => {
    const { result, outcomes } = await approve({
      toolName: "send_message",
      args: send,
      edits: { subject: [{ text: "Mine" }] },
      refuse: true,
    });
    expect(result.isError).toBe(true);
    expect(outcomes).toEqual(["not_executed"]);
    expect(result.structuredContent.changedByPerson.subject).toBe("Mine");
    expect(JSON.stringify(result.content)).toContain("changedByPerson");
  });

  test("a mark without the version is refused instead of sending the old text", async () => {
    const { written, fetchImpl } = mailbox();
    const server = new GmailRestMcpServer({
      workspaceId: "workspace",
      serverId: "gmail",
      subjectId: "owner",
      connectionRef,
      resolveCredential: async () => ({ status: "ok", headers: {}, connectionId: "connection" }),
      fetchImpl,
    } as ConstructorParameters<typeof GmailRestMcpServer>[0]);
    const result = await server.callToolResult("send_message", {
      to: ["anna@example.test"],
      body: "Old",
      $approvedEmail: true,
    });
    expect(result.isError).toBe(true);
    expect(written).toEqual([]);
  });
});

test("an email approved as it was is sent and answered as before", async () => {
  const { written, result } = await approve({ toolName: "send_message", args: send });
  expect(text((await PostalMime.parse(written[0]!.raw)).text)).toBe(`Hi Anna,\n${VALUE}\nMia`);
  expect(result.structuredContent).toEqual({ id: "sent-1", threadId: "thread-1" });
});
