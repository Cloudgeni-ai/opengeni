import type { blake3 } from "@noble/hashes/blake3";

/** How far one read of a running op got: its contiguous frontier, and the
 *  integrity and decoder state of everything before it. In memory only: it
 *  never licenses runner GC or substitutes for durable output. */
export type OpReadCheckpoint = {
  lastApplied: bigint;
  hashes: { stdout: ReturnType<typeof blake3.create>; stderr: ReturnType<typeof blake3.create> };
  totals: { stdout: bigint; stderr: bigint };
  decoders: { stdout: TextDecoder; stderr: TextDecoder };
};

/** Checkpoints kept at most; past it the least recently kept go first. */
const OP_READ_CHECKPOINT_LIMIT = 4_096;

/** A checkpoint not taken up again for this long is dropped: its command ended
 *  another way. Longer than the longest wait between two looks of a reconciler. */
const OP_READ_CHECKPOINT_IDLE_MS = 15 * 60_000;

/**
 * Checkpoints of running reads, by the exact runner process and op.
 *
 * A runner retains every frame of a running command, its "still alive" ticks
 * included, and an attach replays all of them after the frontier it names. A
 * read that starts over therefore costs more the longer the command has run,
 * however little is new. Reads that share one of these resume where the last
 * one stopped instead.
 *
 * Losing a checkpoint is always safe: the next read replays from the start.
 * Taking one removes it, so two reads never share its state, and a read that
 * fails leaves none behind.
 */
export class OpReadCheckpoints {
  private readonly kept = new Map<string, { checkpoint: OpReadCheckpoint; keptAt: number }>();

  constructor(
    private readonly limit = OP_READ_CHECKPOINT_LIMIT,
    private readonly idleMs = OP_READ_CHECKPOINT_IDLE_MS,
  ) {}

  get size(): number {
    return this.kept.size;
  }

  take(rpcSubject: string, opId: string): OpReadCheckpoint | undefined {
    const key = checkpointKey(rpcSubject, opId);
    const found = this.kept.get(key);
    this.kept.delete(key);
    return found?.checkpoint;
  }

  keep(rpcSubject: string, opId: string, checkpoint: OpReadCheckpoint): void {
    const key = checkpointKey(rpcSubject, opId);
    const now = performance.now();
    this.kept.delete(key);
    this.kept.set(key, { checkpoint, keptAt: now });
    // Kept in order of age, so the first one that stays ends the walk.
    for (const [oldest, { keptAt }] of this.kept) {
      if (this.kept.size <= this.limit && now - keptAt < this.idleMs) break;
      this.kept.delete(oldest);
    }
  }
}

/** The subject names the workspace, the agent and its exact process. */
function checkpointKey(rpcSubject: string, opId: string): string {
  return JSON.stringify([rpcSubject, opId]);
}
