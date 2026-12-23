import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Agent, RunContext } from "@openai/agents";
import { RunState } from "../../../packages/runtime/src/agent-loop/run-state";
import {
  OPEN_SUFFIX_RUN_STATE_BLOB,
  SecretReferenceError,
  buildMissingSecretAskCard,
  UNATTENDED_APPROVAL_REFUSAL_TEXT,
} from "@opengeni/contracts";
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import {
  AttemptToolApprovalRequiredError,
  codemodeDispatchSubject,
  createAttemptToolEnvironment,
  decodeCodemodeDispatchAck,
  encodeCodemodeDispatchRequest,
  type AttemptToolDefinition,
} from "@opengeni/codemode";
import {
  prepareConnectorActionApproval,
  beginConnectorActionExecution,
  completeConnectorActionExecution,
  applySessionTurnSettlement,
  saveRunState,
  acceptSessionApprovalDecision,
  bootstrapWorkspace,
  claimCodemodeOperation,
  claimSessionWorkForAttempt,
  createDb,
  createConnection,
  encryptEnvironmentValue,
  createSession,
  getCodemodeOperation,
  initializeSessionStartAtomically,
  listSessionEvents,
  markCodemodeOperationExecutionStarted,
  mutateSessionControlInTransaction,
  withWorkspaceSessionActivityRls,
  type SessionActivityDatabase,
  persistAttemptToolCatalog,
  submitCodemodeOperation,
  listTurnCodemodeApprovals,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced } from "@opengeni/events";
import { McpAccountParameterChoiceError } from "@opengeni/runtime";
import { OpenGeniApiError } from "@opengeni/sdk";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  InputWaitYield,
  extractOpenSuffixFromRunState,
  assertOpenSuffixResumable,
  prepareAgentTools,
} from "@opengeni/runtime";
import { connectionTokenResolverForTurn } from "../src/activities/mcp-credentials";
import {
  CodemodeAttemptDispatcher,
  codemodeToolCallCreatedClientEventId,
} from "../src/activities/codemode-dispatcher";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("codemode-dispatcher");
  if (!shared) {
    available = false;
    console.warn("[codemode-dispatcher] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function fixture(
  execute: (signal: AbortSignal | undefined) => Promise<string>,
  inputSchema: AttemptToolDefinition["inputSchema"] = { type: "object" },
  lifecycle?: AttemptToolDefinition["lifecycle"],
  resolveArguments?: Parameters<typeof createAttemptToolEnvironment>[0]["resolveArguments"],
) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `dispatcher-account-${suffix}`,
    accountName: "Codemode dispatcher test",
    workspaceExternalSource: "test",
    workspaceExternalId: `dispatcher-workspace-${suffix}`,
    workspaceName: "Codemode dispatcher test",
    subjectId: `dispatcher-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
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
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
  const environment = createAttemptToolEnvironment({
    scope,
    generation: 1,
    definitions: [
      {
        identity: { serverId: "docs", toolName: "search" },
        modelName: "docs__search",
        inputSchema,
        source: "docs",
        approval: "none",
        ...(lifecycle ? { lifecycle } : {}),
        execute: async (_arguments, context) => ({
          content: [{ type: "text", text: await execute(context.signal) }],
        }),
      },
    ],
    ...(resolveArguments ? { resolveArguments } : {}),
  });
  await persistAttemptToolCatalog(client.db, environment.catalog);
  return { scope, environment, turn: claimed.turn };
}

async function waitForTerminal(
  scope: Awaited<ReturnType<typeof fixture>>["scope"],
  operationId: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const operation = await getCodemodeOperation(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      attemptId: scope.attemptId,
      operationId,
    });
    if (
      operation &&
      ["completed", "failed", "outcome_unknown", "cancelled"].includes(operation.state)
    ) {
      return operation;
    }
    await Bun.sleep(20);
  }
  throw new Error("Codemode operation did not settle");
}

async function waitForToolEventCount(
  scope: Awaited<ReturnType<typeof fixture>>["scope"],
  count: number,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const events = await listSessionEvents(client.db, scope.workspaceId, scope.sessionId, 0, 100);
    const toolEvents = events.filter((event) => event.type.startsWith("agent.toolCall."));
    if (toolEvents.length >= count) return toolEvents;
    await Bun.sleep(20);
  }
  throw new Error("Codemode tool events did not settle");
}

describe("CodemodeAttemptDispatcher", () => {
  test("user-message recovery starts deferred tools for a journaled operation before model dispatch", async () => {
    const { scope, environment } = await fixture(async () => "unused");
    const caller = `sandbox:${scope.attemptId}`;
    await submitCodemodeOperation(client.db, {
      ...scope,
      durableApproval: true,
      call: {
        operationId: crypto.randomUUID(),
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: caller },
      },
    });
    let connects = 0;
    const prepared = await prepareAgentTools(
      testSettings({
        sandboxBackend: "none",
        mcpServers: [{ id: "docs", url: "https://docs.invalid/mcp" }],
      }),
      [{ kind: "mcp", id: "docs" }],
      {
        deferNonEagerUntilToolDemand: true,
        deferredPreparationStart: "provider-dispatch",
        localMcpServers: [
          {
            id: "docs",
            server: {
              name: "docs",
              cacheToolsList: false,
              async connect() {
                connects++;
              },
              async close() {},
              async listTools() {
                return [];
              },
              async callTool() {
                return [];
              },
              async invalidateToolsCache() {},
            },
          },
        ],
      },
    );
    try {
      expect(connects).toBe(0);
      const resumed = await CodemodeAttemptDispatcher.resumeApproved(
        client.db,
        scope,
        caller,
        undefined,
        () => listTurnCodemodeApprovals(client.db, scope),
        async () => {
          prepared.startDeferredPreparation?.();
          await prepared.ready;
          return null;
        },
      );
      expect(resumed).toEqual([]);
      expect(connects).toBe(1);
    } finally {
      await prepared.close();
    }
  });

  test("first-request recovery joins lazy tool preparation only when stored work must resume", async () => {
    const { scope, environment } = await fixture(async () => "unused");
    const caller = `sandbox:${scope.attemptId}`;
    const unfinished = () => listTurnCodemodeApprovals(client.db, scope);
    let preparedReads = 0;
    // A lazy MCP server that never finishes connecting must not delay a turn
    // with nothing unfinished in its journal.
    const ordinary = await Promise.race([
      CodemodeAttemptDispatcher.resumeApproved(
        client.db,
        scope,
        caller,
        undefined,
        unfinished,
        () => {
          preparedReads++;
          return new Promise<never>(() => undefined);
        },
      ),
      Bun.sleep(5_000).then(() => "timed_out" as const),
    ]);
    expect(ordinary).toEqual([]);
    expect(preparedReads).toBe(0);

    await submitCodemodeOperation(client.db, {
      ...scope,
      durableApproval: true,
      call: {
        operationId: crypto.randomUUID(),
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: caller },
      },
    });
    let ready!: (dispatcher: CodemodeAttemptDispatcher | null) => void;
    const pending = CodemodeAttemptDispatcher.resumeApproved(
      client.db,
      scope,
      caller,
      undefined,
      unfinished,
      () => new Promise((resolve) => (ready = resolve)),
    );
    expect(await Promise.race([pending, Bun.sleep(200).then(() => "waiting" as const)])).toBe(
      "waiting",
    );
    ready(null);
    expect(await pending).toEqual([]);
  });

  test("native OAuth credentials use the live canonical attempt during Codemode dispatch", async () => {
    if (!available) throw new Error("This execution test requires PostgreSQL");
    let resolveNative!: ReturnType<typeof connectionTokenResolverForTurn>;
    let credentialCalls = 0;
    let connectionId: string;
    let effects = 0;
    let authorizePhysical: (() => Promise<boolean>) | undefined;
    const { scope, environment, turn } = await fixture(async () => {
      const resolution = await resolveNative({
        workspaceId: scope.workspaceId,
        serverId: "example-tools",
        destinationUrl: "https://tools.example.test/mcp",
        connectionRef: {
          connectionId,
          providerDomain: "tools.example.test",
          kind: "oauth2",
        },
      });
      expect(resolution.status).toBe("ok");
      if (resolution.status !== "ok")
        throw new Error(`Native credentials unavailable: ${resolution.reason}`);
      credentialCalls++;
      authorizePhysical = resolution.authorizeProviderRequest;
      expect(await resolution.authorizeProviderRequest?.()).toBe(true);
      effects++;
      return "native-authorized";
    });
    const settings = testSettings({
      environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    const connection = await createConnection(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      providerDomain: "tools.example.test",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        environmentsEncryptionKeyBytes(settings)!,
        JSON.stringify({
          access_token: "synthetic-local-test-token",
          token_type: "Bearer",
        }),
      ),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    connectionId = connection.id;
    resolveNative = connectionTokenResolverForTurn({
      ...scope,
      db: client.db,
      settings,
      turn,
    });
    for (const changed of [
      { attemptId: crypto.randomUUID(), turn },
      { turn: { ...turn, id: crypto.randomUUID() } },
      { turn: { ...turn, executionGeneration: turn.executionGeneration + 1 } },
    ]) {
      const stale = connectionTokenResolverForTurn({
        ...scope,
        db: client.db,
        settings,
        ...changed,
      });
      const result = await stale({
        workspaceId: scope.workspaceId,
        serverId: "example-tools",
        destinationUrl: "https://tools.example.test/mcp",
        connectionRef: { connectionId, providerDomain: "tools.example.test", kind: "oauth2" },
      });
      expect(result.status).toBe("auth_needed");
      expect(result).not.toHaveProperty("headers");
    }
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 1_000 },
      );
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
        result: { content: [{ type: "text", text: "native-authorized" }] },
      });
      expect(credentialCalls).toBe(1);
      expect(effects).toBe(1);
      await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
        db.transaction((tx) =>
          mutateSessionControlInTransaction(tx as SessionActivityDatabase, {
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            actor: { type: "service", subjectId: "native-liveness-fixture" },
            operationKey: crypto.randomUUID(),
            action: "pause",
            reason: "verify resolved native credentials cannot outlive an interruption",
          }),
        ),
      );
      expect(await authorizePhysical?.()).toBe(false);
      expect(credentialCalls).toBe(1);
      expect(effects).toBe(1);
    } finally {
      await dispatcher.close();
    }
  });

  test("executes one durable call through the exact attempt environment", async () => {
    if (!available) return;
    let executions = 0;
    const { scope, environment } = await fixture(async () => {
      executions += 1;
      return "found";
    });
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "hello" },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const display = {
      toolName: "search",
      title: "Search documents",
      accountLabel: "Documents — Personal",
    };
    const dispatcher = new CodemodeAttemptDispatcher(
      client.db,
      bus,
      environment,
      scope,
      undefined,
      undefined,
      {},
      (name) => {
        expect(name).toBe(environment.catalog.entries[0]!.modelName);
        return display;
      },
    );
    dispatcher.start();
    try {
      const request = encodeCodemodeDispatchRequest({
        version: 1,
        operationId,
        catalogDigest: environment.catalog.digest,
      });
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              request,
              {
                timeoutMs: 1_000,
              },
            )
          ).data,
        ).status,
      ).toBe("accepted");
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
        result: { content: [{ type: "text", text: "found" }] },
      });
      expect(executions).toBe(1);
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              request,
              {
                timeoutMs: 1_000,
              },
            )
          ).data,
        ).status,
      ).toBe("terminal");
      expect(executions).toBe(1);
      const toolEvents = await waitForToolEventCount(scope, 2);
      expect(toolEvents.map((event) => event.type)).toEqual([
        "agent.toolCall.created",
        "agent.toolCall.output",
      ]);
      expect(toolEvents[0]?.clientEventId).toBe(codemodeToolCallCreatedClientEventId(operationId));
      expect(toolEvents[0]?.payload).toMatchObject({
        id: operationId,
        name: environment.catalog.entries[0]!.modelName,
        display,
      });
      expect(
        toolEvents.map((event) => (event.payload as { subjectId?: string } | undefined)?.subjectId),
      ).toEqual(["sandbox:test", "sandbox:test"]);
    } finally {
      await dispatcher.close();
    }
  });

  test("the stored output event shows the redacted copy; the program reads the real result", async () => {
    if (!available) return;
    const value = "fake-codemode-value-5d1e";
    const { scope, environment } = await fixture(async () => `token ${value}`);
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "hello" },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const redacted: string[] = [];
    const dispatcher = new CodemodeAttemptDispatcher(
      client.db,
      bus,
      environment,
      scope,
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      undefined,
      false,
      async (output, operation) => {
        redacted.push(operation.identity.toolName);
        return JSON.parse(
          JSON.stringify(output).replaceAll(value, "[redacted secret: Fake/token]"),
        ) as typeof output;
      },
    );
    dispatcher.start();
    try {
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 1_000 },
      );
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
        result: { content: [{ type: "text", text: `token ${value}` }] },
      });
      const toolEvents = await waitForToolEventCount(scope, 2);
      expect(toolEvents[1]?.payload).toMatchObject({
        id: operationId,
        output: { content: [{ type: "text", text: "token [redacted secret: Fake/token]" }] },
        origin: "codemode",
      });
      expect(redacted).toEqual(["search"]);
    } finally {
      await dispatcher.close();
    }
  });

  test("reuses the durable created event when an expired pre-execution claim is reclaimed", async () => {
    if (!available) return;
    let executions = 0;
    const { scope, environment } = await fixture(async () => {
      executions += 1;
      return "reclaimed";
    });
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "reclaim" },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const expiredClaimId = crypto.randomUUID();
    expect(
      await claimCodemodeOperation(client.db, {
        ...scope,
        catalogDigest: environment.catalog.digest,
        operationId,
        claimId: expiredClaimId,
        now: new Date(Date.now() - 5_000),
        claimLeaseMs: 1_000,
      }),
    ).toMatchObject({ status: "claimed", claimId: expiredClaimId });
    const bus = new MemoryEventBus();
    expect(
      (
        await appendAndPublishTurnEventsFenced(
          client.db,
          bus,
          scope.workspaceId,
          scope.sessionId,
          scope.turnId,
          scope.executionGeneration,
          scope.attemptId,
          [
            {
              type: "agent.toolCall.created",
              turnId: scope.turnId,
              turnGeneration: scope.executionGeneration,
              turnAttemptId: scope.attemptId,
              producerId: "sandbox:test",
              payload: {
                id: operationId,
                name: environment.catalog.entries[0]!.modelName,
                arguments: { query: "reclaim" },
                origin: "codemode",
                subjectId: "sandbox:test",
                raw: {
                  type: "codemode_call",
                  serverId: "docs",
                  toolName: "search",
                  catalogDigest: environment.catalog.digest,
                },
              },
            },
          ],
        )
      ).accepted,
    ).toBe(true);

    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              encodeCodemodeDispatchRequest({
                version: 1,
                operationId,
                catalogDigest: environment.catalog.digest,
              }),
              { timeoutMs: 1_000 },
            )
          ).data,
        ).status,
      ).toBe("accepted");
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
        result: { content: [{ type: "text", text: "reclaimed" }] },
      });
      expect(executions).toBe(1);
      const toolEvents = await waitForToolEventCount(scope, 2);
      expect(toolEvents.map((event) => event.type)).toEqual([
        "agent.toolCall.created",
        "agent.toolCall.output",
      ]);
    } finally {
      await dispatcher.close();
    }
  });

  test("renews the durable claim while provider preparation is still running", async () => {
    if (!available) return;
    let signalPreparationStarted!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      signalPreparationStarted = resolve;
    });
    let releasePreparation!: () => void;
    const preparationBlocked = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    let executions = 0;
    const { scope, environment } = await fixture(
      async () => {
        executions += 1;
        return "prepared";
      },
      { type: "object" },
      {
        prepare: async () => {
          signalPreparationStarted();
          await preparationBlocked;
        },
      },
    );
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(
      client.db,
      bus,
      environment,
      scope,
      undefined,
      1,
      // The wait below outlasts one whole lease, so only renewal keeps the claim.
      // A 3 s lease tolerates a slow database on a loaded CI runner.
      { claimLeaseMs: 3_000, claimHeartbeatMs: 100 },
    );
    dispatcher.start();
    const request = async () =>
      decodeCodemodeDispatchAck(
        (
          await bus.request(
            codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
            encodeCodemodeDispatchRequest({
              version: 1,
              operationId,
              catalogDigest: environment.catalog.digest,
            }),
            { timeoutMs: 1_000 },
          )
        ).data,
      ).status;
    try {
      expect(await request()).toBe("accepted");
      await preparationStarted;
      await Bun.sleep(3_500);
      expect(await request()).toBe("already_running");
      releasePreparation();
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
      });
      expect(executions).toBe(1);
    } finally {
      releasePreparation();
      await dispatcher.close();
    }
  });

  test("records outcome unknown when an active call is aborted after execution starts", async () => {
    if (!available) return;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const { scope, environment } = await fixture(async (signal) => {
      markStarted();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return "unreachable";
    });
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    await bus.request(
      codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
      encodeCodemodeDispatchRequest({
        version: 1,
        operationId,
        catalogDigest: environment.catalog.digest,
      }),
      { timeoutMs: 1_000 },
    );
    await started;
    await dispatcher.close("test interruption");
    expect(await waitForTerminal(scope, operationId)).toMatchObject({
      state: "outcome_unknown",
      errorCode: "attempt_cancelled_during_execution",
    });
    const toolEvents = await waitForToolEventCount(scope, 2);
    expect(toolEvents.map((event) => event.type)).toEqual([
      "agent.toolCall.created",
      "agent.toolCall.output",
    ]);
    expect(toolEvents[1]?.payload).toMatchObject({
      id: operationId,
      error: true,
      output: {
        isError: true,
        _meta: {
          codemodeState: "outcome_unknown",
          errorCode: "attempt_cancelled_during_execution",
        },
      },
    });
  });

  async function settleThrownCall(thrown: unknown) {
    const { scope, environment } = await fixture(async () => {
      throw thrown;
    });
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 1_000 },
      );
      const operation = await waitForTerminal(scope, operationId);
      const toolEvents = await waitForToolEventCount(scope, 2);
      return { operation, output: toolEvents[1]?.payload };
    } finally {
      await dispatcher.close();
    }
  }

  test("keeps a finished call's result when the database connection drops while storing it", async () => {
    if (!available || !shared) return;
    let executions = 0;
    const { scope, environment } = await fixture(async () => {
      executions++;
      return "the real result";
    });
    const operationId = crypto.randomUUID();
    const id = operationId.replaceAll("-", "");
    // The first write that stores this operation's outcome loses its connection.
    await shared.admin.unsafe(`
      create sequence drop_once_${id};
      grant usage on sequence drop_once_${id} to public;
      create function drop_once_${id}() returns trigger language plpgsql as $$
      begin
        if nextval('drop_once_${id}') = 1 then
          perform pg_terminate_backend(pg_backend_pid());
          perform pg_sleep(1);
        end if;
        return new;
      end $$;
      create trigger drop_once_${id} before update on session_attempt_codemode_calls
        for each row when (new.operation_id = '${operationId}' and new.state = 'completed')
        execute function drop_once_${id}();`);
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      await submitCodemodeOperation(client.db, {
        ...scope,
        call: {
          operationId,
          catalogDigest: environment.catalog.digest,
          identity: { serverId: "docs", toolName: "search" },
          arguments: {},
          caller: { kind: "codemode", subjectId: `sandbox:${scope.attemptId}` },
        },
      });
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 5_000 },
      );
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "completed",
        result: { content: [{ type: "text", text: "the real result" }] },
      });
      expect(executions).toBe(1);
      expect(
        (await waitForToolEventCount(scope, 2)).filter(
          (event) => event.type === "agent.toolCall.output",
        ),
      ).toHaveLength(1);
    } finally {
      await dispatcher.close();
      await shared.admin.unsafe(`
        drop trigger drop_once_${id} on session_attempt_codemode_calls;
        drop function drop_once_${id}();
        drop sequence drop_once_${id};`);
    }
  });

  test("keeps the API's error when a started call fails with an outcome it cannot confirm", async () => {
    if (!available) return;
    // A mutating tool whose API call answered 500: the same error a direct
    // call shows as "Error: API 500: ... Reference: <id>.".
    const thrown = new OpenGeniApiError(
      500,
      JSON.stringify({
        error: {
          code: "internal_error",
          message: "The workspace could not complete the request.",
          retryable: true,
          requestId: "c7e594c4-994f-4395-afa0-5f064c6d1d49",
        },
      }),
      { mutation: true },
    );
    const expected =
      "The tool failed after it started, so its side-effect outcome is unknown; inspect actual state before retrying. Error: API 500: The workspace could not complete the request. Reference: c7e594c4-994f-4395-afa0-5f064c6d1d49.";
    const { operation, output } = await settleThrownCall(thrown);
    expect(operation).toMatchObject({
      state: "outcome_unknown",
      errorCode: "internal_error",
      errorMessage: expected,
    });
    expect(output).toMatchObject({
      error: true,
      output: {
        isError: true,
        content: [{ type: "text", text: expected }],
        _meta: { codemodeState: "outcome_unknown", errorCode: "internal_error" },
      },
    });
  });

  test("keeps the SDK's transport error when a started call loses its response", async () => {
    if (!available) return;
    const thrown = new OpenGeniApiError(0, "", {
      code: "network_error",
      retryable: true,
      correlationId: "0393a3c5-82f7-4f75-bd15-ea26b970449a",
      outcomeUnknown: true,
      mutation: true,
      displayMessage: "The request could not be confirmed — reconcile before retrying.",
    });
    const { operation } = await settleThrownCall(thrown);
    expect(operation).toMatchObject({
      state: "outcome_unknown",
      errorCode: "network_error",
      errorMessage:
        "The tool failed after it started, so its side-effect outcome is unknown; inspect actual state before retrying. Error: The request could not be confirmed — reconcile before retrying. Reference: 0393a3c5-82f7-4f75-bd15-ea26b970449a.",
    });
  });

  test("keeps the generic text when a started call throws a non-public error", async () => {
    if (!available) return;
    const { operation } = await settleThrownCall(
      new Error("internal detail that must not reach the model"),
    );
    expect(operation).toMatchObject({
      state: "outcome_unknown",
      errorCode: "tool_outcome_unknown",
      errorMessage:
        "Tool execution ended without a durable result. Its side-effect outcome is unknown; inspect actual state before retrying.",
    });
  });

  test("closes the timeline when an expired post-execution claim loses its worker", async () => {
    if (!available) return;
    const { scope, environment } = await fixture(async () => "must not execute twice");
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "already dispatched" },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const claimId = crypto.randomUUID();
    const startedAt = new Date(Date.now() - 5_000);
    expect(
      await claimCodemodeOperation(client.db, {
        ...scope,
        catalogDigest: environment.catalog.digest,
        operationId,
        claimId,
        now: startedAt,
        claimLeaseMs: 1_000,
      }),
    ).toMatchObject({ status: "claimed", claimId });
    const bus = new MemoryEventBus();
    const created = await appendAndPublishTurnEventsFenced(
      client.db,
      bus,
      scope.workspaceId,
      scope.sessionId,
      scope.turnId,
      scope.executionGeneration,
      scope.attemptId,
      [
        {
          type: "agent.toolCall.created",
          turnId: scope.turnId,
          turnGeneration: scope.executionGeneration,
          turnAttemptId: scope.attemptId,
          producerId: "sandbox:test",
          payload: {
            id: operationId,
            name: environment.catalog.entries[0]!.modelName,
            arguments: { query: "already dispatched" },
            origin: "codemode",
            subjectId: "sandbox:test",
          },
        },
      ],
    );
    expect(created.accepted).toBe(true);
    expect(
      await markCodemodeOperationExecutionStarted(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        attemptId: scope.attemptId,
        operationId,
        claimId,
        now: startedAt,
        claimLeaseMs: 1_000,
      }),
    ).toBe(true);

    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              encodeCodemodeDispatchRequest({
                version: 1,
                operationId,
                catalogDigest: environment.catalog.digest,
              }),
              { timeoutMs: 1_000 },
            )
          ).data,
        ).status,
      ).toBe("terminal");
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "outcome_unknown",
        errorCode: "worker_lost_during_execution",
      });
      const toolEvents = await waitForToolEventCount(scope, 2);
      expect(toolEvents.map((event) => event.type)).toEqual([
        "agent.toolCall.created",
        "agent.toolCall.output",
      ]);
      expect(toolEvents[1]?.payload).toMatchObject({
        id: operationId,
        error: true,
        output: {
          isError: true,
          _meta: {
            codemodeState: "outcome_unknown",
            errorCode: "worker_lost_during_execution",
          },
        },
      });
    } finally {
      await dispatcher.close();
    }
  });

  test("fails invalid arguments before crossing the execution boundary", async () => {
    if (!available) return;
    let executions = 0;
    const { scope, environment } = await fixture(
      async () => {
        executions += 1;
        return "unreachable";
      },
      {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
        additionalProperties: false,
      },
    );
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: 42 },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              encodeCodemodeDispatchRequest({
                version: 1,
                operationId,
                catalogDigest: environment.catalog.digest,
              }),
              { timeoutMs: 1_000 },
            )
          ).data,
        ).status,
      ).toBe("accepted");
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "failed",
        errorCode: "invalid_tool_arguments",
        executionStartedAt: null,
      });
      expect(executions).toBe(0);
      const toolEvents = await waitForToolEventCount(scope, 2);
      expect(toolEvents.map((event) => event.type)).toEqual([
        "agent.toolCall.created",
        "agent.toolCall.output",
      ]);
    } finally {
      await dispatcher.close();
    }
  });

  test("a secret reference failure settles as failed with the ready ask card (GW-3)", async () => {
    if (!available) return;
    let executions = 0;
    const failures = [
      { raw: "{{secret:Stripe/api_key}}", code: "not_found" as const, message: "missing" },
    ];
    const { scope, environment } = await fixture(
      async () => {
        executions += 1;
        return "unreachable";
      },
      { type: "object" },
      undefined,
      () => {
        throw new SecretReferenceError(
          failures,
          buildMissingSecretAskCard(failures, { hasActingHuman: true }),
        );
      },
    );
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "{{secret:Stripe/api_key}}" },
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 1_000 },
      );
      const operation = await waitForTerminal(scope, operationId);
      expect(operation).toMatchObject({
        state: "failed",
        errorCode: "secret_reference_error",
        arguments: { query: "{{secret:Stripe/api_key}}" },
      });
      const output = JSON.parse(operation!.errorMessage!) as {
        askCard: { questions: Array<{ kind: string }> };
      };
      expect(output.askCard.questions[0]?.kind).toBe("secret");
      expect(executions).toBe(0);
    } finally {
      await dispatcher.close();
    }
  });

  test("an account value to choose settles as not executed with the choices", async () => {
    if (!available) return;
    const { scope, environment } = await fixture(async () => {
      throw new McpAccountParameterChoiceError("siteId", [
        { value: "site-1", label: "Alpha" },
        { value: "site-2", label: "Beta" },
      ]);
    });
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      await bus.request(
        codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
        encodeCodemodeDispatchRequest({
          version: 1,
          operationId,
          catalogDigest: environment.catalog.digest,
        }),
        { timeoutMs: 1_000 },
      );
      const operation = await waitForTerminal(scope, operationId);
      expect(operation).toMatchObject({
        state: "failed",
        errorCode: "connector_action_not_executed",
      });
      expect(operation!.errorMessage).toContain("siteId");
      expect(operation!.errorMessage).toContain(`"Beta" (site-2)`);
    } finally {
      await dispatcher.close();
    }
  });

  test("fails connector approval during prepare before marking execution started", async () => {
    if (!available) return;
    let executions = 0;
    const { scope, environment } = await fixture(
      async () => {
        executions += 1;
        return "unreachable";
      },
      { type: "object" },
      {
        prepare: async () => {
          throw new AttemptToolApprovalRequiredError();
        },
      },
    );
    const operationId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: "sandbox:test" },
      },
    });
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(client.db, bus, environment, scope);
    dispatcher.start();
    try {
      expect(
        decodeCodemodeDispatchAck(
          (
            await bus.request(
              codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
              encodeCodemodeDispatchRequest({
                version: 1,
                operationId,
                catalogDigest: environment.catalog.digest,
              }),
              { timeoutMs: 1_000 },
            )
          ).data,
        ).status,
      ).toBe("accepted");
      expect(await waitForTerminal(scope, operationId)).toMatchObject({
        state: "failed",
        errorCode: "approval_required",
        executionStartedAt: null,
      });
      expect(executions).toBe(0);
    } finally {
      await dispatcher.close();
    }
  });

  test("bounds concurrent execution without claiming work it cannot start", async () => {
    if (!available) return;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const { scope, environment } = await fixture(async () => {
      calls += 1;
      if (calls === 1) await firstBlocked;
      return `result-${calls}`;
    });
    const operationIds = [crypto.randomUUID(), crypto.randomUUID()];
    for (const operationId of operationIds) {
      await submitCodemodeOperation(client.db, {
        ...scope,
        call: {
          operationId,
          catalogDigest: environment.catalog.digest,
          identity: { serverId: "docs", toolName: "search" },
          arguments: {},
          caller: { kind: "codemode", subjectId: "sandbox:test" },
        },
      });
    }
    const bus = new MemoryEventBus();
    const dispatcher = new CodemodeAttemptDispatcher(
      client.db,
      bus,
      environment,
      scope,
      undefined,
      1,
    );
    dispatcher.start();
    const request = async (operationId: string) =>
      decodeCodemodeDispatchAck(
        (
          await bus.request(
            codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
            encodeCodemodeDispatchRequest({
              version: 1,
              operationId,
              catalogDigest: environment.catalog.digest,
            }),
            { timeoutMs: 1_000 },
          )
        ).data,
      ).status;
    try {
      expect(await request(operationIds[0]!)).toBe("accepted");
      expect(await request(operationIds[1]!)).toBe("unavailable");
      expect(
        await getCodemodeOperation(client.db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          attemptId: scope.attemptId,
          operationId: operationIds[1]!,
        }),
      ).toMatchObject({ state: "queued", claimedAt: null, executionStartedAt: null });
      releaseFirst();
      await waitForTerminal(scope, operationIds[0]!);
      let secondStatus = await request(operationIds[1]!);
      const acceptanceDeadline = Date.now() + 2_000;
      while (secondStatus === "unavailable" && Date.now() < acceptanceDeadline) {
        await Bun.sleep(10);
        secondStatus = await request(operationIds[1]!);
      }
      expect(secondStatus).toBe("accepted");
      expect(await waitForTerminal(scope, operationIds[1]!)).toMatchObject({
        state: "completed",
      });
      expect(calls).toBe(2);
    } finally {
      releaseFirst();
      await dispatcher.close();
    }
  });
});

test("one hundred pending reviews release all execution slots and retain exact bounded facts", async () => {
  if (!available) throw new Error("PostgreSQL required");
  let effects = 0;
  let identity: Parameters<typeof prepareConnectorActionApproval>[1];
  const { scope, environment, turn } = await fixture(
    async () => {
      effects++;
      return "unused";
    },
    { type: "object" },
    {
      prepare: async ({ call }) => {
        const prepared = await prepareConnectorActionApproval(client.db, identity, {
          approvalId: call.operationId,
          connectionId: "session-mcp:docs:synthetic",
          serverId: "docs",
          toolName: "search",
          arguments: call.arguments,
          approvalMode: "session_mcp",
        });
        if (!prepared.managed || !prepared.requestId) throw new Error("Exact request required");
        return {
          waitingForApproval: {
            requestId: prepared.requestId,
            actionFingerprint: prepared.actionFingerprint,
          },
        };
      },
    },
  );
  identity = { ...scope, initiator: turn.initiator };
  const bus = new MemoryEventBus(),
    gate = new InputWaitYield();
  const dispatcher = new CodemodeAttemptDispatcher(
    client.db,
    bus,
    environment,
    scope,
    undefined,
    2,
    {},
    undefined,
    undefined,
    gate,
  );
  dispatcher.start();
  const ids = Array.from({ length: 100 }, () => crypto.randomUUID());
  try {
    await Promise.all(
      ids.map((operationId) =>
        submitCodemodeOperation(client.db, {
          ...scope,
          durableApproval: true,
          call: {
            operationId,
            catalogDigest: environment.catalog.digest,
            identity: { serverId: "docs", toolName: "search" },
            arguments: {
              messageIds: Array.from({ length: 600 }, (_, index) => `synthetic-${index}`),
            },
            caller: { kind: "codemode", subjectId: `sandbox:${scope.attemptId}` },
          },
        }),
      ),
    );
    // Every operation is submitted while the first reviews remain pending. Two
    // physical slots must serve all one hundred; no human decision is supplied.
    for (const operationId of ids) {
      const deadline = Date.now() + 10_000;
      while (true) {
        await bus.request(
          codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
          encodeCodemodeDispatchRequest({
            version: 1,
            operationId,
            catalogDigest: environment.catalog.digest,
          }),
          { timeoutMs: 5000 },
        );
        const operation = await getCodemodeOperation(client.db, { ...scope, operationId });
        if (operation?.state === "waiting_for_approval") {
          expect(operation).toMatchObject({ executionStartedAt: null, claimedAt: null });
          break;
        }
        if (Date.now() > deadline) throw new Error("Waiting reviews retained execution capacity");
        await Bun.sleep(10);
      }
    }
    expect(effects).toBe(0);
    expect(gate.requested).toBe(true);
  } finally {
    await dispatcher.close();
  }
}, 180_000);

test("waiting releases the claim and approved continuation executes stored arguments exactly once", async () => {
  if (!available) throw new Error("PostgreSQL required");
  let effects = 0;
  let identity: Parameters<typeof prepareConnectorActionApproval>[1];
  const lifecycle: NonNullable<AttemptToolDefinition["lifecycle"]> = {
    prepare: async ({ call }) => {
      const invocation = {
        approvalId: call.operationId,
        connectionId: "session-mcp:docs:synthetic",
        serverId: "docs",
        toolName: "search",
        arguments: call.arguments,
        approvalMode: "session_mcp" as const,
      };
      const prepared = await prepareConnectorActionApproval(client.db, identity, invocation);
      if (!prepared.managed || !prepared.requestId) throw new Error("Exact request required");
      if (prepared.approvalStatus !== "approved")
        return {
          waitingForApproval: {
            requestId: prepared.requestId,
            actionFingerprint: prepared.actionFingerprint,
          },
        };
      return {
        begin: async () => {
          const admitted = await beginConnectorActionExecution(client.db, identity, invocation);
          if (!admitted.allowed) throw new Error("Not admitted");
        },
        complete: async () => {
          await completeConnectorActionExecution(client.db, {
            accountId: identity.accountId,
            workspaceId: identity.workspaceId,
            requestId: prepared.requestId!,
            attemptId: identity.attemptId,
            outcome: "completed",
          });
        },
      };
    },
  };
  const { scope, environment, turn } = await fixture(
    async () => {
      effects++;
      return "Synthetic effect";
    },
    { type: "object" },
    lifecycle,
  );
  identity = { ...scope, initiator: turn.initiator };
  const bus = new MemoryEventBus(),
    gate = new InputWaitYield();
  const dispatcher = new CodemodeAttemptDispatcher(
    client.db,
    bus,
    environment,
    scope,
    undefined,
    1,
    {},
    undefined,
    undefined,
    gate,
  );
  dispatcher.start();
  const operationId = crypto.randomUUID();
  await submitCodemodeOperation(client.db, {
    ...scope,
    durableApproval: true,
    call: {
      operationId,
      catalogDigest: environment.catalog.digest,
      identity: { serverId: "docs", toolName: "search" },
      arguments: { ids: ["synthetic-id"] },
      caller: { kind: "codemode", subjectId: `sandbox:${scope.attemptId}` },
    },
  });
  await bus.request(
    codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
    encodeCodemodeDispatchRequest({
      version: 1,
      operationId,
      catalogDigest: environment.catalog.digest,
    }),
    { timeoutMs: 5000 },
  );
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (
      (await getCodemodeOperation(client.db, { ...scope, operationId }))?.state ===
      "waiting_for_approval"
    )
      break;
    await Bun.sleep(10);
  }
  expect(await getCodemodeOperation(client.db, { ...scope, operationId })).toMatchObject({
    state: "waiting_for_approval",
    executionStartedAt: null,
    claimedAt: null,
  });
  expect(effects).toBe(0);
  expect(gate.requested).toBe(true);
  await dispatcher.close();
  // The SDK exec call has returned the durable waiting handle. There is no
  // interrupted SDK call, and canonical history omits output-only statuses.
  const pausedState = new RunState(
    new RunContext(),
    [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready" }] },
      { type: "function_call", callId: "call_exec", name: "exec_command", arguments: "{}" },
      {
        type: "function_call_result",
        callId: "call_exec",
        name: "exec_command",
        output: {
          type: "text",
          text: JSON.stringify({ operationId, state: "waiting_for_approval" }),
        },
      },
    ] as never,
    new Agent({ name: "Test agent" }),
    null,
  );
  const suffix = extractOpenSuffixFromRunState(pausedState);
  expect(suffix).toEqual([]);
  assertOpenSuffixResumable(suffix, []);
  await saveRunState(client.db, {
    ...scope,
    expectedExecutionGeneration: scope.executionGeneration,
    expectedAttemptId: scope.attemptId,
    serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB,
    pendingApprovals: [{ id: operationId, source: "codemode" }],
  });
  await applySessionTurnSettlement(client.db, scope.workspaceId, {
    sessionId: scope.sessionId,
    turnId: scope.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: scope.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: scope.turnId,
    events: [],
  });
  const decision = await acceptSessionApprovalDecision(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    subjectId: "human:fixture",
    payload: { approvalId: operationId, decision: "approve" },
    clientEventId: crypto.randomUUID(),
  });
  if (decision.action !== "accepted") throw new Error("Decision not accepted");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: scope.sessionId,
    workflowId: `session-${scope.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "approval", triggerEventId: decision.event.id },
  });
  if (claimed.action !== "claimed") throw new Error("Resume not claimed");
  const current = { ...scope, attemptId, executionGeneration: claimed.turn.executionGeneration };
  identity = { ...current, initiator: claimed.turn.initiator };
  const resumedEnvironment = createAttemptToolEnvironment({
    scope: current,
    generation: 1,
    definitions: [
      {
        identity: { serverId: "docs", toolName: "search" },
        modelName: "docs__search",
        inputSchema: { type: "object" },
        source: "docs",
        approval: "none",
        lifecycle,
        execute: (args) => {
          expect(args).toEqual({ ids: ["synthetic-id"] });
          effects++;
          return { content: [{ type: "text", text: "Synthetic effect" }] };
        },
      },
    ],
  });
  await persistAttemptToolCatalog(client.db, resumedEnvironment.catalog);
  const resumed = new CodemodeAttemptDispatcher(
    client.db,
    bus,
    resumedEnvironment,
    current,
    undefined,
    1,
    {},
    undefined,
    undefined,
    new InputWaitYield(),
  );
  resumed.start();
  try {
    expect(await resumed.resumeApproved(`sandbox:${attemptId}`)).toMatchObject([
      { operationId, state: "completed", attemptId: scope.attemptId },
    ]);
    await resumed.resumeApproved(`sandbox:${attemptId}`);
    expect(effects).toBe(1);
    const events = await listSessionEvents(client.db, scope.workspaceId, scope.sessionId, 0, 100);
    expect(events.filter((event) => event.type === "agent.toolCall.created")).toHaveLength(1);
    expect(events.filter((event) => event.type === "agent.toolCall.output")).toHaveLength(1);
  } finally {
    await resumed.close();
  }
});

test("a durable-capable call arriving mid model request still executes an allowed tool", async () => {
  if (!available) throw new Error("PostgreSQL required");
  let effects = 0;
  const seenMeta: unknown[] = [];
  const { scope, environment } = await fixture(
    async () => {
      effects++;
      return "Synthetic allowed effect";
    },
    { type: "object" },
    {
      prepare: async ({ context }) => {
        seenMeta.push(context.transportMeta?.durableApproval ?? null);
        return {};
      },
    },
  );
  const bus = new MemoryEventBus(),
    gate = new InputWaitYield();
  // A model request is in flight: the wait gate is sealed for this stream.
  const stream = gate.beginStream();
  await stream.modelDispatchFilter({ modelData: {} } as never);
  expect(() => gate.beginWait()).toThrow("sealed");
  const dispatcher = new CodemodeAttemptDispatcher(
    client.db,
    bus,
    environment,
    scope,
    undefined,
    1,
    {},
    undefined,
    undefined,
    gate,
  );
  dispatcher.start();
  const operationId = crypto.randomUUID();
  try {
    await submitCodemodeOperation(client.db, {
      ...scope,
      durableApproval: true,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: `sandbox:${scope.attemptId}` },
      },
    });
    await bus.request(
      codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
      encodeCodemodeDispatchRequest({
        version: 1,
        operationId,
        catalogDigest: environment.catalog.digest,
      }),
      { timeoutMs: 5000 },
    );
    const deadline = Date.now() + 5000;
    let operation = await getCodemodeOperation(client.db, { ...scope, operationId });
    while (operation?.state !== "completed" && Date.now() < deadline) {
      await Bun.sleep(10);
      operation = await getCodemodeOperation(client.db, { ...scope, operationId });
    }
    expect(operation).toMatchObject({ state: "completed" });
    expect(effects).toBe(1);
    // Prepared like a non-waiting client: no durable wait could be accepted.
    expect(seenMeta).toEqual([null]);
    expect(gate.requested).toBe(false);
  } finally {
    await dispatcher.close();
  }
}, 60_000);

test("an unattended session refuses a call that needs approval instead of waiting", async () => {
  if (!available) throw new Error("PostgreSQL required");
  let effects = 0;
  const seenMeta: unknown[] = [];
  const { scope, environment } = await fixture(
    async () => {
      effects++;
      return "unreachable";
    },
    { type: "object" },
    {
      prepare: async ({ context }) => {
        seenMeta.push(context.transportMeta?.durableApproval ?? null);
        throw new AttemptToolApprovalRequiredError();
      },
    },
  );
  const bus = new MemoryEventBus(),
    gate = new InputWaitYield();
  const dispatcher = new CodemodeAttemptDispatcher(
    client.db,
    bus,
    environment,
    scope,
    undefined,
    1,
    {},
    undefined,
    undefined,
    gate,
    true,
  );
  dispatcher.start();
  const operationId = crypto.randomUUID();
  try {
    await submitCodemodeOperation(client.db, {
      ...scope,
      durableApproval: true,
      call: {
        operationId,
        catalogDigest: environment.catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: {},
        caller: { kind: "codemode", subjectId: `sandbox:${scope.attemptId}` },
      },
    });
    await bus.request(
      codemodeDispatchSubject(scope.workspaceId, scope.attemptId),
      encodeCodemodeDispatchRequest({
        version: 1,
        operationId,
        catalogDigest: environment.catalog.digest,
      }),
      { timeoutMs: 5000 },
    );
    expect(await waitForTerminal(scope, operationId)).toMatchObject({
      state: "failed",
      errorCode: "approval_required",
      errorMessage: UNATTENDED_APPROVAL_REFUSAL_TEXT,
      executionStartedAt: null,
    });
    expect(effects).toBe(0);
    // Prepared like a non-waiting client, and no durable wait was opened.
    expect(seenMeta).toEqual([null]);
    expect(gate.requested).toBe(false);
  } finally {
    await dispatcher.close();
  }
}, 60_000);
