import { describe, expect, spyOn, test } from "bun:test";
import { RunRawModelStreamEvent } from "@openai/agents";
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

describe("usage under a route fallback", () => {
  async function servedUsage(served: "primary" | "fallback") {
    const settings = organizationSettings();
    const policy = turnPolicy(settings);
    const prepared = (await prepare(settings, { policy }))!;
    const resolvedModel = resolveTurnModel(settings, policy.productModelId);
    const route: ModelRoute = prepared.fallback.routes[served === "primary" ? 0 : 1]!;
    const stopped = new Error("end of scripted stream");
    const terminalCalls: Array<Parameters<typeof modelUsage.processModelResponseTerminalEvent>[0]> =
      [];
    const runStreamOptions: Array<Record<string, unknown>> = [];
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
      spyOn(db, "listTurnCodemodeApprovals").mockResolvedValue([]),
      spyOn(db, "listTurnGitHubGatewayApprovals").mockResolvedValue([]),
      spyOn(db, "sessionTurnHasFinalReplyNudge").mockResolvedValue(false),
      spyOn(modelUsage, "processModelResponseTerminalEvent").mockImplementation(async (input) => {
        terminalCalls.push(input);
        throw stopped;
      }),
    ];
    const metric = { record() {}, observe() {}, add() {}, inc() {}, set() {} };
    try {
      await runTurnStreamAttempt({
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
          runStream: async (...args: unknown[]) => {
            const options = args[3] as {
              onModelRoute?: (route: ModelRoute) => void;
            } & Record<string, unknown>;
            runStreamOptions.push(options);
            return {
              completed: Promise.resolve(),
              error: null,
              toStream: () => ({
                async *[Symbol.asyncIterator]() {
                  // The run's model sends the request on the route that serves it.
                  options.onModelRoute?.(route);
                  yield new RunRawModelStreamEvent({
                    type: "response_done",
                    response: {
                      id: "resp_served",
                      output: [],
                      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
                    },
                  } as never);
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
          publish: async () => undefined,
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
        finalizeTurnOpStreamOps: async () => undefined,
        compactionModeOptions: {},
        searchRecords: { form: "runtime" },
      } as unknown as Parameters<typeof runTurnStreamAttempt>[0]).catch(() => undefined);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    return { terminalCalls, runStreamOptions, prepared, settings };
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
