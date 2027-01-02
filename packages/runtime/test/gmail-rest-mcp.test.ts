import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { GMAIL_REST_MCP_BRIDGE_ADAPTER, GmailRestMcpServer } from "../src/gmail-rest-mcp";
import { PrefixedMcpServer } from "../src/mcp/prefixed-mcp-server";
import {
  GMAIL_REST_MCP_BRIDGE_DESCRIPTOR,
  GMAIL_REST_MCP_TOOLS,
  isOfficialGmailMcpConfig,
} from "../src/gmail-rest-mcp/tools";
import { OFFICIAL_GMAIL_MCP_URL } from "../src/gmail-rest-mcp/constants";
import { type GmailRestMcpServerOptions } from "../src/gmail-rest-mcp/types";
import { ToolAuthNeededPayload } from "@opengeni/contracts";

const connectionRef = {
  providerDomain: "gmailmcp.googleapis.com",
  kind: "oauth2" as const,
  subjectScope: "subject" as const,
};
const reviewedRaw = Buffer.from("To: user@example.test\r\nSubject: review\r\n\r\nbody");
const reviewedHash = createHash("sha256").update(reviewedRaw).digest("hex");

function server(input: {
  fetchImpl: typeof fetch;
  resolveCredential?: GmailRestMcpServerOptions["resolveCredential"];
  onAuthNeeded?: GmailRestMcpServerOptions["onAuthNeeded"];
  watchTopicName?: string;
}) {
  return new GmailRestMcpServer({
    workspaceId: "ws_1",
    subjectId: "subject-a",
    serverId: "gmail",
    connectionRef,
    resolveCredential:
      input.resolveCredential ??
      (async () => ({
        status: "ok" as const,
        headers: { authorization: "Bearer gmail-token" },
        connectionId: "conn_1",
      })),
    ...(input.onAuthNeeded ? { onAuthNeeded: input.onAuthNeeded } : {}),
    ...(input.watchTopicName ? { watchTopicName: input.watchTopicName } : {}),
    fetchImpl: input.fetchImpl,
  });
}

describe("Gmail REST MCP adapter", () => {
  test("offers watch_mailbox only when the deployment configures a Pub/Sub topic", async () => {
    const fetchImpl = async () => Response.json({});
    const without = (await server({ fetchImpl }).listTools()).map((tool) => tool.name);
    expect(without).not.toContain("watch_mailbox");
    expect(without).toContain("stop_watch");
    expect(without).toHaveLength(GMAIL_REST_MCP_TOOLS.length - 1);
    const withTopic = await server({
      fetchImpl,
      watchTopicName: "projects/example-project/topics/gmail-events",
    }).listTools();
    expect(withTopic.map((tool) => tool.name)).toContain("watch_mailbox");
    expect(withTopic).toHaveLength(GMAIL_REST_MCP_TOOLS.length);
  });

  test("registers through the reusable local bridge contract", () => {
    expect(
      GMAIL_REST_MCP_BRIDGE_ADAPTER.matches({
        url: OFFICIAL_GMAIL_MCP_URL,
        connectionRef,
      }),
    ).toBe(true);
    expect(server({ fetchImpl: async () => Response.json({}) }).bridge).toBe(
      GMAIL_REST_MCP_BRIDGE_DESCRIPTOR,
    );
    expect(GMAIL_REST_MCP_BRIDGE_DESCRIPTOR).toMatchObject({
      adapterId: "gmail-rest",
      authority: "connection",
      toolSurface: "static_reviewed",
      mutationReplay: "safe_reads_only",
      destinations: [{ origin: "https://gmail.googleapis.com", pathPrefix: "/gmail/v1/users/me/" }],
    });
  });

  test("exposes exactly the reviewed tool set, including the send tools the hosted preview MCP lacks", () => {
    expect(GMAIL_REST_MCP_TOOLS.map((tool) => tool.name).sort()).toEqual(
      [
        "create_draft",
        "send_message",
        "send_draft",
        "get_message",
        "get_thread",
        "label_message",
        "label_thread",
        "list_drafts",
        "list_labels",
        "search_threads",
        "unlabel_message",
        "unlabel_thread",
        "get_profile",
        "search_messages",
        "get_draft",
        "update_draft",
        "delete_draft",
        "get_label",
        "create_label",
        "update_label",
        "delete_label",
        "modify_message",
        "modify_thread",
        "batch_modify_messages",
        "trash_message",
        "restore_message",
        "trash_thread",
        "restore_thread",
        "download_attachment",
        "download_message",
        "get_history",
        "watch_mailbox",
        "stop_watch",
        "get_settings",
        "list_settings",
        "import_message",
        "insert_message",
      ].sort(),
    );
  });

  test("projects and paginates user labels through users/me without exposing the token", async () => {
    let request: Request | null = null;
    const gmail = server({
      fetchImpl: async (input, init) => {
        request = new Request(input, init);
        return Response.json({
          labels: [
            { id: "INBOX", name: "INBOX", type: "system" },
            { id: "Label_1", name: "Projects", type: "user", threadsTotal: 7 },
            { id: "Label_2", name: "Receipts", type: "user", threadsUnread: 2 },
          ],
        });
      },
    });
    const first = (await gmail.callToolResult("list_labels", { pageSize: 1 })) as {
      content: Array<{ text: string }>;
    };
    expect(request!.url).toBe("https://gmail.googleapis.com/gmail/v1/users/me/labels");
    expect(request!.headers.get("authorization")).toBe("Bearer gmail-token");
    expect(JSON.parse(first.content[0]!.text)).toEqual({
      labels: [{ labelId: "Label_1", name: "Projects", threadsTotal: 7 }],
      nextPageToken: "opengeni-rest:1",
    });
    const second = (await gmail.callToolResult("list_labels", {
      pageSize: 1,
      pageToken: "opengeni-rest:1",
    })) as { content: Array<{ text: string }> };
    expect(JSON.parse(second.content[0]!.text)).toEqual({
      labels: [{ labelId: "Label_2", name: "Receipts", threadsUnread: 2 }],
    });
    expect(JSON.stringify([first, second])).not.toContain("gmail-token");
  });

  test("connect resolves credentials without recording a provider request", async () => {
    let providerAuthorizations = 0;
    let requests = 0;
    const gmail = server({
      resolveCredential: async () => ({
        status: "ok",
        headers: { authorization: "Bearer gmail-token" },
        connectionId: "conn_1",
        authorizeProviderRequest: async () => {
          providerAuthorizations += 1;
          return true;
        },
      }),
      fetchImpl: async () => {
        requests += 1;
        return Response.json({});
      },
    });

    await gmail.connect();
    expect(providerAuthorizations).toBe(0);
    expect(requests).toBe(0);
  });

  test.each(["personal_authority_unavailable", "expired", "refresh_failed"] as const)(
    "connect publishes %s before failing without a Gmail request",
    async (reason) => {
      const events: unknown[] = [];
      let requests = 0;
      const gmail = server({
        resolveCredential: async () => ({
          status: "auth_needed",
          reason,
          providerDomain: "gmailmcp.googleapis.com",
          connectionId: "conn_1",
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          resource: OFFICIAL_GMAIL_MCP_URL,
        }),
        onAuthNeeded: (payload) => {
          events.push(payload);
        },
        fetchImpl: async () => {
          requests++;
          return Response.json({});
        },
      });
      await expect(gmail.connect()).rejects.toThrow("Authentication required for Gmail");
      expect(requests).toBe(0);
      expect(events).toEqual([
        {
          serverId: "gmail",
          providerDomain: "gmailmcp.googleapis.com",
          connectionId: "conn_1",
          reason,
          scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
          resource: OFFICIAL_GMAIL_MCP_URL,
          subjectId: "subject-a",
        },
      ]);
    },
  );

  test("preserves host provenance from a legacy credential result", async () => {
    const authNeeded: unknown[] = [];
    let requests = 0;
    const gmail = server({
      resolveCredential: async () => ({
        status: "auth_needed",
        reason: "expired",
        providerDomain: "gmailmcp.googleapis.com",
        authoritySource: "host",
        connectionId: "legacy-gmail-binding",
        authorizationUrl: "https://host.example.test/connections/gmail",
      }),
      onAuthNeeded: (payload) => authNeeded.push(payload),
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ labels: [] });
      },
    });

    const result = (await gmail.callToolResult("list_labels", {})) as { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(requests).toBe(0);
    expect(authNeeded).toEqual([
      expect.objectContaining({
        serverId: "gmail",
        toolName: "list_labels",
        reason: "expired",
        providerDomain: "gmailmcp.googleapis.com",
        connectionId: "legacy-gmail-binding",
        authoritySource: "host",
        authorizationUrl: "https://host.example.test/connections/gmail",
        subjectId: "subject-a",
      }),
    ]);
  });

  test("refreshes and retries a read once after 401", async () => {
    let resolves = 0;
    let requests = 0;
    let providerAuthorizations = 0;
    const gmail = server({
      resolveCredential: async (input) => {
        resolves += 1;
        expect(input.destinationUrl).toStartWith("https://gmail.googleapis.com/gmail/v1/users/me/");
        return {
          status: "ok",
          headers: { authorization: `Bearer token-${resolves}` },
          connectionId: "conn_1",
          authorizeProviderRequest: async () => {
            providerAuthorizations += 1;
            return true;
          },
        };
      },
      fetchImpl: async () => {
        requests += 1;
        return requests === 1
          ? Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 })
          : Response.json({ labels: [] });
      },
    });
    const result = (await gmail.callToolResult("list_labels", {})) as { isError?: boolean };
    expect(result.isError).not.toBe(true);
    expect(resolves).toBe(2);
    expect(requests).toBe(2);
    expect(providerAuthorizations).toBe(2);
  });

  test("keeps draft and search outputs compatible with the hosted MCP field shape", async () => {
    const gmail = server({
      fetchImpl: async (input) => {
        const url = new URL(input.toString());
        if (url.pathname.endsWith("/drafts")) {
          return Response.json({ drafts: [{ id: "draft-1" }], nextPageToken: "draft-next" });
        }
        if (url.pathname.endsWith("/drafts/draft-1")) {
          return Response.json({
            id: "draft-1",
            message: {
              id: "message-1",
              threadId: "thread-1",
              payload: { headers: [{ name: "Subject", value: "Draft subject" }] },
            },
          });
        }
        if (url.pathname.endsWith("/threads")) {
          return Response.json({
            threads: [{ id: "thread-1" }],
            resultSizeEstimate: 42,
          });
        }
        if (url.pathname.endsWith("/threads/thread-1")) {
          return Response.json({ id: "thread-1", messages: [] });
        }
        throw new Error(`unexpected Gmail test URL: ${url}`);
      },
    });

    const drafts = (await gmail.callToolResult("list_drafts", {})) as {
      structuredContent: Record<string, unknown>;
    };
    expect(drafts.structuredContent).toMatchObject({ nextPageToken: "draft-next" });
    expect((drafts.structuredContent.drafts as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: "draft-1",
      threadId: "thread-1",
      subject: "Draft subject",
    });
    expect(JSON.stringify(drafts.structuredContent)).not.toContain('"message"');

    const threads = (await gmail.callToolResult("search_threads", {})) as {
      structuredContent: Record<string, unknown>;
    };
    expect(threads.structuredContent).toEqual({
      threads: [{ id: "thread-1", messages: [] }],
      resultCountEstimate: "42",
    });
    expect(threads.structuredContent).not.toHaveProperty("resultSizeEstimate");
  });

  test("never replays a mutation after a provider 401", async () => {
    let resolves = 0;
    let requests = 0;
    let providerAuthorizations = 0;
    const gmail = server({
      resolveCredential: async () => {
        resolves += 1;
        return {
          status: "ok",
          headers: { authorization: "Bearer token" },
          connectionId: "conn_1",
          authorizeProviderRequest: async () => {
            providerAuthorizations += 1;
            return true;
          },
        };
      },
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 });
      },
    });
    await expect(
      gmail.callToolResult("label_message", {
        messageId: "m1",
        labelIds: ["STARRED"],
      }),
    ).rejects.toMatchObject({ code: 40_102, connectorActionOutcome: "uncertain" });
    expect(resolves).toBe(1);
    expect(requests).toBe(1);
    expect(providerAuthorizations).toBe(1);
  });

  const expiredToken = () =>
    Response.json(
      { error: { status: "UNAUTHENTICATED" } },
      {
        status: 401,
        headers: {
          "www-authenticate": 'Bearer realm="https://accounts.google.com/", error="invalid_token"',
        },
      },
    );

  test("sends a change once more after Google clearly refused its expired token", async () => {
    const refreshes: boolean[] = [];
    const sent: Array<{ token: string; body: string }> = [];
    const gmail = server({
      resolveCredential: async ({ forceRefresh }) => {
        refreshes.push(forceRefresh === true);
        return {
          status: "ok",
          headers: { authorization: forceRefresh ? "Bearer fresh" : "Bearer expired" },
          connectionId: "conn_1",
        };
      },
      fetchImpl: async (_input, init) => {
        const token = new Headers(init?.headers).get("authorization")!;
        sent.push({ token, body: String(init?.body) });
        return token === "Bearer fresh" ? Response.json({ id: "message-1" }) : expiredToken();
      },
    });
    const result = (await gmail.callToolResult("send_message", {
      to: ["user@example.com"],
      body: "x",
    })) as { isError?: boolean };
    expect(result.isError).not.toBe(true);
    expect(refreshes).toEqual([false, true]);
    expect(sent.map(({ token }) => token)).toEqual(["Bearer expired", "Bearer fresh"]);
    expect(sent[1]!.body).toBe(sent[0]!.body);
  });

  test("a change stays uncertain when renewing its sign-in does not help", async () => {
    for (const renewal of ["refused", "failed", "auth_needed", "proxy"] as const) {
      let requests = 0;
      const gmail = server({
        resolveCredential: async ({ forceRefresh }) => {
          if (forceRefresh && renewal === "failed") throw new Error("refresh failed");
          if (forceRefresh && renewal === "auth_needed")
            return {
              status: "auth_needed",
              reason: "expired",
              providerDomain: "gmailmcp.googleapis.com",
            };
          return {
            status: "ok",
            headers: { authorization: "Bearer token" },
            connectionId: "conn_1",
            ...(renewal === "proxy"
              ? {
                  proxy: {
                    kind: "nango_proxy" as const,
                    baseUrl: "https://nango.example.test",
                    integrationKey: "gmail",
                    providerConfigKey: "google-mail",
                    nangoConnectionId: "nango-connection",
                  },
                }
              : {}),
          };
        },
        fetchImpl: async () => {
          requests += 1;
          return expiredToken();
        },
      });
      await expect(
        gmail.callToolResult("send_message", { to: ["user@example.com"], body: "x" }),
      ).rejects.toMatchObject({ code: 40_102, connectorActionOutcome: "uncertain" });
      expect(requests).toBe(renewal === "refused" ? 2 : 1);
    }
  });

  test("recoverable Trash uses the ordinary governed label operation", async () => {
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        return Response.json({});
      },
    });
    const result = (await gmail.callToolResult("label_thread", {
      threadId: "t1",
      labelIds: ["TRASH"],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).not.toBe(true);
    expect(requests).toBe(1);
  });

  test("creates a draft as base64url MIME but never sends it", async () => {
    let requestBody: unknown;
    const gmail = server({
      fetchImpl: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body));
        return Response.json({ id: "draft-1", message: { id: "message-1" } });
      },
    });
    const result = (await gmail.callToolResult("create_draft", {
      to: ["user@example.com"],
      subject: "Local REST test",
      body: "Draft only",
    })) as { content: Array<{ text: string }> };
    const raw = (requestBody as { message: { raw: string } }).message.raw;
    const mime = Buffer.from(raw, "base64url").toString("utf8");
    expect(mime).toContain("To: user@example.com");
    expect(mime).toContain("Subject: Local REST test");
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      id: "draft-1",
      draftId: "draft-1",
      messageId: "message-1",
    });
  });

  test("rejects attachment MIME header injection before a provider request", async () => {
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ id: "draft-1" });
      },
    });
    const result = (await gmail.callToolResult("create_draft", {
      to: ["user@example.com"],
      attachments: [
        {
          content: Buffer.from("fixture").toString("base64"),
          filename: "safe.txt",
          mimeType: "text/plain\r\nBcc: attacker@example.com",
        },
      ],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("mimeType is invalid");
    expect(requests).toBe(0);
  });

  test("rejects malformed attachment base64 before a provider request", async () => {
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ id: "draft-1" });
      },
    });
    const result = (await gmail.callToolResult("create_draft", {
      attachments: [{ content: "not base64!", filename: "bad.txt" }],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("must be valid base64");
    expect(requests).toBe(0);
  });

  test("reports an uncertain outcome without replaying a failed draft transport", async () => {
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        throw new TypeError("fixture transport failure");
      },
    });
    await expect(
      gmail.callToolResult("create_draft", {
        to: ["user@example.com"],
        body: "Draft only",
      }),
    ).rejects.toMatchObject({ code: 40_102, connectorActionOutcome: "uncertain" });
    expect(requests).toBe(1);
  });

  test("sends a new message as base64url MIME to messages/send and requires a recipient", async () => {
    let requestUrl: string | undefined;
    let requestBody: unknown;
    const gmail = server({
      fetchImpl: async (input, init) => {
        requestUrl = typeof input === "string" ? input : input.toString();
        requestBody = JSON.parse(String(init?.body));
        return Response.json({ id: "sent-1", threadId: "thread-1" });
      },
    });
    const result = (await gmail.callToolResult("send_message", {
      to: ["user@example.com"],
      subject: "Sent via REST bridge",
      body: "This actually sends.",
    })) as { content: Array<{ text: string }> };
    expect(requestUrl).toContain("/messages/send");
    const raw = (requestBody as { raw: string }).raw;
    const mime = Buffer.from(raw, "base64url").toString("utf8");
    expect(mime).toContain("To: user@example.com");
    expect(mime).toContain("Subject: Sent via REST bridge");
    expect(JSON.parse(result.content[0]!.text)).toEqual({ id: "sent-1", threadId: "thread-1" });

    const missingRecipient = (await gmail.callToolResult("send_message", {
      body: "No recipient",
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(missingRecipient.isError).toBe(true);
    expect(missingRecipient.content[0]!.text).toContain("recipient is required");
  });

  test("sends an existing draft by id to drafts/send", async () => {
    let requestUrl: string | undefined;
    let requestBody: unknown;
    const gmail = server({
      fetchImpl: async (input, init) => {
        if (new URL(input.toString()).searchParams.get("format") === "raw")
          return Response.json({
            message: { threadId: "thread-2", raw: reviewedRaw.toString("base64url") },
          });
        requestUrl = typeof input === "string" ? input : input.toString();
        requestBody = JSON.parse(String(init?.body));
        return Response.json({ id: "sent-2", threadId: "thread-2" });
      },
    });
    const result = (await gmail.callToolResult("send_draft", {
      draftId: "draft-1",
      expectedContentSha256: reviewedHash,
    })) as { content: Array<{ text: string }> };
    expect(requestUrl).toContain("/drafts/send");
    expect(requestBody).toEqual({
      id: "draft-1",
      // Without its thread, the mailbox files a sent reply as a new conversation.
      message: { raw: reviewedRaw.toString("base64url"), threadId: "thread-2" },
    });
    expect(JSON.parse(result.content[0]!.text)).toEqual({ id: "sent-2", threadId: "thread-2" });
  });

  test("a read-only account asks in the chat for the access a tool needs before anything runs", async () => {
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    const events: unknown[] = [];
    const requests: string[] = [];
    let granted = [readonly];
    const gmail = server({
      resolveCredential: async () => ({
        status: "ok",
        headers: { authorization: "Bearer gmail-token" },
        connectionId: "conn_1",
        grantedScopes: granted,
      }),
      onAuthNeeded: (payload) => {
        events.push(payload);
      },
      fetchImpl: async (input) => {
        requests.push(new URL(input.toString()).pathname);
        return input.toString().includes("/messages/send")
          ? Response.json({ id: "sent-1", threadId: "thread-1" })
          : input.toString().includes("/messages/m-1")
            ? Response.json({
                id: "m-1",
                payload: { headers: [{ name: "Subject", value: "Lunch" }] },
              })
            : Response.json({ labels: [] });
      },
    });
    // Every tool stays listed, so the model's tool list never changes with grants.
    expect((await gmail.listTools()).map((tool) => tool.name)).toContain("send_message");
    expect((await gmail.callToolResult("list_labels", {})).isError).toBeUndefined();
    requests.length = 0;

    const send = (await gmail.callToolResult("send_message", {
      to: ["user@example.com"],
      subject: "Hello",
      body: "Hi",
    })) as { isError?: boolean; content: Array<{ text: string }>; structuredContent: unknown };
    expect(send.isError).toBe(true);
    expect(send.content[0]!.text).toBe(
      "Gmail has not been given access for this action yet. The person is asked in the chat to allow it; until they do, calling it again fails the same way.",
    );
    expect(send.structuredContent).toEqual({
      error: {
        connectorActionOutcome: "not_executed",
        outcomeUnknown: false,
        code: "authentication_required",
        retryable: false,
      },
    });
    // An "Ask first" action's review carries the access it lacks instead of
    // refusing: approving asks Google for it first, so the person makes one
    // decision and gets no separate card before it.
    const modify = "https://www.googleapis.com/auth/gmail.modify";
    const review = await gmail.reviewContext("batch_modify_messages", {
      messageIds: ["m-1"],
      removeLabelIds: ["UNREAD"],
    });
    expect(review.accessNeeded).toEqual({
      providerDomain: "gmailmcp.googleapis.com",
      connectionId: "conn_1",
      scopes: [modify],
    });
    expect(review.samples).toEqual([
      { id: "m-1", title: "Lunch", provenance: "provider_metadata" },
    ]);
    // The email being approved is still shown: its preview is built with the
    // account's read access, so content is never approved unseen.
    const sendReview = await gmail.reviewContext("send_message", {
      to: ["user@example.com"],
      subject: "Hello",
      body: "Hi",
    });
    expect(sendReview.accessNeeded).toEqual({
      providerDomain: "gmailmcp.googleapis.com",
      connectionId: "conn_1",
      scopes: ["https://www.googleapis.com/auth/gmail.compose"],
    });
    expect(sendReview.email).toMatchObject({
      to: "user@example.com",
      subject: "Hello",
      textBody: expect.stringContaining("Hi"),
    });
    expect(requests).toEqual(["/gmail/v1/users/me/messages/m-1"]);
    requests.length = 0;
    expect(events).toEqual([
      {
        serverId: "gmail",
        toolName: "send_message",
        providerDomain: "gmailmcp.googleapis.com",
        reason: "insufficient_scope",
        connectionId: "conn_1",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
        subjectId: "subject-a",
      },
    ]);

    // Once the person allows sending, the same call goes through.
    granted = [readonly, "https://www.googleapis.com/auth/gmail.compose"];
    const sent = await gmail.callToolResult("send_message", {
      to: ["user@example.com"],
      subject: "Hello",
      body: "Hi",
    });
    expect(sent.isError).toBeUndefined();
    expect(requests).toEqual(["/gmail/v1/users/me/messages/send"]);
    // Allowing the access is not an approval: the next "Ask first" call is
    // still reviewed as its own action, now with nothing left to ask Google.
    expect(
      (
        await gmail.reviewContext("send_message", {
          to: ["a@example.com"],
          subject: "S",
          body: "B",
        })
      ).accessNeeded,
    ).toBeUndefined();
  });

  test("a fixed-access (proxy) account says the action is not available for it, never a step-up", async () => {
    const events: unknown[] = [];
    const requests: string[] = [];
    const gmail = server({
      resolveCredential: async () => ({
        status: "ok",
        headers: {},
        connectionId: "conn_nango",
        grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        proxy: { kind: "nango" } as never,
      }),
      onAuthNeeded: (payload) => {
        events.push(payload);
      },
      fetchImpl: async (input) => {
        requests.push(new URL(input.toString()).pathname);
        return Response.json({});
      },
    });
    const draft = (await gmail.callToolResult("create_draft", {
      to: ["user@example.com"],
      subject: "Hello",
      body: "Hi",
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(draft.isError).toBe(true);
    expect(draft.content[0]!.text).toBe(
      "This Gmail action is not available for the connected account.",
    );
    expect(requests).toEqual([]);
    // Older clients read the legacy-safe reason (unavailable, no action);
    // newer ones the exact account reason.
    expect(events).toEqual([
      {
        serverId: "gmail",
        toolName: "create_draft",
        providerDomain: "gmailmcp.googleapis.com",
        reason: "unsupported_auth",
        accountReason: "account_scope_fixed",
        connectionId: "conn_nango",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
        subjectId: "subject-a",
      },
    ]);
    expect(ToolAuthNeededPayload.safeParse(events[0]).success).toBe(true);
    // Its access can't be added, so an approval never offers to ask for it.
    await expect(gmail.reviewContext("trash_message", { messageId: "m-1" })).rejects.toThrow(
      "This Gmail action is not available for the connected account.",
    );
  });

  test("a host-owned account's review refuses missing access instead of offering a step-up", async () => {
    const events: unknown[] = [];
    const gmail = server({
      resolveCredential: async () => ({
        status: "ok",
        headers: { authorization: "Bearer host-token" },
        connectionId: "conn_host",
        authoritySource: "host",
        grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      }),
      onAuthNeeded: (payload) => {
        events.push(payload);
      },
      fetchImpl: async () => Response.json({}),
    });
    await expect(gmail.reviewContext("trash_message", { messageId: "m-1" })).rejects.toThrow(
      "Gmail has not been given access for this action yet.",
    );
    expect(events).toMatchObject([{ toolName: "trash_message", authoritySource: "host" }]);
  });

  test("an email's review is refused, not approved unseen, when the account can't read it", async () => {
    const requests: string[] = [];
    const gmail = server({
      resolveCredential: async () => ({
        status: "ok",
        headers: { authorization: "Bearer gmail-token" },
        connectionId: "conn_1",
        grantedScopes: ["https://www.googleapis.com/auth/gmail.labels"],
      }),
      onAuthNeeded: () => {},
      fetchImpl: async (input) => {
        requests.push(new URL(input.toString()).pathname);
        return Response.json({});
      },
    });
    await expect(
      gmail.reviewContext("send_draft", { draftId: "draft-1", expectedContentSha256: "0" }),
    ).rejects.toThrow("Gmail has not been given access for this action yet.");
    expect(requests).toEqual([]);
    // Organizing mail only labels the selection with read access: without
    // it the review still offers the step-up, listing the messages by id.
    const review = await gmail.reviewContext("batch_modify_messages", {
      messageIds: ["m-1"],
      removeLabelIds: ["UNREAD"],
    });
    expect(review.accessNeeded?.scopes).toEqual(["https://www.googleapis.com/auth/gmail.modify"]);
    expect(review.samples).toBeUndefined();
    expect(requests).toEqual([]);
  });

  test("never replays send_message or send_draft after a provider 401", async () => {
    for (const [toolName, args] of [
      ["send_message", { to: ["user@example.com"], body: "x" }],
      ["send_draft", { draftId: "draft-1", expectedContentSha256: reviewedHash }],
    ] as const) {
      let requests = 0;
      const gmail = server({
        fetchImpl: async (input) => {
          if (new URL(input.toString()).searchParams.get("format") === "raw")
            return Response.json({ message: { raw: reviewedRaw.toString("base64url") } });
          requests += 1;
          return Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 });
        },
      });
      await expect(gmail.callToolResult(toolName, args)).rejects.toMatchObject({
        code: 40_102,
        connectorActionOutcome: "uncertain",
      });
      expect(requests).toBe(1);
    }
  });

  test("reports an uncertain outcome without replaying a failed send transport", async () => {
    for (const [toolName, args] of [
      ["send_message", { to: ["user@example.com"], body: "x" }],
      ["send_draft", { draftId: "draft-1", expectedContentSha256: reviewedHash }],
    ] as const) {
      let requests = 0;
      const gmail = server({
        fetchImpl: async (input) => {
          if (new URL(input.toString()).searchParams.get("format") === "raw")
            return Response.json({ message: { raw: reviewedRaw.toString("base64url") } });
          requests += 1;
          throw new TypeError("fixture transport failure");
        },
      });
      await expect(gmail.callToolResult(toolName, args)).rejects.toMatchObject({
        code: 40_102,
        connectorActionOutcome: "uncertain",
      });
      expect(requests).toBe(1);
    }
  });

  test("rejects a send_message attachment MIME header injection before a provider request", async () => {
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ id: "sent-1" });
      },
    });
    const result = (await gmail.callToolResult("send_message", {
      to: ["user@example.com"],
      attachments: [
        {
          content: Buffer.from("fixture").toString("base64"),
          filename: "safe.txt",
          mimeType: "text/plain\r\nBcc: attacker@example.com",
        },
      ],
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("mimeType is invalid");
    expect(requests).toBe(0);
  });

  test.each(["subject", "workspace"] as const)(
    "passes %s ownership unchanged to the credential resolver",
    async (subjectScope) => {
      const selected = { ...connectionRef, subjectScope };
      const resolved: unknown[] = [];
      const gmail = new GmailRestMcpServer({
        workspaceId: "ws_1",
        subjectId: "subject-a",
        serverId: "gmail",
        connectionRef: selected,
        resolveCredential: async (input) => {
          resolved.push(input.connectionRef);
          return {
            status: "ok",
            headers: { authorization: "Bearer fixture" },
            connectionId: "conn_1",
          };
        },
        fetchImpl: async () => Response.json({ labels: [] }),
      });
      await gmail.callToolResult("list_labels", {});
      expect(resolved.length).toBeGreaterThan(0);
      expect(resolved.every((ref) => JSON.stringify(ref) === JSON.stringify(selected))).toBe(true);
    },
  );

  test("retains the hosted MCP URL as the OAuth resource identity", () => {
    expect(isOfficialGmailMcpConfig(OFFICIAL_GMAIL_MCP_URL, connectionRef)).toBe(true);
    expect(
      isOfficialGmailMcpConfig(OFFICIAL_GMAIL_MCP_URL, {
        ...connectionRef,
        subjectScope: "workspace",
      }),
    ).toBe(true);
  });
});

describe("Gmail bridge grant needs", () => {
  test("knows which listed tools the account lacks access for, as last read", async () => {
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    const compose = "https://www.googleapis.com/auth/gmail.compose";
    let grantedScopes: string[] | undefined = [readonly];
    let requests = 0;
    const gmail = server({
      fetchImpl: async () => {
        requests += 1;
        return Response.json({ labels: [] });
      },
      resolveCredential: async () => ({
        status: "ok" as const,
        headers: { authorization: "Bearer gmail-token" },
        connectionId: "conn_1",
        ...(grantedScopes ? { grantedScopes } : {}),
      }),
    });
    const listed = new PrefixedMcpServer(gmail, "gmail");
    await listed.connect();
    const names = (await listed.listTools()).map((tool) => tool.name);
    const lacking = () => names.filter((name) => listed.missingToolAccess(name) === "can_allow");
    const send = names.find((name) => name.endsWith("send_message"))!;
    const draft = names.find((name) => name.endsWith("create_draft"))!;
    const search = names.find((name) => name.endsWith("search_messages"))!;
    expect(lacking()).toEqual(expect.arrayContaining([send, draft]));
    expect(lacking()).not.toContain(search);
    expect(listed.missingToolAccess("unknown")).toBeUndefined();
    expect(requests).toBe(0);
    // The person allows it; the account's next use reads that.
    grantedScopes = [readonly, compose];
    await gmail.callToolResult("list_labels", {});
    expect(lacking()).not.toContain(send);
    // A host-supplied credential that reports no grants says nothing.
    grantedScopes = undefined;
    await gmail.callToolResult("list_labels", {});
    expect(lacking()).toEqual([]);
  });

  test("names the access a tool lacks from the recorded grants, without the provider", () => {
    const need = GMAIL_REST_MCP_BRIDGE_ADAPTER.toolScopeNeed!;
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    const compose = "https://www.googleapis.com/auth/gmail.compose";
    expect(need("create_draft", [readonly])).toEqual([compose]);
    expect(need("create_draft", [readonly, compose])).toBeNull();
    expect(need("search_messages", [readonly])).toBeNull();
    expect(need("search_messages", [])).toEqual([readonly]);
  });
});
