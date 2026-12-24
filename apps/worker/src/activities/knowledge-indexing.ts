import {
  DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
  DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
  DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE,
  DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  configuredStaticUsageLimits,
  sideFeatureProcessingResidency,
  type Settings,
} from "@opengeni/config";
import {
  documentEmbeddingCostMicros,
  paidDocumentEmbedding,
  workspaceCreditsDisabled,
  knowledgeEmbeddingTarget,
  sideFeatureAllowedForWorkspace,
  withInternalEmbeddingUsage,
} from "@opengeni/core";
import {
  KNOWLEDGE_INDEX_HARD_STOP_MS,
  KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS,
} from "@opengeni/core/workflow-activity-options";
import {
  applyCreditDebitAfterUse,
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  checkWorkspaceAllowance,
  completeKnowledgeIndexJob,
  continueKnowledgeIndexJob,
  creditDebitAttributionMetadata,
  deferKnowledgeIndexJob,
  freezeKnowledgeIndexBillingMode,
  billingOriginForAttribution,
  getSpendableCreditBalance,
  guardPaidKnowledgeIndexPublication,
  knowledgeIndexBillingActivationTime,
  readKnowledgeIndexSource,
  recordUsageEvent,
  sumUsageQuantity,
  withWorkspaceUsageLock,
  waitKnowledgeIndexForFunding,
  type Database,
} from "@opengeni/db";
import type {
  DocumentServices,
  knowledgeIndexChunks as KnowledgeIndexChunks,
} from "@opengeni/documents";
import type { Observability } from "@opengeni/observability";
import {
  knowledgeIndexMetricsFor,
  type KnowledgeIndexPassEnd,
} from "../observability-metrics/knowledge-index";
import { withActivityLivenessHeartbeat, type ActivityLivenessOptions } from "./activity-liveness";
import type { ControlActivityServices } from "./types";
import { currentActivityContext } from "./activity-context";

/** The configured monthly indexed-chunk limit, not a provider failure. */
export class KnowledgeIndexUsageLimitError extends Error {
  constructor() {
    super("monthly document indexing limit reached");
    this.name = "KnowledgeIndexUsageLimitError";
  }
}

export type KnowledgeIndexFailureStage = "embedding" | "processing";

/**
 * Content-free classification for a deferred Knowledge index batch. Only
 * protocol constants, an HTTP status, and a PostgreSQL SQLSTATE are retained;
 * provider messages, bodies, SQL, and identifiers never leave the process.
 * Outside the embedding call, only a PostgreSQL error in the cause chain is
 * attributed to the database; any other failure stays a worker failure.
 */
export function knowledgeIndexFailureDiagnostic(
  stage: KnowledgeIndexFailureStage,
  error: unknown,
): {
  errorClass: "KnowledgeIndexOperationError";
  errorCode:
    | "knowledge_index_usage_limit_reached"
    | "knowledge_index_embedding_failed"
    | "knowledge_index_persistence_failed"
    | "knowledge_index_failed";
  origin: "worker" | "db";
  status?: number;
  sqlState?: string;
} {
  if (error instanceof KnowledgeIndexUsageLimitError) {
    return {
      errorClass: "KnowledgeIndexOperationError",
      errorCode: "knowledge_index_usage_limit_reached",
      origin: "worker",
    };
  }
  if (stage === "embedding") {
    const status = ownValue(error, "status");
    return {
      errorClass: "KnowledgeIndexOperationError",
      errorCode: "knowledge_index_embedding_failed",
      origin: "worker",
      ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
        ? { status }
        : {}),
    };
  }
  const postgres = postgresErrorState(error);
  if (!postgres) {
    return {
      errorClass: "KnowledgeIndexOperationError",
      errorCode: "knowledge_index_failed",
      origin: "worker",
    };
  }
  return {
    errorClass: "KnowledgeIndexOperationError",
    errorCode: "knowledge_index_persistence_failed",
    origin: "db",
    ...(postgres.sqlState ? { sqlState: postgres.sqlState } : {}),
  };
}

function ownValue(value: unknown, key: string): unknown {
  try {
    if (!value || typeof value !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** The nearest PostgreSQL error in a short cause chain, with its SQLSTATE
 * when that is a well-formed five-character code. */
function postgresErrorState(error: unknown): { sqlState?: string } | undefined {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    if (ownValue(current, "name") === "PostgresError") {
      const code = ownValue(current, "code");
      return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? { sqlState: code } : {};
    }
    current = ownValue(current, "cause");
  }
  return undefined;
}

export type KnowledgeIndexResult = {
  completed: number;
  advanced: number;
  deferred: number;
  unavailable: number;
};

export type KnowledgeIndexingActivityOptions = {
  now?: () => number;
  /** The wait between rounds that keeps a pass under its chunk rate. */
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  /**
   * The activity's cancellation (worker shutdown, its timeout); omitted uses
   * the current activity's.
   */
  cancellationSignal?: AbortSignal;
  /**
   * Arms the pass's hard stop `ms` from now and returns its disarm. Tests
   * drive it from their own clock; omitted is a timer.
   */
  hardStopTimer?: (ms: number, fire: () => void) => () => void;
  /** Liveness heartbeat (tests inject the activity context). */
  liveness?: ActivityLivenessOptions;
};

/** What every round of one pass shares. */
type KnowledgeIndexRoundContext = {
  db: Database;
  settings: Settings;
  observability: Pick<Observability, "warn">;
  policyActivatedAt: Date;
  embedder: DocumentServices["embedder"];
  knowledgeIndexChunks: typeof KnowledgeIndexChunks;
  jobsPerRound: number;
  chunksPerRequest: number;
  oldestDueWait: (seconds: number) => void;
  /** Whether the pass's allowance holds this many chunks now (always, unpaced). */
  holds: (chunks: number) => boolean;
  /**
   * Waits until the pass's allowance holds this many chunks (at once when it
   * already does, or when the pass is not paced). Rejects with the pass's
   * stop when the pass stops during the wait. Never called inside a
   * transaction.
   */
  allow: (chunks: number) => Promise<void>;
  /** Takes these chunks from the pass's allowance, at the moment they are sent. */
  sending: (chunks: number) => void;
  /** Why the pass may send nothing more, once it may not. Read before every request. */
  stopped: () => KnowledgeIndexPassStop | undefined;
  /** Aborted with the pass; the request in flight is tied to it. */
  stopSignal: AbortSignal;
};

/**
 * Why a pass may no longer reach the provider: its activity was cancelled
 * (worker shutdown, the activity's timeout) or its own hard stop has passed.
 */
type KnowledgeIndexPassStop = "cancelled" | "hard_stop";

type KnowledgeIndexRound = {
  claimed: number;
  /** Chunks embedded and committed by this round. */
  embedded: number;
  /** An embedding request failed in this round. */
  providerFailed: boolean;
  /** Claims given back unfinished because the pass stopped. */
  released: number;
  /** The pass stopped during this round. */
  stopped: KnowledgeIndexPassStop | undefined;
};

/**
 * The pass itself ended an embedding call: it did not send the request, or it
 * aborted or abandoned the call while that was still pending. Created only at
 * those two places (the look before a request, and the pass's own abort), so
 * catching it is knowing what happened to the request. No other error means
 * that, whatever the clock or the cancellation flag show by the time it is
 * caught.
 */
class KnowledgeIndexPassStopped extends Error {
  constructor(readonly why: KnowledgeIndexPassStop) {
    super("Knowledge indexing pass stopped");
    this.name = "KnowledgeIndexPassStopped";
  }
}

/**
 * Thrown inside a job's transaction when every gate passed but the pass does
 * not yet hold the request's chunks. It rolls that transaction back, so the
 * gates' writes (the generation's frozen billing mode above all) commit only
 * with the request they admitted, or with a gate's own outcome (a deferral).
 */
class KnowledgeIndexRateWait extends Error {
  constructor(readonly chunks: number) {
    super("Knowledge indexing request waits for the rate allowance");
    this.name = "KnowledgeIndexRateWait";
  }
}

/**
 * The next batch of a job: the chunks from its checkpoint on, at most one
 * request's worth, and whether more follow.
 */
function knowledgeIndexBatch<T extends { index: number }>(
  all: Iterable<T>,
  nextIndex: number,
  chunksPerRequest: number,
): { chunks: T[]; more: boolean } {
  const chunks: T[] = [];
  for (const chunk of all) {
    if (chunk.index < nextIndex) continue;
    if (chunks.length === chunksPerRequest) return { chunks, more: true };
    chunks.push(chunk);
  }
  return { chunks, more: false };
}

/** A pass under `knowledgeIndexMaxChunksPerMinute`: its round shape and rate. */
export type KnowledgeIndexPacing = {
  jobsPerRound: number;
  chunksPerRequest: number;
  /** The most chunks one round can send: its jobs times its request size. */
  roundChunks: number;
  maxChunksPerMinute: number;
};

/**
 * The round a chunk cap allows. A round never sends more than one minute of
 * the cap, so a cap below the configured round shrinks the round: first the
 * embedding request (a job's batch is split into smaller requests), and the
 * number of jobs only when the cap is below one chunk per job. Jobs are kept
 * because every job in a round is an organization's turn.
 */
export function knowledgeIndexPacing(input: {
  jobsPerRound: number;
  chunksPerRequest: number;
  maxChunksPerMinute: number;
}): KnowledgeIndexPacing {
  const jobsPerRound = Math.max(1, Math.min(input.jobsPerRound, input.maxChunksPerMinute));
  const chunksPerRequest = Math.max(
    1,
    Math.min(input.chunksPerRequest, Math.floor(input.maxChunksPerMinute / jobsPerRound)),
  );
  return {
    jobsPerRound,
    chunksPerRequest,
    roundChunks: jobsPerRound * chunksPerRequest,
    maxChunksPerMinute: input.maxChunksPerMinute,
  };
}

/**
 * The chunks one pass may send, kept without any stored state: a token bucket
 * that holds at most one round and is filled from the wall clock.
 *
 * The cap allows one chunk at each instant `i` of the wall clock, the
 * millisecond `i * 60000 / cap`; any 60 seconds contain exactly `cap` of them.
 * A pass owns the instants inside its own lifetime. It starts with nothing,
 * earns one chunk per instant that passes while it runs, and never holds more
 * than one round: an instant that passes while it already holds a round is
 * lost. A request waits until the pass holds that request's own chunks, and
 * takes them out at the moment it is sent, after counting the instants up to
 * that moment; it never takes more than is held. However long the claim, the
 * database and the billing gates take before a request, the chunks sent in any
 * 60 seconds are therefore at most what the pass held when they began (one
 * round) plus the instants inside them (the cap).
 *
 * Only one pass runs at a time in a deployment, and a new pass starts with
 * nothing, so no instant is counted by two passes, whichever worker runs them
 * and however the previous pass ended: the bound holds across passes.
 */
export function knowledgeIndexAllowance(startedAt: number, pacing: KnowledgeIndexPacing) {
  const cap = BigInt(pacing.maxChunksPerMinute);
  // Whole numbers throughout, so an instant is never counted twice or skipped.
  const instantAt = (now: number) => (BigInt(Math.max(0, Math.floor(now))) * cap) / 60_000n;
  // The last instant accounted for; the one the pass started in is not its own.
  let mark = instantAt(startedAt);
  let chunks = 0;
  /** Count the instants that passed since the last look. */
  const earn = (now: number): number => {
    const instant = instantAt(now);
    if (instant > mark) {
      const room = pacing.roundChunks - chunks;
      chunks += instant - mark >= BigInt(room) ? room : Number(instant - mark);
    }
    // A clock that was set back earns nothing for the time it repeats, and
    // counts on from where it now stands instead of stalling until it has
    // caught up. What the pass holds is kept: it was earned in real time.
    mark = instant;
    return chunks;
  };
  /**
   * The first millisecond at which the pass holds `wanted` chunks (at most a
   * round), counted from the last look (`earn`).
   */
  const heldAt = (wanted: number): number => {
    const missing = Math.max(0, Math.min(wanted, pacing.roundChunks) - chunks);
    const instant = mark + BigInt(missing);
    return Number((instant * 60_000n + cap - 1n) / cap);
  };
  return {
    earn,
    heldAt,
    /** The first millisecond at which the pass holds a whole round. */
    roundAt(): number {
      return heldAt(pacing.roundChunks);
    },
    /**
     * These chunks are being sent now. The pass sends a request only once it
     * holds the request's chunks (`heldAt`), so this never asks for more than
     * is held.
     */
    send(now: number, sending: number): void {
      chunks = Math.max(0, earn(now) - sending);
    },
  };
}

/** Resolves after `ms`, or as soon as the activity is cancelled. */
async function sleepUnlessCancelled(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The outcome of `call`, unless the pass stops while the call is pending.
 *
 * Which of the two happened first decides, and nothing read afterwards. A call
 * that settled before the stop keeps its own outcome: its result is returned
 * and its error is thrown as it is, even if the stop follows in the same turn.
 * A call still pending when the pass stops is over for the pass: this rejects
 * with the signal's reason, the pass's own `KnowledgeIndexPassStopped`, and
 * whatever the call still returns or throws is discarded. That holds for a
 * provider client that drops its HTTP request on the signal (whatever error it
 * then raises) and for a call that ignores the signal (a token source, another
 * embedder). "Settled" is the settling of the promise the embedder returned:
 * an answer the client is still reading or parsing when the pass stops has not
 * arrived.
 *
 * The order is exact because both sides reach the race without a step in
 * between. The race is on the very promise `call` returned and on a promise
 * rejected inside the abort listener itself, so each side's reaction is queued
 * at the moment it settles and the two run in that order. Nothing may be put
 * between either promise and the race (no `async` wrapper around the call, no
 * `.then`): one added step on the call's side lets a stop that came after the
 * answer overtake it. The call's promise is listed first, so it also wins when
 * both had settled before the race began, which takes the embedder returning
 * an already settled promise during whose making the signal aborted.
 *
 * The stop is listened for before the call is made. Listeners run in the order
 * they were added, so on an abort this one rejects before any listener of the
 * call can settle the call with an error of its own.
 */
async function unlessStopped<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  // Already stopped: the call is not made.
  if (signal.aborted) throw signal.reason;
  let onStop: (() => void) | undefined;
  const stoppedFirst = new Promise<never>((_resolve, reject) => {
    onStop = () => reject(signal.reason);
    signal.addEventListener("abort", onStop, { once: true });
  });
  // Handled from the start, for the case that the race below is never
  // reached. A second reaction; it adds no step before the race's own.
  stoppedFirst.catch(() => undefined);
  let request: Promise<T> | undefined;
  try {
    // A call that throws instead of returning a promise has its outcome
    // already: the throw leaves here as it is, whatever the signal shows.
    request = call();
    return await Promise.race([request, stoppedFirst]);
  } finally {
    if (onStop) signal.removeEventListener("abort", onStop);
    // If it settles later, its outcome is nobody's: never an unhandled rejection.
    request?.catch(() => undefined);
  }
}

/** The hard stop as a timer that does not keep the process alive. */
function hardStopTimer(ms: number, fire: () => void): () => void {
  const timer = setTimeout(fire, Math.max(0, ms));
  if ("unref" in timer && typeof timer.unref === "function") timer.unref();
  return () => clearTimeout(timer);
}

/**
 * The deployment-wide Knowledge vector indexing pass.
 *
 * One pass works in rounds. A round claims up to
 * `knowledgeIndexJobsPerRound` jobs (the claim takes turns between
 * organizations, migration 2049) and gives each one batch: one embedding
 * request of up to `knowledgeIndexChunksPerRequest` chunks, stored with its
 * usage and any debit in one transaction, exactly as a single pass always did.
 * A job with more chunks goes back to the queue due now, so the next round's
 * claim decides again whose turn it is.
 *
 * The pass keeps starting rounds until a claim finds nothing due or
 * `knowledgeIndexPassBudgetMs` is spent. It stops earlier when a round embedded
 * nothing (every claimed job was waiting for funding, review, a limit or an EU
 * route, so claiming more would only churn the queue), when an embedding
 * request failed (the provider is unavailable or limiting; the job's own
 * backoff and the next cadence tick retry), and when the worker is shutting
 * down.
 *
 * A remote embedder is held to `knowledgeIndexMaxChunksPerMinute`
 * (`knowledgeIndexAllowance`). Each request waits until the cap allows its own
 * chunks, so a one-chunk note waits for one chunk of the cap, not for a round.
 * A job waits only once every gate (funding, review, limits, EU route) has
 * passed, so a job that will not be sent never delays the jobs after it. The
 * wait is outside the job's transaction, which is rolled back first (the gates'
 * writes, such as the generation's frozen billing mode, commit only with the
 * request or with a gate's own outcome) and then opened again, every gate
 * checked again before the request. A wait is at most a minute (a request
 * is never more than a minute of the cap) and holds the round's leases but no
 * transaction or lock. A pass ends instead of claiming another round when the
 * cap would not allow a full request before its budget ends; a budget of 0
 * still runs its one round. Each request's
 * chunks leave the allowance when the request is sent, and the request is
 * sent once: the provider client's own retries are off, so a retry is always
 * the job's backoff and a later pass's allowance.
 *
 * A pass ends itself before its activity's timeout, so it is over before the
 * next one can start (the timing contract in
 * packages/core/src/workflow-activity-options.ts). The budget only stops new
 * rounds. At the hard stop, and whenever the activity is cancelled, the pass
 * stops for good: it checks both immediately before every claim and every
 * request, the request in flight is aborted, and every job the round had
 * claimed but not finished is released (`continue`: back in the queue, due
 * now, lease gone, no failure and no backoff). An aborted request is not a
 * provider failure; its chunks were sent, so they stay out of the allowance.
 * What happened to a request decides its job's outcome, never the clock or the
 * cancellation flag read afterwards: a request the provider answered before
 * the stop, with vectors or with a rejection, is stored or fails as always,
 * and only a request the pass itself did not send or cut short releases its
 * job (`unlessStopped`).
 * The job routines accept a write only under the claim's live lease, so a
 * released job cannot be written again by this pass.
 */
export function createKnowledgeIndexingActivities(
  services: () => Promise<ControlActivityServices>,
  resolveDocumentServices?: () => Promise<DocumentServices>,
  options: KnowledgeIndexingActivityOptions = {},
) {
  const clock = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepUnlessCancelled;
  const armHardStop = options.hardStopTimer ?? hardStopTimer;
  // Unpaid modes retain a conservative first-poll cutoff; paid mode uses the
  // operator's explicit timestamp so process restarts cannot change eligibility.
  let activationTime: Promise<Date> | undefined;
  const pass = {
    indexKnowledge: async (result: KnowledgeIndexResult, enteredAt: number) => {
      if (!resolveDocumentServices) return result;
      const { db, settings, observability } = await services();
      let policyActivatedAt: Date;
      if (paidDocumentEmbedding(settings)) {
        if (!settings.documentEmbeddingCreditsActivatedAt)
          throw new Error("paid Knowledge embedding requires an activation cutoff");
        policyActivatedAt = new Date(settings.documentEmbeddingCreditsActivatedAt);
      } else {
        activationTime ??= knowledgeIndexBillingActivationTime(db).catch((error) => {
          activationTime = undefined;
          throw error;
        });
        policyActivatedAt = await activationTime;
      }
      const { embedder } = await resolveDocumentServices();
      // A claim would only record a failure and push the job's retry out; an
      // embedder that cannot make any request leaves the queue untouched.
      if (embedder.available === false) return result;
      const { knowledgeIndexChunks } = await import("@opengeni/documents");
      const metrics = knowledgeIndexMetricsFor(observability);
      const maxChunksPerMinute =
        settings.knowledgeIndexMaxChunksPerMinute ?? DEFAULT_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE;
      const configured = {
        jobsPerRound: settings.knowledgeIndexJobsPerRound ?? DEFAULT_KNOWLEDGE_INDEX_JOBS_PER_ROUND,
        chunksPerRequest:
          settings.knowledgeIndexChunksPerRequest ?? DEFAULT_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST,
      };
      // The cap protects a provider's rate limit; a local embedder has none.
      const pacing =
        maxChunksPerMinute > 0 && !embedder.local
          ? knowledgeIndexPacing({ ...configured, maxChunksPerMinute })
          : undefined;
      const cancellation =
        options.cancellationSignal ?? currentActivityContext()?.cancellationSignal;
      // The pass's time is counted from the start of its activity, as the
      // activity's timeout is. A budget above the limit would run into the
      // hard stop, so it is clamped (config already rejects one), and a
      // value that is no number falls back to the default.
      const configuredBudget = settings.knowledgeIndexPassBudgetMs;
      const budget = Math.min(
        Math.max(
          0,
          typeof configuredBudget === "number" && Number.isFinite(configuredBudget)
            ? configuredBudget
            : DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
        ),
        KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS,
      );
      const deadline = enteredAt + budget;
      const hardStopAt = enteredAt + KNOWLEDGE_INDEX_HARD_STOP_MS;
      // One signal for everything that waits on the pass: it aborts when the
      // activity is cancelled and at the hard stop.
      const stop = new AbortController();
      // The first reason stands: a pass stops once. The signal's reason is the
      // error a pending embedding call is ended with.
      let stoppedBy: KnowledgeIndexPassStop | undefined;
      const abort = (why: KnowledgeIndexPassStop) => {
        if (stoppedBy) return;
        stoppedBy = why;
        stop.abort(new KnowledgeIndexPassStopped(why));
      };
      const cancelled = () => abort("cancelled");
      // Whether the pass may start anything more. Only ever read before a
      // step, to decide whether to take it; never to judge a step already
      // taken. The clock is read as well as the signal because a timer can
      // fire late. No embedding call is pending when this is read: the pass
      // does one thing at a time.
      const stopped = (): KnowledgeIndexPassStop | undefined => {
        if (!stoppedBy) {
          if (cancellation?.aborted) abort("cancelled");
          else if (clock() >= hardStopAt) abort("hard_stop");
        }
        return stoppedBy;
      };
      const startedAt = clock();
      const allowance = pacing ? knowledgeIndexAllowance(startedAt, pacing) : undefined;
      const context: KnowledgeIndexRoundContext = {
        db,
        settings,
        observability,
        policyActivatedAt,
        embedder,
        knowledgeIndexChunks,
        jobsPerRound: pacing?.jobsPerRound ?? configured.jobsPerRound,
        chunksPerRequest: pacing?.chunksPerRequest ?? configured.chunksPerRequest,
        oldestDueWait: metrics.oldestDueWait,
        holds: (chunks) => !allowance || allowance.earn(clock()) >= chunks,
        allow: async (chunks) => {
          if (!allowance) return;
          // The clock is read again after every wait: a request goes only when
          // it shows the chunks are held, never because a timer returned.
          for (let now = clock(); allowance.earn(now) < chunks; now = clock()) {
            await sleep(allowance.heldAt(chunks) - now, stop.signal);
            const why = stopped();
            if (why) throw new KnowledgeIndexPassStopped(why);
          }
        },
        sending: (chunks) => allowance?.send(clock(), chunks),
        stopped,
        stopSignal: stop.signal,
      };
      let rounds = 0;
      let ended: KnowledgeIndexPassEnd | undefined;
      if (cancellation?.aborted) cancelled();
      else cancellation?.addEventListener("abort", cancelled, { once: true });
      const disarm = armHardStop(hardStopAt - startedAt, () => abort("hard_stop"));
      try {
        while (!ended) {
          // Nothing is claimed by a pass that is over. Read immediately before
          // the claim, because the round before may have ended late.
          ended = stopped();
          if (ended) break;
          // The first round is the exception: a budget of 0 still runs it.
          if (rounds > 0 && clock() >= deadline) {
            ended = "budget";
            break;
          }
          // Nor is a round claimed whose first full request the cap would only
          // allow after the budget: its jobs would wait out the budget.
          if (rounds > 0 && pacing && allowance) {
            allowance.earn(clock());
            if (allowance.heldAt(pacing.chunksPerRequest) >= deadline) {
              ended = "rate_limit";
              break;
            }
          }
          rounds += 1;
          const before = { ...result };
          const round = await pass.indexRound(result, context);
          metrics.chunksEmbedded(round.embedded);
          metrics.jobs("completed", result.completed - before.completed);
          metrics.jobs("advanced", result.advanced - before.advanced);
          metrics.jobs("deferred", result.deferred - before.deferred);
          metrics.jobs("unavailable", result.unavailable - before.unavailable);
          metrics.jobs("released", round.released);
          if (round.claimed === 0) ended = "drained";
          else if (round.providerFailed) ended = "provider_failure";
          else if (round.stopped) ended = round.stopped;
          else if (round.embedded === 0) ended = "no_progress";
          else ended = stopped() ?? (clock() >= deadline ? "budget" : undefined);
        }
      } finally {
        disarm();
        cancellation?.removeEventListener("abort", cancelled);
      }
      metrics.passEnded(ended);
      return result;
    },
    /** Claim one round of jobs and give each of them one batch. */
    indexRound: async (
      result: KnowledgeIndexResult,
      {
        db,
        settings,
        observability,
        policyActivatedAt,
        embedder,
        knowledgeIndexChunks,
        jobsPerRound,
        chunksPerRequest,
        oldestDueWait,
        holds,
        allow,
        sending,
        stopped,
        stopSignal,
      }: KnowledgeIndexRoundContext,
    ): Promise<KnowledgeIndexRound> => {
      const round: KnowledgeIndexRound = {
        claimed: 0,
        embedded: 0,
        providerFailed: false,
        released: 0,
        stopped: undefined,
      };
      const claims = await claimKnowledgeIndexJobs(db, {
        model: embedder.model,
        dimensions: embedder.dimensions,
        limit: jobsPerRound,
      });
      round.claimed = claims.length;
      // Every claim includes the oldest due job, so the longest wait among
      // these claims is the age of the due backlog.
      oldestDueWait(Math.max(0, ...claims.map((claim) => claim.waitedMs ?? 0)) / 1_000);
      // A claim the stopped pass will not finish goes back to the queue as a
      // batch that has more to do does: due now, lease gone. That is not a
      // provider failure, so no backoff is set and the attempt the claim
      // counted is not kept (`continue` clears the job's attempt count). Its
      // lease has lapsed only if the pass was stalled for minutes; the job is
      // then already claimable again and there is nothing to give back.
      const release = async (claim: (typeof claims)[number]) => {
        try {
          await continueKnowledgeIndexJob(db, claim);
          round.released += 1;
        } catch (releaseError) {
          observability.warn("Knowledge indexing claim release failed", {
            ...knowledgeIndexFailureDiagnostic("processing", releaseError),
            errorCode: "knowledge_index_release_failed",
          });
        }
      };
      for (const claim of claims) {
        // Once the pass has stopped, the rest of the round is only given back.
        round.stopped ??= stopped();
        if (round.stopped) {
          await release(claim);
          continue;
        }
        let stage: KnowledgeIndexFailureStage = "processing";
        // Chunks this claim stored; counted only once its transaction commits.
        let stored = 0;
        const finish = async (lockedDb: Database, from: number, count: number, more: boolean) => {
          if (more) {
            await continueKnowledgeIndexJob(lockedDb, claim);
            result.advanced++;
            return;
          }
          const completed = await completeKnowledgeIndexJob(lockedDb, claim, from + count);
          if (completed.status === "ready") result.completed++;
          else result.unavailable++;
        };
        try {
          const source = await readKnowledgeIndexSource(db, claim);
          if (!source) {
            result.unavailable++;
            continue;
          }
          // The gates commit first, then the provider is called with no
          // transaction, usage lock or database connection held, then the
          // checkpoint, usage and post-use debit commit together. The claim's
          // lease and checkpoint fence the last step: a batch whose job was
          // taken over or already advanced meanwhile stores and charges
          // nothing. A new generation requires funding once; committed batches
          // may finish even if their accumulated cost takes the balance below
          // zero.
          //
          // Every gate runs before the job waits for the cap, so a job that
          // will not be sent (unfunded, in review, limited, outside the EU
          // route) is settled at once and never delays the jobs after it. A
          // job that may be sent but whose chunks the allowance does not hold
          // yet rolls its transaction back (`KnowledgeIndexRateWait`), so
          // nothing the gates wrote is kept, not even the generation's frozen
          // billing mode. It waits outside (no transaction or usage lock is
          // held through a wait) and takes the lock again: every gate and the
          // freeze run again, since funding, review, limits and the billing
          // mode may have changed.
          for (;;) {
            try {
              // Null: a gate settled the job, or it had nothing left to embed.
              const admitted = await withWorkspaceUsageLock(
                db,
                source.billingWorkspaceId,
                async (lockedDb) => {
                  const current = await readKnowledgeIndexSource(lockedDb, claim);
                  if (!current) {
                    result.unavailable++;
                    return null;
                  }
                  const { chunks, more } = knowledgeIndexBatch(
                    knowledgeIndexChunks(current.entry),
                    current.nextIndex,
                    chunksPerRequest,
                  );
                  if (chunks.length) {
                    const frozenPolicy = await freezeKnowledgeIndexBillingMode(
                      lockedDb,
                      claim,
                      // Deterministic embeddings incur no provider charge; a valid
                      // credits-mode config with zero tariff must still index them.
                      // OpenAI shadow keeps its price snapshot for internal estimates.
                      settings.documentEmbeddingProvider === "openai"
                        ? (settings.documentEmbeddingBillingMode ?? "usage_only")
                        : "usage_only",
                      policyActivatedAt,
                      settings.documentEmbeddingRateMicrosPerMillionBytes ?? 0,
                    );
                    if (frozenPolicy.mode === "awaiting_review") {
                      result.deferred++;
                      return null;
                    }
                    if (frozenPolicy.mode === "obsolete") {
                      result.unavailable++;
                      return null;
                    }
                    // An already-priced generation cannot become free when the
                    // operator turns off paid embedding. Retain its checkpoint and
                    // retry only after paid mode is restored; never call the provider
                    // or append a batch that the live policy would not debit.
                    if (frozenPolicy.mode === "credits" && !paidDocumentEmbedding(settings)) {
                      await deferKnowledgeIndexJob(lockedDb, claim);
                      result.deferred++;
                      return null;
                    }
                    const paid = frozenPolicy.mode === "credits";
                    if (paid && claim.billingAttribution.kind === "unknown") {
                      // Unknown legacy/source-preparation causality is not service.
                      // Keep the checkpoint without making an uncountable paid call.
                      observability.warn("Paid Knowledge indexing awaits initiating attribution", {
                        errorCode: "knowledge_index_attribution_unavailable",
                      });
                      await deferKnowledgeIndexJob(lockedDb, claim);
                      result.deferred++;
                      return null;
                    }
                    // A workspace that turned Opengeni credits off is never debited.
                    // Wait like an unfunded generation (no provider call, checkpoint
                    // kept); the job re-checks each minute and resumes once credits
                    // are turned back on.
                    if (
                      paid &&
                      (await workspaceCreditsDisabled(lockedDb, current.billingWorkspaceId))
                    ) {
                      await waitKnowledgeIndexForFunding(lockedDb, claim);
                      result.deferred++;
                      return null;
                    }
                    if (paid && current.nextIndex === 0) {
                      // Funded like the work that added the document (API keys: credits).
                      const balance = await getSpendableCreditBalance(
                        lockedDb,
                        claim.accountId,
                        undefined,
                        undefined,
                        undefined,
                        await billingOriginForAttribution(lockedDb, {
                          accountId: claim.accountId,
                          workspaceId: current.billingWorkspaceId,
                          attribution: claim.billingAttribution,
                        }),
                      );
                      if (balance.balanceMicros <= 0) {
                        await waitKnowledgeIndexForFunding(lockedDb, claim);
                        result.deferred++;
                        return null;
                      }
                    }
                    if (paid) {
                      const refusal = await checkWorkspaceAllowance(lockedDb, {
                        accountId: claim.accountId,
                        workspaceId: current.billingWorkspaceId,
                        subjectId:
                          claim.billingAttribution.kind === "turn" ||
                          claim.billingAttribution.kind === "human"
                            ? claim.billingAttribution.initiatingHumanSubjectId
                            : null,
                      });
                      if (refusal) {
                        await deferKnowledgeIndexJob(lockedDb, claim);
                        result.deferred++;
                        return null;
                      }
                    }
                    if (
                      settings.usageLimitsMode === "static" ||
                      settings.usageLimitsMode === "managed"
                    ) {
                      const limit =
                        configuredStaticUsageLimits(settings).maxDocumentIndexedChunksPerWorkspace;
                      if (limit) {
                        const now = new Date();
                        const used = await sumUsageQuantity(lockedDb, {
                          workspaceId: current.billingWorkspaceId,
                          eventType: "document.indexed",
                          since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
                        });
                        if (used + chunks.length > limit) throw new KnowledgeIndexUsageLimitError();
                      }
                    }
                    // EU-only: Knowledge text is never sent to an embedding route
                    // without an EU residency record. The job keeps its checkpoint
                    // and waits; keyword search covers the entry meanwhile.
                    if (
                      !embedder.local &&
                      !(await sideFeatureAllowedForWorkspace(
                        lockedDb,
                        settings,
                        { accountId: claim.accountId, workspaceId: current.billingWorkspaceId },
                        knowledgeEmbeddingTarget(embedder),
                      ))
                    ) {
                      await deferKnowledgeIndexJob(lockedDb, claim);
                      result.deferred++;
                      return null;
                    }
                    // Every gate has passed. Without the chunks in hand, the job
                    // waits for them outside this transaction, which is rolled
                    // back, and comes back.
                    if (!holds(chunks.length)) throw new KnowledgeIndexRateWait(chunks.length);
                    const inputs = chunks.map((chunk) => chunk.embeddingInput);
                    const bytes = inputs.reduce(
                      (sum, input) => sum + Buffer.byteLength(input, "utf8"),
                      0,
                    );
                    // A stopped pass keeps nothing the gates wrote.
                    const stop = stopped();
                    if (stop) throw new KnowledgeIndexPassStopped(stop);
                    return { current, chunks, more, frozenPolicy, paid, inputs, bytes };
                  }
                  await finish(lockedDb, current.nextIndex, chunks.length, more);
                  return null;
                },
              );
              if (admitted) {
                const { current, chunks, more, frozenPolicy, paid, inputs, bytes } = admitted;
                stage = "embedding";
                // The last look before the provider: no request starts after
                // cancellation or the hard stop.
                const stop = stopped();
                if (stop) throw new KnowledgeIndexPassStopped(stop);
                // Every gate has passed: the chunks leave the allowance now,
                // whatever the request's outcome. Sent once; a failure is
                // retried by the job's backoff, not by the provider client. The
                // request ends with the pass: the signal aborts it, and the pass
                // does not wait for a call that ignores the signal. From here on
                // the call's own outcome decides, unless the pass cuts it short.
                sending(chunks.length);
                // (The embedder's own promise goes to the race: see there.)
                // Each provider request also gets its own usage record,
                // even when the batch is not stored or the pass stops
                // afterwards: the provider bills the request anyway.
                const vectors = await unlessStopped(stopSignal, () =>
                  withInternalEmbeddingUsage(
                    {
                      db,
                      settings,
                      accountId: claim.accountId,
                      workspaceId: current.billingWorkspaceId,
                      purpose: "knowledge_indexing",
                      ...(embedder.local
                        ? {}
                        : {
                            processingResidency: sideFeatureProcessingResidency(
                              settings,
                              knowledgeEmbeddingTarget(embedder),
                            ),
                          }),
                      onError: (error) =>
                        observability.warn("Knowledge embedding usage record failed", {
                          error: error instanceof Error ? error.name : typeof error,
                        }),
                    },
                    () => embedder.embedMany(inputs, { retry: false, signal: stopSignal }),
                  ),
                );
                if (vectors.length !== chunks.length)
                  throw new Error("Incomplete Knowledge embeddings");
                stage = "processing";
                await withWorkspaceUsageLock(db, source.billingWorkspaceId, async (lockedDb) => {
                  const latest = await readKnowledgeIndexSource(lockedDb, claim);
                  if (latest?.nextIndex !== current.nextIndex) {
                    result.unavailable++;
                    return;
                  }
                  // A reviewer may have rejected this revision during the provider
                  // call. The DB guard holds its publication row through settlement.
                  if (paid) {
                    const publication = await guardPaidKnowledgeIndexPublication(lockedDb, claim);
                    if (publication !== "published") {
                      if (publication === "obsolete") result.unavailable++;
                      else result.deferred++;
                      return;
                    }
                  }
                  const appended = await appendKnowledgeIndexChunks(
                    lockedDb,
                    claim,
                    current.nextIndex,
                    chunks.map((chunk, index) => ({ ...chunk, embedding: vectors[index]! })),
                  );
                  if (appended.status !== "running") {
                    result.unavailable++;
                    return;
                  }
                  stored = chunks.length;
                  await recordUsageEvent(lockedDb, {
                    accountId: claim.accountId,
                    workspaceId: current.billingWorkspaceId,
                    eventType: "document.indexed",
                    quantity: chunks.length,
                    unit: "chunk",
                    sourceResourceType: "knowledge_revision",
                    sourceResourceId: claim.revisionId,
                    idempotencyKey: `knowledge.indexed:${claim.revisionId}:${claim.generation}:${current.nextIndex}`,
                  });
                  await recordUsageEvent(lockedDb, {
                    accountId: claim.accountId,
                    workspaceId: current.billingWorkspaceId,
                    eventType: "document.embedding_bytes",
                    quantity: bytes,
                    unit: "byte",
                    sourceResourceType: "knowledge_revision",
                    sourceResourceId: claim.revisionId,
                    idempotencyKey: `knowledge.embedding_bytes:${claim.revisionId}:${claim.generation}:${current.nextIndex}`,
                    // Where the chunks were embedded (a local embedder sends nothing).
                    ...(embedder.local
                      ? {}
                      : {
                          processingResidency: sideFeatureProcessingResidency(
                            settings,
                            knowledgeEmbeddingTarget(embedder),
                          ),
                        }),
                  });
                  if (
                    frozenPolicy.mode === "shadow" &&
                    frozenPolicy.rateMicrosPerMillionBytes > 0
                  ) {
                    const estimate = documentEmbeddingCostMicros(
                      {
                        ...settings,
                        documentEmbeddingRateMicrosPerMillionBytes:
                          frozenPolicy.rateMicrosPerMillionBytes,
                      },
                      bytes,
                    );
                    if (estimate > 0)
                      await recordUsageEvent(lockedDb, {
                        accountId: claim.accountId,
                        workspaceId: current.billingWorkspaceId,
                        eventType: "document.embedding_shadow_estimate",
                        quantity: estimate,
                        unit: "micro_usd",
                        sourceResourceType: "knowledge_revision",
                        sourceResourceId: claim.revisionId,
                        idempotencyKey: `knowledge.embedding_shadow:${claim.revisionId}:${claim.generation}:${current.nextIndex}`,
                      });
                  }
                  if (paid) {
                    const cost = documentEmbeddingCostMicros(
                      {
                        ...settings,
                        documentEmbeddingRateMicrosPerMillionBytes:
                          frozenPolicy.rateMicrosPerMillionBytes,
                      },
                      bytes,
                    );
                    if (cost > 0)
                      await applyCreditDebitAfterUse(lockedDb, {
                        accountId: claim.accountId,
                        workspaceId: current.billingWorkspaceId,
                        type: "document_embedding_debit",
                        amountMicros: cost,
                        sourceType: "knowledge_revision",
                        sourceId: claim.revisionId,
                        idempotencyKey: `knowledge.embedding:${claim.revisionId}:${claim.generation}:${current.nextIndex}`,
                        metadata: {
                          ...creditDebitAttributionMetadata(claim.billingAttribution),
                          model: claim.model,
                          bytes,
                          chunks: chunks.length,
                          rateMicrosPerMillionBytes: frozenPolicy.rateMicrosPerMillionBytes,
                        },
                      });
                  }
                  await finish(lockedDb, current.nextIndex, chunks.length, more);
                });
              }
            } catch (error) {
              if (!(error instanceof KnowledgeIndexRateWait)) throw error;
              await allow(error.chunks);
              continue;
            }
            break;
          }
          round.embedded += stored;
        } catch (error) {
          // A request the pass did not send, or one it cut short, says
          // nothing about the provider. The batch's transaction has rolled
          // back; the job is given back as it was claimed. Only the pass's own
          // error means that. A provider's rejection that arrived before the
          // stop is a provider failure below, with its backoff, even when the
          // hard stop or cancellation has come by now: the clock and the
          // cancellation flag are not consulted here.
          if (error instanceof KnowledgeIndexPassStopped) {
            round.stopped = error.why;
            await release(claim);
            continue;
          }
          // Provider failures retain the last completed projection. The durable
          // queue owns retry/backoff; do not retry an entire activity implicitly.
          // The stored reason stays the SQL lifecycle's fixed code; the log
          // carries the content-free class/code of the actual cause.
          const diagnostic = knowledgeIndexFailureDiagnostic(stage, error);
          if (diagnostic.errorCode === "knowledge_index_embedding_failed")
            round.providerFailed = true;
          observability.warn("Knowledge indexing batch deferred", diagnostic);
          await deferKnowledgeIndexJob(db, claim).catch((deferError: unknown) => {
            const deferDiagnostic = knowledgeIndexFailureDiagnostic("processing", deferError);
            observability.warn("Knowledge indexing batch deferral failed", {
              ...deferDiagnostic,
              errorCode: "knowledge_index_defer_failed",
            });
          });
          result.deferred++;
        }
      }
      return round;
    },
  };
  return {
    // Heartbeats while the pass runs, with its counts as details, so a lost
    // worker ends the fixed-id execution within the heartbeat timeout.
    indexKnowledge: async (): Promise<KnowledgeIndexResult> => {
      const result: KnowledgeIndexResult = {
        completed: 0,
        advanced: 0,
        deferred: 0,
        unavailable: 0,
      };
      // Read first: the pass's budget and hard stop are counted from here,
      // as closely as this code can see the start its timeout is counted from.
      const enteredAt = clock();
      return await withActivityLivenessHeartbeat(
        () => ({ ...result }),
        async () => await pass.indexKnowledge(result, enteredAt),
        options.liveness,
      );
    },
  };
}
