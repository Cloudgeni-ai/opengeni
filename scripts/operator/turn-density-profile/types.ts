import type { SYNTHETIC_SCENARIOS } from "./constants";

export type SyntheticScenario = (typeof SYNTHETIC_SCENARIOS)[number];

export type DensityProfileConfig = {
  densities: number[];
  waves: number;
  activeHistoryBytes: number;
  inactiveHistoryBytes: number;
  compactionTailBytes: number;
  historyRowPayloadBytes: number;
  plateauSeconds: number;
  plateauSampleIntervalMs: number;
  baselineSamples: number;
  settledSamples: number;
  settleDelayMs: number;
  timeoutMs: number;
  targetMiBPerTurn: number;
  hardLimitMiBPerTurn: number;
  syntheticWorkBytes: number;
  syntheticToolBurst: number;
  syntheticFanOut: number;
  syntheticWaitMs: number;
  syntheticDrainSteps: number;
  artifactPath?: string;
  /** Test-only fault injection: one post-gate model activity never settles. */
  testNeverSettleAfterGate?: boolean;
};

export type NumericSummary = {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  worst: number;
};

export type MemorySummary = {
  sampleCount: number;
  rssMiBMedian: number;
  rssMiBP95: number;
  rssMiBP99: number;
  rssMiBMax: number;
  heapUsedMiBMedian: number;
  externalMiBMedian: number;
};

export type DensityMemorySample = ReturnType<typeof process.memoryUsage>;

export type DensityHistoryShape = {
  shape: "high-cardinality-tiny-object";
  rowPayloadTargetBytes: number;
  activeRowCount: number;
  inactiveRowCount: number;
  totalRowCount: number;
  compactionTailRowCount: number;
  persistentActiveInactiveMix: boolean;
  maxActiveRows: number;
  maxRowsPerTurn: number;
};

export type WaveMeasurement = {
  wave: number;
  compactionCalls: number;
  verifiedCompactionHistoryShrinks: number;
  baseline: MemorySummary;
  plateau: MemorySummary;
  settled: MemorySummary;
  incrementalValues: number[];
  retainedValues: number[];
  plateauToSettledValues: number[];
  rawMemory: {
    baseline: DensityMemorySample[];
    plateau: DensityMemorySample[];
    settled: DensityMemorySample[];
  };
};

export type DensityMeasurement = {
  density: number;
  waves: WaveMeasurement[];
};

export type SyntheticWork = {
  release: () => Promise<void>;
  waitBeforeGateMs: number;
};

export type DensitySeedManifest = {
  schemaVersion: 1;
  accountId: string;
  workspaceId: string;
  activeHistoryBytes: number;
  inactiveHistoryBytes: number;
  compactionTailBytes: number;
  historyRowPayloadBytes: number;
  sessions: Array<{
    sessionId: string;
    sessionIndex: number;
  }>;
};

export type DensitySeedChild = {
  readonly exitCode: number | null;
  readonly exited: Promise<number>;
  kill(signal?: number): void;
};
