import { errorMessage } from "@opengeni/contracts/values";
import { createHash } from "node:crypto";
import {
  DEFAULT_DENSITIES,
  FORCED_COMPACTION_RULE,
  MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
  MAX_PLATEAU_SECONDS,
  MAX_SAMPLE_COUNT,
  MAX_SETTLE_DELAY_MS,
  MAX_SYNTHETIC_ITEMS,
  MAX_SYNTHETIC_WAIT_MS,
  MAX_SYNTHETIC_WORK_BYTES_PER_TURN,
  MAX_TIMEOUT_MS,
  MAX_WAVES,
  MEASUREMENT_ISOLATION,
  MIB,
  PRODUCTION_ACTIVE_HISTORY_LIMITS,
  SYNTHETIC_SCENARIOS,
} from "./constants";
import { historyRowShape } from "./history";
import { canonicalWorkload, thresholdResult } from "./result";
import {
  expectedCompactionCallsForDensity,
  syntheticAllocatedWorkBytesByScenario,
} from "./scenarios";
import { settledGrowth, summarizeMemory, summarizeNumbers } from "./statistics";
import type { DensityMemorySample } from "./types";

export type DensityProfileVerification = {
  sha256: string;
  schemaVersion: 3;
  densities: number[];
  wavesPerDensity: number;
  rawMemorySamples: number;
  sessionsCreated: number;
  compactionCalls: number;
  verifiedCompactionHistoryShrinks: number;
  targetMet: boolean;
  hardLimitMet: boolean;
};

export type DensityProfileVerificationOptions = {
  /** The exact current deployment revision expected by the operator. */
  expectedProductionRevision?: string;
  /** Permit bounded smoke/pathological controls instead of the release profile. */
  allowNoncanonical?: boolean;
};

/** Recompute a schema-v3 artifact from its exact UTF-8 file contents. */
export function verifyDensityProfileArtifactText(
  text: string,
  expectedSha256?: string,
  options: DensityProfileVerificationOptions = {},
): DensityProfileVerification {
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  if (expectedSha256 !== undefined) {
    const normalized = expectedSha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalized)) {
      throw new Error("Expected density artifact SHA-256 must be 64 hexadecimal characters");
    }
    if (sha256 !== normalized) {
      throw new Error(`Density artifact SHA-256 mismatch: expected ${normalized}, got ${sha256}`);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Density artifact is not valid JSON: ${errorMessage(error)}`, { cause: error });
  }
  const root = artifactRecord(parsed, "artifact");
  if (artifactInteger(root.schemaVersion, "artifact.schemaVersion") !== 3) {
    throw new Error("Density artifact schemaVersion must be 3");
  }
  const allowNoncanonical = options.allowNoncanonical === true;
  const productionRevision = artifactString(root.productionRevision, "artifact.productionRevision");
  if (productionRevision.length === 0) {
    throw new Error("artifact.productionRevision must be a non-empty string");
  }
  const expectedProductionRevision = options.expectedProductionRevision?.trim();
  if (expectedProductionRevision !== undefined && expectedProductionRevision.length === 0) {
    throw new Error("Expected current production revision must be non-empty");
  }
  if (
    expectedProductionRevision !== undefined &&
    productionRevision !== expectedProductionRevision
  ) {
    throw new Error(
      `Density artifact productionRevision mismatch: expected ${expectedProductionRevision}, got ${productionRevision}`,
    );
  }
  if (!allowNoncanonical && expectedProductionRevision === undefined) {
    throw new Error(
      "Strict density verification requires the exact current production revision; pass --production-revision or opt into --allow-noncanonical",
    );
  }

  const workload = artifactRecord(root.workload, "artifact.workload");
  const configuredDensities = artifactNumberArray(
    workload.densities,
    "artifact.workload.densities",
  );
  const allowedDensities = new Set<number>(DEFAULT_DENSITIES);
  if (
    configuredDensities.length === 0 ||
    configuredDensities.some(
      (density) => !Number.isSafeInteger(density) || !allowedDensities.has(density),
    ) ||
    new Set(configuredDensities).size !== configuredDensities.length
  ) {
    throw new Error("Density artifact workload contains unsupported or duplicate densities");
  }
  const wavesPerDensity = boundedArtifactInteger(
    workload.waves,
    "artifact.workload.waves",
    1,
    MAX_WAVES,
  );
  const plateauSeconds = boundedArtifactInteger(
    workload.plateauSeconds,
    "artifact.workload.plateauSeconds",
    1,
    MAX_PLATEAU_SECONDS,
  );
  const plateauSampleIntervalMs = boundedArtifactInteger(
    workload.plateauSampleIntervalMs,
    "artifact.workload.plateauSampleIntervalMs",
    100,
    60_000,
  );
  const sampling = artifactRecord(workload.sampling, "artifact.workload.sampling");
  const baselineSampleCount = boundedArtifactInteger(
    sampling.baselineSamples,
    "artifact.workload.sampling.baselineSamples",
    1,
    MAX_SAMPLE_COUNT,
  );
  const settledSampleCount = boundedArtifactInteger(
    sampling.settledSamples,
    "artifact.workload.sampling.settledSamples",
    1,
    MAX_SAMPLE_COUNT,
  );
  boundedArtifactInteger(
    sampling.settleDelayMs,
    "artifact.workload.sampling.settleDelayMs",
    1,
    MAX_SETTLE_DELAY_MS,
  );
  boundedArtifactInteger(
    sampling.timeoutMs,
    "artifact.workload.sampling.timeoutMs",
    1,
    MAX_TIMEOUT_MS,
  );
  const plateauSampleCount = Math.max(
    2,
    Math.ceil((plateauSeconds * 1_000) / plateauSampleIntervalMs) + 1,
  );
  if (baselineSampleCount < 1 || settledSampleCount < 1 || plateauSampleIntervalMs <= 0) {
    throw new Error("Density artifact declares invalid sampling controls");
  }

  const history = artifactRecord(workload.history, "artifact.workload.history");
  const activeHistoryBytes = artifactInteger(
    history.activeBytesPerTurn,
    "artifact.workload.history.activeBytesPerTurn",
  );
  const inactiveHistoryBytes = artifactInteger(
    history.inactiveBytesPerTurn,
    "artifact.workload.history.inactiveBytesPerTurn",
  );
  const compactionTailBytes = artifactInteger(
    history.compactionTailBytesPerTurn,
    "artifact.workload.history.compactionTailBytesPerTurn",
  );
  if (
    artifactInteger(
      history.maxHistoryBytesPerTurn,
      "artifact.workload.history.maxHistoryBytesPerTurn",
    ) !== MAX_ACTIVE_HISTORY_BYTES_PER_TURN
  ) {
    throw new Error(
      `artifact.workload.history.maxHistoryBytesPerTurn must equal ${MAX_ACTIVE_HISTORY_BYTES_PER_TURN}`,
    );
  }
  assertArtifactEqual(
    history.productionActiveMaterializationLimits,
    PRODUCTION_ACTIVE_HISTORY_LIMITS,
    "artifact.workload.history.productionActiveMaterializationLimits",
  );
  const historyShape = artifactRecord(history.shape, "artifact.workload.history.shape");
  const rowPayloadTargetBytes = artifactInteger(
    historyShape.rowPayloadTargetBytes,
    "artifact.workload.history.shape.rowPayloadTargetBytes",
  );
  assertArtifactEqual(
    historyShape,
    historyRowShape(
      activeHistoryBytes,
      inactiveHistoryBytes,
      rowPayloadTargetBytes,
      compactionTailBytes,
    ),
    "artifact.workload.history.shape",
  );
  assertArtifactEqual(
    workload.measurementIsolation,
    MEASUREMENT_ISOLATION,
    "artifact.workload.measurementIsolation",
  );

  const syntheticMix = artifactRecord(workload.syntheticMix, "artifact.workload.syntheticMix");
  assertArtifactEqual(
    syntheticMix.scenarios,
    SYNTHETIC_SCENARIOS,
    "artifact.workload.syntheticMix.scenarios",
  );
  const configuredWorkBytes = boundedArtifactInteger(
    syntheticMix.configuredWorkBytesPerTurn,
    "artifact.workload.syntheticMix.configuredWorkBytesPerTurn",
    1,
    MAX_SYNTHETIC_WORK_BYTES_PER_TURN,
  );
  boundedArtifactInteger(
    syntheticMix.toolBurst,
    "artifact.workload.syntheticMix.toolBurst",
    1,
    MAX_SYNTHETIC_ITEMS,
  );
  boundedArtifactInteger(
    syntheticMix.fanOut,
    "artifact.workload.syntheticMix.fanOut",
    1,
    MAX_SYNTHETIC_ITEMS,
  );
  boundedArtifactInteger(
    syntheticMix.waitMs,
    "artifact.workload.syntheticMix.waitMs",
    0,
    MAX_SYNTHETIC_WAIT_MS,
  );
  boundedArtifactInteger(
    syntheticMix.drainSteps,
    "artifact.workload.syntheticMix.drainSteps",
    1,
    MAX_SYNTHETIC_ITEMS,
  );
  assertArtifactEqual(
    syntheticMix.allocatedWorkBytesByScenario,
    syntheticAllocatedWorkBytesByScenario(configuredWorkBytes),
    "artifact.workload.syntheticMix.allocatedWorkBytesByScenario",
  );
  assertArtifactEqual(
    syntheticMix.forcedCompaction,
    FORCED_COMPACTION_RULE,
    "artifact.workload.syntheticMix.forcedCompaction",
  );
  if (syntheticMix.activeHistoryShrinkVerified !== true) {
    throw new Error("Density artifact must verify active-history shrink after forced compaction");
  }
  assertArtifactEqual(
    {
      modelProvider: syntheticMix.modelProvider,
      compactionSummarizer: syntheticMix.compactionSummarizer,
      externalModelProviderCalled: syntheticMix.externalModelProviderCalled,
      azureInferenceCalled: syntheticMix.azureInferenceCalled,
      realSandboxProviderCalled: syntheticMix.realSandboxProviderCalled,
      note: syntheticMix.note,
    },
    {
      modelProvider: "ScriptedModel",
      compactionSummarizer: "injected deterministic density gate",
      externalModelProviderCalled: false,
      azureInferenceCalled: false,
      realSandboxProviderCalled: false,
      note: "Tool and sandbox envelopes are bounded in-process shapes, not provider evidence.",
    },
    "artifact.workload.syntheticMix.providerIsolation",
  );

  const rootThresholds = artifactRecord(root.thresholds, "artifact.thresholds");
  const targetMiBPerTurn = artifactNumber(
    rootThresholds.targetMiBPerTurn,
    "artifact.thresholds.targetMiBPerTurn",
  );
  const hardLimitMiBPerTurn = artifactNumber(
    rootThresholds.hardLimitMiBPerTurn,
    "artifact.thresholds.hardLimitMiBPerTurn",
  );
  if (targetMiBPerTurn <= 0 || hardLimitMiBPerTurn < targetMiBPerTurn) {
    throw new Error("Density artifact declares invalid memory thresholds");
  }
  if (!allowNoncanonical) {
    assertArtifactEqual(workload, canonicalWorkload(), "artifact.workload");
    assertArtifactEqual(
      { targetMiBPerTurn, hardLimitMiBPerTurn },
      { targetMiBPerTurn: 50, hardLimitMiBPerTurn: 100 },
      "artifact.thresholds.controls",
    );
  }

  const densityRows = artifactArray(root.densities, "artifact.densities");
  if (densityRows.length !== configuredDensities.length) {
    throw new Error("Density artifact result count does not match workload.densities");
  }
  const aggregateIncremental: number[] = [];
  let rawMemorySamples = 0;
  const verifiedDensityThresholds: Array<ReturnType<typeof thresholdResult>> = [];

  densityRows.forEach((densityValue, densityIndex) => {
    const path = `artifact.densities[${densityIndex}]`;
    const densityRow = artifactRecord(densityValue, path);
    const density = artifactInteger(densityRow.density, `${path}.density`);
    if (density !== configuredDensities[densityIndex]) {
      throw new Error(`${path}.density does not match workload density order`);
    }
    const waveRows = artifactArray(densityRow.waves, `${path}.waves`);
    if (waveRows.length !== wavesPerDensity) {
      throw new Error(`${path}.waves does not contain ${wavesPerDensity} waves`);
    }

    const densityIncremental: number[] = [];
    const densityRetained: number[] = [];
    const densityPlateauToSettled: number[] = [];
    const settledMedians: number[] = [];

    waveRows.forEach((waveValue, waveIndex) => {
      const wavePath = `${path}.waves[${waveIndex}]`;
      const wave = artifactRecord(waveValue, wavePath);
      if (artifactInteger(wave.wave, `${wavePath}.wave`) !== waveIndex) {
        throw new Error(`${wavePath}.wave is not the expected zero-based wave index`);
      }
      const expectedCompactionCalls = expectedCompactionCallsForDensity(density);
      if (
        artifactInteger(wave.compactionCalls, `${wavePath}.compactionCalls`) !==
        expectedCompactionCalls
      ) {
        throw new Error(
          `${wavePath}.compactionCalls must equal ${expectedCompactionCalls} for density ${density}`,
        );
      }
      if (
        artifactInteger(
          wave.verifiedCompactionHistoryShrinks,
          `${wavePath}.verifiedCompactionHistoryShrinks`,
        ) !== expectedCompactionCalls
      ) {
        throw new Error(
          `${wavePath}.verifiedCompactionHistoryShrinks must equal ${expectedCompactionCalls} ` +
            `for density ${density}`,
        );
      }
      const rawSamples = artifactRecord(wave.rawSamples, `${wavePath}.rawSamples`);
      const rawMemory = artifactRecord(rawSamples.memory, `${wavePath}.rawSamples.memory`);
      const baselineSamples = artifactMemorySamples(
        rawMemory.baseline,
        `${wavePath}.rawSamples.memory.baseline`,
      );
      const plateauSamples = artifactMemorySamples(
        rawMemory.plateau,
        `${wavePath}.rawSamples.memory.plateau`,
      );
      const settledSamples = artifactMemorySamples(
        rawMemory.settled,
        `${wavePath}.rawSamples.memory.settled`,
      );
      if (
        baselineSamples.length !== baselineSampleCount ||
        plateauSamples.length !== plateauSampleCount ||
        settledSamples.length !== settledSampleCount
      ) {
        throw new Error(`${wavePath} raw memory sample counts do not match workload sampling`);
      }
      rawMemorySamples += baselineSamples.length + plateauSamples.length + settledSamples.length;

      const baseline = summarizeMemory(baselineSamples);
      const plateau = summarizeMemory(plateauSamples);
      const settled = summarizeMemory(settledSamples);
      const memory = artifactRecord(wave.memory, `${wavePath}.memory`);
      assertArtifactEqual(memory.baseline, baseline, `${wavePath}.memory.baseline`);
      assertArtifactEqual(memory.plateau, plateau, `${wavePath}.memory.plateau`);
      assertArtifactEqual(memory.settled, settled, `${wavePath}.memory.settled`);

      const incrementalValues = plateauSamples.map(
        (sample) => Math.max(0, sample.rss / MIB - baseline.rssMiBMedian) / density,
      );
      const retainedValues = [(settled.rssMiBMedian - baseline.rssMiBMedian) / density];
      const plateauToSettledValues = plateauSamples.map(
        (sample) => sample.rss / MIB - settled.rssMiBMedian,
      );
      assertArtifactEqual(
        rawSamples.incrementalRssMiBPerTurn,
        incrementalValues,
        `${wavePath}.rawSamples.incrementalRssMiBPerTurn`,
      );
      assertArtifactEqual(
        rawSamples.retainedAfterSettlementMiBPerTurn,
        retainedValues,
        `${wavePath}.rawSamples.retainedAfterSettlementMiBPerTurn`,
      );
      assertArtifactEqual(
        rawSamples.plateauToSettledMiB,
        plateauToSettledValues,
        `${wavePath}.rawSamples.plateauToSettledMiB`,
      );
      assertArtifactEqual(
        wave.incrementalRssMiBPerTurn,
        summarizeNumbers(incrementalValues),
        `${wavePath}.incrementalRssMiBPerTurn`,
      );
      const waveLeak = artifactRecord(wave.leak, `${wavePath}.leak`);
      assertArtifactEqual(
        waveLeak.retainedAfterSettlementMiBPerTurn,
        summarizeNumbers(retainedValues),
        `${wavePath}.leak.retainedAfterSettlementMiBPerTurn`,
      );
      assertArtifactEqual(
        waveLeak.plateauToSettledMiB,
        summarizeNumbers(plateauToSettledValues),
        `${wavePath}.leak.plateauToSettledMiB`,
      );

      densityIncremental.push(...incrementalValues);
      densityRetained.push(...retainedValues);
      densityPlateauToSettled.push(...plateauToSettledValues);
      settledMedians.push(settled.rssMiBMedian);
    });

    const expectedStatistics = {
      incrementalRssMiBPerTurn: summarizeNumbers(densityIncremental),
      leak: {
        retainedAfterSettlementMiBPerTurn: summarizeNumbers(densityRetained),
        plateauToSettledMiB: summarizeNumbers(densityPlateauToSettled),
        settledGrowthMiB: settledGrowth(settledMedians),
      },
    };
    assertArtifactEqual(densityRow.statistics, expectedStatistics, `${path}.statistics`);
    const expectedThresholds = thresholdResult(
      expectedStatistics.incrementalRssMiBPerTurn.worst,
      targetMiBPerTurn,
      hardLimitMiBPerTurn,
    );
    assertArtifactEqual(densityRow.thresholds, expectedThresholds, `${path}.thresholds`);
    verifiedDensityThresholds.push(expectedThresholds);
    aggregateIncremental.push(...densityIncremental);
  });

  assertArtifactEqual(
    root.statistics,
    { incrementalRssMiBPerTurn: summarizeNumbers(aggregateIncremental) },
    "artifact.statistics",
  );
  const expectedRootThresholds = {
    targetMiBPerTurn,
    hardLimitMiBPerTurn,
    targetMet: verifiedDensityThresholds.every((result) => result.targetMet),
    hardLimitMet: verifiedDensityThresholds.every((result) => result.hardLimitMet),
  };
  assertArtifactEqual(root.thresholds, expectedRootThresholds, "artifact.thresholds");

  const cleanup = artifactRecord(root.cleanup, "artifact.cleanup");
  const expectedSessions = configuredDensities.reduce(
    (total, density) => total + density * wavesPerDensity,
    0,
  );
  const expectedCompactionCalls = configuredDensities.reduce(
    (total, density) => total + expectedCompactionCallsForDensity(density) * wavesPerDensity,
    0,
  );
  assertArtifactEqual(
    cleanup,
    {
      workspacesCreated: 1,
      workspacesDeleted: 1,
      sessionsCreated: expectedSessions,
    },
    "artifact.cleanup",
  );

  return {
    sha256,
    schemaVersion: 3,
    densities: configuredDensities,
    wavesPerDensity,
    rawMemorySamples,
    sessionsCreated: expectedSessions,
    compactionCalls: expectedCompactionCalls,
    verifiedCompactionHistoryShrinks: expectedCompactionCalls,
    targetMet: expectedRootThresholds.targetMet,
    hardLimitMet: expectedRootThresholds.hardLimitMet,
  };
}

type ArtifactRecord = Record<string, unknown>;

function artifactRecord(value: unknown, path: string): ArtifactRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value as ArtifactRecord;
}

function artifactArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value;
}

function artifactNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${path} must be a finite number`);
  }
  return value;
}

function artifactString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Error(`${path} must be a string`);
  return value;
}

function artifactInteger(value: unknown, path: string): number {
  const number = artifactNumber(value, path);
  if (!Number.isSafeInteger(number)) throw new Error(`${path} must be a safe integer`);
  return number;
}

function boundedArtifactInteger(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): number {
  const number = artifactInteger(value, path);
  if (number < minimum || number > maximum) {
    throw new Error(`${path} must be between ${minimum} and ${maximum}`);
  }
  return number;
}

function artifactNumberArray(value: unknown, path: string): number[] {
  return artifactArray(value, path).map((item, index) => artifactNumber(item, `${path}[${index}]`));
}

function artifactMemorySamples(value: unknown, path: string): DensityMemorySample[] {
  return artifactArray(value, path).map((sampleValue, index) => {
    const samplePath = `${path}[${index}]`;
    const sample = artifactRecord(sampleValue, samplePath);
    return {
      rss: artifactNumber(sample.rss, `${samplePath}.rss`),
      heapTotal: artifactNumber(sample.heapTotal, `${samplePath}.heapTotal`),
      heapUsed: artifactNumber(sample.heapUsed, `${samplePath}.heapUsed`),
      external: artifactNumber(sample.external, `${samplePath}.external`),
      arrayBuffers: artifactNumber(sample.arrayBuffers, `${samplePath}.arrayBuffers`),
    };
  });
}

function assertArtifactEqual(actual: unknown, expected: unknown, path: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${path} does not match raw-sample recomputation: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}
