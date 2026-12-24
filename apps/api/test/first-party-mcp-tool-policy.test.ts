import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  FIRST_PARTY_TOOL_UNLISTED_META_KEY,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  GoalSpec,
  FIRST_PARTY_MCP_TOOL_NAMES,
  FIRST_PARTY_REMOTE_MCP_TOOL_NAMES,
  Permission,
  SESSION_INSTRUCTIONS_MAX_CHARACTERS,
  SESSION_APP_ACTION_TOOL_NAME_SET,
  SESSION_TITLE_MAX_CHARACTERS,
  WORK_DISCOVERY_QUERY_MAX_CHARS,
  type AccessGrant,
  type FirstPartyMcpToolName,
} from "@opengeni/contracts";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { INTERACTION_ATTEMPT_TOOL_NAMES } from "@opengeni/runtime";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type ApiRouteDeps, TOOLS_DECISION_CARDS_REPLACE } from "@opengeni/core";
import {
  listSessionDiscoverySummaries,
  SessionCreateConnectionSelectionUnavailableError,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import * as z4 from "zod/v4";
import { createAttemptToolEnvironment, generateCodemodeDeclarations } from "@opengeni/codemode";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import type { McpServerOptions } from "../src/mcp/server-options";
import {
  grantMayListSlackBotTools,
  mcpMessageNeedsSlackBotAvailability,
  resolveSlackBotToolAvailability,
  slackBotFileContentResult,
} from "../src/mcp/slack-bot-tools";
import { WAIT_FOR_INPUT_DESCRIPTION } from "../src/mcp/goal-tools";
import { readyMadeAgentSetup } from "../src/mcp/agent-setup-tools";
import type { OpenGeniSlackBotClient } from "../src/integrations/slack-bot/client";
import { buildFilesMcpServer } from "../src/mcp/files";
import { ToolSearchIndex } from "../../../packages/runtime/src/tool-discovery-ranking";
import { LazyToolRuntime } from "../../../packages/runtime/src/lazy-tool-transport";

type SearchableTool = ConstructorParameters<typeof ToolSearchIndex>[0][number];

const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const turnId = crypto.randomUUID();
const attemptId = crypto.randomUUID();
const DEFAULT_AUTHORIZED_CONNECTOR_TOOLS = [
  "social_connections_list",
  "social_posts_recent",
  "social_daily_analysis_context",
  "social_search_live",
  "social_mentions_live",
  "social_thread_fetch",
  "x_accounts_list",
  "x_search_live",
  "x_mentions_live",
  "x_thread_fetch",
  "reddit_accounts_list",
  "reddit_search_live",
  "reddit_mentions_live",
  "reddit_thread_fetch",
  "slack_bot_list_channels",
  "slack_bot_channel_history",
  "slack_bot_thread_replies",
  "slack_bot_list_users",
  "slack_bot_list_files",
  "slack_bot_file_info",
  "slack_bot_file_content",
  "slack_bot_delete_message",
] as const satisfies readonly FirstPartyMcpToolName[];
const INTERACTION_ATTEMPT_TOOL_NAME_SET = new Set<string>(INTERACTION_ATTEMPT_TOOL_NAMES);

test("Slack file content keeps text paginated and sends image bytes as an MCP image block", () => {
  type Result = Awaited<ReturnType<OpenGeniSlackBotClient["fileContent"]>>;
  const common = {
    channel: { id: "C_MEMBER" },
    file: { id: "F_IMAGE", mimetype: "image/png" },
    receipt: { operation: "file.content.read" },
  };
  const text = slackBotFileContentResult({
    ...common,
    content: "Hello",
    contentType: "text/plain",
  } as Result);
  expect(text.content).toHaveLength(1);
  expect(text.content[0]!.type).toBe("text");
  const image = slackBotFileContentResult({
    ...common,
    image: {
      fileId: "F_IMAGE",
      filename: "thread.png",
      contentType: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    },
  } as Result);
  expect(image.content).toEqual([
    { type: "text", text: expect.stringContaining('"sizeBytes":3') },
    { type: "image", mimeType: "image/png", data: "AQID" },
  ]);
  expect(image.content[0]).not.toHaveProperty("data");
  expect(image.structuredContent).toEqual({
    kind: "image",
    fileId: "F_IMAGE",
    contentType: "image/png",
    content: null,
    sizeBytes: 3,
    nextOffset: null,
  });
  const maximum = slackBotFileContentResult({
    ...common,
    file: { ...common.file, name: "x".repeat(512), title: "y".repeat(512) },
    image: {
      fileId: "F_IMAGE",
      filename: "thread.png",
      contentType: "image/png",
      bytes: new Uint8Array(640 * 1024),
    },
  } as Result);
  expect(Buffer.byteLength(JSON.stringify(maximum))).toBeLessThan(1024 * 1024);
  const server = buildOpenGeniMcpServer(
    deps(),
    grant(["connections:read"], ["slack_bot_file_content"]),
  );
  expect(
    (server as { _registeredTools?: Record<string, { outputSchema?: unknown }> })._registeredTools
      ?.slack_bot_file_content?.outputSchema,
  ).toBeDefined();
});

/** A chat a person started in a workspace that turned decision cards on. */
const CARDS_ON = {
  parentSessionId: null,
  createdBy: { kind: "subject", subjectId: "user:ada" },
  workspaceSettings: { decisionCardsEnabled: true },
} satisfies McpServerOptions["decisionCards"];

function broadServerTools(tools: readonly FirstPartyMcpToolName[]): FirstPartyMcpToolName[] {
  return tools.filter((tool) => !INTERACTION_ATTEMPT_TOOL_NAME_SET.has(tool));
}

function deps(): ApiRouteDeps {
  return {
    // A configured Site SQL gateway, so the complete default catalog registers.
    settings: testSettings({
      sandboxSelfhostedEnabled: true,
      sitesGatewayInternalOrigin: "https://internal.sites.test",
      sitesGatewaySecret: "site-sql-gateway-secret-0123456789abcdef",
    }),
    db: {},
    bus: new MemoryEventBus(),
    workflowClient: {},
    objectStorage: null,
    githubStateSecret: "test-state-secret",
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => {
      throw new Error("document services not used");
    },
    resumeBoxById: async () => {
      throw new Error("resumeBoxById not used");
    },
  } as ApiRouteDeps;
}

function grant(
  permissions: AccessGrant["permissions"],
  firstPartyMcpTools?: FirstPartyMcpToolName[],
  depth?: { nestedAgentDepth: number; effectiveMaxNestedAgentDepth: number },
): AccessGrant {
  return {
    accountId,
    workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions,
    principalKind: "agent_attempt",
    metadata: {
      sessionId,
      turnId,
      attemptId,
      executionGeneration: 1,
      ...(firstPartyMcpTools !== undefined ? { firstPartyMcpTools } : {}),
      ...(depth ?? {}),
    },
  };
}

function registeredToolNames(server: unknown): string[] {
  return Object.keys(
    (server as { _registeredTools?: Record<string, unknown> })._registeredTools ?? {},
  )
    .filter((name) => !name.startsWith("__opengeni_empty_"))
    .sort();
}

/** The tools a chat's requests and searches show: not those another took the place of. */
function shownToolNames(server: unknown): string[] {
  const tools = (server as { _registeredTools: Record<string, { _meta?: object }> })
    ._registeredTools;
  return registeredToolNames(server).filter(
    (name) => !(FIRST_PARTY_TOOL_UNLISTED_META_KEY in (tools[name]?._meta ?? {})),
  );
}

function registeredToolInputSchema(
  server: unknown,
  name: string,
): {
  safeParse(value: unknown): { success: boolean };
} {
  const schema = (
    server as {
      _registeredTools?: Record<
        string,
        { inputSchema?: { safeParse(value: unknown): { success: boolean } } }
      >;
    }
  )._registeredTools?.[name]?.inputSchema;
  if (!schema) throw new Error(`MCP tool input schema not registered: ${name}`);
  return schema;
}

async function callRegisteredTool(
  server: unknown,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  isError?: boolean;
  structuredContent?: { error?: { code?: string; message?: string } };
}> {
  const tool = (
    server as {
      _registeredTools?: Record<
        string,
        { handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown> }
      >;
    }
  )._registeredTools?.[name];
  if (!tool) throw new Error(`MCP tool not registered: ${name}`);
  return (await tool.handler(args, {})) as {
    isError?: boolean;
    structuredContent?: { error?: { code?: string; message?: string } };
  };
}

describe("first-party MCP tool visibility policy", () => {
  test("secret tools follow the secrets selection and permissions; secret_get needs literal secrets:read (AG-1)", () => {
    const secretTools = (permissions: Permission[], selection?: FirstPartyMcpToolName[]) =>
      registeredToolNames(buildOpenGeniMcpServer(deps(), grant(permissions, selection))).filter(
        (name) => name.startsWith("secret_"),
      );
    const all: FirstPartyMcpToolName[] = [
      "secret_search",
      "secret_save",
      "secret_get",
      "secret_move",
      "secret_delete",
    ];
    expect(secretTools(["secrets:list", "secrets:write", "secrets:use"], all)).toEqual([
      "secret_delete",
      "secret_move",
      "secret_save",
      "secret_search",
    ]);
    expect(secretTools(["secrets:list", "secrets:write", "secrets:read"], all)).toEqual([
      "secret_delete",
      "secret_get",
      "secret_move",
      "secret_save",
      "secret_search",
    ]);
    expect(secretTools(["secrets:list"], all)).toEqual(["secret_search"]);
    // Credential profile tools: reading needs secrets:list, changing secrets:write.
    const profiles: FirstPartyMcpToolName[] = ["secret_profile_get", "secret_profile_set"];
    expect(secretTools(["secrets:list", "secrets:write"], profiles)).toEqual([
      "secret_profile_get",
      "secret_profile_set",
    ]);
    expect(secretTools(["secrets:list"], profiles)).toEqual(["secret_profile_get"]);
    // Capability off: the resolved selection holds no secret tools.
    expect(secretTools(["secrets:list", "secrets:write", "secrets:read"], ["session_get"])).toEqual(
      [],
    );
    // The retired Variable Set tools are never registered, even when selected.
    const retired = registeredToolNames(
      buildOpenGeniMcpServer(
        deps(),
        grant(
          ["variable-sets:list", "variable-sets:read", "variable-sets:write", "secrets:list"],
          ["variable_set_list", "environment_list", "variable_set_set_variable"],
        ),
      ),
    );
    expect(retired.filter((name) => /^(variable_set|environment)_/.test(name))).toEqual([]);
  });

  test("project tools follow existing session permissions and exact selection", () => {
    const human = (permissions: Permission[]): AccessGrant => ({
      accountId,
      workspaceId,
      subjectId: "user:projects",
      principalKind: "human_session",
      permissions,
    });
    const projects = (permissions: Permission[]) =>
      registeredToolNames(buildOpenGeniMcpServer(deps(), human(permissions))).filter(
        (n) => n.startsWith("project_") || n === "session_set_project",
      );
    expect(projects([])).toEqual([]);
    expect(projects(["sessions:read"])).toEqual(["project_get", "project_list"]);
    expect(projects(["sessions:create"])).toEqual([
      "project_create",
      "project_delete",
      "project_reorder",
      "project_update",
    ]);
    expect(projects(["sessions:control"])).toEqual(["session_set_project"]);
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(
          deps(),
          grant(["sessions:read", "sessions:create"], ["project_list"]),
        ),
      ),
    ).toEqual(["project_list"]);
    const server = buildOpenGeniMcpServer(
      deps(),
      human(["sessions:create", "sessions:read", "sessions:control"]),
    );
    expect(
      registeredToolInputSchema(server, "project_create").safeParse({ name: "  " }).success,
    ).toBe(false);
    expect(
      registeredToolInputSchema(server, "session_set_project").safeParse({
        sessionId,
        projectId: null,
      }).success,
    ).toBe(true);
    expect(
      registeredToolInputSchema(server, "session_create").safeParse({
        initialMessage: "Work",
        projectId: crypto.randomUUID(),
      }).success,
    ).toBe(true);
  });
  test("workspace artifact listing is available to humans without an agent session", () => {
    const human: AccessGrant = {
      accountId,
      workspaceId,
      subjectId: "reader",
      principalKind: "human_session",
      permissions: ["artifacts:read"],
    };
    expect(registeredToolNames(buildOpenGeniMcpServer(deps(), human))).toContain("artifacts_list");
    expect(
      registeredToolNames(buildOpenGeniMcpServer(deps(), { ...human, permissions: [] })),
    ).not.toContain("artifacts_list");
    expect(registeredToolNames(buildOpenGeniMcpServer(deps(), human))).not.toContain(
      "artifacts_create",
    );
  });

  test("session_wait needs sessions:read and also serves sessionless callers", () => {
    const scoped = grant(["sessions:read"], ["session_wait"]);
    const { sessionId: _sessionId, ...sessionlessMetadata } = scoped.metadata!;
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), {
          ...scoped,
          metadata: sessionlessMetadata,
        }),
      ),
    ).toContain("session_wait");
    expect(registeredToolNames(buildOpenGeniMcpServer(deps(), scoped))).toContain("session_wait");
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), {
          ...scoped,
          permissions: [],
        }),
      ),
    ).not.toContain("session_wait");
  });

  test("session monitoring offers explicit full mode without changing permission gates", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:read"], ["sessions_list", "session_get"]),
    );
    const getDescription = (
      server as unknown as {
        _registeredTools: Record<string, { description: string }>;
      }
    )._registeredTools["session_get"]!.description;
    expect(getDescription).toContain("last consumed event cursor");
    expect(getDescription).toContain("not this snapshot lastSequence");
    expect(getDescription).toContain("authenticated current agent session");
    for (const detail of [undefined, "compact", "full"]) {
      expect(
        registeredToolInputSchema(server, "sessions_list").safeParse({
          detail,
          includeRelatedWork: false,
        }).success,
      ).toBeTrue();
      expect(
        registeredToolInputSchema(server, "session_get").safeParse({ sessionId, detail }).success,
      ).toBeTrue();
      expect(
        registeredToolInputSchema(server, "session_get").safeParse({ detail }).success,
      ).toBeTrue();
    }
    expect(
      registeredToolInputSchema(server, "sessions_list").safeParse({ detail: "unbounded" }).success,
    ).toBeFalse();
    expect(
      registeredToolInputSchema(server, "session_get").safeParse({ sessionId, detail: "unbounded" })
        .success,
    ).toBeFalse();
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), grant([], ["sessions_list", "session_get"])),
      ),
    ).toEqual([]);
  });
  test("session_get omission requires exact agent claims, not operator metadata", async () => {
    const scoped = grant(["sessions:read"], ["session_get"]);
    for (const caller of [
      { ...scoped, principalKind: "service" as const },
      { ...scoped, principalKind: "human_session" as const },
      { ...scoped, metadata: {} },
      { ...scoped, metadata: { sessionId, firstPartyMcpTools: ["session_get"] } },
      { ...scoped, metadata: { ...scoped.metadata, executionGeneration: 0 } },
    ]) {
      await expect(
        callRegisteredTool(buildOpenGeniMcpServer(deps(), caller), "session_get", {}),
      ).rejects.toThrow("requires an explicit sessionId");
    }
  });

  test("agent discovery exposes recursive pause scope and receipt-versus-progress guidance", async () => {
    const names: FirstPartyMcpToolName[] = [
      "session_pause",
      "session_queue_message",
      "session_steer",
      "session_get",
      "session_events",
    ];
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:read", "sessions:control"], names),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "session-coordination-guidance-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      const descriptions = new Map(tools.map((tool) => [tool.name, tool.description ?? ""]));
      expect(descriptions.get("session_pause")).toContain("including descendants");
      expect(descriptions.get("session_pause")).toContain(
        "pausing an ancestor also pauses this caller",
      );
      // Stop is Pause's option for a sub-chat the agent abandons or replaces.
      expect(descriptions.get("session_pause")).toContain(
        "To abandon or replace a sub-chat instead, set stop",
      );
      expect(
        Object.keys(
          (tools.find((tool) => tool.name === "session_pause")?.inputSchema.properties ??
            {}) as Record<string, unknown>,
        ),
      ).toContain("stop");
      // Queue and Steer read like a person's two modes, each naming the other.
      // The runtime discovery test ranks these exact first sentences against a
      // realistic connected catalog, so plain "send a message to a session"
      // searches find Queue before any mail send tool.
      expect(descriptions.get("session_queue_message")).toStartWith(
        "Send a message to another session or agent: send messages to a worker you spawned, your parent or a peer session. Like a person's Queue in the chat, a session that is mid-turn gets the message only after its current turn ends, and it does not change what that session is doing now",
      );
      expect(descriptions.get("session_queue_message")).toContain(
        "To change what a session is doing now, use session_steer instead.",
      );
      expect(descriptions.get("session_steer")).toStartWith(
        "Change what another session or agent (a worker you spawned, your parent or a peer) is doing now. Like a person's Steer in the chat, it gets your instruction at its next step",
      );
      expect(descriptions.get("session_steer")).toContain(
        "To add information without changing what a session is doing now, use session_queue_message instead.",
      );
      // Messaging another agent wakes it and costs it a turn, and relayed
      // direction keeps the person's own words.
      expect(descriptions.get("session_queue_message")).toContain(
        "Message another agent only when it needs to act or answer: each message wakes it and costs it a turn, so do not send acknowledgements, thanks or unchanged status.",
      );
      const relayDirection =
        "When relaying a person's direction, quote their own words rather than restating them as a stricter or looser specification.";
      expect(descriptions.get("session_queue_message")).toContain(relayDirection);
      expect(descriptions.get("session_steer")).toContain(relayDirection);
      expect(descriptions.get("session_events")).toContain(
        "To reread a whole conversation, page through this default view with nextCursor and keep notes outside your context (for example a scratch file); do not pull view=tools, view=debug or raw events for that.",
      );
      expect(descriptions.get("session_queue_message")).toContain("Queued is not delivered");
      expect(descriptions.get("session_queue_message")).toContain(
        "follow the returned updateId with session_message_status",
      );
      expect(descriptions.get("session_queue_message")).toContain(
        "another of the target's turns finishing does not prove it got your message",
      );
      expect(
        registeredToolInputSchema(server, "session_events").safeParse({
          sessionId,
          view: "debug",
          includeTypes: ["system.update.delivered"],
          payloadMode: "full",
          after: 0,
        }).success,
      ).toBeTrue();
      expect(descriptions.get("session_queue_message")).toContain(
        "Do not send a message again while it is still queued",
      );
      expect(descriptions.get("session_get")).toContain(
        "Queued status and updatedAt are not proof of execution",
      );
      const catalog = createAttemptToolEnvironment({
        scope: { accountId, workspaceId, sessionId, turnId, attemptId, executionGeneration: 1 },
        generation: 1,
        definitions: tools.map((tool) => ({
          identity: { serverId: "opengeni", toolName: tool.name },
          modelName: `opengeni__${tool.name}`,
          description: tool.description!,
          inputSchema: tool.inputSchema,
          source: "opengeni" as const,
          approval: "none" as const,
          execute: async () => ({ content: [] }),
        })),
      }).catalog;
      const declarations = generateCodemodeDeclarations(catalog);
      expect(declarations).toContain("pausing an ancestor also pauses this caller");
      // Declarations keep each description's opening, which carries the mode.
      expect(declarations).toContain(
        "Like a person's Queue in the chat, a session that is mid-turn",
      );
      expect(declarations).toContain(
        "To change what a session is doing now, use session_steer instead.",
      );
      expect(declarations).toContain("Like a person's Steer in the chat");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("delegation tools default to reuse but honor fresh workers and result-bearing wakes", () => {
    const names: FirstPartyMcpToolName[] = [
      "session_create",
      "session_wait",
      "session_get",
      "session_queue_message",
      "wait_for_input",
    ];
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:create", "sessions:read", "sessions:control"], names),
    );
    const registered = (
      server as unknown as { _registeredTools: Record<string, { description: string }> }
    )._registeredTools;
    // Guidance only: every delegation and join tool stays registered.
    expect(registeredToolNames(server)).toEqual([...names].sort());
    const description = (name: FirstPartyMcpToolName) => registered[name]!.description;
    expect(description("session_create")).toContain(
      "Delegation has setup and coordination overhead: by default",
    );
    expect(description("session_create")).not.toContain("A worker costs minutes");
    expect(description("session_create")).toContain(
      "Explicit user requests and applicable Skill guidance for delegation, independent review, or fresh workers override that default within existing authority",
    );
    expect(description("session_queue_message")).toContain(
      "override that default within existing authority",
    );
    expect(description("session_create")).toContain(
      "queue a related follow-up to a worker you already spawned with session_queue_message",
    );
    expect(description("session_create")).toContain(
      "call wait_for_input and end the turn instead of alternating session_wait and session_get",
    );
    expect(description("session_queue_message")).toContain(
      "queue a follow-up to a worker you already spawned instead of spawning a new one",
    );
    expect(description("session_get")).toContain("An unchanged snapshot is not new evidence");
    expect(description("session_wait")).toContain(
      "an unchanged session_get snapshot between waits is not new evidence",
    );
    for (const name of ["session_create", "session_get", "session_wait"] as const) {
      expect(description(name)).toContain("payload.finalAnswer");
    }
  });

  test("wait_for_input states once, first, when not to wait, and names nothing a session may lack", () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:control"], ["wait_for_input"]));
    const registered = (
      server as unknown as { _registeredTools: Record<string, { description: string }> }
    )._registeredTools;
    const description = registered.wait_for_input!.description;
    expect(description).toBe(WAIT_FOR_INPUT_DESCRIPTION);
    // A person's answer arrives as a new message; waiting for it only costs a
    // refused or extra call.
    expect(description).toStartWith(
      "End this turn and wait out of turn. If you are only waiting for the person's answer, do not call it: reply and end your turn, and their answer arrives as a new message. Use it only while something you started is still running or for an explicit timer,",
    );
    // Text written just before the call can reach the person only as a
    // summary, so the answer goes in `reply`, shown verbatim (session
    // df030716, 2026-10-23); the runtime guard still refuses a wait without it.
    expect(description).toContain(
      "When this turn answers a person's message, put the complete answer in reply, shown exactly as written",
    );
    expect(description).toContain("On success the runtime ends the turn after this tool batch.");
    // Work outside these tools (a CI run, a deployment) wakes the session
    // only through a configured event trigger or schedule, or the deadline.
    expect(description).toContain(
      "A new message, scheduled input, the result of work you started through your tools (outside systems such as CI only through a configured event trigger or schedule), or the deadline starts the next turn.",
    );
    expect(description).toContain(
      "for a long or uncertain wait, use it in place of sleeping or polling inside the turn",
    );
    expect(description).toContain("potentially hours or days within the schema limits");
    expect(description).toContain("no short wait or status check is needed first");
    expect(description).toContain("the deadline never cancels a command");
    // Each wait sets a fresh absolute deadline from its timeout, so a re-wait
    // with the full timeout would push a timed recheck back on every question.
    expect(description).toContain("The turn's first absolute deadline persists");
    expect(description).toContain("keep the same reason and pass the time remaining");
    expect(description).toContain(
      "If less than the schema minimum remains or the deadline has passed, a turn that only answered a question and consumed no other machine input may end without a new wait",
    );
    // Such a turn still gets one deadline wake: the wait stays held.
    expect(description).toContain(
      "may end without a new wait, and the deadline still wakes you once to recheck what you were waiting for",
    );
    expect(description).toContain("say how the deadline changed");
    // Session-specific guidance (goals, children, Steer, Codemode) lives in the
    // prompt modules that render only with those features.
    for (const absent of [
      "goal",
      "child",
      "Steer",
      "Codemode",
      "session_wait",
      "session_get",
      "command_wait",
      "payload.finalAnswer",
    ]) {
      expect(description).not.toContain(absent);
    }
  });

  test("wait_for_input validates idempotencyKey as any hex UUID server-side", async () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:control"], ["wait_for_input"]));
    const schema = registeredToolInputSchema(server, "wait_for_input");
    const args = { reason: "Waiting for the build to finish.", timeoutSeconds: 60 };
    expect(schema.safeParse(args).success).toBe(true);
    expect(schema.safeParse({ ...args, idempotencyKey: crypto.randomUUID() }).success).toBe(true);
    // A key the model makes up need not carry RFC version and variant digits;
    // it only has to be unique, and it is stored as an opaque operation key.
    for (const madeUp of [
      "12345678-1234-1234-1234-123456789abc",
      "11111111-1111-1111-1111-111111111111",
      "123e4567-e89b-02d3-a456-426614174000",
    ]) {
      expect(schema.safeParse({ ...args, idempotencyKey: madeUp }).success).toBe(true);
    }
    expect(schema.safeParse({ ...args, idempotencyKey: "not-a-uuid" }).success).toBe(false);
    expect(
      schema.safeParse({ ...args, idempotencyKey: "12345678-1234-1234-1234-123456789ab" }).success,
    ).toBe(false);
    expect(schema.safeParse({ ...args, timeoutSeconds: 60.5 }).success).toBe(false);
    // The listed pattern only repeats format: uuid, so the runtime drops it
    // from the model's view (mcp-listed-tools.ts).
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wait-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "wait_for_input",
      )!;
      const properties = tool.inputSchema.properties as Record<string, Record<string, unknown>>;
      const key = properties.idempotencyKey!;
      expect(key.format).toBe("uuid");
      expect(key.pattern).toBe(
        "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$",
      );
      // The runtime guard refuses a wait without `reply` when the turn answers
      // a person's message, so the field must not invite leaving it out; when
      // to pass it is the description's job.
      expect(properties.reply!.description).toBe(
        "Your complete message to the person, shown verbatim (Markdown, tables and artifact images work); do not also write it before this call.",
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("goal pause and resume descriptions preserve evidence and human authority", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["goals:manage"], ["goal_pause", "goal_resume"]),
    );
    const registered = (
      server as unknown as { _registeredTools: Record<string, { description: string }> }
    )._registeredTools;
    expect(registered.goal_pause!.description).toContain(
      "no fixed turn or retry count is required",
    );
    expect(registered.goal_pause!.description).toContain("can justify pausing immediately");
    expect(registered.goal_pause!.description).toContain(
      "Work already in flight or a meaningful timed recheck",
    );
    expect(registered.goal_pause!.description).toContain("Tool approvals remain human-only");
    expect(registered.goal_pause!.description).toContain(
      "is not by itself a reason to pause: if you still pause after trying those alternatives, name the ones you tried",
    );
    expect(registered.goal_resume!.description).toContain(
      "A user's question alone is not a reason to resume",
    );
  });

  test("session_get tools/list and generated attempt declarations allow an omitted ID", async () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:read"], ["session_get"]));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "session-get-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find((entry) => entry.name === "session_get")!;
      expect(tool.inputSchema.required ?? []).not.toContain("sessionId");
      expect(tool.inputSchema.properties?.sessionId).toMatchObject({
        type: "string",
        format: "uuid",
      });
      const catalog = createAttemptToolEnvironment({
        scope: { accountId, workspaceId, sessionId, turnId, attemptId, executionGeneration: 1 },
        generation: 1,
        definitions: [
          {
            identity: { serverId: "opengeni", toolName: tool.name },
            modelName: "opengeni__session_get",
            description: tool.description!,
            inputSchema: tool.inputSchema,
            source: "opengeni",
            approval: "none",
            execute: async () => ({ content: [] }),
          },
        ],
      }).catalog;
      const declarations = generateCodemodeDeclarations(catalog);
      expect(declarations).toContain("readonly sessionId?: string");
      expect(declarations).toContain('readonly detail?: "compact" | "full"');
      for (const invalid of [null, "", "not-a-uuid"]) {
        expect(
          registeredToolInputSchema(server, "session_get").safeParse({ sessionId: invalid })
            .success,
        ).toBeFalse();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
  test("the signed default selection splits the complete safe default catalog across broad and local adapters", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...Permission.options], [...DEFAULT_FIRST_PARTY_MCP_TOOLS]),
      {
        workspaceMemoryEnabled: true,
        // The workspace turned decision cards on.
        decisionCards: CARDS_ON,
        // A session a person started: the app-action tools join the catalog.
        appActions: {
          access: {
            origin: "http://opengeni.test",
            dispatch: async () => new Response(null, { status: 500 }),
          },
          startedByPerson: true,
          fullAccess: false,
        },
      },
    );

    const broad = shownToolNames(server);
    // Its cards stand in for these two, which still run when they are called.
    expect(registeredToolNames(server)).toEqual(
      broadServerTools(DEFAULT_FIRST_PARTY_MCP_TOOLS).sort(),
    );
    const listed = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
      (name) => !TOOLS_DECISION_CARDS_REPLACE.has(name),
    );
    expect(broad).toEqual(broadServerTools(listed).sort());
    expect([...broad, ...INTERACTION_ATTEMPT_TOOL_NAMES].sort()).toEqual([...listed].sort());
  });

  test("a chat has cards or notifications for its person, and never neither", async () => {
    const names = async (
      decisionCards: McpServerOptions["decisionCards"],
      tools: FirstPartyMcpToolName[] = [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
    ) => {
      const server = buildOpenGeniMcpServer(deps(), grant([...Permission.options], tools), {
        workspaceMemoryEnabled: true,
        decisionCards,
      });
      const has = shownToolNames(server).filter((name) =>
        ["decision_card", "notify_user", "notification_withdraw", "inbox_tidy"].includes(name),
      );
      const { call_user: call, decision_card: card } = (
        server as unknown as { _registeredTools: Record<string, { description?: string }> }
      )._registeredTools;
      // The card's own text says the same as the list.
      if (card)
        expect(card.description).toContain(
          has.includes("notify_user")
            ? "use a card instead of notify_user"
            : "replaces notify_user",
        );
      return [has.sort(), /goes through (\w+)/.exec(call?.description ?? "")?.[1]] as const;
    };
    const cards = [["decision_card", "inbox_tidy"], "decision_card"] as const;
    const notices = [
      ["inbox_tidy", "notification_withdraw", "notify_user"],
      "notify_user",
    ] as const;
    const both = [
      ["decision_card", "inbox_tidy", "notification_withdraw", "notify_user"],
      "notify_user",
    ] as const;
    expect(await names(CARDS_ON)).toEqual(cards);
    expect(
      await names({ ...CARDS_ON, createdBy: { kind: "service", subjectId: "scheduler" } }),
    ).toEqual(cards);
    expect(await names({ ...CARDS_ON, workspaceSettings: {} })).toEqual(notices);
    expect(await names({ ...CARDS_ON, parentSessionId: sessionId })).toEqual(notices);
    expect(await names(undefined)).toEqual(notices);
    // It may work for no person: an integration can deliver its notifications.
    for (const createdBy of [
      { kind: "service", subjectId: "crm" },
      { kind: "subject", subjectId: "api_key:1" },
    ])
      expect(await names({ ...CARDS_ON, createdBy })).toEqual(both);
    // An agent whose own tool list was saved without cards keeps what it has.
    const without = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((name) => name !== "decision_card");
    expect(await names(CARDS_ON, without)).toEqual(notices);
  });

  test("a session-scoped grant without a signed selection registers no session tools", () => {
    // The hole: a session-scoped bearer minted without the firstPartyMcpTools
    // claim (the sandbox Codemode bearer has exactly this shape) used to
    // resolve to the complete deployment default catalog. An omitted claim
    // must fail closed instead of widening to every authorized default tool.
    const omitted = grant([...Permission.options]);
    expect(omitted.metadata?.["sessionId"]).toBe(sessionId);
    expect(omitted.metadata?.["firstPartyMcpTools"]).toBeUndefined();
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), omitted, { workspaceMemoryEnabled: true }),
      ),
    ).toEqual([]);
    // Exact same grant with the claim keeps its ordinary catalog, so the
    // difference is the claim alone.
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), grant([...Permission.options], ["set_session_title"])),
      ),
    ).toEqual(["set_session_title"]);
    // A grant without session scope is unaffected: workspace tools that need
    // no session still register from permissions alone.
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), {
          ...omitted,
          principalKind: "human_session",
          metadata: {},
        }),
      ),
    ).toContain("artifacts_list");
  });

  test("an explicit title-only selection does not widen to other authorized tools", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], ["set_session_title"]),
      { workspaceMemoryEnabled: true },
    );

    expect(registeredToolNames(server)).toEqual(["set_session_title"]);
  });

  test("wait_for_input requires session control but not goal management", () => {
    const waitOnly = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:control"], ["wait_for_input"]),
    );
    expect(registeredToolNames(waitOnly)).toEqual(["wait_for_input"]);

    const goalOnly = buildOpenGeniMcpServer(deps(), grant(["goals:manage"], ["wait_for_input"]));
    expect(registeredToolNames(goalOnly)).toEqual([]);
  });

  test("registers the exact-attempt work-claim mutation tools", () => {
    const selected: FirstPartyMcpToolName[] = ["work_claim_upsert", "work_claim_release"];
    const enabled = buildOpenGeniMcpServer(deps(), grant(["sessions:control"], selected));
    expect(registeredToolNames(enabled)).toEqual([...selected].sort());
  });

  test("app SQL tools are offered only where an app SQL gateway is configured", () => {
    const selected: FirstPartyMcpToolName[] = ["app_sql_inspect", "app_sql_export"];
    const configured = buildOpenGeniMcpServer(
      deps(),
      grant(["artifacts:read", "artifacts:publish"], selected),
    );
    expect(registeredToolNames(configured)).toEqual([...selected].sort());
    // A saved selection naming the former site_* names selects the same tools.
    const former = buildOpenGeniMcpServer(
      deps(),
      grant(["artifacts:read", "artifacts:publish"], ["site_sql_inspect", "site_sql_export"]),
    );
    expect(registeredToolNames(former)).toEqual([...selected].sort());

    const bare = deps();
    bare.settings = testSettings({ sandboxSelfhostedEnabled: true });
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(bare, grant(["artifacts:read", "artifacts:publish"], selected)),
      ),
    ).toEqual([]);
  });

  test("MCP discovery pre-bounds raw input and counts Unicode in shared normalization", async () => {
    const routeDeps = deps();
    const server = buildOpenGeniMcpServer(routeDeps, grant(["sessions:read"], ["sessions_list"]));

    expect(
      registeredToolInputSchema(server, "sessions_list").safeParse({ query: "😀".repeat(200) })
        .success,
    ).toBe(true);
    expect(
      registeredToolInputSchema(server, "sessions_list").safeParse({
        query: "x".repeat(WORK_DISCOVERY_QUERY_MAX_CHARS * 8 + 1),
      }).success,
    ).toBe(false);
    await expect(
      listSessionDiscoverySummaries({} as never, workspaceId, {
        limit: 1,
        query: "😀".repeat(201),
      }),
    ).rejects.toThrow("sessions_list query must be at most 200 characters");
  });

  test("an attempt without an accepted tool selection never receives connector tools", () => {
    const ordinary = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]),
    );
    const connectorSet = new Set<FirstPartyMcpToolName>(DEFAULT_AUTHORIZED_CONNECTOR_TOOLS);
    expect(
      registeredToolNames(ordinary).filter((name) =>
        connectorSet.has(name as FirstPartyMcpToolName),
      ),
    ).toEqual([]);

    const explicit = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], [...DEFAULT_AUTHORIZED_CONNECTOR_TOOLS]),
    );
    expect(registeredToolNames(explicit)).toEqual([...DEFAULT_AUTHORIZED_CONNECTOR_TOOLS].sort());
  });

  test("visibility never substitutes for authorization", () => {
    const denied = buildOpenGeniMcpServer(deps(), grant(["sessions:read"], ["session_create"]));
    expect(registeredToolNames(denied)).toEqual([]);

    const admitted = buildOpenGeniMcpServer(deps(), grant(["sessions:create"], ["session_create"]));
    expect(registeredToolNames(admitted)).toEqual(["session_create"]);
  });

  test("sandbox file publication requires both read and upload authority", () => {
    const readOnly = buildOpenGeniMcpServer(
      deps(),
      grant(["files:read"], ["sandbox_file_publish"]),
    );
    const uploadOnly = buildOpenGeniMcpServer(
      deps(),
      grant(["files:upload"], ["sandbox_file_publish"]),
    );
    const admitted = buildOpenGeniMcpServer(
      deps(),
      grant(["files:read", "files:upload"], ["sandbox_file_publish"]),
    );

    expect(registeredToolNames(readOnly)).toEqual([]);
    expect(registeredToolNames(uploadOnly)).toEqual([]);
    expect(registeredToolNames(admitted)).toEqual(["sandbox_file_publish"]);
  });

  test("trusted exhausted depth hides session_create while legacy and remaining-depth grants retain it", () => {
    const legacy = buildOpenGeniMcpServer(deps(), grant(["sessions:create"], ["session_create"]));
    const remaining = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:create"], ["session_create"], {
        nestedAgentDepth: 2,
        effectiveMaxNestedAgentDepth: 3,
      }),
    );
    const exhausted = buildOpenGeniMcpServer(
      deps(),
      grant(["sessions:create"], ["session_create"], {
        nestedAgentDepth: 3,
        effectiveMaxNestedAgentDepth: 3,
      }),
    );

    expect(registeredToolNames(legacy)).toEqual(["session_create"]);
    expect(registeredToolNames(remaining)).toEqual(["session_create"]);
    expect(registeredToolNames(exhausted)).toEqual([]);
  });

  test("model-facing session_create omits absolute depth and literal shared traps", async () => {
    let databaseTouches = 0;
    const routeDeps = deps();
    routeDeps.db = new Proxy(
      {},
      {
        get() {
          databaseTouches += 1;
          throw new Error("invalid model request reached storage");
        },
      },
    ) as ApiRouteDeps["db"];
    const server = buildOpenGeniMcpServer(
      routeDeps,
      grant(["sessions:create"], ["session_create"], {
        nestedAgentDepth: 1,
        effectiveMaxNestedAgentDepth: 3,
      }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "session-create-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (candidate) => candidate.name === "session_create",
      );
      expect(tool?.description).toContain(
        "Normally omit tools, mcpServers, and firstPartyMcpTools",
      );
      expect(tool?.description).toContain("capabilities: { from: 'all', subagents: false }");
      expect(tool?.description).toContain("cannot start, message, or follow other sessions");
      expect(tool?.description).toContain("Explicit tool arrays replace the inherited selection");
      expect(tool?.description).toContain("Do not use a child-local depth override");
      expect(tool?.description).toContain("concise semantic title");
      const serialized = JSON.stringify(tool?.inputSchema);
      expect(serialized).not.toContain("maxNestedAgentDepth");
      expect(serialized).not.toContain('"const":"shared"');
      expect(serialized).not.toContain('"enum":["shared"');
      expect(serialized).toContain("machineTarget");
      expect(serialized).toContain("targetSandboxId");
      expect(serialized).toContain("workingDir");
      expect(serialized).toContain('"required":["targetSandboxId"]');
      expect(tool?.inputSchema).toMatchObject({
        properties: {
          instructions: { maxLength: SESSION_INSTRUCTIONS_MAX_CHARACTERS },
          title: { maxLength: SESSION_TITLE_MAX_CHARACTERS },
        },
      });
      for (const arguments_ of [
        { initialMessage: "bad cwd", workingDir: "/tmp" },
        {
          initialMessage: "bad shared rig",
          rigId: crypto.randomUUID(),
          sandbox: "shared",
        },
        { initialMessage: "bad depth", maxNestedAgentDepth: 0 },
      ]) {
        const result = await client.callTool({ name: "session_create", arguments: arguments_ });
        expect(result).toMatchObject({ isError: true });
      }
      expect(databaseTouches).toBe(0);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("session_create publishes the canonical nested goal input schema", async () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:create"], ["session_create"]));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "session-goal-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "session_create",
      );
      expect(tool?.inputSchema.properties?.goal).toMatchObject({
        type: "object",
        required: ["text"],
        properties: {
          text: { type: "string", minLength: 1 },
          successCriteria: { type: "string", minLength: 1 },
          rootConstraints: { type: "array", items: { type: "string" } },
          maxAutoContinuations: { type: "integer" },
          mutationPolicy: {
            type: "string",
            enum: ["review_changes", "preserve_intent", "autonomous_adaptation"],
          },
        },
      });
      expect(tool?.inputSchema.required).not.toContain("goal");
      const schema = registeredToolInputSchema(server, "session_create");
      for (const goal of [
        { text: "Run checks", successCriteria: "Checks pass" },
        { objective: "Run checks", successCriteria: ["pass"] },
        { text: "Run checks", successCriteria: ["pass"] },
        { text: "Run checks", rootConstraints: [42] },
        { text: "" },
        { text: "Run checks", maxAutoContinuations: 0 },
      ]) {
        expect(schema.safeParse({ initialMessage: "work", goal }).success).toBe(
          GoalSpec.safeParse(goal).success,
        );
      }
      const rejected = await client.callTool({
        name: "session_create",
        arguments: {
          initialMessage: "private-draft",
          goal: { objective: "private-objective", successCriteria: ["private-success"] },
        },
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected)).toContain("text");
      expect(JSON.stringify(rejected)).toContain("successCriteria");
      expect(JSON.stringify(rejected)).not.toContain("private-");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("session_create advertises only the caller's deployment-allowed selection", async () => {
    const routeDeps = deps();
    routeDeps.settings.allowedFirstPartyMcpTools = ["session_create", "session_get"];
    const server = buildOpenGeniMcpServer(
      routeDeps,
      grant(["sessions:create", "sessions:read"], ["session_create", "command_wait"]),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bounded-child-catalog", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "session_create",
      )!;
      expect(tool.inputSchema.properties?.firstPartyMcpTools).toMatchObject({
        items: { enum: ["session_create"] },
      });
      expect(JSON.stringify(tool.inputSchema.properties?.firstPartyMcpTools)).not.toContain(
        "command_wait",
      );
      expect(
        registeredToolInputSchema(server, "session_create").safeParse({
          initialMessage: "Work",
          firstPartyMcpTools: ["session_get"],
        }).success,
      ).toBe(false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("session_create safely normalizes JSON strings in object-only fields", () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:create"], ["session_create"]));
    const schema = registeredToolInputSchema(server, "session_create") as z4.ZodType;
    const agent = { capabilities: { from: "all", subagents: false } };
    const goal = { text: "Run checks", successCriteria: "Checks pass" };
    const parsed = schema.safeParse({
      initialMessage: "  Work  ",
      agent: JSON.stringify(agent),
      goal: JSON.stringify(goal),
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ initialMessage: "  Work  ", agent, goal });
    for (const value of ["{", "[]", "null", '"all"', '{"text":42}']) {
      expect(schema.safeParse({ initialMessage: "Work", goal: value }).success).toBe(false);
    }
    const extraGoal = { text: "Work", unknown: true };
    expect(schema.safeParse({ initialMessage: "Work", goal: JSON.stringify(extraGoal) })).toEqual(
      schema.safeParse({ initialMessage: "Work", goal: extraGoal }),
    );
    expect(
      schema.safeParse({ initialMessage: "Work", agent: '{"capabilities":"all","x":1}' }).success,
    ).toBe(false);
    expect(schema.safeParse({ initialMessage: "Work", sandbox: '{"groupId":"bad"}' }).success).toBe(
      false,
    );
  });

  test("session_create nested parser failures are actionable without reflecting input", async () => {
    let databaseTouches = 0;
    const routeDeps = deps();
    routeDeps.db = new Proxy(
      {},
      {
        get() {
          databaseTouches += 1;
          throw new Error("private-storage-error");
        },
      },
    ) as ApiRouteDeps["db"];
    // A sessionless grant reaches the pure request parser without live-attempt storage checks.
    const server = buildOpenGeniMcpServer(routeDeps, {
      ...grant(["sessions:create"], ["session_create"]),
      principalKind: "human_session",
      metadata: { firstPartyMcpTools: ["session_create"] },
    });
    const result = await callRegisteredTool(server, "session_create", {
      initialMessage: "private-draft",
      goal: { objective: "private-objective", successCriteria: ["private-success"] },
    });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "session_create_invalid_request",
          message:
            "Invalid session create request: goal.text expected string; goal.successCriteria expected string.",
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("private-");
    expect(databaseTouches).toBe(0);

    const unknown = await callRegisteredTool(server, "session_create", {
      initialMessage: "work",
      goal: { text: "Run checks", successCriteria: "Checks pass" },
    });
    expect(databaseTouches).toBeGreaterThan(0);
    expect(unknown).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "session_create_failed",
          message: "The workspace could not complete the request.",
        },
      },
    });
    expect(JSON.stringify(unknown)).not.toContain("private-");
    expect(unknown.structuredContent?.error?.diagnostic).toMatchObject({
      schema: "opengeni.failure-diagnostic.v1",
      code: "mcp_orchestration_failed",
      stage: "mcp.session_create",
      causes: [{ kind: "Error", frames: expect.any(Array) }],
    });
    expect(unknown.structuredContent?.error?.diagnosticExport).toBe("disabled");

    routeDeps.db = new Proxy(
      {},
      {
        get() {
          throw new z4.ZodError(
            Array.from({ length: 20 }, () => ({
              code: "custom" as const,
              path: ["metadata", "private-record-key"],
              message: "private-custom-message",
            })),
          );
        },
      },
    ) as ApiRouteDeps["db"];
    const internal = await callRegisteredTool(server, "session_create", { initialMessage: "work" });
    expect(internal).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "session_create_failed",
          message: "The workspace could not complete the request.",
        },
      },
    });
    expect(JSON.stringify(internal)).not.toContain("private-");

    const bounded = await callRegisteredTool(server, "session_create", {
      initialMessage: "work",
      goal: {
        text: "Run checks",
        rootConstraints: Array.from({ length: 20 }, () => ({
          "private-record-key": "private-value",
        })),
      },
    });
    expect(bounded.structuredContent?.error?.code).toBe("session_create_invalid_request");
    expect(bounded.structuredContent?.error?.message).toContain(
      "goal.rootConstraints expected string",
    );
    expect(bounded.structuredContent?.error?.message).toContain(
      "additional fields failed validation",
    );
    expect(JSON.stringify(bounded)).not.toContain("private-");
    expect(
      new TextEncoder().encode(bounded.structuredContent?.error?.message).byteLength,
    ).toBeLessThanOrEqual(1024);

    routeDeps.db = new Proxy(
      {},
      {
        get() {
          throw new HTTPException(403, { message: "Attempt is not authorized" });
        },
      },
    ) as ApiRouteDeps["db"];
    const agentServer = buildOpenGeniMcpServer(
      routeDeps,
      grant(["sessions:create"], ["session_create"]),
    );
    const unauthorized = await callRegisteredTool(agentServer, "session_create", {
      initialMessage: "work",
      goal: { objective: "private-objective" },
    });
    expect(unauthorized.structuredContent?.error?.code).toBe("session_create_forbidden");
    expect(JSON.stringify(unauthorized)).not.toContain("private-");
  });

  test("session_create exposes a known connection refusal without suggesting blind retry or reflecting its cause", async () => {
    const routeDeps = deps();
    const failure = new SessionCreateConnectionSelectionUnavailableError(
      new Error("private-connection-query-and-credential"),
    );
    routeDeps.db = new Proxy(
      {},
      {
        get() {
          throw failure;
        },
      },
    ) as ApiRouteDeps["db"];
    const server = buildOpenGeniMcpServer(routeDeps, {
      ...grant(["sessions:create"], ["session_create"]),
      principalKind: "human_session",
      metadata: { firstPartyMcpTools: ["session_create"] },
    });
    const result = await callRegisteredTool(server, "session_create", {
      initialMessage: "private-task",
    });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "session_create_connection_selection_unavailable",
          message: failure.message,
          retryable: false,
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain("private-");
  });

  test("orchestration failures return bounded structured code and message", async () => {
    const rawMessage = `invalid\u0000 request ${"🧪".repeat(600)}`;
    const routeDeps = deps();
    routeDeps.db = new Proxy(
      {},
      {
        get() {
          throw new HTTPException(422, { message: rawMessage });
        },
      },
    ) as ApiRouteDeps["db"];
    const server = buildOpenGeniMcpServer(
      routeDeps,
      grant(["sessions:create", "sessions:control"], ["session_create", "session_queue_message"], {
        nestedAgentDepth: 1,
        effectiveMaxNestedAgentDepth: 3,
      }),
    );

    const create = await callRegisteredTool(server, "session_create", {
      initialMessage: "work",
    });
    expect(create.isError).toBe(true);
    expect(create.structuredContent?.error?.code).toBe("session_create_rejected");
    expect(create.structuredContent?.error?.diagnostic).toBeUndefined();
    expect(create.structuredContent?.error?.message).not.toContain("\u0000");
    expect(create.structuredContent?.error?.message).not.toContain("�");
    expect(
      new TextEncoder().encode(create.structuredContent?.error?.message ?? "").byteLength,
    ).toBeLessThanOrEqual(1_024);

    routeDeps.db = new Proxy(
      {},
      {
        get() {
          throw new HTTPException(409, { message: "target session is no longer writable" });
        },
      },
    ) as ApiRouteDeps["db"];
    const messageServer = buildOpenGeniMcpServer(
      routeDeps,
      grant(["sessions:control"], ["session_queue_message"]),
    );
    const message = await callRegisteredTool(messageServer, "session_queue_message", {
      sessionId: crypto.randomUUID(),
      text: "status",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(message).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: "session_queue_message_conflict",
          message: "target session is no longer writable",
        },
      },
    });
    expect(message.structuredContent?.error?.diagnostic).toBeUndefined();
  });

  test("all orchestration catches retain evidence bound to the caller, never request target", async () => {
    const targetSessionId = crypto.randomUUID();
    for (const tool of ["session_create", "session_queue_message", "session_steer"] as const) {
      let databaseTouches = 0;
      const routeDeps = deps();
      routeDeps.db = new Proxy(
        {},
        {
          get() {
            databaseTouches += 1;
            throw Object.assign(new Error("private-database-message"), {
              name: "PostgresError",
              code: "42501",
            });
          },
        },
      ) as ApiRouteDeps["db"];
      const server = buildOpenGeniMcpServer(
        routeDeps,
        grant(["sessions:create", "sessions:control"], [tool]),
      );
      const args =
        tool === "session_create"
          ? { initialMessage: "private-task" }
          : {
              sessionId: targetSessionId,
              ...(tool === "session_steer"
                ? { instruction: "private-steer" }
                : { text: "private-message" }),
              idempotencyKey: crypto.randomUUID(),
            };
      const result = await callRegisteredTool(server, tool, args);
      expect(databaseTouches).toBe(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error).toMatchObject({
        code: `${tool}_failed`,
        message: "The workspace could not complete the request.",
        diagnosticExport: "disabled",
        diagnostic: { sessionId, turnId, attemptId, executionGeneration: 1, sqlState: "42501" },
      });
      expect(JSON.stringify(result)).not.toContain(targetSessionId);
      expect(JSON.stringify(result)).not.toContain("private-");
      expect(result.structuredContent?.error).not.toHaveProperty("outcomeUnknown", false);
      expect(result.structuredContent?.error).not.toHaveProperty("retryable", true);
    }
  });

  test("the broad catalog excludes compatibility-only and local first-party tools", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...Permission.options], [...FIRST_PARTY_REMOTE_MCP_TOOL_NAMES]),
      { workspaceMemoryEnabled: true },
    );

    const broad = registeredToolNames(server);
    expect(broad).toEqual(
      FIRST_PARTY_REMOTE_MCP_TOOL_NAMES.filter(
        // App-action tools need a session a person started, the setup plan
        // tool a setup chat, and decision cards a workspace that turned them
        // on; this grant has none of them.
        (name) =>
          name !== "slack_bot_search" &&
          name !== "decision_card" &&
          name !== "agent_setup_plan_save" &&
          !SESSION_APP_ACTION_TOOL_NAME_SET.has(name),
      ).sort(),
    );
    // Generic agent calls cannot supply Slack's trusted interaction action token,
    // even after an approved deployment enables full Slack access.
    for (const slackAccessMode of ["limited", "full"] as const) {
      const routeDeps = deps();
      routeDeps.settings = testSettings({ slackAccessMode });
      const searchSelection = buildOpenGeniMcpServer(
        routeDeps,
        grant([...Permission.options], ["slack_bot_search"]),
      );
      expect(registeredToolNames(searchSelection)).not.toContain("slack_bot_search");
    }
    expect(broad).not.toContain("slack_bot_post_message");
    expect(INTERACTION_ATTEMPT_TOOL_NAMES).not.toContain("slack_bot_post_message");
    expect(broad).not.toContain("files_get_download_url");
    expect(broad).not.toContain("github_token");
    expect(broad).not.toContain("remember_confirm");
    const recovery = buildOpenGeniMcpServer(
      deps(),
      grant([...Permission.options], ["remember_confirm"]),
    );
    expect(registeredToolNames(recovery)).toEqual(["remember_confirm"]);
  });

  test("the old remember_confirm answers that nothing is left to confirm, without the database", async () => {
    const recovery = buildOpenGeniMcpServer(
      deps(),
      grant([...Permission.options], ["remember_confirm"]),
    ) as unknown as {
      _registeredTools: Record<string, { handler: (input: unknown, extra: unknown) => unknown }>;
    };
    const id = "00000000-0000-4000-8000-000000000001";
    for (const target of [{ claimId: id }, { proposalId: id, decisionReceiptId: id }])
      expect(
        await recovery._registeredTools.remember_confirm!.handler(
          { operationId: id, humanInputRequestId: id, ...target },
          {},
        ),
      ).toEqual({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: {
                code: "42501",
                message:
                  "Nothing was saved: a referenced entry, revision or source is unavailable. Check the referenced IDs and current versions, then retry with a new operation ID.",
              },
            }),
          },
        ],
      });
  });

  test("the download URL tool exists only on the dedicated files MCP server", () => {
    const broad = buildOpenGeniMcpServer(
      deps(),
      grant([...Permission.options], [...FIRST_PARTY_MCP_TOOL_NAMES]),
    );
    const files = buildFilesMcpServer(deps(), {
      accountId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: ["files:read"],
    });

    expect(registeredToolNames(broad)).not.toContain("files_get_download_url");
    expect(registeredToolNames(files)).toEqual(["files_get_download_url"]);
  });

  test("generic MCP omits Slack posting without a trusted logical-delivery identity", async () => {
    let databaseTouches = 0;
    const routeDeps = deps();
    routeDeps.db = new Proxy(
      {},
      {
        get() {
          databaseTouches += 1;
          throw new Error("generic Slack posting must not resolve a connection");
        },
      },
    ) as ApiRouteDeps["db"];
    const server = buildOpenGeniMcpServer(
      routeDeps,
      grant(["connections:read"], ["slack_bot_post_message", "slack_bot_delete_message"]),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "slack-write-boundary-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map((tool) => tool.name)).not.toContain("slack_bot_post_message");
      const remove = tools.find((tool) => tool.name === "slack_bot_delete_message");
      expect(remove?.inputSchema).toMatchObject({
        required: expect.arrayContaining(["operationId", "channelId", "timestamp"]),
        properties: {
          operationId: { type: "string" },
          channelId: { type: "string" },
          timestamp: { type: "string" },
        },
      });
      for (const operationId of [crypto.randomUUID(), crypto.randomUUID()]) {
        const result = await client.callTool({
          name: "slack_bot_post_message",
          arguments: { operationId, channelId: "C123", text: "do not send" },
        });
        expect(result).toMatchObject({ isError: true });
        expect(JSON.stringify(result)).toMatch(/not found|unknown/i);
      }
      expect(databaseTouches).toBe(0);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("bot posting is default-discoverable and accepts an ordinary chat destination", async () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toContain("slack_bot_prepare_message");
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toContain("slack_bot_send_prepared_message");
    // A chat finds the person to message without an explicit tool selection.
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).toContain("slack_bot_list_users");
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["connections:read"], ["slack_bot_prepare_message", "slack_bot_send_prepared_message"]),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "scheduled-slack-post-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      const prepare = tools.find((tool) => tool.name === "slack_bot_prepare_message");
      const send = tools.find((tool) => tool.name === "slack_bot_send_prepared_message");
      // Ordinary chats choose a channel or a person; scheduled execution enforces its fixed destination.
      expect(Object.keys(prepare?.inputSchema.properties ?? {}).sort()).toEqual([
        "channelId",
        "connectionId",
        "text",
        "threadTimestamp",
      ]);
      // A person's id travels in channelId: the previous release's C/G-only
      // pattern refuses it there instead of dropping an unknown userId and
      // posting to a schedule's saved channel.
      const channelPattern = new RegExp(
        (prepare?.inputSchema.properties?.channelId as { pattern?: string } | undefined)?.pattern ??
          "$^",
      );
      for (const id of ["C0CHANNEL", "G0PRIVATE", "U0PERSON1", "W0GRIDUSR"]) {
        expect(channelPattern.test(id)).toBe(true);
      }
      expect(channelPattern.test("D0DIRECT1")).toBe(false);
      expect(/^[CG][A-Z0-9]{2,63}$/.test("U0PERSON1")).toBe(false);
      expect(Object.keys(send?.inputSchema.properties ?? {})).toEqual(["messageId"]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
    const sessionless = buildOpenGeniMcpServer(deps(), {
      ...grant(["connections:read"], ["slack_bot_prepare_message"]),
      metadata: { firstPartyMcpTools: ["slack_bot_prepare_message"] },
    });
    expect(registeredToolNames(sessionless)).not.toContain("slack_bot_prepare_message");
  });

  test("Slack file upload is explicit, session-bound, and requires source-file permission", async () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS).not.toContain("slack_bot_upload_file");
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(["connections:read", "files:read"], ["slack_bot_upload_file"]),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "slack-file-upload-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "slack_bot_upload_file",
      );
      expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual([
        "fileId",
        "operationId",
      ]);
      expect(tool?.description).toContain("personal Slack account");
      expect(tool?.description).toContain("same operationId");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
    for (const permissions of [["connections:read"], ["files:read"]] as const) {
      expect(
        registeredToolNames(
          buildOpenGeniMcpServer(deps(), grant([...permissions], ["slack_bot_upload_file"])),
        ),
      ).not.toContain("slack_bot_upload_file");
    }
    const sessionless = buildOpenGeniMcpServer(deps(), {
      ...grant(["connections:read", "files:read"], ["slack_bot_upload_file"]),
      metadata: { firstPartyMcpTools: ["slack_bot_upload_file"] },
    });
    expect(registeredToolNames(sessionless)).not.toContain("slack_bot_upload_file");
  });

  test("capability discovery is default-visible but separates search from human authorization", async () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant(
        ["workspace:read"],
        [
          "capability_catalog_search",
          "capability_authorization_request",
          "custom_mcp_setup_request",
        ],
      ),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "capability-discovery-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      const search = tools.find((tool) => tool.name === "capability_catalog_search");
      const request = tools.find((tool) => tool.name === "capability_authorization_request");
      const custom = tools.find((tool) => tool.name === "custom_mcp_setup_request");
      expect(search?.description).toContain("does not connect or authorize anything");
      expect(search?.inputSchema).toMatchObject({
        required: ["query"],
        properties: { query: { type: "string" }, limit: { type: "integer" } },
      });
      expect(request?.description).toContain("grants no access");
      expect(request?.inputSchema).toMatchObject({
        required: expect.arrayContaining(["capabilityId", "rationale"]),
      });
      // The review card itself contacts nothing; the authorized native lifecycle
      // requires the existing connection-management permissions.
      expect(custom?.description).toContain(
        "Posting this card does not contact or connect the server.",
      );
      expect(custom?.description).toContain(
        "delegated connections:read, connections:write and capabilities:manage",
      );
      expect(custom?.inputSchema).toMatchObject({
        required: expect.arrayContaining(["name", "endpointUrl", "rationale"]),
      });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("sandbox inventory describes idle home sandboxes as wakeable", async () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["sessions:read"], ["sandboxes_list"]));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "sandbox-inventory-description-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (candidate) => candidate.name === "sandboxes_list",
      );
      expect(tool?.description).toContain("operationAvailability");
      expect(tool?.description).toContain("`wakeable`");
      expect(tool?.description).toContain("will wake or restore");
      expect(tool?.description).toContain("not ordinary operation availability");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("the dedicated files tool is also permission-gated at registration", () => {
    const files = buildFilesMcpServer(deps(), {
      accountId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: ["workspace:read"],
    });

    expect(registeredToolNames(files)).toEqual([]);
  });

  test("an explicit empty selection returns a valid empty tools/list", async () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], []),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "empty-first-party-policy-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      expect((await client.listTools()).tools).toEqual([]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe("app-action tools", () => {
  const adminTools = ["admin_action_call", "admin_action_describe", "admin_actions_search"];
  const access = {
    origin: "http://opengeni.test",
    dispatch: async () => new Response(null, { status: 500 }),
  };
  const admin = (server: unknown) =>
    registeredToolNames(server).filter((name) => name.startsWith("admin_"));
  const selected = [...DEFAULT_FIRST_PARTY_MCP_TOOLS] as FirstPartyMcpToolName[];
  const listed = async (server: ReturnType<typeof buildOpenGeniMcpServer>) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "app-action-listing-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return (await client.listTools()).tools.filter((tool) => tool.name.startsWith("admin_"));
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };

  test("are selected by default and listed in a session a person started, without full access", () => {
    for (const name of adminTools) {
      expect(DEFAULT_FIRST_PARTY_MCP_TOOLS as readonly string[]).toContain(name);
    }
    expect(
      admin(
        buildOpenGeniMcpServer(deps(), grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected), {
          appActions: { access, startedByPerson: true, fullAccess: false },
        }),
      ),
    ).toEqual(adminTools);
  });

  test("are not listed in a child or service session, or when the host leaves them out", () => {
    // A child or service session: selected, but nobody started it.
    expect(
      admin(
        buildOpenGeniMcpServer(deps(), grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected), {
          appActions: { access, startedByPerson: false, fullAccess: false },
        }),
      ),
    ).toEqual([]);
    // An embedding host turns the route off by leaving the tools out of its selection.
    expect(
      admin(
        buildOpenGeniMcpServer(
          deps(),
          grant(
            [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
            selected.filter((name) => !adminTools.includes(name)),
          ),
          { appActions: { access, startedByPerson: true, fullAccess: false } },
        ),
      ),
    ).toEqual([]);
    // No route facts: nothing.
    expect(
      admin(
        buildOpenGeniMcpServer(deps(), grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected)),
      ),
    ).toEqual([]);
  });

  test("full access still lists them whatever the selection or permissions, as before", () => {
    expect(
      admin(
        buildOpenGeniMcpServer(deps(), grant([], []), {
          appActions: { access, startedByPerson: false, fullAccess: true },
        }),
      ),
    ).toEqual(adminTools);
  });

  test("are never carried into a child session's selection", () => {
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected),
      { appActions: { access, startedByPerson: true, fullAccess: false } },
    ) as unknown as { holdsSelectableTool(name: FirstPartyMcpToolName): boolean };
    for (const name of adminTools)
      expect(server.holdsSelectableTool(name as FirstPartyMcpToolName)).toBe(false);
  });

  test("read the same, byte for byte, before and after the person gives the session full access", async () => {
    const before = await listed(
      buildOpenGeniMcpServer(deps(), grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected), {
        appActions: { access, startedByPerson: true, fullAccess: false },
      }),
    );
    const after = await listed(
      buildOpenGeniMcpServer(deps(), grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected), {
        appActions: { access, startedByPerson: true, fullAccess: true },
      }),
    );
    expect(before.map((tool) => tool.name).sort()).toEqual(adminTools);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  test("need an agent turn bound to a session", () => {
    const human: AccessGrant = {
      accountId,
      workspaceId,
      subjectId: "user:someone",
      principalKind: "human_session",
      permissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
    };
    expect(
      admin(
        buildOpenGeniMcpServer(deps(), human, {
          appActions: { access, startedByPerson: true, fullAccess: true },
        }),
      ),
    ).toEqual([]);
  });

  test("tool search finds a way to a chat in another workspace", async () => {
    // The lazy pool a full-access agent searches: its default first-party
    // tools plus the app-action tools, named as the runtime names them.
    const server = buildOpenGeniMcpServer(
      deps(),
      grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], [...DEFAULT_FIRST_PARTY_MCP_TOOLS]),
      { appActions: { access, startedByPerson: true, fullAccess: true } },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "admin-tool-search-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const listedTools = (await client.listTools()).tools;
      const pool = listedTools.map(
        (tool) =>
          ({
            type: "function",
            name: `opengeni__${tool.name}`,
            description: tool.description ?? "",
            parameters: tool.inputSchema,
            strict: false,
            needsApproval: async () => false,
            invoke: async () => "",
          }) as unknown as SearchableTool,
      );
      const index = new ToolSearchIndex(pool);
      // "read" also matches every *_read and *_get tool by name, so there the
      // app actions sit near the end of the first page, where any wording
      // change elsewhere in the pool shifts them by a place; the resource
      // alone ranks them first.
      expect(index.rank("read a chat in another workspace", 10).map((tool) => tool.name)).toContain(
        "opengeni__admin_actions_search",
      );
      expect(index.rank("chat in a different workspace", 3).map((tool) => tool.name)).toContain(
        "opengeni__admin_actions_search",
      );
      // Session-shaped queries rank the session tools by name; those now
      // reach another workspace themselves, through workspaceId.
      const message = index
        .rank("message a session in another workspace", 3)
        .map((tool) => tool.name);
      expect(message).toContain("opengeni__session_queue_message");
      for (const name of ["session_queue_message", "session_get", "session_events"]) {
        expect(
          JSON.stringify(listedTools.find((tool) => tool.name === name)?.inputSchema),
          name,
        ).toContain("workspaceId");
      }
      // The credential profile tools stay findable for credential setup
      // without crowding out unrelated chat and workspace searches.
      for (const query of [
        "give every command GH_TOKEN from a saved secret",
        "credential profile environment variables",
      ]) {
        const names = index.rank(query, 8).map((tool) => tool.name);
        expect(names, query).toContain("opengeni__secret_profile_set");
      }
      expect(index.rank("show the credential profile", 8).map((tool) => tool.name)).toContain(
        "opengeni__secret_profile_get",
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe("agent-facing goal_set schema", () => {
  test("does not accept maxAutoContinuations; the ceiling is API/scheduled configuration", async () => {
    const server = buildOpenGeniMcpServer(deps(), grant(["goals:manage"], ["goal_set"]));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "goal-set-schema-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tool = (await client.listTools()).tools.find(
        (candidate) => candidate.name === "goal_set",
      );
      expect(tool).toBeDefined();
      const serialized = JSON.stringify(tool?.inputSchema);
      expect(serialized).not.toContain("maxAutoContinuations");
      expect(tool?.inputSchema).toMatchObject({
        properties: { text: expect.anything(), successCriteria: expect.anything() },
        required: ["text"],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("workspace Slack bot tools follow bot availability", () => {
  test("availability is read only for a tool listing or a bot tool call", () => {
    const call = (name: unknown) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name },
    });
    expect(
      mcpMessageNeedsSlackBotAvailability({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).toBe(true);
    expect(mcpMessageNeedsSlackBotAvailability(call("slack_bot_send_prepared_message"))).toBe(true);
    expect(mcpMessageNeedsSlackBotAvailability(call("knowledge_search"))).toBe(false);
    expect(mcpMessageNeedsSlackBotAvailability(call(undefined))).toBe(false);
    expect(mcpMessageNeedsSlackBotAvailability({ jsonrpc: "2.0", method: "initialize" })).toBe(
      false,
    );
    for (const malformed of [null, "tools/list", [{ method: "tools/list" }]])
      expect(mcpMessageNeedsSlackBotAvailability(malformed)).toBe(false);
  });

  const SLACK_BOT_DEFAULT_TOOLS = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((name) =>
    name.startsWith("slack_bot_"),
  );
  const defaultSession = () =>
    grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], [...DEFAULT_FIRST_PARTY_MCP_TOOLS]);
  const botTools = (server: unknown) =>
    registeredToolNames(server).filter((name) => name.startsWith("slack_bot_"));
  const human = (): AccessGrant => ({
    accountId,
    workspaceId,
    subjectId: "user:someone",
    principalKind: "human_session",
    permissions: [],
  });

  test("a workspace without a bot lists no slack_bot tools", () => {
    expect(SLACK_BOT_DEFAULT_TOOLS.length).toBeGreaterThan(0);
    expect(
      botTools(buildOpenGeniMcpServer(deps(), defaultSession(), { slackBotAvailable: false })),
    ).toEqual([]);
    // Nor for a sessionless caller that would otherwise see every bot tool.
    expect(
      botTools(
        buildOpenGeniMcpServer(
          deps(),
          { ...human(), permissions: ["connections:read"] },
          { slackBotAvailable: false },
        ),
      ),
    ).toEqual([]);
  });

  test("a workspace with a bot keeps every bot tool the session holds", () => {
    expect(
      botTools(buildOpenGeniMcpServer(deps(), defaultSession(), { slackBotAvailable: true })),
    ).toEqual([...SLACK_BOT_DEFAULT_TOOLS].sort());
    const everyBotTool = FIRST_PARTY_MCP_TOOL_NAMES.filter((name) => name.startsWith("slack_bot_"));
    const explicit = botTools(
      buildOpenGeniMcpServer(deps(), grant(["connections:read", "files:read"], everyBotTool), {
        slackBotAvailable: true,
      }),
    );
    // Search and plain posting are reserved names that are never registered.
    expect(explicit).toEqual(
      everyBotTool
        .filter((name) => name !== "slack_bot_search" && name !== "slack_bot_post_message")
        .sort(),
    );
    // Omitting the fact keeps the earlier behaviour: the tools stay listed.
    expect(botTools(buildOpenGeniMcpServer(deps(), defaultSession()))).toEqual(
      [...SLACK_BOT_DEFAULT_TOOLS].sort(),
    );
  });

  test("the availability read runs only when a bot tool could be listed", async () => {
    expect(grantMayListSlackBotTools(defaultSession())).toBe(true);
    expect(grantMayListSlackBotTools(grant(["connections:read"], ["goal_set"]))).toBe(false);
    expect(grantMayListSlackBotTools(grant(["sessions:read"], [...SLACK_BOT_DEFAULT_TOOLS]))).toBe(
      false,
    );
    expect(grantMayListSlackBotTools(grant(["connections:read"]))).toBe(false);
    expect(grantMayListSlackBotTools({ ...human(), permissions: ["connections:read"] })).toBe(true);
    // No read at all when nothing could list: a db that throws is never touched.
    const untouched = new Proxy(
      {},
      {
        get() {
          throw new Error("availability read must not run");
        },
      },
    ) as ApiRouteDeps["db"];
    expect(
      await resolveSlackBotToolAvailability(untouched, grant(["connections:read"], ["goal_set"])),
    ).toBe(false);
  });

  test("a Slack request without a bot reaches the Connect card; with one it finds the bot", async () => {
    const SLACK = { capabilityId: "registry:slack", name: "Slack" };
    const search = async (slackBotAvailable: boolean) => {
      const server = buildOpenGeniMcpServer(deps(), defaultSession(), { slackBotAvailable });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "slack-bot-search-test", version: "1" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        const pool = (await client.listTools()).tools.map(
          (tool) =>
            ({
              type: "function",
              name: `opengeni__${tool.name}`,
              description: tool.description ?? "",
              parameters: tool.inputSchema,
              strict: false,
              needsApproval: async () => false,
              invoke: async () => "",
            }) as unknown as SearchableTool,
        );
        const lookups: string[] = [];
        const runtime = new LazyToolRuntime(
          "generic_dispatch",
          new Set(),
          undefined,
          undefined,
          undefined,
          undefined,
          false,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (query: string) => {
            lookups.push(query);
            return /\bslack\b/i.test(query) ? [SLACK] : [];
          },
        );
        runtime.refresh(pool as never);
        const result = await runtime.prepareSearch({ query: "read posts in a Slack channel" });
        return {
          pool: pool.map((tool) => tool.name),
          lookups,
          loaded: result.tools?.map((tool) => tool.name) ?? [],
          notConnected: JSON.parse(result.output).notConnected as string | undefined,
        };
      } finally {
        await client.close();
        await server.close();
      }
    };
    const withBot = await search(true);
    expect(withBot.pool).toContain("opengeni__slack_bot_list_channels");
    // The bot clearly matches, so search loads it. (Search may also offer the
    // personal Slack Connect card for a named integration; that is its own rule.)
    expect(withBot.loaded).toContain("opengeni__slack_bot_list_channels");
    const withoutBot = await search(false);
    expect(withoutBot.pool.filter((name) => name.includes("slack_bot_"))).toEqual([]);
    // Nothing installed matches: search names Slack and loads its Connect card.
    expect(withoutBot.lookups).toHaveLength(1);
    expect(withoutBot.notConnected).toContain('Slack (capabilityId "registry:slack")');
    expect(withoutBot.loaded).toContain("opengeni__capability_authorization_request");
  });
});

describe("a ready-made agent's setup chat saves its plan", () => {
  const PLAN_TOOL = "agent_setup_plan_save";
  const selected = [...DEFAULT_FIRST_PARTY_MCP_TOOLS] as FirstPartyMcpToolName[];
  const session = () => grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], selected);
  const listing = async (server: ReturnType<typeof buildOpenGeniMcpServer>) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "setup-chat-listing-test", version: "1" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return (await client.listTools()).tools;
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  };

  test("only a setup chat lists the tool; every other chat's listing is unchanged", async () => {
    expect(DEFAULT_FIRST_PARTY_MCP_TOOLS as readonly string[]).not.toContain(PLAN_TOOL);
    expect(registeredToolNames(buildOpenGeniMcpServer(deps(), session()))).not.toContain(PLAN_TOOL);
    expect(
      registeredToolNames(buildOpenGeniMcpServer(deps(), session(), { setupChat: false })),
    ).not.toContain(PLAN_TOOL);
    // Selecting it explicitly doesn't list it outside a setup chat.
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(deps(), grant([...Permission.options], [PLAN_TOOL])),
      ),
    ).toEqual([]);
    expect(
      registeredToolNames(buildOpenGeniMcpServer(deps(), session(), { setupChat: true })),
    ).toContain(PLAN_TOOL);
    // A setup chat lists it whatever its selection, and nothing else changes.
    expect(
      registeredToolNames(buildOpenGeniMcpServer(deps(), grant([], []), { setupChat: true })),
    ).toEqual([PLAN_TOOL]);
    const plain = await listing(buildOpenGeniMcpServer(deps(), session()));
    const off = await listing(buildOpenGeniMcpServer(deps(), session(), { setupChat: false }));
    const setup = await listing(buildOpenGeniMcpServer(deps(), session(), { setupChat: true }));
    expect(JSON.stringify(off)).toBe(JSON.stringify(plain));
    expect(JSON.stringify(setup.filter((tool) => tool.name !== PLAN_TOOL))).toBe(
      JSON.stringify(plain),
    );
    // Not even named in another tool's schema (an enum of tool names).
    expect(JSON.stringify(plain)).not.toContain(PLAN_TOOL);
    expect(
      JSON.stringify(
        await listing(buildOpenGeniMcpServer(deps(), grant([...Permission.options], selected))),
      ),
    ).not.toContain(PLAN_TOOL);
  });

  test("needs a session, stays within the deployment's tools and is never passed to a child", async () => {
    const human: AccessGrant = {
      accountId,
      workspaceId,
      subjectId: "user:someone",
      principalKind: "human_session",
      permissions: [...Permission.options],
    };
    expect(
      registeredToolNames(buildOpenGeniMcpServer(deps(), human, { setupChat: true })),
    ).not.toContain(PLAN_TOOL);
    const bounded = deps();
    bounded.settings.allowedFirstPartyMcpTools = ["session_create"];
    expect(
      registeredToolNames(
        buildOpenGeniMcpServer(bounded, grant(["sessions:create"], ["session_create"]), {
          setupChat: true,
        }),
      ),
    ).toEqual(["session_create"]);
    const server = buildOpenGeniMcpServer(deps(), session(), { setupChat: true });
    expect(
      (
        server as unknown as { holdsSelectableTool(name: FirstPartyMcpToolName): boolean }
      ).holdsSelectableTool(PLAN_TOOL),
    ).toBe(false);
    const create = (
      await listing(
        buildOpenGeniMcpServer(
          deps(),
          grant([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS], [...selected, "session_create"]),
          { setupChat: true },
        ),
      )
    ).find((tool) => tool.name === "session_create");
    expect(JSON.stringify(create?.inputSchema.properties?.firstPartyMcpTools)).not.toContain(
      PLAN_TOOL,
    );
  });

  test("takes plain text up to its limit, or null", () => {
    const schema = registeredToolInputSchema(
      buildOpenGeniMcpServer(deps(), session(), { setupChat: true }),
      PLAN_TOOL,
    );
    expect(schema.safeParse({ plan: "Triage new issues daily." }).success).toBe(true);
    expect(schema.safeParse({ plan: "One\n\tTwo" }).success).toBe(true);
    expect(schema.safeParse({ plan: null }).success).toBe(true);
    expect(schema.safeParse({ plan: "x".repeat(1_000) }).success).toBe(true);
    expect(schema.safeParse({ plan: "x".repeat(1_001) }).success).toBe(false);
    expect(schema.safeParse({ plan: "bad\u0000" }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
  });

  test("a setup chat is one with a ready-made agent's setup", () => {
    const choice = { when: { kind: "manual" }, tools: [] };
    expect(readyMadeAgentSetup(null)).toBe(false);
    expect(readyMadeAgentSetup({ agentSetup: null })).toBe(false);
    expect(readyMadeAgentSetup({ agentSetup: { v: 1, templateKey: "triage", choice } })).toBe(true);
    expect(
      readyMadeAgentSetup({ agentSetup: { v: 1, templateKey: "no-such-agent", choice } }),
    ).toBe(false);
    expect(
      readyMadeAgentSetup({
        agentSetup: { v: 1, templateKey: null, describe: "An agent", choice },
      }),
    ).toBe(false);
  });
});
