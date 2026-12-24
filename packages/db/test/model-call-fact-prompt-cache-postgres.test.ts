import { afterAll, beforeAll, expect, test } from "bun:test";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { PromptCacheRequestFingerprint } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  ensureManagedAccessForUser,
  recordModelCallFact,
} from "../src/index";
import { withRlsContext, withWorkspaceSubjectRls } from "../src/database";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";
import {
  type SubscriptionSessionBinding,
  writeSubscriptionSessionBinding,
} from "../src/subscription-core-repository";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const db = await acquireSharedTestDatabase("model-call-fact-prompt-cache");
  if (!db) throw new Error("test postgres unavailable");
  shared = db;
  client = createDb(db.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const digest = (seed: string) => seed.repeat(16).slice(0, 16);
const fingerprint = (system: string): PromptCacheRequestFingerprint => ({
  v: 1,
  tools: digest("a"),
  system: digest(system),
  items: 4,
  history: [
    [1, digest("1")],
    [2, digest("2")],
    [4, digest("4")],
  ],
});

async function scope() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "cache",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "cache",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, sessionId: session.id };
}

const call = (
  base: Awaited<ReturnType<typeof scope>>,
  input: {
    at: number;
    inputTokens: number | null;
    cachedTokens: number | null;
    promptCache?: Parameters<typeof recordModelCallFact>[1]["promptCache"];
    connectionId?: string;
    model?: string;
  },
  db = client.db,
) =>
  recordModelCallFact(db, {
    ...base,
    turnId: crypto.randomUUID(),
    sourceKey: crypto.randomUUID(),
    provider: "anthropic",
    providerApi: "messages",
    model: input.model ?? "claude-test",
    connectionId: input.connectionId ?? null,
    billingPath: "external",
    pricedCostMicros: 0,
    inputTokens: input.inputTokens,
    cachedTokens: input.cachedTokens,
    occurredAt: new Date(input.at),
    ...(input.promptCache === undefined ? {} : { promptCache: input.promptCache }),
  });

test("a warm miss is classified against the previous call of the same model", async () => {
  const base = await scope();
  const start = Date.UTC(2026, 0, 1);
  const first = await call(base, {
    at: start,
    inputTokens: 200_000,
    cachedTokens: 190_000,
    promptCache: { request: fingerprint("b") },
  });
  expect(first.promptCacheDiagnostics).toEqual({ request: fingerprint("b") });

  const changed = await call(base, {
    at: start + 30_000,
    inputTokens: 201_000,
    cachedTokens: 29_739,
    promptCache: {
      request: fingerprint("c"),
      thinkingBlocksDropped: { prefix_binding_mismatch: 3 },
    },
  });
  expect(changed.promptCacheDiagnostics).toMatchObject({
    thinkingBlocksDropped: { prefix_binding_mismatch: 3 },
    warmMiss: {
      class: "system_changed",
      expectedCachedTokens: 200_000,
      previousSourceKey: first.sourceKey,
      gapMs: 30_000,
    },
  });

  const hit = await call(base, {
    at: start + 60_000,
    inputTokens: 202_000,
    cachedTokens: 200_500,
    promptCache: { request: fingerprint("c") },
  });
  expect(hit.promptCacheDiagnostics).toEqual({ request: fingerprint("c") });
}, 180_000);

test("calls without measured input do not hide a warm miss or reset its gap", async () => {
  const base = await scope();
  const start = Date.UTC(2026, 0, 1);
  const observed = { request: fingerprint("b") };
  // A measured prompt can warm the cache even when its cache read is unknown.
  const warm = await call(base, {
    at: start,
    inputTokens: 200_000,
    cachedTokens: null,
    promptCache: observed,
  });
  for (const [index, inputTokens] of [null, 0].entries()) {
    const interrupted = await call(base, {
      at: start + (index + 1) * 10_000,
      inputTokens,
      cachedTokens: null,
      promptCache: { request: fingerprint("c") },
    });
    expect(interrupted.inputTokens).toBe(inputTokens);
    expect(interrupted.promptCacheDiagnostics).toEqual({ request: fingerprint("c") });
  }
  const next = await call(base, {
    at: start + 30_000,
    inputTokens: 201_000,
    cachedTokens: 90_112,
    promptCache: observed,
  });
  expect(next.promptCacheDiagnostics?.warmMiss).toEqual({
    class: "unexplained",
    previousSourceKey: warm.sourceKey,
    expectedCachedTokens: 200_000,
    gapMs: 30_000,
  });
}, 180_000);

test("the shared prefix baseline starts with the first positive input count", async () => {
  const base = await scope();
  const start = Date.UTC(2026, 0, 1);
  const observed = { request: fingerprint("b") };
  await call(base, { at: start, inputTokens: null, cachedTokens: null, promptCache: observed });
  await call(base, { at: start + 1_000, inputTokens: 0, cachedTokens: 0, promptCache: observed });
  const first = await call(base, {
    at: start + 2_000,
    inputTokens: 60_000,
    cachedTokens: 43_520,
    promptCache: observed,
  });
  expect(first.promptCacheDiagnostics).toEqual(observed);
  const next = await call(base, {
    at: start + 3_000,
    inputTokens: 61_000,
    cachedTokens: 43_520,
    promptCache: observed,
  });
  expect(next.promptCacheDiagnostics?.warmMiss).toEqual({
    class: "shared_prefix_only",
    previousSourceKey: first.sourceKey,
    expectedCachedTokens: 60_000,
    gapMs: 1_000,
    sharedPrefixTokens: 43_520,
  });
}, 180_000);

test("a miss that reads only what the session's first call read stops at the shared prefix", async () => {
  const base = await scope();
  const start = Date.UTC(2026, 0, 1);
  const observed = { request: fingerprint("b") };
  // The first call reads the prefix other sessions wrote; the second warms the session.
  await call(base, { at: start, inputTokens: 60_000, cachedTokens: 43_520, promptCache: observed });
  await call(base, {
    at: start + 20_000,
    inputTokens: 200_000,
    cachedTokens: 59_000,
    promptCache: observed,
  });
  const warm = await call(base, {
    at: start + 40_000,
    inputTokens: 201_000,
    cachedTokens: 199_500,
    promptCache: observed,
  });
  expect(warm.promptCacheDiagnostics).toEqual(observed);
  const prefixOnly = await call(base, {
    at: start + 60_000,
    inputTokens: 202_000,
    cachedTokens: 43_520,
    promptCache: observed,
  });
  expect(prefixOnly.promptCacheDiagnostics?.warmMiss).toEqual({
    class: "shared_prefix_only",
    expectedCachedTokens: 201_000,
    previousSourceKey: warm.sourceKey,
    gapMs: 20_000,
    sharedPrefixTokens: 43_520,
  });
  const deeper = await call(base, {
    at: start + 80_000,
    inputTokens: 203_000,
    cachedTokens: 90_112,
    promptCache: observed,
  });
  expect(deeper.promptCacheDiagnostics?.warmMiss?.class).toBe("unexplained");
}, 180_000);

test("repair paths that omit the observation leave diagnostics empty", async () => {
  const base = await scope();
  const start = Date.UTC(2026, 0, 1);
  await call(base, { at: start, inputTokens: 200_000, cachedTokens: 190_000, promptCache: null });
  const repaired = await call(base, { at: start + 1_000, inputTokens: 200_000, cachedTokens: 0 });
  expect(repaired.promptCacheDiagnostics).toBeNull();
  const observed = await call(base, {
    at: start + 2_000,
    inputTokens: 200_000,
    cachedTokens: 0,
    promptCache: null,
  });
  expect(observed.promptCacheDiagnostics?.warmMiss?.class).toBe("unobserved");
}, 180_000);

async function connection(accountId: string, label: string): Promise<string> {
  const [row] = await shared.admin<{ id: string }[]>`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      allow_personal_workspaces, provider_account_id, plan_type, provider_state, label
    ) values (
      ${accountId}::uuid, 'codex', 'subscription', 'unused', 'shared', 'organization',
      true, ${`account-${label}`}, 'pro', '{}'::jsonb, ${label}
    ) returning id::text as id`;
  return row!.id;
}

/** A chat with an owner: an ownerless one keeps no binding. */
async function ownedChat(visibility: "workspace_shared" | "user_private") {
  const userId = `cache-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Cache",
  });
  const { accountId } = access.workspaceGrants[0]!;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${accountId}::uuid, 'Shared') returning id::text as id`;
  const workspaceId = workspace!.id;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role)
    values (${accountId}::uuid, ${workspaceId}::uuid, ${subjectId}, 'owner')`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}::uuid, ${accountId}::uuid)`;
  const session = await withWorkspaceSubjectRls(client.db, workspaceId, subjectId, (tx) =>
    createSession(tx, {
      accountId,
      workspaceId,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility,
      subjectId,
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
    }),
  );
  return { accountId, workspaceId, sessionId: session.id, subjectId };
}

for (const visibility of ["workspace_shared", "user_private"] as const)
  test(`a changed account is reported with its reason and cache state (${visibility} chat)`, async () => {
    const { subjectId, ...base } = await ownedChat(visibility);
    const start = Date.UTC(2026, 0, 1);
    const [a, b] = [await connection(base.accountId, "a"), await connection(base.accountId, "b")];
    let version: number | null = null;
    const bind = async (
      connectionId: string,
      lastSwitchReason: SubscriptionSessionBinding["lastSwitchReason"],
    ) => {
      version = await withWorkspaceSubjectRls(
        client.db,
        base.workspaceId,
        subjectId,
        async (tx) => {
          await tx.execute(
            sql`select set_config('opengeni.initiating_human_subject_id', ${subjectId}, true)`,
          );
          return await writeSubscriptionSessionBinding(tx, {
            ...base,
            provider: "codex",
            connectionId,
            modelId: "claude-test",
            choice: "automatic",
            onlyThisModel: false,
            lastModelCallAt: null,
            lastSwitchReason,
            expectedVersion: version,
          });
        },
      );
      expect(version).not.toBeNull();
    };
    const measured = { inputTokens: 200_000, cachedTokens: 199_000, promptCache: null };

    await bind(a, "initial");
    // The first call follows nothing, and the second stays on its account.
    expect(
      (await call(base, { ...measured, at: start, connectionId: a })).accountChange,
    ).toBeNull();
    expect(
      (await call(base, { ...measured, at: start + 1_000, connectionId: a })).accountChange,
    ).toBeNull();

    await bind(b, "failover_same_provider");
    const warm = await call(base, {
      ...measured,
      cachedTokens: 0,
      at: start + 31_000,
      connectionId: b,
      promptCache: { request: fingerprint("b") },
    });
    expect(warm.accountChange).toEqual({
      reason: "failover_same_provider",
      gapMs: 30_000,
      warm: true,
    });
    expect(warm.promptCacheDiagnostics?.warmMiss?.class).toBe("account_changed");

    // Another model's call in between does not hide or invent a change.
    expect(
      (await call(base, { ...measured, at: start + 32_000, connectionId: a, model: "title-model" }))
        .accountChange,
    ).toBeNull();

    await bind(a, "reselected_cold");
    expect(
      (await call(base, { ...measured, at: start + 31_000 + 3_600_000, connectionId: a }))
        .accountChange,
    ).toEqual({ reason: "reselected_cold", gapMs: 3_600_000, warm: false });

    // The chat has moved on, so its binding says nothing about this call.
    expect(
      (await call(base, { ...measured, at: start + 32_000 + 3_600_000, connectionId: b }))
        .accountChange,
    ).toEqual({ reason: "unknown", gapMs: 1_000, warm: true });

    // A call without a subscription account changes nothing.
    expect((await call(base, { ...measured, at: start + 7_200_000 })).accountChange).toBeNull();
  }, 180_000);

test("recording a call waits on the database twice", async () => {
  const base = await scope();
  const proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  const proxied = createDb(proxy.url, { max: 1 });
  try {
    const at = Date.UTC(2026, 0, 1);
    const input = (index: number) => ({
      at: at + index * 30_000,
      inputTokens: 1000 + index,
      cachedTokens: 900 + index,
      promptCache: { request: fingerprint("b") },
    });
    await call(base, input(0), proxied.db);
    await call(base, input(1), proxied.db);
    proxy.reset();
    const recorded = await call(base, input(2), proxied.db);
    expect(recorded.inputTokens).toBe(1002);
    expect(proxy.flights()).toBe(2);
    expect(
      proxy
        .statements()
        .map(
          (text) =>
            /^(?:begin|commit|with parent)|(?:into|from) "?(\w+)/i.exec(text.trim())![1] ?? "",
        ),
    ).toEqual(["", "", "session_turns", "model_call_facts", "model_call_facts", ""]);

    // One that cannot be stored says why.
    await expect(
      call(base, { ...input(3), connectionId: crypto.randomUUID() }, proxied.db),
    ).rejects.toMatchObject({ cause: { code: "23503" } });
    // Also inside another transaction, which goes on without it.
    await withRlsContext(proxied.db, base, async (tx) => {
      await expect(
        call(base, { ...input(3), connectionId: crypto.randomUUID() }, tx),
      ).rejects.toMatchObject({ cause: { code: "23503" } });
      expect((await call(base, input(4), tx)).inputTokens).toBe(1004);
    });
    const [stored] = await shared.admin<{ calls: number }[]>`
      select count(*)::int as calls from model_call_facts where session_id = ${base.sessionId}`;
    expect(stored!.calls).toBe(4);

    let index = 4;
    const runs = await refuseEachStatementOnce(proxy, async () => async () => {
      index += 1;
      expect((await call(base, input(index), proxied.db)).inputTokens).toBe(1000 + index);
    });
    const [repeated] = await shared.admin<{ calls: number }[]>`
      select count(*)::int as calls from model_call_facts where session_id = ${base.sessionId}`;
    expect(repeated!.calls).toBe(4 + runs);
  } finally {
    await proxied.close();
    await proxy.close();
  }
}, 180_000);
