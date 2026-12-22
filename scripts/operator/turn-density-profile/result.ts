import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_ACTIVE_HISTORY_BYTES,
  DEFAULT_COMPACTION_TAIL_BYTES,
  DEFAULT_DENSITIES,
  DEFAULT_DENSITY_WAVES,
  DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
  DEFAULT_INACTIVE_HISTORY_BYTES,
  FORCED_COMPACTION_RULE,
  MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
  MEASUREMENT_ISOLATION,
  PRODUCTION_ACTIVE_HISTORY_LIMITS,
  SYNTHETIC_SCENARIOS,
} from "./constants";
import { historyRowShape } from "./history";
import { syntheticAllocatedWorkBytesByScenario } from "./scenarios";
import { settledGrowth, summarizeNumbers } from "./statistics";
import type { DensityMeasurement, DensityProfileConfig } from "./types";

export function buildProfileResult(input: {
  config: DensityProfileConfig;
  runId: string;
  productionRevision: string;
  densityMeasurements: DensityMeasurement[];
  cleanup: {
    workspacesCreated: number;
    workspacesDeleted: number;
    sessionsCreated: number;
  };
}) {
  const { config, runId, productionRevision, densityMeasurements, cleanup } = input;
  const densityResults = densityMeasurements.map(({ density, waves }) => {
    const incrementalValues = waves.flatMap((wave) => wave.incrementalValues);
    const retainedValues = waves.flatMap((wave) => wave.retainedValues);
    const plateauToSettledValues = waves.flatMap((wave) => wave.plateauToSettledValues);
    const settledMedians = waves.map((wave) => wave.settled.rssMiBMedian);
    return {
      density,
      waves: waves.map((wave) => ({
        wave: wave.wave,
        compactionCalls: wave.compactionCalls,
        verifiedCompactionHistoryShrinks: wave.verifiedCompactionHistoryShrinks,
        memory: {
          baseline: wave.baseline,
          plateau: wave.plateau,
          settled: wave.settled,
        },
        incrementalRssMiBPerTurn: summarizeNumbers(wave.incrementalValues),
        leak: {
          retainedAfterSettlementMiBPerTurn: summarizeNumbers(wave.retainedValues),
          plateauToSettledMiB: summarizeNumbers(wave.plateauToSettledValues),
        },
        rawSamples: {
          memory: wave.rawMemory,
          incrementalRssMiBPerTurn: wave.incrementalValues,
          retainedAfterSettlementMiBPerTurn: wave.retainedValues,
          plateauToSettledMiB: wave.plateauToSettledValues,
        },
      })),
      statistics: {
        incrementalRssMiBPerTurn: summarizeNumbers(incrementalValues),
        leak: {
          retainedAfterSettlementMiBPerTurn: summarizeNumbers(retainedValues),
          plateauToSettledMiB: summarizeNumbers(plateauToSettledValues),
          settledGrowthMiB: settledGrowth(settledMedians),
        },
      },
      thresholds: thresholdResult(
        summarizeNumbers(incrementalValues).worst,
        config.targetMiBPerTurn,
        config.hardLimitMiBPerTurn,
      ),
    };
  });
  const aggregateIncremental = densityMeasurements.flatMap((measurement) =>
    measurement.waves.flatMap((wave) => wave.incrementalValues),
  );
  const aggregateIncrementalSummary = summarizeNumbers(aggregateIncremental);

  return {
    schemaVersion: 3,
    runId,
    generatedAt: new Date().toISOString(),
    productionRevision,
    runtime: {
      bun: Bun.version,
      platform: process.platform,
      arch: process.arch,
    },
    workload: {
      densities: config.densities,
      waves: config.waves,
      history: {
        activeBytesPerTurn: config.activeHistoryBytes,
        inactiveBytesPerTurn: config.inactiveHistoryBytes,
        compactionTailBytesPerTurn: config.compactionTailBytes,
        maxHistoryBytesPerTurn: MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
        productionActiveMaterializationLimits: PRODUCTION_ACTIVE_HISTORY_LIMITS,
        shape: historyRowShape(
          config.activeHistoryBytes,
          config.inactiveHistoryBytes,
          config.historyRowPayloadBytes,
          config.compactionTailBytes,
        ),
      },
      plateauSeconds: config.plateauSeconds,
      plateauSampleIntervalMs: config.plateauSampleIntervalMs,
      sampling: {
        baselineSamples: config.baselineSamples,
        settledSamples: config.settledSamples,
        settleDelayMs: config.settleDelayMs,
        timeoutMs: config.timeoutMs,
      },
      measurementIsolation: MEASUREMENT_ISOLATION,
      syntheticMix: {
        scenarios: SYNTHETIC_SCENARIOS,
        configuredWorkBytesPerTurn: config.syntheticWorkBytes,
        allocatedWorkBytesByScenario: syntheticAllocatedWorkBytesByScenario(
          config.syntheticWorkBytes,
        ),
        toolBurst: config.syntheticToolBurst,
        fanOut: config.syntheticFanOut,
        waitMs: config.syntheticWaitMs,
        drainSteps: config.syntheticDrainSteps,
        modelProvider: "ScriptedModel",
        compactionSummarizer: "injected deterministic density gate",
        forcedCompaction: FORCED_COMPACTION_RULE,
        activeHistoryShrinkVerified: true,
        externalModelProviderCalled: false,
        azureInferenceCalled: false,
        realSandboxProviderCalled: false,
        note: "Tool and sandbox envelopes are bounded in-process shapes, not provider evidence.",
      },
    },
    statistics: {
      incrementalRssMiBPerTurn: aggregateIncrementalSummary,
    },
    thresholds: {
      targetMiBPerTurn: config.targetMiBPerTurn,
      hardLimitMiBPerTurn: config.hardLimitMiBPerTurn,
      targetMet: densityResults.every((result) => result.thresholds.targetMet),
      hardLimitMet: densityResults.every((result) => result.thresholds.hardLimitMet),
    },
    cleanup,
    densities: densityResults,
  };
}

export function thresholdResult(worst: number, target: number, hardLimit: number) {
  return {
    targetMiBPerTurn: target,
    hardLimitMiBPerTurn: hardLimit,
    targetMet: worst <= target,
    hardLimitMet: worst <= hardLimit,
  };
}

export function canonicalWorkload() {
  return {
    densities: [...DEFAULT_DENSITIES],
    waves: DEFAULT_DENSITY_WAVES,
    history: {
      activeBytesPerTurn: DEFAULT_ACTIVE_HISTORY_BYTES,
      inactiveBytesPerTurn: DEFAULT_INACTIVE_HISTORY_BYTES,
      compactionTailBytesPerTurn: DEFAULT_COMPACTION_TAIL_BYTES,
      maxHistoryBytesPerTurn: MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
      productionActiveMaterializationLimits: PRODUCTION_ACTIVE_HISTORY_LIMITS,
      shape: historyRowShape(
        DEFAULT_ACTIVE_HISTORY_BYTES,
        DEFAULT_INACTIVE_HISTORY_BYTES,
        DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
        DEFAULT_COMPACTION_TAIL_BYTES,
      ),
    },
    plateauSeconds: 15,
    plateauSampleIntervalMs: 500,
    sampling: {
      baselineSamples: 5,
      settledSamples: 5,
      settleDelayMs: 1_000,
      timeoutMs: 300_000,
    },
    measurementIsolation: MEASUREMENT_ISOLATION,
    syntheticMix: {
      scenarios: SYNTHETIC_SCENARIOS,
      configuredWorkBytesPerTurn: 256 * 1024,
      allocatedWorkBytesByScenario: syntheticAllocatedWorkBytesByScenario(256 * 1024),
      toolBurst: 6,
      fanOut: 4,
      waitMs: 10,
      drainSteps: 4,
      modelProvider: "ScriptedModel",
      compactionSummarizer: "injected deterministic density gate",
      forcedCompaction: FORCED_COMPACTION_RULE,
      activeHistoryShrinkVerified: true,
      externalModelProviderCalled: false,
      azureInferenceCalled: false,
      realSandboxProviderCalled: false,
      note: "Tool and sandbox envelopes are bounded in-process shapes, not provider evidence.",
    },
  };
}

export async function writeArtifact(path: string | undefined, result: unknown): Promise<void> {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  console.error(`Wrote density profile artifact to ${path}`);
}
