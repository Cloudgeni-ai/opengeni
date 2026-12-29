import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  appendSessionEvents,
  countActiveSessionHistoryItems,
  createSession,
  isSessionCompactionRequested,
  requestSessionCompaction,
  type withWorkspaceRls,
} from "@opengeni/db";
import { enqueueSessionTurnForTest } from "@opengeni/db/session-turn-fixtures";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import type { MemoryEventBus } from "@opengeni/testing/fakes";
import { createTurnActivities } from "../../../apps/worker/src/activities";
import { MIB, SYNTHETIC_SCENARIOS } from "./constants";
import {
  createDensityModel,
  expectedCompactionCallsForDensity,
  shouldForceCompactionForTurn,
} from "./scenarios";
import { runHistorySeedSubprocess } from "./seed";
import { sampleMemory, settleAndCollect, summarizeMemory } from "./statistics";
import { withDeadline, withTimeout } from "./timeouts";
import type { DensityProfileConfig, WaveMeasurement } from "./types";

export async function runWave(input: {
  config: DensityProfileConfig;
  density: number;
  wave: number;
  runId: string;
  accountId: string;
  workspaceId: string;
  db: Parameters<typeof withWorkspaceRls>[0];
  bus: MemoryEventBus;
  settings: Settings;
  initiator: { kind: "service"; subjectId: string; label: string };
}): Promise<WaveMeasurement> {
  const { config, density, wave, runId, accountId, workspaceId, db, bus, settings, initiator } =
    input;
  const model = createDensityModel(density, config);
  const activities = createTurnActivities({
    settings,
    db,
    bus,
    runtime: createProductionAgentRuntime({ model }),
    summarizeContextForCompaction: model.summarizeForCompaction,
    objectStorage: null,
  });
  const turnInputs = [];
  const createdSessions: Array<{
    id: string;
    initialMessage: string;
    index: number;
    workflowId: string;
  }> = [];
  const forcedCompactionSessions: Array<{
    sessionId: string;
    activeHistoryItemsBefore: number;
  }> = [];
  let allRuns: Promise<PromiseSettledResult<unknown>[]> | null = null;
  let allRunsSettled = false;
  const deadlineAt = Date.now() + config.timeoutMs;
  const phase = <T>(work: Promise<T>, label: string) =>
    withDeadline(work, deadlineAt, `Timed out during ${label} for density ${density} wave ${wave}`);

  try {
    for (let index = 0; index < density; index += 1) {
      const session = await phase(
        createSession(db, {
          accountId,
          workspaceId,
          initialMessage: `density profile ${density}/${wave}/${index}`,
          resources: [],
          tools: [],
          metadata: {
            densityProfileRunId: runId,
            density,
            wave,
            turnIndex: index,
            syntheticScenarios: SYNTHETIC_SCENARIOS,
          },
          createdBy: initiator,
          model: "scripted-density-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        }),
        "session creation",
      );
      createdSessions.push({
        id: session.id,
        initialMessage: session.initialMessage,
        index,
        workflowId: `density-profile-${runId}-${density}-${wave}-${index}`,
      });
    }

    await runHistorySeedSubprocess(
      {
        schemaVersion: 1,
        accountId,
        workspaceId,
        activeHistoryBytes: config.activeHistoryBytes,
        inactiveHistoryBytes: config.inactiveHistoryBytes,
        compactionTailBytes: config.compactionTailBytes,
        historyRowPayloadBytes: config.historyRowPayloadBytes,
        sessions: createdSessions.map((session) => ({
          sessionId: session.id,
          sessionIndex: session.index,
        })),
      },
      deadlineAt,
      density,
      wave,
    );

    for (const session of createdSessions) {
      const [trigger] = await phase(
        appendSessionEvents(db, workspaceId, session.id, [
          { type: "user.message", payload: { text: session.initialMessage } },
        ]),
        "trigger creation",
      );
      if (!trigger) throw new Error(`Failed to append trigger for density session ${session.id}`);
      await phase(
        enqueueSessionTurnForTest(db, {
          accountId,
          workspaceId,
          sessionId: session.id,
          triggerEventId: trigger.id,
          temporalWorkflowId: session.workflowId,
          source: "user",
          prompt: session.initialMessage,
          resources: [],
          tools: [],
          model: "scripted-density-model",
          reasoningEffort: "low",
          sandboxBackend: "none",
          metadata: {
            densityProfileRunId: runId,
            density,
            wave,
            turnIndex: session.index,
          },
          placement: "tail",
          initiator,
        }),
        "turn enqueue",
      );
      if (shouldForceCompactionForTurn(session.index)) {
        const activeHistoryItemsBefore = await phase(
          countActiveSessionHistoryItems(db, workspaceId, session.id),
          "seeded active-history count",
        );
        await phase(
          requestSessionCompaction(db, workspaceId, session.id),
          "forced compaction request",
        );
        forcedCompactionSessions.push({
          sessionId: session.id,
          activeHistoryItemsBefore,
        });
      }
      turnInputs.push({
        accountId,
        workspaceId,
        sessionId: session.id,
        workflowId: session.workflowId,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" } as const,
      });
    }

    await settleAndCollect(config.settleDelayMs, deadlineAt);
    const baselineSamples = await sampleMemory(
      config.baselineSamples,
      250,
      deadlineAt,
      "baseline sampling",
    );
    const baseline = summarizeMemory(baselineSamples);
    const runs = turnInputs.map((turnInput) => activities.runAgentTurn(turnInput));
    allRuns = Promise.allSettled(runs).then((results) => {
      allRunsSettled = true;
      return results;
    });
    await phase(
      Promise.race([
        model.allStarted,
        allRuns.then((results) => {
          const failure = densityActivityFailureBeforeGate(results);
          if (failure) throw failure;
          throw new Error("Density turns settled before reaching the model gate");
        }),
      ]),
      "model gate arrival",
    );

    const plateauSampleCount = Math.max(
      2,
      Math.ceil((config.plateauSeconds * 1_000) / config.plateauSampleIntervalMs) + 1,
    );
    const plateauSamples = await sampleMemory(
      plateauSampleCount,
      config.plateauSampleIntervalMs,
      deadlineAt,
      "plateau sampling",
    );
    model.release();
    const results = await phase(allRuns, "activity settlement");
    const failures = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [{ index, error: errorMessage(result.reason) }]
        : result.value &&
            typeof result.value === "object" &&
            "status" in result.value &&
            result.value.status !== "idle"
          ? [
              {
                index,
                error: `unexpected activity status ${String(result.value.status)}`,
              },
            ]
          : [],
    );
    if (failures.length > 0) {
      throw new Error(`Density activity failures: ${JSON.stringify(failures)}`);
    }

    const compactionChecks = await phase(
      Promise.all(
        forcedCompactionSessions.map(async ({ sessionId, activeHistoryItemsBefore }) => {
          const [activeHistoryItemsAfter, requestStillPending] = await Promise.all([
            countActiveSessionHistoryItems(db, workspaceId, sessionId),
            isSessionCompactionRequested(db, workspaceId, sessionId),
          ]);
          if (requestStillPending) {
            throw new Error(`Forced compaction request was not consumed for session ${sessionId}`);
          }
          if (activeHistoryItemsAfter >= activeHistoryItemsBefore) {
            throw new Error(
              `Forced compaction did not shrink active history for session ${sessionId}: ` +
                `${activeHistoryItemsBefore} -> ${activeHistoryItemsAfter}`,
            );
          }
          return {
            sessionId,
            activeHistoryItemsBefore,
            activeHistoryItemsAfter,
          };
        }),
      ),
      "forced compaction verification",
    );
    const expectedCompactionCalls = expectedCompactionCallsForDensity(density);
    if (
      model.compactionCalls !== expectedCompactionCalls ||
      compactionChecks.length !== expectedCompactionCalls
    ) {
      throw new Error(
        `Density ${density} wave ${wave} expected ${expectedCompactionCalls} verified ` +
          `compactions, got ${model.compactionCalls} calls and ${compactionChecks.length} shrinks`,
      );
    }

    model.clearRequests();
    bus.published.length = 0;
    await settleAndCollect(config.settleDelayMs, deadlineAt);
    const settledSamples = await sampleMemory(
      config.settledSamples,
      250,
      deadlineAt,
      "settled sampling",
    );
    const plateau = summarizeMemory(plateauSamples);
    const settled = summarizeMemory(settledSamples);
    const incrementalValues = plateauSamples.map(
      (sample) => Math.max(0, sample.rss / MIB - baseline.rssMiBMedian) / density,
    );
    const retainedValue = settled.rssMiBMedian - baseline.rssMiBMedian;
    const plateauToSettledValues = plateauSamples.map(
      (sample) => sample.rss / MIB - settled.rssMiBMedian,
    );
    return {
      wave,
      compactionCalls: model.compactionCalls,
      verifiedCompactionHistoryShrinks: compactionChecks.length,
      baseline,
      plateau,
      settled,
      incrementalValues,
      retainedValues: [retainedValue / density],
      plateauToSettledValues,
      rawMemory: {
        baseline: baselineSamples,
        plateau: plateauSamples,
        settled: settledSamples,
      },
    };
  } finally {
    model.release();
    if (allRuns && !allRunsSettled) {
      // Never extend the wave timeout while draining a post-gate activity. The
      // allSettled promise is intentionally left observed if a fault-injected
      // activity never resolves; workspace cleanup runs independently in main.
      await phase(allRuns, "fault cleanup settlement").catch(() => undefined);
    }
  }
}

export function densityActivityFailureBeforeGate(
  results: PromiseSettledResult<unknown>[],
): Error | null {
  const rejected = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (rejected) {
    return rejected.reason instanceof Error
      ? rejected.reason
      : new Error(`Density activity rejected before model gate: ${errorMessage(rejected.reason)}`);
  }
  const failed = results.find(
    (result) =>
      result.status === "fulfilled" &&
      typeof result.value === "object" &&
      result.value !== null &&
      "status" in result.value &&
      result.value.status !== "idle",
  );
  if (failed?.status === "fulfilled") {
    return new Error(`Density activity settled before model gate: ${JSON.stringify(failed.value)}`);
  }
  return null;
}

export async function cleanupDensityWorkspace(
  remove: () => Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("density workspace cleanup timeout must be a positive safe integer");
  }
  await withTimeout(
    Promise.resolve().then(remove),
    timeoutMs,
    `Timed out deleting density profile workspace after ${timeoutMs} ms`,
  );
}
