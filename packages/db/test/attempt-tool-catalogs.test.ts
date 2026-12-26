import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { AttemptToolCatalogIntegrityError, createAttemptToolEnvironment } from "@opengeni/codemode";
import type {
  AttemptToolCall,
  AttemptToolResult,
  McpConnectionAccountBinding,
} from "@opengeni/contracts";
import { CODEMODE_RESULT_MAX_BYTES } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { eq, sql } from "drizzle-orm";
import {
  getSessionTurn,
  getSessionTurnMcpAccountBindings,
  getSessionToolEventBindings,
  appendSessionEventsForTurnAttempt,
  beginConnectorActionExecution,
  settleSessionAttemptInterruptions,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  submitHumanPromptInTransaction,
  steerQueuedTurnInTransaction,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
  bindCodemodePreparation,
  requestSessionTurnRecovery,
  getToolActionReview,
  getToolReviewDetailsPage,
  prepareConnectorActionApproval,
  waitForCodemodeApproval,
  saveRunState,
  applySessionTurnSettlement,
  acceptSessionApprovalDecision,
  adoptCodemodeApproval,
  readTurnCodemodeOperation,
  AttemptToolCatalogAuthorityError,
  AttemptToolCatalogConflictError,
  CodemodeOperationConflictError,
  CodemodePayloadTooLargeError,
  CodemodeToolApprovalRequiredError,
  CodemodeToolNotInCatalogError,
  bootstrapWorkspace,
  claimCodemodeOperation,
  claimSessionWorkForAttempt,
  cancelQueuedCodemodeOperationsForAttempt,
  createDb,
  createSession,
  completeCodemodeOperation,
  getCodemodeOperation,
  getAttemptToolCatalog,
  initializeSessionStartAtomically,
  markCodemodeOperationExecutionStarted,
  persistAttemptToolCatalog,
  submitCodemodeOperation,
  getCodemodeCallExecutionSandboxId,
  createConnection,
  encryptEnvironmentValue,
  listSessionEvents,
  settleCodemodeOperationWithOutput,
  withRlsContext,
} from "../src";
import { toPostgresLosslessJson, toPostgresLosslessText } from "../src/lossless-json";
import { sessionAttemptCodemodeCalls, workspaces } from "../src/schema";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("attempt-tool-catalogs");
  if (!shared) {
    available = false;
    console.warn("[attempt-tool-catalogs] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

const fixtureSubjects = new Map<string, string>();
async function fixture(providerDomain?: string) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `catalog-account-${suffix}`,
    accountName: "Attempt catalog test",
    workspaceExternalSource: "test",
    workspaceExternalId: `catalog-workspace-${suffix}`,
    workspaceName: "Attempt catalog test",
    subjectId: `catalog-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  let bindings: McpConnectionAccountBinding[] | undefined;
  if (providerDomain) {
    const connection = await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      providerDomain,
      kind: "oauth2",
      createdBySubjectId: grant.subjectId,
      credentialEncrypted: encryptEnvironmentValue(Buffer.alloc(32, 17), "fixture-only"),
    });
    bindings = [
      {
        serverId: "mail",
        canonicalServerId: "mail",
        connectionId: connection.id,
        originWorkspaceId: grant.workspaceId!,
        subjectScope: "workspace",
        ownerSubjectId: null,
        accountLabel: "mail@example.test",
        providerDomain,
        kind: "oauth2",
        connectionRef: {
          connectionId: connection.id,
          subjectScope: "workspace",
          providerDomain,
          kind: "oauth2",
        },
        connectionAuthorityGeneration: connection.connectionAuthorityGeneration ?? undefined,
      },
    ];
  }
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    ...(bindings
      ? { mcpAccountBindings: bindings, tools: [{ kind: "mcp" as const, id: "mail" }] }
      : {}),
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  fixtureSubjects.set(session.id, grant.subjectId);
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

function catalog(
  scope: Awaited<ReturnType<typeof fixture>>,
  toolName = "search",
  createdAt = new Date("2026-08-09T12:00:00.000Z"),
) {
  return createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt,
    definitions: [
      {
        identity: { serverId: "docs", toolName },
        modelName: `docs__${toolName}`,
        description: `Run ${toolName}`,
        inputSchema: { type: "object", additionalProperties: true },
        source: "docs",
        approval: "none",
        execute: async () => ({ content: [] }),
      },
    ],
  }).catalog;
}

function codemodeCall(
  catalogDigest: string,
  operationId = crypto.randomUUID(),
  argumentsValue: AttemptToolCall["arguments"] = { query: "hello" },
) {
  return {
    operationId,
    catalogDigest,
    identity: { serverId: "docs", toolName: "search" },
    arguments: argumentsValue,
    caller: { kind: "codemode" as const, subjectId: "agent:test" },
  };
}

describe("durable attempt tool catalogs", () => {
  test("event bindings require the exact turn route and catalog, including before execution and on output-only pages", async () => {
    if (!available) return;
    const scope = await fixture("mail.example.test");
    const turn = (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!;
    const [binding] = (await getSessionTurnMcpAccountBindings(
      client.db,
      scope.workspaceId,
      scope.sessionId,
      scope.turnId,
    ))!;
    const connection = { serverId: "mail", connectionId: binding!.connectionId };
    const exactCatalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [
        {
          identity: { serverId: "mail", toolName: "change" },
          modelName: "unique_adapter_alias",
          inputSchema: { type: "object" },
          source: "mcp",
          approval: "policy",
          execute: () => ({ content: [] }),
        },
      ],
    }).catalog;
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const approvalId = crypto.randomUUID();
    const args = { id: "private-argument" };
    const prepared = await prepareConnectorActionApproval(
      client.db,
      { ...scope, initiator: turn.initiator },
      {
        ...connection,
        approvalId,
        toolName: "change",
        arguments: args,
        minimumDecision: "ask",
      },
    );
    expect(prepared).toMatchObject({ managed: true, approvalStatus: "pending" });
    const { events } = await appendSessionEventsForTurnAttempt(
      client.db,
      scope.workspaceId,
      scope.sessionId,
      scope.turnId,
      scope.executionGeneration,
      scope.attemptId,
      [
        {
          type: "agent.toolCall.created",
          payload: { id: "c", name: "unique_adapter_alias", arguments: args },
        },
        {
          type: "agent.toolCall.output",
          payload: { id: "c", output: "private-result", error: true },
        },
        {
          type: "agent.toolCall.created",
          payload: {
            id: "other",
            name: "mail__change",
            display: { toolName: "change", providerDomain: "mail.example.test" },
          },
        },
        { type: "agent.toolCall.output", payload: { id: "other", output: "not a match" } },
        {
          type: "session.requiresAction",
          payload: { approvals: [{ id: approvalId, arguments: args }, { id: "c" }] },
        },
      ],
    );
    const read = (eventIds: string[], connections = [connection]) =>
      getSessionToolEventBindings(client.db, { ...scope, connections, eventIds });
    const page = await read([events[1]!.id]);
    expect(page).toEqual([
      {
        eventId: events[1]!.id,
        turnId: scope.turnId,
        callId: "c",
        toolName: "change",
        connectionIndex: 0,
        created: { id: events[0]!.id, sequence: events[0]!.sequence },
      },
    ]);
    const ids = events.map((e) => e.id);
    const matches = await read(ids);
    expect(matches).toHaveLength(3);
    expect(matches.find((m) => m.eventId === events[4]!.id)).toMatchObject({
      callId: approvalId,
      connectionIndex: 0,
      created: null,
      toolName: "change",
    });
    expect(JSON.stringify(matches)).not.toContain("private-");
    expect(JSON.stringify(matches)).not.toContain(connection.connectionId);
    expect(await read(ids, [{ ...connection, connectionId: crypto.randomUUID() }])).toEqual([]);
    expect(await read(ids, [{ ...connection, serverId: "other" }])).toEqual([]);
    expect(
      await getSessionToolEventBindings(client.db, {
        ...scope,
        sessionId: crypto.randomUUID(),
        connections: [connection],
        eventIds: ids,
      }),
    ).toEqual([]);
  });

  test("fresh persistence verifies RETURNING without reloading the header; replay reads it", async () => {
    if (!available) return;
    const scope = await fixture();
    const first = catalog(scope);
    const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
    const prior = driver.options.debug;
    const queries: string[] = [];
    driver.options.debug = (_connection, query) => {
      queries.push(query);
    };
    const headerReads = () =>
      queries.filter(
        (query) => /^select\b/i.test(query) && query.includes('"session_attempt_tool_catalogs"'),
      );
    try {
      expect(await persistAttemptToolCatalog(client.db, first)).toEqual(first);
      expect(headerReads()).toHaveLength(0);
      expect(
        queries.some(
          (query) =>
            /^insert\b/i.test(query) &&
            query.includes('"session_attempt_tool_catalogs"') &&
            query.includes("returning"),
        ),
      ).toBe(true);
      queries.length = 0;
      const replay = catalog(scope, "search", new Date("2026-08-09T13:00:00.000Z"));
      expect(await persistAttemptToolCatalog(client.db, replay)).toEqual(first);
      expect(headerReads()).toHaveLength(1);
    } finally {
      driver.options.debug = prior;
    }
  });

  test("persists one exact verified catalog idempotently and reads it under RLS", async () => {
    if (!available) return;
    const scope = await fixture();
    const first = catalog(scope);
    expect(await persistAttemptToolCatalog(client.db, first)).toEqual(first);

    const replay = catalog(scope, "search", new Date("2026-08-09T13:00:00.000Z"));
    expect(replay.digest).toBe(first.digest);
    expect(await persistAttemptToolCatalog(client.db, replay)).toEqual(first);
    expect(
      await getAttemptToolCatalog(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
      }),
    ).toEqual(first);
  });

  test("reuses one frozen verified catalog while the row read still gates access", async () => {
    if (!available) return;
    const scope = await fixture();
    const first = catalog(scope);
    await persistAttemptToolCatalog(client.db, first);
    const read = () =>
      getAttemptToolCatalog(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
      });
    const verified = await read();
    expect(verified).toEqual(first);
    // Repeated reads reuse one frozen verified catalog instead of re-hydrating it.
    expect(await read()).toBe(verified);
    expect(Object.isFrozen(verified!.entries[0]!.inputSchema)).toBe(true);
    // The row read still gates every hit: another workspace's scope sees nothing.
    const other = await fixture();
    expect(
      await getAttemptToolCatalog(client.db, {
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        attemptId: scope.attemptId,
      }),
    ).toBeNull();
  });

  test("rejects a different immutable catalog for the same attempt", async () => {
    if (!available) return;
    const scope = await fixture();
    await persistAttemptToolCatalog(client.db, catalog(scope));
    await expect(
      persistAttemptToolCatalog(client.db, catalog(scope, "fetch")),
    ).rejects.toBeInstanceOf(AttemptToolCatalogConflictError);
  });

  test("rejects validly signed catalog content bound to the wrong durable owner", async () => {
    if (!available) return;
    const scope = await fixture();
    const wrongOwner = catalog({ ...scope, sessionId: crypto.randomUUID() });
    await expect(persistAttemptToolCatalog(client.db, wrongOwner)).rejects.toBeInstanceOf(
      AttemptToolCatalogAuthorityError,
    );
  });

  test("rejects catalog tampering before any database write", async () => {
    if (!available) return;
    const scope = await fixture();
    const valid = catalog(scope);
    await expect(
      persistAttemptToolCatalog(client.db, {
        ...valid,
        entries: [{ ...valid.entries[0]!, description: "tampered" }],
      }),
    ).rejects.toBeInstanceOf(AttemptToolCatalogIntegrityError);
    expect(
      await getAttemptToolCatalog(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
      }),
    ).toBeNull();
  });

  test("admits an exact Codemode call once without duplicating idempotent retries", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const operationId = crypto.randomUUID();
    const call = codemodeCall(exactCatalog.digest, operationId);
    const first = await submitCodemodeOperation(client.db, {
      ...scope,
      call,
    });
    expect(first.created).toBe(true);
    expect(first.operation.state).toBe("queued");
    const replay = await submitCodemodeOperation(client.db, {
      ...scope,
      call,
    });
    expect(replay.created).toBe(false);
    expect(replay.operation.operationId).toBe(operationId);
    const second = await submitCodemodeOperation(client.db, {
      ...scope,
      call: codemodeCall(exactCatalog.digest),
    });
    expect(second.created).toBe(true);
    await expect(
      submitCodemodeOperation(client.db, {
        ...scope,
        call: codemodeCall(exactCatalog.digest, operationId, { query: "different" }),
      }),
    ).rejects.toBeInstanceOf(CodemodeOperationConflictError);
  });

  test("serializes concurrent first submissions into one creation and one replay", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest, crypto.randomUUID());

    const submissions = await Promise.all([
      submitCodemodeOperation(client.db, { ...scope, call }),
      submitCodemodeOperation(client.db, { ...scope, call }),
    ]);

    expect(submissions.map(({ created }) => created).sort()).toEqual([false, true]);
    expect(submissions[0]!.operation).toEqual(submissions[1]!.operation);
  });

  test("records the machine a run_on exec's Codemode call came from, and only for its session", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const machine = crypto.randomUUID();
    const remote = codemodeCall(exactCatalog.digest);
    const local = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: remote,
      executionSandboxId: machine,
    });
    await submitCodemodeOperation(client.db, { ...scope, call: local, executionSandboxId: null });
    const lookup = (operationId: string, sessionId = scope.sessionId) =>
      getCodemodeCallExecutionSandboxId(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId,
        operationId,
      });
    expect(await lookup(remote.operationId)).toBe(machine);
    // Code on the session's own sandbox, and ids that name no Codemode call
    // (a model call's operation), resolve paths on the active sandbox.
    expect(await lookup(local.operationId)).toBeNull();
    expect(await lookup(crypto.randomUUID())).toBeNull();
    // Another session cannot borrow the call's machine.
    expect(await lookup(remote.operationId, crypto.randomUUID())).toBeNull();
    const other = await fixture();
    expect(
      await getCodemodeCallExecutionSandboxId(client.db, {
        accountId: other.accountId,
        workspaceId: other.workspaceId,
        sessionId: scope.sessionId,
        operationId: remote.operationId,
      }),
    ).toBeNull();
  });

  test("claims once and records one durable result under the owning claim fence", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call });
    const claimId = crypto.randomUUID();
    const claimed = await claimCodemodeOperation(client.db, {
      ...scope,
      catalogDigest: exactCatalog.digest,
      operationId: call.operationId,
      claimId,
    });
    expect(claimed.status).toBe("claimed");
    expect(
      (
        await claimCodemodeOperation(client.db, {
          ...scope,
          catalogDigest: exactCatalog.digest,
          operationId: call.operationId,
          claimId: crypto.randomUUID(),
        })
      ).status,
    ).toBe("already_running");
    expect(
      await markCodemodeOperationExecutionStarted(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: call.operationId,
        claimId,
      }),
    ).toBe(true);
    expect(
      await completeCodemodeOperation(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: call.operationId,
        claimId: crypto.randomUUID(),
        result: { content: [{ type: "text", text: "wrong owner" }] },
      }),
    ).toBe(false);
    expect(
      await completeCodemodeOperation(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: call.operationId,
        claimId,
        result: { content: [{ type: "text", text: "done" }] },
      }),
    ).toBe(true);
    expect(
      await getCodemodeOperation(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: call.operationId,
      }),
    ).toMatchObject({
      state: "completed",
      result: { content: [{ type: "text", text: "done" }] },
    });
  });

  test("preserves NUL in a durable Code Mode result", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call });
    const claimId = crypto.randomUUID();
    const authority = { ...scope, operationId: call.operationId, claimId };
    const claimed = await claimCodemodeOperation(client.db, {
      ...authority,
      catalogDigest: exactCatalog.digest,
    });
    expect(claimed.status).toBe("claimed");
    expect(await markCodemodeOperationExecutionStarted(client.db, authority)).toBe(true);

    const result: AttemptToolResult = {
      content: [{ type: "text", text: "PDF\u0000extract" }],
      structuredContent: { "page\u00001": "value\u0000", loneSurrogate: "\ud800" },
    };
    const settlement = await settleCodemodeOperationWithOutput(client.db, {
      ...authority,
      producerId: call.caller.subjectId,
      settlement: { state: "completed", result },
    });
    expect(settlement).toMatchObject({ committed: true, accepted: true });
    expect(await getCodemodeOperation(client.db, authority)).toMatchObject({
      state: "completed",
      result,
    });
    expect((await submitCodemodeOperation(client.db, { ...scope, call })).operation.result).toEqual(
      result,
    );
    expect(
      await listSessionEvents(client.db, scope.workspaceId, scope.sessionId, {
        includeTypes: ["agent.toolCall.output"],
      }),
    ).toMatchObject([{ payload: { id: call.operationId, output: result } }]);
  });

  test("preserves Code Mode terminal diagnostics without decoding legacy text", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call });
    const authority = { ...scope, operationId: call.operationId, claimId: crypto.randomUUID() };
    await claimCodemodeOperation(client.db, { ...authority, catalogDigest: exactCatalog.digest });
    const errorCode = "synthetic\u0000code";
    const errorMessage = "Archive\u0000could not be read";
    const failure = await settleCodemodeOperationWithOutput(client.db, {
      ...authority,
      producerId: call.caller.subjectId,
      settlement: { state: "failed", errorCode, errorMessage },
    });
    expect(failure).toMatchObject({ committed: true, accepted: true });
    expect(await getCodemodeOperation(client.db, authority)).toMatchObject({
      state: "failed",
      errorCode,
      errorMessage,
    });

    const cancelled = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call: cancelled });
    const reason = "Stopped\u0000by request";
    expect(await cancelQueuedCodemodeOperationsForAttempt(client.db, { ...scope, reason })).toBe(1);
    expect(
      await getCodemodeOperation(client.db, { ...scope, operationId: cancelled.operationId }),
    ).toMatchObject({ state: "cancelled", errorMessage: reason });

    // An old binary could already store literal marker-like strings. Its
    // column list did not include a codec version, and the new reader must
    // not guess from the value. Check the converse (new literal write) too.
    const legacy = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call: legacy });
    const literalMarker = toPostgresLosslessText("looks\u0000encoded");
    await withRlsContext(client.db, scope, (tx) =>
      tx
        .update(sessionAttemptCodemodeCalls)
        .set({
          state: "cancelled",
          errorCode: "attempt_ended",
          errorMessage: literalMarker,
          completedAt: new Date(),
        })
        .where(eq(sessionAttemptCodemodeCalls.operationId, legacy.operationId)),
    );
    expect(
      await getCodemodeOperation(client.db, { ...scope, operationId: legacy.operationId }),
    ).toMatchObject({ errorMessage: literalMarker });

    const literal = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call: literal });
    const literalAuthority = {
      ...scope,
      operationId: literal.operationId,
      claimId: crypto.randomUUID(),
    };
    await claimCodemodeOperation(client.db, {
      ...literalAuthority,
      catalogDigest: exactCatalog.digest,
    });
    await markCodemodeOperationExecutionStarted(client.db, literalAuthority);
    const result = {
      content: [{ type: "text", text: String(toPostgresLosslessJson("looks\u0000encoded")) }],
    } as const;
    const literalResult = { content: [...result.content] };
    expect(
      await completeCodemodeOperation(client.db, { ...literalAuthority, result: literalResult }),
    ).toBe(true);
    const [raw] = await withRlsContext(client.db, scope, (tx) =>
      tx
        .select({
          codec: sessionAttemptCodemodeCalls.outcomeCodecVersion,
          result: sessionAttemptCodemodeCalls.result,
        })
        .from(sessionAttemptCodemodeCalls)
        .where(eq(sessionAttemptCodemodeCalls.operationId, literal.operationId)),
    );
    expect(raw).toEqual({ codec: null, result: literalResult });
  });

  test("bounds logical Code Mode output independently of its encoded storage size", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, { ...scope, call });
    const authority = { ...scope, operationId: call.operationId, claimId: crypto.randomUUID() };
    await claimCodemodeOperation(client.db, { ...authority, catalogDigest: exactCatalog.digest });
    await markCodemodeOperationExecutionStarted(client.db, authority);

    const output = (text: string): AttemptToolResult => ({ content: [{ type: "text", text }] });
    await expect(
      completeCodemodeOperation(client.db, {
        ...authority,
        result: output("x".repeat(CODEMODE_RESULT_MAX_BYTES) + "\u0000"),
      }),
    ).rejects.toBeInstanceOf(CodemodePayloadTooLargeError);
    // Base64 of UTF-16 makes this result larger than the legacy column cap,
    // even though the serialized tool result is still within its own limit.
    const text = "x".repeat(7 * 1024 * 1024) + "\u0000";
    expect(await completeCodemodeOperation(client.db, { ...authority, result: output(text) })).toBe(
      true,
    );
    expect((await getCodemodeOperation(client.db, authority))?.result).toEqual(output(text));
  });

  test("rejects identities absent from the frozen catalog before reserving execution", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    await expect(
      submitCodemodeOperation(client.db, {
        ...scope,
        call: {
          ...codemodeCall(exactCatalog.digest),
          identity: { serverId: "docs", toolName: "missing" },
        },
      }),
    ).rejects.toBeInstanceOf(CodemodeToolNotInCatalogError);
  });

  test("recovers expired claims without ever replaying a crossed side-effect boundary", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = catalog(scope);
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const startedAt = new Date("2026-08-09T12:00:00.000Z");

    const beforeBoundary = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: beforeBoundary,
    });
    const abandonedClaimId = crypto.randomUUID();
    expect(
      (
        await claimCodemodeOperation(client.db, {
          ...scope,
          catalogDigest: exactCatalog.digest,
          operationId: beforeBoundary.operationId,
          claimId: abandonedClaimId,
          now: startedAt,
          claimLeaseMs: 1_000,
        })
      ).status,
    ).toBe("claimed");
    const recoveredClaimId = crypto.randomUUID();
    expect(
      await claimCodemodeOperation(client.db, {
        ...scope,
        catalogDigest: exactCatalog.digest,
        operationId: beforeBoundary.operationId,
        claimId: recoveredClaimId,
        now: new Date(startedAt.getTime() + 1_001),
        claimLeaseMs: 1_000,
      }),
    ).toMatchObject({ status: "claimed", reclaimed: true });
    expect(
      await markCodemodeOperationExecutionStarted(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: beforeBoundary.operationId,
        claimId: abandonedClaimId,
      }),
    ).toBe(false);

    const afterBoundary = codemodeCall(exactCatalog.digest);
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: afterBoundary,
    });
    const executingClaimId = crypto.randomUUID();
    await claimCodemodeOperation(client.db, {
      ...scope,
      catalogDigest: exactCatalog.digest,
      operationId: afterBoundary.operationId,
      claimId: executingClaimId,
      now: startedAt,
      claimLeaseMs: 1_000,
    });
    expect(
      await markCodemodeOperationExecutionStarted(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: afterBoundary.operationId,
        claimId: executingClaimId,
        now: startedAt,
        claimLeaseMs: 1_000,
      }),
    ).toBe(true);
    const lostExecution = await claimCodemodeOperation(client.db, {
      ...scope,
      catalogDigest: exactCatalog.digest,
      operationId: afterBoundary.operationId,
      claimId: crypto.randomUUID(),
      now: new Date(startedAt.getTime() + 1_001),
      claimLeaseMs: 1_000,
    });
    expect(lostExecution).toMatchObject({
      status: "execution_owner_lost",
      claimId: executingClaimId,
      operation: {
        state: "running",
      },
    });
    expect(
      await getCodemodeOperation(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId: afterBoundary.operationId,
      }),
    ).toMatchObject({ state: "running", completedAt: null });
  });

  test("rejects human-approval tools before reserving execution", async () => {
    if (!available) return;
    const scope = await fixture();
    const exactCatalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [
        {
          identity: { serverId: "docs", toolName: "search" },
          modelName: "docs__search",
          inputSchema: { type: "object" },
          source: "docs",
          approval: "human",
          execute: async () => ({ content: [] }),
        },
      ],
    }).catalog;
    await persistAttemptToolCatalog(client.db, exactCatalog);
    await expect(
      submitCodemodeOperation(client.db, {
        ...scope,
        call: codemodeCall(exactCatalog.digest),
      }),
    ).rejects.toBeInstanceOf(CodemodeToolApprovalRequiredError);
    await expect(
      submitCodemodeOperation(client.db, {
        ...scope,
        call: codemodeCall(exactCatalog.digest),
      }),
    ).rejects.toBeInstanceOf(CodemodeToolApprovalRequiredError);
  });
});

describe("durable programmatic review", () => {
  test("review facts and paginated details are bound to saved arguments and tenant", async () => {
    if (!available) throw new Error("Real database is required");
    const scope = await fixture();
    const turn = (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!;
    const approvalId = crypto.randomUUID();
    const args = {
      messageIds: Array.from({ length: 600 }, (_, i) => `synthetic-${i}`),
      addLabelIds: ["TRASH"],
      removeLabelIds: ["INBOX"],
      note: "a\u0000b",
      apiKey: "private-canary",
    };
    const prepared = await prepareConnectorActionApproval(
      client.db,
      { ...scope, initiator: turn.initiator },
      {
        approvalId,
        connectionId: "session-mcp:mail:synthetic",
        serverId: "mail",
        toolName: "batch_modify_messages",
        arguments: args,
        approvalMode: "session_mcp",
        reviewContext: { kind: "gmail", accountLabel: "mail@example.test" },
      },
    );
    if (!prepared.managed) throw new Error("Expected review");
    const input = { ...scope, approvalId };
    const review = await getToolActionReview(client.db, input);
    expect(review).toMatchObject({
      title: "Move 600 messages to Trash",
      selectionCount: 600,
      accountLabel: "mail@example.test",
      actionDigest: prepared.actionFingerprint,
      availableActions: [],
      // A host words the action and the reason from these, in its own language.
      toolName: "batch_modify_messages",
      reason: "This action asks first by default.",
      reasonCode: "asks_by_default",
    });
    expect(review!.approveLabelCode).toBeUndefined();
    expect(JSON.stringify(review)).not.toContain("private-canary");
    const page = await getToolReviewDetailsPage(client.db, {
      ...input,
      actionDigest: prepared.actionFingerprint,
      path: "/messageIds",
      offset: 575,
    });
    expect(page).toMatchObject({ total: 600, nextOffset: null });
    expect(page!.items).toHaveLength(25);
    expect(page!.items[24]!.value).toBe("synthetic-599");
    const text = await getToolReviewDetailsPage(client.db, {
      ...input,
      actionDigest: prepared.actionFingerprint,
      path: "/note",
      offset: 0,
    });
    expect(text!.items[0]!.value).toBe("a\u0000b");
    expect(
      await getToolReviewDetailsPage(client.db, {
        ...input,
        actionDigest: "0".repeat(64),
        path: "",
        offset: 0,
      }),
    ).toBeNull();
    expect(
      await getToolActionReview(client.db, { ...input, accountId: crypto.randomUUID() }),
    ).toBeNull();
    await applySessionTurnSettlement(client.db, scope.workspaceId, {
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      attemptId: scope.attemptId,
      triggerEventId: turn.triggerEventId,
      turnStatus: "requires_action",
      sessionStatus: "requires_action",
      activeTurnId: scope.turnId,
      events: [],
    });
    expect(await getToolActionReview(client.db, input)).toMatchObject({
      availableActions: ["approve", "reject"],
    });
    expect(
      await getToolActionReview(client.db, { ...input, expectedTurnId: scope.turnId }),
    ).toMatchObject({
      availableActions: ["approve", "reject"],
    });
    expect(
      await getToolActionReview(client.db, { ...input, expectedTurnId: crypto.randomUUID() }),
    ).toBeNull();
  });
  test.each(["the chat's workspace", "another workspace"])(
    "an account in %s that got the access is not asked for it again while the action waits",
    async (home) => {
      if (!available || !shared) throw new Error("Real database is required");
      const providerDomain = "gmailmcp.googleapis.com";
      const readonly = "https://www.googleapis.com/auth/gmail.readonly";
      const compose = "https://www.googleapis.com/auth/gmail.compose";
      const scope = await fixture(providerDomain);
      const turn = (await getSessionTurn(client.db, scope.workspaceId, scope.turnId))!;
      const viewerSubjectId = fixtureSubjects.get(scope.sessionId)!;
      const [binding] = (await getSessionTurnMcpAccountBindings(
        client.db,
        scope.workspaceId,
        scope.sessionId,
        scope.turnId,
      ))!;
      let origin = scope.workspaceId;
      let connectionId = binding!.connectionId;
      if (home === "another workspace") {
        const [workspace] = await shared.admin<{ id: string }[]>`
          insert into workspaces (account_id, name) values (${scope.accountId}, 'Elsewhere')
          returning id`;
        origin = workspace!.id;
        const personal = await createConnection(client.db, {
          accountId: scope.accountId,
          workspaceId: origin,
          subjectId: viewerSubjectId,
          providerDomain,
          kind: "oauth2",
          createdBySubjectId: viewerSubjectId,
          credentialEncrypted: encryptEnvironmentValue(Buffer.alloc(32, 17), "fixture-only"),
        });
        connectionId = personal.id;
        const moved = {
          ...binding!,
          connectionId,
          originWorkspaceId: origin,
          subjectScope: "subject",
          ownerSubjectId: viewerSubjectId,
          connectionRef: { ...binding!.connectionRef, connectionId, subjectScope: "subject" },
        };
        // A turn's accounts never change once accepted; the fixture replaces them.
        await shared.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`
            update session_turns set mcp_account_bindings = ${tx.json([moved] as never)}
            where id = ${scope.turnId}`;
        });
      }
      const grant = async (scopes: string[]) =>
        void (await shared!.admin`
          update connections set granted_scopes = ${shared!.admin.json(scopes)}
          where id = ${connectionId}`);
      await grant([readonly]);
      const approvalId = crypto.randomUUID();
      const accessNeeded = { providerDomain, connectionId, scopes: [compose] };
      const prepared = await prepareConnectorActionApproval(
        client.db,
        { ...scope, initiator: turn.initiator },
        {
          approvalId,
          connectionId: "session-mcp:mail:synthetic",
          serverId: "mail",
          toolName: "send_message",
          arguments: { to: ["someone@example.test"] },
          approvalMode: "session_mcp",
          reviewContext: { kind: "gmail", accessNeeded },
        },
      );
      if (!prepared.managed) throw new Error("Expected review");
      await applySessionTurnSettlement(client.db, scope.workspaceId, {
        sessionId: scope.sessionId,
        turnId: scope.turnId,
        attemptId: scope.attemptId,
        triggerEventId: turn.triggerEventId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: scope.turnId,
        events: [],
      });
      const input = { ...scope, approvalId };
      const read = async (viewer?: string) =>
        (await getToolActionReview(client.db, {
          ...input,
          ...(viewer ? { viewerSubjectId: viewer } : {}),
        }))!;
      expect((await read(viewerSubjectId)).accessNeeded).toEqual(accessNeeded);
      await grant([readonly, compose]);
      expect(await read(viewerSubjectId)).toMatchObject({
        availableActions: ["approve", "reject"],
      });
      expect((await read(viewerSubjectId)).accessNeeded).toBeUndefined();
      // Rendered once without a viewer (a Slack message): the same on every retry.
      expect((await read()).accessNeeded).toEqual(accessNeeded);
      // An account that has to sign in again still asks.
      await shared.admin`update connections set status = 'needs_reauth' where id = ${connectionId}`;
      expect((await read(viewerSubjectId)).accessNeeded).toEqual(accessNeeded);
    },
  );
  for (const crash of [
    // Lost before its worker claimed or prepared it: no effect digest is bound yet.
    "before_claim",
    "before_bind",
    "before_review",
    "after_review",
    "after_effect_start",
  ] as const) {
    test(`recovers without replay after crash ${crash}`, async () => {
      if (!available) throw new Error("Real database is required");
      const original = await fixture();
      const turn = (await getSessionTurn(client.db, original.workspaceId, original.turnId))!;
      const definitions = [
        {
          identity: { serverId: "mail", toolName: "change" },
          modelName: "mail__change",
          inputSchema: { type: "object" },
          source: "mcp" as const,
          approval: "policy" as const,
          execute: () => ({ content: [] }),
        },
      ];
      const environment = createAttemptToolEnvironment({
        scope: original,
        generation: 1,
        definitions,
      });
      await persistAttemptToolCatalog(client.db, environment.catalog);
      const operationId = crypto.randomUUID(),
        claimId = crypto.randomUUID();
      const call = {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: definitions[0]!.identity,
        arguments: { ids: ["synthetic-message"] },
        caller: { kind: "codemode" as const, subjectId: `sandbox:${original.attemptId}` },
      };
      await submitCodemodeOperation(client.db, { ...original, call, durableApproval: true });
      if (crash !== "before_claim")
        expect(
          await claimCodemodeOperation(client.db, {
            ...original,
            operationId,
            claimId,
            catalogDigest: call.catalogDigest,
          }),
        ).toMatchObject({ status: "claimed" });
      const effectDigest = environment.effectDigest(call.identity);
      if (crash !== "before_claim" && crash !== "before_bind")
        expect(
          await bindCodemodePreparation(client.db, {
            ...original,
            operationId,
            claimId,
            effectDigest,
          }),
        ).toBe(true);
      if (crash === "after_review") {
        const request = await prepareConnectorActionApproval(
          client.db,
          { ...original, initiator: turn.initiator },
          {
            approvalId: operationId,
            connectionId: "session-mcp:mail:synthetic",
            serverId: "mail",
            toolName: "change",
            arguments: call.arguments,
            approvalMode: "session_mcp",
          },
        );
        expect(request).toMatchObject({ managed: true, approvalStatus: "pending" });
      }
      if (crash === "after_effect_start")
        expect(
          await markCodemodeOperationExecutionStarted(client.db, {
            ...original,
            operationId,
            claimId,
          }),
        ).toBe(true);
      expect(
        await requestSessionTurnRecovery(client.db, original.workspaceId, {
          sessionId: original.sessionId,
          turnId: original.turnId,
          attemptId: original.attemptId,
          triggerEventId: turn.triggerEventId,
          reason: "worker_restart",
        }),
      ).toMatchObject({ action: "recovering" });
      const attemptId = crypto.randomUUID();
      const claimed = await claimSessionWorkForAttempt(client.db, original.workspaceId, {
        sessionId: original.sessionId,
        workflowId: `session-${original.sessionId}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
      if (claimed.action !== "claimed") throw new Error(`Recovery not claimed: ${claimed.reason}`);
      const current = {
        ...original,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      };
      const next = createAttemptToolEnvironment({ scope: current, generation: 1, definitions });
      await persistAttemptToolCatalog(client.db, next.catalog);
      const adopted = await adoptCodemodeApproval(client.db, {
        ...current,
        operationId,
        callerSubjectId: `sandbox:${attemptId}`,
        catalogDigest: next.catalog.digest,
        effectDigest,
      });
      expect(adopted).toMatchObject({
        state:
          crash === "after_effect_start"
            ? "outcome_unknown"
            : crash === "after_review"
              ? "waiting_for_approval"
              : "queued",
        attemptId: original.attemptId,
        catalogDigest: environment.catalog.digest,
        arguments: call.arguments,
      });
      expect(
        await completeCodemodeOperation(client.db, {
          ...original,
          operationId,
          claimId,
          result: { content: [] },
        }),
      ).toBe(false);
      expect(
        await markCodemodeOperationExecutionStarted(client.db, {
          ...original,
          operationId,
          claimId,
        }),
      ).toBe(false);
      if (crash === "before_claim" || crash === "before_bind") {
        // The adopting attempt binds the executable identity at its own preparation.
        const nextClaimId = crypto.randomUUID();
        expect(
          await claimCodemodeOperation(client.db, {
            ...current,
            operationId,
            claimId: nextClaimId,
            catalogDigest: next.catalog.digest,
          }),
        ).toMatchObject({ status: "claimed" });
        expect(
          await bindCodemodePreparation(client.db, {
            ...current,
            operationId,
            claimId: nextClaimId,
            effectDigest,
          }),
        ).toBe(true);
      }
    });
  }
  const saidWhenDeclining: Record<string, { message: string; read: string }> = {
    "reject in words": {
      message: "Ask Kari first.",
      read: "The person declined it and said: Ask Kari first.",
    },
    // A call's error holds 4,096 characters; the person's own words can be longer.
    "reject in long words": {
      message: `Write this instead: ${"å😀".repeat(3_000)}`,
      read: "",
    },
    "reject in words with a NUL": {
      message: "Ask\u0000Kari first.",
      read: "The person declined it and said: Ask\u0000Kari first.",
    },
  };
  for (const scenario of [
    "approve",
    "reject",
    "reject in words",
    "reject in long words",
    "reject in words with a NUL",
    "stale",
    "connected",
  ] as const) {
    test(`preserves origin and fences continuation: ${scenario}`, async () => {
      if (!available) throw new Error("Real database is required");
      const inWords = saidWhenDeclining[scenario];
      const outcome = scenario === "connected" ? "approve" : inWords ? "reject" : scenario;
      const original = await fixture(scenario === "connected" ? "mail.example.test" : undefined);
      const binding = (
        await getSessionTurnMcpAccountBindings(
          client.db,
          original.workspaceId,
          original.sessionId,
          original.turnId,
        )
      )?.[0];
      const turn = (await getSessionTurn(client.db, original.workspaceId, original.turnId))!;
      const environment = createAttemptToolEnvironment({
        scope: original,
        generation: 1,
        definitions: [
          {
            identity: { serverId: "mail", toolName: "change" },
            modelName: "mail__change",
            inputSchema: { type: "object" },
            source: "mcp",
            approval: "policy",
            execute: () => ({ content: [] }),
          },
        ],
      });
      await persistAttemptToolCatalog(client.db, environment.catalog);
      const operationId = crypto.randomUUID(),
        claimId = crypto.randomUUID();
      const call = {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "mail", toolName: "change" },
        arguments: { ids: ["synthetic-message"] },
        caller: { kind: "codemode" as const, subjectId: `sandbox:${original.attemptId}` },
      };
      const submitted = await submitCodemodeOperation(client.db, {
        ...original,
        call,
        durableApproval: true,
      });
      expect(submitted.operation.durableApproval).toBe(true);
      expect(
        await claimCodemodeOperation(client.db, {
          ...original,
          operationId,
          claimId,
          catalogDigest: environment.catalog.digest,
        }),
      ).toMatchObject({ status: "claimed" });
      const origin =
        scenario === "connected"
          ? (
              await appendSessionEventsForTurnAttempt(
                client.db,
                original.workspaceId,
                original.sessionId,
                original.turnId,
                original.executionGeneration,
                original.attemptId,
                [
                  {
                    type: "agent.toolCall.created",
                    clientEventId: `opengeni:codemode-tool-call-created:${operationId}`,
                    producerId: call.caller.subjectId,
                    payload: {
                      id: operationId,
                      name: "mail__change",
                      arguments: call.arguments,
                      origin: "codemode",
                    },
                  },
                ],
              )
            ).events[0]
          : undefined;
      const invocation = {
        approvalId: operationId,
        connectionId: binding?.connectionId ?? "session-mcp:mail:synthetic",
        serverId: "mail",
        toolName: "change",
        arguments: call.arguments,
        ...(binding
          ? { minimumDecision: "ask" as const }
          : { approvalMode: "session_mcp" as const }),
      };
      const preparation = await prepareConnectorActionApproval(
        client.db,
        { ...original, initiator: turn.initiator },
        invocation,
      );
      if (!preparation.managed || !preparation.requestId) throw new Error("Expected exact review");
      const effectDigest = environment.effectDigest(call.identity);
      expect(
        await waitForCodemodeApproval(client.db, {
          ...original,
          operationId,
          claimId,
          requestId: preparation.requestId,
          actionFingerprint: preparation.actionFingerprint,
          effectDigest,
        }),
      ).toBe(true);
      expect(await getCodemodeOperation(client.db, { ...original, operationId })).toMatchObject({
        state: "waiting_for_approval",
        executionStartedAt: null,
        claimedAt: null,
      });
      expect(
        await markCodemodeOperationExecutionStarted(client.db, {
          ...original,
          operationId,
          claimId,
        }),
      ).toBe(false);
      await saveRunState(client.db, {
        ...original,
        expectedExecutionGeneration: original.executionGeneration,
        expectedAttemptId: original.attemptId,
        serializedRunState: "{}",
        pendingApprovals: [{ id: operationId, source: "codemode" }],
      });
      await applySessionTurnSettlement(client.db, original.workspaceId, {
        sessionId: original.sessionId,
        turnId: original.turnId,
        triggerEventId: turn.triggerEventId,
        attemptId: original.attemptId,
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: original.turnId,
        events: [],
      });
      const clientEventId = crypto.randomUUID();
      const decisionInput = {
        accountId: original.accountId,
        workspaceId: original.workspaceId,
        sessionId: original.sessionId,
        subjectId: "human:fixture",
        payload: {
          approvalId: operationId,
          decision: outcome === "reject" ? "reject" : "approve",
          ...(inWords ? { message: inWords.message } : {}),
        },
        ...(inWords ? { decidedBySignedInPerson: true, saidBySignedInPerson: true } : {}),
        clientEventId,
      };
      if (inWords) {
        await client.db
          .update(workspaces)
          .set({
            settings: sql`${workspaces.settings} || '{"decisionCardsEnabled": true}'::jsonb`,
          })
          .where(eq(workspaces.id, original.workspaceId));
      }
      const decision = await acceptSessionApprovalDecision(client.db, decisionInput);
      if (decision.action !== "accepted") throw new Error("Review was not accepted");
      const duplicate = await acceptSessionApprovalDecision(client.db, decisionInput);
      expect(duplicate.action).toBe("accepted");
      if (duplicate.action === "accepted") expect(duplicate.event.id).toBe(decision.event.id);
      const attemptId = crypto.randomUUID();
      const resumed = await claimSessionWorkForAttempt(client.db, original.workspaceId, {
        sessionId: original.sessionId,
        workflowId: `session-${original.sessionId}`,
        workflowRunId: crypto.randomUUID(),
        dispatchId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "approval", triggerEventId: decision.event.id },
      });
      if (resumed.action !== "claimed") throw new Error("Resume not claimed");
      const current = {
        ...original,
        attemptId,
        executionGeneration: resumed.turn.executionGeneration,
      };
      const nextEnvironment = createAttemptToolEnvironment({
        scope: current,
        generation: 1,
        definitions: [
          {
            identity: call.identity,
            modelName: "mail__change",
            inputSchema: { type: "object" },
            source: "mcp",
            approval: "policy",
            execute: () => ({ content: [] }),
          },
          {
            identity: { serverId: "mail", toolName: "unrelated" },
            modelName: "mail__unrelated",
            inputSchema: { type: "object" },
            source: "mcp",
            approval: "none",
            execute: () => ({ content: [] }),
          },
        ],
      });
      await persistAttemptToolCatalog(client.db, nextEnvironment.catalog);
      expect(nextEnvironment.effectDigest(call.identity)).toBe(effectDigest);
      const continuation = {
        ...current,
        operationId,
        callerSubjectId: `sandbox:${attemptId}`,
        catalogDigest: nextEnvironment.catalog.digest,
        effectDigest: outcome === "stale" ? "0".repeat(64) : effectDigest,
      };
      expect(
        await adoptCodemodeApproval(client.db, {
          ...continuation,
          callerSubjectId: "different-caller",
        }),
      ).toBeNull();
      const adopted = await adoptCodemodeApproval(client.db, continuation);
      expect(adopted).toMatchObject({
        state: outcome === "approve" ? "queued" : "cancelled",
        attemptId: original.attemptId,
        catalogDigest: environment.catalog.digest,
        executionStartedAt: null,
      });
      if (outcome === "reject") {
        const read = adopted?.errorMessage;
        if (scenario === "reject in long words") {
          expect(read).toStartWith("The person declined it and said: Write this instead: å😀å😀");
          expect(read).toEndWith("… [cut: the rest is too long to show here]");
          expect(read!.length).toBeGreaterThan(4_090);
          expect(read!.length).toBeLessThanOrEqual(4_096);
          expect(read).not.toMatch(/\p{Surrogate}/u);
        } else {
          expect(read).toBe(
            inWords ? inWords.read : "This action was declined or is no longer available.",
          );
        }
        // The decision keeps every word.
        expect(decision.event.payload).toMatchObject(inWords ? { message: inWords.message } : {});
      }
      expect(await readTurnCodemodeOperation(client.db, continuation)).toMatchObject({
        operationId,
      });
      await expect(
        readTurnCodemodeOperation(client.db, {
          ...original,
          operationId,
          callerSubjectId: call.caller.subjectId,
        }),
      ).rejects.toThrow("active running");
      expect(
        await claimCodemodeOperation(client.db, {
          ...original,
          operationId,
          claimId: crypto.randomUUID(),
          catalogDigest: environment.catalog.digest,
        }),
      ).toMatchObject({ status: "rejected" });
      if (outcome === "approve") {
        const nextClaimId = crypto.randomUUID();
        const claim = {
          ...current,
          operationId,
          claimId: nextClaimId,
          catalogDigest: nextEnvironment.catalog.digest,
        };
        const claims = await Promise.all([
          claimCodemodeOperation(client.db, claim),
          claimCodemodeOperation(client.db, { ...claim, claimId: crypto.randomUUID() }),
        ]);
        expect(claims.filter((value) => value.status === "claimed")).toHaveLength(1);
        expect(claims.filter((value) => value.status === "already_running")).toHaveLength(1);
        const winner = claims.find((value) => value.status === "claimed")!;
        if (winner.status !== "claimed") throw new Error("No winner");
        expect(
          await markCodemodeOperationExecutionStarted(client.db, {
            ...current,
            operationId,
            claimId: winner.claimId,
          }),
        ).toBe(true);
        if (scenario === "connected") {
          expect(binding).toBeDefined();
          const unrelated = (
            await appendSessionEventsForTurnAttempt(
              client.db,
              current.workspaceId,
              current.sessionId,
              current.turnId,
              current.executionGeneration,
              current.attemptId,
              [
                {
                  type: "agent.toolCall.output",
                  producerId: `sandbox:${current.attemptId}`,
                  payload: { id: operationId, output: "different producer" },
                },
              ],
            )
          ).events[0]!;
          const lookup = (id: string) =>
            getSessionToolEventBindings(client.db, {
              ...current,
              connections: [{ serverId: "mail", connectionId: binding!.connectionId }],
              eventIds: [id],
            });
          expect(await lookup(unrelated.id)).toEqual([]);
          expect(
            await beginConnectorActionExecution(
              client.db,
              { ...current, initiator: turn.initiator },
              invocation,
            ),
          ).toMatchObject({ allowed: true });
          expect(await lookup(unrelated.id)).toEqual([]);
          const settled = await settleCodemodeOperationWithOutput(client.db, {
            ...current,
            operationId,
            claimId: winner.claimId,
            producerId: call.caller.subjectId,
            settlement: {
              state: "completed",
              result: { content: [{ type: "text", text: "Synthetic effect completed" }] },
            },
          });
          expect(settled.committed).toBe(true);
          const result = settled.events[0]!;
          expect(await lookup(unrelated.id)).toEqual([]);
          expect(await lookup(result.id)).toMatchObject([
            {
              eventId: result.id,
              callId: operationId,
              toolName: "change",
              connectionIndex: 0,
              created: { id: origin!.id, sequence: origin!.sequence },
            },
          ]);
          return;
        }
        expect(
          await completeCodemodeOperation(client.db, {
            ...current,
            operationId,
            claimId: winner.claimId,
            result: { content: [{ type: "text", text: "Synthetic effect completed" }] },
          }),
        ).toBe(true);
      }
    });
  }
});

async function submitPrompt(
  scope: { accountId: string; workspaceId: string; sessionId: string },
  subjectId: string,
  text: string,
  delivery: "send" | "steer",
) {
  return await withWorkspaceSubjectSessionActivityRls(
    client.db,
    scope.workspaceId,
    subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...scope,
          subjectId,
          actor: { type: "human", subjectId: subjectId },
          operationKey: crypto.randomUUID(),
          delivery,
          text,
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
  );
}

async function steerNow(
  scope: { accountId: string; workspaceId: string; sessionId: string },
  subjectId: string,
  text: string,
) {
  const queued = await submitPrompt(scope, subjectId, text, "send");
  const row = await getSessionTurn(client.db, scope.workspaceId, queued.turnId);
  await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
    db.transaction((tx) =>
      steerQueuedTurnInTransaction(tx as unknown as typeof db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        turnId: queued.turnId,
        expectedTurnVersion: row!.version,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
        interrupt: true,
      }),
    ),
  );
}

test("a Steer waiting for the next model step leaves the running step's programmatic calls open", async () => {
  if (!available) throw new Error("Real database is required");
  const scope = await fixture(),
    exactCatalog = catalog(scope);
  const subjectId = fixtureSubjects.get(scope.sessionId)!;
  await persistAttemptToolCatalog(client.db, exactCatalog);
  const call = codemodeCall(exactCatalog.digest),
    claimId = crypto.randomUUID();
  await submitCodemodeOperation(client.db, { ...scope, call, durableApproval: true });
  expect(
    await claimCodemodeOperation(client.db, {
      ...scope,
      operationId: call.operationId,
      claimId,
      catalogDigest: call.catalogDigest,
    }),
  ).toMatchObject({ status: "claimed" });
  await submitPrompt(scope, subjectId, "Use a new direction", "steer");
  expect(
    await markCodemodeOperationExecutionStarted(client.db, {
      ...scope,
      operationId: call.operationId,
      claimId,
    }),
  ).toBe(true);
  expect(
    await completeCodemodeOperation(client.db, {
      ...scope,
      operationId: call.operationId,
      claimId,
      result: { content: [{ type: "text", text: "Synthetic effect completed" }] },
    }),
  ).toBe(true);
});

for (const [control, started] of [
  ["pause", false],
  ["cancel", false],
  ["workspace_pause", false],
  ["steer", false],
  ["cancel", true],
] as const) {
  test(`programmatic admission and effect boundary obey canonical ${control}${started ? " after execution starts" : ""}`, async () => {
    if (!available) throw new Error("Real database is required");
    const scope = await fixture(),
      exactCatalog = catalog(scope);
    const subjectId = fixtureSubjects.get(scope.sessionId)!;
    await persistAttemptToolCatalog(client.db, exactCatalog);
    const call = codemodeCall(exactCatalog.digest),
      claimId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, { ...scope, call, durableApproval: true });
    expect(
      await claimCodemodeOperation(client.db, {
        ...scope,
        operationId: call.operationId,
        claimId,
        catalogDigest: call.catalogDigest,
      }),
    ).toMatchObject({ status: "claimed" });
    if (started)
      expect(
        await markCodemodeOperationExecutionStarted(client.db, {
          ...scope,
          operationId: call.operationId,
          claimId,
        }),
      ).toBe(true);
    if (control === "steer") {
      // "Send now": an interrupting Steer fences the attempt like Pause does.
      await steerNow(scope, subjectId, "Use a new direction");
    } else {
      await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
        db.transaction(async (tx) => {
          if (control === "workspace_pause")
            await mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
              accountId: scope.accountId,
              workspaceId: scope.workspaceId,
              actor: { type: "human", subjectId: subjectId },
              operationKey: crypto.randomUUID(),
              action: "pause",
              reason: "fixture",
            });
          else
            await mutateSessionControlInTransaction(tx as unknown as typeof db, {
              ...scope,
              actor: { type: "human", subjectId: subjectId },
              operationKey: crypto.randomUUID(),
              action: control,
            });
        }),
      );
    }
    expect(
      await markCodemodeOperationExecutionStarted(client.db, {
        ...scope,
        operationId: call.operationId,
        claimId,
      }),
    ).toBe(false);
    await expect(
      submitCodemodeOperation(client.db, {
        ...scope,
        call: codemodeCall(exactCatalog.digest),
        durableApproval: true,
      }),
    ).rejects.toThrow("active running");
    await expect(
      bindCodemodePreparation(client.db, {
        ...scope,
        operationId: call.operationId,
        claimId,
        effectDigest: "1".repeat(64),
      }),
    ).rejects.toThrow("active running");
    await expect(
      adoptCodemodeApproval(client.db, {
        ...scope,
        operationId: call.operationId,
        callerSubjectId: call.caller.subjectId,
        catalogDigest: call.catalogDigest,
        effectDigest: "1".repeat(64),
      }),
    ).rejects.toThrow("active running");
    // Status polling is a plain read of the exact live attempt: a pending
    // control never blocks it; only the settled end of the attempt does.
    const statusRead = {
      ...scope,
      operationId: call.operationId,
      callerSubjectId: call.caller.subjectId,
    };
    expect(await readTurnCodemodeOperation(client.db, statusRead)).toMatchObject({
      operationId: call.operationId,
    });
    if (control === "cancel") {
      await settleSessionAttemptInterruptions(
        client.db,
        scope.workspaceId,
        scope.sessionId,
        scope.attemptId,
      );
      await expect(readTurnCodemodeOperation(client.db, statusRead)).rejects.toThrow(
        "active running",
      );
    }
    expect(
      await getCodemodeOperation(client.db, { ...scope, operationId: call.operationId }),
    ).toMatchObject({
      executionStartedAt: started ? expect.any(String) : null,
      ...(control === "cancel" ? { state: started ? "outcome_unknown" : "cancelled" } : {}),
    });
  }, 30_000);
}
