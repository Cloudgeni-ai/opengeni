import { describe, expect, test } from "bun:test";
import {
  appActionCallShowsSecret,
  changesInsideAWorkspace,
  otherWorkspaceToolCall,
  otherWorkspaceToolNamedArguments,
  otherWorkspaceToolTarget,
  otherWorkspaceToolTitle,
  settledWorkspaceAccess,
  WORKSPACE_ACCESS_ASKS,
  WORKSPACE_ACCESS_RUNS,
  workspaceAccessCallDecision,
  workspaceAccessDecision,
  type WorkspaceAccessAskReason,
  type WorkspaceAccessCheck,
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

const decide = (
  id: string,
  call: { pathParameters?: object; query?: object; body?: unknown } = {},
) => workspaceAccessCallDecision({ id, ...call }, HERE);
const RUNS = { runs: true } as const;
const asks = (reason: WorkspaceAccessAskReason) => ({ runs: false, reason }) as const;
/** Runs only once the server finds that every one of these holds. */
const unless = (reason: WorkspaceAccessAskReason, ...checks: WorkspaceAccessCheck[]) => ({
  ...asks(reason),
  checks,
});
/** All the defaults, for a chat or schedule that says nothing about them. */
const DEFAULT_TOOLS = { follows: { excludedMcpServerIds: undefined }, builtIn: null };
const NEW_CHAT = unless("access", {
  kind: "within",
  holder: { kind: "own_chat" },
  wants: [
    ["permissions", null],
    ["capabilities", "all"],
    ["vaults", { mode: "all" }],
    ["chatTools", DEFAULT_TOOLS],
    ["newChatRules", { agentId: null }],
  ],
});
/** The kinds of what the server still has to look up; "runs", or why it asks whatever it finds. */
const outcome = (id: string, call: Parameters<typeof decide>[1] = {}) => {
  const decision = decide(id, call)!;
  if (decision.runs) return "runs";
  return decision.checks?.map((check) => check.kind).join("+") ?? decision.reason;
};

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
    // A new chat may use every vault, so this one must be able to.
    for (const id of ["createSession", "createScheduledTask"])
      expect(decide(id, { body: { name: "x" } })).toEqual(NEW_CHAT);
    for (const id of ["updateSession", "deleteSession"]) {
      expect(decide(id, { pathParameters: { sessionId: CHAT } })).toEqual(RUNS);
      expect(decide(id, { pathParameters: { sessionId: CHAT, workspaceId: HERE } })).toEqual(RUNS);
    }
    // Only a goal whose changes the person chose to review asks.
    for (const id of [
      "updateGoal",
      "applyGoalRevision",
      "rejectGoalRevision",
      "rollbackGoalRevision",
    ])
      expect(decide(id, { pathParameters: { sessionId: CHAT } })).toEqual(
        unless("approval", { kind: "goal", sessionId: CHAT }),
      );
    for (const status of ["paused", "active"])
      expect(outcome("updateGoal", { body: { status, rationale: "Not now." } })).toBe("runs");
    expect(outcome("deleteGoal")).toBe("runs");
  });

  test("giving access, secrets and deleting the workspace ask", () => {
    for (const id of [
      "addWorkspaceMember",
      "createConnection",
      "createSessionShareLink",
      "grantSessionAdminAccess",
      "grantSessionWorkspaceAccess",
      "removeWorkspaceMember",
      "updateWorkspaceMember",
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
    expect(decide("createSession", { body: { initialMessage: "Hi" } })).toEqual(NEW_CHAT);
    expect(
      decide("createSession", {
        body: { initialMessage: "Hi", firstPartyMcpPermissions: ["workspace:admin"] },
      }),
    ).toEqual(
      unless("access", {
        kind: "within",
        holder: { kind: "own_chat" },
        wants: [
          ["permissions", ["workspace:admin"]],
          ["capabilities", "all"],
          ["vaults", { mode: "all" }],
          ["chatTools", DEFAULT_TOOLS],
          ["newChatRules", { agentId: null }],
        ],
      }),
    );
    for (const field of ["mcpServers", "connectionAuthorities", "connectionAccounts"])
      expect(decide("createSession", { body: { [field]: [{ id: "x" }] } })).toEqual(asks("access"));
  });

  test("a schedule, webhook, agent setup or copy that gives more access asks", () => {
    for (const id of ["createScheduledTask", "updateScheduledTask"]) {
      const call = (body: object) => ({ pathParameters: { taskId: CHAT }, body });
      const plain = { name: "Weekly", agentConfig: { prompt: "Hi" } };
      expect(outcome(id, call(plain))).toBe("within");
      for (const body of [
        { connectionAuthorities: [{ connectionId: CHAT }] },
        { adoptSessionSettings: true },
        { agentLearning: { settings: { knowledge: "automatic" } } },
      ])
        expect([id, body, outcome(id, call(body))]).toEqual([id, body, "access"]);
      for (const body of [
        { agentConfig: { firstPartyMcpPermissions: ["sessions:create"] } },
        { vaultPolicy: { mode: "all" } },
      ])
        expect(outcome(id, call(body))).toBe("within");
    }
    // A power of the organization's is given anew, whoever has it.
    for (const id of ["createSession", "createScheduledTask"])
      expect(
        decide(id, {
          body: {
            firstPartyMcpPermissions: ["account:admin"],
            agentConfig: { firstPartyMcpPermissions: ["account:admin"] },
          },
        }),
      ).toEqual(asks("access"));
    expect(
      outcome("createScheduledTask", { body: { agentConfig: { mcpServers: [{ id: "x" }] } } }),
    ).toBe("access");
    expect(decide("updateWorkspaceWebhook", { body: { eventTypes: ["turn.failed"] } })).toEqual(
      asks("access"),
    );
    expect(decide("updateWorkspaceWebhook", { body: { enabled: false } })).toEqual(RUNS);
    expect(decide("updateWorkspaceWebhook", { body: { url: "https://example.com" } })).toEqual(
      asks("access"),
    );
  });

  test("a new chat's tools are compared as its route reads them", () => {
    const tools = (id: string, body: object) => {
      const decision = decide(id, { body });
      const [check] = (decision && !decision.runs && decision.checks) || [];
      return check?.kind === "within"
        ? check.wants.find(([name]) => name === "chatTools")?.[1]
        : undefined;
    };
    const mail = [{ kind: "mcp", id: "mail" }];
    expect(tools("createSession", { excludedMcpServerIds: ["mail"] })).toEqual({
      follows: { excludedMcpServerIds: ["mail"] },
      builtIn: null,
    });
    expect(tools("createSession", { tools: mail, firstPartyMcpTools: ["goal_set"] })).toEqual({
      tools: mail,
      builtIn: ["goal_set"],
    });
    // A schedule's own tools come on top of a policy, and are all there is without one.
    const toolPolicy = { mode: "workspace_default", excludedMcpServerIds: ["docs"] };
    expect(tools("createScheduledTask", { agentConfig: { tools: mail } })).toEqual({
      tools: mail,
      builtIn: null,
    });
    expect(tools("createScheduledTask", { agentConfig: { tools: mail, toolPolicy } })).toEqual({
      follows: { excludedMcpServerIds: ["docs"] },
      tools: mail,
      builtIn: null,
    });
    expect(tools("createScheduledTask", { name: "Weekly" })).toEqual(DEFAULT_TOOLS);
    // A draft gives only what it names.
    expect(tools("saveNewSessionDraft", { tools: mail })).toEqual({ tools: mail });
    expect(
      tools("saveNewSessionDraft", {
        tools: [],
        toolsProvided: false,
        options: { firstPartyMcpTools: ["goal_set"] },
      }),
    ).toEqual({ builtIn: ["goal_set"] });
    expect(outcome("saveNewSessionDraft", { body: { tools: [], toolsProvided: false } })).toBe(
      "runs",
    );
  });

  test("a call that may leave behind what asks or is blocked compares the rules", () => {
    const rules = (
      id: string,
      body: object,
      pathParameters: object = {},
    ): unknown[] | undefined => {
      const decision = decide(id, { body, pathParameters });
      const check = ((decision && !decision.runs && decision.checks) || []).find(
        (each) => each.kind === "within",
      );
      return check?.kind === "within"
        ? [check.holder, check.wants.find(([name]) => name.endsWith("Rules"))]
        : undefined;
    };
    const own = { kind: "own_chat" };
    const newChat = (agentId: string | null) => [own, ["newChatRules", { agentId }]];
    expect(rules("createSession", {})).toEqual(newChat(null));
    expect(rules("createSession", { agentId: CHAT })).toEqual(newChat(CHAT));
    expect(rules("createScheduledTask", { agentConfig: { agentId: CHAT } })).toEqual(newChat(CHAT));
    expect(rules("createScheduledTask", { name: "Weekly" })).toEqual(newChat(null));
    // Runs in a chat that is there already follow that chat's rules.
    const existing = { runMode: "existing_session", targetSessionId: CHAT };
    expect(rules("createScheduledTask", existing)?.[1]).toBeUndefined();
    expect(rules("createScheduledTask", { ...existing, targetSessionId: null })).toEqual(
      newChat(null),
    );

    const task = { taskId: CHAT };
    const schedule = (wanted: object) => [
      { kind: "schedule", id: CHAT },
      ["scheduleRules", wanted],
    ];
    const updated = (body: object) => rules("updateScheduledTask", body, task);
    expect(updated({ agentConfigPatch: { agentId: null } })).toEqual(schedule({ agentId: null }));
    expect(updated({ agentConfigPatch: { agentId: CHAT } })).toEqual(schedule({ agentId: CHAT }));
    // A whole configuration without an agent takes the one it had away.
    expect(updated({ agentConfig: { prompt: "Hi" } })).toEqual(schedule({ agentId: null }));
    expect(updated({ targetSessionId: CHAT })).toEqual(schedule(existing));
    expect(updated({ targetSessionId: null })).toEqual(schedule({ targetSessionId: null }));
    expect(updated({ runMode: "new_session_per_run" })).toEqual(
      schedule({ runMode: "new_session_per_run" }),
    );
    expect(updated({ name: "Weekly", agentConfigPatch: { prompt: "Hi" } })).toBeUndefined();

    expect(rules("forkSession", {}, { sessionId: CHAT })).toEqual([
      { kind: "chat", id: CHAT },
      ["forkedRules", true],
    ]);
    for (const [id, parameter] of [
      ["deleteAgent", "agentId"],
      ["deleteBotTemplate", "templateId"],
    ] as const)
      expect(rules(id, {}, { [parameter]: CHAT })).toEqual([
        { kind: "agent", id: CHAT },
        ["toolRules", []],
      ]);
  });

  test("a schedule nobody owns, an app's limits and a shared account ask", () => {
    expect(outcome("createScheduledTask", { body: { runAs: "creator" } })).toBe("within");
    expect(decide("createScheduledTask", { body: { runAs: "workspace" } })).toEqual(asks("access"));
    for (const id of ["updateSiteLimitProfile", "codexDisconnect"])
      expect(decide(id)).toEqual(asks("person_or_organization"));
    for (const id of ["createAgent", "createAgentFromTemplate"]) {
      expect(decide(id, { body: { name: "x" } })).toEqual(RUNS);
      expect(
        decide(id, {
          body: { repositories: [{ githubInstallationId: 1, githubRepositoryId: 2 }] },
        }),
      ).toEqual(asks("access"));
    }
  });

  test("showing asks only when what is shown was private", () => {
    for (const [id, parameter, kind] of [
      ["updateSessionVisibility", "sessionId", "chat"],
      ["forkSession", "sessionId", "chat"],
      ["updateFileVisibility", "fileId", "file"],
      ["updateWorkspaceArtifactVisibility", "artifactId", "app"],
      ["updateEditableArtifactVisibility", "artifactId", "document"],
      ["updateScheduledTask", "taskId", "schedule"],
      ["updateChannel", "channelId", "project"],
      ["updateEventSource", "sourceId", "event_source"],
    ] as const) {
      const pathParameters = { [parameter]: CHAT };
      const shown = decide(id, { pathParameters, body: { visibility: "workspace" } });
      expect(shown).toMatchObject({
        reason: "access",
        checks: expect.arrayContaining([{ kind: "shared", item: { kind, id: CHAT } }]),
      });
      // A fork compares the rules it leaves behind, whoever sees it.
      expect([id, outcome(id, { pathParameters, body: { visibility: "private" } })]).toEqual([
        id,
        id === "forkSession" ? "within" : "runs",
      ]);
    }
    // Something new was never private.
    for (const id of ["createAgent", "createChannel"])
      expect(outcome(id, { body: { visibility: "workspace" } })).toBe("runs");
    for (const id of ["createSession", "createScheduledTask"])
      expect(decide(id, { body: { visibility: "workspace" } })).toEqual(NEW_CHAT);
    // Without the field the call can't be judged.
    expect(decide("updateSessionVisibility", { body: {} })).toEqual(asks("access"));
    const reach = (...ids: string[]) =>
      outcome("updateFileReach", {
        pathParameters: { fileId: CHAT },
        body: { reachWorkspaceIds: ids },
      });
    expect(reach(HERE)).toBe("runs");
    expect(reach(HERE, ELSEWHERE)).toBe("outside");
    expect(outcome("updateFileReach", { body: {} })).toBe("outside");
  });

  test("a tool's approval may be tightened, never loosened", () => {
    for (const [id, field] of [
      ["updateSessionMcpToolPermissions", "permission"],
      ["updateConnectorToolPermissions", "permission"],
      ["updateGitHubActionPolicy", "decision"],
    ] as const) {
      expect(outcome(id, { body: { [field]: "block" } })).toBe("runs");
      expect(outcome(id, { body: { [field]: "ask" } })).toBe("nothing_blocked");
      for (const body of [{ [field]: "allow" }, {}])
        expect(decide(id, { body })).toEqual(asks("access"));
    }
    expect(outcome("updateSessionMcpApprovalPolicy", { body: { requireApproval: true } })).toBe(
      "runs",
    );
    expect(outcome("updateSessionMcpApprovalPolicy", { body: { requireApproval: false } })).toBe(
      "access",
    );
  });

  test("deleting runs where it can be undone", () => {
    const item = "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId";
    expect(outcome(item)).toBe("own");
    expect(outcome(item, { query: { permanent: "true" } })).toBe("secret");
    expect(outcome("DELETE /v1/workspaces/:workspaceId/vaults/:vaultId")).toBe("secret");
  });

  test("an ordinary new chat and goal change, as an agent sends them, runs", async () => {
    const chat = decide("createSession", {
      body: {
        initialMessage: "Take over the weekly report.",
        agentAccess: "workspace",
        visibility: "workspace",
        goal: { text: "Weekly report", successCriteria: "Sent", mutationPolicy: "preserve_intent" },
        agent: { profile: "default" },
        model: "scripted-model",
        reasoningEffort: "high",
        channelId: CHAT,
        memoryScope: "workspace",
        sandboxBackend: "selfhosted",
        targetSandboxId: CHAT,
        firstPartyMcpPermissions: ["sessions:create"],
      },
    })!;
    // Only what its own chat has too.
    expect(chat).toMatchObject({ checks: [{ kind: "within", holder: { kind: "own_chat" } }] });
    expect(await settledWorkspaceAccess(chat, async () => true)).toEqual(RUNS);
    const goal = decide("updateGoal", {
      pathParameters: { sessionId: CHAT },
      body: {
        changeKind: "refinement",
        expectedObjectiveRevision: 3,
        rationale: "Clearer",
        successCriteria: "Sent every Monday",
        text: "Weekly report",
      },
    })!;
    expect(await settledWorkspaceAccess(goal, async () => true)).toEqual(RUNS);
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
      ["updateSidebarLayout", { scope: "personal" }],
    ] as const)
      expect([id, decide(id, { body })]).toEqual([id, RUNS]);
  });

  test("a change to an existing record asks until the server finds it is the workspace's own", async () => {
    const wider = asks("person_or_organization");
    const record = (kind: WorkspaceAccessRecord["kind"], id = CHAT) =>
      unless("person_or_organization", { kind: "own", record: { kind, id } });
    const learned = (kind: "skill" | "knowledge", learning: "skills" | "knowledge") =>
      unless(
        "person_or_organization",
        { kind: "own", record: { kind, id: CHAT } },
        { kind: "automatic", learning },
      );
    // Something new is the workspace's own, if agents may publish it at all.
    expect(decide("saveWorkspaceSkill", { body: { expectedRevisionId: null } })).toEqual(
      unless("approval", { kind: "automatic", learning: "skills" }),
    );
    expect(
      decide("saveKnowledgeEntry", { body: { expectedVersion: 0, scope: "workspace" } }),
    ).toEqual(unless("approval", { kind: "automatic", learning: "knowledge" }));
    expect(decide("updateRig", { pathParameters: { rigId: CHAT } })).toEqual(record("rig"));
    expect(decide("updateAgent", { pathParameters: { agentId: CHAT } })).toEqual(record("agent"));
    expect(decide("removeWorkspaceSkill", { pathParameters: { skillId: CHAT } })).toEqual(
      learned("skill", "skills"),
    );
    for (const body of [
      { entryId: CHAT, expectedVersion: 1, scope: "workspace" },
      { entryId: CHAT, expectedVersion: 0 },
    ])
      expect(decide("saveKnowledgeEntry", { body })).toEqual(learned("knowledge", "knowledge"));
    // An agent by its older name.
    const pathParameters = { templateId: CHAT };
    expect(outcome("deleteBotTemplate", { pathParameters })).toBe("own+within");
    expect(
      outcome("updateBotTemplate", { pathParameters, body: { visibility: "workspace" } }),
    ).toBe("own+shared");
    // Every action whose path names such a record says so.
    const named =
      /\/(rigs\/:rigId|agents\/:agentId|entries\/:entryId|vaults\/:vaultId|bot-templates\/:templateId)(\/|$)/;
    for (const entry of changesInsideAWorkspace()) {
      if (!named.test(entry.path) || !WORKSPACE_ACCESS_RUNS.has(entry.id)) continue;
      if (/slack|download-url/.test(entry.path)) continue;
      expect([entry.id, outcome(entry.id)]).toEqual([entry.id, expect.stringMatching(/^own/)]);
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

  test("an id counts as named only when the question says the name the server read", () => {
    const workspaceId = { kind: "workspace", name: "Sales" };
    const sessionId = { kind: "chat", name: "Q3 plan" };
    const named = (toolName: string, args: object, targets?: object) =>
      otherWorkspaceToolNamedArguments(
        call(toolName, { workspaceId: ELSEWHERE, ...args })!,
        targets as never,
      );
    const both = { workspaceId, sessionId };
    const one = { sessionId: CHAT };
    expect(named("session_queue_message", one, both)).toEqual(["/sessionId", "/workspaceId"]);
    expect(named("session_wait", { targets: [one] }, both)).toEqual(["/targets", "/workspaceId"]);
    // Several chats are only "chats", and one that wasn't read is only "a chat".
    expect(named("session_wait", { targets: [one, { sessionId: HERE }] }, both)).toEqual([
      "/workspaceId",
    ]);
    expect(named("session_get", one, { workspaceId })).toEqual(["/workspaceId"]);
    expect(named("session_get", one, { workspaceId, sessionId: { kind: "chat" } })).toEqual([
      "/workspaceId",
    ]);
    expect(named("session_get", one, { sessionId })).toEqual(["/sessionId"]);
    expect(named("session_get", one)).toEqual([]);
    // "New conversation" may be any of several.
    expect(
      named("session_get", one, {
        workspaceId,
        sessionId: { kind: "chat", name: "New conversation", unnamed: true },
      }),
    ).toEqual(["/workspaceId"]);
    // A long name is quoted only in part, and another may start the same way.
    const start = "Review the approval cards on phones and in the web app. ".repeat(2).slice(0, 79);
    const [first, second] = ["A", "B"].map((end) => ({
      workspaceId,
      sessionId: { kind: "chat", name: `${start} and then ${end}` },
    }));
    const queue = call("session_queue_message", { workspaceId: ELSEWHERE, ...one })!;
    expect(otherWorkspaceToolTitle(queue, first)).toBe(otherWorkspaceToolTitle(queue, second));
    expect(named("session_queue_message", one, first)).toEqual(["/workspaceId"]);
    expect(
      named("session_queue_message", one, {
        workspaceId: { kind: "workspace", name: "Sales ".repeat(30) },
        sessionId,
      }),
    ).toEqual(["/sessionId"]);
    expect(
      named("session_queue_message", one, {
        workspaceId,
        sessionId: { kind: "chat", name: "x".repeat(80) },
      }),
    ).toEqual(["/sessionId", "/workspaceId"]);
    // These questions never name a chat, so one the call names stays listed.
    for (const tool of ["sessions_list", "decision_card"])
      expect(named(tool, one, both)).toEqual(["/workspaceId"]);
    expect(named("sessions_list", { workspaceId: "all" })).toEqual(["/workspaceId"]);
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
