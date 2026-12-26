import { afterAll, beforeAll, expect, test } from "bun:test";
import { allAgentCapabilities } from "@opengeni/contracts";
import type { WorkspaceAccessCheck } from "@opengeni/contracts/app-action-workspace-access";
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
          agent_config = ${values.agentConfig ? tx.json(values.agentConfig as never) : null}
        where id = ${id}`;
    });
    return id;
  };
  const holds = (check: WorkspaceAccessCheck, sessionId: string) =>
    workspaceAccessCheckHolds(client!.db, { accountId, workspaceId, subjectId, sessionId }, check);
  return { admin, accountId, workspaceId, elsewhere, subjectId, chat, holds };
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
