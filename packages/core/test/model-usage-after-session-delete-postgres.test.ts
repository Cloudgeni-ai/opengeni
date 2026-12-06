import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  applyCreditLedgerEntry,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createWorkspace,
  deleteSessionTreeIfQuiescent,
  deleteWorkspaceIfQuiescent,
  ensureManagedAccessForUser,
  getBillingBalance,
  getOrganizationPrivateSessionSettings,
  initializeSessionStartAtomically,
  listUsageEvents,
  recordUsageEvent,
  SessionIdConflictError,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withRlsContext,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import { normalizeModelCallUsage } from "@opengeni/runtime";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { settleModelUsage } from "../src/billing/model-usage-settlement";
import { settleHostedWebSearchUsage } from "../src/domain/web-search-billing";

// A chat can be deleted while one of its model calls is still finishing:
// deletion waits only for attempts still claimed or running, and a fenced
// attempt's response, or one that outlived its stopped turn, settles after
// the chat is gone. Its usage and charge must still be recorded. The usage
// ledger used to refuse the first row naming the deleted session, so the
// settlement threw before its credit debit, and the response's recorded usage
// left with the chat, so nothing could settle it again.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const M = 1_000_000;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("model-usage-after-session-delete");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const settings = testSettings({
  billingMode: "stripe",
  usageLimitsMode: "none",
  modelPricingJson: JSON.stringify({
    "priced-model": {
      inputMicrosPerMillionTokens: 2_000_000,
      outputMicrosPerMillionTokens: 8_000_000,
    },
  }),
});

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: `deleted-chat-account-${suffix}`,
    accountName: "Deleted chat account",
    workspaceExternalSource: "test",
    workspaceExternalId: `deleted-chat-workspace-${suffix}`,
    workspaceName: "Deleted chat workspace",
    subjectId: `deleted-chat-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

type Scope = Awaited<ReturnType<typeof workspace>>;

/** A person's own workspace with "Only me" chats enabled, as a signed-in human gets. */
async function privateChatWorkspace(): Promise<Scope> {
  const userId = `deleted-private-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const context = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Private chat owner",
  });
  const grant = context.workspaceGrants.find(
    (candidate) => candidate.workspaceId !== context.defaultWorkspaceId,
  );
  if (!grant?.workspaceId) throw new Error("managed human has no personal workspace");
  const privateChats = await getOrganizationPrivateSessionSettings(client!.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
  });
  if (!privateChats.enabled) {
    await updateOrganizationPrivateSessionSettings(client!.db, {
      organizationId: grant.accountId,
      actorSubjectId: subjectId,
      enabled: true,
      expectedVersion: privateChats.version,
      operationId: crypto.randomUUID(),
    });
  }
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, subjectId };
}

/** A chat whose one turn ran an attempt and finished; nothing is running. */
async function finishedChat(
  scope: Scope,
  visibility: "workspace_shared" | "user_private" = "workspace_shared",
) {
  const db = client!.db;
  const session = await createSession(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    initialMessage: "Answer, then the chat is deleted",
    createdBy: { kind: "subject", subjectId: scope.subjectId },
    resources: [],
    metadata: {},
    model: "priced-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  if (visibility === "user_private") {
    await transitionSessionVisibility(db, {
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      actorSubjectId: scope.subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `visibility-${crypto.randomUUID()}`,
    });
  }
  await initializeSessionStartAtomically(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Test turn was not claimed");
  const turn = claimed.turn;
  expect(
    await applySessionTurnSettlement(db, scope.workspaceId, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: { reason: "test" } }],
    }),
  ).toMatchObject({ action: "settled" });
  return { sessionId: session.id, turnId: turn.id, attemptId };
}

async function deleteChat(scope: Scope, sessionId: string) {
  expect(
    await deleteSessionTreeIfQuiescent(client!.db, {
      workspaceId: scope.workspaceId,
      subjectId: scope.subjectId,
      sessionId,
    }),
  ).toMatchObject({ status: "deleted" });
}

/** One response of the chat's attempt: 1M input and 500k output tokens. */
function settle(scope: Scope, chat: Awaited<ReturnType<typeof finishedChat>>, sourceKey: string) {
  return settleModelUsage(settings, client!.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    model: "priced-model",
    chargesOpenGeniCredits: true,
    countsTowardTokenCap: true,
    normalizedUsage: normalizeModelCallUsage({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    }),
    sourceId: `${chat.turnId}:${sourceKey}`,
    sessionId: chat.sessionId,
    turnId: chat.turnId,
    turnAttemptId: chat.attemptId,
    // As the worker passes it.
    debitMetadata: { sessionId: chat.sessionId, turnId: chat.turnId, sourceKey },
  });
}

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  return "accepted";
}

test("a response that settles after its chat was deleted is still recorded and charged once", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  await applyCreditLedgerEntry(client.db, {
    accountId: scope.accountId,
    type: "credit_topup",
    amountMicros: 10 * M,
    idempotencyKey: crypto.randomUUID(),
  });
  const chat = await finishedChat(scope);
  // One response settled before the deletion; its retry runs after it.
  const early = await settle(scope, chat, "early-response");
  await deleteChat(scope, chat.sessionId);

  const billing = await settle(scope, chat, "late-response");
  expect(billing.pricedCostMicros).toBeGreaterThan(0);
  const usage = await shared.admin<
    { event_type: string; session_id: string; turn_id: string; turn_attempt_id: string }[]
  >`select event_type, session_id::text, turn_id::text, turn_attempt_id::text
      from usage_events
      where workspace_id = ${scope.workspaceId}::uuid
        and source_resource_id = ${`${chat.turnId}:late-response`}
      order by event_type`;
  expect(usage).toEqual(
    ["model.cost", "model.tokens"].map((event_type) => ({
      event_type,
      session_id: chat.sessionId,
      turn_id: chat.turnId,
      turn_attempt_id: chat.attemptId,
    })),
  );
  expect((await getBillingBalance(client.db, scope.accountId)).balanceMicros).toBe(
    10 * M - early.pricedCostMicros - billing.pricedCostMicros,
  );

  // Retried settlements of either response charge nothing more.
  await settle(scope, chat, "late-response");
  await settle(scope, chat, "early-response");
  expect((await getBillingBalance(client.db, scope.accountId)).balanceMicros).toBe(
    10 * M - early.pricedCostMicros - billing.pricedCostMicros,
  );
}, 180_000);

test("host export attributes a deleted chat's late usage to the root recorded at deletion", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  const chat = await finishedChat(scope);
  await deleteChat(scope, chat.sessionId);
  await shared.admin`update host_export_config set usage_events_enabled = true where id = 1`;
  try {
    await recordUsageEvent(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      eventType: "model.tokens",
      quantity: 10,
      unit: "tokens",
      sessionId: chat.sessionId,
      turnId: chat.turnId,
      turnAttemptId: chat.attemptId,
      idempotencyKey: `late-export:${chat.turnId}`,
    });
  } finally {
    await shared.admin`update host_export_config set usage_events_enabled = false where id = 1`;
  }
  const [row] = await shared.admin<{ session_id: string; root_session_id: string }[]>`
    select session_id::text, root_session_id::text from host_export_outbox
    where export_kind = 'usage_event' and idempotency_key = ${`late-export:${chat.turnId}`}`;
  expect(row).toEqual({ session_id: chat.sessionId, root_session_id: chat.sessionId });
}, 180_000);

test("usage still refuses a session its workspace never had", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  const other = await workspace();
  const live = await finishedChat(other);
  const deletedElsewhere = await finishedChat(other);
  await deleteChat(other, deletedElsewhere.sessionId);
  const ownDeleted = await finishedChat(scope);
  await deleteChat(scope, ownDeleted.sessionId);
  const record = (sessionId: string, turnId?: string) =>
    recordUsageEvent(client!.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      eventType: "model.tokens",
      quantity: 1,
      unit: "tokens",
      sessionId,
      ...(turnId ? { turnId } : {}),
      idempotencyKey: `wrong-session:${crypto.randomUUID()}`,
    });
  expect(await refusal(record(crypto.randomUUID()))).toBe("23514");
  expect(await refusal(record(live.sessionId))).toBe("23514");
  expect(await refusal(record(deletedElsewhere.sessionId))).toBe("23514");
  expect(await refusal(record(ownDeleted.sessionId))).toBe("accepted");
  // A deleted session's turns were recorded with it; no other turn passes.
  expect(await refusal(record(ownDeleted.sessionId, ownDeleted.turnId))).toBe("accepted");
  expect(await refusal(record(ownDeleted.sessionId, crypto.randomUUID()))).toBe("23514");
  expect(await refusal(record(ownDeleted.sessionId, live.turnId))).toBe("23514");
}, 180_000);

/** The event types of one response's usage rows a subject can read. */
async function usageVisibleTo(scope: Scope, sourceResourceId: string, subjectId: string) {
  return (
    await withSessionRlsActorContext({ subjectId }, () =>
      listUsageEvents(client!.db, { accountId: scope.accountId, workspaceId: scope.workspaceId }),
    )
  )
    .filter((event) => event.sourceResourceId === sourceResourceId)
    .map((event) => event.eventType)
    .sort();
}

test("a deleted Only-me chat's late usage settles in the turn's actor scope and stays visible only to its owner", async () => {
  if (!client || !shared) return;
  const scope = await privateChatWorkspace();
  const chat = await finishedChat(scope, "user_private");
  await deleteChat(scope, chat.sessionId);

  // The worker settles a turn's responses as the agent, for the person who
  // started it.
  const billing = await withSessionRlsActorContext(
    { subjectId: "service:agent-turn", initiatingHumanSubjectId: scope.subjectId },
    () => settle(scope, chat, "late-private-response"),
  );
  expect(billing.billingPath).toBe("opengeni_credits");

  const source = `${chat.turnId}:late-private-response`;
  expect(await usageVisibleTo(scope, source, scope.subjectId)).toEqual(
    expect.arrayContaining(["model.cost", "model.tokens"]),
  );
  expect(await usageVisibleTo(scope, source, `user:someone-else-${crypto.randomUUID()}`)).toEqual(
    [],
  );
}, 180_000);

test("a deleted Site conversation's late usage keeps the conversation's viewer audience", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  const chat = await finishedChat(scope);
  // Freeze a Site audience owned by this person, as a Site conversation has.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set site_access_root_id = id, site_owner_subject_id = ${scope.subjectId}
      where id = ${chat.sessionId}::uuid`;
  });
  const outsider = `user:outsider-${crypto.randomUUID()}`;
  await settle(scope, chat, "live-site-response");
  const live = `${chat.turnId}:live-site-response`;
  expect(await usageVisibleTo(scope, live, scope.subjectId)).toEqual([
    "model.cost",
    "model.tokens",
  ]);
  expect(await usageVisibleTo(scope, live, outsider)).toEqual([]);

  await deleteChat(scope, chat.sessionId);
  await withSessionRlsActorContext(
    { subjectId: "service:agent-turn", initiatingHumanSubjectId: scope.subjectId },
    () => settle(scope, chat, "late-site-response"),
  );
  for (const source of [live, `${chat.turnId}:late-site-response`]) {
    expect(await usageVisibleTo(scope, source, scope.subjectId)).toEqual([
      "model.cost",
      "model.tokens",
    ]);
    expect(await usageVisibleTo(scope, source, outsider)).toEqual([]);
  }
}, 180_000);

test("a late charge keeps its turn's funding origin, for the response and its hosted searches", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  await applyCreditLedgerEntry(client.db, {
    accountId: scope.accountId,
    type: "credit_topup",
    amountMicros: 10 * M,
    idempotencyKey: crypto.randomUUID(),
  });
  const chat = await finishedChat(scope);
  // A turn started through the API: its work never spends plan credit.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update session_turns set billing_origin = 'api' where id = ${chat.turnId}::uuid`;
  });
  await deleteChat(scope, chat.sessionId);

  const billing = await settle(scope, chat, "late-api-response");
  const searches = await settleHostedWebSearchUsage(client.db, settings, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: chat.sessionId,
    turnId: chat.turnId,
    turnAttemptId: chat.attemptId,
    sourceId: `${chat.turnId}:late-api-response`,
    model: "priced-model",
    requests: 2,
    charge: { providerMicros: 20_000, creditMicros: 25_000, marginBps: 2_500 },
  });
  expect(searches.creditMicros).toBe(25_000);
  const debits = await shared.admin<{ usage_origin: string | null; turn_id: string | null }[]>`
    select usage_origin, metadata->>'turnId' as turn_id from credit_ledger_entries
    where account_id = ${scope.accountId}::uuid and type <> 'credit_topup'`;
  expect(debits).toHaveLength(2);
  for (const debit of debits) expect(debit).toEqual({ usage_origin: "api", turn_id: chat.turnId });
  expect((await getBillingBalance(client.db, scope.accountId)).balanceMicros).toBe(
    10 * M - billing.pricedCostMicros - 25_000,
  );
}, 180_000);

test("a deleted chat's id cannot be taken by a new session, even by someone who cannot see it", async () => {
  if (!client || !shared) return;
  const scope = await privateChatWorkspace();
  const chat = await finishedChat(scope, "user_private");
  await deleteChat(scope, chat.sessionId);
  const recreate = (subjectId: string) =>
    withSessionRlsActorContext({ subjectId }, () =>
      createSession(client!.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        requestedSessionId: chat.sessionId,
        initialMessage: "Reuse a deleted chat's id",
        createdBy: { kind: "subject", subjectId },
        resources: [],
        metadata: {},
        model: "priced-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
  const visibleRecords = async (subjectId: string) =>
    (
      await withSessionRlsActorContext({ subjectId }, () =>
        withRlsContext(
          client!.db,
          { accountId: scope.accountId, workspaceId: scope.workspaceId },
          async (tx) =>
            await tx.execute(
              sql`select 1 from deleted_sessions where session_id = ${chat.sessionId}::uuid`,
            ),
        ),
      )
    ).length;
  const someoneElse = `user:someone-else-${crypto.randomUUID()}`;
  expect(await visibleRecords(scope.subjectId)).toBe(1);
  expect(await visibleRecords(someoneElse)).toBe(0);
  // The application only translates the refusal: the database's trigger on
  // sessions raises it, so every writer meets it, the previous release's too.
  await expect(recreate(scope.subjectId)).rejects.toBeInstanceOf(SessionIdConflictError);
  await expect(recreate(someoneElse)).rejects.toBeInstanceOf(SessionIdConflictError);
  const [{ count }] = await shared.admin<{ count: string }[]>`
    select count(*)::text as count from sessions where id = ${chat.sessionId}::uuid`;
  expect(count).toBe("0");
}, 180_000);

test("the deletion record leaves with its workspace", async () => {
  if (!client || !shared) return;
  const scope = await workspace();
  const chat = await finishedChat(scope);
  await deleteChat(scope, chat.sessionId);
  const count = async () =>
    (
      await shared!.admin<{ sessions: number; turns: number }[]>`
        select
          (select count(*)::int from deleted_sessions where workspace_id = ${scope.workspaceId}::uuid)
            as sessions,
          (select count(*)::int from deleted_session_turns
            where workspace_id = ${scope.workspaceId}::uuid) as turns`
    )[0]!;
  expect(await count()).toEqual({ sessions: 1, turns: 1 });
  // An account keeps at least one workspace.
  await createWorkspace(client.db, { accountId: scope.accountId, name: "Surviving workspace" });
  expect(
    await deleteWorkspaceIfQuiescent(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
    }),
  ).toMatchObject({ status: "deleted" });
  expect(await count()).toEqual({ sessions: 0, turns: 0 });
}, 180_000);
