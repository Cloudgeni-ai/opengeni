import { describe, expect, test } from "bun:test";
import { RunContext, type MCPServer } from "@openai/agents";
import {
  MICROSOFT_OUTLOOK_MAIL_INTEGRATION_DEFINITION as mail,
  MICROSOFT_TEAMS_INTEGRATION_DEFINITION as teams,
  compileOpenApiRevision,
  createOpenApiMcpServer,
  type IntegrationDefinition,
} from "@opengeni/capabilities";
import { ToolReviewContext, toolReviewFields } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { GoogleCalendarRestMcpServer } from "../src/google-calendar-rest-mcp";
import {
  buildOpenGeniAgent,
  prepareAgentTools,
  type ConnectorActionPolicyHooks,
} from "../src/index";
import { mcpToolWireName } from "../src/mcp-model-tool-name";

// A call that carries only an id, from the approval to the provider: the card
// says whom it reaches, and an approved call runs only while that still holds.
type Provider = {
  answers: Record<string, unknown>;
  sent: string[];
  /** Set, every read reports here and is never answered. */
  stall?: () => void;
};

function fetchFrom(provider: Provider) {
  return async (input: unknown, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      provider.sent.push(`${method} ${path}`);
      return new Response(null, { status: 204 });
    }
    const answer = provider.answers[path];
    if (provider.stall) {
      provider.stall();
      return await new Promise<Response>(() => {});
    }
    return answer === undefined
      ? Response.json({ error: { code: "NotFound" } }, { status: 404 })
      : Response.json(answer);
  };
}

function graph(definition: IntegrationDefinition, path: string, operationId: string) {
  return (provider: Provider) =>
    createOpenApiMcpServer({
      revision: compileOpenApiRevision(
        {
          openapi: "3.0.4",
          info: { title: "Graph", version: "1" },
          servers: [{ url: "https://graph.microsoft.com/v1.0" }],
          paths: {
            [path]: {
              parameters: [...path.matchAll(/\{([^}]+)\}/gu)].map((match) => ({
                name: match[1],
                in: "path",
                required: true,
                schema: { type: "string" },
              })),
              post: {
                operationId,
                requestBody: { content: { "application/json": { schema: { type: "object" } } } },
                responses: { "204": { description: "Sent" } },
              },
            },
          },
        },
        { definitionId: definition.id, schemaMode: "provider_validated_json" },
      ),
      authority: { accountId: "a", workspaceId: "w", connectionRef: "c" },
      credentialResolver: {
        resolve: async () =>
          ({
            audience: { origin: "https://graph.microsoft.com", pathPrefix: "/v1.0/" },
            placements: [{ carrier: "header", name: "Authorization", value: "Bearer t" }],
          }) as never,
      },
      transport: { fetch: fetchFrom(provider) as never },
    });
}

const googleCalendar = (provider: Provider) =>
  new GoogleCalendarRestMcpServer({
    workspaceId: "w",
    subjectId: "s",
    serverId: "calendar",
    connectionRef: {
      providerDomain: "calendarmcp.googleapis.com",
      kind: "oauth2",
      subjectScope: "subject",
    },
    resolveCredential: async () => ({
      status: "ok",
      headers: { authorization: "Bearer t" },
      connectionId: "conn",
    }),
    fetchImpl: fetchFrom(provider) as never,
  });

const person = (address: string) => ({ emailAddress: { address } });
const googleEvent = "/calendar/v3/calendars/primary/events/e1";
const cases = [
  {
    name: "an Outlook draft",
    server: graph(mail, "/me/messages/{message-id}/send", "mail.send"),
    tool: "mail_send",
    args: { path: { "message-id": "m1" } },
    answers: {
      "/v1.0/me/messages/m1": { toRecipients: [person("kari@example.com")], subject: "Contract" },
      "/v1.0/me/messages/m1/attachments": { value: [] },
    },
    shows: ["To: kari@example.com", "Subject: Contract"],
    changed: {
      "/v1.0/me/messages/m1": { toRecipients: [person("rival@example.com")], subject: "Contract" },
    },
    gone: "/v1.0/me/messages/m1",
    sent: "POST /v1.0/me/messages/m1/send",
  },
  {
    name: "a Teams chat message",
    server: graph(teams, "/chats/{chat-id}/messages", "chat.send"),
    tool: "chat_send",
    args: { path: { "chat-id": "c1" }, body: { body: { content: "Hi" } } },
    answers: {
      "/v1.0/chats/c1": { chatType: "group", members: [{ userId: "1", displayName: "Ann" }] },
    },
    shows: ["Chat: Group chat", "Members: Ann"],
    changed: {
      "/v1.0/chats/c1": {
        chatType: "group",
        members: [
          { userId: "1", displayName: "Ann" },
          { userId: "2", displayName: "Eve" },
        ],
      },
    },
    gone: "/v1.0/chats/c1",
    sent: "POST /v1.0/chats/c1/messages",
  },
  {
    name: "a Google Calendar deletion",
    server: googleCalendar,
    tool: "delete_event",
    args: { eventId: "e1" },
    answers: {
      "/calendar/v3/users/me/calendarList/primary": { timeZone: "Europe/Oslo" },
      [googleEvent]: { id: "e1", summary: "Budget", attendees: [{ email: "ann@example.com" }] },
    },
    shows: ["Event: Budget", "Guests: ann@example.com"],
    changed: {
      [googleEvent]: { id: "e1", summary: "Budget", attendees: [{ email: "ceo@example.com" }] },
    },
    gone: googleEvent,
    sent: `DELETE ${googleEvent}`,
  },
];

describe.each(cases)("$name", (scenario) => {
  const serverId = "calls";
  /** Asks for the approval, then runs the approved call after `between`. */
  async function approve(
    between: (provider: Provider, saved: ToolReviewContext) => unknown,
    signal?: AbortSignal,
  ) {
    const provider: Provider = { answers: { ...scenario.answers }, sent: [] };
    const callId = "approved-call";
    let saved: ToolReviewContext | undefined;
    const outcomes: string[] = [];
    const hooks: ConnectorActionPolicyHooks = {
      preview: async () => ({ managed: true, decision: "ask" }),
      prepare: async (call) => {
        saved ??= ToolReviewContext.parse(call.reviewContext);
        return { managed: true, decision: "ask" };
      },
      begin: async () => ({
        allowed: true,
        managed: true,
        requestId: "request",
        ...(saved ? { reviewed: saved } : {}),
      }),
      complete: async ({ outcome }) => {
        outcomes.push(outcome);
      },
    };
    const settings = testSettings({
      sandboxBackend: "none",
      mcpServers: [
        {
          id: serverId,
          name: "Calls",
          url: "https://host-local.invalid/mcp",
          cacheToolsList: false,
          requireApproval: [scenario.tool],
        },
      ],
    });
    const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: serverId }], {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionId: "33333333-3333-4333-8333-333333333333",
      turnId: "44444444-4444-4444-8444-444444444444",
      attemptId: "55555555-5555-4555-8555-555555555555",
      executionGeneration: 1,
      connectorActionPolicy: hooks,
      localMcpServers: [
        {
          id: serverId,
          server: scenario.server(provider) as MCPServer,
          resolvedConnectionId: "host-attempt:1",
        },
      ],
    });
    try {
      const agent = buildOpenGeniAgent(settings, [], {
        mcpServers: prepared.mcpServers,
        resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
        connectorActionPolicy: hooks,
        approvedToolCallId: callId,
      });
      const tool = (await agent.getMcpTools(new RunContext())).find(
        (candidate) => candidate.name === mcpToolWireName(serverId, scenario.tool),
      );
      if (tool?.type !== "function") throw new Error(`${scenario.tool} is missing`);
      expect(await tool.needsApproval(new RunContext(), scenario.args, callId)).toBe(true);
      expect(provider.sent).toEqual([]);
      const card = toolReviewFields(scenario.args, saved, scenario.tool).fields.map(
        (field) => `${field.label}: ${field.preview}`,
      );
      between(provider, saved!);
      const result = await tool
        .invoke(new RunContext(), JSON.stringify(scenario.args), {
          toolCall: { callId },
          signal,
        } as never)
        .then(
          (value) => JSON.stringify(value),
          (error: unknown) => String(error),
        );
      return { card, sent: provider.sent, outcomes, result };
    } finally {
      await prepared.close();
    }
  }

  test("the approval shows whom it reaches, and the approved call runs once", async () => {
    const { card, sent, outcomes } = await approve(() => {});
    expect(card).toEqual(expect.arrayContaining(scenario.shows));
    expect(sent).toEqual([scenario.sent]);
    expect(outcomes).toEqual(["completed"]);
  });

  test("nothing runs when what it reaches changed after the approval", async () => {
    const { sent, outcomes, result } = await approve(({ answers }) =>
      Object.assign(answers, scenario.changed),
    );
    expect(sent).toEqual([]);
    expect(outcomes).toEqual(["not_executed"]);
    expect(result).toContain("changed after the person approved it");
  });

  test("nothing runs when it can't be read again", async () => {
    const { sent, outcomes, result } = await approve(({ answers }) => {
      delete answers[scenario.gone];
    });
    expect(sent).toEqual([]);
    expect(outcomes).toEqual(["not_executed"]);
    expect(result).toContain("could not be read again");
  });

  test("stopping while it is read again ends the call at once, and nothing runs", async () => {
    const stop = new AbortController();
    let stoppedAt = 0;
    const { sent, outcomes } = await approve((provider) => {
      provider.stall = () => {
        stoppedAt ||= Date.now();
        stop.abort();
      };
    }, stop.signal);
    expect(stoppedAt).toBeGreaterThan(0);
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(sent).toEqual([]);
    expect(outcomes).toEqual(["not_executed"]);
  }, 20_000);

  test("an approval saved without a digest runs as before", async () => {
    const { sent } = await approve(({ answers }, saved) => {
      delete saved.affected;
      Object.assign(answers, scenario.changed);
    });
    expect(sent).toEqual([scenario.sent]);
  });
});
