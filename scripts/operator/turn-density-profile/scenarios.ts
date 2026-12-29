import type { Settings } from "@opengeni/config";
import { ScriptedModel, type ScriptedModelStep } from "@opengeni/testing/scripted-model";
import { FORCED_COMPACTION_RULE, SYNTHETIC_SCENARIOS } from "./constants";
import type { DensityProfileConfig, SyntheticScenario, SyntheticWork } from "./types";

/** Selects a stable mix rather than running every turn through one path. */
export function scenarioForTurn(turnIndex: number): SyntheticScenario {
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 0) {
    throw new Error(`turnIndex must be a nonnegative safe integer; got ${turnIndex}`);
  }
  return SYNTHETIC_SCENARIOS[turnIndex % SYNTHETIC_SCENARIOS.length]!;
}

/** Force the real pre-turn compaction path on one stable scenario per cycle. */
export function shouldForceCompactionForTurn(turnIndex: number): boolean {
  return scenarioForTurn(turnIndex) === FORCED_COMPACTION_RULE.scenario;
}

export function expectedCompactionCallsForDensity(density: number): number {
  if (!Number.isSafeInteger(density) || density < 1) {
    throw new Error(`density must be a positive safe integer; got ${density}`);
  }
  return Math.ceil(density / SYNTHETIC_SCENARIOS.length);
}

export function createDensityModel(expected: number, config: DensityProfileConfig) {
  return new (class {
    readonly allStarted: Promise<void>;
    compactionCalls = 0;
    private started = 0;
    private resolveAllStarted!: () => void;
    private readonly gate: Promise<void>;
    private resolveGate!: () => void;
    private released = false;
    private readonly activeWork = new Set<SyntheticWork>();
    private readonly delegate: ScriptedModel;
    private readonly forcedTurnIndexes: number[];
    private readonly ordinaryTurnIndexes: number[];
    private forcedArrivals = 0;
    private ordinaryArrivals = 0;

    constructor() {
      this.allStarted = new Promise((resolve) => {
        this.resolveAllStarted = resolve;
      });
      this.gate = new Promise((resolve) => {
        this.resolveGate = resolve;
      });
      this.delegate = new ScriptedModel([syntheticModelStep()]);
      const turnIndexes = Array.from({ length: expected }, (_, index) => index);
      this.forcedTurnIndexes = turnIndexes.filter(shouldForceCompactionForTurn);
      this.ordinaryTurnIndexes = turnIndexes.filter(
        (turnIndex) => !shouldForceCompactionForTurn(turnIndex),
      );
    }

    async getResponse(request: Parameters<ScriptedModel["getResponse"]>[0]) {
      await this.arrive(request, "ordinary");
      return await this.delegate.getResponse(request);
    }

    async *getStreamedResponse(request: Parameters<ScriptedModel["getStreamedResponse"]>[0]) {
      await this.arrive(request, "ordinary");
      yield* this.delegate.getStreamedResponse(request);
    }

    readonly summarizeForCompaction = async (
      _settings: Settings,
      input: Array<Record<string, unknown>>,
    ): Promise<string> => {
      this.compactionCalls += 1;
      await this.arrive({ input }, "forced-compaction");
      return "Deterministic bounded density-profile context summary.";
    };

    release(): void {
      if (this.released) return;
      this.released = true;
      this.resolveGate();
    }

    clearRequests(): void {
      this.delegate.requests.length = 0;
    }

    private async arrive(request: { input?: unknown }, path: "ordinary" | "forced-compaction") {
      // A proactive compaction call is the first memory boundary for a
      // pathological history. After that boundary is released, the same turn's
      // main model call must pass through instead of counting as a second turn.
      if (this.released) {
        void request.input;
        return;
      }
      if (this.started >= expected) {
        throw new Error(`Density model received more than ${expected} model calls`);
      }
      const turnIndex =
        path === "forced-compaction"
          ? this.forcedTurnIndexes[this.forcedArrivals++]
          : this.ordinaryTurnIndexes[this.ordinaryArrivals++];
      if (turnIndex === undefined) {
        throw new Error(`Density model received an unexpected ${path} arrival`);
      }
      this.started += 1;
      const work = syntheticWorkForTurn(turnIndex, config);
      this.activeWork.add(work);
      if (work.waitBeforeGateMs > 0) await Bun.sleep(work.waitBeforeGateMs);
      if (this.started === expected) this.resolveAllStarted();
      await this.gate;
      if (config.testNeverSettleAfterGate && turnIndex === 0) {
        await new Promise<void>(() => undefined);
      }
      await work.release();
      this.activeWork.delete(work);
      // Keep the request live until the gate and synthetic drain have both
      // completed. This mirrors the real worker's in-flight model input lease.
      void request.input;
    }
  })();
}

function syntheticModelStep(): ScriptedModelStep {
  return {
    chunks: ["density ", "profile ", "synthetic ", "stream"],
    outputText: "density profile synthetic stream",
    inputTokens: 200_000,
  };
}

function syntheticWorkForTurn(turnIndex: number, config: DensityProfileConfig): SyntheticWork {
  const scenario = scenarioForTurn(turnIndex);
  const buffers: Uint8Array[] = [];
  const retained: unknown[] = [];
  const pending: Array<Promise<void>> = [];
  const resolvePending: Array<() => void> = [];
  const bytesPerBuffer = Math.max(1, Math.floor(config.syntheticWorkBytes / 2));

  const allocate = (count: number): void => {
    for (let index = 0; index < count; index += 1) {
      const buffer = new Uint8Array(bytesPerBuffer);
      buffer.fill((turnIndex + index) % 251);
      buffers.push(buffer);
    }
  };

  switch (scenario) {
    case "streaming":
      allocate(1);
      retained.push({
        streamChunks: ["delta-1", "delta-2", "delta-3"],
        buffers,
      });
      break;
    case "tool-burst":
      allocate(2);
      retained.push({
        toolCalls: Array.from({ length: config.syntheticToolBurst }, (_, index) => ({
          callId: `density-tool-${turnIndex}-${index}`,
          name: "synthetic_tool",
          arguments: { index, bounded: true },
        })),
        toolOutputs: Array.from({ length: config.syntheticToolBurst }, (_, index) => ({
          callId: `density-tool-${turnIndex}-${index}`,
          outputBytes: bytesPerBuffer,
        })),
        buffers,
      });
      break;
    case "sandbox":
      allocate(2);
      retained.push({
        sandboxManifest: { backend: "none", root: "/workspace", bounded: true },
        sandboxOps: ["exec", "read", "write", "drain"],
        buffers,
      });
      break;
    case "fan-out":
      allocate(1);
      for (let index = 0; index < config.syntheticFanOut; index += 1) {
        pending.push(Promise.resolve().then(() => undefined));
      }
      retained.push({ fanOut: Promise.all(pending), buffers });
      break;
    case "wait":
      allocate(1);
      retained.push({ waitMs: config.syntheticWaitMs, buffers });
      break;
    case "drain":
      allocate(1);
      for (let index = 0; index < config.syntheticDrainSteps; index += 1) {
        pending.push(
          new Promise<void>((resolve) => {
            resolvePending.push(resolve);
          }),
        );
      }
      retained.push({ drainSteps: config.syntheticDrainSteps, buffers });
      break;
  }

  return {
    waitBeforeGateMs: scenario === "wait" ? config.syntheticWaitMs : 0,
    release: async () => {
      for (const resolve of resolvePending) resolve();
      await Promise.all(pending);
      retained.length = 0;
      buffers.length = 0;
    },
  };
}

export function syntheticAllocatedWorkBytesByScenario(
  configuredBytes: number,
): Record<SyntheticScenario, number> {
  const bytesPerBuffer = Math.max(1, Math.floor(configuredBytes / 2));
  return {
    streaming: bytesPerBuffer,
    "tool-burst": bytesPerBuffer * 2,
    sandbox: bytesPerBuffer * 2,
    "fan-out": bytesPerBuffer,
    wait: bytesPerBuffer,
    drain: bytesPerBuffer,
  };
}
