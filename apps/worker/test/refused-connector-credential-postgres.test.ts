import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  bootstrapWorkspace,
  createConnection,
  createDb,
  createSession,
  encryptEnvironmentValue,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { createProductionAgentRuntime, prepareAgentTools } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

// Whole turns (production worker, real PostgreSQL) of a chat whose connector
// server refuses the saved key. A connection a person added stops after a
// confirmed refusal and its owner is told once. One an embedding product set
// up has nobody to reconnect it, so every turn, request and saved row stays
// as it was before refusals could stop a connection.

const MCP_URL = "https://1.1.1.1/mcp";
const KEY = Buffer.alloc(32, 7);

type Answer = "works" | "401" | "403" | "bare 403" | "503";

async function answer(kind: Answer, input: RequestInfo | URL, init?: RequestInit) {
  if (kind === "401") return new Response(null, { status: 401 });
  if (kind === "403")
    return Response.json(
      { error: "API keys are not available for this organization" },
      { status: 403 },
    );
  if (kind === "bare 403") return new Response("Forbidden", { status: 403 });
  if (kind === "503") return new Response("unavailable", { status: 503 });
  const mcp = new McpServer({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object" } }],
  }));
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await mcp.connect(transport);
  return await transport.handleRequest(new Request(input as string, init));
}

describe("a connector key its server refuses (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("refused-connector-credential");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function connected(input: { createdBy: string | null; productWorkspace: boolean }) {
    const suffix = crypto.randomUUID();
    const person = `user:${suffix}`;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "refused-connector-credential",
      accountExternalId: suffix,
      accountName: "Team",
      workspaceExternalSource: "refused-connector-credential",
      workspaceExternalId: suffix,
      workspaceName: "Team",
      subjectId: person,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    if (!input.productWorkspace)
      await shared.admin`
        update workspaces set external_source = null, external_id = null
        where id = ${scope.workspaceId}`;
    const connection = await createConnection(client.db, {
      ...scope,
      providerDomain: "1.1.1.1",
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        KEY,
        JSON.stringify({ headers: { Authorization: "Bearer refused" } }),
      ),
      metadata: { mcpUrl: MCP_URL },
      createdBySubjectId: input.createdBy === "person" ? person : input.createdBy,
    });

    /** One chat with one message, while the server answers like this. */
    const turn = async (kind: Answer) => {
      const session = await createSession(client.db, {
        ...scope,
        initialMessage: "Say hello.",
        resources: [],
        tools: [{ kind: "mcp", id: "crm", optional: true }],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId: person },
        mcpServers: [
          {
            id: "crm",
            url: MCP_URL,
            cacheToolsList: false,
            connectionRef: {
              connectionId: connection.id,
              providerDomain: "1.1.1.1",
              kind: "api_key",
            },
            headersEncrypted: {},
          },
        ],
      });
      await initializeSessionStartAtomically(client.db, {
        ...scope,
        sessionId: session.id,
        clientEventId: `initial:${session.id}`,
        reasoningEffortFallback: "low",
        createdEventPayload: {},
      });
      const sent: string[] = [];
      const model = new ScriptedModel("hello");
      const production = createProductionAgentRuntime({ model });
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "scripted-model",
          sandboxBackend: "none",
          environmentsEncryptionKey: KEY.toString("base64"),
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        observability: createObservability(testSettings(), { component: "worker" }),
        runtime: {
          ...production,
          generateSessionTitle: undefined,
          prepareTools: async (...args: Parameters<typeof prepareAgentTools>) =>
            await prepareAgentTools(args[0], args[1], {
              ...args[2],
              mcpFetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
                if (String(url) !== MCP_URL) return new Response(null, { status: 404 });
                sent.push(new Headers(init?.headers).get("authorization") ?? "");
                return await answer(kind, url, init);
              }) as never,
            }),
        },
      });
      const quiet = { log: console.log, warn: console.warn, error: console.error };
      Object.assign(console, { log: () => {}, warn: () => {}, error: () => {} });
      let status: string | undefined;
      try {
        for (let round = 0; round < 40; round += 1) {
          const result = await activities.runAgentTurn({
            ...scope,
            sessionId: session.id,
            workflowId: `session-${session.id}`,
            workflowRunId: crypto.randomUUID(),
            attemptId: crypto.randomUUID(),
            trigger: { kind: "next" },
          });
          status =
            result.status !== "unclaimed" && result.turnId
              ? (await getSessionTurn(client.db, scope.workspaceId, result.turnId))?.status
              : status;
          if (status === "failed" || status === "completed") break;
          await Bun.sleep(250);
        }
      } finally {
        Object.assign(console, quiet);
      }
      const [row] = await shared.admin<
        { status: string; last_error: string | null; version: number }[]
      >`select status, last_error, version from connections where id = ${connection.id}`;
      const notices = (await listSessionEvents(client.db, scope.workspaceId, session.id))
        .filter((event) => event.type === "session.notification.posted")
        .map((event) => {
          const { title, body } = event.payload as { title: string; body: string };
          return { title, body };
        });
      // Everything the model was sent, without what differs between any two chats.
      const request = model.requests[0];
      const sentToModel = JSON.stringify({
        instructions: request?.systemInstructions,
        input: request?.input,
        tools: request?.tools,
      })
        .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gu, "<id>")
        .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+(?:Z| UTC)?|\b\d\d:\d\d(?::\d\d)?\b/gu, "<time>");
      return { turn: status, calledServer: sent.length > 0, row: row!, notices, sentToModel };
    };
    /** As if the first refusal had come this many minutes earlier. */
    const wait = async (minutes: number) => {
      await shared.admin`
        update connections
        set credential_refused_at = credential_refused_at - make_interval(mins => ${minutes})
        where id = ${connection.id}`;
    };
    return { turn, wait, connection, person };
  }

  const refusedAccess = "Couldn’t load its tools: the server refused access (HTTP 403).";
  const refusedRequest = "Couldn’t load its tools: the server refused the request (HTTP 401).";

  test("a person's connection stops after a confirmed refusal, and they are told once", async () => {
    const { turn, wait } = await connected({ createdBy: "person", productWorkspace: false });
    // The first refusal, and others soon after, change only the diagnostic.
    for (const minutes of [0, 9]) {
      await wait(minutes);
      expect(await turn("403")).toMatchObject({
        turn: "completed",
        calledServer: true,
        row: { status: "active", last_error: refusedAccess, version: 1 },
        notices: [],
      });
    }
    // A working connection in between starts over.
    expect(await turn("works")).toMatchObject({ row: { status: "active", last_error: null } });
    await wait(60);
    expect(await turn("401")).toMatchObject({
      row: { status: "active", last_error: refusedRequest },
      notices: [],
    });
    await wait(11);
    // Neither an outage nor a 403 that says nothing confirms it.
    expect(await turn("bare 403")).toMatchObject({ row: { status: "active" }, notices: [] });
    expect(await turn("503")).toMatchObject({ row: { status: "active" }, notices: [] });
    expect(await turn("403")).toMatchObject({ row: { status: "active" }, notices: [] });
    await wait(11);
    expect(await turn("403")).toMatchObject({
      turn: "completed",
      calledServer: true,
      row: { status: "needs_reauth", version: 2 },
      notices: [
        {
          title: expect.stringContaining("needs reconnecting"),
          body: expect.stringContaining("stopped accepting its saved key"),
        },
      ],
    });
    // From now on the server isn't called and nobody is told again.
    for (let later = 0; later < 2; later += 1)
      expect(await turn("403")).toMatchObject({
        turn: "completed",
        calledServer: false,
        row: { status: "needs_reauth", version: 2 },
        notices: [],
      });
  }, 300_000);

  test.each([
    ["one of the product's users", `external_user:${crypto.randomUUID()}`, true],
    ["the product's organization key", `api_key:${crypto.randomUUID()}`, true],
    ["the product's key, outside its own workspaces", `api_key:${crypto.randomUUID()}`, false],
    ["a person's key, in the product's workspace", "person", true],
    ["nobody on record", null, false],
  ] as const)(
    "a connection added by %s is used as before",
    async (_, createdBy, productWorkspace) => {
      const { turn, wait } = await connected({ createdBy, productWorkspace });
      const before = await turn("works");
      expect(before).toMatchObject({ turn: "completed", row: { status: "active", version: 1 } });
      const seen: Record<string, string> = {};
      for (let round = 0; round < 2; round += 1)
        for (const [kind, lastError] of [
          ["401", round === 0 ? null : refusedAccess],
          ["403", refusedAccess],
        ] as const) {
          const result = await turn(kind);
          expect(result).toMatchObject({
            turn: "completed",
            calledServer: true,
            row: { status: "active", last_error: lastError, version: 1 },
            notices: [],
          });
          // The model is sent the same request every time.
          seen[kind] ??= result.sentToModel;
          expect(result.sentToModel).toBe(seen[kind]!);
          await wait(60);
        }
      // Once the server accepts the key again, the tools are back at once.
      const after = await turn("works");
      expect(after.row).toEqual(before.row);
      expect(after.sentToModel).toBe(before.sentToModel);
    },
    300_000,
  );
});
