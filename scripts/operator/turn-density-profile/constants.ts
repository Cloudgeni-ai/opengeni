import {
  ACTIVE_SESSION_HISTORY_MAX_JSON_BYTES,
  ACTIVE_SESSION_HISTORY_MAX_JSON_NODES,
  ACTIVE_SESSION_HISTORY_MAX_JSON_PROPERTIES,
  ACTIVE_SESSION_HISTORY_MAX_ROWS,
} from "@opengeni/db";

export const MIB = 1024 * 1024;

export const MAX_ACTIVE_HISTORY_BYTES_PER_TURN = ACTIVE_SESSION_HISTORY_MAX_JSON_BYTES;

export const MAX_INACTIVE_HISTORY_BYTES_PER_TURN = 32 * MIB;

export const MAX_HISTORY_ROW_PAYLOAD_BYTES = 16 * 1024;

export const MIN_HISTORY_ROW_PAYLOAD_BYTES = 512;

export const MAX_HISTORY_ROWS_PER_TURN = 131_072;

export const HISTORY_ROW_OVERHEAD_BYTES = 200;

export const MAX_SYNTHETIC_WORK_BYTES_PER_TURN = 2 * MIB;

export const MAX_WAVES = 10;

export const MAX_PLATEAU_SECONDS = 300;

export const MAX_SAMPLE_COUNT = 100;

export const MAX_SETTLE_DELAY_MS = 60_000;

export const MAX_TIMEOUT_MS = 30 * 60_000;

export const MAX_SYNTHETIC_ITEMS = 1_024;

export const MAX_SYNTHETIC_WAIT_MS = 60_000;

export const MAX_SEED_MANIFEST_BYTES = 64 * 1024;

export const DENSITY_SEED_MANIFEST_ENV = "OPENGENI_DENSITY_SEED_MANIFEST";

export const DENSITY_SEED_REAP_TIMEOUT_MS = 5_000;

export const DEFAULT_DENSITIES = [1, 2, 4, 8, 12, 16, 24, 32] as const;

export const DEFAULT_HISTORY_ROW_PAYLOAD_BYTES = 4 * 1024;

export const DEFAULT_ACTIVE_HISTORY_BYTES = 1 * MIB;

export const DEFAULT_INACTIVE_HISTORY_BYTES = 8 * MIB;

export const DEFAULT_COMPACTION_TAIL_BYTES = 200_000;

export const DEFAULT_DENSITY_WAVES = 3;

export const PRODUCTION_ACTIVE_HISTORY_LIMITS = {
  jsonBytes: ACTIVE_SESSION_HISTORY_MAX_JSON_BYTES,
  rows: ACTIVE_SESSION_HISTORY_MAX_ROWS,
  jsonNodes: ACTIVE_SESSION_HISTORY_MAX_JSON_NODES,
  jsonProperties: ACTIVE_SESSION_HISTORY_MAX_JSON_PROPERTIES,
} as const;

export const SYNTHETIC_SCENARIOS = [
  "streaming",
  "tool-burst",
  "sandbox",
  "fan-out",
  "wait",
  "drain",
] as const;

export const FORCED_COMPACTION_RULE = {
  trigger: "operator",
  scenario: "streaming",
  selectionRule: "turnIndex % 6 === 0",
  expectedCallsPerWave: "ceil(density / 6)",
} as const;

export const MEASUREMENT_ISOLATION = {
  historySetup: "per-wave seed subprocess",
  seedProcessExitedBeforeBaseline: true,
  measuredProcess: "production activity path",
} as const;
