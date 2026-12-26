import { describe, expect, test } from "bun:test";
import {
  appActionCallShowsSecret,
  changesInsideAWorkspace,
  otherWorkspaceToolCall,
  otherWorkspaceToolTarget,
  otherWorkspaceToolTitle,
  settledWorkspaceAccess,
  WORKSPACE_ACCESS_ASKS,
  WORKSPACE_ACCESS_RUNS,
  workspaceAccessCallDecision,
  workspaceAccessDecision,
  type WorkspaceAccessAskReason,
  type WorkspaceAccessRecord,
} from "../src/app-action-workspace-access";
import {
  ACTION_CATALOG,
  appActionBodyFills,
  appActionChangesState,
  appActionNeedsConfirmation,
  findAppAction,
} from "../src/app-actions";

const HERE = "00000000-0000-4000-8000-000000000001";
const ELSEWHERE = "00000000-0000-4000-8000-000000000002";
const CHAT = "00000000-0000-4000-8000-000000000003";

const decide = (id: string, call: { pathParameters?: object; body?: unknown } = {}) =>
  workspaceAccessCallDecision({ id, ...call }, HERE);
const RUNS = { runs: true } as const;
const asks = (reason: WorkspaceAccessAskReason) => ({ runs: false, reason }) as const;

describe("the lists", () => {
  test("name every change inside a workspace exactly once, and nothing else", () => {
    const listed = [
      ...WORKSPACE_ACCESS_RUNS,
      ...Object.values(WORKSPACE_ACCESS_ASKS).flatMap((actions) => [...actions]),
    ];
    // A new action fails here until somebody chooses; until then it asks.
    expect([...listed].sort()).toEqual(
      changesInsideAWorkspace()
        .map((entry) => entry.id)
        .sort(),
    );
  });

  test("an action nobody has chosen for asks", () => {
    const known = findAppAction("updateScheduledTask")!;
    const entry = { ...known, id: "brandNewChange" };
    expect(workspaceAccessDecision(entry, {}, HERE)).toEqual(asks("unclassified"));
    expect(workspaceAccessDecision(known, {}, HERE)).toEqual(RUNS);
  });
});

describe("in the workspace", () => {
  test("creating chats and changing other chats and their goals runs", () => {
    for (const id of ["createSession", "updateSession", "deleteSession"]) {
      expect(decide(id, { pathParameters: { sessionId: CHAT } })).toEqual(RUNS);
      expect(decide(id, { pathParameters: { sessionId: CHAT, workspaceId: HERE } })).toEqual(RUNS);
    }
    const goals = changesInsideAWorkspace().filter((entry) => /goal/i.test(entry.id));
    expect(goals.length).toBeGreaterThan(0);
    // Applying a revision the person asked to review is their answer.
    for (const entry of goals)
      expect(decide(entry.id)).toEqual(entry.id === "applyGoalRevision" ? asks("approval") : RUNS);
  });

  test("giving access, secrets and deleting the workspace ask", () => {
    for (const id of [
      "addWorkspaceMember",
      "createConnection",
      "createSessionShareLink",
      "grantSessionAdminAccess",
      "grantSessionWorkspaceAccess",
      "updateSessionVisibility",
    ])
      expect(decide(id)).toMatchObject({ runs: false });
    expect(decide("grantSessionWorkspaceAccess")).toEqual(asks("access"));
    expect(decide("createApiKey")).toEqual(asks("secret"));
    expect(decide("deleteWorkspace")).toEqual(asks("delete_workspace"));
  });

  test("what a route refuses an agent without full access asks, so it can run once allowed", () => {
    // The actions inside a workspace whose routes use requireFullAccessIfAgent.
    expect(
      decide("POST /v1/workspaces/:workspaceId/secret-redactions", {
        body: { sessionIds: [CHAT], match: { patterns: [{ kind: "github_token" }] } },
      }),
    ).toEqual(asks("secret"));
    for (const id of ["changeMachineAudience", "updateMachineReach", "updateRigReach"])
      expect(decide(id)).toEqual(asks("access"));
  });

  test("a chat, agent or setting that gives more access asks because of its fields", () => {
    expect(decide("createSession", { body: { initialMessage: "Hi" } })).toEqual(RUNS);
    expect(
      decide("createSession", {
        body: { initialMessage: "Hi", firstPartyMcpPermissions: ["workspace:admin"] },
      }),
    ).toEqual(asks("access"));
    expect(decide("updateAgent", { body: { visibility: "workspace" } })).toEqual(asks("access"));
  });

  test("a schedule, webhook, agent setup or copy that gives more access asks", () => {
    for (const id of ["createScheduledTask", "updateScheduledTask"]) {
      expect(decide(id, { body: { name: "Weekly", agentConfig: { prompt: "Hi" } } })).toEqual(RUNS);
      for (const body of [
        { agentConfig: { firstPartyMcpPermissions: ["workspace:admin"] } },
        { agentConfig: { mcpServers: [{ id: "x" }] } },
        { agentConfig: { agent: { vaultPolicy: { mode: "all" } } } },
        { vaultPolicy: { mode: "all" } },
        { agentLearning: { scope: "workspace" } },
        { visibility: "workspace" },
        { pinnedAccounts: [{ serverId: "x" }] },
      ])
        expect(decide(id, { body })).toEqual(asks("access"));
    }
    expect(decide("updateSessionAgent", { body: { agent: {} } })).toEqual(asks("access"));
    expect(decide("forkSession", { body: {} })).toEqual(RUNS);
    expect(decide("forkSession", { body: { visibility: "workspace" } })).toEqual(asks("access"));
    expect(decide("updateWorkspaceWebhook", { body: { enabled: false } })).toEqual(RUNS);
    expect(decide("updateWorkspaceWebhook", { body: { url: "https://example.com" } })).toEqual(
      asks("access"),
    );
  });

  test("what the organization or the person owns asks, by what the body says", () => {
    const wider = asks("person_or_organization");
    for (const [id, body] of [
      ["createRig", { name: "x", scope: "organization" }],
      ["createRig", { name: "x", scope: "user" }],
      ["createAgent", { name: "x", visibility: "organization" }],
      ["createAgentFromTemplate", { visibility: "organization" }],
      ["createKnowledgeDrop", { authorityKind: "organization" }],
      ["saveWorkspaceSkill", { expectedRevisionId: null, scope: "organization" }],
      ["saveWorkspaceSkill", { expectedRevisionId: null, scope: "user" }],
      ["saveKnowledgeEntry", { expectedVersion: 0, scope: "personal" }],
      ["POST /v1/workspaces/:workspaceId/vaults", { ownerKind: "organization" }],
      ["updateVideoGenerationPolicy", { fundingSource: "credits" }],
      ["updateWorkspaceSettings", { allowCreditModels: true }],
    ] as const)
      expect([id, decide(id, { body })]).toEqual([id, wider]);
    for (const [id, body] of [
      ["createRig", { name: "x" }],
      ["createAgent", { name: "x", visibility: "workspace" }],
      ["saveWorkspaceSkill", { expectedRevisionId: null }],
      ["saveKnowledgeEntry", { expectedVersion: 0, scope: "workspace" }],
      ["updateSidebarLayout", { scope: "personal" }],
    ] as const)
      expect([id, decide(id, { body })]).toEqual([id, RUNS]);
  });

  test("a change to an existing record asks until the server finds it is the workspace's own", async () => {
    const wider = asks("person_or_organization");
    const record = (kind: WorkspaceAccessRecord["kind"], id = CHAT) => ({
      ...wider,
      record: { kind, id },
    });
    expect(decide("updateRig", { pathParameters: { rigId: CHAT } })).toEqual(record("rig"));
    expect(decide("updateAgent", { pathParameters: { agentId: CHAT } })).toEqual(record("agent"));
    expect(decide("removeWorkspaceSkill", { pathParameters: { skillId: CHAT } })).toEqual(
      record("skill"),
    );
    for (const body of [
      { entryId: CHAT, expectedVersion: 1, scope: "workspace" },
      { entryId: CHAT, expectedVersion: 0 },
    ])
      expect(decide("saveKnowledgeEntry", { body })).toEqual(record("knowledge"));
    // Every action whose path names such a record says so.
    const named = /\/(rigs\/:rigId|agents\/:agentId|entries\/:entryId|vaults\/:vaultId)(\/|$)/;
    for (const entry of changesInsideAWorkspace()) {
      if (!named.test(entry.path) || !WORKSPACE_ACCESS_RUNS.has(entry.id)) continue;
      if (/slack|download-url/.test(entry.path)) continue;
      expect([entry.id, decide(entry.id)]).toMatchObject([entry.id, { record: {} }]);
    }

    const asked = decide("updateRig", { pathParameters: { rigId: CHAT } })!;
    expect(await settledWorkspaceAccess(asked, async () => true)).toEqual(RUNS);
    expect(await settledWorkspaceAccess(asked, async () => false)).toEqual(wider);
    expect(await settledWorkspaceAccess(asked, () => Promise.reject(new Error("down")))).toEqual(
      wider,
    );
    // Only a decision that depends on a record is ever settled this way.
    expect(await settledWorkspaceAccess(asks("access"), async () => true)).toEqual(asks("access"));
  });

  test("a message runs, an answer that is a person's asks", () => {
    expect(decide("sendEvent", { body: { type: "user.message" } })).toEqual(RUNS);
    for (const body of [{ type: "user.approvalDecision" }, {}, undefined])
      expect(decide("sendEvent", { body })).toEqual(asks("approval"));
  });
});

describe("outside the workspace", () => {
  test("another workspace asks, reads included, and one named by another system too", () => {
    for (const entry of ACTION_CATALOG) {
      if (entry.browserOnly || !entry.path.includes(":workspaceId")) continue;
      expect(
        workspaceAccessDecision(entry, { pathParameters: { workspaceId: ELSEWHERE } }, HERE),
      ).toEqual(asks("outside"));
    }
    for (const entry of ACTION_CATALOG)
      if (entry.path.startsWith("/v1/workspaces/external/:"))
        expect(workspaceAccessDecision(entry, {}, HERE)).toEqual(asks("outside"));
  });

  test("every change outside a workspace asks; reads and checkout pages run as in any chat", () => {
    const outside = ACTION_CATALOG.filter(
      (entry) => !entry.browserOnly && !entry.path.startsWith("/v1/workspaces/:workspaceId"),
    );
    expect(outside.length).toBeGreaterThan(100);
    for (const entry of outside) {
      const decision = workspaceAccessDecision(entry, {}, HERE);
      if (appActionNeedsConfirmation(entry)) expect(decision.runs).toBe(false);
      else if (decision.runs === false) expect(["secret", "outside"]).toContain(decision.reason);
    }
    expect(decide("getMyUsage")).toEqual(RUNS);
  });

  test("a call that names no action, or one only a browser can do, has no decision", () => {
    const browserOnly = ACTION_CATALOG.find((entry) => entry.browserOnly)!;
    expect(decide(browserOnly.id)).toBeNull();
    expect(decide("noSuchAction")).toBeNull();
    for (const args of ["{", null, [], 7])
      expect(workspaceAccessCallDecision(args, HERE)).toBeNull();
    // The JSON text the model sent reads the same.
    expect(workspaceAccessCallDecision(JSON.stringify({ id: "deleteWorkspace" }), HERE)).toEqual(
      asks("delete_workspace"),
    );
  });
});

test("what changes nothing runs in the workspace unless it shows a secret", () => {
  for (const entry of ACTION_CATALOG) {
    if (entry.browserOnly || !entry.path.startsWith("/v1/workspaces/:workspaceId")) continue;
    if (appActionChangesState(entry)) continue;
    const decision = workspaceAccessDecision(entry, {}, HERE);
    if (!decision.runs) expect(decision.reason).toBe("secret");
  }
  expect(appActionCallShowsSecret({ id: "createApiKey" })).toBe(true);
  expect(appActionCallShowsSecret({ id: "updateSession" })).toBe(false);
});

test("body fields are read through objects and arrays", () => {
  expect(appActionBodyFills({ agent: { toolServers: ["a"] } }, ".agent.toolServers")).toBe(true);
  expect(appActionBodyFills({ agent: { toolServers: [] } }, ".agent.toolServers")).toBe(false);
  expect(appActionBodyFills(undefined, ".agent.toolServers")).toBe(false);
});

describe("Opengeni's own tools on another workspace", () => {
  const call = (toolName: string, args: object) => otherWorkspaceToolCall(toolName, args, HERE);

  test("only a call that names another workspace is one", () => {
    expect(call("session_get", { sessionId: CHAT })).toBeNull();
    expect(call("session_get", { sessionId: CHAT, workspaceId: HERE })).toBeNull();
    expect(call("session_create", { workspaceId: ELSEWHERE })).toBeNull();
    expect(call("session_get", { sessionId: CHAT, workspaceId: ELSEWHERE })).toMatchObject({
      workspaceId: ELSEWHERE,
      sessionId: CHAT,
    });
  });

  test("the question names the chat and the workspace the server read", () => {
    const targets = {
      workspaceId: { kind: "Workspace", name: "Sales" },
      sessionId: { kind: "Chat", name: "Q3 plan" },
    };
    const title = (toolName: string, args: object, named = true) =>
      otherWorkspaceToolTitle(
        call(toolName, { workspaceId: ELSEWHERE, ...args })!,
        named ? targets : undefined,
      );
    expect(title("sessions_list", {})).toBe("List the chats in workspace “Sales”?");
    expect(title("session_events", { sessionId: CHAT })).toBe(
      "Read chat “Q3 plan” in workspace “Sales”?",
    );
    expect(title("session_queue_message", { sessionId: CHAT })).toBe(
      "Send a message to chat “Q3 plan” in workspace “Sales”?",
    );
    expect(title("session_wait", { targets: [{ sessionId: CHAT }] })).toBe(
      "Follow chat “Q3 plan” in workspace “Sales”?",
    );
    expect(title("session_wait", { targets: [{ sessionId: CHAT }, { sessionId: HERE }] })).toBe(
      "Follow chats in workspace “Sales”?",
    );
    expect(title("session_pause", { sessionId: CHAT }, false)).toBe(
      "Pause a chat in another workspace?",
    );
    expect(title("decision_card", { action: "answer", cardId: "x" })).toBe(
      "Record your answer on one of your decision cards in workspace “Sales”?",
    );
    expect(title("decision_card", { action: "list", workspaceId: "all" })).toBe(
      "Read your decision cards in all your workspaces?",
    );
  });

  test("the names are read through an action on the same chat or workspace", () => {
    for (const args of [{}, { sessionId: CHAT }]) {
      const target = otherWorkspaceToolTarget(
        call("session_get", { ...args, workspaceId: ELSEWHERE })!,
      );
      expect(findAppAction(target.id)?.path).toContain(":workspaceId");
      expect(target.pathParameters).toEqual({ workspaceId: ELSEWHERE, ...args });
    }
  });
});
