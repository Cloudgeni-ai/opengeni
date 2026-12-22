import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { buildProfileResult } from "./turn-density-profile/result";
import {
  cleanupDensityWorkspace,
  densityActivityFailureBeforeGate,
} from "./turn-density-profile/wave";
import {
  DEFAULT_ACTIVE_HISTORY_BYTES,
  DEFAULT_COMPACTION_TAIL_BYTES,
  DEFAULT_DENSITIES,
  DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
  DEFAULT_INACTIVE_HISTORY_BYTES,
  DEFAULT_DENSITY_WAVES,
  FORCED_COMPACTION_RULE,
  MEASUREMENT_ISOLATION,
  SYNTHETIC_SCENARIOS,
  PRODUCTION_ACTIVE_HISTORY_LIMITS,
} from "./turn-density-profile/constants";
import {
  expectedCompactionCallsForDensity,
  scenarioForTurn,
  shouldForceCompactionForTurn,
  syntheticAllocatedWorkBytesByScenario,
} from "./turn-density-profile/scenarios";
import { historyRowShape, historyRows } from "./turn-density-profile/history";
import { parseDensitySeedManifest, withDensitySeedChildCleanup } from "./turn-density-profile/seed";
import { parseDensitySweep, profileConfigFromEnv } from "./turn-density-profile/config";
import { quantile, summarizeNumbers } from "./turn-density-profile/statistics";
import { verifyDensityProfileArtifactText } from "./turn-density-profile/verification";
import { withDeadline, withTimeout } from "./turn-density-profile/timeouts";
import { type DensityMemorySample, type DensityMeasurement } from "./turn-density-profile/types";

describe("turn density profile release-gate helpers", () => {
  test("defaults to the exact density candidates", () => {
    expect(parseDensitySweep()).toEqual([1, 2, 4, 8, 12, 16, 24, 32]);
    expect(DEFAULT_DENSITIES).toEqual([1, 2, 4, 8, 12, 16, 24, 32]);
  });

  test("allows a unique configured subset but rejects unsupported or duplicate densities", () => {
    expect(parseDensitySweep("32, 8, 1")).toEqual([32, 8, 1]);
    expect(() => parseDensitySweep("1,1")).toThrow("at most once");
    expect(() => parseDensitySweep("3")).toThrow("only 1/2/4/8/12/16/24/32");
  });

  test("keeps the synthetic mix and bounded history settings deterministic", () => {
    const config = profileConfigFromEnv({
      OPENGENI_DENSITY_SWEEP: "1,2",
      OPENGENI_DENSITY_WAVES: "2",
      OPENGENI_DENSITY_ACTIVE_HISTORY_BYTES: "300000",
      OPENGENI_DENSITY_COMPACTION_TAIL_BYTES: "120000",
      OPENGENI_DENSITY_INACTIVE_HISTORY_BYTES: "400000",
      OPENGENI_DENSITY_SYNTHETIC_WORK_BYTES: "4096",
      OPENGENI_DENSITY_ARTIFACT_PATH: "artifacts/density.json",
    });

    expect(config.densities).toEqual([1, 2]);
    expect(config.waves).toBe(2);
    expect(config.activeHistoryBytes).toBe(300_000);
    expect(config.compactionTailBytes).toBe(120_000);
    expect(config.timeoutMs).toBe(300_000);
    expect(config.artifactPath).toBe("artifacts/density.json");
    expect(SYNTHETIC_SCENARIOS.map((_, index) => scenarioForTurn(index))).toEqual(
      SYNTHETIC_SCENARIOS,
    );
    expect(Array.from({ length: 13 }, (_, index) => shouldForceCompactionForTurn(index))).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(DEFAULT_DENSITIES.map(expectedCompactionCallsForDensity)).toEqual([
      1, 1, 1, 2, 2, 3, 4, 6,
    ]);
    expect(FORCED_COMPACTION_RULE).toEqual({
      trigger: "operator",
      scenario: "streaming",
      selectionRule: "turnIndex % 6 === 0",
      expectedCallsPerWave: "ceil(density / 6)",
    });
  });

  test("uses a bounded high-cardinality active/inactive history row shape", () => {
    const shape = historyRowShape(
      DEFAULT_ACTIVE_HISTORY_BYTES,
      DEFAULT_INACTIVE_HISTORY_BYTES,
      DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
      DEFAULT_COMPACTION_TAIL_BYTES,
    );
    expect(shape).toEqual({
      shape: "high-cardinality-tiny-object",
      rowPayloadTargetBytes: 4_096,
      activeRowCount: 256,
      inactiveRowCount: 2_048,
      totalRowCount: 2_304,
      compactionTailRowCount: 49,
      persistentActiveInactiveMix: true,
      maxActiveRows: 8_192,
      maxRowsPerTurn: 131_072,
    });
    expect(PRODUCTION_ACTIVE_HISTORY_LIMITS).toEqual({
      jsonBytes: 15 * 1024 * 1024,
      rows: 8_192,
      jsonNodes: 131_072,
      jsonProperties: 65_536,
    });

    const input = {
      accountId: "account",
      workspaceId: "workspace",
      sessionId: "session",
      sessionIndex: 0,
    };
    const active = historyRows(
      input,
      DEFAULT_ACTIVE_HISTORY_BYTES,
      true,
      0,
      DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
      DEFAULT_COMPACTION_TAIL_BYTES,
    );
    const inactive = historyRows(
      input,
      DEFAULT_INACTIVE_HISTORY_BYTES,
      false,
      active.length,
      DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
      0,
    );
    expect(active).toHaveLength(shape.activeRowCount);
    expect(inactive).toHaveLength(shape.inactiveRowCount);
    expect(active.every((row) => row.active)).toBe(true);
    expect(inactive.every((row) => !row.active)).toBe(true);
    expect(active[0]?.position).toBe(0);
    expect(inactive[0]?.position).toBe(active.length);
    expect(active[0]?.item.content[0]?.text).toHaveLength(3_896);
    expect(new Set(active.map((row) => row.item.content[0]?.text)).size).toBe(active.length);
    expect(() => historyRowShape(8_192 * 512 + 1, 0, 512, 200_000)).toThrow(
      "active history row count must be at most 8192",
    );
  });

  test("strictly validates the bounded per-wave history seed protocol", () => {
    const manifest = {
      schemaVersion: 1,
      accountId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      activeHistoryBytes: DEFAULT_ACTIVE_HISTORY_BYTES,
      inactiveHistoryBytes: DEFAULT_INACTIVE_HISTORY_BYTES,
      compactionTailBytes: DEFAULT_COMPACTION_TAIL_BYTES,
      historyRowPayloadBytes: DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
      sessions: [
        {
          sessionId: "33333333-3333-4333-8333-333333333333",
          sessionIndex: 0,
        },
      ],
    };
    expect(parseDensitySeedManifest(JSON.stringify(manifest))).toEqual(manifest);
    expect(() =>
      parseDensitySeedManifest(JSON.stringify({ ...manifest, unexpected: true })),
    ).toThrow("must contain exactly");
    expect(() =>
      parseDensitySeedManifest(
        JSON.stringify({
          ...manifest,
          sessions: [{ ...manifest.sessions[0], sessionIndex: 1 }],
        }),
      ),
    ).toThrow("zero-based array position");
    expect(MEASUREMENT_ISOLATION).toEqual({
      historySetup: "per-wave seed subprocess",
      seedProcessExitedBeforeBaseline: true,
      measuredProcess: "production activity path",
    });
  });

  test("rejects unbounded profile controls and inconsistent thresholds", () => {
    expect(() => profileConfigFromEnv({ OPENGENI_DENSITY_WAVES: "11" })).toThrow(
      "OPENGENI_DENSITY_WAVES must be at most 10",
    );
    expect(() =>
      profileConfigFromEnv({
        OPENGENI_DENSITY_PLATEAU_SAMPLE_INTERVAL_MS: "1",
      }),
    ).toThrow("must be between 100 and 60000");
    expect(() => profileConfigFromEnv({ OPENGENI_DENSITY_SYNTHETIC_FAN_OUT: "1025" })).toThrow(
      "must be at most 1024",
    );
    expect(() => profileConfigFromEnv({ OPENGENI_DENSITY_TIMEOUT_MS: "1800001" })).toThrow(
      "must be at most 1800000",
    );
    expect(() =>
      profileConfigFromEnv({
        OPENGENI_DENSITY_TARGET_MIB_PER_TURN: "101",
        OPENGENI_DENSITY_HARD_LIMIT_MIB_PER_TURN: "100",
      }),
    ).toThrow("must not exceed");
  });

  test("reports interpolation-based p50/p95/p99 and worst values", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.95)).toBeCloseTo(3.85, 10);
    expect(summarizeNumbers([1, 2, 3, 4])).toEqual({
      count: 4,
      p50: 2.5,
      p95: 3.9,
      p99: 4,
      worst: 4,
    });
  });

  test("clears a long deadline after work settles and still rejects real timeouts", async () => {
    expect(await withTimeout(Promise.resolve("settled"), 60_000, "should be cleared")).toBe(
      "settled",
    );
    await expect(
      withTimeout(new Promise(() => undefined), 5, "density deadline elapsed"),
    ).rejects.toThrow("density deadline elapsed");
  });

  test("uses one absolute deadline across sequential phases", async () => {
    let now = 1_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const deadlineAt = now + 25;
    try {
      expect(
        await withDeadline(Promise.resolve("first"), deadlineAt, "first phase timed out"),
      ).toBe("first");
      now = deadlineAt + 1;
      await expect(
        withDeadline(Promise.resolve("second"), deadlineAt, "wave deadline elapsed"),
      ).rejects.toThrow("wave deadline elapsed");
    } finally {
      clock.mockRestore();
    }
  });

  test("bounds cleanup independently after a post-gate activity never settles", async () => {
    const neverSettles = new Promise<void>(() => undefined);
    await expect(
      withDeadline(neverSettles, Date.now() + 5, "post-gate activity timed out"),
    ).rejects.toThrow("post-gate activity timed out");
    let deleted = false;
    await cleanupDensityWorkspace(async () => {
      deleted = true;
    }, 100);
    expect(deleted).toBe(true);
    await expect(cleanupDensityWorkspace(() => new Promise(() => undefined), 5)).rejects.toThrow(
      "Timed out deleting density profile workspace",
    );
  });

  test("reaps a killed seed child before cleanup and preserves the wave failure", async () => {
    const events: string[] = [];
    const primaryFailure = new Error("wave deadline elapsed");
    let exitCode: number | null = null;
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve;
    });
    const child = {
      get exitCode() {
        return exitCode;
      },
      exited,
      kill(signal?: number) {
        events.push(`kill:${String(signal)}`);
      },
    };

    const lifecycle = withDensitySeedChildCleanup(
      async () => {
        throw primaryFailure;
      },
      () => child,
      async () => {
        events.push("cleanup");
      },
      100,
    );
    await Bun.sleep(1);
    expect(events).toEqual(["kill:9"]);

    exitCode = 137;
    events.push("exit");
    resolveExit(137);
    await expect(lifecycle).rejects.toBe(primaryFailure);
    expect(events).toEqual(["kill:9", "exit", "cleanup"]);
  });

  test("uses a separate bounded reap timeout without masking its primary cause", async () => {
    const primaryFailure = new Error("wave deadline elapsed");
    let cleaned = false;
    const lifecycle = withDensitySeedChildCleanup(
      async () => {
        throw primaryFailure;
      },
      () => ({
        exitCode: null,
        exited: new Promise<number>(() => undefined),
        kill: () => undefined,
      }),
      async () => {
        cleaned = true;
      },
      5,
    );

    try {
      await lifecycle;
      throw new Error("expected seed lifecycle to fail");
    } catch (error) {
      expect(error).toBe(primaryFailure);
      expect((error as Error).message).toBe(primaryFailure.message);
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(String((error as Error).cause)).toContain("waiting for killed density seed process");
    }
    expect(cleaned).toBe(true);
  });

  test("keeps work primary when reap and manifest cleanup both fail", async () => {
    const primaryFailure = new Error("wave deadline elapsed");
    const cleanupFailure = new Error("manifest cleanup failed");
    const lifecycle = withDensitySeedChildCleanup(
      async () => {
        throw primaryFailure;
      },
      () => ({
        exitCode: null,
        exited: new Promise<number>(() => undefined),
        kill: () => undefined,
      }),
      async () => {
        throw cleanupFailure;
      },
      5,
    );

    try {
      await lifecycle;
      throw new Error("expected seed lifecycle to fail");
    } catch (error) {
      expect(error).toBe(primaryFailure);
      expect(primaryFailure.cause).toBeInstanceOf(AggregateError);
      const secondaryFailures = (primaryFailure.cause as AggregateError).errors;
      expect(secondaryFailures).toHaveLength(2);
      expect(String(secondaryFailures[0])).toContain("waiting for killed density seed process");
      expect(secondaryFailures[1]).toBe(cleanupFailure);
    }
  });

  test("preserves an early activity failure instead of masking it as gate settlement", () => {
    const rejected = new Error("driver decode rejected");
    expect(densityActivityFailureBeforeGate([{ status: "rejected", reason: rejected }])).toBe(
      rejected,
    );
    expect(
      densityActivityFailureBeforeGate([
        {
          status: "fulfilled",
          value: {
            status: "failed",
            code: "active_history_too_large",
            detail: "too many bytes",
          },
        },
      ])?.message,
    ).toContain("active_history_too_large");
    expect(
      densityActivityFailureBeforeGate([{ status: "fulfilled", value: { status: "idle" } }]),
    ).toBeNull();
  });

  test("reports exact synthetic buffer allocation by scenario", () => {
    expect(syntheticAllocatedWorkBytesByScenario(4_097)).toEqual({
      streaming: 2_048,
      "tool-burst": 4_096,
      sandbox: 4_096,
      "fan-out": 2_048,
      wait: 2_048,
      drain: 2_048,
    });
  });

  test("verifies schema-v3 raw samples, statistics, thresholds, cleanup, and exact SHA", () => {
    const text = profileArtifactText();
    const sha256 = createHash("sha256").update(text).digest("hex");
    expect(
      verifyDensityProfileArtifactText(text, sha256, {
        allowNoncanonical: true,
      }),
    ).toEqual({
      sha256,
      schemaVersion: 3,
      densities: [2],
      wavesPerDensity: 1,
      rawMemorySamples: 6,
      sessionsCreated: 2,
      compactionCalls: 1,
      verifiedCompactionHistoryShrinks: 1,
      targetMet: true,
      hardLimitMet: true,
    });
    expect(() =>
      verifyDensityProfileArtifactText(text, "0".repeat(64), {
        allowNoncanonical: true,
      }),
    ).toThrow("SHA-256 mismatch");
  });

  test("rejects altered derived statistics, raw samples, and cleanup claims", () => {
    const artifact = JSON.parse(profileArtifactText());
    artifact.densities[0].waves[0].incrementalRssMiBPerTurn.worst = 99;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(artifact)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("incrementalRssMiBPerTurn does not match");
    const rawAltered = JSON.parse(profileArtifactText());
    rawAltered.densities[0].waves[0].rawSamples.memory.plateau[0].rss += 1;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(rawAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("raw-sample recomputation");
    const cleanupAltered = JSON.parse(profileArtifactText());
    cleanupAltered.cleanup.workspacesDeleted = 0;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(cleanupAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("artifact.cleanup does not match");
    const compactionCallsAltered = JSON.parse(profileArtifactText());
    compactionCallsAltered.densities[0].waves[0].compactionCalls = 0;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(compactionCallsAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("compactionCalls must equal 1");
    const compactionShrinksAltered = JSON.parse(profileArtifactText());
    compactionShrinksAltered.densities[0].waves[0].verifiedCompactionHistoryShrinks = 0;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(compactionShrinksAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("verifiedCompactionHistoryShrinks must equal 1");
    const compactionRuleAltered = JSON.parse(profileArtifactText());
    compactionRuleAltered.workload.syntheticMix.forcedCompaction.selectionRule = "all turns";
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(compactionRuleAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("forcedCompaction does not match");

    const historyShapeAltered = JSON.parse(profileArtifactText());
    historyShapeAltered.workload.history.shape.activeRowCount += 1;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(historyShapeAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("artifact.workload.history.shape does not match");

    const productionLimitAltered = JSON.parse(profileArtifactText());
    productionLimitAltered.workload.history.productionActiveMaterializationLimits.rows = 4_096;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(productionLimitAltered)}\n`, undefined, {
        allowNoncanonical: true,
      }),
    ).toThrow("productionActiveMaterializationLimits does not match");

    const measurementIsolationAltered = JSON.parse(profileArtifactText());
    measurementIsolationAltered.workload.measurementIsolation.seedProcessExitedBeforeBaseline = false;
    expect(() =>
      verifyDensityProfileArtifactText(
        `${JSON.stringify(measurementIsolationAltered)}\n`,
        undefined,
        { allowNoncanonical: true },
      ),
    ).toThrow("measurementIsolation does not match");
  });

  test("strict verification requires the canonical sweep and current revision", () => {
    const text = canonicalProfileArtifactText();
    expect(() => verifyDensityProfileArtifactText(text)).toThrow(
      "requires the exact current production revision",
    );
    expect(
      verifyDensityProfileArtifactText(text, undefined, {
        expectedProductionRevision: "current-revision",
      }).densities,
    ).toEqual([...DEFAULT_DENSITIES]);

    const revisionAltered = JSON.parse(text);
    revisionAltered.productionRevision = "old-revision";
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(revisionAltered)}\n`, undefined, {
        expectedProductionRevision: "current-revision",
      }),
    ).toThrow("productionRevision mismatch");

    const subsetAltered = JSON.parse(text);
    subsetAltered.workload.densities = [1, 2];
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(subsetAltered)}\n`, undefined, {
        expectedProductionRevision: "current-revision",
      }),
    ).toThrow("artifact.workload does not match");

    const thresholdsAltered = JSON.parse(text);
    thresholdsAltered.thresholds.targetMiBPerTurn = 51;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(thresholdsAltered)}\n`, undefined, {
        expectedProductionRevision: "current-revision",
      }),
    ).toThrow("artifact.thresholds.controls does not match");

    const isolationAltered = JSON.parse(text);
    isolationAltered.workload.syntheticMix.azureInferenceCalled = true;
    expect(() =>
      verifyDensityProfileArtifactText(`${JSON.stringify(isolationAltered)}\n`, undefined, {
        expectedProductionRevision: "current-revision",
      }),
    ).toThrow("providerIsolation does not match");
  });
});

function profileArtifactText(): string {
  const config = profileConfigFromEnv({
    OPENGENI_DENSITY_SWEEP: "2",
    OPENGENI_DENSITY_WAVES: "1",
    OPENGENI_DENSITY_PLATEAU_SAMPLE_INTERVAL_MS: "60000",
    OPENGENI_DENSITY_BASELINE_SAMPLES: "2",
    OPENGENI_DENSITY_SETTLED_SAMPLES: "2",
    OPENGENI_DENSITY_SYNTHETIC_WORK_BYTES: "4097",
  });
  const baseline = [memorySample(100, 40, 5), memorySample(100, 42, 5)];
  const plateau = [memorySample(108, 45, 7), memorySample(110, 47, 7)];
  const settled = [memorySample(102, 43, 5), memorySample(102, 43, 5)];
  const measurement: DensityMeasurement = {
    density: 2,
    waves: [
      {
        wave: 0,
        compactionCalls: 1,
        verifiedCompactionHistoryShrinks: 1,
        baseline: {
          sampleCount: 2,
          rssMiBMedian: 100,
          rssMiBP95: 100,
          rssMiBP99: 100,
          rssMiBMax: 100,
          heapUsedMiBMedian: 41,
          externalMiBMedian: 5,
        },
        plateau: {
          sampleCount: 2,
          rssMiBMedian: 109,
          rssMiBP95: 109.9,
          rssMiBP99: 110,
          rssMiBMax: 110,
          heapUsedMiBMedian: 46,
          externalMiBMedian: 7,
        },
        settled: {
          sampleCount: 2,
          rssMiBMedian: 102,
          rssMiBP95: 102,
          rssMiBP99: 102,
          rssMiBMax: 102,
          heapUsedMiBMedian: 43,
          externalMiBMedian: 5,
        },
        incrementalValues: [4, 5],
        retainedValues: [1],
        plateauToSettledValues: [6, 8],
        rawMemory: { baseline, plateau, settled },
      },
    ],
  };
  const artifact = buildProfileResult({
    config,
    runId: "density-profile-test",
    productionRevision: "test-revision",
    densityMeasurements: [measurement],
    cleanup: { workspacesCreated: 1, workspacesDeleted: 1, sessionsCreated: 2 },
  });
  return `${JSON.stringify(artifact, null, 2)}\n`;
}

function canonicalProfileArtifactText(): string {
  const config = profileConfigFromEnv({});
  const densityMeasurements: DensityMeasurement[] = DEFAULT_DENSITIES.map((density) => ({
    density,
    waves: Array.from({ length: DEFAULT_DENSITY_WAVES }, (_, wave) =>
      canonicalWaveMeasurement(density, wave, config),
    ),
  }));
  const sessionsCreated = DEFAULT_DENSITIES.reduce(
    (total, density) => total + density * DEFAULT_DENSITY_WAVES,
    0,
  );
  const artifact = buildProfileResult({
    config,
    runId: "density-profile-canonical-test",
    productionRevision: "current-revision",
    densityMeasurements,
    cleanup: { workspacesCreated: 1, workspacesDeleted: 1, sessionsCreated },
  });
  return `${JSON.stringify(artifact, null, 2)}\n`;
}

function canonicalWaveMeasurement(
  density: number,
  wave: number,
  config: ReturnType<typeof profileConfigFromEnv>,
): DensityMeasurement["waves"][number] {
  const plateauSampleCount = Math.max(
    2,
    Math.ceil((config.plateauSeconds * 1_000) / config.plateauSampleIntervalMs) + 1,
  );
  const baseline = Array.from({ length: config.baselineSamples }, () => memorySample(100, 40, 5));
  const plateau = Array.from({ length: plateauSampleCount }, () => memorySample(110, 45, 7));
  const settled = Array.from({ length: config.settledSamples }, () => memorySample(102, 43, 5));
  const incrementalValues = plateau.map(() => 10 / density);
  const retainedValues = [2 / density];
  const plateauToSettledValues = plateau.map(() => 8);
  return {
    wave,
    compactionCalls: expectedCompactionCallsForDensity(density),
    verifiedCompactionHistoryShrinks: expectedCompactionCallsForDensity(density),
    baseline: memorySummary(baseline),
    plateau: memorySummary(plateau),
    settled: memorySummary(settled),
    incrementalValues,
    retainedValues,
    plateauToSettledValues,
    rawMemory: { baseline, plateau, settled },
  };
}

function memorySummary(samples: DensityMemorySample[]): {
  sampleCount: number;
  rssMiBMedian: number;
  rssMiBP95: number;
  rssMiBP99: number;
  rssMiBMax: number;
  heapUsedMiBMedian: number;
  externalMiBMedian: number;
} {
  const mib = 1024 * 1024;
  const rss = summarizeNumbers(samples.map((sample) => sample.rss / mib));
  const heap = summarizeNumbers(samples.map((sample) => sample.heapUsed / mib));
  const external = summarizeNumbers(samples.map((sample) => sample.external / mib));
  return {
    sampleCount: samples.length,
    rssMiBMedian: rss.p50,
    rssMiBP95: rss.p95,
    rssMiBP99: rss.p99,
    rssMiBMax: rss.worst,
    heapUsedMiBMedian: heap.p50,
    externalMiBMedian: external.p50,
  };
}

function memorySample(
  rssMiB: number,
  heapUsedMiB: number,
  externalMiB: number,
): DensityMemorySample {
  const mib = 1024 * 1024;
  return {
    rss: rssMiB * mib,
    heapTotal: 64 * mib,
    heapUsed: heapUsedMiB * mib,
    external: externalMiB * mib,
    arrayBuffers: externalMiB * mib,
  };
}
