import { CONNECTED_COMMAND_CLAIM_TTL_MS } from "@opengeni/db/session-background-commands";
import { SUPERVISED_STOP_KILL_AFTER_SECONDS } from "@opengeni/runtime/sandbox";

export const RETAINED_PROCESS_RECONCILIATION_LIMIT = 20;

export const RETAINED_PROCESS_RECONCILIATION_CLAIM_TTL_MS = 5 * 60_000;

export const RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS = 5_000;

/** After a supervised stop, the probe waits this long for the exit, so the
 * stop usually settles in the same reaper pass: the supervisor's KILL
 * escalation plus a margin. */
export const RETAINED_PROCESS_STOP_SETTLE_WAIT_MS =
  SUPERVISED_STOP_KILL_AFTER_SECONDS * 1_000 + 2_000;

/** TERM grace before KILL when the reconciler stops an unsupervised command's
 * process group: the same as a supervised stop. The reconciler runs outside
 * the in-turn control budget, which keeps its own grace short. */
export const RETAINED_PROCESS_GROUP_TERM_GRACE_MS = SUPERVISED_STOP_KILL_AFTER_SECONDS * 1_000;

/** Room for that grace, the KILL polls and the exec round trip. */
export const RETAINED_PROCESS_GROUP_STOP_YIELD_MS = RETAINED_PROCESS_GROUP_TERM_GRACE_MS + 3_000;

/** Bounds on reading a command's output backlog: per claim, and across one
 * reconciliation sweep so the reaper activity stays well inside its timeout.
 * Each read returns up to one provider page per stream. */
export const RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS = 8;

export const RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS = 10_000;

export const RETAINED_PROCESS_OUTPUT_DRAIN_SWEEP_BUDGET_MS = 60_000;

/** A live process whose read returned at least this much output left a backlog
 * behind it. A server or watcher that only trickles output stays on ordinary
 * backoff; a process the provider reports exited is always read to EOF. */
export const RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES = 256 * 1024;

export const RETAINED_PROCESS_BINDING_QUARANTINE_AFTER_ATTEMPTS = 5;

export const RETAINED_PROCESS_BINDING_QUARANTINE_RETRY_MS = 24 * 60 * 60_000;

export const CONNECTED_COMMAND_RECONCILIATION_LIMIT = 20;

export const CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS = CONNECTED_COMMAND_CLAIM_TTL_MS;
