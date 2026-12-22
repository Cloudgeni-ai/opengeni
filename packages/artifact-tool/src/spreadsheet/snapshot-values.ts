import { ArtifactLimitError } from "../errors";
import { boundedUtf8ByteLength } from "../raster-image";
import type { RangeAddress } from "../spreadsheet-address";
import { SPREADSHEET_SNAPSHOT_LIMITS, type SnapshotValidationState } from "./serialized";

export function snapshotRecord(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError(`${path} must be a plain object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key))) {
      throw new TypeError(`${path} contains an unknown property`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`${path}.${key} must be a plain data property`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new TypeError(`${path}.${key} is required`);
  }
  return record;
}

export function snapshotArray(
  value: unknown,
  path: string,
  maximum: number,
  minimum = 0,
): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new TypeError(`${path} must be an array`);
  }
  snapshotLimit(`${path} length`, value.length, maximum);
  if (value.length < minimum) throw new TypeError(`${path} must contain ${minimum} items`);
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== value.length + 1 || ownKeys.some((key) => typeof key === "symbol")) {
    throw new TypeError(`${path} must be a dense plain array`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`${path}[${index}] must be a plain data element`);
    }
  }
  return value;
}

export function snapshotId(
  value: unknown,
  path: string,
  prefix: "ws" | "tb" | "ch" | "sp" | "th",
  state: SnapshotValidationState,
): string {
  const id = snapshotString(value, path, state, true);
  if (!id.startsWith(`${prefix}/`) || id.length === prefix.length + 1) {
    throw new Error(`${path} must use the ${prefix}/ object-id namespace`);
  }
  if (state.ids.has(id)) throw new Error(`${path} duplicates another object id`);
  state.ids.add(id);
  return id;
}

export function snapshotString(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
  nonEmpty = false,
): string {
  return snapshotStringWithLimit(
    value,
    path,
    state,
    SPREADSHEET_SNAPSHOT_LIMITS.stringBytesEach,
    nonEmpty,
  );
}

function snapshotStringWithLimit(
  value: unknown,
  path: string,
  state: SnapshotValidationState,
  maximum: number,
  nonEmpty = false,
): string {
  if (typeof value !== "string") throw new TypeError(`${path} must be a string`);
  if (nonEmpty && value.length === 0) throw new TypeError(`${path} must not be empty`);
  const bytes = boundedUtf8Bytes(value, maximum, path);
  state.stringBytes = snapshotAggregate(
    "spreadsheet snapshot string bytes",
    state.stringBytes,
    bytes,
    SPREADSHEET_SNAPSHOT_LIMITS.stringBytesTotal,
  );
  return value;
}

export function boundedUtf8Bytes(value: string, maximum: number, label: string): number {
  const bytes = boundedUtf8ByteLength(value, maximum);
  if (bytes > maximum) {
    throw new ArtifactLimitError(`${label} UTF-8 bytes`, bytes, maximum);
  }
  return bytes;
}

export function snapshotAggregate(
  label: string,
  current: number,
  added: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(added) || added < 0 || current > Number.MAX_SAFE_INTEGER - added) {
    throw new ArtifactLimitError(label, Number.MAX_SAFE_INTEGER, maximum);
  }
  const total = current + added;
  snapshotLimit(label, total, maximum);
  return total;
}

export function snapshotLimit(label: string, actual: number, maximum: number): void {
  if (actual > maximum) throw new ArtifactLimitError(label, actual, maximum);
}

export function snapshotInteger(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new TypeError(`${path} must be an integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}

export function snapshotFiniteNumber(
  value: unknown,
  path: string,
  options: {
    positive?: boolean;
    nonNegative?: boolean;
    minimum?: number;
    maximum?: number;
  } = {},
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${path} must be a finite number`);
  }
  if (options.positive && value <= 0) throw new TypeError(`${path} must be positive`);
  if (options.nonNegative && value < 0) throw new TypeError(`${path} must be non-negative`);
  if (options.minimum !== undefined && value < options.minimum) {
    throw new TypeError(`${path} must be at least ${options.minimum}`);
  }
  if (options.maximum !== undefined && value > options.maximum) {
    throw new TypeError(`${path} must not exceed ${options.maximum}`);
  }
  return value;
}

export function snapshotBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new TypeError(`${path} must be a boolean`);
  return value;
}

export function snapshotEnum(value: unknown, path: string, allowed: readonly string[]): string {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new TypeError(`${path} must be one of: ${allowed.join(", ")}`);
  }
  return value;
}

export function snapshotRangeKey(range: RangeAddress): string {
  return `${range.row}:${range.col}:${range.rowCount}:${range.colCount}`;
}
