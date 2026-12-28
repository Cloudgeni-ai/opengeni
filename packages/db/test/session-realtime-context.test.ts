import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MODEL_CONTEXT_LABEL, renderMessageSentAtForModel } from "@opengeni/contracts";
import { isNoReplyText, NO_REPLY_SENTINEL } from "@opengeni/contracts/no-reply";
import { and, asc, eq } from "drizzle-orm";

import {
  activateSessionRealtimeConnectionInTransaction,
  beginSessionRealtimeInTransaction,
  bootstrapWorkspace,
  appendSessionEvents,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  createConnection,
  createDb,
  createSession,
  encryptEnvironmentValue,
  endSessionRealtimeInTransaction,
  ensureManagedAccessForUser,
  evaluateSessionControl,
  getActiveSessionHistoryItems,
  getOrCreateCompanyProfileSnapshot,
  getOrCreatePreferenceRegistrySnapshot,
  getOrCreateWorkspaceInstructionPolicySnapshot,
  getOrganizationPrivateSessionSettings,
  getSessionQueueSnapshot,
  getSessionRealtimeContinuity,
  mutateSessionControlInTransaction,
  renderSessionRealtimeTail,
  resolveCompanyBrainContextSelection,
  SESSION_REALTIME_CONTEXT_MAX_BYTES,
  SESSION_REALTIME_TAIL_INSTRUCTION,
  SESSION_REALTIME_TAIL_SOURCE,
  syncSessionRealtimeLedgerInTransaction,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  type SessionActivityDatabase,
  type SessionRealtimeContextSourceEntry,
  type SessionRealtimeInboundEntryInput,
} from "../src/index";
import * as schema from "../src/schema";
import { realtimeConnectionFixture } from "./realtime-connection-fixture";
import type { McpConnectionAccountBinding } from "@opengeni/contracts";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-realtime-context");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 12 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function transaction<T>(
  workspaceId: string,
  fn: (db: SessionActivityDatabase) => Promise<T>,
): Promise<T> {
  return await withWorkspaceRls(client.db, workspaceId, (db) =>
    db.transaction((tx) => fn(tx as unknown as SessionActivityDatabase)),
  );
}

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `realtime-context-account-${suffix}`,
    accountName: "Realtime context",
    workspaceExternalSource: "test",
    workspaceExternalId: `realtime-context-workspace-${suffix}`,
    workspaceName: "Realtime context",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "ordinary history before voice",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
    session,
  };
}

async function privateFixture() {
  const suffix = crypto.randomUUID();
  const userId = `realtime-context-owner-${suffix}`;
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Realtime context owner",
  });
  const grant = access.workspaceGrants[0]!;
  await shared.admin`
    insert into session_tenancy_activations (
      account_id, activation_version, inventory_digest, parity_digest, activated_by
    ) values (${grant.accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'database-test')
    on conflict (account_id) do nothing`;
  const privateSessionSettings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
  });
  await updateOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
    enabled: true,
    expectedVersion: privateSessionSettings.version,
    operationId: crypto.randomUUID(),
  });
  const session = await withSessionRlsActorContext({ subjectId }, () =>
    createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "ordinary history before voice",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId },
      createdByContext: {},
    }),
  );
  await transitionSessionVisibility(client.db, {
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    actorSubjectId: subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `realtime-context-private-${suffix}`,
  });
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId, session };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function transcript(
  role: "user" | "assistant",
  text: string,
  payload: Record<string, unknown> = {},
  modelContext?: string,
): SessionRealtimeInboundEntryInput {
  return {
    operationId: crypto.randomUUID(),
    kind: role === "user" ? "user_transcript" : "assistant_transcript",
    role,
    text,
    payload: { turnId: crypto.randomUUID(), ...payload },
    ...(modelContext === undefined ? {} : { modelContext }),
  };
}

type ModeOptions = {
  providerStarted?: boolean;
  baseMs?: number;
  accounts?: Awaited<ReturnType<typeof realtimeConnectionFixture>>;
  ownerSubjectLabel?: string;
  /** Runs after the transcript is recorded, before voice ends. */
  beforeEnd?: () => Promise<void>;
};

/** Start voice and record `entries`, leaving the lease open. */
async function openMode(
  value: Fixture,
  entries: SessionRealtimeInboundEntryInput[],
  options: ModeOptions = {},
) {
  const baseMs = options.baseMs ?? Date.now();
  const owner = {
    accountId: value.accountId,
    workspaceId: value.workspaceId,
    sessionId: value.session.id,
    operationId: crypto.randomUUID(),
    ownerSubjectId: value.subjectId,
    browserInstanceId: `browser-${crypto.randomUUID()}`,
    ownerKey: `owner-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    model: "gpt-live-1-boulder-alpha" as const,
  };
  const started = await transaction(value.workspaceId, (tx) =>
    beginSessionRealtimeInTransaction(tx, {
      ...owner,
      ...options.accounts,
      now: new Date(baseMs),
      leaseMs: 120_000,
    }),
  );
  const claimed = await transaction(value.workspaceId, (tx) =>
    claimSessionRealtimeConnectionInTransaction(tx, {
      workspaceId: value.workspaceId,
      sessionId: value.session.id,
      realtimeId: started.mode.id,
      ownerSubjectId: owner.ownerSubjectId,
      browserInstanceId: owner.browserInstanceId,
      ownerKey: owner.ownerKey,
      expectedVersion: started.mode.version,
      operationId: crypto.randomUUID(),
      expectedConnectionEpoch: 1,
      rotate: false,
      now: new Date(baseMs + 1),
    }),
  );
  await transaction(value.workspaceId, (tx) =>
    completeSessionRealtimeConnectionInTransaction(tx, {
      workspaceId: value.workspaceId,
      sessionId: value.session.id,
      realtimeId: started.mode.id,
      connectionId: claimed.connection.id,
      operationId: claimed.connection.operationId,
      connectionEpoch: 1,
      sdpAnswer: "v=0\r\na=answer\r\n",
      now: new Date(baseMs + 2),
    }),
  );
  await transaction(value.workspaceId, (tx) =>
    activateSessionRealtimeConnectionInTransaction(tx, {
      workspaceId: value.workspaceId,
      sessionId: value.session.id,
      realtimeId: started.mode.id,
      ownerSubjectId: owner.ownerSubjectId,
      browserInstanceId: owner.browserInstanceId,
      ownerKey: owner.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: 1,
      connectionId: claimed.connection.id,
      operationId: claimed.connection.operationId,
      connectionEpoch: 1,
      now: new Date(baseMs + 3),
    }),
  );
  if (entries.length > 0 || options.providerStarted) {
    await transaction(value.workspaceId, (tx) =>
      syncSessionRealtimeLedgerInTransaction(tx, {
        workspaceId: value.workspaceId,
        sessionId: value.session.id,
        realtimeId: started.mode.id,
        ownerSubjectId: owner.ownerSubjectId,
        browserInstanceId: owner.browserInstanceId,
        ownerKey: owner.ownerKey,
        expectedVersion: started.mode.version,
        connectionId: claimed.connection.id,
        connectionEpoch: 1,
        entries,
        ...(options.providerStarted
          ? { providerStarted: { providerSessionId: `provider-${started.mode.id}` } }
          : {}),
        now: new Date(baseMs + 4),
      }),
    );
  }
  return { owner, started, claimed, baseMs };
}

async function runMode(
  value: Fixture,
  entries: SessionRealtimeInboundEntryInput[],
  options: ModeOptions = {},
) {
  const { owner, started, claimed, baseMs } = await openMode(value, entries, options);
  await options.beforeEnd?.();
  const ended = await transaction(value.workspaceId, (tx) =>
    endSessionRealtimeInTransaction(tx, {
      workspaceId: value.workspaceId,
      sessionId: value.session.id,
      realtimeId: started.mode.id,
      ownerSubjectId: owner.ownerSubjectId,
      browserInstanceId: owner.browserInstanceId,
      ownerKey: owner.ownerKey,
      expectedVersion: started.mode.version,
      reason: "user_stop",
      ...(options.ownerSubjectLabel ? { ownerSubjectLabel: options.ownerSubjectLabel } : {}),
      now: new Date(baseMs + 10),
    }),
  );
  return { owner, started, claimed, ended };
}

function sourceEntry(role: "user" | "assistant", text: string): SessionRealtimeContextSourceEntry {
  return {
    id: crypto.randomUUID(),
    realtimeId: crypto.randomUUID(),
    sequence: 1,
    role,
    text,
    payload: { turnId: crypto.randomUUID() },
  };
}

describe("voice handoff execution policy", () => {
  async function sharedAccount(value: Fixture, label: string) {
    const connection = await createConnection(client.db, {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      subjectId: null,
      providerDomain: "mcp.example.test",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.alloc(32, 19),
        JSON.stringify({ access_token: "fixture-only" }),
      ),
      createdBySubjectId: value.subjectId,
    });
    const binding: McpConnectionAccountBinding = {
      serverId: `account-${connection.id.replaceAll("-", "")}`,
      canonicalServerId: `shared-${label}`,
      connectionId: connection.id,
      originWorkspaceId: value.workspaceId,
      ownerSubjectId: null,
      subjectScope: "workspace",
      providerDomain: "mcp.example.test",
      kind: "oauth2",
      accountLabel: `Team ${label}`,
      connectionRef: {
        kind: "oauth2",
        connectionId: connection.id,
        providerDomain: "mcp.example.test",
        subjectScope: "workspace",
      },
      connectionAuthorityGeneration: connection.connectionAuthorityGeneration!,
    };
    return binding;
  }

  async function handoffTurn(value: Fixture) {
    const rows = await transaction(value.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, value.workspaceId),
            eq(schema.sessionTurns.sessionId, value.session.id),
            eq(schema.sessionTurns.surface, "voice"),
          ),
        ),
    );
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  test("an expired voice lease whose shared account was disconnected never blocks the chat", async () => {
    const value = await fixture();
    const disconnected = await sharedAccount(value, "disconnected");
    const kept = await sharedAccount(value, "kept");
    await openMode(value, [transcript("user", "Check the team channel")], {
      // Voice started long ago and the browser went away without ending it.
      baseMs: Date.now() - 60 * 60_000,
      accounts: { mcpAccountBindings: [disconnected, kept], personalConnectionDelegations: [] },
    });
    await shared.admin`
      update connections set status = 'revoked', authority_generation = authority_generation + 1
      where id = ${disconnected.connectionId}`;

    // The next work claim settles the expired lease and hands its words off.
    const claim = await claimSessionWorkForAttempt(client.db, value.workspaceId, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");

    const handoff = await handoffTurn(value);
    expect(handoff.mcpAccountBindings).toEqual([kept]);
    expect(handoff.metadata).toMatchObject({
      connectionAccountGaps: [
        {
          serverId: disconnected.serverId,
          connectionId: disconnected.connectionId,
          reason: "account_inactive",
        },
      ],
    });
    const [session] = await transaction(value.workspaceId, (tx) =>
      tx.select().from(schema.sessions).where(eq(schema.sessions.id, value.session.id)),
    );
    expect(session!.admissionBlock).toBeNull();
  });

  test("a voice handoff after a shared account was reconnected runs without the old account", async () => {
    const value = await fixture();
    const reconnected = await sharedAccount(value, "reconnected");
    const kept = await sharedAccount(value, "kept");
    await runMode(value, [transcript("user", "Post the summary")], {
      accounts: { mcpAccountBindings: [reconnected, kept], personalConnectionDelegations: [] },
      beforeEnd: async () => {
        await shared.admin`
          update connections set authority_generation = authority_generation + 1
          where id = ${reconnected.connectionId}`;
      },
    });
    const handoff = await handoffTurn(value);
    expect(handoff.mcpAccountBindings).toEqual([kept]);
    expect(handoff.metadata).toMatchObject({
      connectionAccountGaps: [
        {
          serverId: reconnected.serverId,
          connectionId: reconnected.connectionId,
          reason: "account_mismatch",
        },
      ],
    });
  });

  test("voice handoff retains the exact connector accounts frozen when voice started", async () => {
    const value = await privateFixture();
    const accounts = await realtimeConnectionFixture(client.db, {
      ...value,
      ownerSubjectId: value.subjectId,
    });
    const mode = await runMode(value, [transcript("user", "Read my connected account")], {
      accounts,
    });
    const [handoff] = await transaction(value.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, value.workspaceId),
            eq(schema.sessionTurns.sessionId, value.session.id),
          ),
        ),
    );
    expect(handoff).toMatchObject(accounts);
    expect(handoff!.initiatingHumanSubjectId).toBe(value.subjectId);
    const [lease] = await transaction(value.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.id, mode.started.mode.id)),
    );
    expect(lease).toMatchObject(accounts);
  });

  test("inherits latest started model, effort and speed when voice ends", async () => {
    const value = await fixture();
    const [previous] = await transaction(value.workspaceId, (tx) =>
      tx
        .insert(schema.sessionTurns)
        .values({
          accountId: value.accountId,
          workspaceId: value.workspaceId,
          sessionId: value.session.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${value.session.id}`,
          status: "completed",
          source: "user",
          prompt: "changed model",
          position: 0,
          resources: [],
          tools: [],
          model: "codex/new-model",
          reasoningEffort: "high",
          latencyMode: "priority",
          sandboxBackend: "none",
        })
        .returning(),
    );
    await appendSessionEvents(client.db, value.workspaceId, value.session.id, [
      {
        type: "turn.started",
        turnId: previous!.id,
        payload: {},
      },
    ]);
    await runMode(value, [transcript("user", "Finish the remaining work")]);
    const turns = await transaction(value.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id)),
    );
    const handoff = turns.find((turn) => turn.id !== previous!.id);
    expect(handoff).toMatchObject({
      model: "codex/new-model",
      reasoningEffort: "high",
      latencyMode: "priority",
    });
  });
});

describe("session realtime transcript tail and continuity", () => {
  test("renders escaped, bounded Codex-style tail context", () => {
    const escaped = renderSessionRealtimeTail([
      sourceEntry("user", "change <this> & that"),
      sourceEntry("assistant", "understood"),
    ]);
    expect(escaped.context).toContain("&lt;this&gt; &amp; that");
    expect(escaped.context).not.toContain("change <this>");

    const rendered = renderSessionRealtimeTail([
      sourceEntry("user", "change <this> & that"),
      sourceEntry("assistant", "understood"),
      sourceEntry("user", "x".repeat(SESSION_REALTIME_CONTEXT_MAX_BYTES * 2)),
    ]);
    expect(rendered.context).toContain(`<source>${SESSION_REALTIME_TAIL_SOURCE}</source>`);
    expect(rendered.context).toContain(SESSION_REALTIME_TAIL_INSTRUCTION);
    expect(rendered.context).toContain("continue it from the current state");
    expect(rendered.context).not.toContain("You probably do not have to do anything");
    expect(rendered.context).toContain("[2 older transcript turns omitted]");
    expect(Buffer.byteLength(rendered.context!, "utf8")).toBeLessThanOrEqual(
      SESSION_REALTIME_CONTEXT_MAX_BYTES,
    );
    expect(rendered.includedEntryCount + rendered.omittedEntryCount).toBe(3);
  });

  test("the hand-off says the voice's replies were heard and ends quietly when nothing is left", () => {
    // The voice answers the person live. Its replies in the tail were heard
    // already, so the agent never answers them again, and when nothing was
    // underway and nothing is left the chat shows nothing.
    const instruction = SESSION_REALTIME_TAIL_INSTRUCTION;
    expect(instruction).toContain(
      "assistant lines are what the voice assistant already said to the user aloud",
    );
    expect(instruction).toContain(
      "Never repeat, restate or answer again anything the voice assistant already answered",
    );
    expect(instruction).toContain(
      "If nothing was underway and nothing is left to handle, make your entire final response exactly NO_REPLY",
    );
    expect(isNoReplyText(NO_REPLY_SENTINEL)).toBe(true);
    // Work in flight is never dropped or silenced by the end of a call.
    expect(instruction).toContain(
      "If work was already underway, continue it from the current state.",
    );
    expect(instruction).toContain("Never answer NO_REPLY after you did work");
    // An "acknowledge briefly" reply is what answered the call again.
    expect(instruction).not.toContain("acknowledge briefly");
  });

  test("ending an empty realtime mode creates no backend turn", async () => {
    const value = await fixture();
    const mode = await runMode(value, []);
    const facts = await transaction(value.workspaceId, async (tx) => {
      const [row] = await tx
        .select({ projectionId: schema.sessionRealtimeModes.contextProjectionId })
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.id, mode.started.mode.id));
      const turns = await tx
        .select({ id: schema.sessionTurns.id })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id));
      return { row, turns };
    });
    expect(facts.row?.projectionId).toBeNull();
    expect(facts.turns).toHaveLength(0);
  });

  async function tailHandoffFacts(value: Fixture, realtimeId: string) {
    return transaction(value.workspaceId, async (tx) => {
      const [mode] = await tx
        .select({ projectionId: schema.sessionRealtimeModes.contextProjectionId })
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.id, realtimeId));
      const projections = await tx
        .select({ id: schema.sessionRealtimeContextProjections.id })
        .from(schema.sessionRealtimeContextProjections)
        .where(eq(schema.sessionRealtimeContextProjections.sessionId, value.session.id));
      const turns = await tx
        .select({ id: schema.sessionTurns.id })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id));
      return { projectionId: mode?.projectionId ?? null, projections, turns };
    });
  }

  test("an assistant-only transcript tail creates no handoff turn", async () => {
    const value = await fixture();
    const mode = await runMode(value, [
      transcript("assistant", "Still checking.", {}, "assistant-only context"),
    ]);
    const facts = await tailHandoffFacts(value, mode.started.mode.id);
    expect(mode.ended.mode.state).toBe("ended");
    expect(facts.projectionId).toBeNull();
    expect(facts.projections).toHaveLength(0);
    expect(facts.turns).toHaveLength(0);
  });

  test("assistant chatter after the latest delegation fence creates no handoff turn", async () => {
    const value = await fixture();
    const delegationItemId = `delegation-${crypto.randomUUID()}`;
    const mode = await runMode(
      value,
      [
        transcript("user", "Check the deploy status."),
        {
          operationId: crypto.randomUUID(),
          kind: "delegation_call",
          providerEventId: `provider-${crypto.randomUUID()}`,
          delegationItemId,
          text: "<realtime_delegation><input>check deploy</input></realtime_delegation>",
          payload: { inputTranscript: "check deploy", transcriptFenceTurnIds: [] },
        },
        transcript("user", "check deploy", { coveredByDelegationItemId: delegationItemId }),
        transcript("assistant", "Let me check on that."),
      ],
      { providerStarted: true },
    );
    const facts = await tailHandoffFacts(value, mode.started.mode.id);
    expect(mode.ended.mode.state).toBe("ended");
    expect(facts.projectionId).toBeNull();
    expect(facts.projections).toHaveLength(0);
  });

  test("an idle tail with user speech still hands off through one turn", async () => {
    const value = await fixture();
    const mode = await runMode(value, [
      transcript("user", "Hey, what is up?"),
      transcript("assistant", "Not much."),
    ]);
    const facts = await tailHandoffFacts(value, mode.started.mode.id);
    expect(facts.projectionId).not.toBeNull();
    expect(facts.projections).toHaveLength(1);
    expect(facts.turns).toHaveLength(1);
  });

  test("hanging up after the chat was paused during the call leaves it paused", async () => {
    const value = await fixture();
    const mode = await runMode(
      value,
      [transcript("user", "Note this for later."), transcript("assistant", "Noted.")],
      {
        // Someone presses Stop (Pause) while the call is still open.
        beforeEnd: async () => {
          await transaction(value.workspaceId, (db) =>
            mutateSessionControlInTransaction(db, {
              accountId: value.accountId,
              workspaceId: value.workspaceId,
              sessionId: value.session.id,
              actor: { type: "human", subjectId: value.subjectId },
              operationKey: crypto.randomUUID(),
              action: "pause",
            }),
          );
        },
      },
    );
    expect(mode.ended.mode.state).toBe("ended");
    const facts = await tailHandoffFacts(value, mode.started.mode.id);
    expect(facts.projections).toHaveLength(1);
    expect(facts.turns).toHaveLength(1);
    // Ending a call is not a Steer: the remaining transcript waits in the
    // queue and the chat stays paused until someone resumes it.
    const control = await transaction(value.workspaceId, (db) =>
      evaluateSessionControl(db, value.workspaceId, value.session.id),
    );
    expect(control).toMatchObject({ state: "paused" });
    const [turn] = await transaction(value.workspaceId, (tx) =>
      tx
        .select({ status: schema.sessionTurns.status, metadata: schema.sessionTurns.metadata })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id)),
    );
    expect(turn?.status).toBe("queued");
    expect(turn?.metadata).not.toHaveProperty("delivery");
  });

  test("a claim that ends an expired call starts what was said last, from the queue it just joined", async () => {
    const value = await fixture();
    const queueVersion = async () =>
      (await getSessionQueueSnapshot(client.db, value.workspaceId, value.session.id))!.version;
    const mode = await openMode(value, [transcript("user", "Please check the last build")], {
      baseMs: Date.now() - 60 * 60 * 1_000,
    });
    const before = await queueVersion();
    const claim = await claimSessionWorkForAttempt(client.db, value.workspaceId, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim).toMatchObject({
      action: "claimed",
      turn: { metadata: { realtimeTailFlush: { source: SESSION_REALTIME_TAIL_SOURCE } } },
    });
    const [ended] = await shared.admin`
      select state, end_reason from session_realtime_modes where id = ${mode.started.mode.id}`;
    expect(ended).toEqual({ state: "ended", end_reason: "lease_expired" });
    // Once for joining the queue, once for leaving it.
    expect(await queueVersion()).toBe(before + 2);
  });

  test("ending with transcript tail attaches the latest user message context to one canonical turn", async () => {
    const value = await privateFixture();
    const userModelContext = "Current application context: organization profile revision 42.";
    const mode = await runMode(
      value,
      [
        transcript("user", "Please remember the final constraint", {}, userModelContext),
        transcript(
          "assistant",
          "I will.",
          {},
          "Assistant-side context must not replace the latest user message context.",
        ),
      ],
      { ownerSubjectLabel: "voice.owner@example.com" },
    );
    const replay = await transaction(value.workspaceId, (tx) =>
      endSessionRealtimeInTransaction(tx, {
        workspaceId: value.workspaceId,
        sessionId: value.session.id,
        realtimeId: mode.started.mode.id,
        ownerSubjectId: mode.owner.ownerSubjectId,
        browserInstanceId: mode.owner.browserInstanceId,
        ownerKey: mode.owner.ownerKey,
        expectedVersion: mode.started.mode.version,
        reason: "user_stop",
      }),
    );
    expect(replay.replay).toBe(true);
    const facts = await transaction(value.workspaceId, async (tx) => {
      const [row] = await tx
        .select({ projectionId: schema.sessionRealtimeModes.contextProjectionId })
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.id, mode.started.mode.id));
      const projections = await tx
        .select()
        .from(schema.sessionRealtimeContextProjections)
        .where(eq(schema.sessionRealtimeContextProjections.sessionId, value.session.id));
      const turns = await tx
        .select()
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id))
        .orderBy(asc(schema.sessionTurns.createdAt));
      const [userEvent] = turns[0]
        ? await tx
            .select({ payload: schema.sessionEvents.payload })
            .from(schema.sessionEvents)
            .where(eq(schema.sessionEvents.id, turns[0].triggerEventId))
        : [];
      return { row, projections, turns, userEvent };
    });
    expect(facts.row?.projectionId).toBe(facts.projections[0]?.id);
    expect(facts.projections).toHaveLength(1);
    expect(facts.projections[0]?.context).toContain("Please remember the final constraint");
    expect(facts.turns).toHaveLength(1);
    expect(facts.turns[0]).toMatchObject({
      id: facts.projections[0]?.turnId,
      status: "queued",
      initiatorKind: "subject",
      initiatorSubjectId: value.subjectId,
      initiatingHumanSubjectId: value.subjectId,
      modelContext: userModelContext,
      // Analytics: the end-of-call handoff entered through voice.
      surface: "voice",
      metadata: {
        realtimeTailFlush: { source: SESSION_REALTIME_TAIL_SOURCE },
      },
    });
    // An idle chat: the call's remaining transcript is an ordinary Send, not
    // a Steer (a Steer would also resume a paused chat).
    expect(facts.turns[0]?.metadata).not.toHaveProperty("delivery");
    expect(facts.userEvent?.payload).toMatchObject({
      text: "Voice session ended. Remaining conversation context was sent to the agent.",
      modelContext: userModelContext,
      presentation: {
        kind: "realtime_voice_handoff",
        context: facts.projections[0]?.context,
      },
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, value.workspaceId, {
      sessionId: value.session.id,
      workflowId: `session-${value.session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim).toMatchObject({ action: "claimed", turn: { id: facts.turns[0]?.id } });
    if (claim.action !== "claimed")
      throw new Error(`Voice tail was not claimable: ${claim.reason}`);
    const claims = {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      sessionId: value.session.id,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
    };
    const selected = await withSessionRlsActorContext(
      { subjectId: "worker:realtime-context", initiatingHumanSubjectId: value.subjectId },
      async () => {
        await getOrCreateCompanyProfileSnapshot(client.db, claims);
        await getOrCreateWorkspaceInstructionPolicySnapshot(client.db, claims);
        await getOrCreatePreferenceRegistrySnapshot(client.db, claims);
        return await resolveCompanyBrainContextSelection(client.db, claims);
      },
    );
    expect(selected.receipt).toMatchObject({
      rootSessionId: value.session.id,
      turnContextSnapshotSource: "accepted_turn",
    });
    const history = await getActiveSessionHistoryItems(
      client.db,
      value.workspaceId,
      value.session.id,
    );
    expect(history.at(-1)?.item).toMatchObject({
      role: "user",
      content: [
        { type: "input_text", text: `${MODEL_CONTEXT_LABEL}\n${userModelContext}` },
        // The person who ended the call is named, not the voice channel.
        {
          type: "input_text",
          text: renderMessageSentAtForModel(claim.turn.createdAt, "voice.owner@example.com"),
        },
        { type: "input_text", text: facts.projections[0]?.context },
      ],
    });
  });

  test("does not attach model context from a transcript omitted by tail truncation", async () => {
    const value = await fixture();
    const omittedContext = "Context from the omitted user transcript.";
    await runMode(value, [
      transcript("user", "This user row will be omitted.", {}, omittedContext),
      transcript("assistant", "x".repeat(SESSION_REALTIME_CONTEXT_MAX_BYTES * 2)),
    ]);
    const [turn] = await transaction(value.workspaceId, (tx) =>
      tx
        .select({ modelContext: schema.sessionTurns.modelContext })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id))
        .orderBy(asc(schema.sessionTurns.createdAt)),
    );
    const [projection] = await transaction(value.workspaceId, (tx) =>
      tx
        .select({
          includedEntryCount: schema.sessionRealtimeContextProjections.includedEntryCount,
          omittedEntryCount: schema.sessionRealtimeContextProjections.omittedEntryCount,
        })
        .from(schema.sessionRealtimeContextProjections)
        .where(eq(schema.sessionRealtimeContextProjections.sessionId, value.session.id)),
    );
    expect(projection).toEqual({ includedEntryCount: 1, omittedEntryCount: 1 });
    expect(turn?.modelContext).toBeNull();
  });

  test("a later user transcript without context clears earlier assistant-only context", async () => {
    const value = await fixture();
    await runMode(value, [
      transcript("assistant", "One status update.", {}, "assistant-only context"),
      transcript("user", "Thanks, that is all."),
    ]);
    const [turn] = await transaction(value.workspaceId, (tx) =>
      tx
        .select({ modelContext: schema.sessionTurns.modelContext })
        .from(schema.sessionTurns)
        .where(eq(schema.sessionTurns.sessionId, value.session.id))
        .orderBy(asc(schema.sessionTurns.createdAt)),
    );
    expect(turn?.modelContext).toBeNull();
  });

  test("flushes only finalized transcript after the latest delegation fence", async () => {
    const value = await fixture();
    const delegationItemId = `delegation-${crypto.randomUUID()}`;
    const mode = await runMode(
      value,
      [
        transcript("user", "before delegation"),
        {
          operationId: crypto.randomUUID(),
          kind: "delegation_call",
          providerEventId: `provider-${crypto.randomUUID()}`,
          delegationItemId,
          text: "<realtime_delegation><input>do it</input></realtime_delegation>",
          payload: { inputTranscript: "do it", transcriptFenceTurnIds: [] },
        },
        transcript("user", "do it", { coveredByDelegationItemId: delegationItemId }),
        transcript("assistant", "I have started it."),
        transcript("user", "Use the safer option."),
      ],
      { providerStarted: true },
    );
    const [projection] = await transaction(value.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionRealtimeContextProjections)
        .where(eq(schema.sessionRealtimeContextProjections.sessionId, value.session.id)),
    );
    expect(projection?.context).not.toContain("before delegation");
    expect(projection?.context).not.toContain(">do it<");
    expect(projection?.context).toContain("I have started it.");
    expect(projection?.context).toContain("Use the safer option.");
    expect(projection?.sourceEntryCount).toBe(2);
    expect(mode.ended.mode.state).toBe("ended");
  });

  const MINUTE = 60_000;
  const said = (lines: { role: string; text: string }[]) =>
    lines.map((line) => `${line.role}: ${line.text}`);
  const continuityAt = (value: Fixture, at: number, maximumEntries?: number) =>
    getSessionRealtimeContinuity(client.db, value.workspaceId, value.session.id, {
      now: new Date(at),
      ...(maximumEntries ? { maximumEntries } : {}),
    });

  test("a new call starts from a call just before it until it has lines of its own", async () => {
    const value = await fixture();
    const base = Date.now();
    await runMode(
      value,
      [transcript("user", "first voice"), transcript("assistant", "first reply")],
      { baseMs: base },
    );
    // A connection prepared before the new call exists reads the same lines.
    const first = ["user: first voice", "assistant: first reply"];
    expect(said((await continuityAt(value, base + MINUTE)).earlierCall)).toEqual(first);
    // The newest lines win when there are too many.
    expect(said((await continuityAt(value, base + MINUTE, 1)).earlierCall)).toEqual([first[1]!]);
    await openMode(value, [], { baseMs: base + MINUTE });
    // What counts is when the call started, not when the lines are read.
    const silent = await continuityAt(value, base + 60 * MINUTE);
    expect(silent.thisCall).toEqual([]);
    expect(said(silent.earlierCall)).toEqual(first);
  });

  test("a connection replaced during a call gets that call's lines alone", async () => {
    const value = await fixture();
    const base = Date.now();
    await runMode(value, [transcript("user", "first voice")], { baseMs: base });
    await openMode(
      value,
      [transcript("user", "second voice"), transcript("assistant", "second reply")],
      { baseMs: base + MINUTE },
    );
    const later = await continuityAt(value, base + 60 * MINUTE);
    expect(said(later.thisCall)).toEqual(["user: second voice", "assistant: second reply"]);
    expect(later.earlierCall).toEqual([]);
  });

  test("a call that ended more than five minutes ago gives a new call nothing", async () => {
    const value = await fixture();
    const base = Date.now();
    await runMode(value, [transcript("user", "The test call.")], { baseMs: base });
    expect((await continuityAt(value, base + 5 * MINUTE)).earlierCall).toHaveLength(1);
    const nothing = { thisCall: [], earlierCall: [] };
    expect(await continuityAt(value, base + 5 * MINUTE + 1_000)).toEqual(nothing);
    await openMode(value, [], { baseMs: base + 8 * 24 * 60 * MINUTE });
    expect(await continuityAt(value, base + 8 * 24 * 60 * MINUTE)).toEqual(nothing);
  });

  test.each(["completed", "queued"] as const)(
    "a %s turn added to the chat after the call leaves its lines out",
    async (status) => {
      const value = await fixture();
      const base = Date.now();
      await runMode(value, [transcript("user", "Check the roof.")], { baseMs: base });
      // The call's own hand-off is a turn too, and doesn't count.
      expect((await continuityAt(value, base + MINUTE)).earlierCall).toHaveLength(1);
      await transaction(value.workspaceId, async (tx) => {
        const [handOff] = await tx
          .select({ subscriptionAuthority: schema.sessionTurns.subscriptionAuthority })
          .from(schema.sessionTurns)
          .where(eq(schema.sessionTurns.sessionId, value.session.id));
        await tx.insert(schema.sessionTurns).values({
          accountId: value.accountId,
          workspaceId: value.workspaceId,
          sessionId: value.session.id,
          triggerEventId: crypto.randomUUID(),
          temporalWorkflowId: `session-${value.session.id}`,
          status,
          subscriptionAuthority: handOff!.subscriptionAuthority,
          source: "user",
          prompt: "Something else",
          position: 99,
          resources: [],
          tools: [],
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
          createdAt: new Date(base + MINUTE / 2),
          finishedAt: status === "completed" ? new Date(base + 40_000) : null,
        });
      });
      expect((await continuityAt(value, base + MINUTE)).earlierCall).toEqual([]);
    },
  );

  test("a lost call ended when it was last heard from, not when it was cleaned up", async () => {
    const value = await fixture();
    const base = Date.now();
    const lost = await runMode(value, [transcript("user", "Hello?")], { baseMs: base });
    await shared.admin`
      update session_realtime_modes
      set end_reason = 'lease_expired', last_heartbeat_at = ${new Date(base)},
        ended_at = ${new Date(base + 10 * MINUTE)}
      where id = ${lost.started.mode.id}`;
    expect((await continuityAt(value, base + 11 * MINUTE)).earlierCall).toEqual([]);
    expect(said((await continuityAt(value, base + 3 * MINUTE)).earlierCall)).toEqual([
      "user: Hello?",
    ]);
  });

  test("work a lost call handed over after it was last heard from is not newer than the call", async () => {
    const value = await fixture();
    const base = Date.now();
    const lost = await runMode(
      value,
      [
        transcript("user", "Check the roof."),
        {
          operationId: crypto.randomUUID(),
          kind: "delegation_call",
          providerEventId: `provider-${crypto.randomUUID()}`,
          delegationItemId: `delegation-${crypto.randomUUID()}`,
          text: "<realtime_delegation><input>Check the roof.</input></realtime_delegation>",
          payload: { inputTranscript: "Check the roof.", transcriptFenceTurnIds: [] },
        },
      ],
      { baseMs: base, providerStarted: true },
    );
    await shared.admin`
      update session_realtime_modes
      set end_reason = 'lease_expired', last_heartbeat_at = ${new Date(base)}
      where id = ${lost.started.mode.id}`;
    const [handedOver] = await shared.admin<{ later: boolean }[]>`
      select t.created_at > ${new Date(base)} as later
      from session_turns t join session_realtime_entries e on e.turn_id = t.id
      where e.realtime_id = ${lost.started.mode.id} and e.kind = 'delegation_call'`;
    expect(handedOver?.later).toBe(true);
    expect(said((await continuityAt(value, base + MINUTE)).earlierCall)).toContain(
      "user: Check the roof.",
    );
  });

  test("keeps tail state isolated by workspace and session", async () => {
    const first = await fixture();
    const second = await fixture();
    await runMode(first, [transcript("user", "first only")]);
    await runMode(second, [transcript("user", "second only")]);
    const [firstProjection] = await transaction(first.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.sessionRealtimeContextProjections)
        .where(
          and(
            eq(schema.sessionRealtimeContextProjections.workspaceId, first.workspaceId),
            eq(schema.sessionRealtimeContextProjections.sessionId, first.session.id),
          ),
        ),
    );
    expect(firstProjection?.context).toContain("first only");
    expect(firstProjection?.context).not.toContain("second only");
  });
});
