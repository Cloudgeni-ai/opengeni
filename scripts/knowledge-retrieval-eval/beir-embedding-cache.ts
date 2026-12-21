/**
 * An on-disk cache of embeddings for the BEIR eval, outside the repository
 * (default `~/.cache/opengeni-knowledge-eval/`). Each text is embedded once at
 * full size and stored as float16; smaller sizes are cut from it.
 *
 * text-embedding-3 vectors may be shortened: the first d values, scaled back
 * to unit length, are what the provider returns when asked for d dimensions.
 * So one paid embedding serves the 3,072, 1,536 and 1,024 runs.
 *
 * Layout: `<dir>/<model>-<dims>/<shard>.keys` holds 32-byte SHA-256 keys and
 * `<shard>.f16` the vectors in the same order, little-endian float16. A write
 * appends the vector before its key, so a cut-off write leaves no key without
 * its vector. A shard counts only records that have both, and both files are
 * cut back to those records when the cache opens and before every append: the
 * bytes of a cut-off write are removed, so the next record's key can never be
 * matched with an orphaned vector.
 *
 * One process at a time: an open cache holds an exclusive lock on
 * `<dir>/<model>-<dims>/lock.sqlite` until `close()`, and a second open of the
 * same directory fails at once. Each open keeps its own index and record
 * counts, so two writers would truncate each other's records. SQLite holds the
 * lock through the operating system, so a killed run leaves no stale lock.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";

/** IEEE 754 binary32 to binary16 bits, rounding to nearest even. */
export function float32ToFloat16Bits(value: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value);
  const bits = view.getUint32(0);
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  let mantissa = bits & 0x7fffff;
  if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
  const unbiased = exponent - 127 + 15;
  if (unbiased >= 0x1f) return sign | 0x7c00;
  if (unbiased <= 0) {
    if (unbiased < -10) return sign;
    mantissa |= 0x800000;
    const shift = 14 - unbiased;
    let half = mantissa >>> shift;
    const remainder = mantissa & ((1 << shift) - 1);
    const midpoint = 1 << (shift - 1);
    if (remainder > midpoint || (remainder === midpoint && half & 1)) half += 1;
    return sign | half;
  }
  let half = (unbiased << 10) | (mantissa >>> 13);
  const remainder = mantissa & 0x1fff;
  if (remainder > 0x1000 || (remainder === 0x1000 && half & 1)) half += 1;
  return sign | half;
}

export function float16BitsToFloat32(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >>> 10) & 0x1f;
  const mantissa = bits & 0x3ff;
  if (exponent === 0) return sign * mantissa * 2 ** -24;
  if (exponent === 0x1f) return mantissa ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
}

export function encodeFloat16(vector: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(vector.length * 2);
  const view = new DataView(bytes.buffer);
  vector.forEach((value, index) => view.setUint16(index * 2, float32ToFloat16Bits(value), true));
  return bytes;
}

export function decodeFloat16(bytes: Uint8Array, dimensions = bytes.length / 2): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dimensions);
  for (let index = 0; index < dimensions; index += 1)
    out[index] = float16BitsToFloat32(view.getUint16(index * 2, true));
  return out;
}

/** The first `dimensions` values, scaled to unit length. */
export function truncateAndNormalize(vector: ArrayLike<number>, dimensions: number): Float32Array {
  if (dimensions > vector.length)
    throw new Error(`cannot cut ${dimensions} dimensions from a vector of ${vector.length}`);
  const out = new Float32Array(dimensions);
  let norm = 0;
  for (let index = 0; index < dimensions; index += 1) {
    out[index] = vector[index]!;
    norm += vector[index]! * vector[index]!;
  }
  norm = Math.sqrt(norm);
  if (!(norm > 0)) throw new Error("cannot normalize a zero vector");
  for (let index = 0; index < dimensions; index += 1) out[index]! /= norm;
  return out;
}

/** The cache key of one text for one model: SHA-256 of the model's length, the model and the text. */
export function cacheKey(model: string, text: string): string {
  return createHash("sha256").update(`${model.length}:${model}:`).update(text).digest("hex");
}

export class EmbeddingCache {
  private readonly directory: string;
  private readonly index = new Map<string, { shard: number; record: number }>();
  private readonly counts = new Array<number>(256).fill(0);
  private readonly descriptors = new Map<number, number>();
  private readonly recordBytes: number;
  private lock: Database | null;

  constructor(
    root: string,
    readonly model: string,
    readonly dimensions: number,
  ) {
    this.directory = join(root, `${model.replace(/[^A-Za-z0-9._-]/g, "_")}-${dimensions}`);
    this.recordBytes = dimensions * 2;
    mkdirSync(this.directory, { recursive: true });
    this.lock = lockDirectory(this.directory);
    try {
      this.load();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private load(): void {
    for (let shard = 0; shard < 256; shard += 1) {
      const keysPath = this.path(shard, "keys");
      const vectorsPath = this.path(shard, "f16");
      if (!existsSync(keysPath) || !existsSync(vectorsPath)) continue;
      const keys = readFileSync(keysPath);
      const records = Math.min(
        Math.floor(keys.length / 32),
        Math.floor(statSync(vectorsPath).size / this.recordBytes),
      );
      for (let record = 0; record < records; record += 1)
        this.index.set(keys.subarray(record * 32, record * 32 + 32).toString("hex"), {
          shard,
          record,
        });
      this.counts[shard] = records;
      this.repair(shard);
    }
  }

  get size(): number {
    return this.index.size;
  }

  has(key: string): boolean {
    return this.index.has(key);
  }

  /** The stored vector cut to `dimensions` and normalized, or null. */
  get(key: string, dimensions = this.dimensions): Float32Array | null {
    const at = this.index.get(key);
    if (!at) return null;
    let descriptor = this.descriptors.get(at.shard);
    if (descriptor === undefined) {
      descriptor = openSync(this.path(at.shard, "f16"), "r");
      this.descriptors.set(at.shard, descriptor);
    }
    const bytes = new Uint8Array(this.recordBytes);
    const read = readSync(descriptor, bytes, 0, this.recordBytes, at.record * this.recordBytes);
    if (read !== this.recordBytes) throw new Error(`short read from the embedding cache`);
    return truncateAndNormalize(decodeFloat16(bytes), dimensions);
  }

  /** Stores vectors of full size. A key already stored is left as it is. */
  putMany(items: readonly { key: string; vector: readonly number[] }[]): void {
    if (!this.lock) throw new Error("the embedding cache is closed");
    const byShard = new Map<number, { key: string; vector: readonly number[] }[]>();
    for (const item of items) {
      if (this.index.has(item.key)) continue;
      if (item.vector.length !== this.dimensions)
        throw new Error(`expected ${this.dimensions} dimensions, got ${item.vector.length}`);
      const shard = Number.parseInt(item.key.slice(0, 2), 16);
      const list = byShard.get(shard);
      if (list) list.push(item);
      else byShard.set(shard, [item]);
    }
    for (const [shard, list] of byShard) {
      const unique = [...new Map(list.map((item) => [item.key, item])).values()];
      const vectors = new Uint8Array(unique.length * this.recordBytes);
      unique.forEach((item, position) =>
        vectors.set(encodeFloat16(item.vector), position * this.recordBytes),
      );
      this.repair(shard);
      appendFileSync(this.path(shard, "f16"), vectors);
      appendFileSync(
        this.path(shard, "keys"),
        Buffer.concat(unique.map((item) => Buffer.from(item.key, "hex"))),
      );
      for (const item of unique) {
        this.index.set(item.key, { shard, record: this.counts[shard]! });
        this.counts[shard]! += 1;
      }
    }
  }

  /** Closes the files and releases the directory for another run. */
  close(): void {
    for (const descriptor of this.descriptors.values()) closeSync(descriptor);
    this.descriptors.clear();
    this.lock?.close();
    this.lock = null;
  }

  /**
   * Cuts both files of a shard back to its complete records, removing what a
   * cut-off write left behind (a vector without its key, or part of either).
   */
  private repair(shard: number): void {
    const records = this.counts[shard]!;
    for (const [extension, bytes] of [
      ["keys", records * 32],
      ["f16", records * this.recordBytes],
    ] as const) {
      const file = this.path(shard, extension);
      if (existsSync(file) && statSync(file).size > bytes) truncateSync(file, bytes);
    }
  }

  private path(shard: number, extension: "keys" | "f16"): string {
    return join(this.directory, `${shard.toString(16).padStart(2, "0")}.${extension}`);
  }
}

/** Takes the directory's exclusive lock, or fails when another open cache holds it. */
function lockDirectory(directory: string): Database {
  const path = join(directory, "lock.sqlite");
  const lock = new Database(path, { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new Error(
        `The embedding cache ${directory} is in use by another run. Wait for it to finish, or give this run its own --cache-dir.`,
        { cause: error },
      );
    throw error;
  }
}
