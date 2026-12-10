import { randomFillSync } from "node:crypto";

/**
 * An RFC 9562 version 7 UUID: 48 bits of Unix milliseconds, then 74 random
 * bits. It is a plain `uuid` value, so readers and constraints cannot tell it
 * from the random version 4 ids already stored next to it.
 *
 * Use it for the primary keys of append-only tables written on every turn
 * (session events, history items, usage events, model call facts). A random
 * key sends every insert to a random leaf of each index keyed on it, so the
 * whole index has to stay in memory or each insert reads a page from disk, and
 * the first change to each of those pages after a checkpoint writes a full
 * page image to the WAL. Time-ordered keys land on the right edge of the
 * index, which stays cached, and touch a handful of pages per checkpoint.
 */
export function timeOrderedUuid(nowMs: number = Date.now()): string {
  const bytes = randomFillSync(new Uint8Array(16));
  const ms = Math.max(0, Math.floor(nowMs));
  const high = Math.floor(ms / 2 ** 16);
  bytes[0] = (high >>> 24) & 0xff;
  bytes[1] = (high >>> 16) & 0xff;
  bytes[2] = (high >>> 8) & 0xff;
  bytes[3] = high & 0xff;
  bytes[4] = (ms >>> 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
