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
 * nothing read before it.
 *
 * A delivery is settled once an attempt of it succeeded, or its latest
 * attempt failed in a way that asking again can't fix (the receiver refused
 * it). Otherwise (no response, 408, 429 or a 5xx) it is redelivered once its
 * wait is over: one minute after its latest attempt, doubling with each
 * redelivery asked for. At most MAX_REDELIVERIES_PER_PASS per pass, oldest
 * first, so a long outage is caught up without tripping GitHub's limits.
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
/** Delivery states are kept this long after GitHub stops keeping their attempts. */
const FORGET_MARGIN_MS = 60 * 60_000;

export type GitHubWebhookAttempt = {
  id: number;
  guid: string;
  deliveredAt: Date;
  /** The receiver's HTTP status; 0 when GitHub got no response. */
  statusCode: number;
  /** A redelivery of an earlier attempt, rather than the delivery's first attempt. */
  redelivery: boolean;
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
  redeliver(attemptId: number): Promise<void>;
};

export type GitHubWebhookReconcilerDeps = {
  db: Database;
  settings: Pick<Settings, "publicBaseUrl" | "webhookBaseUrl">;
  github: GitHubWebhookRedeliveryPort;
  observability?: Pick<Observability, "warn" | "error"> | undefined;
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
    };

/** What a pass was doing when it failed. */
export type GitHubWebhookReconcileStep =
  "webhook_config" | "list_deliveries" | "database" | "lease";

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
    readonly progress: { attemptsRead: number; elapsedMs: number },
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
 * attempts it read and how long it ran. No messages, ids or URLs.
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
    durationMs: error.progress.elapsedMs,
  };
}

function sameUrl(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value.trim().replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/** GitHub no longer accepts a saved cursor (its page is gone or the cursor changed form). */
function staleCursor(error: unknown): boolean {
  const status = httpStatus(error);
  return status === 400 || status === 404 || status === 410 || status === 422;
}

/** GitHub refused to redeliver this delivery, and asking again won't change that. */
function redeliveryRefused(status: number | null): boolean {
  return status === 400 || status === 404 || status === 410 || status === 422;
}

/** GitHub won't take more requests now (rate limited) or doesn't accept the App's credentials. */
function redeliveryBlocked(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && status !== 408;
}

/** One reconciler pass, if one is due and no other replica runs it. */
export async function reconcileGitHubWebhookDeliveries(
  deps: GitHubWebhookReconcilerDeps,
): Promise<GitHubWebhookReconcileResult> {
  const { github, db } = deps;
  const appId = github.appId;
  const clock = () => deps.now?.() ?? new Date();
  const claim = await claimGitHubWebhookReconciliation(
    db,
    appId,
    RECONCILE_LEASE_MS,
  );
  if (!claim) return { ran: false };
  const started = clock().getTime();
  const elapsed = () => clock().getTime() - started;
  let step: GitHubWebhookReconcileStep = "webhook_config";
  let attemptsRead = 0;
  try {
    const baseUrl = inboundWebhookBaseUrl(deps.settings);
    const receiver = baseUrl ? githubWebhookUrl(baseUrl) : null;
    const webhookUrl = await github.getWebhookUrl();
    if (!receiver || !webhookUrl || !sameUrl(webhookUrl, receiver)) {
      // Not ours to repeat; nothing before now needs looking at later.
      const now = clock();
      step = "database";
      await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
        nextRunAt: new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS),
        outcome: {
          kind: "success",
          settledBefore: now,
          restartScanThrough: now,
        },
      });
      return { ran: true, redelivered: 0, unsettled: 0, caughtUp: true };
    }

    const keptSince = started - GITHUB_DELIVERY_RETENTION_MS;
    // The newest attempt the last finished scan covered; before the first
    // one, where the previous release's passes had settled everything.
    const scannedThrough = claim.scannedThroughAt ?? claim.settledBefore;
    const floor = Math.max(
      keptSince,
      scannedThrough ? scannedThrough.getTime() - LISTING_DELAY_MS : keptSince,
    );
    let scan = claim.scan;
    let restarted = false;
    let caughtUp = false;
    for (;;) {
      step = "list_deliveries";
      let page: Awaited<
        ReturnType<GitHubWebhookRedeliveryPort["listAttempts"]>
      >;
      try {
        page = await github.listAttempts(scan?.cursor ?? null);
      } catch (error) {
        if (scan === null || restarted || !staleCursor(error)) throw error;
        // The saved cursor no longer works: scan again from the newest page,
        // back to the same place. Pages already folded in fold in again unchanged.
        scan = null;
        restarted = true;
        continue;
      }
      attemptsRead += page.attempts.length;
      const topAt =
        scan?.topAt ??
        page.attempts.reduce<Date | null>(
          (newest, attempt) =>
            !newest || attempt.deliveredAt > newest
              ? attempt.deliveredAt
              : newest,
          null,
        ) ??
        clock();
      const inRange = page.attempts.filter(
        (attempt) => attempt.deliveredAt.getTime() >= floor,
      );
      caughtUp =
        page.nextCursor === null || inRange.length < page.attempts.length;
      step = "database";
      const saved = await saveGitHubWebhookScanPage(
        db,
        appId,
        claim.generation,
        {
          attempts: inRange,
          position: caughtUp
            ? { kind: "finished", through: topAt }
            : { kind: "continue", cursor: page.nextCursor!, topAt },
        },
      );
      if (!saved) {
        step = "lease";
        throw new Error(
          "Another replica took over the pass after its lease ran out",
        );
      }
      if (caughtUp) break;
      scan = { cursor: page.nextCursor!, topAt };
      if (elapsed() >= SCAN_BUDGET_MS) break;
    }

    const redelivered = await redeliverDue(
      deps,
      claim.generation,
      new Date(keptSince),
      elapsed,
    );

    step = "database";
    const unsettled = await summarizeUnsettledGitHubWebhookDeliveries(
      db,
      appId,
      new Date(keptSince),
    );
    const now = clock();
    // For the previous release during a rolling update: everything before
    // this is settled or already in the scanned range.
    const settledBefore = new Date(
      Math.min(
        now.getTime() - LISTING_DELAY_MS,
        unsettled.oldestFirstAt?.getTime() ?? Number.POSITIVE_INFINITY,
        caughtUp
          ? Number.POSITIVE_INFINITY
          : (scannedThrough?.getTime() ?? keptSince),
      ),
    );
    await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
      // More pages to read: the next tick continues.
      nextRunAt: caughtUp
        ? new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS)
        : now,
      outcome: {
        kind: "success",
        settledBefore,
        forgetBefore: new Date(keptSince - FORGET_MARGIN_MS),
      },
    });
    return { ran: true, redelivered, unsettled: unsettled.count, caughtUp };
  } catch (error) {
    const failure =
      error instanceof GitHubWebhookReconcileError
        ? error
        : new GitHubWebhookReconcileError(step, error, {
            attemptsRead,
            elapsedMs: elapsed(),
          });
    try {
      await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
        nextRunAt: new Date(clock().getTime() + GITHUB_RECONCILE_INTERVAL_MS),
        outcome: { kind: "failure", error: failure.message },
      });
    } catch {
      // The lease runs out by itself; the pass's own failure is the one to report.
    }
    throw failure;
  }
}

/** Ask GitHub again for the deliveries whose wait is over; how many it took. */
async function redeliverDue(
  deps: GitHubWebhookReconcilerDeps,
  generation: number,
  keptSince: Date,
  elapsed: () => number,
): Promise<number> {
  const { db, github } = deps;
  const clock = () => deps.now?.() ?? new Date();
  const due = await listDueGitHubWebhookRedeliveries(db, github.appId, {
    now: clock(),
    keptSince,
    limit: MAX_REDELIVERIES_PER_PASS,
  });
  let redelivered = 0;
  let failures = 0;
  for (const delivery of due) {
    if (elapsed() >= PASS_BUDGET_MS) break;
    let status: number | null = null;
    try {
      await github.redeliver(delivery.attemptId);
    } catch (error) {
      status = httpStatus(error);
      const attributes = {
        op: "github_webhook_redelivery",
        "error.type": errorType(error),
        ...(status === null ? {} : { "error.status_code": status }),
      };
      if (redeliveryRefused(status)) {
        deps.observability?.warn(
          "GitHub refused to redeliver a webhook delivery; giving it up",
          attributes,
        );
        await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "given_up",
          at: clock(),
        });
        continue;
      }
      deps.observability?.warn(
        "GitHub webhook redelivery request failed; it will retry",
        attributes,
      );
      // Rate limited or not authorized: more requests now won't do better.
      if (redeliveryBlocked(status)) break;
      failures += 1;
      if (failures >= MAX_REDELIVERY_FAILURES_PER_PASS) break;
      continue;
    }
    redelivered += 1;
    await recordGitHubWebhookRedelivery(db, github.appId, generation, {
      guid: delivery.guid,
      outcome: "requested",
      at: clock(),
    });
  }
  return redelivered;
}
