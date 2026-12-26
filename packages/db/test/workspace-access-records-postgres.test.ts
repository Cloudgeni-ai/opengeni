import { afterAll, beforeAll, expect, test } from "bun:test";
import { allAgentCapabilities } from "@opengeni/contracts";
import {
  settledWorkspaceAccess,
  type WorkspaceAccessCheck,
  workspaceAccessCallDecision,
} from "@opengeni/contracts/app-action-workspace-access";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createDb, type DbClient, workspaceAccessCheckHolds } from "../src";

/* What a chat with full access in its workspace asks PostgreSQL before a call,
   as the person who gave it. */
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-access-records");
  if (!shared && requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
  if (shared) client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

/** How a person's chat is stored unless they chose its tools. */
const FOLLOWS_DEFAULTS = {
  mode: "workspace_default",
  inheritedFromSessionId: null,
  firstPartyMode: "workspace_default",
};

/** A person in a workspace, and rows in it that nothing but these reads looks at. */
async function setting() {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Acme') returning id`;
  const accountId = account!.id;
  const workspace = async (name: string) => {
    const [row] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${accountId}, ${name}) returning id`;
    await admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${row!.id}, ${accountId})`;
    return row!.id;
  };
  const workspaceId = await workspace("Shop");
  const elsewhere = await workspace("Office");
  const subjectId = `user:${crypto.randomUUID()}`;
  await admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'member', 'active', ${await workspace("Personal")})`;
  for (const id of [workspaceId, elsewhere])
    await admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${id}, ${subjectId}, 'admin', ${admin.json(["workspace:admin"])})`;
  const chat = async (
    values: {
      workspaceId?: string;
      visibility?: string;
      permissions?: string[] | null;
      vaultPolicy?: object;
      agentConfig?: object | null;
      toolPolicy?: object;
      tools?: object[];
      builtIn?: string[];
      agentId?: string;
      parentId?: string;
      approvals?: Record<string, unknown>;
      setup?: boolean;
    } = {},
  ) => {
    const id = crypto.randomUUID();
    await admin`
      insert into sessions (id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        created_by_kind, created_by_subject_id)
      values (${id}, ${accountId}, ${values.workspaceId ?? workspaceId}, 'Hi', 'test-model',
        'medium', 'standard', 'none', ${id},
        ${admin.json({ mode: "explicit", inheritedFromSessionId: null })}, ${id}, 'idle',
        'subject', ${subjectId})`;
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        update sessions set visibility = ${values.visibility ?? "workspace_shared"},
          first_party_mcp_permissions = ${values.permissions ? tx.json(values.permissions) : null},
          vault_policy = ${tx.json((values.vaultPolicy ?? { mode: "all" }) as never)},
          agent_config = ${values.agentConfig ? tx.json(values.agentConfig as never) : null},
          tool_policy = ${tx.json((values.toolPolicy ?? FOLLOWS_DEFAULTS) as never)},
          tools = ${tx.json((values.tools ?? []) as never)},
          first_party_mcp_tools = ${tx.json(values.builtIn ?? ["goal_set"])},
          agent_id = ${values.agentId ?? null}, parent_session_id = ${values.parentId ?? null},
          mcp_approval_policies = ${tx.json((values.approvals ?? {}) as never)},
          metadata = ${tx.json((values.setup ? { agentSetup: { phase: "x" } } : {}) as never)}
        where id = ${id}`;
    });
    return id;
  };
  const agent = async (permission?: string) => {
    const name = `Agent ${crypto.randomUUID()}`;
    const rules = permission ? [{ connector: "mail", tool: null, permission }] : [];
    const [row] = await admin<{ id: string }[]>`
      insert into agents (account_id, workspace_id, visibility, name, name_key, origin,
        tool_permissions)
      values (${accountId}, ${workspaceId}, 'workspace', ${name}, ${name.toLowerCase()}, 'app',
        ${admin.json(rules)})
      returning id`;
    return row!.id;
  };
  const holds = (check: WorkspaceAccessCheck, sessionId: string) =>
    workspaceAccessCheckHolds(client!.db, { accountId, workspaceId, subjectId, sessionId }, check);
  /** Whether the call a chat makes runs, as the API and the worker decide it. */
  const runs = async (own: string, id: string, body: object, pathParameters: object = {}) => {
    const decision = await settledWorkspaceAccess(
      workspaceAccessCallDecision({ id, body, pathParameters }, workspaceId)!,
      (check) => holds(check, own),
    );
    return decision.runs;
  };
  return { admin, accountId, workspaceId, elsewhere, subjectId, chat, agent, holds, runs };
}

test("every lookup reads, and what isn't there never counts", async () => {
  if (!client) return;
  const { chat, holds } = await setting();
  const own = await chat();
  for (const id of [crypto.randomUUID(), "a".repeat(32), "undefined"]) {
    for (const kind of ["rig", "agent", "knowledge", "document", "skill", "connection"] as const)
      expect([kind, await holds({ kind: "own", record: { kind, id } }, own)]).toEqual([
        kind,
        false,
      ]);
    for (const kind of [
      "chat",
      "file",
      "app",
      "document",
      "agent",
      "schedule",
      "project",
      "event_source",
    ] as const)
      expect([kind, await holds({ kind: "shared", item: { kind, id } }, own)]).toEqual([
        kind,
        false,
      ]);
    for (const kind of ["chat", "schedule", "agent"] as const)
      expect([
        kind,
        await holds({ kind: "within", holder: { kind, id }, wants: [["vaults", null]] }, own),
      ]).toEqual([kind, false]);
  }
  // A vault that isn't there is an error, which asks too.
  await expect(
    holds({ kind: "own", record: { kind: "vault", id: crypto.randomUUID() } }, own),
  ).rejects.toThrow();
});

test("a chat already seen by the workspace is shown to nobody new", async () => {
  if (!client) return;
  const { elsewhere, chat, holds } = await setting();
  const own = await chat();
  const shown = async (id: string) =>
    await holds({ kind: "shared", item: { kind: "chat", id } }, own);
  expect(await shown(await chat())).toBe(true);
  expect(await shown(await chat({ visibility: "user_private" }))).toBe(false);
  expect(await shown(await chat({ workspaceId: elsewhere }))).toBe(false);
});

test("a new chat gets what this one has, a changed one what it had", async () => {
  if (!client) return;
  const { workspaceId, admin, chat, holds } = await setting();
  const everything = { from: "all", capabilities: allAgentCapabilities(), unavailable: [] };
  const plain = [
    ["capabilities", "all"],
    ["vaults", { mode: "all" }],
  ] as const;
  const newFrom = async (own: string, wants: readonly (readonly [string, unknown])[] = plain) =>
    await holds({ kind: "within", holder: { kind: "own_chat" }, wants } as never, own);
  expect(await newFrom(await chat({ agentConfig: everything }))).toBe(true);
  // From before chats kept what they may use.
  expect(await newFrom(await chat())).toBe(true);
  const vaultId = crypto.randomUUID();
  const limited = await chat({
    agentConfig: everything,
    vaultPolicy: { mode: "selected", vaultIds: [vaultId] },
    permissions: ["sessions:create"],
  });
  expect(await newFrom(limited)).toBe(false);
  const same = { mode: "selected", vaultIds: [vaultId] };
  expect(
    await newFrom(limited, [
      ["vaults", same],
      ["permissions", ["sessions:create"]],
    ]),
  ).toBe(true);
  expect(await newFrom(limited, [["permissions", ["workspace:admin"]]])).toBe(false);
  const withoutSecrets = await chat({
    agentConfig: {
      ...everything,
      capabilities: { ...allAgentCapabilities(), secrets: false },
    },
  });
  expect(await newFrom(withoutSecrets)).toBe(false);

  const other = await chat({ vaultPolicy: same });
  const change = async (id: string, wants: readonly unknown[]) =>
    await holds({ kind: "within", holder: { kind: "chat", id }, wants } as never, limited);
  expect(await change(other, [["vaults", { mode: "selected", vaultIds: [] }]])).toBe(true);
  expect(await change(other, [["vaults", { mode: "all" }]])).toBe(false);
  // Only this chat's own missing configuration reads as everything.
  expect(await change(other, [["capabilities", "all"]])).toBe(false);

  const defaults = async (value: object) =>
    await holds(
      {
        kind: "within",
        holder: { kind: "workspace" },
        wants: [["sessionToolDefaults", value]],
      } as never,
      limited,
    );
  await admin`
    update workspaces set settings = settings || ${admin.json({ sessionToolDefaults: { inheritConnectedMcpServers: true, mcpServerIds: ["a"] } })}
    where id = ${workspaceId}`;
  expect(await defaults({ inheritConnectedMcpServers: false, mcpServerIds: [] })).toBe(true);
  expect(await defaults({ mcpServerIds: ["a", "b"] })).toBe(false);
});

test("a new chat gets no tools or permissions the one that makes it doesn't have", async () => {
  if (!client) return;
  const { workspaceId, admin, chat, runs } = await setting();
  const everything = { from: "all", capabilities: allAgentCapabilities(), unavailable: [] };
  // A new top-level agent as an agent asks for one: a goal, a model, a machine.
  const ordinary = {
    goal: { text: "Weekly report", successCriteria: "Sent" },
    model: "test-model",
    profile: null,
    timeZone: "Europe/Oslo",
    channelId: crypto.randomUUID(),
    visibility: "workspace",
    workingDir: "/srv/report",
    agentAccess: "workspace",
    latencyMode: "standard",
    memoryScope: "workspace",
    idempotencyKey: crypto.randomUUID(),
    initialMessage: "Take over the weekly report.",
    sandboxBackend: "selfhosted",
    reasoningEffort: "high",
    targetSandboxId: crypto.randomUUID(),
  };
  const schedule = { name: "Weekly", agentConfig: { prompt: "Report" } };
  const both = async (own: string) => [
    await runs(own, "createSession", ordinary),
    await runs(own, "createScheduledTask", schedule),
  ];
  const usual = await chat({ agentConfig: everything });
  expect(await both(usual)).toEqual([true, true]);
  // From before chats kept what they may use.
  expect(await both(await chat())).toEqual([true, true]);

  // Each of these has less than the defaults, so a new chat with them asks.
  const mail = { kind: "mcp", id: "mail" };
  const narrowed = {
    permissions: { permissions: ["sessions:create"] },
    exclusion: { toolPolicy: { ...FOLLOWS_DEFAULTS, excludedMcpServerIds: ["mail"] } },
    "chosen connectors": {
      toolPolicy: { ...FOLLOWS_DEFAULTS, mode: "explicit" },
      tools: [mail],
    },
    "chosen built-in tools": { toolPolicy: { ...FOLLOWS_DEFAULTS, firstPartyMode: "explicit" } },
    "no word on built-in tools": {
      toolPolicy: { mode: "workspace_default", inheritedFromSessionId: null },
    },
  };
  for (const [name, values] of Object.entries(narrowed))
    for (const agentConfig of [everything, null])
      expect([name, await both(await chat({ ...values, agentConfig }))]).toEqual([
        name,
        [false, false],
      ]);

  // One whose tools were chosen starts another with the same or fewer.
  const chosen = await chat({
    agentConfig: everything,
    toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    tools: [mail],
    builtIn: ["goal_set", "session_get"],
  });
  const same = { ...ordinary, tools: [mail], firstPartyMcpTools: ["goal_set"] };
  expect(await runs(chosen, "createSession", same)).toBe(true);
  expect(
    await runs(chosen, "createSession", { ...same, tools: [mail, { kind: "mcp", id: "docs" }] }),
  ).toBe(false);
  expect(await runs(chosen, "createSession", { ...same, firstPartyMcpTools: ["goal_pause"] })).toBe(
    false,
  );
  // Without a record of what it may use, that is what its tools come to.
  const old = await chat({
    toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
    tools: [mail],
    builtIn: ["goal_set"],
  });
  const goals = { ...ordinary, tools: [], firstPartyMcpTools: ["goal_set"] };
  expect(await runs(old, "createSession", goals)).toBe(false);
  expect(
    await runs(old, "createSession", {
      ...goals,
      agent: { capabilities: { from: "none", goals: true } },
    }),
  ).toBe(true);

  // A chat that follows the workspace's own list has only what is on it now.
  const list = { ...ordinary, firstPartyMcpTools: ["goal_set"] };
  expect(await runs(usual, "createSession", list)).toBe(true);
  await admin`
    update workspaces set settings = settings ||
      ${admin.json({ sessionToolDefaults: { firstPartyMcpTools: ["session_get"] } })}
    where id = ${workspaceId}`;
  expect(await runs(usual, "createSession", list)).toBe(false);
  expect(await runs(usual, "createSession", ordinary)).toBe(true);
});

test("rules that ask or block aren't left behind without a question", async () => {
  if (!client) return;
  const { admin, accountId, workspaceId, subjectId, chat, agent, runs } = await setting();
  const [plain, ruled, other] = [await agent("allow"), await agent("ask"), await agent("block")];
  /** A new chat and a new schedule, with this agent or none. */
  const starts = async (own: string, agentId?: string) => [
    await runs(own, "createSession", { initialMessage: "Hi", agentId }),
    await runs(own, "createScheduledTask", { name: "Weekly", agentConfig: { agentId } }),
  ];
  const fork = (id: string) => runs(own, "forkSession", {}, { sessionId: id });
  const own = await chat({ agentId: plain });
  expect(await starts(own)).toEqual([true, true]);
  expect(await starts(own, ruled)).toEqual([true, true]);
  expect(await fork(own)).toBe(true);

  const withRules = await chat({ agentId: ruled });
  expect(await starts(withRules)).toEqual([false, false]);
  expect(await starts(withRules, plain)).toEqual([false, false]);
  expect(await starts(withRules, ruled)).toEqual([true, true]);
  // A fork keeps the chat's own agent, approval rules and setup, not those above it.
  expect(await fork(withRules)).toBe(true);
  const below = await chat({ parentId: await chat({ parentId: withRules }) });
  expect(await starts(below)).toEqual([false, false]);
  expect(await starts(below, ruled)).toEqual([true, true]);
  expect(await fork(below)).toBe(false);
  const belowOther = await chat({ parentId: withRules, agentId: other });
  expect(await starts(belowOther, other)).toEqual([false, false]);
  expect(await fork(belowOther)).toBe(false);

  for (const policy of [true, ["send"]]) {
    const asks = await chat({ approvals: { mail: policy } });
    expect(await starts(asks)).toEqual([false, false]);
    expect(await fork(asks)).toBe(true);
  }
  expect(await starts(await chat({ approvals: { mail: false, docs: [] } }))).toEqual([true, true]);
  const setup = await chat({ setup: true });
  expect(await starts(setup)).toEqual([false, false]);
  expect(await fork(setup)).toBe(true);
  expect(await fork(await chat({ parentId: setup }))).toBe(false);

  const schedule = async (agentConfig: object, target: string | null = null) => {
    const [task] = await admin<{ id: string }[]>`
      insert into scheduled_tasks (account_id, workspace_id, name, schedule, temporal_schedule_id,
        agent_config, execution_digest, visibility, created_by_kind, created_by_subject_id,
        run_mode, reusable_session_id)
      values (${accountId}, ${workspaceId}, 'Weekly', ${admin.json({ type: "manual" })},
        ${`t-${crypto.randomUUID()}`}, ${admin.json(agentConfig as never)}, ${"d".repeat(64)},
        'workspace_shared', 'subject', ${subjectId},
        ${target ? "existing_session" : "new_session_per_run"}, ${target})
      returning id`;
    return task!.id;
  };
  const update = (taskId: string, body: object) =>
    runs(own, "updateScheduledTask", body, { taskId });
  const patch = (agentId: string | null) => ({ agentConfigPatch: { agentId } });
  const guarded = await schedule({ prompt: "Hi", agentId: ruled });
  expect(await update(guarded, patch(null))).toBe(false);
  expect(await update(guarded, patch(plain))).toBe(false);
  expect(await update(guarded, patch(ruled))).toBe(true);
  expect(await update(guarded, { agentConfig: { prompt: "Hi", tools: [] } })).toBe(false);
  expect(await update(await schedule({ prompt: "Hi", agentId: plain }), patch(null))).toBe(true);
  // Runs that go to a chat with rules stay there; those of one without may move.
  const alone = { runMode: "new_session_per_run", targetSessionId: null };
  expect(await update(await schedule({}, withRules), alone)).toBe(false);
  expect(await update(await schedule({}, withRules), { targetSessionId: withRules })).toBe(true);
  expect(await update(await schedule({}, withRules), { name: "Monthly" })).toBe(true);
  expect(await update(await schedule({}, await chat()), alone)).toBe(true);

  expect(await runs(own, "deleteAgent", {}, { agentId: ruled })).toBe(false);
  expect(await runs(own, "deleteBotTemplate", {}, { templateId: other })).toBe(false);
  expect(await runs(own, "deleteAgent", {}, { agentId: plain })).toBe(true);
}, 60_000);

test("a goal's changes run unless the person reviews them, or the call loosens that", async () => {
  if (!client) return;
  const { admin, accountId, workspaceId, chat, holds } = await setting();
  const own = await chat();
  const withGoal = async (policy: string) => {
    const sessionId = await chat();
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into session_goals (account_id, workspace_id, session_id, text, created_by,
          mutation_policy)
        values (${accountId}, ${workspaceId}, ${sessionId}, 'Sell', 'api', ${policy})`;
    });
    return sessionId;
  };
  const changes = async (sessionId: string, mutationPolicy?: string) =>
    await holds({ kind: "goal", sessionId, ...(mutationPolicy ? { mutationPolicy } : {}) }, own);
  const open = await withGoal("preserve_intent");
  expect(await changes(open)).toBe(true);
  expect(await changes(open, "review_changes")).toBe(true);
  expect(await changes(open, "autonomous_adaptation")).toBe(false);
  const reviewed = await withGoal("review_changes");
  expect(await changes(reviewed)).toBe(false);
  expect(await changes(reviewed, "preserve_intent")).toBe(false);
  expect(await changes(await chat())).toBe(true);
});

test("a tool may ask where nothing is blocked, and learning publishes where it is automatic", async () => {
  if (!client) return;
  const { admin, accountId, workspaceId, subjectId, chat, holds } = await setting();
  const own = await chat();
  const opens = (connectionId: string | null) =>
    holds({ kind: "nothing_blocked", connectionId }, own);
  expect(await opens(null)).toBe(true);
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into connector_action_policies (account_id, workspace_id, server_id, connection_id, tool_name, action_name, policy,
        created_by_subject_id, updated_by_subject_id)
      values (${accountId}, ${workspaceId}, 'mail', 'mail', 'send', 'send', 'block', ${subjectId}, ${subjectId})`;
  });
  expect(await opens("mail")).toBe(false);
  expect(await opens(null)).toBe(false);
  expect(await opens("docs")).toBe(true);

  for (const learning of ["knowledge", "instructions", "skills"] as const)
    expect(await holds({ kind: "automatic", learning }, own)).toBe(true);
});
