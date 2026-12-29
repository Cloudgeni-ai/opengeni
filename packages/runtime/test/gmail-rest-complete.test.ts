import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { RoutingMutationOutcomeUnknownError } from "../src/sandbox/routing/routing-session/errors";
import { PrefixedMcpServer, runRecoverableMcpOperation, prepareAgentTools } from "../src/index";
import { testSettings } from "@opengeni/testing/settings";
import { GmailRestMcpServer } from "../src/gmail-rest-mcp";
import { GMAIL_REST_MCP_TOOLS, gmailRestToolIsMutation } from "../src/gmail-rest-mcp/tools";
import { type GmailRestMcpServerOptions } from "../src/gmail-rest-mcp/types";
import { gmailRestResultOutcome } from "../src/gmail-rest-mcp/errors";
import { gmailToolRequiredScope } from "../src/gmail-rest-tools";

const operationId = "12345678-1234-4123-8123-123456789abc";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const raw = Buffer.from("To: owner@example.test\r\nSubject: Draft\r\n\r\nOriginal body");
const b64 = (bytes: string | Uint8Array) => Buffer.from(bytes).toString("base64url");
function make(fetchImpl: typeof fetch, overrides: Partial<GmailRestMcpServerOptions> = {}) {
  return new GmailRestMcpServer({
    workspaceId: "workspace-test",
    serverId: "gmail-test",
    subjectId: "subject-test",
    connectionRef: {
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    },
    resolveCredential: async () => ({
      status: "ok",
      headers: { authorization: "Bearer synthetic-token" },
      connectionId: "connection-test",
    }),
    fetchImpl,
    ...overrides,
  });
}
async function value(server: GmailRestMcpServer, name: string, args: Record<string, unknown> = {}) {
  const result = await server.callToolResult(name, args, { opengeniOperationId: operationId });
  expect(result.isError).not.toBe(true);
  return result.structuredContent;
}

describe("Gmail complete mailbox operations", () => {
  test("message search returns only matching IDs and preserves query, labels and cursor", async () => {
    const requests: URL[] = [];
    const server = make(async (input) => {
      const url = new URL(input.toString());
      requests.push(url);
      if (url.pathname.endsWith("/messages"))
        return Response.json({
          messages: [{ id: "matching-1" }],
          nextPageToken: "opaque-next",
          resultSizeEstimate: 1,
        });
      expect(url.pathname).toEndWith("/messages/matching-1");
      return Response.json({
        id: "matching-1",
        threadId: "mixed-thread",
        payload: { headers: [{ name: "From", value: "Alice <alice@example.test>" }] },
      });
    });
    const page = await value(server, "search_messages", {
      query: "from:alice@example.test",
      labelIds: ["INBOX"],
      includeSpamTrash: true,
      pageToken: "opaque-before",
      pageSize: 1,
    });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].id).toBe("matching-1");
    expect(page.nextPageToken).toBe("opaque-next");
    expect(requests[0]!.searchParams.get("q")).toBe("from:alice@example.test");
    expect(requests[0]!.searchParams.getAll("labelIds")).toEqual(["INBOX"]);
    expect(requests[0]!.searchParams.get("includeSpamTrash")).toBe("true");
    expect(requests[0]!.searchParams.get("pageToken")).toBe("opaque-before");
  });

  test("draft create, get, replacement, stale review rejection and delete retain correct identities", async () => {
    let saved = raw,
      deleted = false,
      sent = 0;
    const server = make(async (input, init) => {
      const url = new URL(input.toString()),
        method = init?.method ?? "GET";
      if (method === "DELETE") {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith("/drafts/send")) {
        sent++;
        return Response.json({ id: "sent-test" });
      }
      if (method === "POST" || method === "PUT") {
        saved = Buffer.from(JSON.parse(String(init?.body)).message.raw, "base64url");
        return Response.json({ id: "draft-test", message: { id: "new-message-test" } });
      }
      return Response.json({
        id: "draft-test",
        message:
          url.searchParams.get("format") === "raw"
            ? { id: "message-test", raw: b64(saved) }
            : {
                id: "message-test",
                payload: { mimeType: "text/plain", body: { data: b64("Original body") } },
              },
      });
    });
    const created = await value(server, "create_draft", {
      to: ["owner@example.test"],
      body: "original",
    });
    expect(created.draftId).toBe("draft-test");
    expect(created.messageId).toBe("new-message-test");
    const review = await value(server, "get_draft", { draftId: "draft-test" });
    expect(review.messageId).toBe("message-test");
    expect(review.contentSha256).toBe(digest(saved));
    await value(server, "update_draft", {
      draftId: "draft-test",
      body: "replacement",
      expectedContentSha256: review.contentSha256,
    });
    expect((await PostalMime.parse(saved)).text?.trim()).toBe("replacement");
    const stale = await server.callToolResult("send_draft", {
      draftId: "draft-test",
      expectedContentSha256: review.contentSha256,
    });
    expect(stale.isError).toBe(true);
    expect(sent).toBe(0);
    await value(server, "send_draft", {
      draftId: "draft-test",
      expectedContentSha256: digest(saved),
    });
    expect(sent).toBe(1);
    await value(server, "delete_draft", { draftId: "draft-test" });
    expect(deleted).toBe(true);
  });

  test("label CRUD, atomic organization, batches and trash/restore use reviewed endpoints", async () => {
    const calls: Array<{ url: URL; method: string; body: any }> = [];
    const server = make(async (input, init) => {
      const call = {
        url: new URL(input.toString()),
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : null,
      };
      calls.push(call);
      return call.method === "DELETE"
        ? new Response(null, { status: 204 })
        : Response.json({ id: "Label_test", labelIds: ["INBOX"] });
    });
    await value(server, "create_label", { name: "Temporary" });
    await value(server, "get_label", { labelId: "Label_test" });
    await value(server, "update_label", { labelId: "Label_test", name: "Renamed" });
    await value(server, "update_label", { labelId: "Label_test", name: "Replaced", replace: true });
    await value(server, "modify_message", {
      messageId: "message-test",
      addLabelIds: ["STARRED"],
      removeLabelIds: ["UNREAD", "INBOX"],
    });
    await value(server, "modify_thread", {
      threadId: "thread-test",
      addLabelIds: ["SPAM"],
      removeLabelIds: ["INBOX"],
    });
    await value(server, "batch_modify_messages", {
      messageIds: ["a", "b"],
      addLabelIds: ["Label_test"],
    });
    for (const kind of ["message", "thread"])
      for (const action of ["trash", "restore"])
        await value(server, `${action}_${kind}`, { [`${kind}Id`]: "test-id" });
    await value(server, "delete_label", { labelId: "Label_test" });
    expect(calls.map((call) => [call.method, call.url.pathname.split("/me/")[1]])).toEqual([
      ["POST", "labels"],
      ["GET", "labels/Label_test"],
      ["PATCH", "labels/Label_test"],
      ["PUT", "labels/Label_test"],
      ["POST", "messages/message-test/modify"],
      ["POST", "threads/thread-test/modify"],
      ["POST", "messages/batchModify"],
      ["POST", "messages/test-id/trash"],
      ["POST", "messages/test-id/untrash"],
      ["POST", "threads/test-id/trash"],
      ["POST", "threads/test-id/untrash"],
      ["DELETE", "labels/Label_test"],
    ]);
    expect(calls[4]!.body).toEqual({
      addLabelIds: ["STARRED"],
      removeLabelIds: ["UNREAD", "INBOX"],
    });
    expect(calls[6]!.body.ids).toEqual(["a", "b"]);
  });

  test("body delivery handles external data, quoted names, charsets, inline metadata and exact date", async () => {
    const server = make(async (input) =>
      new URL(input.toString()).pathname.includes("/attachments/")
        ? Response.json({ data: b64(Buffer.from([0x63, 0x61, 0x66, 0xe9])), size: 4 })
        : Response.json({
            id: "mime-test",
            payload: {
              mimeType: "multipart/mixed",
              headers: [
                { name: "To", value: '"Smith, Alice" <alice@example.test>, bob@example.test' },
                { name: "Date", value: "Sat, 3 Oct 2026 20:00:00 +0200" },
              ],
              parts: [
                {
                  partId: "0",
                  mimeType: "text/plain",
                  headers: [{ name: "Content-Type", value: "text/plain; charset=iso-8859-1" }],
                  body: { attachmentId: "external-body", size: 4 },
                },
                {
                  partId: "1",
                  filename: "pixel.png",
                  mimeType: "image/png",
                  headers: [{ name: "Content-ID", value: "<pixel>" }],
                  body: { data: b64(Uint8Array.from([0, 255])), size: 2 },
                },
              ],
            },
          }),
    );
    const message = await value(server, "get_message", { messageId: "mime-test" });
    expect(message.plaintextBody).toBe("café");
    expect(message.toRecipients).toHaveLength(2);
    expect(message.toRecipients[0]).toContain("Smith, Alice");
    expect(message.dateTime).toBe("2026-10-03T18:00:00.000Z");
    expect(message.attachments[0]).toMatchObject({ partId: "1", contentId: "<pixel>" });
    expect(message.mimeParts.map((part: any) => part.partId)).toEqual(["", "0", "1"]);
  });

  test("a text body reads correctly whatever charset its header still names", async () => {
    const text = "Møte på fredag, café";
    const read = async (bytes: Uint8Array, charset: string) => {
      const server = make(async () =>
        Response.json({
          id: "m",
          payload: {
            partId: "0",
            mimeType: "text/plain",
            headers: [{ name: "Content-Type", value: `text/plain; charset="${charset}"` }],
            body: { data: b64(bytes), size: bytes.length },
          },
        }),
      );
      const message = await value(server, "get_message", { messageId: "m" });
      return { body: message.plaintextBody, errors: message.decodingErrors };
    };
    // Gmail converts the bytes to UTF-8 and leaves the header alone.
    for (const charset of ["iso-8859-1", "windows-1252", "us-ascii", "utf-16", "x-unknown"])
      expect(await read(Buffer.from(text), charset)).toEqual({ body: text, errors: [] });
    // Bytes that were not converted still follow the header.
    expect(await read(Buffer.from(text, "latin1"), "iso-8859-1")).toEqual({
      body: text,
      errors: [],
    });
    expect(await read(Buffer.from("Hei", "utf16le"), "utf-16le")).toEqual({
      body: "Hei",
      errors: [],
    });
    expect(await read(Buffer.from("\x1b$B$3$s\x1b(B", "latin1"), "iso-2022-jp")).toEqual({
      body: "こん",
      errors: [],
    });
    // One bad byte costs one character, not the body, and is still reported.
    expect(await read(Buffer.from("ok \xff ok", "latin1"), "utf-8")).toEqual({
      body: "ok \ufffd ok",
      errors: ["0"],
    });
  });

  test("an item deleted while its page is read is left out, and other failures still fail", async () => {
    let status = 404;
    const server = make(async (input) => {
      const path = new URL(input.toString()).pathname.replace("/gmail/v1/users/me/", "");
      const [kind, id] = path.split("/") as [string, string | undefined];
      if (!id) return Response.json({ [kind]: [{ id: "a" }, { id: "gone" }], nextPageToken: "n" });
      if (id === "gone") return Response.json({ error: { message: "x" } }, { status });
      return Response.json(
        kind === "messages" ? { id } : { id, message: { id }, messages: [{ id }] },
      );
    });
    const ids = async (tool: string, key: string) => {
      const page = await value(server, tool, {});
      expect(page.nextPageToken).toBe("n");
      return page[key].map((item: any) => item.id);
    };
    expect(await ids("search_messages", "messages")).toEqual(["a"]);
    expect(await ids("search_threads", "threads")).toEqual(["a"]);
    expect(await ids("list_drafts", "drafts")).toEqual(["a"]);
    status = 429;
    const limited: any = await server.callToolResult("search_messages", {});
    expect(limited.isError).toBe(true);
  });

  test("an item deleted before its separately stored body is read is left out", async () => {
    const server = make(async (input) => {
      const path = new URL(input.toString()).pathname.replace("/gmail/v1/users/me/", "");
      const [kind, id, stored] = path.split("/") as [string, string?, string?];
      if (stored) return Response.json({ error: { message: "x" } }, { status: 404 });
      if (!id) return Response.json({ [kind]: [{ id: "a" }, { id: "gone" }] });
      const body = id === "gone" ? { attachmentId: "big", size: 5 } : { data: "aGk", size: 2 };
      const message = { id, payload: { mimeType: "text/plain", body } };
      return Response.json(kind === "messages" ? message : { id, message });
    });
    const messages = await value(server, "search_messages", { messageFormat: "FULL_CONTENT" });
    expect(messages.messages.map((item: any) => item.id)).toEqual(["a"]);
    const drafts = await value(server, "list_drafts", { view: "DRAFT_VIEW_FULL" });
    expect(drafts.drafts.map((item: any) => item.id)).toEqual(["a"]);
  });

  test("a change refused with an HTML page is a refusal, not an uncertain outcome", async () => {
    const send = async (status: number) =>
      await make(
        async () =>
          new Response("<html>Too many requests</html>", {
            status,
            headers: { "content-type": "text/html", "retry-after": "7" },
          }),
      )
        .callToolResult("send_message", { to: ["a@example.test"], subject: "s", body: "b" })
        .then(
          (result: any) => ({ outcome: gmailRestResultOutcome(result), result }),
          (error) => ({ outcome: error.connectorActionOutcome, result: undefined }),
        );
    const refused = await send(429);
    expect(refused.outcome).toBe("not_executed");
    expect(JSON.stringify(refused.result)).toContain("rate_limited");
    expect((await send(502)).outcome).toBe("uncertain");
    expect((await send(408)).outcome).toBe("uncertain");
    expect((await send(200)).outcome).toBe("uncertain");
  });

  test("a change answered with a JSON 408 stays uncertain", async () => {
    const server = make(async () => Response.json({ error: { code: 408 } }, { status: 408 }));
    await expect(
      server.callToolResult("send_message", { to: ["a@example.test"], subject: "s", body: "b" }),
    ).rejects.toMatchObject({ connectorActionOutcome: "uncertain" });
  });

  test("a reply in a long conversation references its first and newest messages", async () => {
    const replyTo = async (count: number) => {
      const ids = Array.from({ length: count }, (_, n) => `<${n}.${"x".repeat(60)}@example.test>`);
      let sent = "";
      const server = make(async (input, init) => {
        if (new URL(input.toString()).pathname.includes("/messages/"))
          return Response.json({
            id: "last",
            threadId: "t",
            payload: {
              headers: [
                { name: "Message-ID", value: ids.at(-1) },
                { name: "References", value: ids.slice(0, -1).join(" ") },
              ],
            },
          });
        sent = Buffer.from(JSON.parse(String(init?.body)).message.raw, "base64url").toString();
        return Response.json({ id: "d", message: { id: "m" } });
      });
      await value(server, "create_draft", { replyToMessageId: "last", body: "ok" });
      expect(Math.max(...sent.split("\r\n").map((line) => line.length))).toBeLessThanOrEqual(998);
      return { ids, references: (await PostalMime.parse(sent)).references!.split(/\s+/) };
    };
    const thread = await replyTo(30);
    expect(thread.references).toEqual(thread.ids);
    const huge = await replyTo(150);
    expect(huge.references).toEqual([huge.ids[0]!, ...huge.ids.slice(-99)]);
  });

  for (const inline of [false, true])
    test(`exact binary download ${inline ? "inline" : "external"} keeps bytes private and checks authority`, async () => {
      const bytes = Buffer.from([0, 255, 128, 10]);
      const attachmentId = `synthetic-opaque-${"a_".repeat(200)}`;
      let captured: Uint8Array | undefined;
      const server = make(
        async (input) => {
          const url = new URL(input.toString());
          if (url.pathname.includes("/attachments/")) {
            expect(decodeURIComponent(url.pathname.split("/attachments/")[1]!)).toBe(attachmentId);
            return Response.json({ data: b64(bytes), size: bytes.length });
          }
          return Response.json({
            id: "message-test",
            payload: {
              parts: [
                {
                  partId: "1",
                  filename: "../../unsafe.bin",
                  mimeType: "application/octet-stream",
                  body: {
                    size: bytes.length,
                    ...(inline ? { data: b64(bytes) } : { attachmentId }),
                  },
                },
              ],
            },
          });
        },
        {
          materializeGmailFile: async (request) => {
            expect(await request.authorizeProviderRequest()).toBe(true);
            expect(request.fileName).not.toContain("/");
            captured = request.bytes;
            return { sandboxPath: "safe/file.bin", contentSha256: digest(request.bytes) };
          },
        },
      );
      const receipt = await value(server, "download_attachment", {
        messageId: "message-test",
        ...(inline ? { partId: "1" } : { attachmentId }),
        ...(!inline ? { fileName: "../../unsafe.bin" } : {}),
      });
      expect(Buffer.from(captured!)).toEqual(bytes);
      expect(receipt.contentSha256).toBe(digest(bytes));
      expect(JSON.stringify(receipt)).not.toContain(b64(bytes));
      expect(JSON.stringify(receipt)).not.toContain("synthetic-token");
    });

  test("opaque attachment tokens are fetched directly while stable part IDs use current MIME metadata", async () => {
    const bytes = Buffer.from([0, 255, 128]);
    const oldId = `original-token-${"a_".repeat(200)}`;
    const paths: string[] = [];
    const names: string[] = [];
    const server = make(
      async (input) => {
        const path = new URL(input.toString()).pathname;
        paths.push(path);
        if (path.endsWith("/messages/message-test"))
          return Response.json({
            payload: {
              parts: [
                {
                  partId: "1",
                  filename: "original.bin",
                  body: { attachmentId: "new-token", size: 3 },
                },
              ],
            },
          });
        expect(path).toBe(
          `/gmail/v1/users/me/messages/message-test/attachments/${path.endsWith("new-token") ? "new-token" : encodeURIComponent(oldId)}`,
        );
        return Response.json({ size: 3, data: b64(bytes) });
      },
      {
        materializeGmailFile: async (request) => {
          expect(Buffer.from(request.bytes)).toEqual(bytes);
          names.push(request.fileName);
          return { contentSha256: digest(request.bytes) };
        },
      },
    );
    await value(server, "download_attachment", {
      messageId: "message-test",
      attachmentId: oldId,
      fileName: "original.bin",
    });
    expect(paths).toEqual([
      `/gmail/v1/users/me/messages/message-test/attachments/${encodeURIComponent(oldId)}`,
    ]);
    await value(server, "download_attachment", {
      messageId: "message-test",
      attachmentId: oldId,
      partId: "1",
    });
    expect(paths.slice(1)).toEqual([
      "/gmail/v1/users/me/messages/message-test",
      "/gmail/v1/users/me/messages/message-test/attachments/new-token",
    ]);
    expect(names).toEqual(["original.bin", "original.bin"]);

    let delivered = false;
    const malformed = make(async () => Response.json({ size: 9, data: b64(bytes) }), {
      materializeGmailFile: async () => {
        delivered = true;
        return {};
      },
    });
    const refused = await malformed.callToolResult(
      "download_attachment",
      { messageId: "message-test", attachmentId: oldId },
      { opengeniOperationId: operationId },
    );
    expect(refused.isError).toBe(true);
    expect(delivered).toBe(false);
  });

  test("original message downloads preserve all raw bytes, and missing filesystem fails explicitly", async () => {
    let captured: Uint8Array | undefined;
    const fetchImpl = async () => Response.json({ id: "raw-test", raw: b64(raw) });
    const server = make(fetchImpl, {
      materializeGmailFile: async (request) => {
        captured = request.bytes;
        return { fileName: request.fileName };
      },
    });
    const receipt = await value(server, "download_message", { messageId: "raw-test" });
    expect(receipt.fileName).toEndWith(".eml");
    expect(Buffer.from(captured!)).toEqual(raw);
    const unavailable = await make(fetchImpl).callToolResult(
      "download_message",
      { messageId: "raw-test" },
      { opengeniOperationId: operationId },
    );
    expect(unavailable.isError).toBe(true);
  });

  test("Unicode compose, Cc-only send, verified alias and CID attachments round-trip through an independent MIME parser", async () => {
    let encoded: Buffer | undefined;
    const bytes = Buffer.from([0, 255, 10]);
    const server = make(
      async (input, init) => {
        if (new URL(input.toString()).pathname.endsWith("/settings/sendAs"))
          return Response.json({
            sendAs: [{ sendAsEmail: "alias@example.test", verificationStatus: "accepted" }],
          });
        encoded = Buffer.from(JSON.parse(String(init?.body)).raw, "base64url");
        return Response.json({ id: "sent-test" });
      },
      {
        readGmailFile: async (request) => {
          expect(request.sha256).toBe(digest(bytes));
          return bytes;
        },
      },
    );
    await value(server, "send_message", {
      cc: ['"Smith, Alice" <alice@example.test>'],
      from: "Alias <alias@example.test>",
      subject: "Hello 世界",
      body: "plain",
      htmlBody: '<img src="cid:pixel">',
      attachments: [
        {
          file: { path: "pixel.bin", sha256: digest(bytes) },
          filename: "世界's (1).bin",
          inline: true,
          contentId: "pixel",
        },
      ],
    });
    const parsed = await PostalMime.parse(encoded!);
    expect(parsed.subject).toBe("Hello 世界");
    expect(parsed.cc?.[0]).toMatchObject({ name: "Smith, Alice", address: "alice@example.test" });
    expect(parsed.attachments[0]?.filename).toBe("世界's (1).bin");
    // Gmail shows a plain name beside the encoded one, so there is only one.
    expect(encoded!.toString()).not.toMatch(/filename=/u);
    expect(parsed.attachments[0]?.contentId).toBe("<pixel>");
    expect(Buffer.from(parsed.attachments[0]!.content as ArrayBuffer)).toEqual(bytes);
  });

  test("imports never send and Calendar processing defaults off", async () => {
    const calls: Array<{ url: URL; body: any; method: string }> = [];
    const server = make(async (input, init) => {
      calls.push({
        url: new URL(input.toString()),
        body: JSON.parse(String(init?.body)),
        method: init?.method ?? "GET",
      });
      return Response.json({ id: "imported" });
    });
    await value(server, "import_message", {
      raw: b64(raw),
      internalDateSource: "dateHeader",
      labelIds: ["INBOX"],
    });
    await value(server, "insert_message", { raw: b64(raw) });
    expect(calls[0]!.url.pathname).toBe("/gmail/v1/users/me/messages/import");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.searchParams.get("processForCalendar")).toBe("false");
    expect(calls[1]!.url.pathname).toBe("/gmail/v1/users/me/messages");
    expect(calls[1]!.method).toBe("POST");
    expect(calls[1]!.url.searchParams.has("processForCalendar")).toBe(false);
    expect(Buffer.from(calls[0]!.body.raw, "base64url")).toEqual(raw);
    expect(Buffer.from(calls[1]!.body.raw, "base64url")).toEqual(raw);
  });

  test("history preserves continuation and expired cursors require resync", async () => {
    const good = make(async (input) => {
      const url = new URL(input.toString());
      expect(url.searchParams.get("startHistoryId")).toBe("123");
      return Response.json({
        history: [{ id: "124", messagesAdded: [{ message: { id: "new-mail" } }] }],
        historyId: "125",
        nextPageToken: "next",
      });
    });
    expect(await value(good, "get_history", { startHistoryId: "123" })).toMatchObject({
      historyId: "125",
      nextPageToken: "next",
    });
    const expired = make(async () =>
      Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 }),
    );
    expect(await value(expired, "get_history", { startHistoryId: "123" })).toEqual({
      resyncRequired: true,
      reason: "history_cursor_expired",
    });
  });

  test("watch destination is operator-owned and settings cover every readable resource", async () => {
    const calls: URL[] = [],
      bodies: any[] = [];
    const server = make(
      async (input, init) => {
        calls.push(new URL(input.toString()));
        bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        return Response.json({ historyId: "100", expiration: "999" });
      },
      { watchTopicName: "projects/example-project/topics/gmail-test" },
    );
    await value(server, "watch_mailbox", { labelIds: ["INBOX"], labelFilterBehavior: "include" });
    expect(bodies[0].topicName).toBe("projects/example-project/topics/gmail-test");
    await value(server, "stop_watch");
    expect(
      (await make(async () => Response.json({})).callToolResult("watch_mailbox", {})).isError,
    ).toBe(true);
    for (const resource of ["autoForwarding", "imap", "language", "pop", "vacation"])
      await value(server, "get_settings", { resource });
    for (const resource of [
      "sendAs",
      "filters",
      "forwardingAddresses",
      "smimeInfo",
      "cseIdentities",
      "cseKeypairs",
    ]) {
      await value(server, "list_settings", { resource, sendAsEmail: "owner@example.test" });
      await value(server, "get_settings", {
        resource,
        id: "opaque-id",
        sendAsEmail: "owner@example.test",
      });
    }
    expect(calls.some((url) => url.pathname.endsWith("/settings/cse/identities/opaque-id"))).toBe(
      true,
    );
    expect(
      calls.some((url) =>
        url.pathname.endsWith("/settings/sendAs/owner%40example.test/smimeInfo/opaque-id"),
      ),
    ).toBe(true);
  });

  test("all new mutation transports remain non-replayed, including unreadable success", async () => {
    for (const response of [
      () => Response.json({ error: {} }, { status: 401 }),
      () => new Response("broken JSON", { status: 200 }),
      () => {
        throw new Error("unknown");
      },
    ]) {
      let count = 0;
      const server = make(async () => {
        count++;
        return response();
      });
      await expect(server.callToolResult("create_label", { name: "Test" })).rejects.toMatchObject({
        code: 40_102,
        connectorActionOutcome: "uncertain",
      });
      expect(count).toBe(1);
    }
  });

  test("invalid inputs reject before side effects, cancellation and account changes deny reads", async () => {
    let count = 0;
    const server = make(async () => {
      count++;
      return Response.json({});
    });
    for (const [name, args] of [
      ["modify_message", { messageId: "a", addLabelIds: ["TRASH"], removeLabelIds: ["TRASH"] }],
      ["delete_label", { labelId: "INBOX" }],
      ["get_settings", { resource: "../../other" }],
      ["list_settings", { resource: "delegates" }],
      ["create_draft", { to: ["bad\r\nBcc: other@example.test"] }],
      ["search_messages", { pageSize: 51 }],
    ] as const)
      expect((await server.callToolResult(name, args)).isError).toBe(true);
    expect(count).toBe(0);
    expect(
      (await server.callToolResult("get_profile", {}, null, { signal: AbortSignal.abort() }))
        .isError,
    ).toBe(true);
    expect(count).toBe(0);
    let connection = "a";
    const changing = make(async () => Response.json({}), {
      resolveCredential: async () => ({ status: "ok", headers: {}, connectionId: connection }),
    });
    await value(changing, "get_profile");
    connection = "b";
    expect((await changing.callToolResult("get_profile", {})).isError).toBe(true);
  });

  test("catalog scopes and recommended approval defaults cover every mutation", async () => {
    const catalog = await Bun.file(
      new URL("../../../data/catalog/curated.json", import.meta.url),
    ).json();
    const gmail = catalog.entries.find(
      (item: any) => item.mcpUrl === "https://gmailmcp.googleapis.com/mcp/v1",
    );
    expect(gmail.allowedTools.slice().sort()).toEqual(
      GMAIL_REST_MCP_TOOLS.map((tool) => tool.name).sort(),
    );
    expect(gmail.requireApproval.slice().sort()).toEqual(
      GMAIL_REST_MCP_TOOLS.filter((tool) => gmailRestToolIsMutation(tool.name))
        .map((tool) => tool.name)
        .sort(),
    );
    // A first connection asks only to read; the rest is asked for in the chat
    // when a tool needs it, and every such scope has plain-language copy.
    expect(gmail.scopesHint).toEqual(["https://www.googleapis.com/auth/gmail.readonly"]);
    const labelled = Object.keys(gmail.presentation.scopeLabels).sort();
    expect(labelled).toEqual([
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.readonly",
    ]);
    for (const tool of GMAIL_REST_MCP_TOOLS)
      expect(labelled).toContain(gmailToolRequiredScope(tool.name));
  });

  test("original message bytes exceed the old JSON limit without entering model output", async () => {
    const bytes = Buffer.alloc(9 * 1024 * 1024, 0xa5);
    let delivered = false;
    const server = make(async () => Response.json({ id: "large-test", raw: b64(bytes) }), {
      materializeGmailFile: async (request) => {
        delivered = true;
        expect(request.bytes).toEqual(bytes);
        return { attachments: [{ byteSize: bytes.length, contentSha256: digest(bytes) }] };
      },
    });
    const result = await value(server, "download_message", { messageId: "large-test" });
    expect(delivered).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(1000);
  });

  test("empty Gmail success responses and long Unicode subjects remain valid", async () => {
    let mime: Buffer | undefined;
    const server = make(async (_input, init) => {
      if (init?.method === "DELETE" || !init?.body) return new Response(null);
      const body = JSON.parse(String(init.body));
      if (body.message) mime = Buffer.from(body.message.raw, "base64url");
      return Response.json({ id: "draft-test" });
    });
    await value(server, "delete_draft", { draftId: "draft-test" });
    await value(server, "stop_watch");
    const subject = "Melding 📬 café ".repeat(30);
    await value(server, "create_draft", { to: ["owner@example.test"], subject, body: "body" });
    expect((await PostalMime.parse(mime!)).subject).toBe(subject);
    expect(
      mime!
        .toString()
        .split("\r\n")
        .every((line) => line.length <= 998),
    ).toBe(true);
  });

  test("filesystem mutation uncertainty survives the MCP boundary", async () => {
    const uncertain = new RoutingMutationOutcomeUnknownError("fs.import", "unknown");
    const server = make(async () => Response.json({ raw: b64(raw) }), {
      materializeGmailFile: async () => {
        throw uncertain;
      },
    });
    await expect(
      server.callToolResult(
        "download_message",
        { messageId: "test" },
        { opengeniOperationId: operationId },
      ),
    ).rejects.toBe(uncertain);
  });

  test("full draft listings allow large inline attachment metadata", async () => {
    const data = b64(Buffer.alloc(7 * 1024 * 1024));
    const server = make(async (input) =>
      new URL(input.toString()).pathname.endsWith("/drafts")
        ? Response.json({ drafts: [{ id: "large-draft" }] })
        : Response.json({
            id: "large-draft",
            message: {
              id: "large-message",
              payload: {
                filename: "test.bin",
                mimeType: "application/octet-stream",
                body: { data, size: 7 * 1024 * 1024 },
              },
            },
          }),
    );
    expect((await value(server, "list_drafts")).drafts[0].attachments[0].size).toBe(
      7 * 1024 * 1024,
    );
  });

  test("gateway preserves both refused and uncertain Gmail write outcomes", async () => {
    const refused = await make(async () => Response.json({})).callToolResult("delete_label", {
      labelId: "INBOX",
    });
    expect(gmailRestResultOutcome(refused)).toBe("not_executed");
    const server = make(async () => {
      throw new Error("lost response");
    });
    const gateway = new PrefixedMcpServer(server, "gmail-test", undefined, true);
    const result = await gateway.executeCatalogTool("create_label", { name: "Test" });
    expect(gmailRestResultOutcome(result)).toBe("uncertain");
    await expect(
      runRecoverableMcpOperation(
        {
          operationId,
          serverId: "gmail-test",
          originalTool: "create_label",
          observerTool: "get_label",
          destinationDigest: "synthetic",
          argumentDigest: "synthetic",
        },
        {
          capture: async () => "created",
          settleOriginal: async () => {
            throw new Error("must not settle complete");
          },
        },
        async () => await gateway.executeCatalogTool("create_label", { name: "Test" }),
      ),
    ).rejects.toMatchObject({ code: 40_102, connectorActionOutcome: "uncertain" });
  });

  test("attempt gateway settles Gmail semantic refusal and transport uncertainty truthfully", async () => {
    for (const scenario of [
      "refused",
      "uncertain",
      "read_failed",
      "file_failed",
      "result_failed",
    ]) {
      const uncertain = scenario === "uncertain" || scenario === "result_failed";
      const outcomes: string[] = [];
      const providerMethods: string[] = [];
      let fileReads = 0;
      const prepared = await prepareAgentTools(
        testSettings({
          mcpServers: [
            {
              id: "gmail",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              allowedTools: ["create_label", "delete_label", "create_draft"],
              connectionRef: {
                providerDomain: "gmailmcp.googleapis.com",
                kind: "oauth2",
                subjectScope: "subject",
              },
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
          credentialSubjectId: "test-owner",
          resolveCredential: async () => ({
            status: "ok",
            headers: {},
            connectionId: "test-connection",
          }),
          mcpFetchImpl: async (_input, init) => {
            providerMethods.push(init?.method ?? "GET");
            if (scenario === "result_failed") return Response.json(null);
            throw new Error("synthetic lost response");
          },
          readGmailFile: async () => {
            fileReads++;
            throw new Error("synthetic filesystem unavailable");
          },
          connectorActionPolicy: {
            prepare: async () => ({ managed: true, decision: "allow" }),
            begin: async () => ({ allowed: true, managed: true, requestId: operationId }),
            complete: async (input) => {
              outcomes.push(input.outcome);
            },
          },
        },
      );
      try {
        const call = prepared.attemptToolEnvironment!.call({
          operationId,
          catalogDigest: prepared.attemptToolCatalog!.digest,
          identity: {
            serverId: "gmail",
            toolName: ["read_failed", "file_failed", "result_failed"].includes(scenario)
              ? "create_draft"
              : uncertain
                ? "create_label"
                : "delete_label",
          },
          arguments:
            scenario === "file_failed"
              ? {
                  to: ["owner@example.test"],
                  attachments: [{ file: { path: "test.bin", sha256: "0".repeat(64) } }],
                }
              : scenario === "read_failed"
                ? { to: ["owner@example.test"], replyToMessageId: "test-message" }
                : scenario === "result_failed"
                  ? { to: ["owner@example.test"] }
                  : uncertain
                    ? { name: "Test" }
                    : { labelId: "INBOX" },
          caller: { kind: "codemode", subjectId: "test-owner" },
        });
        // The caller receives the bridge's own error result, never a generic
        // replacement; only the connector ledger records the outcome.
        const result = (await call) as {
          isError?: boolean;
          content?: Array<{ text?: string }>;
          structuredContent?: {
            error?: { connectorActionOutcome?: string; outcomeUnknown?: boolean };
          };
        };
        expect(result.isError).toBe(true);
        expect(result.content?.[0]?.text).not.toContain("Connector action");
        if (uncertain) {
          expect(result.structuredContent?.error?.outcomeUnknown).toBe(true);
          expect(result.content?.[0]?.text).toContain("uncertain");
        } else {
          expect(result.structuredContent?.error?.connectorActionOutcome).toBe("not_executed");
        }
        expect(outcomes).toEqual([uncertain ? "uncertain" : "not_executed"]);
        expect(providerMethods).toEqual(
          uncertain ? ["POST"] : scenario === "read_failed" ? ["GET"] : [],
        );
        expect(fileReads).toBe(scenario === "file_failed" ? 1 : 0);
      } finally {
        await prepared.close();
      }
    }
  });
});

describe("Gmail review snapshots", () => {
  test("reads each distinct saved ID once, never a new search or a mutation", async () => {
    const seen: string[] = [];
    const server = make(async (input, init) => {
      const url = new URL(input.toString());
      expect(init?.method ?? "GET").toBe("GET");
      expect(url.searchParams.get("format")).toBe("metadata");
      expect(url.searchParams.getAll("metadataHeaders")).toEqual(["Subject", "From"]);
      const id = url.pathname.split("/").at(-1)!;
      seen.push(id);
      return Response.json({
        id,
        payload: {
          headers: [
            { name: "Subject", value: `Example ${id}` },
            { name: "From", value: "sender@example.test" },
          ],
        },
      });
    });
    const result = await server.reviewContext("batch_modify_messages", {
      messageIds: ["one", "one", "two", "three", "four"],
    });
    expect(seen).toEqual(["one", "two", "three", "four"]);
    expect(result.samples?.map((sample) => sample.id)).toEqual(["one", "two", "three"]);
    expect(result.samples?.every((sample) => sample.provenance === "provider_metadata")).toBe(true);
    expect(result.selectionLabels).toEqual(
      seen.map((id) => ({
        id,
        title: `Example ${id}`,
        subtitle: "sender@example.test",
        provenance: "provider_metadata",
      })),
    );
  });
  test("labels beyond the card samples are best effort and stop at the first failure", async () => {
    let requests = 0;
    const server = make(async (input) => {
      requests += 1;
      const id = new URL(input.toString()).pathname.split("/").at(-1)!;
      if (id === "m-10")
        return Response.json({ error: { message: "Rate limited" } }, { status: 429 });
      return Response.json({ id, payload: { headers: [{ name: "Subject", value: id }] } });
    });
    const messageIds = Array.from({ length: 200 }, (_, index) => `m-${index}`);
    const result = await server.reviewContext("batch_modify_messages", { messageIds });
    expect(result.samples?.map((sample) => sample.id)).toEqual(["m-0", "m-1", "m-2"]);
    const labelled = result.selectionLabels?.map((label) => label.id) ?? [];
    expect(labelled.slice(0, 10)).toEqual(messageIds.slice(0, 10));
    expect(labelled).not.toContain("m-10");
    expect(requests).toBeLessThan(40);
  });
  test("an email that can't be read says so; wrong provider identities and access refusals fail closed", async () => {
    const missing = make(async () =>
      Response.json({ error: { message: "Missing" } }, { status: 404 }),
    );
    const unread = (id: string, title = "Couldn't read this email") => ({
      samples: [{ id, title, subtitle: "Its ID is in Details.", provenance: "provider_metadata" }],
      unreadSamples: [id],
    });
    expect(await missing.reviewContext("trash_message", { messageId: "gone" })).toEqual(
      unread("gone"),
    );
    // A malformed id, rate limit or outage never stops the question.
    for (const status of [400, 429, 503]) {
      const unreadable = make(async () =>
        Response.json({ error: { message: "Unavailable" } }, { status }),
      );
      expect(await unreadable.reviewContext("modify_message", { messageId: "..." })).toEqual(
        unread("..."),
      );
    }
    const wrong = make(async () => Response.json({ id: "different" }));
    await expect(wrong.reviewContext("trash_message", { messageId: "one" })).rejects.toThrow(
      "did not match",
    );
    const denied = make(async () =>
      Response.json({ error: { message: "Denied" } }, { status: 403 }),
    );
    await expect(denied.reviewContext("trash_message", { messageId: "one" })).rejects.toThrow();
    // Refusals still refuse when their body is not JSON.
    for (const status of [401, 403]) {
      const htmlRefusal = make(
        async () =>
          new Response("<html>refused</html>", {
            status,
            headers: { "content-type": "text/html" },
          }),
      );
      await expect(
        htmlRefusal.reviewContext("trash_message", { messageId: "one" }),
      ).rejects.toThrow();
    }
  });
  test("a conversation, a draft and a label are named, never only by id", async () => {
    const reads: string[] = [];
    const draft = Buffer.from("To: kari@example.test\r\nSubject: Old offer\r\n\r\nHello Kari.");
    const server = make(async (input, init) => {
      const url = new URL(input.toString());
      expect(init?.method ?? "GET").toBe("GET");
      const path = url.pathname.split("/users/me/")[1]!;
      reads.push(path);
      if (path === "labels")
        return Response.json({ labels: [{ id: "Label_7", name: "Invoices" }, { id: "INBOX" }] });
      if (path === "drafts/r-1")
        return Response.json({
          id: "r-1",
          message: { id: "m-9", raw: draft.toString("base64url") },
        });
      if (path === "threads/t-1")
        return Response.json({
          id: "t-1",
          messages: [
            {
              id: "m-1",
              payload: {
                headers: [
                  { name: "Subject", value: "Roof offer" },
                  { name: "From", value: "kari@example.test" },
                ],
              },
            },
            { id: "m-2", payload: { headers: [{ name: "Subject", value: "Re: Roof offer" }] } },
          ],
        });
      return Response.json({ error: { message: "Missing" } }, { status: 404 });
    });
    const conversation = {
      id: "t-1",
      title: "Roof offer",
      subtitle: "kari@example.test",
      provenance: "provider_metadata",
    };
    expect(await server.reviewContext("trash_thread", { threadId: "t-1" })).toEqual({
      samples: [conversation],
      selectionLabels: [conversation],
    });
    // Gmail's own labels name themselves, so nothing more is read.
    expect(reads).toEqual(["threads/t-1"]);
    expect(
      await server.reviewContext("label_thread", { threadId: "t-1", labelIds: ["Label_7"] }),
    ).toMatchObject({ samples: [conversation], labelNames: { Label_7: "Invoices" } });
    expect(await server.reviewContext("delete_label", { labelId: "Label_7" })).toEqual({
      labelNames: { Label_7: "Invoices" },
    });
    expect((await server.reviewContext("delete_draft", { draftId: "r-1" })).email).toMatchObject({
      to: "kari@example.test",
      subject: "Old offer",
      textBody: expect.stringContaining("Hello Kari."),
    });
    // What can't be found never stops the question.
    expect(await server.reviewContext("delete_draft", { draftId: "gone" })).toEqual({});
    expect(await server.reviewContext("trash_thread", { threadId: "gone" })).toEqual({
      samples: [
        {
          id: "gone",
          title: "Couldn't read this conversation",
          subtitle: "Its ID is in Details.",
          provenance: "provider_metadata",
        },
      ],
      unreadSamples: ["gone"],
    });
  });
  test("each email shows its sender's address and when it came; its own text can't fake either", async () => {
    const read = async (from: string, subject = "Roof offer", internalDate?: string) =>
      await make(async () =>
        Response.json({
          id: "m-1",
          ...(internalDate ? { internalDate } : {}),
          payload: {
            headers: [
              { name: "Subject", value: subject },
              { name: "From", value: from },
            ],
          },
        }),
      ).reviewContext("trash_message", { messageId: "m-1" });
    const arrived = String(Date.parse("2026-12-28T09:12:00Z"));
    const when = "Mon 28 Dec 2026, 09:12 (UTC)";
    expect(await read("Kari <kari@example.test>", undefined, arrived)).toEqual({
      samples: [
        {
          id: "m-1",
          title: "Roof offer",
          subtitle: `Kari <kari@example.test> · ${when}`,
          provenance: "provider_metadata",
        },
      ],
      times: [{ text: when, start: "2026-12-28T09:12:00.000Z" }],
      selectionLabels: [
        {
          id: "m-1",
          title: "Roof offer",
          subtitle: "Kari <kari@example.test>",
          at: "2026-12-28T09:12:00.000Z",
          provenance: "provider_metadata",
        },
      ],
    });
    const encoded = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
    const sender = async (from: string) => (await read(from)).samples?.[0]?.subtitle;
    expect(await sender(`${encoded("Bjørn Æs")} <b@example.test>`)).toBe(
      "Bjørn Æs <b@example.test>",
    );
    // A name decoded into an address is still only the name.
    expect(
      await sender(`${encoded("boss@example.test <boss@example.test>,")} <evil@other.test>`),
    ).toBe('"boss@example.test <boss@example.test>," <evil@other.test>');
    expect(await sender(`"${"x".repeat(900)}" <a@example.test>`)).toMatch(
      /^x+… <a@example\.test>$/u,
    );
    // Several senders are all shown, by address: none hides behind the first.
    expect(await sender("Boss <boss@example.test>, Eve <evil@other.test>")).toBe(
      "boss@example.test, evil@other.test",
    );
    expect(await sender("Kari <kari@example.test>, kari@example.test")).toBe(
      "Kari <kari@example.test>",
    );
    const crowd = Array.from({ length: 40 }, (_, index) => `person${index}@example.test`);
    const listed = await sender(crowd.join(", "));
    expect(listed).toMatch(/^person0@example\.test, person1@.+ and \d+ more$/u);
    expect(listed!.length).toBeLessThanOrEqual(200);
    const odd = (await read("a@example.test", encoded(`\u202EPay\nnow ${"é".repeat(900)}`)))
      .samples![0]!;
    expect(odd.title).toMatch(/^Pay now é+…$/u);
    expect(odd.title.length).toBeLessThanOrEqual(200);
    expect((await read("a@example.test", "")).samples?.[0]?.title).toBe("(No subject)");
  });
  test("send-draft facts include original recipients and body only after exact content hash matches", async () => {
    const bytes = Buffer.from(
      "From: owner@example.test\r\nTo: recipient@example.test\r\nBcc: hidden@example.test\r\nSubject: Review this draft\r\n\r\nThe exact body.",
    );
    let gets = 0;
    const server = make(async (_input, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      gets += 1;
      return Response.json({ id: "draft-1", message: { raw: b64(bytes) } });
    });
    const review = await server.reviewContext("send_draft", {
      draftId: "draft-1",
      expectedContentSha256: digest(bytes),
    });
    expect(review.email).toMatchObject({
      to: "recipient@example.test",
      bcc: "hidden@example.test",
      subject: "Review this draft",
      textBody: "The exact body.\n",
      contentSha256: digest(bytes),
    });
    await expect(
      server.reviewContext("send_draft", {
        draftId: "draft-1",
        expectedContentSha256: "0".repeat(64),
      }),
    ).rejects.toThrow();
    expect(gets).toBe(2);
  });
  test("a review names every address, also from a repeated header, and where replies go", async () => {
    const review = async (...lines: string[]) => {
      const bytes = Buffer.from([...lines, "Subject: Review this draft", "", "Hello"].join("\r\n"));
      const server = make(async () =>
        Response.json({ id: "draft-1", message: { raw: b64(bytes) } }),
      );
      return (
        await server.reviewContext("send_draft", {
          draftId: "draft-1",
          expectedContentSha256: digest(bytes),
        })
      ).email!;
    };
    expect(
      await review(
        "From: owner@example.test",
        "To: first@example.test",
        "To: second@example.test",
        "Cc: third@example.test",
        "Cc: fourth@example.test",
        "Reply-To: elsewhere@example.test",
      ),
    ).toMatchObject({
      to: "first@example.test, second@example.test",
      cc: "third@example.test, fourth@example.test",
      replyTo: "elsewhere@example.test",
    });
    expect(await review("From: owner@example.test", "To: first@example.test")).not.toHaveProperty(
      "replyTo",
    );
  });
  test("a reply's review names the message it answers from the mailbox, not from the call", async () => {
    const server = make(async (input, init) => {
      expect(init?.method ?? "GET").toBe("GET");
      expect(new URL(input.toString()).pathname).toEndWith("/messages/m-1");
      return Response.json({
        id: "m-1",
        threadId: "t-1",
        payload: {
          headers: [
            { name: "From", value: "=?utf-8?q?J=C3=B8rn?= <jorn@example.test>" },
            { name: "Subject", value: "=?utf-8?q?L=C3=B8rdag?=" },
            { name: "Message-ID", value: "<one@example.test>" },
          ],
        },
      });
    });
    const message = { to: ["jorn@example.test"], subject: "Re: Lørdag", body: "Yes" };
    const reply = await server.reviewContext("send_message", {
      ...message,
      replyToMessageId: "m-1",
    });
    expect(reply.email?.inReplyTo).toEqual({
      from: "Jørn <jorn@example.test>",
      subject: "Lørdag",
    });
    expect((await server.reviewContext("send_message", message)).email).not.toHaveProperty(
      "inReplyTo",
    );
  });
});

describe("Gmail lightweight selection and truthful results", () => {
  test("IDs-only message and thread search each issue exactly one list request with unchanged cursors", async () => {
    const requests: URL[] = [];
    const server = make(async (input) => {
      const url = new URL(input.toString());
      requests.push(url);
      expect(["messages", "threads"]).toContain(url.pathname.split("/").at(-1));
      expect(url.searchParams.get("fields")).toContain("nextPageToken");
      return Response.json({
        messages: [{ id: "one", threadId: "thread-one" }],
        threads: [{ id: "thread-one" }],
        nextPageToken: "next",
        resultSizeEstimate: 99,
      });
    });
    const messages = await value(server, "search_messages", {
      query: "label:example",
      messageFormat: "IDS_ONLY",
      pageToken: "before",
      pageSize: 50,
    });
    const threads = await value(server, "search_threads", {
      query: "label:example",
      view: "IDS_ONLY",
      pageToken: "before",
      pageSize: 50,
    });
    expect(requests).toHaveLength(2);
    expect(
      requests.every(
        (url) =>
          url.searchParams.get("q") === "label:example" &&
          url.searchParams.get("pageToken") === "before",
      ),
    ).toBe(true);
    expect(messages).toEqual({
      messages: [{ id: "one", threadId: "thread-one" }],
      nextPageToken: "next",
      resultCountEstimate: 99,
    });
    expect(threads.threads).toEqual([{ id: "thread-one" }]);
  });
  test("batch response acknowledges the exact distinct count without fabricating state verification", async () => {
    let ids: string[] = [];
    const server = make(async (_input, init) => {
      ids = JSON.parse(String(init?.body)).ids;
      return new Response(null, { status: 204 });
    });
    const result = await value(server, "batch_modify_messages", {
      messageIds: ["one", "one", "two"],
      addLabelIds: ["TRASH"],
    });
    expect(ids).toEqual(["one", "two"]);
    expect(result).toMatchObject({
      status: "acknowledged",
      submittedCount: 2,
      reconciliation: "not_checked",
    });
    expect(result.modified).toBeUndefined();
    expect(result.messageIds).toBeUndefined();
    const tooMany = await server.callToolResult("batch_modify_messages", {
      messageIds: Array.from({ length: 1001 }, (_, i) => `id-${i}`),
      addLabelIds: ["TRASH"],
    });
    expect(tooMany.isError).toBe(true);
    expect(ids).toEqual(["one", "two"]);
  });
  test("provider errors retain retry classification without private provider prose or automatic scope claims", async () => {
    for (const fixture of [
      { status: 403, reason: "domainPolicy", code: "access_denied", retryable: false },
      { status: 403, reason: "userRateLimitExceeded", code: "rate_limited", retryable: true },
      { status: 403, reason: "unrecognizedReason", code: "access_denied", retryable: false },
      { status: 429, reason: "rateLimitExceeded", code: "rate_limited", retryable: true },
      { status: 404, reason: "notFound", code: "not_found", retryable: false },
      { status: 400, reason: "invalidArgument", code: "invalid_input", retryable: false },
    ]) {
      let requests = 0;
      const server = make(async () => {
        requests++;
        return Response.json(
          { error: { message: "private-provider-canary", errors: [{ reason: fixture.reason }] } },
          { status: fixture.status, headers: { "retry-after": "12" } },
        );
      });
      const result = await server.callToolResult("get_profile", {});
      expect(result.structuredContent.error).toMatchObject({
        status: fixture.status,
        code: fixture.code,
        retryable: fixture.retryable,
        retryAfterMs: 12000,
        connectorActionOutcome: "not_executed",
      });
      expect(JSON.stringify(result)).not.toContain("private-provider-canary");
      expect(requests).toBe(1);
    }
  });
  test("metadata is effect-specific; hints never authorize replay of uncertain writes", async () => {
    const byName = new Map(GMAIL_REST_MCP_TOOLS.map((tool) => [tool.name, tool.annotations]));
    expect(byName.get("create_draft")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(byName.get("send_message")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(byName.get("batch_modify_messages")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(byName.get("get_profile")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    let requests = 0;
    const server = make(async () => {
      requests++;
      throw new Error("transport");
    });
    await expect(
      server.callToolResult("batch_modify_messages", {
        messageIds: ["one"],
        addLabelIds: ["TRASH"],
      }),
    ).rejects.toThrow("uncertain");
    expect(requests).toBe(1);
  });
});
