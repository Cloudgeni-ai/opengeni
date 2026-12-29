import type { Settings } from "@opengeni/config";
import {
  DEFAULT_ACTIVE_HISTORY_BYTES,
  DEFAULT_COMPACTION_TAIL_BYTES,
  DEFAULT_DENSITIES,
  DEFAULT_DENSITY_WAVES,
  DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
  DEFAULT_INACTIVE_HISTORY_BYTES,
  MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
  MAX_HISTORY_ROW_PAYLOAD_BYTES,
  MAX_INACTIVE_HISTORY_BYTES_PER_TURN,
  MAX_PLATEAU_SECONDS,
  MAX_SAMPLE_COUNT,
  MAX_SETTLE_DELAY_MS,
  MAX_SYNTHETIC_ITEMS,
  MAX_SYNTHETIC_WAIT_MS,
  MAX_SYNTHETIC_WORK_BYTES_PER_TURN,
  MAX_TIMEOUT_MS,
  MAX_WAVES,
  MIN_HISTORY_ROW_PAYLOAD_BYTES,
} from "./constants";
import { historyRowShape } from "./history";
import type { DensityProfileConfig } from "./types";

/**
 * Parse the allowed density candidates. The default is intentionally the exact
 * capacity sweep; custom profiles may select/reorder those candidates but may not
 * silently introduce a density that the release gate does not understand.
 */
export function parseDensitySweep(raw?: string): number[] {
  if (raw === undefined || raw.trim() === "") return [...DEFAULT_DENSITIES];

  const allowed = new Set<number>(DEFAULT_DENSITIES);
  const values = raw.split(",").map((part) => {
    const value = Number(part.trim());
    if (!Number.isSafeInteger(value) || !allowed.has(value)) {
      throw new Error(
        `OPENGENI_DENSITY_SWEEP must contain only ${DEFAULT_DENSITIES.join("/")}; got ${part}`,
      );
    }
    return value;
  });
  if (values.length === 0 || new Set(values).size !== values.length) {
    throw new Error("OPENGENI_DENSITY_SWEEP must contain each selected density at most once");
  }
  return values;
}

export function profileConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): DensityProfileConfig {
  const activeHistoryBytes = boundedPositiveInteger(
    env,
    "OPENGENI_DENSITY_ACTIVE_HISTORY_BYTES",
    DEFAULT_ACTIVE_HISTORY_BYTES,
    MAX_ACTIVE_HISTORY_BYTES_PER_TURN,
  );
  const inactiveHistoryBytes = boundedNonnegativeInteger(
    env,
    "OPENGENI_DENSITY_INACTIVE_HISTORY_BYTES",
    DEFAULT_INACTIVE_HISTORY_BYTES,
    MAX_INACTIVE_HISTORY_BYTES_PER_TURN,
  );
  const compactionTailBytes = boundedPositiveInteger(
    env,
    "OPENGENI_DENSITY_COMPACTION_TAIL_BYTES",
    Math.min(DEFAULT_COMPACTION_TAIL_BYTES, activeHistoryBytes),
    activeHistoryBytes,
  );
  const historyRowPayloadBytes = boundedIntegerRange(
    env,
    "OPENGENI_DENSITY_HISTORY_ROW_PAYLOAD_BYTES",
    DEFAULT_HISTORY_ROW_PAYLOAD_BYTES,
    MIN_HISTORY_ROW_PAYLOAD_BYTES,
    MAX_HISTORY_ROW_PAYLOAD_BYTES,
  );
  historyRowShape(
    activeHistoryBytes,
    inactiveHistoryBytes,
    historyRowPayloadBytes,
    compactionTailBytes,
  );

  const targetMiBPerTurn = positiveNumberFromEnv(env, "OPENGENI_DENSITY_TARGET_MIB_PER_TURN", 50);
  const hardLimitMiBPerTurn = positiveNumberFromEnv(
    env,
    "OPENGENI_DENSITY_HARD_LIMIT_MIB_PER_TURN",
    100,
  );
  if (targetMiBPerTurn > hardLimitMiBPerTurn) {
    throw new Error(
      "OPENGENI_DENSITY_TARGET_MIB_PER_TURN must not exceed OPENGENI_DENSITY_HARD_LIMIT_MIB_PER_TURN",
    );
  }

  return {
    densities: parseDensitySweep(env.OPENGENI_DENSITY_SWEEP),
    waves: boundedPositiveInteger(env, "OPENGENI_DENSITY_WAVES", DEFAULT_DENSITY_WAVES, MAX_WAVES),
    activeHistoryBytes,
    inactiveHistoryBytes,
    compactionTailBytes,
    historyRowPayloadBytes,
    plateauSeconds: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_PLATEAU_SECONDS",
      15,
      MAX_PLATEAU_SECONDS,
    ),
    plateauSampleIntervalMs: boundedIntegerRange(
      env,
      "OPENGENI_DENSITY_PLATEAU_SAMPLE_INTERVAL_MS",
      500,
      100,
      60_000,
    ),
    baselineSamples: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_BASELINE_SAMPLES",
      5,
      MAX_SAMPLE_COUNT,
    ),
    settledSamples: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SETTLED_SAMPLES",
      5,
      MAX_SAMPLE_COUNT,
    ),
    settleDelayMs: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SETTLE_DELAY_MS",
      1_000,
      MAX_SETTLE_DELAY_MS,
    ),
    timeoutMs: boundedPositiveInteger(env, "OPENGENI_DENSITY_TIMEOUT_MS", 300_000, MAX_TIMEOUT_MS),
    targetMiBPerTurn,
    hardLimitMiBPerTurn,
    syntheticWorkBytes: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SYNTHETIC_WORK_BYTES",
      256 * 1024,
      MAX_SYNTHETIC_WORK_BYTES_PER_TURN,
    ),
    syntheticToolBurst: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SYNTHETIC_TOOL_BURST",
      6,
      MAX_SYNTHETIC_ITEMS,
    ),
    syntheticFanOut: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SYNTHETIC_FAN_OUT",
      4,
      MAX_SYNTHETIC_ITEMS,
    ),
    syntheticWaitMs: boundedIntegerRange(
      env,
      "OPENGENI_DENSITY_SYNTHETIC_WAIT_MS",
      10,
      0,
      MAX_SYNTHETIC_WAIT_MS,
    ),
    syntheticDrainSteps: boundedPositiveInteger(
      env,
      "OPENGENI_DENSITY_SYNTHETIC_DRAIN_STEPS",
      4,
      MAX_SYNTHETIC_ITEMS,
    ),
    ...(env.OPENGENI_DENSITY_ARTIFACT_PATH
      ? { artifactPath: env.OPENGENI_DENSITY_ARTIFACT_PATH }
      : {}),
  };
}

export function densityProfileSettings(
  productionSettings: Settings,
  densityMcpUrl: string,
): Settings {
  return {
    ...productionSettings,
    environment: `${productionSettings.environment}-density-profile`,
    billingMode: "disabled",
    entitlementsMode: "none",
    usageLimitsMode: "none",
    openaiProvider: "openai",
    openaiApiKey: undefined,
    openaiModel: "scripted-density-model",
    openaiAllowedModels: "scripted-density-model",
    modelPricingJson: JSON.stringify({
      "scripted-density-model": {
        inputMicrosPerMillionTokens: 0,
        outputMicrosPerMillionTokens: 0,
      },
    }),
    modelProvidersJson: "[]",
    opengeniMcpUrl: densityMcpUrl,
    mcpServers: [
      {
        id: "opengeni",
        name: "Opengeni density profile",
        url: densityMcpUrl,
        cacheToolsList: false,
      },
    ],
    codexSubscriptionEnabled: false,
    webSearchEnabled: false,
    sandboxBackend: "none",
    sandboxOwnershipEnabled: false,
    sandboxLazyProvisionEnabled: false,
    sandboxDesktopEnabled: false,
    recordingEnabled: false,
    workspaceCaptureEnabled: false,
    integrationsEnabled: false,
  };
}

function positiveIntegerFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const value = integerFromEnv(env, name, fallback);
  if (value <= 0) throw new Error(`${name} must be greater than zero`);
  return value;
}

function nonnegativeIntegerFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const value = integerFromEnv(env, name, fallback);
  if (value < 0) throw new Error(`${name} must not be negative`);
  return value;
}

function boundedPositiveInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const value = positiveIntegerFromEnv(env, name, fallback);
  if (value > maximum) throw new Error(`${name} must be at most ${maximum}`);
  return value;
}

function boundedNonnegativeInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const value = nonnegativeIntegerFromEnv(env, name, fallback);
  if (value > maximum) throw new Error(`${name} must be at most ${maximum}`);
  return value;
}

function boundedIntegerRange(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = integerFromEnv(env, name, fallback);
  if (value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function integerFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be a safe integer`);
  return value;
}

function positiveNumberFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}
