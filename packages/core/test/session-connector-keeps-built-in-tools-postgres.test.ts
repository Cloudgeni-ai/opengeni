import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveSessionFirstPartyMcpTools } from "@opengeni/config";
import type {
  AccessGrant,
  FirstPartyMcpToolName,
  Session,
  ToolRef,
  UpdateSessionToolPolicyRequest,
} from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  requireSession,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { type SharedTestDatabase, acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import type { ApiRouteDeps } from "../src";
import { FIKEN_FIRST_PARTY_TOOLS } from "../src/domain/capabilities/connector-first-party-tools";
import { createSessionForRequest } from "../src/domain/sessions/create";
import { updateSessionToolPolicy } from "../src/domain/sessions/tool-policy";

const server = (id: string) => ({ id, url: `https://${id}.example/mcp`, cacheToolsList: false });
const mcp = (id: string): ToolRef => ({ kind: "mcp", id });

/** A workspace list saved before these tools got the names they have today. */
const SAVED_LIST: FirstPartyMcpToolName[] = [
  "session_get",
  "goal_pause",
  "session_send_message",
  "memory_search",
  "variable_set_list",
  "variable_set_set_variable",
];
const TODAY: FirstPartyMcpToolName[] = [
  "session_get",
  "goal_pause",
  "goal_resume",
  "session_queue_message",
  "knowledge_search",
  "knowledge_get",
  "knowledge_browse",
  "secret_search",
  "secret_save",
];

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-connector-keeps-built-in-tools");
  if (!acquired) throw new Error("Connector edits need PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "connector-built-ins",
    accountExternalId: crypto.randomUUID(),
    accountName: "Connector fixture",
    workspaceExternalSource: "connector-built-ins",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Connector fixture",
    subjectId: `user:connector-built-ins:${crypto.randomUUID()}`,
  });
  const grant = access.workspaceGrants[0]!;
  const noop = async () => undefined;
  const deps = {
    db: client.db,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      sandboxBackend: "none",
      mcpServers: [server("opengeni"), server("notes"), server("mail"), server("calendar")],
    }),
    bus: new MemoryEventBus(),
    workflowClient: { wakeSessionWorkflow: noop, requestSessionWorkflowWakeDispatch: noop },
    objectStorage: null,
    githubStateSecret: "test",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}),
  } as unknown as ApiRouteDeps;
  const saveDefaults = async (firstPartyMcpTools: FirstPartyMcpToolName[]) => {
    const settings = { sessionToolDefaults: { mcpServerIds: ["notes"], firstPartyMcpTools } };
    await shared.admin`
      update workspaces set settings = settings || ${JSON.stringify(settings)}::text::jsonb
      where id = ${grant.workspaceId}`;
    return settings;
  };
  let settings = await saveDefaults(SAVED_LIST);
  const create = (overrides: Record<string, unknown> = {}, caller: AccessGrant = grant) =>
    createSessionForRequest(deps, caller, grant.workspaceId, {
      initialMessage: "Synthetic chat; never execute a model",
      sandboxBackend: "none",
      ...overrides,
    });
  return {
    grant,
    create,
    /** A chat created before the stored list was right: it lacks the renamed tools. */
    createWithStaleList: async (overrides: Record<string, unknown> = {}, caller?: AccessGrant) => {
      const created = await create(overrides, caller);
      await shared.admin`
        update sessions set first_party_mcp_tools = '["session_get","goal_pause"]'::jsonb
        where id = ${created.id}`;
      return await requireSession(client.db, grant.workspaceId, created.id);
    },
    update: (session: Session, request: UpdateSessionToolPolicyRequest, caller = grant) =>
      updateSessionToolPolicy(deps, caller, session.id, request),
    /** The agent itself, working in this chat. */
    agentOf: async (session: Session): Promise<AccessGrant> => {
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`Claim failed: ${claimed.reason}`);
      return {
        ...grant,
        principalKind: "agent_attempt",
        metadata: {
          ...grant.metadata,
          sessionId: session.id,
          turnId: claimed.turn.id,
          attemptId,
          executionGeneration: claimed.turn.executionGeneration,
        },
      };
    },
    builtIns: (session: Session) =>
      [...resolveSessionFirstPartyMcpTools(deps.settings, session, settings)].sort(),
    changeDefaults: async (tools: FirstPartyMcpToolName[]) => {
      settings = await saveDefaults(tools);
    },
  };
}

/** What a connection card and the composer send: the new connectors and the list they were shown. */
const connectors = (
  session: Session,
  ids: string[],
  connectorTools: readonly FirstPartyMcpToolName[] = [],
): UpdateSessionToolPolicyRequest => ({
  mode: "explicit",
  tools: ids.map(mcp),
  firstPartyMcpTools: [...session.firstPartyMcpTools, ...connectorTools],
  expectedVersion: session.toolPolicyVersion,
});

describe("connectors and a chat's built-in tools", () => {
  test("a new chat stores the tools a saved list with old names gives it today", async () => {
    const f = await fixture();
    const created = await f.create();
    expect([...created.firstPartyMcpTools].sort()).toEqual([...TODAY].sort());
    expect(f.builtIns(created)).toEqual([...TODAY].sort());

    const reset = await f.update(created, { mode: "workspace_default", expectedVersion: 1 });
    expect([...reset.firstPartyMcpTools].sort()).toEqual([...TODAY].sort());
  }, 60_000);

  for (const [name, createChat] of [
    ["created today", "create"],
    ["with a stale stored list", "createWithStaleList"],
  ] as const) {
    test(`adding and removing a connector in a chat ${name} keeps its built-in tools and the defaults`, async () => {
      const f = await fixture();
      const chat = await f[createChat]();
      const before = f.builtIns(chat);
      expect(before).toEqual([...TODAY].sort());

      // The first change leaves the connector defaults, the next ones edit an explicit choice.
      const added = await f.update(chat, connectors(chat, ["notes", "mail"]));
      expect(added.tools.map((tool) => tool.id).sort()).toEqual(["mail", "notes", "opengeni"]);
      expect(added.toolPolicy).toMatchObject({
        mode: "explicit",
        firstPartyMode: "workspace_default",
      });
      expect(f.builtIns(added)).toEqual(before);

      const second = await f.update(added, connectors(added, ["notes", "mail", "calendar"]));
      expect(f.builtIns(second)).toEqual(before);
      const removed = await f.update(second, connectors(second, ["notes"]));
      expect(removed.tools.map((tool) => tool.id).sort()).toEqual(["notes", "opengeni"]);
      expect(f.builtIns(removed)).toEqual(before);

      await f.changeDefaults([...SAVED_LIST, "session_pause"]);
      expect(f.builtIns(removed)).toEqual([...before, "session_pause" as const].sort());
    }, 60_000);
  }

  test("a connector with its own built-in tools adds only those", async () => {
    const f = await fixture();
    const chat = await f.createWithStaleList();
    const before = f.builtIns(chat);
    const updated = await f.update(chat, connectors(chat, ["notes"], FIKEN_FIRST_PARTY_TOOLS));
    expect(updated.toolPolicy.firstPartyMode).toBe("workspace_default");
    expect(updated.firstPartyMcpTools).toEqual(
      expect.arrayContaining([...FIKEN_FIRST_PARTY_TOOLS]),
    );
    expect(f.builtIns(updated)).toEqual([...before, ...FIKEN_FIRST_PARTY_TOOLS].sort());

    const next = await f.update(updated, connectors(updated, ["notes", "mail"]));
    expect(f.builtIns(next)).toEqual(f.builtIns(updated));
  }, 60_000);

  test("a reset to the defaults takes a connector's own built-in tools out again", async () => {
    const f = await fixture();
    const reset = async (session: Session) => {
      const after = await f.update(session, {
        mode: "workspace_default",
        expectedVersion: session.toolPolicyVersion,
      });
      expect(f.builtIns(after)).toEqual([...TODAY].sort());
      expect([...after.firstPartyMcpTools].sort()).toEqual([...TODAY].sort());
      expect(after.toolPolicy.firstPartyAdditions).toBeUndefined();
    };
    const connected = async () => {
      const chat = await f.create();
      return await f.update(chat, connectors(chat, ["notes"], FIKEN_FIRST_PARTY_TOOLS));
    };
    await reset(await connected());

    // The same after a person took those tools out themselves.
    const chat = await connected();
    const without = await f.update(chat, {
      ...connectors(chat, ["notes"]),
      firstPartyMcpTools: chat.firstPartyMcpTools.filter(
        (tool) => !FIKEN_FIRST_PARTY_TOOLS.includes(tool),
      ),
    } as UpdateSessionToolPolicyRequest);
    expect(f.builtIns(without)).toEqual([...TODAY].sort());
    await reset(without);
  }, 60_000);

  test("a child's connector edit keeps its built-in tools too", async () => {
    const f = await fixture();
    const root = await f.create();
    const parent = await f.update(root, connectors(root, ["notes", "mail"]));
    const child = await f.createWithStaleList(
      {},
      { ...f.grant, metadata: { ...f.grant.metadata, sessionId: parent.id } },
    );
    expect(child.parentSessionId).toBe(parent.id);
    const before = f.builtIns(child);
    const updated = await f.update(child, connectors(child, ["mail"]));
    expect(updated.tools.map((tool) => tool.id).sort()).toEqual(["mail", "opengeni"]);
    expect(f.builtIns(updated)).toEqual(before);
    expect(updated.toolPolicy.firstPartyMode).toBe("workspace_default");
  }, 60_000);

  test("choosing built-in tools gives exactly those, also together with a connector", async () => {
    const f = await fixture();
    const chosen = async (tools: (chat: Session) => FirstPartyMcpToolName[], ids: string[]) => {
      const chat = await f.create();
      const updated = await f.update(chat, {
        ...connectors(chat, ids),
        firstPartyMcpTools: tools(chat),
      } as UpdateSessionToolPolicyRequest);
      expect(updated.toolPolicy.firstPartyMode).toBeUndefined();
      expect(f.builtIns(updated)).toEqual([...tools(chat)].sort());
      const next = await f.update(updated, connectors(updated, [...ids, "calendar"]));
      expect(f.builtIns(next)).toEqual(f.builtIns(updated));
    };
    await chosen(() => [], ["notes", "mail"]);
    await chosen(
      (chat) => chat.firstPartyMcpTools.filter((tool) => tool !== "secret_save"),
      ["notes", "mail"],
    );
    await chosen((chat) => [...chat.firstPartyMcpTools, "session_pause"], ["notes", "mail"]);
    // The same list without a connector change can only mean: keep exactly these.
    await chosen((chat) => chat.firstPartyMcpTools, ["notes"]);
  }, 60_000);

  test("an agent removes a connector without losing built-in tools, and gains none", async () => {
    const f = await fixture();
    const root = await f.createWithStaleList();
    const chat = await f.update(root, connectors(root, ["notes", "mail"]));
    const agent = await f.agentOf(chat);
    const before = f.builtIns(chat);
    await expect(
      f.update(chat, connectors(chat, ["notes"], FIKEN_FIRST_PARTY_TOOLS), agent),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      f.update(chat, connectors(chat, ["notes", "mail", "calendar"]), agent),
    ).rejects.toMatchObject({ status: 403 });
    const updated = await f.update(chat, connectors(chat, ["notes"]), agent);
    expect(f.builtIns(updated)).toEqual(before);
    expect(updated.toolPolicy.firstPartyMode).toBe("workspace_default");
  }, 60_000);
});
