import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  claimGitHubWebhooks,
  countGitHubWebhooks,
  enqueueGitHubWebhook,
  finishGitHubWebhook,
  pruneGitHubWebhooks,
  releaseGitHubWebhook,
  retryGitHubWebhook,
  type Database,
  type QueuedGitHubWebhook,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import {
  acceptGitHubWebhook,
  githubWebhooksReachSources,
  recordGitHubWebhook,
  restoreGitHubWebhook,
  type AcceptedGitHubWebhook,
  type GitHubWebhookIntakeResult,
  type VerifiedGitHubDelivery,
} from "./github-source";
import { GITHUB_DELIVERY_RETENTION_MS } from "./github-redelivery";

/**
 * Fast acknowledgement for the deployment's GitHub App webhooks.
 *
 * A verified delivery is recorded while GitHub waits, as before, by up to
 * `inlineConcurrency` requests at a time per replica and for up to
 * `inlineBudgetMs` each. Beyond that the delivery is kept in
 * github_webhook_intake (one row per X-GitHub-Delivery) and answered 202,
 * and this replica's processor, or any other's, records it in the background
 * on a small pool of its own. A burst then holds at most `inlineConcurrency`
 * of the shared pool's connections per replica, and GitHub gets its answer
 * after at most the budget plus one insert into the queue.
 *
 * A delivery over budget goes on recording in its request; its row waits a
 * lease first, so the processor takes it only if that request fails or its
 * replica dies. Recording twice is harmless: sources skip a delivery id they
 * have. Without the table (a database before migration 2112) every delivery
 * is recorded while GitHub waits.
 */
export type GitHubWebhookIntake = {
  receive(input: {
    /** The shared pool, as for any request. */
    db: Database;
    headers: Headers;
    body: Uint8Array;
    onVerified: (delivery: VerifiedGitHubDelivery) => Promise<void>;
  }): Promise<GitHubWebhookIntakeResult | { outcome: "queued" }>;
  /** Run the processor until the returned stop resolves. */
  start(input: {
    onVerified: (delivery: VerifiedGitHubDelivery) => Promise<void>;
  }): () => Promise<void>;
  /**
   * Wait, up to `timeoutMs`, for deliveries answered over budget that are
   * still recording, so their bookkeeping runs before the pools close.
   */
  settle(timeoutMs?: number): Promise<void>;
};

export type GitHubWebhookIntakeOptions = {
  /** A small pool of its own: queue writes and the processor. */
  queueDb: Database;
  settings: Settings;
  observability?: Pick<Observability, "error" | "warn" | "incrementCounter" | "setGauge">;
  inlineConcurrency?: number;
  inlineBudgetMs?: number;
  processConcurrency?: number;
  idlePollMs?: number;
};

export const GITHUB_WEBHOOK_INLINE_CONCURRENCY = 8;
export const GITHUB_WEBHOOK_INLINE_BUDGET_MS = 3_000;
export const GITHUB_WEBHOOK_PROCESS_CONCURRENCY = 4;
/** How long a claimed or still-recording delivery is left to its holder. */
const LEASE_MS = 60_000;
/**
 * A kept delivery is retried until it is as old as GitHub keeps deliveries
 * (3 days), then given up (kept with dead_at). GitHub got a 202, so neither
 * it nor the redelivery reconciler sends it again: the queue has to last as
 * long as a 5xx answer's redeliveries would have.
 */
const GIVE_UP_AFTER_MS = GITHUB_DELIVERY_RETENTION_MS;
/**
 * Tries a delivery gets before it can be given up, so one an operator
 * requeues (attempts back to 0) is tried again for a while, not once.
 */
const GIVE_UP_AFTER_ATTEMPTS = 12;
const RETRY_BASE_MS = 5_000;
/** Hourly at most: about 80 tries in 3 days for a delivery that always fails. */
const RETRY_MAX_MS = 60 * 60_000;
/** At most this many of one installation's deliveries per claim. */
const PER_INSTALLATION = 4;
const IDLE_POLL_MS = 15_000;
/**
 * After a claim that found deliveries, one that finds none looks again this
 * soon: another replica may only have been holding the next ones.
 */
const RECHECK_MS = 1_000;
/** After finding no table, look again this much later. */
const UNAVAILABLE_MS = 60_000;
const GAUGE_EVERY_MS = 30_000;
const PRUNE_EVERY_MS = 60 * 60_000;
/** Given-up deliveries are kept as long as delivery bodies are. */
const DEAD_RETENTION_MS = 7 * 24 * 60 * 60_000;

const COUNTER = "opengeni_github_webhook_intake_total";
const COUNTER_HELP = "GitHub App webhook deliveries by how they were recorded.";

export function githubWebhookRetryInMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export function createGitHubWebhookIntake(
  options: GitHubWebhookIntakeOptions,
): GitHubWebhookIntake {
  const { queueDb, settings, observability } = options;
  const inlineConcurrency = options.inlineConcurrency ?? GITHUB_WEBHOOK_INLINE_CONCURRENCY;
  const inlineBudgetMs = options.inlineBudgetMs ?? GITHUB_WEBHOOK_INLINE_BUDGET_MS;
  const processConcurrency = Math.max(
    1,
    options.processConcurrency ?? GITHUB_WEBHOOK_PROCESS_CONCURRENCY,
  );
  const idlePollMs = options.idlePollMs ?? IDLE_POLL_MS;
  let inline = 0;
  let unavailableUntil = 0;
  let wake: (() => void) | undefined;
  /** A delivery was kept while the processor wasn't resting: don't rest next. */
  let wakePending = false;
  const nudge = () => {
    if (wake) wake();
    else wakePending = true;
  };
  /** Bookkeeping of deliveries answered over budget, still recording. */
  const lateWork = new Set<Promise<unknown>>();

  const count = (outcome: string, amount = 1) =>
    observability?.incrementCounter({
      name: COUNTER,
      help: COUNTER_HELP,
      labels: { outcome },
      amount,
    });
  const unavailable = () => {
    unavailableUntil = Date.now() + UNAVAILABLE_MS;
  };
  const enqueue = async (webhook: AcceptedGitHubWebhook, availableInMs: number) => {
    const result = await enqueueGitHubWebhook(queueDb, {
      deliveryId: webhook.deliveryId!,
      installationId: webhook.delivery.installationId!,
      event: webhook.delivery.event,
      body: webhook.body,
      receivedAt: webhook.delivery.receivedAt,
      availableInMs,
    });
    if (result === "unavailable") unavailable();
    return result;
  };

  const receive: GitHubWebhookIntake["receive"] = async (input) => {
    const accepted = acceptGitHubWebhook({
      settings,
      headers: input.headers,
      body: input.body,
      onVerified: true,
    });
    if (accepted.outcome !== "accepted") return accepted;
    const { webhook } = accepted;
    const record = () =>
      recordGitHubWebhook({ db: input.db, settings, webhook, onVerified: input.onVerified });
    const queueable =
      webhook.deliveryId !== null &&
      webhook.delivery.installationId !== null &&
      githubWebhooksReachSources(settings) &&
      Date.now() >= unavailableUntil;
    if (!queueable) return { outcome: "received", deliveries: await record() };

    if (inline >= inlineConcurrency) {
      const queued = await enqueue(webhook, 0);
      if (queued !== "unavailable") {
        count("queued");
        nudge();
        return { outcome: "queued" };
      }
      return { outcome: "received", deliveries: await record() };
    }

    inline += 1;
    const work = record().finally(() => {
      inline -= 1;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), inlineBudgetMs);
    });
    try {
      const first = await Promise.race([work, late]);
      if (first !== "late") {
        count("inline");
        return { outcome: "received", deliveries: first };
      }
    } finally {
      clearTimeout(timer);
    }
    // Over budget: keep it, in case this request never finishes, and answer.
    const queued = await enqueue(webhook, LEASE_MS).catch((error: unknown) => {
      observability?.warn("Could not keep a slow GitHub webhook delivery; still recording it", {
        op: "github_webhook_intake",
        error: errorMessage(error),
      });
      return "unavailable" as const;
    });
    if (queued === "unavailable") {
      return { outcome: "received", deliveries: await work };
    }
    count("late");
    const deliveryId = webhook.deliveryId!;
    const bookkeeping = work
      .then(
        () => finishGitHubWebhook(queueDb, deliveryId),
        (error: unknown) =>
          releaseGitHubWebhook(queueDb, { deliveryId, error: errorMessage(error) }).then(() =>
            nudge(),
          ),
      )
      .catch((error: unknown) =>
        observability?.warn(
          "GitHub webhook delivery bookkeeping failed; the processor retries it",
          {
            op: "github_webhook_intake",
            error: errorMessage(error),
          },
        ),
      );
    lateWork.add(bookkeeping);
    void bookkeeping.finally(() => lateWork.delete(bookkeeping));
    return { outcome: "queued" };
  };

  const settle: GitHubWebhookIntake["settle"] = async (timeoutMs) => {
    const settled = (async () => {
      while (lateWork.size > 0) await Promise.allSettled([...lateWork]);
    })();
    if (timeoutMs === undefined) return settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
    clearTimeout(timer);
  };

  const start: GitHubWebhookIntake["start"] = ({ onVerified }) => {
    let stopped = false;
    let after = -1;
    let gaugedAt = 0;
    let prunedAt = Date.now();
    /** Claimed deliveries no lane has taken yet. */
    const ready: QueuedGitHubWebhook[] = [];
    /** The claim in flight: how long to rest after it (0: it found some). */
    let claiming: Promise<number> | undefined;
    let productive = false;
    let idle: Promise<void> | undefined;

    const recordQueued = async (row: QueuedGitHubWebhook) => {
      const restored = restoreGitHubWebhook({
        headers: new Headers({ "x-github-event": row.event, "x-github-delivery": row.deliveryId }),
        body: row.body,
        receivedAt: row.receivedAt,
      });
      try {
        if (restored.outcome !== "accepted") throw new Error(restored.reason);
        await recordGitHubWebhook({ db: queueDb, settings, webhook: restored.webhook, onVerified });
        await finishGitHubWebhook(queueDb, row.deliveryId);
        count("processed");
      } catch (error) {
        const dead =
          restored.outcome !== "accepted" ||
          (Date.now() - row.receivedAt.getTime() >= GIVE_UP_AFTER_MS &&
            row.attempts >= GIVE_UP_AFTER_ATTEMPTS);
        const message = errorMessage(error);
        try {
          await retryGitHubWebhook(queueDb, {
            deliveryId: row.deliveryId,
            attempts: row.attempts,
            error: message,
            retryInMs: githubWebhookRetryInMs(row.attempts),
            dead,
          });
        } catch {
          // Its lease runs out and a later claim retries it.
        }
        count(dead ? "dead" : "retried");
        const report = dead ? observability?.error : observability?.warn;
        report?.call(
          observability,
          dead
            ? "Gave up recording a GitHub webhook delivery; it is kept for an operator to requeue (why: github_webhook_intake.last_error)"
            : "Recording a GitHub webhook delivery failed; it is retried later (why: github_webhook_intake.last_error)",
          {
            op: "github_webhook_intake",
            // The X-GitHub-Delivery, the row's key: the one id public logs keep.
            correlationId: row.deliveryId,
            deliveryId: row.deliveryId,
            installationId: row.installationId,
            attempts: row.attempts,
            error: message,
          },
        );
      }
    };

    /** Claim the next few into `ready`; whether it found any, so more may wait. */
    const claim = async (): Promise<boolean> => {
      if (Date.now() < unavailableUntil) return false;
      const limit = processConcurrency * 2;
      let claimed = await claimGitHubWebhooks(queueDb, {
        limit,
        perInstallation: PER_INSTALLATION,
        leaseMs: LEASE_MS,
        afterInstallationId: after,
      });
      if (claimed !== "unavailable" && claimed.length === 0 && after !== -1) {
        after = -1;
        claimed = await claimGitHubWebhooks(queueDb, {
          limit,
          perInstallation: PER_INSTALLATION,
          leaseMs: LEASE_MS,
          afterInstallationId: after,
        });
      }
      if (claimed === "unavailable") {
        unavailable();
        return false;
      }
      // A short claim reached the last installation waiting: start over next.
      after = claimed.length === limit ? Math.max(...claimed.map((row) => row.installationId)) : -1;
      ready.push(...claimed);
      return claimed.length > 0;
    };

    const housekeeping = async () => {
      const now = Date.now();
      if (now - gaugedAt >= GAUGE_EVERY_MS && observability) {
        gaugedAt = now;
        const counts = await countGitHubWebhooks(queueDb);
        if (counts !== "unavailable") {
          for (const [state, value] of Object.entries(counts)) {
            observability.setGauge({
              name: "opengeni_github_webhook_intake_deliveries",
              help: "GitHub App webhook deliveries kept to record later, waiting or given up.",
              labels: { state },
              value,
            });
          }
        }
      }
      if (now - prunedAt >= PRUNE_EVERY_MS) {
        prunedAt = now;
        await pruneGitHubWebhooks(queueDb, { retentionMs: DEAD_RETENTION_MS });
      }
    };

    /** Until a delivery is kept (`nudge`) or `ms` pass; shared by the lanes. */
    const rest = (ms: number) => {
      if (wakePending) {
        wakePending = false;
        return Promise.resolve();
      }
      return (idle ??= new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
          clearTimeout(timer);
          wake = undefined;
          idle = undefined;
          resolve();
        }
        wake = done;
      }));
    };

    /**
     * The next claimed delivery. When none is left, one lane claims more
     * while the others wait for that claim; when the claim finds none, they
     * rest. Once stopped, only what was claimed already.
     */
    const take = async (): Promise<QueuedGitHubWebhook | undefined> => {
      for (;;) {
        const row = ready.shift();
        // `stopped` is set by the returned stop function.
        if (row || stopped) return row;
        claiming ??= (async () => {
          try {
            let found = false;
            try {
              found = await claim();
            } catch (error) {
              observability?.error("GitHub webhook processor claim failed; it will retry", {
                op: "github_webhook_intake",
                error: errorMessage(error),
              });
            }
            try {
              await housekeeping();
            } catch (error) {
              observability?.warn("GitHub webhook processor housekeeping failed", {
                op: "github_webhook_intake",
                error: errorMessage(error),
              });
            }
            const restMs = found ? 0 : productive ? RECHECK_MS : idlePollMs;
            productive = found;
            // Lanes that went to rest while this claim ran share what it found.
            if (found) wake?.();
            return restMs;
          } finally {
            claiming = undefined;
          }
        })();
        const restMs = await claiming;
        if (restMs > 0 && !stopped && ready.length === 0) await rest(restMs);
      }
    };

    // Each lane records one delivery at a time and takes the next as soon as
    // it is done, so one slow delivery holds up only its own lane.
    const lane = async () => {
      for (;;) {
        const row = await take();
        if (!row) return;
        await recordQueued(row).catch((error: unknown) =>
          observability?.error("Recording a kept GitHub webhook delivery failed", {
            op: "github_webhook_intake",
            correlationId: row.deliveryId,
            error: errorMessage(error),
          }),
        );
      }
    };
    const lanes = Promise.allSettled(Array.from({ length: processConcurrency }, lane));

    return async () => {
      stopped = true;
      wake?.();
      await lanes;
    };
  };

  return { receive, start, settle };
}
