import { ArtifactLimitError } from "../errors";
import { boundedUtf8ByteLength } from "../raster-image";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SnapshotValidationState } from "./serialized";
import { snapshotAggregate, snapshotArray, snapshotRecord } from "./snapshot-values";

const SPREADSHEET_CONFIG_LIMITS = Object.freeze({
  depth: 32,
  nodesEach: 100_000,
  arrayItems: 10_000,
  objectProperties: 1_024,
  stringBytesEach: 1024 * 1024,
  stringBytesEachConfig: 4 * 1024 * 1024,
});

export function validateSnapshotConfig(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
  requireRecord: boolean,
): void {
  const usage = { nodes: 0, stringBytes: 0 };
  canonicalizeConfigValue(value, path, usage, new WeakSet(), 0, requireRecord);
  state.configNodes = snapshotAggregate(
    "spreadsheet snapshot configuration nodes",
    state.configNodes,
    usage.nodes,
    SPREADSHEET_SNAPSHOT_LIMITS.configNodesTotal,
  );
  state.stringBytes = snapshotAggregate(
    "spreadsheet snapshot strings",
    state.stringBytes,
    usage.stringBytes,
    SPREADSHEET_SNAPSHOT_LIMITS.stringBytesTotal,
  );
}

export function normalizeConfigRecord(value: unknown, path: string): Record<string, unknown> {
  return canonicalizeConfigValue(
    value,
    path,
    { nodes: 0, stringBytes: 0 },
    new WeakSet(),
    0,
    true,
  ) as Record<string, unknown>;
}

function canonicalizeConfigValue(
  value: unknown,
  path: string,
  usage: { nodes: number; stringBytes: number },
  seen: WeakSet<object>,
  depth: number,
  requireRecord = false,
): unknown {
  usage.nodes += 1;
  if (usage.nodes > SPREADSHEET_CONFIG_LIMITS.nodesEach) {
    throw new ArtifactLimitError(`${path} nodes`, usage.nodes, SPREADSHEET_CONFIG_LIMITS.nodesEach);
  }
  if (depth > SPREADSHEET_CONFIG_LIMITS.depth) {
    throw new ArtifactLimitError(`${path} depth`, depth, SPREADSHEET_CONFIG_LIMITS.depth);
  }
  if (value === null) {
    if (requireRecord) throw new TypeError(`${path} must be a plain object`);
    return null;
  }
  if (typeof value === "string") {
    if (requireRecord) throw new TypeError(`${path} must be a plain object`);
    const bytes = boundedUtf8ByteLength(value, SPREADSHEET_CONFIG_LIMITS.stringBytesEach);
    if (bytes > SPREADSHEET_CONFIG_LIMITS.stringBytesEach) {
      throw new ArtifactLimitError(
        `${path} UTF-8 bytes`,
        bytes,
        SPREADSHEET_CONFIG_LIMITS.stringBytesEach,
      );
    }
    usage.stringBytes += bytes;
    if (usage.stringBytes > SPREADSHEET_CONFIG_LIMITS.stringBytesEachConfig) {
      throw new ArtifactLimitError(
        `${path} string bytes`,
        usage.stringBytes,
        SPREADSHEET_CONFIG_LIMITS.stringBytesEachConfig,
      );
    }
    return value;
  }
  if (typeof value === "boolean") {
    if (requireRecord) throw new TypeError(`${path} must be a plain object`);
    return value;
  }
  if (typeof value === "number") {
    if (requireRecord) throw new TypeError(`${path} must be a plain object`);
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain only finite numbers`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== "object") {
    throw new TypeError(`${path} must contain only JSON-compatible plain data`);
  }
  if (seen.has(value)) throw new TypeError(`${path} must not contain cycles or shared aliases`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (requireRecord) throw new TypeError(`${path} must be a plain object`);
      const source = snapshotArray(value, path, SPREADSHEET_CONFIG_LIMITS.arrayItems);
      return Object.freeze(
        source.map((item, index) =>
          canonicalizeConfigValue(item, `${path}[${index}]`, usage, seen, depth + 1),
        ),
      );
    }
    const source = snapshotRecord(
      value,
      path,
      [],
      Reflect.ownKeys(value).filter((key): key is string => typeof key === "string"),
    );
    const keys = Object.keys(source).sort();
    if (keys.length > SPREADSHEET_CONFIG_LIMITS.objectProperties) {
      throw new ArtifactLimitError(
        `${path} properties`,
        keys.length,
        SPREADSHEET_CONFIG_LIMITS.objectProperties,
      );
    }
    const output: Record<string, unknown> = {};
    for (const key of keys) {
      const keyBytes = boundedUtf8ByteLength(key, SPREADSHEET_CONFIG_LIMITS.stringBytesEach);
      if (keyBytes === 0 || keyBytes > SPREADSHEET_CONFIG_LIMITS.stringBytesEach) {
        throw new TypeError(`${path} contains an invalid property name`);
      }
      usage.stringBytes += keyBytes;
      if (usage.stringBytes > SPREADSHEET_CONFIG_LIMITS.stringBytesEachConfig) {
        throw new ArtifactLimitError(
          `${path} string bytes`,
          usage.stringBytes,
          SPREADSHEET_CONFIG_LIMITS.stringBytesEachConfig,
        );
      }
      output[key] = canonicalizeConfigValue(source[key], `${path}.${key}`, usage, seen, depth + 1);
    }
    return Object.freeze(output);
  } finally {
    seen.delete(value);
  }
}
