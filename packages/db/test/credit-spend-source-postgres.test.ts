import { afterAll, beforeAll, expect, test } from "bun:test";
import { SESSION_TURN_SURFACES, type SessionTurnSurface } from "@opengeni/contracts";
import type {
  BillingCreditSourceSpend,
  BillingCreditSpendSource,
} from "@opengeni/contracts/billing-credit-spend";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  createDb,
  createSession,
  getBillingCreditDailySpend,
  initializeSessionStartAtomically,
  type DbClient,
} from "../src";
import { executeMigrationFile, parseBatchedBackfillMigration } from "../src/migrate";

// Spend source (migration 1881): every credit debit records the root origin
// of the work that spent it and whether a worker (child session) spent it.

let fixture: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const M = 1_000_000;

beforeAll(async () => {
  fixture = await acquireRestrictedRuntimeTestDatabase("credit-spend-source", "spend_source_data");
  if (!fixture) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(fixture.appUrl, { max: 4, searchPath: fixture.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await fixture?.release();
}, 180_000);

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Grant> {
  const suffix = crypto.randomUUID();
  const subjectId = `user:spend-source-${suffix}`;
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: `spend-source-account-${suffix}`,
    accountName: "Spend source account",
    workspaceExternalSource: "test",
    workspaceExternalId: `spend-source-workspace-${suffix}`,
    workspaceName: "Spend source workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}

async function started(
  grant: Grant,
  input: {
    surface: SessionTurnSurface | null;
    creator?: "person" | "service";
    context?: Record<string, unknown>;
    parentSessionId?: string | null;
    billingOrigin?: "app" | "api" | null;
  },
) {
  const session = await createSession(client!.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Run",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    parentSessionId: input.parentSessionId ?? null,
    createdBy:
      input.creator === "service"
        ? { kind: "service", subjectId: "spend-source-service" }
        : { kind: "subject", subjectId: grant.subjectId },
    ...(input.context ? { createdByContext: input.context } : {}),
  });
  const start = await initializeSessionStartAtomically(client!.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: { source: "spend-source-test" },
    surface: input.surface,
    billingOrigin: input.billingOrigin ?? null,
  });
  return { session, turn: start.turn! };
}

/** A model response settled like the turn worker settles one. */
async function modelDebit(grant: Grant, turn: { id: string; sessionId: string }, micros = M) {
  const sourceId = `${turn.id}:${crypto.randomUUID()}`;
  await applyCreditDebitAfterUse(client!.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    type: "model_usage_debit",
    amountMicros: micros,
    sourceType: "model_response",
    sourceId,
    idempotencyKey: `spend-source:${sourceId}`,
    metadata: { sessionId: turn.sessionId, turnId: turn.id, sourceKey: sourceId.split(":")[1] },
  });
  return sourceId;
}

async function stamped(accountId: string, sourceId: string) {
  const [row] = await fixture!.admin<
    { spend_source: string | null; spend_worker: boolean | null }[]
  >`
    select spend_source, spend_worker from credit_ledger_entries
    where account_id = ${accountId}::uuid and source_id = ${sourceId}`;
  if (!row) throw new Error(`no ledger row ${sourceId}`);
  return { source: row.spend_source, worker: row.spend_worker };
}

/** A later turn of the turn's chat; only the row matters, not the acceptance machinery. */
async function laterTurn(
  turnId: string,
  columns: { surface: SessionTurnSurface; initiator_context?: Record<string, unknown> },
) {
  const id = crypto.randomUUID();
  await fixture!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_turns
      select (jsonb_populate_record(null::session_turns, to_jsonb(turn) || ${JSON.stringify({
        id,
        status: "completed",
        initiating_human_subject_id: null,
        ...columns,
      })}::text::jsonb || jsonb_build_object('position', turn.position + 1))).*
      from session_turns turn where turn.id = ${turnId}::uuid`;
  });
  return { id };
}

test("a debit records the origin of the request its turn entered through", async () => {
  if (!client) return;
  const grant = await workspace();
  // Every surface needs an explicit source, so a new surface fails here
  // instead of quietly counting as other. Agent turns count under the turn
  // that started their chain (next test).
  const expected = {
    web: "interactive",
    slack: "interactive",
    voice: "interactive",
    scheduled: "schedule",
    automation: "schedule",
    api_key: "app",
    embedded: "app",
    site: "app",
    mcp: "app",
    system: "other",
  } satisfies Record<Exclude<SessionTurnSurface, "agent">, BillingCreditSpendSource>;
  for (const surface of SESSION_TURN_SURFACES) {
    if (surface === "agent") continue;
    const { turn } = await started(grant, { surface });
    const sourceId = await modelDebit(grant, turn);
    expect({ surface, ...(await stamped(grant.accountId, sourceId)) }).toEqual({
      surface,
      source: expected[surface],
      worker: false,
    });
  }
});

test("workers count under their root origin and are marked as workers", async () => {
  if (!client) return;
  const grant = await workspace();
  const via = (root: { session: { id: string }; turn: { id: string } }) => ({
    via: [{ kind: "agent", sessionId: root.session.id, turnId: root.turn.id }],
  });

  const chat = await started(grant, { surface: "web" });
  const chatWorker = await started(grant, {
    surface: "agent",
    creator: "person",
    context: via(chat),
    parentSessionId: chat.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, chatWorker.turn))).toEqual({
    source: "interactive",
    worker: true,
  });
  // A worker of a worker still reaches the chat through the first hop.
  const nested = await started(grant, {
    surface: "agent",
    creator: "person",
    context: {
      via: [
        { kind: "agent", sessionId: chat.session.id, turnId: chat.turn.id },
        { kind: "agent", sessionId: chatWorker.session.id, turnId: chatWorker.turn.id },
      ],
    },
    parentSessionId: chatWorker.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, nested.turn))).toEqual({
    source: "interactive",
    worker: true,
  });

  const scheduled = await started(grant, { surface: "scheduled", creator: "service" });
  const scheduledWorker = await started(grant, {
    surface: "agent",
    creator: "service",
    context: via(scheduled),
    parentSessionId: scheduled.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, scheduledWorker.turn))).toEqual({
    source: "schedule",
    worker: true,
  });

  const api = await started(grant, {
    surface: "api_key",
    creator: "service",
    billingOrigin: "api",
  });
  const apiWorker = await started(grant, {
    surface: "agent",
    creator: "service",
    context: via(api),
    parentSessionId: api.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, apiWorker.turn))).toEqual({
    source: "app",
    worker: true,
  });

  // Another agent's message into a chat that is not its child: the root
  // origin is the sender's, and the chat is not a worker.
  const peer = await started(grant, {
    surface: "agent",
    creator: "service",
    context: via(scheduled),
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, peer.turn))).toEqual({
    source: "schedule",
    worker: false,
  });

  // A legacy worker without provenance hops falls back to its own facts.
  const legacyWorker = await started(grant, {
    surface: "agent",
    creator: "person",
    parentSessionId: chat.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, legacyWorker.turn))).toEqual({
    source: "interactive",
    worker: true,
  });
  // A worker turn that names no hops (legacy, or an internal update) counts
  // under the first turn of its root session, not its own service facts.
  const unlinkedScheduledWorker = await started(grant, {
    surface: "agent",
    creator: "service",
    billingOrigin: "app",
    parentSessionId: scheduled.session.id,
  });
  expect(
    await stamped(grant.accountId, await modelDebit(grant, unlinkedScheduledWorker.turn)),
  ).toEqual({ source: "schedule", worker: true });

  // A schedule that runs in a person's chat spawns a worker; the worker's goal
  // continuation names no hops, and its session's chain names the scheduled
  // turn, not the chat's first (web) turn.
  const scheduledRun = await laterTurn(chat.turn.id, { surface: "scheduled" });
  const runWorker = await started(grant, {
    surface: "agent",
    creator: "service",
    context: { via: [{ kind: "agent", sessionId: chat.session.id, turnId: scheduledRun.id }] },
    parentSessionId: chat.session.id,
  });
  const continuation = await laterTurn(runWorker.turn.id, {
    surface: "agent",
    initiator_context: {},
  });
  for (const turn of [runWorker.turn, { id: continuation.id, sessionId: runWorker.session.id }]) {
    expect(await stamped(grant.accountId, await modelDebit(grant, turn))).toEqual({
      source: "schedule",
      worker: true,
    });
  }

  // A schedule an API-rooted agent created keeps that agent's chain for
  // authority; its runs still start new requests, and so do their workers.
  const apiSchedule = await started(grant, {
    surface: "scheduled",
    creator: "service",
    context: via(api),
  });
  const apiScheduleWorker = await started(grant, {
    surface: "agent",
    creator: "service",
    context: {
      via: [
        { kind: "agent", sessionId: api.session.id, turnId: api.turn.id },
        { kind: "agent", sessionId: apiSchedule.session.id, turnId: apiSchedule.turn.id },
      ],
    },
    parentSessionId: apiSchedule.session.id,
  });
  const apiScheduleContinuation = await laterTurn(apiScheduleWorker.turn.id, {
    surface: "agent",
    initiator_context: {},
  });
  for (const [turn, worker] of [
    [apiSchedule.turn, false],
    [apiScheduleWorker.turn, true],
    [{ id: apiScheduleContinuation.id, sessionId: apiScheduleWorker.session.id }, true],
  ] as const) {
    expect(await stamped(grant.accountId, await modelDebit(grant, turn))).toEqual({
      source: "schedule",
      worker,
    });
  }
});

test("turns without a surface fall back to what they were admitted with", async () => {
  if (!client) return;
  const grant = await workspace();
  const cases: Array<[Parameters<typeof started>[1], string]> = [
    [
      { surface: null, creator: "service", context: { scheduledRunIds: [crypto.randomUUID()] } },
      "schedule",
    ],
    [{ surface: null, creator: "service", billingOrigin: "api" }, "app"],
    [{ surface: null, creator: "person" }, "interactive"],
    [{ surface: null, creator: "service" }, "other"],
  ];
  for (const [input, source] of cases) {
    const { turn } = await started(grant, input);
    expect(await stamped(grant.accountId, await modelDebit(grant, turn))).toEqual({
      source,
      worker: false,
    });
  }
});

test("a debit of a deleted chat uses the turn recorded at deletion", async () => {
  if (!client) return;
  const grant = await workspace();
  const record = async (input: {
    child: boolean;
    billingOrigin: string | null;
    human: string | null;
    siteId?: string | null;
    rootSessionId?: string;
  }) => {
    const sessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const root = input.child ? (input.rootSessionId ?? crypto.randomUUID()) : sessionId;
    await fixture!.admin`
      insert into deleted_sessions(account_id, workspace_id, session_id, root_session_id, visibility, site_id)
      values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${sessionId}::uuid,
        ${root}::uuid, 'workspace_shared', ${input.siteId ?? null})`;
    await fixture!.admin`
      insert into deleted_session_turns(account_id, workspace_id, session_id, turn_id, billing_origin,
        initiating_human_subject_id)
      values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${sessionId}::uuid, ${turnId}::uuid,
        ${input.billingOrigin}, ${input.human})`;
    return { id: turnId, sessionId };
  };
  const api = await record({ child: false, billingOrigin: "api", human: null });
  const person = await record({ child: true, billingOrigin: "app", human: grant.subjectId });
  const service = await record({ child: false, billingOrigin: null, human: null });
  expect(await stamped(grant.accountId, await modelDebit(grant, api))).toEqual({
    source: "app",
    worker: false,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, person))).toEqual({
    source: "interactive",
    worker: true,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, service))).toEqual({
    source: "other",
    worker: false,
  });
  // A deleted worker of a chat that still exists counts under that chat.
  const scheduled = await started(grant, { surface: "scheduled", creator: "service" });
  const deletedWorker = await record({
    child: true,
    billingOrigin: "app",
    human: null,
    rootSessionId: scheduled.session.id,
  });
  expect(await stamped(grant.accountId, await modelDebit(grant, deletedWorker))).toEqual({
    source: "schedule",
    worker: true,
  });
});

test("debits without a turn use their own attribution; other entries stay unclassified", async () => {
  if (!client) return;
  const grant = await workspace();
  const debit = async (input: {
    sourceType: string;
    type?: string;
    metadata?: Record<string, unknown>;
    usageOrigin?: "app" | "api";
  }) => {
    const sourceId = crypto.randomUUID();
    await applyCreditDebitAfterUse(client!.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: input.type ?? "web_search_debit",
      amountMicros: M,
      sourceType: input.sourceType,
      sourceId,
      idempotencyKey: `spend-source:${sourceId}`,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(input.usageOrigin ? { usageOrigin: input.usageOrigin } : {}),
    });
    return await stamped(grant.accountId, sourceId);
  };
  expect(await debit({ sourceType: "site_platform", type: "site_platform.usage" })).toEqual({
    source: "app",
    worker: false,
  });
  expect(
    await debit({
      sourceType: "knowledge",
      metadata: { initiatingHumanSubjectId: grant.subjectId },
    }),
  ).toEqual({ source: "interactive", worker: false });
  expect(await debit({ sourceType: "knowledge", usageOrigin: "api" })).toEqual({
    source: "app",
    worker: false,
  });
  expect(await debit({ sourceType: "knowledge" })).toEqual({ source: "other", worker: false });
  // A turn id that is not a uuid, or one in no visible chat, is not an error.
  expect(await debit({ sourceType: "image", metadata: { turnId: "not-a-uuid" } })).toEqual({
    source: "other",
    worker: false,
  });
  expect(
    await debit({
      sourceType: "image",
      metadata: { turnId: crypto.randomUUID(), initiatingHumanSubjectId: grant.subjectId },
    }),
  ).toEqual({ source: "interactive", worker: false });

  const topup = crypto.randomUUID();
  await applyCreditLedgerEntry(client!.db, {
    accountId: grant.accountId,
    type: "credit_topup",
    amountMicros: 10 * M,
    sourceType: "test",
    sourceId: topup,
    idempotencyKey: `spend-source:${topup}`,
  });
  expect(await stamped(grant.accountId, topup)).toEqual({ source: null, worker: null });
});

test("the database decides the source, and it never changes", async () => {
  if (!client) return;
  const grant = await workspace();
  const { turn } = await started(grant, { surface: "scheduled", creator: "service" });
  const sourceId = `${turn.id}:${crypto.randomUUID()}`;
  // A writer cannot choose the source.
  await fixture!.admin`
    insert into credit_ledger_entries(account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, metadata, spend_source, spend_worker)
    values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, 'model_usage_debit', ${-M},
      'model_response', ${sourceId}, ${`spend-source:${sourceId}`},
      ${JSON.stringify({ sessionId: turn.sessionId, turnId: turn.id })}::jsonb, 'app', true)`;
  expect(await stamped(grant.accountId, sourceId)).toEqual({ source: "schedule", worker: false });
  await expect(
    fixture!.admin`update credit_ledger_entries set spend_source = 'app'
      where account_id = ${grant.accountId}::uuid and source_id = ${sourceId}`,
  ).rejects.toThrow("Credit spend source is immutable");
  await expect(
    fixture!.admin`update credit_ledger_entries set spend_worker = true
      where account_id = ${grant.accountId}::uuid and source_id = ${sourceId}`,
  ).rejects.toThrow("Credit spend source is immutable");
  // Other updates (a deleted workspace clears workspace_id) keep it.
  await fixture!.admin`update credit_ledger_entries set workspace_id = null
    where account_id = ${grant.accountId}::uuid and source_id = ${sourceId}`;
  expect(await stamped(grant.accountId, sourceId)).toEqual({ source: "schedule", worker: false });
});

test("a debit that names only its chat counts under the chat's root", async () => {
  if (!client) return;
  const grant = await workspace();
  const scheduled = await started(grant, { surface: "scheduled", creator: "service" });
  const worker = await started(grant, {
    surface: "agent",
    creator: "service",
    context: {
      via: [{ kind: "agent", sessionId: scheduled.session.id, turnId: scheduled.turn.id }],
    },
    parentSessionId: scheduled.session.id,
  });
  const chat = await started(grant, { surface: "web" });
  // A model call an agent made through the API names its chat, not a turn.
  const call = async (metadata: Record<string, string>) => {
    const sourceId = `model_call:${crypto.randomUUID()}`;
    await applyCreditDebitAfterUse(client!.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: "model_usage_debit",
      amountMicros: M,
      sourceType: "model_response",
      sourceId,
      idempotencyKey: `spend-source:${sourceId}`,
      usageOrigin: "app",
      metadata: { modelCallId: crypto.randomUUID(), ...metadata },
    });
    return await stamped(grant.accountId, sourceId);
  };
  expect(await call({ agentSessionId: worker.session.id })).toEqual({
    source: "schedule",
    worker: true,
  });
  expect(await call({ agentSessionId: chat.session.id })).toEqual({
    source: "interactive",
    worker: false,
  });
  expect(await call({ sessionId: scheduled.session.id })).toEqual({
    source: "schedule",
    worker: false,
  });
  // The calling turn decides when named: a person's web chat continued by a
  // schedule spends schedule credits in that run.
  const continued = await laterTurn(chat.turn.id, { surface: "scheduled" });
  expect(await call({ agentSessionId: chat.session.id, agentTurnId: continued.id })).toEqual({
    source: "schedule",
    worker: false,
  });
  // Without a chat it is the debit's own attribution.
  expect(await call({})).toEqual({ source: "other", worker: false });
});

test("a writer under row security without the sessions protocol marker still debits", async () => {
  if (!client || !fixture) return;
  const grant = await workspace();
  const { turn } = await started(grant, { surface: "web" });
  const sourceId = crypto.randomUUID();
  const runtime = postgres(fixture.appUrl, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: fixture.schema },
  });
  try {
    // Without the marker the sessions policy raises; the debit falls back to
    // its own attribution instead of failing.
    await runtime.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${grant.accountId}, true),
        set_config('opengeni.workspace_id', ${grant.workspaceId}, true)`;
      await tx`insert into credit_ledger_entries(account_id, workspace_id, type, amount_micros,
          source_type, source_id, idempotency_key, metadata)
        values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, 'web_search_debit', ${-M},
          'web_search', ${sourceId}, ${`spend-source:${sourceId}`},
          ${tx.json({ turnId: turn.id, initiatingHumanSubjectId: grant.subjectId })})`;
    });
  } finally {
    await runtime.end();
  }
  expect(await stamped(grant.accountId, sourceId)).toEqual({
    source: "interactive",
    worker: false,
  });
});

test("the backfill classifies earlier debits under the restricted migration owner", async () => {
  if (!client || !fixture) return;
  const migration = "1883_credit_spend_source_backfill.sql";
  const text = await Bun.file(resolve(import.meta.dir, "../drizzle", migration)).text();
  const parsed = parseBatchedBackfillMigration(migration, text)!;
  expect(parsed.batchSize).toBe(500);

  const grant = await workspace();
  const other = await workspace();
  const chat = await started(grant, { surface: "web" });
  const worker = await started(grant, {
    surface: "agent",
    creator: "person",
    context: { via: [{ kind: "agent", sessionId: chat.session.id, turnId: chat.turn.id }] },
    parentSessionId: chat.session.id,
  });
  const scheduled = await started(other, { surface: "scheduled", creator: "service" });
  const chatDebits = [];
  for (let index = 0; index < 501; index += 1) chatDebits.push(await modelDebit(grant, chat.turn));
  const workerDebit = await modelDebit(grant, worker.turn);
  const scheduledDebit = await modelDebit(other, scheduled.turn);
  const sitePlatform = crypto.randomUUID();
  await applyCreditDebitAfterUse(client.db, {
    accountId: other.accountId,
    workspaceId: other.workspaceId,
    type: "site_platform.usage",
    amountMicros: M,
    sourceType: "site_platform",
    sourceId: sitePlatform,
    idempotencyKey: `spend-source:${sitePlatform}`,
  });
  // Debits of a workspace deleted since: no turn to read.
  const orphan = await modelDebit(other, scheduled.turn);

  // Recreate debits written before 1881: no source, no trigger.
  const accounts = [grant.accountId, other.accountId];
  await fixture.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update credit_ledger_entries set spend_source = null, spend_worker = null
      where account_id = any(${accounts}::uuid[])`;
    await tx`update credit_ledger_entries set workspace_id = null
      where account_id = ${other.accountId}::uuid and source_id = ${orphan}`;
  });
  expect(await stamped(grant.accountId, workerDebit)).toEqual({ source: null, worker: null });

  const owner = postgres(fixture.ownerUrl, { max: 1, connection: { search_path: fixture.schema } });
  try {
    const [role] =
      await owner`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
    expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false });
    // FORCE RLS hides the debits from the owner without the file's marker.
    expect(await owner.unsafe(parsed.statement)).toHaveLength(0);
    // Where another schema's run stopped is not where this one resumes.
    await owner`select set_config('opengeni.credit_spend_source_backfill_from',
      md5('another_schema') || 'ffffffff-ffff-ffff-ffff-ffffffffffff//ffffffff-ffff-ffff-ffff-ffffffffffff', false)`;
    await executeMigrationFile(owner, migration, text);
    await executeMigrationFile(owner, migration, text); // a replay finds nothing and ends
    const [settings] = await owner`
      select current_setting('opengeni.credit_spend_source_backfill', true) as marker,
        current_setting('opengeni.account_id', true) as account_id`;
    expect(settings?.marker ?? "").toBe("");
    expect(settings?.account_id ?? "").toBe("");
  } finally {
    await owner.end();
  }

  for (const sourceId of [chatDebits[0]!, chatDebits[500]!]) {
    expect(await stamped(grant.accountId, sourceId)).toEqual({
      source: "interactive",
      worker: false,
    });
  }
  expect(await stamped(grant.accountId, workerDebit)).toEqual({
    source: "interactive",
    worker: true,
  });
  expect(await stamped(other.accountId, scheduledDebit)).toEqual({
    source: "schedule",
    worker: false,
  });
  expect(await stamped(other.accountId, sitePlatform)).toEqual({ source: "app", worker: false });
  expect(await stamped(other.accountId, orphan)).toEqual({ source: "other", worker: false });
  const [pending] = await fixture.admin<{ count: number }[]>`
    select count(*)::int as count from credit_ledger_entries
    where account_id = any(${accounts}::uuid[]) and amount_micros < 0 and spend_source is null`;
  expect(pending?.count).toBe(0);
}, 120_000);

test("credit spend per day and hour splits into sources that add up to the total", async () => {
  if (!client) return;
  const grant = await workspace();
  const chat = await started(grant, { surface: "web" });
  const worker = await started(grant, {
    surface: "agent",
    creator: "person",
    context: { via: [{ kind: "agent", sessionId: chat.session.id, turnId: chat.turn.id }] },
    parentSessionId: chat.session.id,
  });
  const scheduled = await started(grant, { surface: "scheduled", creator: "service" });
  const api = await started(grant, {
    surface: "api_key",
    creator: "service",
    billingOrigin: "api",
  });
  await modelDebit(grant, chat.turn, 2 * M);
  await modelDebit(grant, worker.turn, M);
  await modelDebit(grant, scheduled.turn, 3 * M);
  await modelDebit(grant, api.turn, 4 * M);
  // A debit from before sources existed, not yet backfilled, is still spend.
  await fixture!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into credit_ledger_entries(account_id,workspace_id,amount_micros,type,source_type,source_id,idempotency_key)
      values(${grant.accountId}::uuid,${grant.workspaceId}::uuid,${-5 * M},'image_generation_debit','image_generation',
        ${crypto.randomUUID()},${crypto.randomUUID()})`;
  });
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const spend = await getBillingCreditDailySpend(client.db, {
    accountId: grant.accountId,
    from: day,
    to: day,
    hourEndingAt: new Date(now.getTime() + 60_000).toISOString(),
  });
  const sources: BillingCreditSourceSpend[] = [
    { source: "interactive", spendMicros: 3 * M, workerMicros: M },
    { source: "schedule", spendMicros: 3 * M, workerMicros: 0 },
    { source: "app", spendMicros: 4 * M, workerMicros: 0 },
    { source: "other", spendMicros: 5 * M, workerMicros: 0 },
  ];
  expect(spend.days).toEqual([{ day, spendMicros: 15 * M, nonModelMicros: 5 * M, sources }]);
  expect(spend.hour).toMatchObject({ spendMicros: 15 * M, nonModelMicros: 5 * M, sources });
  // Sources without spend are left out; an hour without spend has none.
  const quiet = await getBillingCreditDailySpend(client.db, {
    accountId: grant.accountId,
    from: day,
    to: day,
    hourEndingAt: new Date(now.getTime() - 2 * 3_600_000).toISOString(),
  });
  expect(quiet.hour).toMatchObject({ spendMicros: 0, nonModelMicros: 0, sources: [] });
});
