import { describe, expect, spyOn, test } from "bun:test";
import { RunRawModelStreamEvent } from "@openai/agents";
import { APIError } from "openai";
import * as db from "@opengeni/db";
import {
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENAI_MODEL_ID_PREFIX,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  resolveTurnExecutionPolicyV1,
  withOrganizationAzureOpenAICredential,
  withOrganizationDirectCredential,
  type Settings,
} from "@opengeni/config";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  resolveTurnModel,
  type ModelRoute,
  type ModelRouteExhaustionStore,
} from "@opengeni/runtime";
import * as runInput from "../src/activities/run-input";
import * as openSuffix from "../src/activities/open-suffix-resume";
import * as admission from "../src/activities/agent-turn/admission";
import * as modelUsage from "../src/activities/agent-turn/model-usage";
import {
  prepareTurnModelRouteFallback,
  resolvedModelForRoute,
  titlePolicyForRoute,
  type TurnModelRouteFallback,
} from "../src/activities/agent-turn/model-route-fallback";
import { runTurnStreamAttempt } from "../src/activities/agent-turn/stream-attempt";
import { noStoredWork } from "./fixtures/early-answers";
import { InitialModelWireDispatchClock } from "../src/activities/agent-turn/model-wire-dispatch";
import * as independentTitle from "../src/activities/independent-session-title";

const UPSTREAM = "gpt-6.1-sol";
const OPENAI_MODEL = `${ORGANIZATION_OPENAI_MODEL_ID_PREFIX}${UPSTREAM}`;
const AZURE_MODEL = `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}${UPSTREAM}`;
const ROUTE_ORDER = {
  [`${ORGANIZATION_OPENAI_PROVIDER_ID}/*`]: [`${ORGANIZATION_AZURE_OPENAI_PROVIDER_ID}/*`],
};

function organizationSettings(
  input: { azureDeployments?: string[]; env?: Record<string, string> } = {},
): Settings {
  return withOrganizationAzureOpenAICredential(
    withOrganizationDirectCredential(
      getSettings({
        OPENGENI_ENV: "test",
        OPENGENI_OPENAI_API_KEY: "sk-deployment",
        ...input.env,
      }),
      "openai",
      "sk-organization",
      { models: [{ upstreamModelId: UPSTREAM }] },
    ),
    "azure-organization-key",
    {
      endpoint: "https://example.openai.azure.com/openai/v1",
      models: (input.azureDeployments ?? [UPSTREAM]).map((upstreamModelId) => ({
        upstreamModelId,
      })),
    },
  );
}

function turnPolicy(settings: Settings, modelId = OPENAI_MODEL): TurnExecutionPolicyV1 {
  return resolveTurnExecutionPolicyV1(settings, {
    modelId,
    requestedModelId: null,
    modelSource: "session",
    reasoningEffort: settings.openaiReasoningEffort,
    reasoningSource: "deployment",
  });
}

const idleStore: ModelRouteExhaustionStore = {
  read: async () => [],
  markExhausted: async () => new Date(Date.now() + 300_000),
  claimProbe: async () => null,
  markRecovered: async () => undefined,
};

async function prepare(
  settings: Settings,
  options: {
    policy?: TurnExecutionPolicyV1;
    order?: Record<string, string[]>;
    workspaceModelPolicy?: Parameters<
      typeof prepareTurnModelRouteFallback
    >[0]["workspaceModelPolicy"];
    turnSettings?: Settings;
  } = {},
): Promise<TurnModelRouteFallback | null> {
  const policy = options.policy ?? turnPolicy(settings);
  return await prepareTurnModelRouteFallback({
    db: {} as db.Database,
    runtime: { resolveTurnModel },
    settings: options.turnSettings ?? settings,
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    policy,
    resolvedModel: resolveTurnModel(settings, policy.productModelId),
    workspaceModelPolicy: options.workspaceModelPolicy ?? null,
    readFallbackOrder: async () => options.order ?? ROUTE_ORDER,
    store: idleStore,
  });
}

describe("a turn's route fallback", () => {
  test("an organization OpenAI route falls back to the same model on organization Azure OpenAI", async () => {
    const settings = organizationSettings();
    const policy = turnPolicy(settings);
    const before = structuredClone(policy);
    const prepared = await prepare(settings, { policy });
    expect(prepared?.fallback.routes).toEqual([
      {
        providerId: ORGANIZATION_OPENAI_PROVIDER_ID,
        productModelId: OPENAI_MODEL,
        upstreamModelId: UPSTREAM,
      },
      {
        providerId: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
        productModelId: AZURE_MODEL,
        upstreamModelId: UPSTREAM,
      },
    ]);
    expect(
      resolvedModelForRoute(prepared!, prepared!.fallback.routes[1]!).provider.baseUrl,
    ).toContain("example.openai.azure.com");
    // The session's chosen model and the accepted policy never change.
    expect(policy).toEqual(before);
    expect(prepared!.fallback.primary.productModelId).toBe(OPENAI_MODEL);
  });

  test("without a route entry the turn keeps today's behavior", async () => {
    const settings = organizationSettings();
    expect(await prepare(settings, { order: {} })).toBeNull();
    // A model entry is subscription failover, never a route fallback.
    expect(await prepare(settings, { order: { [OPENAI_MODEL]: [AZURE_MODEL] } })).toBeNull();
    // An explicit empty route entry (a workspace turning it off) is none.
    expect(
      await prepare(settings, { order: { [`${ORGANIZATION_OPENAI_PROVIDER_ID}/*`]: [] } }),
    ).toBeNull();
  });

  test("a fallback route without the same upstream model is not used", async () => {
    const settings = organizationSettings({ azureDeployments: ["some-other-deployment"] });
    expect(await prepare(settings)).toBeNull();
  });

  test("the workspace model policy can forbid the fallback route", async () => {
    const settings = organizationSettings();
    expect(
      await prepare(settings, {
        workspaceModelPolicy: {
          allowedProviders: [ORGANIZATION_OPENAI_PROVIDER_ID],
          allowedModels: null,
        },
      }),
    ).toBeNull();
    expect(
      await prepare(settings, {
        workspaceModelPolicy: { allowedProviders: null, allowedModels: [OPENAI_MODEL] },
      }),
    ).toBeNull();
    expect(
      await prepare(settings, {
        workspaceModelPolicy: {
          allowedProviders: null,
          allowedModels: [OPENAI_MODEL, AZURE_MODEL],
        },
      }),
    ).not.toBeNull();
  });

  test("EU-only inference refuses a fallback route outside the EU", async () => {
    const settings = organizationSettings();
    expect(
      await prepare(settings, {
        turnSettings: { ...settings, requiredModelGeography: "eu" },
      }),
    ).toBeNull();
  });

  test("a turn bound to a setup key's own credential has no route fallback", async () => {
    const settings = organizationSettings();
    expect(
      await prepare(settings, {
        policy: { ...turnPolicy(settings), credentialRestriction: "developer_setup" },
      }),
    ).toBeNull();
  });

  test("only an organization API-key route falls back", async () => {
    const settings = organizationSettings();
    const builtin = turnPolicy(settings, settings.openaiModel);
    expect(
      await prepare(settings, {
        policy: builtin,
        order: { [`${builtin.providerId}/*`]: [`${ORGANIZATION_AZURE_OPENAI_PROVIDER_ID}/*`] },
      }),
    ).toBeNull();
  });

  test("a runtime model that declares no credential source or billing has no route fallback", async () => {
    const settings = organizationSettings();
    const policy = turnPolicy(settings);
    const resolved = resolveTurnModel(settings, policy.productModelId)!;
    const { credentialSource: _credential, billing: _billing, ...configured } = resolved.configured;
    expect(
      await prepareTurnModelRouteFallback({
        db: {} as db.Database,
        runtime: { resolveTurnModel },
        settings,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        policy,
        resolvedModel: {
          ...resolved,
          configured: configured as typeof resolved.configured,
        },
        workspaceModelPolicy: null,
        readFallbackOrder: async () => ROUTE_ORDER,
        store: idleStore,
      }),
    ).toBeNull();
  });

  test("a title admitted on the fallback route runs under that route's own policy", async () => {
    const settings = organizationSettings();
    const policy = turnPolicy(settings);
    const prepared = (await prepare(settings, { policy }))!;
    expect(titlePolicyForRoute(settings, policy, prepared.fallback.primary)).toBe(policy);
    const routed = titlePolicyForRoute(settings, policy, prepared.fallback.routes[1]!);
    expect(routed).toMatchObject({
      productModelId: AZURE_MODEL,
      providerId: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
      upstreamModelId: UPSTREAM,
      reasoningEffort: policy.reasoningEffort,
      latencyMode: policy.latencyMode,
    });
  });
});

type RunStreamOptions = {
  onModelRoute?: (route: ModelRoute) => void;
  onModelTransportStarted?: () => Promise<void> | void;
  onModelTransportDispatched?: (clock: {
    dispatchedAtUnixMs: number;
    monotonicTimeMs: number;
  }) => void;
} & Record<string, unknown>;

type PublishedEvent = { type: string; payload: Record<string, unknown> };

/**
 * One worker attempt of a turn under a route fallback, with the run's model
 * stream scripted by `script` (which reports routes and transport starts the
 * way the run's model and transport do). The scripted stream ends with a
 * failure after its events; what was recorded until then is returned.
 */
async function runFallbackAttempt(input: {
  settings?: Settings;
  store?: ModelRouteExhaustionStore;
  script: (
    options: RunStreamOptions,
    published: readonly PublishedEvent[],
  ) => AsyncGenerator<unknown>;
  title?: boolean;
}) {
  const settings = input.settings ?? organizationSettings();
  const policy = turnPolicy(settings);
  const prepared = (await prepareTurnModelRouteFallback({
    db: {} as db.Database,
    runtime: { resolveTurnModel },
    settings,
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    policy,
    resolvedModel: resolveTurnModel(settings, policy.productModelId),
    workspaceModelPolicy: null,
    readFallbackOrder: async () => ROUTE_ORDER,
    store: input.store ?? idleStore,
  }))!;
  const resolvedModel = resolveTurnModel(settings, policy.productModelId);
  const stopped = new Error("end of scripted stream");
  const terminalCalls: Array<Parameters<typeof modelUsage.processModelResponseTerminalEvent>[0]> =
    [];
  const runStreamOptions: RunStreamOptions[] = [];
  const published: PublishedEvent[] = [];
  const titleAdmissions: Array<
    Parameters<typeof independentTitle.admitIndependentSessionTitle>[0]
  > = [];
  let titleCountDuringResponse = 0;
  const checkpoint = [{ type: "message", role: "user", content: "hello" }];
  const spies = [
    spyOn(runInput, "turnInput").mockResolvedValue({
      input: { input: checkpoint },
      persistedHistoryCount: checkpoint.length,
      providerArtifactCandidates: { knownHistoryItemIds: [], historyItemIds: [] },
    } as unknown as Awaited<ReturnType<typeof runInput.turnInput>>),
    spyOn(openSuffix, "settleOpenSuffixResumeIfNeeded").mockResolvedValue({
      action: "continue",
    } as Awaited<ReturnType<typeof openSuffix.settleOpenSuffixResumeIfNeeded>>),
    spyOn(admission, "ensureRunAllowedBetweenModelCalls").mockResolvedValue(),
    spyOn(db, "nextSessionHistoryPosition").mockResolvedValue(2),
    spyOn(db, "getSandboxRecoveryDiscontinuity").mockResolvedValue(null),
    spyOn(modelUsage, "processModelResponseTerminalEvent").mockImplementation(async (call) => {
      terminalCalls.push(call);
      if (input.title) {
        // Let independent admission run while this response is still open.
        await Bun.sleep(0);
        titleCountDuringResponse = titleAdmissions.length;
      }
      throw stopped;
    }),
    spyOn(independentTitle, "admitIndependentSessionTitle").mockImplementation(async (call) => {
      titleAdmissions.push(call);
    }),
  ];
  const metric = { record() {}, observe() {}, add() {}, inc() {}, set() {} };
  const record = async (events: unknown) => {
    for (const event of events as PublishedEvent[]) published.push(event);
  };
  try {
    await runTurnStreamAttempt({
      storedWorkReads: noStoredWork(),
      input: {
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
      },
      settings,
      runSettings: settings,
      db: {} as db.Database,
      runtime: {
        resolveTurnModel,
        ...(input.title ? { generateSessionTitle: async () => null } : {}),
        runStream: async (...args: unknown[]) => {
          const options = args[3] as RunStreamOptions;
          runStreamOptions.push(options);
          return {
            completed: Promise.resolve(),
            error: null,
            toStream: () => ({
              async *[Symbol.asyncIterator]() {
                yield* input.script(options, published);
                throw stopped;
              },
            }),
          };
        },
      },
      observability: {
        metrics: { histogram: () => metric, counter: () => metric, gauge: () => metric },
        observeHistogram() {},
        incrementCounter() {},
        info() {},
        warn() {},
      },
      attempt: { turnId: crypto.randomUUID(), executionGeneration: 1 },
      turn: {
        id: crypto.randomUUID(),
        executionGeneration: 1,
        model: OPENAI_MODEL,
        resources: [],
      },
      turnExecutionPolicy: policy,
      resolvedModel,
      modelRouteFallback: prepared,
      trigger: { type: "user.message" },
      eventing: {
        modelRunSettings: settings,
        toolCancellationFenceRef: { current: null },
        firstModelRequestPreparationRecorded: true,
        firstModelRequestPreparationStartedAt: null,
        initialModelWireDispatch: new InitialModelWireDispatchClock(),
        publish: record,
        publishInBackground: (events: unknown) => void record(events),
      },
      historySink: {
        seedHistory() {},
        seedHistoryFootprint() {},
        historyFootprintCompactionSignal: () => null,
        reconcileConversationTruth: async () => undefined,
      },
      billingState: { isCodexTurn: false, isExternallyBilledTurn: true },
      providerTurn: {},
      sandboxState: {},
      leases: { codex: { lost: false }, xai: { lost: false } },
      media: {
        retainedScreenshotReceiptsByCallId: new Map(),
        retainedSessionImageCallIds: new Set(),
        retainedSessionImageKindsByCallId: new Map(),
      },
      videoGenerationAcceptancesByCallId: new Map(),
      generatedImageHistoryProjector: async (items: unknown) => items,
      claimedModelUsageSourceKeys: new Set(),
      runtimeCancellationSignal: new AbortController().signal,
      activityContext: null,
      workerPreparationStartedAt: performance.now(),
      groupBoxBackend: "none",
      agent: {},
      turnTools: [],
      throwIfWorkerShuttingDown() {},
      throwIfTurnCancelled() {},
      recordCompanyBrainContributionReceiptOnce() {},
      withProviderRequestContext: async (operation: () => Promise<unknown>) => operation(),
      checkpointBeforeProviderDispatch: async () => undefined,
      finalizeTurnOpStreamOps: async () => undefined,
      compactionModeOptions: {},
      searchRecords: { form: "runtime" },
      ...(input.title
        ? {
            generateSessionTitleInParallel: true,
            startSessionTitleWorkflow: async () => undefined,
            sessionTitlePrompt: "hello",
          }
        : {}),
    } as unknown as Parameters<typeof runTurnStreamAttempt>[0]).catch(() => undefined);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return {
    terminalCalls,
    runStreamOptions,
    published,
    titleAdmissions,
    titleCountDuringResponse,
    prepared,
    settings,
  };
}

/** The run's model sends the request on `route`, through the transport. */
async function sendOn(options: RunStreamOptions, route: ModelRoute) {
  options.onModelRoute?.(route);
  await options.onModelTransportStarted?.();
  options.onModelTransportDispatched?.({
    dispatchedAtUnixMs: Date.now(),
    monotonicTimeMs: performance.now(),
  });
}

const responseDone = () =>
  new RunRawModelStreamEvent({
    type: "response_done",
    response: {
      id: "resp_served",
      output: [],
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    },
  } as never);

describe("usage under a route fallback", () => {
  async function servedUsage(served: "primary" | "fallback") {
    return await runFallbackAttempt({
      script: async function* (options) {
        const { routes } = (options.modelRouteFallback as TurnModelRouteFallback["fallback"])!;
        // The run's model sends the request on the route that serves it.
        options.onModelRoute?.(routes[served === "primary" ? 0 : 1]!);
        yield responseDone();
      },
    });
  }

  test("a response the fallback route served is recorded and priced on that route", async () => {
    const { terminalCalls, runStreamOptions, prepared } = await servedUsage("fallback");
    // The run's model calls go through the turn's route fallback.
    expect(runStreamOptions[0]?.modelRouteFallback).toBe(prepared.fallback);
    expect(terminalCalls).toHaveLength(1);
    expect(terminalCalls[0]).toMatchObject({
      provider: ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
      providerApi: "responses",
      model: AZURE_MODEL,
    });
  });

  test("after switching back, a response is recorded on the chosen route again", async () => {
    const { terminalCalls } = await servedUsage("primary");
    expect(terminalCalls).toHaveLength(1);
    expect(terminalCalls[0]).toMatchObject({
      provider: ORGANIZATION_OPENAI_PROVIDER_ID,
      model: OPENAI_MODEL,
    });
  });
});

describe("model request events under a route fallback", () => {
  test("a request's start is published when it leaves, not with its first output", async () => {
    const started = (events: readonly PublishedEvent[]) =>
      events.filter(({ payload }) => payload.phase === "started").length;
    const seen: number[] = [];
    await runFallbackAttempt({
      script: async function* (options, published) {
        const { routes } = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
        await options.onModelTransportStarted?.();
        seen.push(started(published));
        await sendOn(options, routes[0]);
        seen.push(started(published));
        yield new RunRawModelStreamEvent({ type: "output_text_delta", delta: "Hi" } as never);
      },
    });
    expect(seen).toEqual([0, 2]);
  });

  test("each request event names the route the request was sent on, as its usage does", async () => {
    const { published } = await runFallbackAttempt({
      script: async function* (options) {
        const { routes } = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
        // The chosen route refuses for exhausted credits before any output;
        // the same request goes out again on the fallback route, which answers.
        await sendOn(options, routes[0]);
        await sendOn(options, routes[1]!);
        yield new RunRawModelStreamEvent({ type: "output_text_delta", delta: "Hi" } as never);
      },
    });
    const requests = published
      .filter((event) => event.type === "agent.model.request")
      .map((event) => [event.payload.phase, event.payload.provider]);
    expect(requests).toEqual([
      ["started", ORGANIZATION_OPENAI_PROVIDER_ID],
      ["started", ORGANIZATION_AZURE_OPENAI_PROVIDER_ID],
      ["first_byte", ORGANIZATION_AZURE_OPENAI_PROVIDER_ID],
      ["failed", ORGANIZATION_AZURE_OPENAI_PROVIDER_ID],
    ]);
  });

  test("without a fallback the events keep naming the chosen route", async () => {
    const { published } = await runFallbackAttempt({
      script: async function* (options) {
        const { routes } = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
        await sendOn(options, routes[0]);
        yield new RunRawModelStreamEvent({ type: "output_text_delta", delta: "Hi" } as never);
      },
    });
    expect(
      published
        .filter((event) => event.type === "agent.model.request")
        .map((event) => event.payload.provider),
    ).toEqual([
      ORGANIZATION_OPENAI_PROVIDER_ID,
      ORGANIZATION_OPENAI_PROVIDER_ID,
      ORGANIZATION_OPENAI_PROVIDER_ID,
    ]);
  });
});

describe("an independent title under a route fallback", () => {
  const titleSettings = () =>
    organizationSettings({
      env: { OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") },
    });

  /** The chosen route is recorded as exhausted and its cooldown has passed. */
  function probeDueStore() {
    const rows = new Map([[ORGANIZATION_OPENAI_PROVIDER_ID, new Date(Date.now() - 1_000)]]);
    const store: ModelRouteExhaustionStore = {
      read: async (routeIds) =>
        routeIds.flatMap((routeId) => {
          const probeAfter = rows.get(routeId);
          return probeAfter ? [{ routeId, probeAfter }] : [];
        }),
      markExhausted: async (routeId) => {
        const probeAfter = new Date(Date.now() + 300_000);
        rows.set(routeId, probeAfter);
        return probeAfter;
      },
      claimProbe: async () => null,
      markRecovered: async (routeId) => {
        rows.delete(routeId);
      },
    };
    return { store, rows };
  }

  test("a title admitted with the turn's probe of the chosen route follows its recovery", async () => {
    const { store, rows } = probeDueStore();
    const { titleAdmissions } = await runFallbackAttempt({
      settings: titleSettings(),
      store,
      title: true,
      script: async function* (options) {
        const fallback = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
        // The run's model streams through the turn's fallback, which probes
        // the chosen route first; the route answers.
        yield* fallback.stream(async function* (route) {
          await sendOn(options, route);
          await Bun.sleep(5);
          yield new RunRawModelStreamEvent({ type: "output_text_delta", delta: "Hi" } as never);
        });
      },
    });
    expect(rows.has(ORGANIZATION_OPENAI_PROVIDER_ID)).toBe(false);
    expect(titleAdmissions).toHaveLength(1);
    expect(titleAdmissions[0]!.route.resolvedModel?.provider.id).toBe(
      ORGANIZATION_OPENAI_PROVIDER_ID,
    );
    expect(titleAdmissions[0]!.policy.productModelId).toBe(OPENAI_MODEL);
  });

  test.each(["first request", "recovery probe"] as const)(
    "a refused %s admits one title on the route that answers",
    async (phase) => {
      const { store, rows } = probeDueStore();
      if (phase === "first request") rows.clear();
      // OpenAI's answer when the account's prepaid credits are used up.
      const refusal = APIError.generate(
        429,
        {
          error: {
            message: "You exceeded your current quota, please check your plan and billing details.",
            type: "insufficient_quota",
            code: "insufficient_quota",
          },
        },
        undefined,
        new Headers(),
      );
      const { titleAdmissions, titleCountDuringResponse } = await runFallbackAttempt({
        settings: titleSettings(),
        store,
        title: true,
        script: async function* (options) {
          const fallback = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
          const stream = fallback.stream(async function* (route) {
            await sendOn(options, route);
            yield { type: "response_started" };
            await Bun.sleep(0);
            if (route.providerId === ORGANIZATION_OPENAI_PROVIDER_ID) throw refusal;
            yield { type: "output_text_delta", delta: "Hi" };
          });
          for await (const event of stream) yield new RunRawModelStreamEvent(event as never);
        },
      });
      expect(titleCountDuringResponse).toBe(1);
      expect(titleAdmissions).toHaveLength(1);
      expect(titleAdmissions[0]!.route.resolvedModel?.provider.id).toBe(
        ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
      );
      expect(titleAdmissions[0]!.policy.productModelId).toBe(AZURE_MODEL);
    },
  );

  test("a turn that never dispatches still admits no title", async () => {
    const { titleAdmissions } = await runFallbackAttempt({
      settings: titleSettings(),
      title: true,
      script: async function* () {
        yield responseDone();
      },
    });
    expect(titleAdmissions).toHaveLength(0);
  });

  test("a dispatched turn ending without output does not strand its title", async () => {
    const { titleAdmissions } = await runFallbackAttempt({
      settings: titleSettings(),
      title: true,
      script: async function* (options) {
        const fallback = options.modelRouteFallback as TurnModelRouteFallback["fallback"];
        yield* fallback.stream(async function* (route) {
          await sendOn(options, route);
          yield { type: "response_started" };
          throw new Error("transport ended");
        });
      },
    });
    expect(titleAdmissions).toHaveLength(1);
    expect(titleAdmissions[0]!.policy.productModelId).toBe(OPENAI_MODEL);
  });
});
