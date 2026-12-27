/** Initial send-credit window (bytes) when the caller does not size it. Matches
 *  the wire default OpStart advertises (~4 MiB). */
export const OP_STREAM_DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024;

/** Decoded output (UTF-16 code units) a read of a known op holds before it
 *  stores the batch through its capture. No credit is granted while a batch
 *  is being stored, so the runner pauses and the read holds about one batch
 *  plus one window, however much output the runner retained. A new command
 *  keeps its first batch in case it yields, to store with its adoption: what
 *  it printed after that stays in the runner's retention and is stored by the
 *  command's next read or its collector, like what it prints after the yield. */
export const OP_STREAM_CAPTURE_BATCH_UNITS = 2 * 1024 * 1024;

/** What one decoded frame costs beyond its text, in UTF-16 units, so a flood
 *  of tiny frames reaches the batch bound by memory, not only by characters. */
export const OP_STREAM_FRAME_OVERHEAD_UNITS = 64;

/** Cumulative-ack repetition cadence while an op is live (ruling M1: acks are
 *  best-effort and healed by repetition). */
export const OP_STREAM_ACK_INTERVAL_MS = 5_000;

/** A liveness tick is answered with an ack unless one was sent within the ack
 *  interval divided by this. Live ticks come one interval apart, so
 *  each is answered; the ticks of a replay arrive together and share one. */
export const OP_STREAM_TICK_ACK_SHARE = 5;

/** Frame-silence threshold before the client starts probing with OpQuery. The
 *  runner emits Progress every 5s while an op is alive and quiet, so 30s of
 *  TOTAL silence means frames are not reaching us (or the op is gone). */
export const OP_STREAM_SILENCE_TIMEOUT_MS = 30_000;

/** How long a silent op is held open across a machine reconnect window before
 *  the client fails it typed (PROTOCOL liveness rule: hold ≤120s, then only a
 *  definitive answer fails the op). */
export const OP_STREAM_RECONNECT_HOLD_MS = 120_000;

/** How long a command's start may go without any answer from the agent
 *  before the client stops waiting for it and fails it typed
 *  (`AGENT_UNRESPONSIVE_DETAIL_KEY`). Every answer, a DRAINING refusal included,
 *  starts the wait again, so a busy agent is never cut off. It covers a compute
 *  host's 120 s hold of a request to a waking or restarting sandbox, plus a
 *  reply-recovery round, and stops the start's retries long before their
 *  15-minute resend horizon. */
export const OP_START_UNANSWERED_MS = 180_000;

/** A consumer that stops following a retained op detaches it (`OpAck.detach`):
 * the runner stops sending frames nobody receives and keeps draining the child
 * into retention, bounded by its ring/spool quotas, so a noisy command reaches
 * the existing typed OP_OVERFLOW terminal instead of stalling forever merely
 * because the turn that launched it finished. Runners without the field read
 * this complete uint64 credit range instead and keep draining by streaming. */
export const OP_STREAM_BACKGROUND_CREDIT_BYTES = "18446744073709551615";

/** The out-of-order stash is a disposable replay optimization, never retained
 *  command output. Bound it in bytes to two live-flow windows per op: a gap that
 *  outgrows that cache drops the cache and heals from the runner's authoritative
 *  retention log. This scales with the negotiated stream window and cannot turn
 *  100 concurrent quiet gaps into a multi-gigabyte frame-count allocation. */
export const OP_STREAM_STASH_WINDOW_MULTIPLIER = 2;

/** OpStart DRAINING retry budget (retry-policy.ts): op start is not
 *  latency-critical and a saturated machine should queue, not fail. OpStart
 *  is idempotent by op id, so pre-dispatch timeout blips are also safe to
 *  re-issue with the same small bounded budget. */
export const OP_START_DRAINING_MAX_RETRIES = 10;

export const OP_START_BLIP_MAX_RETRIES = 3;

/** No OpStart for an op reaches an agent later than this after its first
 *  start attempt: attempts stop early enough that each one's reply recovery
 *  ends within it, and the agent refuses a delivery past its recovery
 *  deadline. An agent keeps the id of every op it started for longer than
 *  this after the op is gone (released, final-acked or evicted), so a late
 *  start answers that op and never runs it again. */
export const OP_START_RESEND_HORIZON_MS = 15 * 60 * 1000;
