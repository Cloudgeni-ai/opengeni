/**
 * Prompt-cache invariant: every provider caches a request by its prefix
 * (tools, system prompt, then the conversation), so a request must repeat the
 * previous request of its chat byte for byte and only append. Text an earlier
 * request sent must never change, whatever happens to the chat in between.
 *
 * Each case runs a chat through the production worker phases and the
 * production model clients of one provider wire, applies one mid-session
 * transition, runs the next turn, and compares the two requests. A transition
 * that legitimately starts a new prefix (compaction replaces the history) is
 * still held to an unchanged system prompt and tool list.
 *
 * The chat keeps prompt epochs (docs/prompt-epochs.md): a change that only
 * rewords the system prompt or a tool description waits for the next epoch,
 * so these cases hold only for what the request appends or adds.
 */
import { describe, expect, test } from "bun:test";
import {
  capacityWaitParentExplanation,
  childWaitingCapacitySummary,
  renderSessionRealtimeTail,
  type SessionPromptEpoch,
} from "@opengeni/db";
import { NOT_STARTED_TOOL_CALL_RESULT_TEXT } from "../../../packages/db/src/session-tool-call-settlement";
import { CUT_OFF_ARGUMENTS, CUT_OFF_NOTICE } from "../../../packages/runtime/src/cut-off-tool-call";
import {
  COMPACTION_PROMPT,
  PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION,
  storedToolResultView,
} from "@opengeni/runtime";
import { PrefixedMcpServer, prepareAgentTools } from "@opengeni/runtime";
import type { PromptEpochTool } from "@opengeni/runtime";
import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  FIRST_PARTY_MCP_TOOL_NAMES,
  SECRET_DELETE_DESCRIPTION,
  SecretDeleteInput,
  secretDeleteAlreadyArchived,
  secretDeleteArchived,
  secretDeleteErased,
  secretDeleteNotErased,
} from "@opengeni/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Agent, RunContext, getAllMcpTools, type MCPServer } from "@openai/agents-core";
import { testSettings } from "@opengeni/testing/settings";
import {
  INITIAL_STATE,
  WIRES,
  agentConfig,
  prefixChat,
  type CapturedRequest,
  type SessionState,
  type TurnTrigger,
  type Wire,
} from "./fixtures/prefix-session";
import {
  chat as liveChat,
  claudeModel,
  liveBox,
  responsesModel,
} from "../../../packages/runtime/test/live-chat-fixture";
import type { Settings } from "@opengeni/config";
import {
  browserDownloadSaveProgressMessage,
  sandboxFilePublishProgressMessage,
} from "@opengeni/contracts";
import {
  WORKSPACE_TRANSFER_LOST_MESSAGE,
  workspaceFileChangedMessage,
  workspaceTransferStalledMessage,
  workspaceTransferUnreachableMessage,
} from "@opengeni/runtime/sandbox";
import { sandboxSettingsForRoute } from "../src/activities/agent-turn/sandbox-route";
import { registerSiteDataTools } from "../../api/src/mcp/site-data-tools";
import { registerSiteSqlTools } from "../../api/src/mcp/site-sql-tools";
import { registerScheduledTaskTools } from "../../api/src/mcp/scheduled-task-tools";
import { registerAgentTaskTools } from "../../api/src/mcp/agent-task-tools";
import { registerDecisionCardTool } from "../../api/src/mcp/decision-card-tool";
import beforeAudiencesDefinitions from "./fixtures/app-data-tools-before-audiences.json";

/**
 * A first-party tool's definition as the model gets it: registered on the MCP
 * SDK's server the way the first-party server registers it (its subclasses
 * pass the config through unchanged), listed over MCP, prefixed by the
 * runtime's prepared server and converted by the agents SDK, as an agent run
 * does (no strict conversion).
 */
async function firstPartyDefinition(
  name: string,
  config: Parameters<McpServer["registerTool"]>[1],
): Promise<Record<string, unknown>> {
  const server = new McpServer({ name: "opengeni", version: "1.0.0" });
  server.registerTool(name, config, async () => ({ content: [] }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "prefix-test", version: "1.0.0" });
  await client.connect(clientTransport);
  const inner: MCPServer = {
    name: "og-inner",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async listTools() {
      return (await client.listTools()).tools as Awaited<ReturnType<MCPServer["listTools"]>>;
    },
    async callTool() {
      return [];
    },
    async invalidateToolsCache() {},
  };
  const prepared = await prepareAgentTools(
    testSettings({
      mcpServers: [
        {
          id: "opengeni",
          name: "Opengeni",
          url: "https://mcp.example.test/og",
          cacheToolsList: false,
        },
      ],
    }),
    [{ kind: "mcp", id: "opengeni" }],
    {
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionId: "33333333-3333-4333-8333-333333333333",
      turnId: "44444444-4444-4444-8444-444444444444",
      attemptId: "55555555-5555-4555-8555-555555555555",
      executionGeneration: 1,
      localMcpServers: [{ id: "opengeni", server: inner }],
    },
  );
  try {
    const tools = await getAllMcpTools({
      mcpServers: prepared.mcpServers.filter((candidate) => candidate instanceof PrefixedMcpServer),
      runContext: new RunContext({}),
      agent: new Agent({ name: "prefix-test" }),
      convertSchemasToStrict: false,
    });
    const tool = tools.find(
      (candidate) => candidate.type === "function" && candidate.name.endsWith(`__${name}`),
    );
    if (tool?.type !== "function") throw new Error(`${name} was not listed`);
    return {
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict,
    };
  } finally {
    await prepared.close();
    await client.close();
    await server.close();
  }
}

function secretDeleteDefinition(): Promise<Record<string, unknown>> {
  return firstPartyDefinition("secret_delete", {
    description: SECRET_DELETE_DESCRIPTION,
    inputSchema: SecretDeleteInput.shape,
  });
}

/**
 * The configs the API registers its Site Data, Site SQL and decision card tools with, read
 * from its own registration functions (nothing is served or called).
 */
function apiToolConfigs(): Map<string, Parameters<McpServer["registerTool"]>[1]> {
  const configs = new Map<string, Parameters<McpServer["registerTool"]>[1]>();
  const server = {
    registerTool: (name: string, config: Parameters<McpServer["registerTool"]>[1]) =>
      configs.set(name, config),
  } as never;
  const grant = {} as never;
  const json = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  });
  const deps = { settings: testSettings() } as never;
  registerSiteDataTools(server, deps, grant, async () => {}, json);
  registerSiteSqlTools(server, deps, grant, async () => {}, json);
  registerDecisionCardTool({
    server,
    deps,
    grant,
    sessionId: "",
    authorize: async () => {},
    attempt: () => ({}) as never,
    reach: null,
    json,
  });
  registerAgentTaskTools({
    server,
    deps,
    grant,
    authorize: async () => {},
    attempt: () => ({}) as never,
  });
  return configs;
}

/** The configs the API registers its automation tools with, as a chat's agent gets them. */
function scheduleToolConfigs(): Map<string, Parameters<McpServer["registerTool"]>[1]> {
  const configs = new Map<string, Parameters<McpServer["registerTool"]>[1]>();
  registerScheduledTaskTools(
    {
      registerTool: (name: string, config: Parameters<McpServer["registerTool"]>[1]) =>
        configs.set(name, config),
      holdsSelectableTool: () => true,
    } as never,
    { settings: testSettings() } as never,
    {} as never,
    {} as never,
    () => true,
    "33333333-3333-4333-8333-333333333333",
    (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] }),
  );
  return configs;
}

/** How the schedule tools describe the choice this release adds to overlapPolicy. */
const INTERRUPT_CHOICE = "interrupt: like steer, but whoever started the busy turn";
const SCHEDULE_TOOLS_WITH_INTERRUPT = [
  "opengeni__scheduled_tasks_create",
  "opengeni__scheduled_tasks_update",
];

/** An automation tool as the release before overlapPolicy interrupt listed it. */
function beforeInterrupt<T extends { parameters?: unknown }>(tool: T): T {
  const parameters = structuredClone(tool.parameters) as {
    properties: { overlapPolicy: { enum: string[]; description: string } };
  };
  const { overlapPolicy } = parameters.properties;
  expect(overlapPolicy.enum.at(-1)).toBe("interrupt");
  expect(overlapPolicy.description).toContain(INTERRUPT_CHOICE);
  overlapPolicy.enum = overlapPolicy.enum.slice(0, -1);
  overlapPolicy.description = overlapPolicy.description.replace(
    /interrupt: .*?instead\. (?=buffer_one)/u,
    "",
  );
  return { ...tool, parameters };
}

/** A tool's definition as this release's API registers it and the model gets it. */
async function apiToolDefinition(name: string): Promise<Record<string, unknown>> {
  const config = apiToolConfigs().get(name);
  if (!config) throw new Error(`The API registers no ${name}`);
  return firstPartyDefinition(name, config);
}

/**
 * app_sql_enable and app_data_define_collection as the release before data
 * audiences listed them to the model, recorded from that release's own
 * registrations through `firstPartyDefinition`.
 */
const BEFORE_AUDIENCES = beforeAudiencesDefinitions as Record<string, Record<string, unknown>>;

type ToolDefinition = {
  name: string;
  description: string;
  parameters: { properties: Record<string, unknown>; required?: string[] };
};

const SET_AUDIENCE = "opengeni__app_data_set_audience";
const DEFINE_COLLECTION = "opengeni__app_data_define_collection";
/** How app_data_define_collection described a shared sync before audiences. */
const SHARED_SYNC_BEFORE = "from a connected tool for everyone";
/** How it describes one now. */
const SHARED_SYNC_NOW =
  "save a data sync with app_sync_save, whose runs limit the collection to workspace members";

/** The first-party selection of a chat that chose its tools before app_data_set_audience. */
const SELECTION_BEFORE_AUDIENCES = FIRST_PARTY_MCP_TOOL_NAMES.filter(
  (name) => name !== "app_data_set_audience",
);
/** The default first-party tools of the release before app_data_set_audience. */
const DEFAULTS_BEFORE_AUDIENCES = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter(
  (name) => name !== "app_data_set_audience",
);

/**
 * A chat whose tools are all listed in the request (no lazy tool search) and
 * whose first-party server serves the API's real Site Data and Site SQL
 * registrations, with `selection` as the chat's own first-party tools.
 */
function listedAppTools(
  selection: readonly (typeof FIRST_PARTY_MCP_TOOL_NAMES)[number][] | "workspace_default",
) {
  return {
    lazyToolSearch: false,
    firstPartyToolConfigs: apiToolConfigs(),
    firstPartyMcpTools: selection,
  } as const;
}

/** The epoch this release's first request stores for a chat with `options`. */
async function epochFor(
  wire: Wire,
  options: Parameters<typeof prefixChat>[1],
): Promise<[string, SessionPromptEpoch]> {
  const epochs = new Map<string, SessionPromptEpoch>();
  await prefixChat(wire, { ...options, epochs }).turn(INITIAL_STATE, MESSAGE);
  expect(epochs.size).toBe(1);
  return [...epochs][0]!;
}

/**
 * The epoch the release before audiences stored for the same chat, from this
 * release's: app_sql_enable and app_data_define_collection as that release
 * listed them (recorded in BEFORE_AUDIENCES), and no app_data_set_audience.
 * Every other tool is this release's: the epoch keeps the text it holds for a
 * tool whose parameters keep their shape.
 */
function epochBeforeAudiences(epoch: SessionPromptEpoch): SessionPromptEpoch {
  const recorded = new Map(
    Object.values(BEFORE_AUDIENCES).map((definition) => [definition.name as string, definition]),
  );
  const tools = (JSON.parse(epoch.tools) as PromptEpochTool[])
    .filter((tool) => tool.name !== SET_AUDIENCE)
    .map((tool) => {
      const before = recorded.get(tool.name);
      if (!before) return tool;
      // The stored parameters are the recorded ones: only text differs.
      expect(tool.parameters).toEqual(before.parameters);
      return { ...tool, description: before.description as string };
    });
  expect(tools.filter((tool) => recorded.has(tool.name)).length).toBe(2);
  return { ...epoch, tools: JSON.stringify(tools) };
}

/** The name of a tool as a wire sends it (Chat Completions nests it in `function`). */
function sentToolName(tool: string): string | undefined {
  const parsed = JSON.parse(tool) as { name?: string; function?: { name?: string } };
  return parsed.name ?? parsed.function?.name;
}

/** A request's tool named `name`, as the wire sends it. */
function sentTool(request: CapturedRequest, name: string): string | undefined {
  return request.prefix.tools.find((tool) => sentToolName(tool) === name);
}

/** The refusal app_sync_save returns for a shared sync into a collection for everyone. */
const SHARED_SYNC_REFUSAL = JSON.stringify(
  {
    ok: false,
    error: {
      code: "validation",
      message:
        'A shared sync stores data from the workspace\'s shared account, so "orders" must be for workspace members only, and it is set for everyone the app reaches (app). Set its audience to members first with app_data_set_audience.',
    },
  },
  null,
  2,
);

type Transition = {
  name: string;
  /** The chat's state before the transition (on top of the initial state). */
  before?: Partial<SessionState>;
  /** What the transition changes. */
  after?: Partial<SessionState>;
  /** What starts the turn after the transition. */
  trigger?: TurnTrigger;
  /** Something the transition does to the chat itself. */
  act?: (chat: ReturnType<typeof prefixChat>) => void;
  /** The conversation may start over (compaction); system and tools may not change. */
  conversationResets?: boolean;
};

const MESSAGE: TurnTrigger = { kind: "message", text: "What is the status?" };

const CALL_RECORDING_ID = "88888888-8888-4888-8888-888888888888";
/** How an excerpt's MP3 bytes begin in base64: its ID3 header. */
const MP3_BASE64 = "SUQzBAAA";
/** A voice hand-off from a recorded call: its notice and reference are new items. */
const CALL_HANDOFF: TurnTrigger = {
  kind: "call_handoff",
  text: '<realtime_delegation>\n  <input at="01:41">Read the error on my screen</input>\n</realtime_delegation>',
  recordingId: CALL_RECORDING_ID,
  atMs: 101_000,
};
/**
 * The end of a call the voice answered itself, handed to the chat when the
 * call ends: the hand-off's own instruction and the transcript tail, exactly
 * as the end of the call renders them.
 */
const ENDED_CALL_HANDOFF: TurnTrigger = {
  kind: "call_handoff",
  ended: true,
  text: renderSessionRealtimeTail(
    [
      { role: "user", text: "Can you hear me?", callClockMs: 12_000 },
      { role: "assistant", text: "Yes, I heard you clearly.", callClockMs: 14_000 },
    ].map((entry, index) => ({
      id: `tail-${index}`,
      realtimeId: "fixture-call",
      sequence: index + 1,
      role: entry.role,
      text: entry.text,
      payload: { turnId: `voice-${index}`, callClockMs: entry.callClockMs },
    })),
  ).context!,
  recordingId: CALL_RECORDING_ID,
  atMs: 14_000,
};

/**
 * browser_debug, the runtime's own definition, in a chat whose tools are all
 * listed in the request (no lazy tool search), so its prompt epoch holds it.
 */
const BROWSER_DEBUG = "interaction__browser_debug";
const LISTED_INTERACTION_TOOLS = { lazyToolSearch: false, interactionTools: true } as const;

/** The epoch this release's first request stores for a chat on `wire`. */
async function renderedEpoch(wire: Wire): Promise<[string, SessionPromptEpoch]> {
  const epochs = new Map<string, SessionPromptEpoch>();
  await prefixChat(wire, { ...LISTED_INTERACTION_TOOLS, epochs }).turn(INITIAL_STATE, MESSAGE);
  expect(epochs.size).toBe(1);
  return [...epochs][0]!;
}

/**
 * browser_debug as the release before the request kind rendered it: the same
 * tool with four kinds (at most four of them) and its earlier description.
 */
function browserDebugBeforeRequestKind(tool: PromptEpochTool): PromptEpochTool {
  const parameters = structuredClone(tool.parameters) as {
    properties: { kinds: { maxItems: number; items: { enum: string[] } } };
  };
  const kinds = parameters.properties.kinds;
  expect(kinds.items.enum).toEqual([
    "console",
    "page_error",
    "failed_request",
    "download",
    "request",
  ]);
  expect(kinds.maxItems).toBe(5);
  kinds.maxItems = 4;
  kinds.items.enum = ["console", "page_error", "failed_request", "download"];
  return {
    ...tool,
    description:
      "Read bounded console errors, page errors, failed requests, and downloads for one exact browser tab.",
    parameters,
  };
}

/** Whether a request's browser_debug offers the request kind; null when it has none. */
function offersRequestKind(request: CapturedRequest): boolean | null {
  const tool = request.prefix.tools.find((entry) => entry.includes(BROWSER_DEBUG));
  if (tool === undefined) return null;
  expect(tool).toMatch(/"failed_request","download"/u);
  return tool.includes('"failed_request","download","request"');
}

/**
 * A result too large to show whole reaches history as its view, rendered
 * once when it arrived. One in the format sessions carried before the partial
 * marker and listed reader, one in the current format.
 */
const CUT_RESULT_ID = "77777777-7777-4777-8777-777777777777";
const CUT_HEAD = "row ".repeat(9_000);
const CUT_VIEWS = {
  "earlier format": `${CUT_HEAD}\n[Opengeni: this tool result is 68818 bytes, more than the 40000 bytes one result may show, so it is stored whole. Shown above: bytes 0 to 36000. Read on with tool_result_read {"resultId":"${CUT_RESULT_ID}","offset":36000}; load tool_result_read by that exact name with tool search first.]`,
  "current format": storedToolResultView({
    text: "row ".repeat(17_205),
    stored: {
      resultId: CUT_RESULT_ID,
      byteSize: 68_820,
      sandboxPath: null,
    },
    inlineMaxBytes: 40_000,
    readers: { reader: "listed", shell: false },
    shape: "head",
  }).text,
} as const;

export const TRANSITIONS: readonly Transition[] = [
  { name: "an ordinary next turn" },
  { name: "the first goal is set", after: { goal: "active" } },
  { name: "the goal is paused", before: { goal: "active" }, after: { goal: "paused" } },
  { name: "the goal is resumed", before: { goal: "paused" }, after: { goal: "active" } },
  { name: "the goal is completed", before: { goal: "active" }, after: { goal: "completed" } },
  {
    name: "a goal continuation wakes the chat",
    before: { goal: "active" },
    trigger: { kind: "goal_continuation" },
  },
  { name: "a scheduled run wakes the chat", trigger: { kind: "scheduled", text: "Daily check." } },
  { name: "a recorded voice call hands off to the chat", trigger: CALL_HANDOFF },
  { name: "a voice call ends and hands its last words to the chat", trigger: ENDED_CALL_HANDOFF },
  {
    name: "a child session's result wakes the chat",
    trigger: { kind: "child_result", text: "The report is ready." },
  },
  {
    name: "a file is attached",
    trigger: { kind: "message", text: "Read this.", attachment: true },
  },
  { name: "the chat is compacted", act: (chat) => chat.compact(), conversationResets: true },
  { name: "a Connected Machine is attached", after: { machineAttached: true } },
  {
    name: "the Connected Machine is detached",
    before: { machineAttached: true },
    after: { machineAttached: false },
  },
  { name: "the turn's attempt restarts", act: (chat) => chat.restartAttempt() },
  // Every provider caches per model, so a switch starts a new cache whatever
  // the request says; the system prompt and tools must still not change.
  { name: "the model changes within the provider", after: { model: 1 }, conversationResets: true },
  { name: "another account of the provider serves the turn", after: { credential: "second" } },
  { name: "a connector is connected", after: { connectors: ["customer-crm"] } },
  {
    name: "a connector is disconnected",
    before: { connectors: ["customer-crm"] },
    after: { connectors: [] },
  },
  { name: "tool search was used", after: { toolRouterInHistory: true } },
  {
    name: "the person answers the agent's question with an optional server's eager tool",
    before: { optionalEagerServer: true },
    trigger: { kind: "answer", text: "Yes, go ahead." },
  },
  { name: "a Skill is installed", after: { skills: ["release-notes", "incident-review"] } },
  { name: "the last Skill is removed", after: { skills: [] } },
  { name: "workspace governance changes", after: { governance: "Write in plain Norwegian." } },
  { name: "the agent's instructions are edited", after: { agentInstructions: "Ship carefully." } },
  {
    name: "the session's instructions are edited",
    after: { sessionInstructions: "Track the migration and its rollback." },
  },
  { name: "the session's instructions are removed", after: { sessionInstructions: null } },
  { name: "the chat gets a title", before: { titled: false }, after: { titled: true } },
  { name: "the chat is switched to work unattended", after: { unattendedNow: true } },
  { name: "full access is turned on", after: { permissionMode: "full_access" } },
  {
    name: "full access is turned off",
    before: { permissionMode: "full_access" },
    after: { permissionMode: "approvals" },
  },
  {
    name: "full access ends where nobody can confirm a change",
    before: { permissionMode: "full_access" },
    after: { permissionMode: "nobody_confirms" },
  },
  { name: "the workspace turns off agent questions", after: { humanInputEnabled: false } },
  { name: "the workspace turns Knowledge learning off", after: { knowledgeLearning: "off" } },
];

/**
 * Known breaks, each with the change that fixes it. A listed case is expected
 * to fail; once its fix lands the case passes, `test.failing` fails, and the
 * entry must be removed. Never add an entry to make a new change pass.
 */
const KNOWN_BREAKS: Readonly<Record<string, string>> = {};

/**
 * Accepted changes: the request follows a real change in what the agent can
 * do, at the cost of one cold request when it happens. Each is rare enough
 * that a stable prefix is not worth offering a capability the turn lacks.
 * They are not open bugs. An entry here is a design decision: add one only
 * with that decision recorded, and remove it when the design changes.
 */
const ACCEPTED_CHANGES: Readonly<Record<string, string>> = {
  // Background-command tools follow whether this turn has compute (#3516), so
  // attaching a machine adds them. Detaching it keeps them listed.
  "a Connected Machine is attached": "background-command tools follow compute",
};

/** How a case is expected to end: passing, a known break or an accepted change. */
function expectedBreak(...names: string[]): string | undefined {
  for (const name of names) {
    if (KNOWN_BREAKS[name]) return `known break: ${KNOWN_BREAKS[name]}`;
    if (ACCEPTED_CHANGES[name]) return `accepted change: ${ACCEPTED_CHANGES[name]}`;
  }
  return undefined;
}

function firstDifference(previous: readonly string[], next: readonly string[]) {
  for (let index = 0; index < previous.length; index++) {
    if (previous[index] !== next[index]) return index;
  }
  return -1;
}

function clip(text: string | undefined, at = 0) {
  if (text === undefined) return "(missing)";
  const start = Math.max(0, at - 80);
  return `${start ? "…" : ""}${text.slice(start, at + 240)}${text.length > at + 240 ? "…" : ""}`;
}

function charDifference(a: string, b: string) {
  let index = 0;
  while (index < a.length && a[index] === b[index]) index++;
  return index;
}

/** Every way `next` fails to repeat `previous`, in plain words. */
export function prefixBreaks(
  previous: CapturedRequest,
  next: CapturedRequest,
  options: { conversationResets?: boolean } = {},
): string[] {
  const breaks: string[] = [];
  if (previous.prefix.system !== next.prefix.system) {
    const at = charDifference(previous.prefix.system, next.prefix.system);
    breaks.push(
      `system prompt changed at character ${at}:\n  before: ${clip(previous.prefix.system, at)}\n  after:  ${clip(next.prefix.system, at)}`,
    );
  }
  const tools = firstDifference(previous.prefix.tools, next.prefix.tools);
  if (tools >= 0 || previous.prefix.tools.length !== next.prefix.tools.length) {
    const names = (list: readonly string[]) =>
      list.map((tool) => {
        const parsed = JSON.parse(tool) as {
          name?: string;
          type?: string;
          function?: { name?: string };
        };
        return parsed.name ?? parsed.function?.name ?? parsed.type ?? "?";
      });
    const before = new Set(names(previous.prefix.tools));
    const after = new Set(names(next.prefix.tools));
    const added = [...after].filter((name) => !before.has(name));
    const removed = [...before].filter((name) => !after.has(name));
    breaks.push(
      `tools changed at position ${tools >= 0 ? tools : previous.prefix.tools.length}` +
        (added.length ? `; added ${added.join(", ")}` : "") +
        (removed.length ? `; removed ${removed.join(", ")}` : "") +
        (!added.length && !removed.length && tools >= 0
          ? `:\n  before: ${clip(previous.prefix.tools[tools])}\n  after:  ${clip(next.prefix.tools[tools])}`
          : ""),
    );
  }
  if (!options.conversationResets) {
    const items = firstDifference(previous.prefix.items, next.prefix.items);
    if (items >= 0) {
      const before = previous.prefix.items[items]!;
      const after = next.prefix.items[items];
      const at = after === undefined ? 0 : charDifference(before, after);
      breaks.push(
        `conversation item ${items} of ${previous.prefix.items.length} changed:\n  before: ${clip(before, at)}\n  after:  ${clip(after, at)}`,
      );
    }
  }
  return breaks;
}

async function runTransition(wire: Wire, transition: Transition) {
  const chat = prefixChat(wire);
  const before: SessionState = { ...INITIAL_STATE, ...transition.before };
  // Three turns before the transition, so the compared request carries a
  // conversation of earlier turns, not only the first message. Each takes
  // screenshots and reads a large output; the third follows a long pause, so
  // some images are already omitted: every transition must also keep history
  // images, omission notes and whole tool output in place.
  await chat.turn(before, { kind: "message", text: "Hello.", paste: "Log entry\n".repeat(31) });
  for (let index = 0; index < 6; index++) chat.addToolImage(`call-shot-1-${index}`);
  chat.addToolResult("call-read-1", "exec_command", "line 1\n".repeat(2_000));
  await chat.turn(before, MESSAGE);
  for (let index = 0; index < 6; index++) chat.addToolImage(`call-shot-2-${index}`);
  chat.addToolResult("call-read-2", "exec_command", "line 2\n".repeat(2_000));
  chat.wait(31 * 60_000);
  await chat.turn(before, MESSAGE);
  chat.addToolResult("call-read-3", "exec_command", "line 3\n".repeat(2_000));
  expect(chat.requests.at(-1)!.prefix.items.join("\n")).toContain("An earlier image was omitted");
  chat.transition(transition.name);
  transition.act?.(chat);
  await chat.turn({ ...before, ...transition.after }, transition.trigger ?? MESSAGE);
  const transitioned = chat.requests.findIndex((request) => request.transition === transition.name);
  expect(transitioned).toBeGreaterThan(0);
  return prefixBreaks(chat.requests[transitioned - 1]!, chat.requests[transitioned]!, transition);
}

test("local chat engine: warm turns only append the new input to the native conversation", async () => {
  const { Session, requestSchema } = await import("../../../scripts/local-engines/protocol");
  const chat = prefixChat(WIRES.find((w) => w.name === "chat-completions")!);
  await chat.turn(INITIAL_STATE, MESSAGE);
  await chat.turn(INITIAL_STATE, { kind: "message", text: "Second request" });
  const inputs: string[] = [];
  const session = new Session(
    () => ({
      send: async (text) => {
        inputs.push(text);
        return { text: `reply ${inputs.length}` };
      },
      close() {},
    }),
    "",
  );
  try {
    for (const request of chat.requests) {
      const { messages, tools } = requestSchema.parse(request.body);
      while (messages[0]?.role === "system" || messages[0]?.role === "developer") messages.shift();
      if (inputs.length) expect(session.follows(messages)).toBe(true);
      await session.step(messages, tools, new AbortController().signal);
    }
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("Second request");
    expect(inputs[1]).not.toContain("What is the status?");
  } finally {
    session.close();
  }
});

// Responses wires send the system prompt as the conversation's first item.
function systemPrompt(request: CapturedRequest) {
  return request.prefix.system === "null" ? request.prefix.items[0]! : request.prefix.system;
}

test("app data audiences: earlier tools keep their shapes; app_data_set_audience is the one addition", async () => {
  // app_sql_enable is exactly as the release before audiences listed it.
  expect(await apiToolDefinition("app_sql_enable")).toEqual(BEFORE_AUDIENCES.app_sql_enable!);
  // app_data_define_collection keeps its name and parameters (name, action
  // and confirm, accessMode optional and "Required for upsert.", the compact
  // badge, their requiredness); only its description says how a shared sync
  // reaches a members-only collection.
  const collectionBefore = BEFORE_AUDIENCES.app_data_define_collection as unknown as ToolDefinition;
  const collectionNow = (await apiToolDefinition(
    "app_data_define_collection",
  )) as unknown as ToolDefinition;
  expect(collectionNow.name).toBe(collectionBefore.name);
  expect(collectionNow.parameters).toEqual(collectionBefore.parameters);
  expect(collectionBefore.description).toContain(SHARED_SYNC_BEFORE);
  expect(collectionNow.description).toContain(SHARED_SYNC_NOW);
  expect(collectionNow.description.replace(SHARED_SYNC_NOW, "")).not.toContain("for everyone");
  // The audience has its own tool, which always names its target.
  const setAudience = (await apiToolDefinition(
    "app_data_set_audience",
  )) as unknown as ToolDefinition;
  expect(setAudience.name).toBe(SET_AUDIENCE);
  expect(Object.keys(setAudience.parameters.properties)).toEqual(["siteId", "target", "audience"]);
  expect(setAudience.parameters.required).toEqual(["siteId", "target", "audience"]);
  expect(setAudience.description).toContain(
    "Members still read a connected tool's data only if they may use that tool.",
  );
}, 60_000);

for (const wire of WIRES) {
  describe(`${wire.name}: a request repeats the previous request's prefix`, () => {
    if (wire.name === "anthropic") {
      test("a fresh worker with new instructions preserves Claude's system blocks through retry, resume and checkpoint", async () => {
        const first = Bun.spawn(
          [process.execPath, `${import.meta.dir}/fixtures/anthropic-first-request.ts`],
          {
            stdout: "pipe",
            stderr: "inherit",
          },
        );
        const [data, code] = await Promise.all([new Response(first.stdout).text(), first.exited]);
        expect(code).toBe(0);
        const { epochs, system } = JSON.parse(data) as {
          epochs: Array<[string, SessionPromptEpoch]>;
          system: Array<{ text: string; cache_control?: unknown }>;
        };
        expect(epochs).toHaveLength(1);
        expect(system[0]!.text).toContain("Earlier release 🧭");
        expect(system[0]!.cache_control).toBeDefined();
        expect(system[1]!.text).toContain(INITIAL_STATE.sessionInstructions!);
        expect(epochs[0]![1].anthropicSystemSplit).toBe(system[0]!.text.length);
        const chat = prefixChat(wire, { epochs: new Map(epochs) });
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        await chat.turn(INITIAL_STATE, MESSAGE, { checkpoint: true });
        expect(chat.requests).toHaveLength(3);
        for (const request of chat.requests) {
          const blocks = request.body.system as typeof system;
          expect(blocks.map((block) => block.text.length)).toEqual(
            system.map((block) => block.text.length),
          );
          expect(JSON.stringify(blocks)).toBe(JSON.stringify(system));
        }
        chat.compact();
        await chat.turn(INITIAL_STATE, MESSAGE);
        expect(systemPrompt(chat.requests.at(-1)!)).not.toContain("Earlier release 🧭");
      }, 60_000);
    }
    for (const transition of TRANSITIONS) {
      const known = expectedBreak(`${wire.name}: ${transition.name}`, transition.name);
      const run = known ? test.failing : test;
      run(
        `after ${transition.name}${known ? ` (${known})` : ""}`,
        async () => {
          expect(await runTransition(wire, transition)).toEqual([]);
        },
        60_000,
      );
    }
    test("a tool that goes and comes back, also reworded, never changes the tool list before the next epoch", async () => {
      const QUESTION_TOOL = "request_human_input";
      const EARLIER = "Ask the person. (an earlier release's text)";
      const epochs = new Map<string, SessionPromptEpoch>();
      const chat = prefixChat(wire, { epochs });
      const off = { ...INITIAL_STATE, humanInputEnabled: false };
      await chat.turn(INITIAL_STATE, MESSAGE);
      const rendered = sentTool(chat.requests.at(-1)!, QUESTION_TOOL)!;
      expect(rendered).toBeDefined();
      // The chat's epoch was stored by a release that worded the tool otherwise,
      // so this release's text for it is changed text.
      for (const [key, epoch] of epochs) {
        const tools = (JSON.parse(epoch.tools) as PromptEpochTool[]).map((tool) =>
          tool.name === QUESTION_TOOL ? { ...tool, description: EARLIER } : tool,
        );
        epochs.set(key, { ...epoch, tools: JSON.stringify(tools) });
      }
      await chat.turn(INITIAL_STATE, MESSAGE);
      const first = chat.requests.length - 1;
      expect(sentTool(chat.requests[first]!, QUESTION_TOOL)).toContain(EARLIER);
      await chat.turn(off, MESSAGE); // gone
      await chat.turn(off, MESSAGE); // still gone
      await chat.turn(INITIAL_STATE, MESSAGE); // back, with this release's text
      await chat.turn(off, MESSAGE); // gone again
      for (let index = first + 1; index < chat.requests.length; index++) {
        expect(prefixBreaks(chat.requests[index - 1]!, chat.requests[index]!)).toEqual([]);
      }
      const kept = chat.requests.at(-1)!.prefix.tools;

      // Another model starts its own epoch, which never held the tool; the
      // first model's epoch still does when the chat switches back. A provider
      // with one model stays in the same epoch.
      await chat.turn({ ...off, model: 1 }, MESSAGE);
      if (wire.modelIds[1] !== wire.modelIds[0]) {
        expect(sentTool(chat.requests.at(-1)!, QUESTION_TOOL)).toBeUndefined();
      } else {
        expect(chat.requests.at(-1)!.prefix.tools).toEqual(kept);
      }
      await chat.turn(off, MESSAGE);
      expect(chat.requests.at(-1)!.prefix.tools).toEqual(kept);

      // Compaction starts the next epoch: the tool leaves the list, and comes
      // back with this release's text.
      chat.compact();
      await chat.turn(off, MESSAGE);
      expect(sentTool(chat.requests.at(-1)!, QUESTION_TOOL)).toBeUndefined();
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(sentTool(chat.requests.at(-1)!, QUESTION_TOOL)).toBe(rendered);
    }, 60_000);
    test("permission mode: one appended line when the chat starts, when it changes and after a compaction", async () => {
      const chat = prefixChat(wire);
      const modes = [
        "approvals",
        "approvals",
        "nobody_confirms",
        "full_access",
        "full_access",
        "nobody_confirms",
        "nobody_confirms",
        "approvals",
      ] as const;
      for (const permissionMode of modes) {
        await chat.turn({ ...INITIAL_STATE, permissionMode }, MESSAGE);
      }
      for (let index = 1; index < chat.requests.length; index++) {
        expect(prefixBreaks(chat.requests[index - 1]!, chat.requests[index]!)).toEqual([]);
      }
      const lines = () =>
        chat.requests
          .at(-1)!
          .prefix.items.join("\n")
          .match(/\[Opengeni permissions\] (?:Approvals are on|Full access is (?:on|off))/g);
      expect(lines()).toEqual([
        "[Opengeni permissions] Approvals are on",
        "[Opengeni permissions] Full access is on",
        "[Opengeni permissions] Full access is off",
        "[Opengeni permissions] Approvals are on",
      ]);
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(lines()).toEqual(["[Opengeni permissions] Approvals are on"]);
    }, 60_000);
    test("recorded calls: the notice is one new item once per chat, and the recording tools are never listed", async () => {
      const chat = prefixChat(wire);
      const noticeMarker = "[Opengeni recordings]";
      const referenceMarker = "[Opengeni recording reference]";
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, CALL_HANDOFF);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, { ...CALL_HANDOFF, atMs: 245_000 });
      for (let index = 1; index < chat.requests.length; index++) {
        expect(prefixBreaks(chat.requests[index - 1]!, chat.requests[index]!)).toEqual([]);
      }
      const last = chat.requests.at(-1)!.prefix.items.join("\n");
      expect(last.split(noticeMarker)).toHaveLength(2);
      expect(last.split(referenceMarker)).toHaveLength(3);
      expect(last).toContain(`04:05 into voice call recording ${CALL_RECORDING_ID}`);
      // Registered behind the router for the person's turns, never listed.
      expect(chat.recordingTools()).toContain("recording_frames");
      for (const request of chat.requests) {
        expect(request.prefix.tools.join("\n")).not.toContain("recording_audio");
        expect(request.prefix.tools.join("\n")).not.toContain("recording_frames");
      }
    }, 60_000);
    if (wire.name === "codex-subscription") {
      test("recording media: a recovered pre-audio subscription turn keeps its original tools", async () => {
        const chat = prefixChat({ ...wire, modelIds: ["codex/gpt-6.3-astra", wire.modelIds[1]] });
        // The fixture's actual subscription definition before recording audio.
        const acceptedDefinitionVersion =
          "sha256:9f14925d719d2dabf9c22af5c767a67867e8d7adc2ac2befa8162777e4f9e7d4";
        await chat.turn(INITIAL_STATE, CALL_HANDOFF, { acceptedDefinitionVersion });
        expect(chat.recordingTools()).not.toContain("recording_audio");
        await chat.turn(INITIAL_STATE, MESSAGE, { acceptedDefinitionVersion, resume: true });
        expect(chat.recordingTools()).not.toContain("recording_audio");
        expect(chat.requests.at(-1)!.prefix.items.join("\n")).not.toContain("recording_audio");
        await chat.turn(INITIAL_STATE, MESSAGE);
        expect(chat.recordingTools()).toContain("recording_audio");
        for (let i = 1; i < chat.requests.length; i++)
          expect(prefixBreaks(chat.requests[i - 1]!, chat.requests[i]!)).toEqual([]);
      }, 60_000);
    }
    if (wire.name === "codex-subscription" || wire.name === "openai") {
      test("recording media: inherited audio keeps its original projection when subscription audio arrives", async () => {
        const codex = wire.name === "codex-subscription";
        const chat = prefixChat(
          codex ? { ...wire, modelIds: ["codex/gpt-6.3-astra", wire.modelIds[1]] } : wire,
          { directOpenAi: true },
        );
        const args = { recordingId: CALL_RECORDING_ID, from: "1:30", to: "1:45" };
        await chat.turn(INITIAL_STATE, MESSAGE);
        await chat.addRecordingAudio("legacy-retained", args, { legacy: true });
        await chat.addRecordingAudio("legacy-inline", args, { legacy: true, inline: true });
        await chat.turn(INITIAL_STATE, MESSAGE);
        const previous = chat.requests.at(-1)!;
        const inherited = previous.prefix.items.join("\n");
        if (codex) {
          expect(inherited).toContain(
            "this model cannot take audio input here, so it is not included.",
          );
          expect(inherited).toContain(
            "[File content omitted because the selected model does not support this file type.]",
          );
          expect(inherited).not.toContain(MP3_BASE64);
        } else expect(inherited.match(/"type":"input_audio"/gu)).toHaveLength(2);
        await chat.addRecordingAudio("fresh-retained", args);
        await chat.addRecordingAudio("fresh-inline", args, { inline: true });
        await chat.turn(INITIAL_STATE, MESSAGE);
        const current = chat.requests.at(-1)!;
        expect(prefixBreaks(previous, current)).toEqual([]);
        const added = current.prefix.items.slice(previous.prefix.items.length).join("\n");
        expect(added.match(/"type":"input_audio"/gu)).toHaveLength(2);
        expect(added).not.toContain("recording-excerpt-v2");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true, checkpoint: true });
        const checkpoint = chat.requests.at(-1)!;
        expect(checkpoint).not.toBe(current);
        expect(prefixBreaks(current, checkpoint)).toEqual([]);
        expect(checkpoint.prefix.items.join("\n").match(/"type":"input_audio"/gu)).toHaveLength(
          codex ? 2 : 4,
        );
      }, 60_000);
    }
    test("recording media: dictations, fetched excerpts and omitted frames keep every earlier item, and expiry changes an excerpt once", async () => {
      // Exercise both proven routes, including the real subscription catalog.
      const codex = wire.name === "codex-subscription";
      const chat = prefixChat(
        codex ? { ...wire, modelIds: ["codex/gpt-6.3-astra", wire.modelIds[1]] } : wire,
        { directOpenAi: true },
      );
      const recordingId = CALL_RECORDING_ID;
      const dictationId = "99999999-9999-4999-8999-999999999999";
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, CALL_HANDOFF);
      const hears = chat.recordingTools().includes("recording_audio");
      expect(hears).toBe(wire.name === "openai" || codex);
      // The real recording tools, on the chat's in-memory call recording.
      await chat.addRecordingFrames("call-frames-1", {
        recordingId,
        from: "1:35",
        to: "1:45",
        everySeconds: 5,
      });
      if (hears) {
        await chat.addRecordingAudio("call-audio-1", { recordingId, from: "1:30", to: "1:45" });
      }
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      // A dictated message: its reference joins the turn as a new item where
      // the model can hear it; elsewhere it stays plain text.
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, {
        kind: "message",
        text: "Is this the right part?",
        dictations: [{ recordingId: dictationId, durationMilliseconds: 4_200 }],
      });
      const dictated = chat.requests.at(-1)!.prefix.items.join("\n");
      if (hears) expect(dictated).toContain(dictationId);
      else expect(dictated).not.toContain(dictationId);
      for (let index = 1; index < chat.requests.length; index++) {
        expect(prefixBreaks(chat.requests[index - 1]!, chat.requests[index]!)).toEqual([]);
      }
      const kept = chat.requests.at(-1)!.prefix.items.join("\n");
      // The kept bytes, in each wire's own form (a data URL or inline data).
      expect(kept).toContain("/9j/");
      if (hears) {
        expect(kept).toContain(MP3_BASE64);
        expect(kept).toContain('"type":"input_audio"');
        expect(kept).toContain('"audio_url":"data:audio/mpeg;base64,');
      }

      // Many more frames: after an idle gap the oldest are omitted in a
      // batch, each result's first omitted frame becoming one note that says
      // how to fetch it again.
      for (const [turn, from, to] of [
        [2, "0:20", "0:35"],
        [3, "0:40", "0:55"],
        [4, "1:00", "1:15"],
      ] as const) {
        await chat.addRecordingFrames(`call-frames-${turn}`, {
          recordingId,
          from,
          to,
          everySeconds: 5,
        });
      }
      chat.wait(10 * 60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const omitted = chat.requests.at(-1)!.prefix.items.join("\n");
      expect(omitted).toContain("To see these frames again, call recording_frames with");
      const beforeExpiry = chat.requests.length;
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(prefixBreaks(chat.requests[beforeExpiry - 1]!, chat.requests[beforeExpiry]!)).toEqual(
        [],
      );

      // Retention passes: each kept excerpt becomes its short note once...
      chat.expireRecordingExcerpts();
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const expired = chat.requests.at(-1)!.prefix.items.join("\n");
      expect(expired).not.toContain("/9j/");
      expect(expired).not.toContain(MP3_BASE64);
      expect(expired).toMatch(
        /\[Frame [0-9a-f-]{36} is no longer kept\. If its recording is still kept, fetch that stretch from it again\.\]/u,
      );
      if (hears) {
        expect(expired).toMatch(
          /\[Audio excerpt [0-9a-f-]{36} is no longer kept\. If its recording is still kept, fetch that stretch from it again\.\]/u,
        );
      }
      // ...and never changes again.
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.wait(10 * 60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const settled = chat.requests.slice(-3);
      expect(prefixBreaks(settled[0]!, settled[1]!)).toEqual([]);
      expect(prefixBreaks(settled[1]!, settled[2]!)).toEqual([]);
      for (const request of chat.requests) {
        expect(request.prefix.tools.join("\n")).not.toContain("recording_audio");
        expect(request.prefix.tools.join("\n")).not.toContain("recording_frames");
      }
    }, 60_000);
    test("a fifth paste and lower and higher thresholds preserve every previous wire item", async () => {
      const chat = prefixChat(wire);
      const paste = "Log entry\n".repeat(31);
      for (const factor of [1, 1, 1, 1, 1, 0.5, 2]) {
        const previous = chat.requests.at(-1);
        await chat.turn(
          INITIAL_STATE,
          factor === 1 ? { kind: "message", text: "Read this", paste } : MESSAGE,
          { pasteBudget: paste.length * factor },
        );
        const next = chat.requests.at(-1)!;
        if (previous) expect(prefixBreaks(previous, next)).toEqual([]);
        expect(next.prefix.items.join("\n")).not.toContain("opengeni_attachment_occurrence");
      }
      const text = chat.requests.at(-1)!.prefix.items.join("\n");
      expect(text.split("[End of pasted text]")).toHaveLength(5);
      expect(text).toContain("too long to show here in full");
    }, 60_000);
    test("material gaps are covered once in the stable system prompt, not per turn", async () => {
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Check the integration." });
      await chat.turn(INITIAL_STATE, MESSAGE);
      const previous = chat.requests.at(-2)!;
      const next = chat.requests.at(-1)!;
      expect(prefixBreaks(previous, next)).toEqual([]);
      const rule = "If a gap or substitution changes what the user can rely on";
      expect(systemPrompt(next)).toContain(rule);
      expect([next.prefix.system, ...next.prefix.items].join("\n").split(rule)).toHaveLength(2);
    }, 60_000);
    test("an edit of the session's instructions reaches the next request as an appended item", async () => {
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Start." });
      const edited = "Track the migration and its rollback.";
      await chat.turn({ ...INITIAL_STATE, sessionInstructions: edited }, MESSAGE);
      const previous = chat.requests.at(-2)!;
      const next = chat.requests.at(-1)!;
      expect(prefixBreaks(previous, next)).toEqual([]);
      expect(systemPrompt(next)).toContain(INITIAL_STATE.sessionInstructions!);
      expect(systemPrompt(next)).not.toContain(edited);
      expect(next.prefix.items.join("\n")).toContain(edited);
      // Compaction folds it into the next epoch's system prompt.
      chat.compact();
      await chat.turn({ ...INITIAL_STATE, sessionInstructions: edited }, MESSAGE);
      const compacted = chat.requests.at(-1)!;
      expect(systemPrompt(compacted)).toContain(edited);
      expect(systemPrompt(compacted)).not.toContain(INITIAL_STATE.sessionInstructions!);
      expect(compacted.prefix.items.join("\n")).not.toContain("<opengeni_session_instructions>");
    }, 60_000);
    test("a new child capacity explanation appends without changing a delivered notice", async () => {
      const chat = prefixChat(wire);
      const before =
        "Worker is blocked: no Codex subscription has capacity and no reset time is known.";
      const after = "The Codex account “Primary” needs a new sign-in. An admin must reconnect it.";
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Check on the worker." });
      await chat.turn(INITIAL_STATE, {
        kind: "child_capacity_wait",
        noticeId: "old-wait",
        summary: before,
      });
      await chat.turn(INITIAL_STATE, {
        kind: "child_capacity_wait",
        noticeId: "new-wait",
        summary: after,
      });
      const previous = chat.requests.at(-2)!;
      const next = chat.requests.at(-1)!;
      expect(prefixBreaks(previous, next)).toEqual([]);
      expect(next.prefix.items.join("\n")).toContain(before);
      expect(next.prefix.items.join("\n")).toContain(after);
    }, 60_000);
    test("a child capacity notice about a model that isn't allowed appends after a delivered one", async () => {
      // A worker's wait first told as a busy pool, then found to be about a
      // model the workspace does not allow: the second notice is a new item
      // and the first stays exactly as it was sent. Both texts are the ones
      // a worker's parent really receives.
      const chat = prefixChat(wire);
      const worker = "11111111-1111-4111-8111-111111111111";
      const notice = (waitReason: string) =>
        childWaitingCapacitySummary(
          worker,
          {
            type: "child_waiting_capacity",
            childSessionId: worker,
            childTurnId: "22222222-2222-4222-8222-222222222222",
            provider: "codex",
            nextCheckAt: "2026-12-19T22:15:00.000Z",
            resetsAt: null,
          },
          capacityWaitParentExplanation(waitReason, "Codex"),
          { waitReason },
        );
      const before = notice("no_eligible_capacity");
      const after = notice("model_not_allowed");
      expect(before).toContain("no reset time is known");
      expect(after).toContain("This model is not allowed");
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Check on the worker." });
      await chat.turn(INITIAL_STATE, {
        kind: "child_capacity_wait",
        noticeId: "busy-pool",
        summary: before,
      });
      await chat.turn(INITIAL_STATE, {
        kind: "child_capacity_wait",
        noticeId: "model-not-allowed",
        summary: after,
      });
      const previous = chat.requests.at(-2)!;
      const next = chat.requests.at(-1)!;
      expect(prefixBreaks(previous, next)).toEqual([]);
      expect(next.prefix.items.join("\n")).toContain(before);
      expect(next.prefix.items.join("\n")).toContain(after);
    }, 60_000);
    test("a later compaction keeps the system prompt while its kept update batches change", async () => {
      // Each compaction keeps only the newest messages. Here the oldest one it
      // keeps is an update batch, and it is a different batch each time; the
      // context channels stay the same. The system prompt must not follow
      // the batches.
      const chat = prefixChat(wire);
      const update = (n: number): TurnTrigger => ({
        kind: "agent_message",
        text: `Owner update ${n}: keep the migration plan current.`,
        updateId: `88888888-8888-4888-8888-${String(n).padStart(12, "0")}`,
      });
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
      await chat.turn(INITIAL_STATE, update(1));
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.compact({ keepNewest: 2 });
      await chat.turn(INITIAL_STATE, update(2));
      await chat.turn(INITIAL_STATE, MESSAGE);
      const previous = chat.requests.at(-1)!;
      chat.compact({ keepNewest: 2 });
      await chat.turn(INITIAL_STATE, MESSAGE);
      const next = chat.requests.at(-1)!;
      // The second compaction kept the newer batch and dropped the older one.
      const sent = (request: CapturedRequest) =>
        [request.prefix.system, ...request.prefix.items].join("\n");
      expect(sent(previous)).toContain("Owner update 1");
      expect(sent(next)).not.toContain("Owner update 1");
      expect(sent(next)).toContain("Owner update 2");
      expect(prefixBreaks(previous, next, { conversationResets: true })).toEqual([]);
    }, 60_000);
    test("older screenshots stay in place while turns follow closely", async () => {
      const chat = prefixChat(wire);
      const screenshots = (turn: number) => {
        for (let index = 0; index < 6; index++) chat.addToolImage(`call-shot-${turn}-${index}`);
      };
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Check the page." });
      screenshots(1);
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      screenshots(2);
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [previous, next] = chat.requests.slice(-2);
      // Twelve images: the next turn would omit a batch, which must wait.
      expect(prefixBreaks(previous!, next!)).toEqual([]);
      expect(next!.prefix.items.join("\n")).not.toContain("An earlier image was omitted");
      // After an idle gap the cache may be gone, so the omission catches up.
      chat.wait(10 * 60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(chat.requests.at(-1)!.prefix.items.join("\n")).toContain(
        "An earlier image was omitted",
      );
    }, 60_000);
    test("a request too large in bytes changes older images once, and later requests only append", async () => {
      const chat = prefixChat(wire);
      const text = (index: number) => chat.requests.at(index)!.prefix.items.join("\n");
      const screenshots = (step: string, count: number) => {
        for (let index = 0; index < count; index++) chat.addToolImage(`call-${step}-${index}`);
      };
      const next = async () => {
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        return prefixBreaks(chat.requests.at(-2)!, chat.requests.at(-1)!);
      };
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Check the page." });
      screenshots("first", 14);
      expect(await next()).toEqual([]);
      expect(text(-1)).not.toContain("An earlier image was omitted");
      expect(chat.noteOlderImages()).toBeGreaterThan(0);
      expect(await next()).not.toEqual([]);
      expect(text(-1)).toContain("An earlier image was omitted");
      // The same request again, as a fresh worker builds it, then more steps.
      expect(await next()).toEqual([]);
      screenshots("second", 14);
      expect(await next()).toEqual([]);
      // Room is made a second time in the same turn.
      expect(chat.noteOlderImages()).toBeGreaterThan(0);
      expect(await next()).not.toEqual([]);
      screenshots("third", 2);
      expect(await next()).toEqual([]);
      chat.wait(60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(prefixBreaks(chat.requests.at(-2)!, chat.requests.at(-1)!)).toEqual([]);
      // After an idle gap the turn's own rule may omit more, but a stored note stays.
      const noted = () =>
        chat.requests.at(-1)!.prefix.items.filter((item) => item.includes("An earlier image was"));
      const stored = noted();
      chat.wait(10 * 60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(noted().slice(0, stored.length)).toEqual(stored);
    }, 60_000);
    // A compaction checkpoint is withheld in place of the next ordinary
    // request and sent on that request's prefix: it must extend the previous
    // request, so the checkpoint reads the cache the chat already warmed.
    // Every wire summarizes on the agent's prefix, Gemini and the other Chat
    // Completions routes through the route's own chat model.
    if (wire.name === "antigravity-subscription") {
      test("a tool result appends to Gemini history under its original call id", async () => {
        const chat = prefixChat(wire);
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        const [before, after] = chat.requests.slice(-2);
        expect(prefixBreaks(before!, after!)).toEqual([]);
        const appended = after!.prefix.items.slice(before!.prefix.items.length).join("\n");
        expect(appended).toContain('"functionCall":{"id":"call-status"');
        expect(appended).toContain('"functionResponse":{"id":"call-status"');
        expect(appended).toContain("Two tasks are open.");
      });
      test("a Gemini checkpoint repeats the previous request and appends only the summary instruction", async () => {
        const chat = prefixChat(wire);
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true, checkpoint: true });
        const [previous, checkpoint] = chat.requests.slice(-2);
        type GeminiBody = {
          model: string;
          project: string;
          request: {
            contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
            systemInstruction?: unknown;
            tools?: unknown[];
            toolConfig?: unknown;
            sessionId: string;
          };
        };
        const before = previous!.body as unknown as GeminiBody;
        const after = checkpoint!.body as unknown as GeminiBody;
        // The whole request but its contents is the previous one: model,
        // account, session, system instruction, declarations, tool choice and
        // generation settings, output limit included. The CLI's trajectory
        // facts (the request id and the step labels) are numbered from the
        // contents, as on every ordinary request, so they follow the longer
        // contents; they are request metadata, not part of the cached prompt.
        const STEP_LABELS = ["inbound_edges", "last_execution_id", "last_step_index", "request_id"];
        const stable = (body: GeminiBody) => {
          const { requestId: _id, ...envelope } = body as GeminiBody & { requestId?: string };
          const {
            contents: _contents,
            labels,
            ...request
          } = body.request as GeminiBody["request"] & {
            labels: Record<string, string>;
          };
          const stableLabels = Object.fromEntries(
            Object.entries(labels).filter(([key]) => !STEP_LABELS.includes(key)),
          );
          return JSON.stringify({ ...envelope, request: { ...request, labels: stableLabels } });
        };
        expect(stable(after)).toBe(stable(before));
        const afterLabels = (after.request as unknown as { labels: Record<string, string> }).labels;
        expect(afterLabels.last_step_index).toBe(String(after.request.contents.length - 1));
        expect((after as unknown as { requestId: string }).requestId).toEndWith(
          `/${after.request.contents.length}`,
        );
        // Same model, account, conversation, system instruction and function
        // declarations; the ordinary tool choice (no tool config) is kept.
        expect(after.model).toBe(before.model);
        expect(after.project).toBe(before.project);
        expect(after.request.sessionId).toBe(before.request.sessionId);
        expect(JSON.stringify(after.request.systemInstruction)).toBe(
          JSON.stringify(before.request.systemInstruction),
        );
        expect(before.request.tools?.length).toBe(1);
        expect(JSON.stringify(after.request.tools)).toBe(JSON.stringify(before.request.tools));
        expect(before.request.toolConfig).toBeUndefined();
        expect(after.request.toolConfig).toBeUndefined();
        // Every content the previous request sent, byte for byte, then the
        // reply it got, the checkpoint prompt and the text-only instruction.
        expect(prefixBreaks(previous!, checkpoint!)).toEqual([]);
        const sent = before.request.contents.length;
        expect(JSON.stringify(after.request.contents.slice(0, sent))).toBe(
          JSON.stringify(before.request.contents),
        );
        const appended = after.request.contents.slice(sent);
        expect(appended.map((content) => content.role)).toEqual(["model", "user", "user"]);
        expect(appended[0]!.parts).toEqual([{ text: `reply ${chat.requests.length - 1}` }]);
        expect(appended[1]!.parts).toEqual([{ text: COMPACTION_PROMPT }]);
        expect(appended[2]!.parts).toEqual([{ text: PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION }]);
      }, 60_000);
    }
    if (wire.name === "chat-completions") {
      test("a Chat Completions checkpoint sends the previous body with only its messages extended", async () => {
        const chat = prefixChat(wire);
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true, checkpoint: true });
        const [previous, checkpoint] = chat.requests.slice(-2);
        const { messages: beforeMessages, ...before } = previous!.body as {
          messages: unknown[];
        } & Record<string, unknown>;
        const { messages: afterMessages, ...after } = checkpoint!.body as {
          messages: unknown[];
        } & Record<string, unknown>;
        // Model, reasoning effort, output cap, cache key, tools, tool choice
        // and stream options: everything but the messages is unchanged.
        expect(JSON.stringify(after)).toBe(JSON.stringify(before));
        expect(before.tools).toBeDefined();
        expect(JSON.stringify(afterMessages.slice(0, beforeMessages.length))).toBe(
          JSON.stringify(beforeMessages),
        );
        expect(afterMessages.slice(beforeMessages.length)).toEqual([
          {
            role: "assistant",
            content: [{ type: "text", text: `reply ${chat.requests.length - 1}` }],
          },
          { role: "user", content: COMPACTION_PROMPT },
          { role: "user", content: PREPARED_COMPACTION_TEXT_ONLY_INSTRUCTION },
        ]);
      }, 60_000);
    }
    if (["codex-subscription", "openai", "azure-openai", "xai-subscription"].includes(wire.name)) {
      test("a Responses checkpoint changes nothing in the previous body but appended input and the answer's settings", async () => {
        const chat = prefixChat(wire);
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
        await chat.turn(INITIAL_STATE, MESSAGE, { resume: true, checkpoint: true });
        const [previous, checkpoint] = chat.requests.slice(-2).map((request) => request.body);
        // How the answer is produced and returned, not what the model reads:
        // the tools stay declared and none may be called.
        const answer = ["max_output_tokens", "tool_choice", "stream", "store"];
        const changed = [...new Set([...Object.keys(previous!), ...Object.keys(checkpoint!)])]
          .filter((key) => JSON.stringify(previous![key]) !== JSON.stringify(checkpoint![key]))
          .filter((key) => !answer.includes(key));
        expect(changed).toEqual(["input"]);
        expect(checkpoint!.tool_choice).toBe("none");
        const before = previous!.input as unknown[];
        expect(JSON.stringify((checkpoint!.input as unknown[]).slice(0, before.length))).toBe(
          JSON.stringify(before),
        );
      }, 60_000);
    }
    for (const [name, earlierPrompt] of [
      ["a compaction checkpoint extends the previous request", false],
      [
        "a compaction checkpoint extends the previous request when the reply holds thinking from an earlier system prompt",
        true,
      ],
    ] as const) {
      const known = expectedBreak(`${wire.name}: ${name}`, name);
      (known ? test.failing : test)(
        `${name}${known ? ` (${known})` : ""}`,
        async () => {
          const chat = prefixChat(wire);
          await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
          await chat.turn(INITIAL_STATE, MESSAGE);
          // The reply called a tool; a new attempt continues that reply.
          // With an earlier prompt, a release changed the system prompt in
          // between, so the reply's earlier thinking records that prompt.
          chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
          if (earlierPrompt) chat.issueThinkingUnderEarlierPrompt();
          await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
          chat.transition(name);
          await chat.turn(INITIAL_STATE, MESSAGE, { resume: true, checkpoint: true });
          const checkpoint = chat.requests.findIndex((request) => request.transition === name);
          expect(checkpoint).toBeGreaterThan(0);
          expect(prefixBreaks(chat.requests[checkpoint - 1]!, chat.requests[checkpoint]!)).toEqual(
            [],
          );
        },
        60_000,
      );
    }
    // A new turn appends to history; it never changes how the previous
    // request sent the reply before it, including that reply's thinking
    // issued under an earlier system prompt (a release in between).
    {
      const name =
        "a new turn extends the previous request when the reply holds thinking from an earlier system prompt";
      const known = expectedBreak(`${wire.name}: ${name}`, name);
      (known ? test.failing : test)(
        `${name}${known ? ` (${known})` : ""}`,
        async () => {
          const chat = prefixChat(wire);
          await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
          await chat.turn(INITIAL_STATE, MESSAGE);
          chat.addToolResult("call-status", "knowledge_search", "Two tasks are open.");
          chat.issueThinkingUnderEarlierPrompt();
          await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
          chat.transition(name);
          await chat.turn(INITIAL_STATE, MESSAGE);
          const next = chat.requests.findIndex((request) => request.transition === name);
          expect(next).toBeGreaterThan(0);
          expect(prefixBreaks(chat.requests[next - 1]!, chat.requests[next]!)).toEqual([]);
        },
        60_000,
      );
    }
    test("a failed batch recovers the completed peer and appends both results on resume", async () => {
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, MESSAGE);
      for (let i = 0; i < 6; i++) chat.addToolImage(`shot-${i}`);
      chat.wait(31 * 60_000);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const before = chat.requests.at(-1)!;
      chat.addToolBatch([
        { callId: "call-read-ok", name: "knowledge_search", output: "Two tasks are open." },
        {
          callId: "call-not-started",
          name: "exec_command",
          output: NOT_STARTED_TOOL_CALL_RESULT_TEXT,
        },
      ]);
      await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
      const resumed = chat.requests.at(-1)!;
      expect(prefixBreaks(before, resumed)).toEqual([]);
      const appended = resumed.prefix.items.slice(before.prefix.items.length).join("\n");
      expect(appended).toContain("Two tasks are open.");
      expect(appended).toContain(NOT_STARTED_TOOL_CALL_RESULT_TEXT);
    }, 60_000);
    test("a cut-off tool call and its notice append after delivered items", async () => {
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolBatch([
        {
          callId: "call-whole",
          name: "exec_command",
          output: CUT_OFF_NOTICE,
          arguments: CUT_OFF_ARGUMENTS,
        },
        {
          callId: "call-cut-off",
          name: "exec_command",
          output: CUT_OFF_NOTICE,
          arguments: CUT_OFF_ARGUMENTS,
        },
      ]);
      await chat.turn(INITIAL_STATE, MESSAGE, { resume: true });
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [before, after, later] = chat.requests.slice(-3) as [
        CapturedRequest,
        CapturedRequest,
        CapturedRequest,
      ];
      expect(before.prefix.items.join("\n")).not.toContain(CUT_OFF_NOTICE);
      expect(prefixBreaks(before, after)).toEqual([]);
      expect(prefixBreaks(after, later)).toEqual([]);
      expect(after.prefix.items.slice(before.prefix.items.length).join("\n")).toContain(
        CUT_OFF_NOTICE,
      );
    }, 60_000);
    test("an answered call appends its handoff without rewriting an earlier call", async () => {
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("earlier-ring", "call_user", "They answered. End this turn now.");
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult(
        "new-ring",
        "call_user",
        "End this turn without repeating the introduction or reason.",
      );
      await chat.turn(INITIAL_STATE, MESSAGE);
      const earlier = chat.requests.at(-2)!;
      const later = chat.requests.at(-1)!;
      expect(prefixBreaks(earlier, later)).toEqual([]);
      expect(earlier.prefix.items.join("\n")).toContain("They answered. End this turn now.");
      expect(later.prefix.items.slice(earlier.prefix.items.length).join("\n")).toContain(
        "without repeating the introduction or reason",
      );
    }, 60_000);
    test("secret_delete's definition and all four results append after delivered items", async () => {
      // The loaded definition (with the erase input) goes through the MCP
      // server's own serializer; each result comes from the real builders.
      const definition = await secretDeleteDefinition();
      expect(definition.description).toBe(SECRET_DELETE_DESCRIPTION);
      const erased = JSON.stringify(secretDeleteErased("Shop login"), null, 2);
      const archived = JSON.stringify(
        secretDeleteArchived("Team login", "the vault's archived items"),
        null,
        2,
      );
      const notErased = JSON.stringify(secretDeleteNotErased("Old login"), null, 2);
      const alreadyArchived = JSON.stringify(secretDeleteAlreadyArchived("Done login"), null, 2);
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolLoad("load-secret-delete", [definition]);
      chat.addToolResult("erase-1", "secret_delete", erased);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("archive-1", "secret_delete", archived);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("archive-2", "secret_delete", notErased);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("archive-3", "secret_delete", alreadyArchived);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third, fourth, fifth] = chat.requests.slice(-5);
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      expect(prefixBreaks(third!, fourth!)).toEqual([]);
      expect(prefixBreaks(fourth!, fifth!)).toEqual([]);
      const appended = second!.prefix.items.slice(first!.prefix.items.length).join("\n");
      expect(appended).toContain(
        "unless it was since archived, moved or copied, saved by reference in a credential profile or schedule",
      );
      // The schema's optional erase flag, however the wire escapes the JSON.
      expect(appended).toMatch(/erase\W+:\W*\{\W*type\W+:\W*boolean/u);
      expect(appended).toContain("erased for good; it can't be restored.");
      expect(third!.prefix.items.slice(second!.prefix.items.length).join("\n")).toContain(
        "A person can restore Team login from the vault's archived items.",
      );
      expect(fourth!.prefix.items.slice(third!.prefix.items.length).join("\n")).toContain(
        "Old login was archived, not erased: it wasn't created in this chat, or since then it was archived, moved",
      );
      expect(fifth!.prefix.items.slice(fourth!.prefix.items.length).join("\n")).toContain(
        "Done login is already archived, so it can't be erased here.",
      );
      // The tools a request declares never change for a loaded tool.
      expect(fifth!.prefix.tools).toEqual(first!.prefix.tools);
    }, 60_000);
    test("app data audiences: a chat with an earlier explicit tool selection repeats its prefix across the release", async () => {
      // Its epoch holds what the release before audiences sent; the chat
      // never gains app_data_set_audience, and every request repeats the
      // earlier one, refusal and all.
      const [key, epoch] = await epochFor(wire, listedAppTools(SELECTION_BEFORE_AUDIENCES));
      const earlier = epochBeforeAudiences(epoch);
      const chat = prefixChat(wire, {
        ...listedAppTools(SELECTION_BEFORE_AUDIENCES),
        epochs: new Map([[key, earlier]]),
      });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("sync-save-1", "app_sync_save", SHARED_SYNC_REFUSAL);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third] = chat.requests;
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      for (const request of [first!, second!, third!]) {
        expect(sentTool(request, SET_AUDIENCE)).toBeUndefined();
        expect(sentTool(request, DEFINE_COLLECTION)).toContain(SHARED_SYNC_BEFORE);
        expect(sentTool(request, DEFINE_COLLECTION)).not.toContain("app_data_set_audience");
        expect(request.prefix.tools).toEqual(first!.prefix.tools);
      }
      expect(second!.prefix.items.slice(first!.prefix.items.length).join("\n")).toContain(
        "must be for workspace members only",
      );
      // The next epoch, after compaction, renders the current text; the
      // selection still has no app_data_set_audience.
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      const fresh = chat.requests.at(-1)!;
      expect(sentTool(fresh, SET_AUDIENCE)).toBeUndefined();
      expect(sentTool(fresh, DEFINE_COLLECTION)).toContain(SHARED_SYNC_NOW);
    }, 60_000);
    test("app data audiences: a chat following the default tools gets app_data_set_audience appended once", async () => {
      // Before the release, a chat that follows the defaults had that
      // release's defaults, as a chat that chose exactly them has. Its first
      // request after the release repeats the stored epoch's tools byte for
      // byte, in order, and appends app_data_set_audience; nothing else
      // changes.
      const [key, epoch] = await epochFor(wire, listedAppTools(DEFAULTS_BEFORE_AUDIENCES));
      const earlier = epochBeforeAudiences(epoch);
      const previous = prefixChat(wire, {
        ...listedAppTools(DEFAULTS_BEFORE_AUDIENCES),
        epochs: new Map([[key, earlier]]),
      });
      await previous.turn(INITIAL_STATE, MESSAGE);
      const before = previous.requests[0]!;
      const chat = prefixChat(wire, {
        ...listedAppTools("workspace_default"),
        epochs: new Map([[key, earlier]]),
      });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("sync-save-1", "app_sync_save", SHARED_SYNC_REFUSAL);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third] = chat.requests;
      expect(prefixBreaks(before, first!)).toEqual([
        `tools changed at position ${before.prefix.tools.length}; added ${SET_AUDIENCE}`,
      ]);
      expect(first!.prefix.tools.slice(0, -1)).toEqual(before.prefix.tools);
      expect(first!.prefix.tools.at(-1)).toBe(sentTool(first!, SET_AUDIENCE));
      expect(sentTool(first!, DEFINE_COLLECTION)).toContain(SHARED_SYNC_BEFORE);
      // Later requests repeat it, with the tool where it was appended.
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      expect(second!.prefix.items.slice(first!.prefix.items.length).join("\n")).toContain(
        "must be for workspace members only",
      );
      // The next epoch renders this release's tools in their own order.
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      const fresh = chat.requests.at(-1)!;
      const names = fresh.prefix.tools.map(sentToolName);
      expect(names.indexOf(SET_AUDIENCE)).toBe(names.indexOf(DEFINE_COLLECTION) + 1);
      expect(sentTool(fresh, DEFINE_COLLECTION)).toContain(SHARED_SYNC_NOW);
    }, 60_000);
    test("app data audiences: with tool search, app_data_set_audience reaches a chat only when loaded, after delivered items", async () => {
      // Deferred tools are not in the request: a chat that follows the
      // defaults sends what a chat without the new tool sends.
      const configs = { firstPartyToolConfigs: apiToolConfigs() } as const;
      const without = prefixChat(wire, {
        ...configs,
        firstPartyMcpTools: SELECTION_BEFORE_AUDIENCES,
      });
      await without.turn(INITIAL_STATE, MESSAGE);
      const chat = prefixChat(wire, { ...configs, firstPartyMcpTools: "workspace_default" });
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(prefixBreaks(without.requests[0]!, chat.requests[0]!)).toEqual([]);
      expect(sentTool(chat.requests[0]!, SET_AUDIENCE)).toBeUndefined();
      // Tools loaded before the release replay as loaded; the refusal and a
      // later load of app_data_set_audience append after them.
      chat.addToolLoad("load-app-data-before", [
        BEFORE_AUDIENCES.app_sql_enable!,
        BEFORE_AUDIENCES.app_data_define_collection!,
      ]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("sync-save-1", "app_sync_save", SHARED_SYNC_REFUSAL);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolLoad("load-set-audience", [await apiToolDefinition("app_data_set_audience")]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const requests = chat.requests;
      for (let at = 1; at < requests.length; at++)
        expect(prefixBreaks(requests[at - 1]!, requests[at]!)).toEqual([]);
      for (const request of requests)
        expect(request.prefix.tools).toEqual(requests[0]!.prefix.tools);
      const [, loadedBefore, refused, loaded] = requests;
      const added = (request: CapturedRequest, earlier: CapturedRequest) =>
        request.prefix.items.slice(earlier.prefix.items.length).join("\n");
      expect(added(loadedBefore!, requests[0]!)).toContain(SHARED_SYNC_BEFORE);
      expect(added(refused!, loadedBefore!)).toContain("must be for workspace members only");
      const audienceLoad = added(loaded!, refused!);
      expect(audienceLoad).toContain("app_data_set_audience");
      expect(audienceLoad).toContain("widening to app only while the target is empty");
    }, 60_000);
    test("automations that interrupt: a chat whose tools are listed repeats its prefix across the release", async () => {
      // One more value for a field they have only widens the tools, so the
      // epoch keeps sending what the release before sent.
      const listed = { lazyToolSearch: false, firstPartyToolConfigs: scheduleToolConfigs() };
      const [key, epoch] = await epochFor(wire, listed);
      const stored = JSON.parse(epoch.tools) as PromptEpochTool[];
      const earlier = stored.map((tool) =>
        SCHEDULE_TOOLS_WITH_INTERRUPT.includes(tool.name) ? beforeInterrupt(tool) : tool,
      );
      // No other tool carries it.
      expect(JSON.stringify(earlier)).not.toContain(INTERRUPT_CHOICE);
      const chat = prefixChat(wire, {
        ...listed,
        epochs: new Map([[key, { ...epoch, tools: JSON.stringify(earlier) }]]),
      });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("tasks-list-1", "scheduled_tasks_list", '{"tasks":[]}');
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second] = chat.requests;
      expect(prefixBreaks(first!, second!)).toEqual([]);
      for (const name of SCHEDULE_TOOLS_WITH_INTERRUPT) {
        expect(sentTool(first!, name)).toBeDefined();
        expect(sentTool(first!, name)).not.toContain(INTERRUPT_CHOICE);
      }
      // The next epoch, after compaction, lists the choice.
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      for (const name of SCHEDULE_TOOLS_WITH_INTERRUPT)
        expect(sentTool(chat.requests.at(-1)!, name)).toContain(INTERRUPT_CHOICE);
    }, 60_000);
    test("automations that interrupt: with tool search, tools loaded before the release replay as loaded", async () => {
      const configs = scheduleToolConfigs();
      const now = (name: string) => firstPartyDefinition(name, configs.get(name)!);
      const chat = prefixChat(wire, { firstPartyToolConfigs: configs });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolLoad("load-create-before", [
        beforeInterrupt(await now("scheduled_tasks_create")),
      ]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolLoad("load-update-now", [await now("scheduled_tasks_update")]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const requests = chat.requests;
      for (let at = 1; at < requests.length; at++)
        expect(prefixBreaks(requests[at - 1]!, requests[at]!)).toEqual([]);
      const [first, before, loaded] = requests;
      expect(first!.prefix.tools.join("\n")).not.toContain(INTERRUPT_CHOICE);
      expect(before!.prefix.items.join("\n")).not.toContain(INTERRUPT_CHOICE);
      expect(loaded!.prefix.items.slice(before!.prefix.items.length).join("\n")).toContain(
        INTERRUPT_CHOICE,
      );
    }, 60_000);
    test("decision cards: a workspace that turns them on appends one tool, and without it nothing changes", async () => {
      const without = DEFAULT_FIRST_PARTY_MCP_TOOLS.filter((name) => name !== "decision_card");
      const [key, epoch] = await epochFor(wire, listedAppTools(without));
      const start = { ...listedAppTools(without), epochs: new Map([[key, epoch]]) };
      const off = prefixChat(wire, start);
      await off.turn(INITIAL_STATE, MESSAGE);
      const before = off.requests[0]!;
      expect(before.prefix.tools.map(sentToolName).join(" ")).not.toContain("decision_card");
      const chat = prefixChat(wire, {
        ...listedAppTools("workspace_default"),
        epochs: new Map([[key, epoch]]),
      });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("card-1", "decision_card", '{"ok":true,"cardId":"c1","position":1}');
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third] = chat.requests;
      expect(prefixBreaks(before, first!)).toEqual([
        `tools changed at position ${before.prefix.tools.length}; added opengeni__decision_card`,
      ]);
      expect(first!.prefix.tools.slice(0, -1)).toEqual(before.prefix.tools);
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
    }, 60_000);
    test("decision cards: turning them on or off leaves the question tool a chat began with", async () => {
      const on = { ...INITIAL_STATE, decisionCards: true };
      const question = (request: CapturedRequest | undefined) =>
        JSON.stringify(sentTool(request!, "request_human_input"));
      const tools = {
        firstPartyToolConfigs: apiToolConfigs(),
        firstPartyMcpTools: "workspace_default" as const,
      };
      const chat = prefixChat(wire, tools);
      const born = prefixChat(wire, tools);
      await born.turn(on, MESSAGE);
      await born.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(on, MESSAGE);
      expect(question(chat.requests[0])).toContain("questions");
      expect(question(chat.requests[0])).not.toContain("decision_card");
      expect(question(chat.requests[1])).toBe(question(chat.requests[0]));
      // Where to ask stands in the system prompt, which a chat keeps the same way.
      const asksOnCard = (request: CapturedRequest | undefined) =>
        systemPrompt(request!).includes("ask with decision_card");
      expect(chat.requests.map(asksOnCard)).toEqual([false, false]);
      expect(born.requests.map(asksOnCard)).toEqual([true, true]);
      expect(prefixBreaks(chat.requests[0]!, chat.requests[1]!)).toEqual([]);
      // A chat that starts with them on is told, and keeps that when they go off.
      expect(question(born.requests[0])).toContain("decision_card");
      expect(prefixBreaks(born.requests[0]!, born.requests[1]!)).toEqual([]);
    }, 60_000);
    test("decision cards: with tool search the tool reaches a chat only when loaded, after delivered items", async () => {
      const chat = prefixChat(wire, {
        firstPartyToolConfigs: apiToolConfigs(),
        firstPartyMcpTools: "workspace_default",
      });
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(sentTool(chat.requests[0]!, "opengeni__decision_card")).toBeUndefined();
      chat.addToolLoad("load-decision-card", [await apiToolDefinition("decision_card")]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("card-1", "decision_card", '{"ok":true,"cardId":"c1","position":1}');
      await chat.turn(INITIAL_STATE, MESSAGE);
      const requests = chat.requests;
      for (let at = 1; at < requests.length; at++) {
        expect(prefixBreaks(requests[at - 1]!, requests[at]!)).toEqual([]);
        expect(requests[at]!.prefix.tools).toEqual(requests[0]!.prefix.tools);
      }
      expect(
        requests[1]!.prefix.items.slice(requests[0]!.prefix.items.length).join("\n"),
      ).toContain("decision_card");
    }, 60_000);
    test("tasks: a chat that starts with them has both tools first, and one already going finds them by search", async () => {
      const on = { ...INITIAL_STATE, agentTasks: true };
      const tools = {
        firstPartyToolConfigs: apiToolConfigs(),
        firstPartyMcpTools: "workspace_default" as const,
      };
      const names = ["opengeni__task_set", "opengeni__task_read"];
      const first = (request: CapturedRequest | undefined) =>
        names.filter((name) => sentTool(request!, name) !== undefined);
      const born = prefixChat(wire, tools);
      await born.turn(on, MESSAGE);
      await born.turn(on, MESSAGE);
      expect(born.requests.map(first)).toEqual([names, names]);
      expect(prefixBreaks(born.requests[0]!, born.requests[1]!)).toEqual([]);

      const chat = prefixChat(wire, tools);
      const never = prefixChat(wire, tools);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await never.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(on, MESSAGE);
      await never.turn(INITIAL_STATE, MESSAGE);
      expect(chat.requests.map(first)).toEqual([[], []]);
      expect(chat.requests[1]!.prefix).toEqual(never.requests[1]!.prefix);
      expect(prefixBreaks(chat.requests[0]!, chat.requests[1]!)).toEqual([]);
      // Its next epoch starts with them.
      chat.compact();
      await chat.turn(on, MESSAGE);
      expect(first(chat.requests.at(-1))).toEqual(names);
    }, 60_000);
    test("file transfer progress and failure results append after delivered items", async () => {
      // Each result is built from the texts the tools really send.
      const results: [string, string, string][] = [
        [
          "publish-reading",
          "sandbox_file_publish",
          JSON.stringify({
            state: "reading",
            sandboxPath: "/workspace/large.bin",
            sizeBytes: 6_442_450_944,
            transferredBytes: 1_073_741_824,
            message: sandboxFilePublishProgressMessage({
              state: "reading",
              sizeBytes: 6_442_450_944,
              transferredBytes: 1_073_741_824,
            }),
          }),
        ],
        [
          "publish-uploading",
          "sandbox_file_publish",
          JSON.stringify({
            state: "uploading",
            sandboxPath: "/workspace/large.bin",
            sizeBytes: 6_442_450_944,
            transferredBytes: 2_147_483_648,
            message: sandboxFilePublishProgressMessage({
              state: "uploading",
              sizeBytes: 6_442_450_944,
              transferredBytes: 2_147_483_648,
            }),
          }),
        ],
        [
          "save-uploading",
          "browser_download_save",
          JSON.stringify({
            state: "uploading",
            operationId: "11111111-1111-4111-8111-111111111111",
            downloadId: "22222222-2222-4222-8222-222222222222",
            transferredBytes: 1_000,
            sizeBytes: 4_000,
            message: browserDownloadSaveProgressMessage({
              state: "uploading",
              transferredBytes: 1_000,
              sizeBytes: 4_000,
            }),
          }),
        ],
        [
          "save-importing",
          "browser_download_save",
          JSON.stringify({
            state: "importing",
            operationId: "11111111-1111-4111-8111-111111111111",
            downloadId: "22222222-2222-4222-8222-222222222222",
            message: browserDownloadSaveProgressMessage({ state: "importing" }),
          }),
        ],
        ["publish-stalled", "sandbox_file_publish", workspaceTransferStalledMessage(120)],
        ["save-stalled", "browser_download_save", workspaceTransferStalledMessage(45)],
        ["publish-unreachable", "sandbox_file_publish", workspaceTransferUnreachableMessage(30)],
        [
          "publish-changed-uploading",
          "sandbox_file_publish",
          workspaceFileChangedMessage("/workspace/large.bin", "uploading"),
        ],
        [
          "publish-changed-after-read",
          "sandbox_file_publish",
          workspaceFileChangedMessage("/workspace/large.bin", "after_read"),
        ],
        [
          "publish-unknown-size",
          "sandbox_file_publish",
          JSON.stringify({
            state: "reading",
            sandboxPath: "/workspace/large.bin",
            sizeBytes: 0,
            transferredBytes: 1_048_576,
            message: sandboxFilePublishProgressMessage({
              state: "reading",
              sizeBytes: 0,
              transferredBytes: 1_048_576,
            }),
          }),
        ],
        [
          "save-no-state",
          "browser_download_save",
          JSON.stringify({
            operationId: "11111111-1111-4111-8111-111111111111",
            downloadId: "22222222-2222-4222-8222-222222222222",
            message: browserDownloadSaveProgressMessage({}),
          }),
        ],
        [
          "save-unknown-size",
          "browser_download_save",
          JSON.stringify({
            state: "uploading",
            operationId: "11111111-1111-4111-8111-111111111111",
            downloadId: "22222222-2222-4222-8222-222222222222",
            transferredBytes: 1_000,
            message: browserDownloadSaveProgressMessage({
              state: "uploading",
              transferredBytes: 1_000,
            }),
          }),
        ],
        ["publish-lost", "sandbox_file_publish", WORKSPACE_TRANSFER_LOST_MESSAGE],
      ];
      const chat = prefixChat(wire);
      await chat.turn(INITIAL_STATE, MESSAGE);
      for (const [callId, name, output] of results) {
        chat.addToolResult(callId, name, output);
        await chat.turn(INITIAL_STATE, MESSAGE);
      }
      const requests = chat.requests.slice(-(results.length + 1));
      for (const [index, request] of requests.slice(1).entries()) {
        const earlier = requests[index]!;
        expect(prefixBreaks(earlier, request)).toEqual([]);
        const [, , output] = results[index]!;
        const marker = JSON.stringify(output).slice(1, -1);
        expect(earlier.prefix.items.join("\n")).not.toContain(marker);
        expect(request.prefix.items.slice(earlier.prefix.items.length).join("\n")).toContain(
          marker.slice(0, 80),
        );
        expect(request.prefix.tools).toEqual(earlier.prefix.tools);
      }
    }, 60_000);
    test("a release that adds browser_debug's request kind keeps a live chat's listed tool until its next epoch", async () => {
      // A live chat's epoch holds what the previous release's first request
      // sent: this release's rendering, but browser_debug without the request
      // kind. Its next requests repeat that exactly; the new kind arrives
      // with the next epoch, after compaction.
      const [key, epoch] = await renderedEpoch(wire);
      const tools = JSON.parse(epoch.tools) as PromptEpochTool[];
      const at = tools.findIndex((tool) => tool.name === BROWSER_DEBUG);
      expect(at).toBeGreaterThanOrEqual(0);
      tools[at] = browserDebugBeforeRequestKind(tools[at]!);
      const earlier = new Map([[key, { ...epoch, tools: JSON.stringify(tools) }]]);
      const chat = prefixChat(wire, { ...LISTED_INTERACTION_TOOLS, epochs: earlier });
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("call-debug-1", BROWSER_DEBUG, '{"entries":[]}');
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third] = chat.requests;
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      for (const request of [first!, second!, third!])
        expect(offersRequestKind(request)).toBe(false);
      // The epoch kept the earlier tool rather than taking the new one in.
      expect(JSON.parse(earlier.get(key)!.tools)[at]).toEqual(tools[at]);
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(offersRequestKind(chat.requests.at(-1)!)).toBe(true);
    }, 60_000);
    test("a release that adds an optional argument to a tool keeps a live chat's listed tool until its next epoch", async () => {
      // The previous release's browser_debug: this one's without one argument.
      const added = "limit";
      const [key, epoch] = await renderedEpoch(wire);
      const tools = JSON.parse(epoch.tools) as PromptEpochTool[];
      const at = tools.findIndex((tool) => tool.name === BROWSER_DEBUG);
      const parameters = structuredClone(tools[at]!.parameters) as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      expect(parameters.required ?? []).not.toContain(added);
      expect(parameters.properties).toHaveProperty(added);
      delete parameters.properties[added];
      tools[at] = { ...tools[at]!, description: "Read what one browser tab reported.", parameters };
      const earlier = new Map([[key, { ...epoch, tools: JSON.stringify(tools) }]]);
      const chat = prefixChat(wire, { ...LISTED_INTERACTION_TOOLS, epochs: earlier });
      const offersArgument = (request: CapturedRequest) =>
        request.prefix.tools
          .find((entry) => entry.includes(BROWSER_DEBUG))!
          .includes(`"${added}":{`);
      await chat.turn(INITIAL_STATE, MESSAGE);
      chat.addToolResult("call-debug-1", BROWSER_DEBUG, '{"entries":[]}');
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second] = chat.requests;
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect([first!, second!].map(offersArgument)).toEqual([false, false]);
      expect(JSON.parse(earlier.get(key)!.tools)[at]).toEqual(tools[at]);
      chat.compact();
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(offersArgument(chat.requests.at(-1)!)).toBe(true);
    }, 60_000);
    test("browser_debug loaded before its request kind replays as it was loaded", async () => {
      // With lazy tool search the definition reaches the model in history,
      // where it was stored when it was loaded.
      const [, epoch] = await renderedEpoch(wire);
      const current = (JSON.parse(epoch.tools) as PromptEpochTool[]).find(
        (tool) => tool.name === BROWSER_DEBUG,
      )!;
      const chat = prefixChat(wire, { interactionTools: true });
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(offersRequestKind(chat.requests[0]!)).toBeNull();
      chat.addToolLoad("load-browser-debug", [browserDebugBeforeRequestKind(current)]);
      await chat.turn(INITIAL_STATE, MESSAGE);
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [first, second, third] = chat.requests;
      expect(prefixBreaks(first!, second!)).toEqual([]);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      const loaded = third!.prefix.items.slice(first!.prefix.items.length).join("\n");
      // However the wire escapes the JSON: four kinds, never the fifth.
      expect(loaded).toMatch(/failed_request\W+download\W+\]/u);
      expect(loaded).not.toMatch(/download\W+request/u);
      expect(third!.prefix.tools).toEqual(first!.prefix.tools);
    }, 60_000);
    for (const [format, view] of Object.entries(CUT_VIEWS)) {
      test(`a cut tool result in history (${format}) replays byte for byte; the tools stay`, async () => {
        const chat = prefixChat(wire);
        await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
        await chat.turn(INITIAL_STATE, MESSAGE);
        chat.addToolResult("call-cut-result", "knowledge_search", view);
        await chat.turn(INITIAL_STATE, { kind: "message", text: "Use the list." });
        await chat.turn(INITIAL_STATE, MESSAGE);
        const [first, second, third] = chat.requests.slice(-3);
        expect(prefixBreaks(first!, second!)).toEqual([]);
        expect(prefixBreaks(second!, third!)).toEqual([]);
        // The view reaches both later requests whole, as it was stored.
        const marker = JSON.stringify(view).slice(1, -1);
        for (const request of [second!, third!])
          expect(request.prefix.items.join("\n")).toContain(marker);
        expect(third!.prefix.tools).toEqual(first!.prefix.tools);
        // A new chat carries the reader the view names from its first request.
        expect(first!.prefix.tools.some((tool) => tool.includes('"tool_result_read"'))).toBe(true);
      }, 60_000);
    }
    // 35,000 tokens: above what the default limit of 25,000 lets through, and
    // below the 40,000 this model allows.
    const longOutput = Array.from({ length: 14_000 }, (_, line) =>
      `row ${String(line).padStart(5, "0")}`.padEnd(10),
    ).join("");
    const sentWhole = (request: CapturedRequest) =>
      request.prefix.items.join("\n").includes(longOutput);
    test("an output within the model's larger limit is replayed whole on every later turn", async () => {
      const chat = prefixChat(wire, { toolOutputTruncationTokens: 40_000 });
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
      chat.addToolResult("call-long-result", "knowledge_search", longOutput);
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Use the rows." });
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [second, third] = chat.requests.slice(-2);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      expect(sentWhole(second!)).toBe(true);
      expect(sentWhole(third!)).toBe(true);
    }, 60_000);
    test("an epoch that already sent the shorter copy keeps it until its next epoch", async () => {
      const epochs = new Map<string, SessionPromptEpoch>();
      const chat = prefixChat(wire, { toolOutputTruncationTokens: 40_000, epochs });
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Hello." });
      for (const epoch of epochs.values()) epoch.historyProjectionRevision = 1;
      chat.addToolResult("call-long-result", "knowledge_search", longOutput);
      await chat.turn(INITIAL_STATE, { kind: "message", text: "Use the rows." });
      await chat.turn(INITIAL_STATE, MESSAGE);
      const [second, third] = chat.requests.slice(-2);
      expect(prefixBreaks(second!, third!)).toEqual([]);
      expect(sentWhole(second!)).toBe(false);
      expect(sentWhole(third!)).toBe(false);
      epochs.clear();
      await chat.turn(INITIAL_STATE, MESSAGE);
      expect(sentWhole(chat.requests.at(-1)!)).toBe(true);
    }, 60_000);
  });
}

// Where a chat runs is the other half of its state: a sandbox restarts, or the
// chat moves to another machine. These cases run real boxes (the runtime's
// live-chat fixture), each with its own backend and workspace root, on the
// Claude and Responses wire adapters.
describe.each([
  ["anthropic", claudeModel, "plain chat"],
  ["responses", responsesModel, "plain chat"],
  ["anthropic", claudeModel, "configured agent"],
  ["responses", responsesModel, "configured agent"],
] as const)(
  "%s, %s: a request repeats the previous request's prefix when the chat's machine changes",
  (wireName, wire, agentKind) => {
    const name = `${wireName}, ${agentKind}`;
    // A configured agent composes its system prompt from modules that read
    // the turn's resources; a plain chat uses the static operational text.
    const agent = agentKind === "configured agent" ? { agentConfig: agentConfig() } : {};
    // Each side is where a turn runs: its sandbox backend and workspace root.
    // A managed sandbox and a Connected Machine render different resources.
    const managed = { backend: "docker", root: "/workspace" } as const;
    const machine = { backend: "selfhosted", root: "/home/user" } as const;
    const otherMachine = { backend: "selfhosted", root: "/Users/user" } as const;
    // A chat created on a Connected Machine has that as its home backend; the
    // worker's route rewrites the settings' backend to the managed sandbox the
    // chat moves to (sandboxSettingsForRoute), so the settings differ per side.
    type Placement = {
      name: string;
      from: typeof managed | typeof machine | typeof otherMachine;
      to: typeof managed | typeof machine | typeof otherMachine;
      home?: "selfhosted";
    };
    const placements: readonly Placement[] = [
      { name: "the sandbox restarts on the same machine", from: machine, to: machine },
      { name: "the chat moves to another machine", from: machine, to: otherMachine },
      { name: "the managed sandbox restarts", from: managed, to: managed },
      {
        name: "the chat moves from a managed sandbox to a Connected Machine",
        from: managed,
        to: machine,
      },
      {
        name: "the chat moves from a Connected Machine to a managed sandbox",
        from: machine,
        to: managed,
      },
      {
        name: "a chat created on a Connected Machine moves to a managed sandbox",
        from: machine,
        to: managed,
        home: "selfhosted",
      },
      {
        name: "a chat created on a Connected Machine moves back to it from a managed sandbox",
        from: managed,
        to: machine,
        home: "selfhosted",
      },
    ];
    for (const placement of placements) {
      const known = expectedBreak(`${name}: ${placement.name}`, placement.name);
      (known ? test.failing : test)(
        `after ${placement.name}${known ? ` (${known})` : ""}`,
        async () => {
          const first = await liveBox(placement.from.root);
          const second = placement.to === placement.from ? first : await liveBox(placement.to.root);
          const { api, model, bodies, system, conversation } = wire(["text", "text", "text"]);
          const conversationChat = liveChat(first, model, api);
          // Each box reports its own workspace root, so a move lands on another
          // root and backend as it does in production.
          const on = (box: typeof first, side: Placement["from"]) => ({
            box,
            ...(placement.home
              ? {
                  settings: {
                    sandboxBackend: sandboxSettingsForRoute({
                      runSettings: { sandboxBackend: placement.home } as Settings,
                      machinePrimary: side.backend === "selfhosted",
                      groupBoxBackend: managed.backend,
                    }).sandboxBackend,
                  },
                }
              : {}),
            build: {
              ...agent,
              activeSandboxBackend: side.backend,
              ...(placement.home ? { homeSandboxBackend: placement.home } : {}),
              sandboxWorkspaceRoot: box.session.state.manifest!.root!,
            },
          });
          await conversationChat.turn("Hello.", on(first, placement.from));
          await conversationChat.turn("What is the status?", on(first, placement.from));
          await conversationChat.turn("And now?", on(second, placement.to));
          expect(bodies).toHaveLength(3);
          const breaks: string[] = [];
          if (system(bodies[1]) !== system(bodies[2])) {
            const at = charDifference(system(bodies[1]), system(bodies[2]));
            breaks.push(
              `system prompt changed at character ${at}:\n  before: ${clip(system(bodies[1]), at)}\n  after:  ${clip(system(bodies[2]), at)}`,
            );
          }
          const previous = conversation(bodies[1]).map((item) => JSON.stringify(item));
          const next = conversation(bodies[2]).map((item) => JSON.stringify(item));
          const item = firstDifference(previous, next);
          if (item >= 0) breaks.push(`conversation item ${item} changed`);
          expect(breaks).toEqual([]);
        },
        60_000,
      );
    }
  },
);
