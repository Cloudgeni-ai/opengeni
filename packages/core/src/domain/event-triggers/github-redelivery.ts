import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  claimGitHubWebhookReconciliation,
  finishGitHubWebhookReconciliation,
  listDueGitHubWebhookRedeliveries,
  recordGitHubWebhookRedelivery,
  saveGitHubWebhookScanPage,
  summarizeUnsettledGitHubWebhookDeliveries,
  type Database,
} from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { githubWebhookUrl } from "./github-source";
import { inboundWebhookBaseUrl } from "./webhook-url";

/**
 * Asks GitHub again for the App's webhook deliveries that failed, so events
 * sent while Opengeni was down or failing still arrive. GitHub keeps every
 * delivery attempt of an App for three days and redelivers one on request;
 * a redelivery carries the original `X-GitHub-Delivery`, so a workspace that
 * already stored it skips it and each event is recorded once.
 *
 * One replica at a time runs a pass (a lease in the database). A pass reads
 * the attempts newest first, back to a little before the newest attempt the
 * last finished scan covered (on the first scan, as far as GitHub keeps
 * them), and saves each page as it reads it: what the page says about each
 * delivery that failed or was redelivered, and where the scan continues. A
 * busy App records tens of thousands of attempts a day, so a first scan can
 * be hundreds of pages; a pass reads for at most SCAN_BUDGET_MS and the next
 * one, a minute later, continues where it stopped. A page that fails loses
 * nothing read before it, and the pass still asks for the redeliveries that
 * are due from what earlier pages said, unless the scan had not read its
 * newest page yet (a delivery may have succeeded since).
 *
 * A delivery is settled once an attempt of it succeeded, or its latest
 * attempt failed in a way that asking again can't fix (the receiver refused
 * it). Otherwise (no response, 408, 429 or a 5xx) it is redelivered once its
 * wait is over: one minute after its latest attempt, doubling with each
 * redelivery asked for. At most MAX_REDELIVERIES_PER_PASS per pass: those
 * never asked for first, oldest first, then those asked for longest ago.
 * When that many were due the next pass follows a minute later, so a long
 * outage is caught up steadily without tripping GitHub's limits.
 *
 * Only this deployment's own App, and only while it sends its webhooks here:
 * another receiver's failures are not ours to repeat. Slack offers no
 * redelivery; it retries a failed event three times within about an hour.
 */

/** How long GitHub keeps an App's delivery attempts. */
export const GITHUB_DELIVERY_RETENTION_MS = 3 * 24 * 60 * 60_000;
export const GITHUB_RECONCILE_INTERVAL_MS = 5 * 60_000;
const RECONCILE_LEASE_MS = 10 * 60_000;
/** GitHub may list an attempt a little after it was made. */
const LISTING_DELAY_MS = 5 * 60_000;
/** How long a pass reads pages before it leaves the rest to the next pass. */
const SCAN_BUDGET_MS = 2 * 60_000;
/** How long a pass runs before it stops asking for redeliveries; well inside the lease. */
const PASS_BUDGET_MS = 4 * 60_000;
const MAX_REDELIVERIES_PER_PASS = 40;
/** Failed redelivery requests (no answer, 5xx) after which a pass stops asking. */
const MAX_REDELIVERY_FAILURES_PER_PASS = 3;
/**
 * Passes in which GitHub refused (400 or 422) to redeliver a delivery, while
 * taking the next one, before it is given up.
 */
const REDELIVERY_REFUSALS_TO_GIVE_UP = 3;
/** Passes in a row on which GitHub refused the saved cursor before it is dropped. */
const SCAN_FAILURES_TO_RESTART = 3;
/** Delivery states are kept this long after GitHub stops keeping their attempts. */
const FORGET_MARGIN_MS = 60 * 60_000;

export type GitHubWebhookAttempt = {
  /**
   * The attempt's id. GitHub's ids are past 2^53, where a number is rounded
   * to another attempt's id, so give `attemptId` too; an attempt with
   * neither an exact id nor a safe-integer `id` is skipped.
   */
  id: number;
  /** The attempt's exact id in decimal; used instead of `id` when given. */
  attemptId?: string;
  guid: string;
  deliveredAt: Date;
  /** The receiver's HTTP status; 0 when GitHub got no response. */
  statusCode: number;
  /** A redelivery of an earlier attempt, rather than the delivery's first attempt (false when left out). */
  redelivery?: boolean;
};

/** The App's webhook settings and delivery record on GitHub. */
export type GitHubWebhookRedeliveryPort = {
  appId: string;
  getWebhookUrl(): Promise<string | null>;
  /** One page of attempts, newest first; `cursor` continues from an earlier page. */
  listAttempts(cursor: string | null): Promise<{
    attempts: GitHubWebhookAttempt[];
    nextCursor: string | null;
  }>;
  /** Redeliver by the attempt's id, when the port has no `redeliverExact`. */
  redeliver(attemptId: number): Promise<void>;
  /** Redeliver by the attempt's exact id in decimal; used instead of `redeliver` when given. */
  redeliverExact?(attemptId: string): Promise<void>;
};

/**
 * The attempt's exact id in decimal, or null when the port gave none it can
 * be sure of, or (redelivering by number only) can't name.
 */
function exactAttemptId(attempt: GitHubWebhookAttempt, exactCapable: boolean): string | null {
  const id =
    attempt.attemptId !== undefined
      ? /^\d{1,19}$/u.test(attempt.attemptId)
        ? attempt.attemptId
        : null
      : Number.isSafeInteger(attempt.id) && attempt.id >= 0
        ? String(attempt.id)
        : null;
  return id !== null && (exactCapable || Number.isSafeInteger(Number(id))) ? id : null;
}

export type GitHubWebhookReconcilerDeps = {
  db: Database;
  settings: Pick<Settings, "publicBaseUrl" | "webhookBaseUrl">;
  github: GitHubWebhookRedeliveryPort;
  observability?:
    | (Pick<Observability, "warn" | "error"> & Partial<Pick<Observability, "info">>)
    | undefined;
  now?: () => Date;
};

export type GitHubWebhookReconcileResult =
  | { ran: false }
  | {
      ran: true;
      redelivered: number;
      /** Unsettled deliveries GitHub still keeps, after this pass. */
      unsettled: number;
      /** False when the scan has more pages, which the next pass reads. */
      caughtUp: boolean;
      /** Attempts this pass read. */
      examined: number;
    };

/** What a pass was doing when it failed. */
export type GitHubWebhookReconcileStep =
  | "webhook_config"
  | "list_deliveries"
  | "database"
  | "lease";

/**
 * A failed pass: its step, how far it got and the underlying error (`cause`).
 * Its message is the step and the cause's message, which is what the row's
 * last_error keeps.
 */
export class GitHubWebhookReconcileError extends Error {
  override readonly name = "GitHubWebhookReconcileError";

  constructor(
    readonly step: GitHubWebhookReconcileStep,
    cause: unknown,
    readonly progress: { attemptsRead: number; redelivered: number; elapsedMs: number },
  ) {
    super(`${step}: ${errorMessage(cause)}`, { cause });
  }
}

/** The HTTP status a GitHub API error carries, if any. */
function httpStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isInteger(status) ? status : null;
}

function errorType(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}

/**
 * Log attributes for a failed pass: the step, the underlying error's kind
 * (`TimeoutError`, `GitHubAppApiError`, ...) and HTTP status, how many
 * attempts it read, how many redeliveries it still asked for and how long it
 * ran. No messages, ids or URLs.
 */
export function githubWebhookReconcileFailureAttributes(
  error: unknown,
): Record<string, string | number> {
  if (!(error instanceof GitHubWebhookReconcileError)) {
    return { op: "github_webhook_reconcile", "error.type": errorType(error) };
  }
  const status = httpStatus(error.cause);
  return {
    op: "github_webhook_reconcile",
    dependency: error.step,
    "error.type": errorType(error.cause),
    ...(status === null ? {} : { "error.status_code": status }),
    examined: error.progress.attemptsRead,
    redelivered: error.progress.redelivered,
    durationMs: error.progress.elapsedMs,
  };
}

function sameUrl(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/** GitHub refused a request outright: a 4xx other than a timeout or rate limit. */
function refusedRequest(error: unknown): boolean {
  const status = httpStatus(error);
  return status === 400 || status === 404 || status === 410 || status === 422;
}

/** One reconciler pass, if one is due and no other replica runs it. */
export async function reconcileGitHubWebhookDeliveries(
  deps: GitHubWebhookReconcilerDeps,
): Promise<GitHubWebhookReconcileResult> {
  const { github, db } = deps;
  const appId = github.appId;
  const clock = () => deps.now?.() ?? new Date();
  const claim = await claimGitHubWebhookReconciliation(db, appId, RECONCILE_LEASE_MS);
  if (!claim) return { ran: false };
  const started = clock().getTime();
  const elapsed = () => clock().getTime() - started;
  let step: GitHubWebhookReconcileStep = "webhook_config";
  let attemptsRead = 0;
  let redelivered = 0;
  let cursorRefused = false;
  /** The pass dropped the saved scan and has saved no page since. */
  let scanDropped = false;
  try {
    const baseUrl = inboundWebhookBaseUrl(deps.settings);
    const receiver = baseUrl ? githubWebhookUrl(baseUrl) : null;
    const webhookUrl = await github.getWebhookUrl();
    if (!receiver || !webhookUrl || !sameUrl(webhookUrl, receiver)) {
      // Not ours to repeat; nothing before now needs looking at later. The
      // scan's boundary is set a listing delay ahead, so the next scan,
      // which reads back a listing delay before it, starts reading at now.
      const now = clock();
      step = "database";
      await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
        nextRunAt: new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS),
        outcome: {
          kind: "success",
          settledBefore: now,
          restartScanThrough: new Date(now.getTime() + LISTING_DELAY_MS),
        },
      });
      return { ran: true, redelivered: 0, unsettled: 0, caughtUp: true, examined: 0 };
    }

    const keptSince = started - GITHUB_DELIVERY_RETENTION_MS;
    const scannedThrough = claim.scannedThroughAt ?? claim.scanFrom;
    // A listing delay before the newest attempt the last finished scan
    // covered, but never before the App's cutoff: migration 2019's snapshot
    // of where the release before would read from next (it allows for the
    // delay), or the App's latest receiver change exactly.
    const floor = Math.max(
      keptSince,
      claim.scanFrom?.getTime() ?? keptSince,
      claim.scannedThroughAt ? claim.scannedThroughAt.getTime() - LISTING_DELAY_MS : keptSince,
    );
    let scan = claim.scan;
    let restarted = false;
    let caughtUp = false;
    let pagesSaved = 0;
    let topAt: Date | null = scan?.topAt ?? null;
    let listFailure: unknown = null;
    try {
      for (;;) {
        step = "list_deliveries";
        let page: Awaited<ReturnType<GitHubWebhookRedeliveryPort["listAttempts"]>>;
        try {
          page = await github.listAttempts(scan?.cursor ?? null);
        } catch (error) {
          // GitHub refused the saved cursor. Once is no proof it went stale (a
          // 422 can be throttling), so the pass fails and keeps it; when the
          // passes before failed on it too, scan again from the newest page,
          // back to the same place. Pages already folded in fold in again unchanged.
          const refusedSaved =
            scan !== null && !restarted && pagesSaved === 0 && refusedRequest(error);
          if (!refusedSaved || claim.scanFailures < SCAN_FAILURES_TO_RESTART - 1) {
            cursorRefused = refusedSaved;
            throw error;
          }
          scan = null;
          topAt = null;
          restarted = true;
          scanDropped = true;
          continue;
        }
        attemptsRead += page.attempts.length;
        // A new scan covers up to its newest attempt, or to what GitHub surely
        // lists by now when that is later, so a quiet App's scans move on too.
        topAt ??= new Date(
          Math.max(
            clock().getTime() - LISTING_DELAY_MS,
            ...page.attempts.map((attempt) => attempt.deliveredAt.getTime()),
          ),
        );
        const inRange = page.attempts.filter((attempt) => attempt.deliveredAt.getTime() >= floor);
        caughtUp = page.nextCursor === null || inRange.length < page.attempts.length;
        step = "database";
        const saved = await saveGitHubWebhookScanPage(db, appId, claim.generation, {
          // Only attempts with an exact id are saved: a rounded one would
          // name another attempt.
          attempts: inRange.flatMap((attempt) => {
            const id = exactAttemptId(attempt, github.redeliverExact !== undefined);
            return id === null
              ? []
              : [
                  {
                    id,
                    guid: attempt.guid,
                    deliveredAt: attempt.deliveredAt,
                    statusCode: attempt.statusCode,
                    redelivery: attempt.redelivery === true,
                  },
                ];
          }),
          position: caughtUp
            ? // Read back only to the App's cutoff: a delivery seen so far only
              // through redeliveries had its first attempt before it.
              { kind: "finished", through: topAt, readAllKept: floor <= keptSince }
            : { kind: "continue", cursor: page.nextCursor!, topAt },
        });
        if (!saved) {
          step = "lease";
          throw new Error("Another replica took over the pass after its lease ran out");
        }
        pagesSaved += 1;
        scanDropped = false;
        if (caughtUp) break;
        scan = { cursor: page.nextCursor!, topAt };
        if (elapsed() >= SCAN_BUDGET_MS) break;
      }
    } catch (error) {
      // GitHub failed to list a page: what earlier pages said is saved, so
      // the deliveries due are still asked for before the pass fails, once
      // the scan has read its newest page.
      if (step !== "list_deliveries") throw error;
      listFailure = error;
    }

    step = "database";
    const batch =
      listFailure === null || topAt !== null
        ? await redeliverDue(deps, claim.generation, new Date(keptSince), elapsed)
        : { redelivered: 0, more: false };
    redelivered = batch.redelivered;
    if (listFailure !== null) {
      step = "list_deliveries";
      throw listFailure;
    }

    step = "database";
    const unsettled = await summarizeUnsettledGitHubWebhookDeliveries(
      db,
      appId,
      new Date(keptSince),
    );
    const now = clock();
    // For the previous release during a rolling update: everything before
    // this is settled or in the range a finished scan read.
    const settledBefore = new Date(
      Math.min(
        now.getTime() - LISTING_DELAY_MS,
        unsettled.oldestFirstAt?.getTime() ?? Number.POSITIVE_INFINITY,
        caughtUp && topAt ? topAt.getTime() : (scannedThrough?.getTime() ?? keptSince),
      ),
    );
    await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
      // More pages to read or more redeliveries due: the next tick continues.
      nextRunAt:
        caughtUp && !batch.more ? new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS) : now,
      outcome: {
        kind: "success",
        settledBefore,
        forgetBefore: new Date(keptSince - FORGET_MARGIN_MS),
      },
    });
    return { ran: true, redelivered, unsettled: unsettled.count, caughtUp, examined: attemptsRead };
  } catch (error) {
    const failure =
      error instanceof GitHubWebhookReconcileError
        ? error
        : new GitHubWebhookReconcileError(step, error, {
            attemptsRead,
            redelivered,
            elapsedMs: elapsed(),
          });
    try {
      await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
        nextRunAt: new Date(clock().getTime() + GITHUB_RECONCILE_INTERVAL_MS),
        outcome: { kind: "failure", error: failure.message, cursorRefused, scanDropped },
      });
    } catch {
      // The lease runs out by itself; the pass's own failure is the one to report.
    }
    throw failure;
  }
}

/**
 * Ask GitHub again for the deliveries whose wait is over: how many it took,
 * and whether a full batch went through, so more may be due.
 */
async function redeliverDue(
  deps: GitHubWebhookReconcilerDeps,
  generation: number,
  keptSince: Date,
  elapsed: () => number,
): Promise<{ redelivered: number; more: boolean }> {
  const { db, github } = deps;
  const clock = () => deps.now?.() ?? new Date();
  const due = await listDueGitHubWebhookRedeliveries(db, github.appId, {
    now: clock(),
    keptSince,
    limit: MAX_REDELIVERIES_PER_PASS,
    listingDelayMs: LISTING_DELAY_MS,
  });
  let redelivered = 0;
  let failures = 0;
  let stopped = false;
  // Deliveries GitHub refused (400 or 422) since it last took one. A refused
  // request waits like any other (the others go first, and its wait doubles),
  // but GitHub also answers 422 when it throttles, so a refusal counts
  // toward giving the delivery up only when GitHub then takes a later request.
  const refused: string[] = [];
  const countRefusals = async () => {
    for (const guid of refused.splice(0)) {
      const outcome = await recordGitHubWebhookRedelivery(db, github.appId, generation, {
        guid,
        outcome: "refusal_confirmed",
        giveUpAfter: REDELIVERY_REFUSALS_TO_GIVE_UP,
      });
      if (outcome.settled) {
        deps.observability?.warn(
          "GitHub keeps refusing to redeliver a webhook delivery; giving it up",
          { op: "github_webhook_redelivery" },
        );
      }
    }
  };
  for (const delivery of due) {
    if (elapsed() >= PASS_BUDGET_MS) {
      stopped = true;
      break;
    }
    try {
      if (github.redeliverExact) {
        await github.redeliverExact(delivery.attemptId);
      } else if (Number.isSafeInteger(Number(delivery.attemptId))) {
        await github.redeliver(Number(delivery.attemptId));
      } else {
        // Saved by a port that names exact ids; as a number it would name
        // another attempt.
        deps.observability?.warn(
          "This GitHub port redelivers by number and can't name a webhook delivery attempt past 2^53; giving it up",
          { op: "github_webhook_redelivery" },
        );
        await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "gone",
        });
        continue;
      }
    } catch (error) {
      const status = httpStatus(error);
      const attributes = {
        op: "github_webhook_redelivery",
        "error.type": errorType(error),
        ...(status === null ? {} : { "error.status_code": status }),
      };
      if (status === 404 || status === 410) {
        deps.observability?.warn(
          "GitHub no longer has a webhook delivery to redeliver; giving it up",
          attributes,
        );
        await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "gone",
        });
        continue;
      }
      deps.observability?.warn(
        "GitHub webhook redelivery request failed; it will retry",
        attributes,
      );
      if (status === 400 || status === 422) {
        await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "refused",
          at: clock(),
        });
        refused.push(delivery.guid);
        // Ask for the next one to tell a refused delivery from throttling.
        if (refused.length < 2) continue;
        // Refused again: throttling, most likely. Nothing counts; stop for this pass.
        refused.length = 0;
        stopped = true;
        break;
      }
      // Rate limited or not authorized: more requests now won't do better.
      if (status !== null && status >= 400 && status < 500 && status !== 408) {
        stopped = true;
        break;
      }
      // No answer, a timeout or a server error: GitHub may have taken it, so
      // it waits like a request and is asked for again only once a scan has
      // read past it.
      await recordGitHubWebhookRedelivery(db, github.appId, generation, {
        guid: delivery.guid,
        outcome: "uncertain",
        at: clock(),
      });
      failures += 1;
      if (failures >= MAX_REDELIVERY_FAILURES_PER_PASS) {
        stopped = true;
        break;
      }
      continue;
    }
    // GitHub took this one, so a refusal before it was about that delivery.
    await countRefusals();
    redelivered += 1;
    await recordGitHubWebhookRedelivery(db, github.appId, generation, {
      guid: delivery.guid,
      outcome: "requested",
      at: clock(),
    });
  }
  return { redelivered, more: !stopped && due.length >= MAX_REDELIVERIES_PER_PASS };
}
