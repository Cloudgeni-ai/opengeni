import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

/**
 * Reading a `git-receive-pack` request well enough to tell an ordinary push
 * from a branch deletion or a force push, and to answer with Git's own
 * per-ref rejection when a push must wait for approval.
 */

export const ZERO_OID = "0000000000000000000000000000000000000000";

export type ReceivePackCommand = {
  oldOid: string;
  newOid: string;
  ref: string;
};

export type ReceivePackRequest = {
  commands: ReceivePackCommand[];
  capabilities: string[];
  /** Offset of the pack (or end of input when the push sends none). */
  packOffset: number;
};

const OID_PATTERN = /^[0-9a-f]{40}$/u;
/** Largest object the pack scan inflates. */
const MAX_INFLATED_OBJECT_BYTES = 64 * 1024 * 1024;
/** Most the pack scan inflates in all, so many compressible objects cannot stall it. */
const MAX_SCANNED_BYTES = 1024 * 1024 * 1024;
/** What reading any object counts for at least, so many empty ones are not free. */
const MIN_SCANNED_OBJECT_BYTES = 4096;
/** Most commit text the pack scan rebuilds, and so holds, in all. */
const MAX_COMMIT_BYTES = 256 * 1024 * 1024;
/** What remembering one parent counts for, so commits with many are not cheap. */
const PARENT_LINK_BYTES = 256;
/** What each byte of a delta counts for: one instruction can cost more than it writes. */
const DELTA_BYTE_COST = 8;
/** How much of a commit is read for its parents. */
const MAX_COMMIT_HEADER_BYTES = 64 * 1024;
/** How long reading a push works before it lets other requests run. */
const SCAN_SLICE_MS = 10;

/** Returns to the event loop once the caller has worked for a slice. */
export function eventLoopYielder(): () => Promise<void> | undefined {
  let sliceStart = performance.now();
  return () => {
    if (performance.now() - sliceStart < SCAN_SLICE_MS) return undefined;
    return new Promise((resolve) => {
      setImmediate(() => {
        sliceStart = performance.now();
        resolve();
      });
    });
  };
}

function readPktLine(
  body: Buffer,
  offset: number,
): { payload: Buffer | null; next: number } | null {
  if (offset + 4 > body.length) return null;
  const header = body.toString("latin1", offset, offset + 4);
  if (!/^[0-9a-f]{4}$/iu.test(header)) return null;
  const length = Number.parseInt(header, 16);
  if (length === 0) return { payload: null, next: offset + 4 };
  if (length < 4 || offset + length > body.length) return null;
  return { payload: body.subarray(offset + 4, offset + length), next: offset + length };
}

/**
 * Parse the command list at the start of a receive-pack request. Null when it
 * is not one.
 *
 * Read as Git's own receive-pack reads it: a push from a shallow clone (the
 * way managed sandboxes clone) lists its `shallow <oid>` lines first, so the
 * capabilities, after a NUL, are on the first command line rather than the
 * first line. A push can update very many refs, so other requests run while
 * it is read.
 */
export async function parseReceivePackRequest(
  body: Uint8Array,
): Promise<ReceivePackRequest | null> {
  const commands: ReceivePackCommand[] = [];
  const capabilities = new Set<string>();
  const yieldIfDue = eventLoopYielder();
  const data = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  let offset = 0;
  for (;;) {
    const pause = yieldIfDue();
    if (pause) await pause;
    const line = readPktLine(data, offset);
    if (!line) return null;
    offset = line.next;
    if (line.payload === null) break;
    let text = line.payload.toString("utf8");
    if (text.endsWith("\n")) text = text.slice(0, -1);
    if (text.startsWith("shallow ")) continue;
    const nul = text.indexOf("\0");
    if (nul >= 0) {
      for (const capability of text.slice(nul + 1).split(" ")) {
        if (capability.length > 0) capabilities.add(capability);
      }
      text = text.slice(0, nul);
    }
    if (text === "push-cert") return null;
    const [oldOid, newOid, ref, ...extra] = text.split(" ");
    if (!oldOid || !newOid || !ref || extra.length > 0) return null;
    if (!OID_PATTERN.test(oldOid) || !OID_PATTERN.test(newOid)) return null;
    commands.push({ oldOid, newOid, ref });
  }
  if (capabilities.has("push-options")) {
    for (;;) {
      const pause = yieldIfDue();
      if (pause) await pause;
      const line = readPktLine(data, offset);
      if (!line) break;
      offset = line.next;
      if (line.payload === null) break;
    }
  }
  return { commands, capabilities: [...capabilities], packOffset: offset };
}

function pktLine(text: string | Uint8Array): Buffer {
  const payload = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
  return Buffer.concat([
    Buffer.from((payload.length + 4).toString(16).padStart(4, "0"), "latin1"),
    payload,
  ]);
}

function sanitizeReason(reason: string): string {
  return reason.replace(/[\r\n\0]+/gu, " ").slice(0, 400);
}

/**
 * Git's own answer refusing every ref of a push, so `git push` prints
 * `! [remote rejected] <ref> (<reason>)` and `remote: <message>` lines.
 * Other requests run while it is written.
 */
export async function receivePackRejection(
  request: ReceivePackRequest,
  reasonFor: (ref: string) => string,
  messages: string[] = [],
): Promise<Buffer> {
  const yieldIfDue = eventLoopYielder();
  const lines: Buffer[] = [pktLine("unpack ok\n")];
  for (const command of request.commands) {
    const pause = yieldIfDue();
    if (pause) await pause;
    lines.push(pktLine(`ng ${command.ref} ${sanitizeReason(reasonFor(command.ref))}\n`));
  }
  lines.push(Buffer.from("0000", "latin1"));
  const report = Buffer.concat(lines);
  const sideBand =
    request.capabilities.includes("side-band-64k") || request.capabilities.includes("side-band");
  if (!sideBand) return report;
  const chunkSize = request.capabilities.includes("side-band-64k") ? 65515 : 995;
  const parts: Buffer[] = [];
  for (const message of messages) {
    parts.push(pktLine(Buffer.concat([Buffer.from([2]), Buffer.from(`${message}\n`, "utf8")])));
  }
  for (let start = 0; start < report.length; start += chunkSize) {
    parts.push(
      pktLine(Buffer.concat([Buffer.from([1]), report.subarray(start, start + chunkSize)])),
    );
  }
  parts.push(Buffer.from("0000", "latin1"));
  return Buffer.concat(parts);
}

/** How much earlier response text a match may span across packets. */
const RECEIVE_PACK_HINT_SCAN_TAIL_CHARS = 1024;

/**
 * Pass a receive-pack response through unchanged and, when its text matches
 * `pattern`, add `message()` as `remote:` lines just before its end. Only a
 * side-band response can carry such lines; anything else, or a body that
 * stops looking like pkt-lines, passes through untouched. `pattern` must not
 * be global or sticky.
 */
export function withReceivePackHint(
  body: ReadableStream<Uint8Array>,
  pattern: RegExp,
  message: () => string | null,
): ReadableStream<Uint8Array> {
  let pending: Buffer = Buffer.alloc(0);
  let passThrough = false;
  let sideBand: boolean | null = null;
  let matched = false;
  let hinted = false;
  const tails = new Map<number, string>();
  const scan = (band: number, payload: Uint8Array) => {
    if (matched) return;
    const text = (tails.get(band) ?? "") + Buffer.from(payload).toString("latin1");
    if (pattern.test(text)) matched = true;
    else tails.set(band, text.slice(-RECEIVE_PACK_HINT_SCAN_TAIL_CHARS));
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (passThrough) {
          controller.enqueue(chunk);
          return;
        }
        pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        while (pending.length >= 4) {
          const header = pending.subarray(0, 4).toString("latin1");
          const length = /^[0-9a-fA-F]{4}$/u.test(header) ? Number.parseInt(header, 16) : -1;
          if (length === 0) {
            // The end of a side-band response: the hint goes just before it.
            if (matched && sideBand && !hinted) {
              hinted = true;
              const text = message();
              if (text) {
                for (const line of text.split("\n")) {
                  controller.enqueue(
                    pktLine(Buffer.concat([Buffer.from([2]), Buffer.from(`${line}\n`, "utf8")])),
                  );
                }
              }
            }
            controller.enqueue(pending.subarray(0, 4));
            pending = pending.subarray(4);
            continue;
          }
          if (length < 4) {
            passThrough = true;
            break;
          }
          if (pending.length < length) break;
          const payload = pending.subarray(4, length);
          // Decided by the first packet with a payload.
          if (sideBand === null && payload.length > 0)
            sideBand = payload[0] === 1 || payload[0] === 2 || payload[0] === 3;
          if (sideBand) scan(payload[0]!, payload.subarray(1));
          else scan(0, payload);
          controller.enqueue(pending.subarray(0, length));
          pending = pending.subarray(length);
        }
        if (passThrough && pending.length > 0) {
          controller.enqueue(pending);
          pending = Buffer.alloc(0);
        }
      },
      flush(controller) {
        if (pending.length > 0) controller.enqueue(pending);
      },
    }),
  );
}

/**
 * Commit objects in a pack and their parents. Deltified commits are
 * resolved when their base is in the pack; a commit whose base is not (a
 * thin pack) is reported in `unresolvedDeltas`. A pack cut short (a push past
 * the inspection limit) gives the commits before the cut; Git writes commits
 * first. The scan also ends once it has inflated or rebuilt as much as it may,
 * and lets other requests run while it works.
 * Every commit is identified by hashing its content, so a partial read only
 * ends the walk early. Null when the data is not a version 2 or 3 pack.
 */
export async function readPackCommits(
  pack: Uint8Array,
): Promise<{ commits: Map<string, string[]>; unresolvedDeltas: number } | null> {
  const data = Buffer.from(pack.buffer, pack.byteOffset, pack.byteLength);
  if (data.length < 12 || data.toString("latin1", 0, 4) !== "PACK") return null;
  const version = data.readUInt32BE(4);
  if (version !== 2 && version !== 3) return null;
  const count = data.readUInt32BE(8);
  type Entry = {
    offset: number;
    type: number;
    dataOffset: number;
    baseOffset?: number;
    baseOid?: string;
  };
  const entries: Entry[] = [];
  const byOffset = new Map<number, Entry>();
  let cursor = 12;
  let scannedBytes = 0;
  const yieldIfDue = eventLoopYielder();
  for (let index = 0; index < count && scannedBytes < MAX_SCANNED_BYTES; index += 1) {
    const pause = yieldIfDue();
    if (pause) await pause;
    try {
      const start = cursor;
      let byte = data[cursor++]!;
      const type = (byte >> 4) & 7;
      while (byte & 0x80) byte = data[cursor++]!;
      const entry: Entry = { offset: start, type, dataOffset: 0 };
      if (type === 6) {
        byte = data[cursor++]!;
        let relative = byte & 0x7f;
        while (byte & 0x80) {
          byte = data[cursor++]!;
          relative = (relative + 1) * 128 + (byte & 0x7f);
        }
        entry.baseOffset = start - relative;
      } else if (type === 7) {
        entry.baseOid = data.toString("hex", cursor, cursor + 20);
        cursor += 20;
      }
      if (cursor > data.length) break;
      entry.dataOffset = cursor;
      // The cap bounds memory for a highly compressible object; a larger
      // object ends the scan here, which only shortens the walk.
      const inflated = inflateSync(data.subarray(cursor), {
        info: true,
        maxOutputLength: MAX_INFLATED_OBJECT_BYTES,
      }) as unknown as {
        buffer: Buffer;
        engine: { bytesWritten: number };
      };
      scannedBytes += Math.max(MIN_SCANNED_OBJECT_BYTES, inflated.buffer.length);
      cursor += inflated.engine.bytesWritten;
      entries.push(entry);
      byOffset.set(start, entry);
    } catch {
      break;
    }
  }

  const inflate = (entry: Entry): Buffer | null => {
    try {
      return inflateSync(data.subarray(entry.dataOffset), {
        maxOutputLength: MAX_INFLATED_OBJECT_BYTES,
      });
    } catch {
      return null;
    }
  };
  const resolvedType = (entry: Entry, depth = 0): number | null => {
    if (depth > 64) return null;
    if (entry.type >= 1 && entry.type <= 4) return entry.type;
    if (entry.type === 6) {
      const base = entry.baseOffset !== undefined ? byOffset.get(entry.baseOffset) : undefined;
      return base ? resolvedType(base, depth + 1) : null;
    }
    return null;
  };

  const objectOid = (type: number, body: Buffer): string =>
    createHash("sha1")
      .update(`${["", "commit", "tree", "blob", "tag"][type]} ${body.length}\0`)
      .update(body)
      .digest("hex");
  // Commits resolve in pack order: a REF_DELTA base always precedes the delta
  // in packs Git writes, and an OFS_DELTA base always does by construction.
  const commitContent = new Map<number, Buffer>();
  const commitByOid = new Map<string, Buffer>();
  const commits = new Map<string, string[]>();
  let unresolvedDeltas = 0;
  let commitBytes = 0;
  for (const entry of entries) {
    const pause = yieldIfDue();
    if (pause) await pause;
    let body: Buffer | null = null;
    if (entry.type === 1) {
      body = inflate(entry);
      if (!body) continue;
      commitBytes += body.length;
      if (commitBytes > MAX_COMMIT_BYTES) break;
    } else if (entry.type === 6 || entry.type === 7) {
      if (entry.type === 6 && resolvedType(entry) !== 1) continue;
      const base =
        entry.type === 6 ? commitContent.get(entry.baseOffset!) : commitByOid.get(entry.baseOid!);
      if (!base) {
        // A thin pack's base lives on the server (usually a tree or blob).
        // A commit hidden this way just ends the walk at the boundary.
        unresolvedDeltas += 1;
        continue;
      }
      const delta = inflate(entry);
      if (delta) {
        // Counted before the work, which a delta that then fails also costs.
        commitBytes += deltaTargetSize(delta) + delta.length * DELTA_BYTE_COST;
        if (commitBytes > MAX_COMMIT_BYTES) break;
        body = applyDelta(base, delta);
      }
      if (!body) {
        unresolvedDeltas += 1;
        continue;
      }
    } else {
      continue;
    }
    const oid = objectOid(1, body);
    commitContent.set(entry.offset, body);
    commitByOid.set(oid, body);
    const parents = commitParents(body);
    // A commit Git would reject is left out, so the walk stops there.
    if (parents) {
      commits.set(oid, parents);
      commitBytes += parents.length * PARENT_LINK_BYTES;
      if (commitBytes > MAX_COMMIT_BYTES) break;
    }
  }
  return { commits, unresolvedDeltas };
}

/**
 * Parents as Git reads them (`parse_commit_buffer`): the header must open
 * with `tree <oid>`, and only the `parent <oid>` lines directly after it
 * count. A `parent` line later in the header is not a parent, so a crafted
 * commit cannot claim ancestry Git would not recognise. Returns null for a
 * header Git would reject.
 */
function commitParents(body: Buffer): string[] | null {
  const end = Math.min(body.length, MAX_COMMIT_HEADER_BYTES);
  // Each id is its own small string; a slice of the header would keep all of it.
  const oidLine = (start: number, label: string): string | null => {
    const oidStart = start + label.length;
    const oidEnd = oidStart + ZERO_OID.length;
    if (oidEnd >= end || body[oidEnd] !== 0x0a) return null;
    if (body.toString("latin1", start, oidStart) !== label) return null;
    const oid = body.toString("latin1", oidStart, oidEnd);
    return OID_PATTERN.test(oid) ? oid : null;
  };
  if (oidLine(0, "tree ") === null) return null;
  const parents: string[] = [];
  let cursor = "tree ".length + ZERO_OID.length + 1;
  for (;;) {
    const parent = oidLine(cursor, "parent ");
    if (parent === null) return parents;
    parents.push(parent);
    cursor += "parent ".length + ZERO_OID.length + 1;
  }
}

function readVarint(delta: Buffer, start: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let cursor = start;
  let byte: number;
  do {
    byte = delta[cursor++]!;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
  } while (byte & 0x80);
  return { value, next: cursor };
}

/** The size a delta says its result has. */
function deltaTargetSize(delta: Buffer): number {
  const target = readVarint(delta, readVarint(delta, 0).next).value;
  // Anything else is refused before any work; an endless size reads as NaN.
  return target <= MAX_INFLATED_OBJECT_BYTES ? target : 0;
}

/** Apply a Git pack delta to its base object. */
export function applyDelta(base: Buffer, delta: Buffer): Buffer | null {
  const source = readVarint(delta, 0);
  if (source.value !== base.length) return null;
  const target = readVarint(delta, source.next);
  // The declared size is the sender's: nothing larger is allocated for it.
  if (!(target.value <= MAX_INFLATED_OBJECT_BYTES)) return null;
  const output = Buffer.alloc(target.value);
  let written = 0;
  let cursor = target.next;
  while (cursor < delta.length) {
    const op = delta[cursor++]!;
    if (op & 0x80) {
      let offset = 0;
      let size = 0;
      for (let bit = 0; bit < 4; bit += 1) {
        if (op & (1 << bit)) offset |= delta[cursor++]! << (bit * 8);
      }
      for (let bit = 0; bit < 3; bit += 1) {
        if (op & (1 << (4 + bit))) size |= delta[cursor++]! << (bit * 8);
      }
      if (size === 0) size = 0x10000;
      offset >>>= 0;
      if (offset + size > base.length || written + size > output.length) return null;
      base.copy(output, written, offset, offset + size);
      written += size;
    } else if (op > 0) {
      if (cursor + op > delta.length || written + op > output.length) return null;
      delta.copy(output, written, cursor, cursor + op);
      written += op;
      cursor += op;
    } else {
      return null;
    }
  }
  return written === output.length ? output : null;
}

/**
 * Commits reachable from `newOid` inside the pack that end the walk: parents
 * that are not in the pack (they already exist on the server). `reachedOld`
 * is true when the walk met `oldOid` itself. The walk ends after `maxCommits`
 * commits or `maxWork` work, where a commit costs one, or one per parent when
 * it has several; `work` is what it used. Other requests run while it works.
 */
export async function packBoundary(
  commits: Map<string, string[]>,
  newOid: string,
  oldOid: string,
  { maxCommits = 100_000, maxWork = Number.POSITIVE_INFINITY } = {},
): Promise<{ reachedOld: boolean; boundary: string[]; work: number }> {
  const boundary = new Set<string>();
  const seen = new Set<string>();
  const queue = [newOid];
  const yieldIfDue = eventLoopYielder();
  let work = 0;
  while (queue.length > 0 && seen.size < maxCommits && work < maxWork) {
    const pause = yieldIfDue();
    if (pause) await pause;
    const oid = queue.pop()!;
    if (seen.has(oid)) continue;
    seen.add(oid);
    const parents = commits.get(oid);
    work += Math.max(1, parents?.length ?? 0);
    if (oid === oldOid) return { reachedOld: true, boundary: [], work };
    if (!parents) {
      boundary.add(oid);
      continue;
    }
    for (const parent of parents) if (!seen.has(parent)) queue.push(parent);
  }
  return { reachedOld: false, boundary: [...boundary], work };
}
