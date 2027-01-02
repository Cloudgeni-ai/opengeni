import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  claimGitHubWebhookReconciliation,
  finishGitHubWebhookReconciliation,
  githubWebhookRedeliveryWaitMs,
  listDueGitHubWebhookRedeliveries,
  recordGitHubWebhookRedelivery,
  saveGitHubWebhookScanPage,
  settleTooLargeGitHubWebhookDeliveries,
  summarizeUnsettledGitHubWebhookDeliveries,
  type Database,
  type GitHubWebhookDueRedelivery,
  type GitHubWebhookExpiredDelivery,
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
 * A delivery is given up when GitHub keeps refusing to redeliver it, when
 * GitHub no longer finds it (404 or 410) near the end of the three days, when
 * its redelivery was refused as too large (413), or when GitHub stops keeping
 * it before a redelivery got through. Before one
 * is given up, the workspaces it was meant for are checked: when every one
 * recorded it already (`deliveryRecorded`), it is settled quietly. Otherwise
 * the give-up is counted (GIVEN_UP_COUNTER, by reason) and logged with the
 * delivery's id and event.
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
/** Deliveries refused as too large that a pass gives up; more wait for the next one. */
const MAX_TOO_LARGE_PER_PASS = 40;
/** Failed redelivery requests (no answer, 5xx) after which a pass stops asking. */
const MAX_REDELIVERY_FAILURES_PER_PASS = 3;
/**
 * Passes in which GitHub refused (400 or 422) or didn't find (404 or 410) a
 * delivery to redeliver, while taking the next one, before it is given up.
 */
const REDELIVERY_REFUSALS_TO_GIVE_UP = 3;
/**
 * GitHub answers 404 for a delivery it stopped keeping, but now and then for
 * a fresh one too. A 404 or 410 gives a delivery up at once only when GitHub
 * would stop keeping its latest attempt within this long of when the
 * delivery could next be asked for.
 */
const GONE_NEAR_RETENTION_END_MS = 60 * 60_000;
/** Passes in a row on which GitHub refused the saved cursor before it is dropped. */
const SCAN_FAILURES_TO_RESTART = 3;
/** Delivery states are kept this long after GitHub stops keeping their attempts. */
const FORGET_MARGIN_MS = 60 * 60_000;

/** Deliveries given up without being found recorded at every workspace they route to, by why. */
export const GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER =
  "opengeni_github_webhook_redelivery_given_up_total";

/**
 * Why a delivery was given up: GitHub kept refusing to redeliver it, didn't
 * find it near the end of the three days, stopped keeping it before a
 * redelivery got through, the port can't name its attempt, or its redelivery
 * was larger than the receiver takes (413).
 */
export type GitHubWebhookGiveUpReason =
  | "refused"
  | "gone"
  | "expired"
  | "attempt_id_unusable"
  | "too_large";

const GIVE_UP_MESSAGES: Record<GitHubWebhookGiveUpReason, string> = {
  refused: "GitHub keeps refusing to redeliver a webhook delivery; giving it up",
  gone: "GitHub no longer has a webhook delivery to redeliver; giving it up",
  expired:
    "GitHub stopped keeping a webhook delivery before a redelivery got through; giving it up",
  attempt_id_unusable:
    "This GitHub port redelivers by number and can't name a webhook delivery attempt past 2^53; giving it up",
  too_large: "A redelivered webhook delivery was refused as too large; giving it up",
};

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
  /** The delivery's event (`X-GitHub-Event`), when known. */
  event?: string | null;
  /** The installation the delivery was for, when known. */
  installationId?: number | null;
  /** The repository the delivery was about, when known. */
  repositoryId?: number | null;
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

/** A delivery about to be given up, to check against what Opengeni recorded. */
export type GitHubWebhookDeliveryToCheck = {
  /** Its `X-GitHub-Delivery`. */
  deliveryId: string;
  installationId: number | null;
  repositoryId: number | null;
  /** When its first attempt was made. */
  firstAt: Date;
};

export type GitHubWebhookReconcilerDeps = {
  db: Database;
  settings: Pick<Settings, "publicBaseUrl" | "webhookBaseUrl">;
  github: GitHubWebhookRedeliveryPort;
  observability?:
    | (Pick<Observability, "warn" | "error"> &
        Partial<Pick<Observability, "info" | "incrementCounter">>)
    | undefined;
  /**
   * Whether every workspace the delivery was meant for recorded it already
   * (githubDeliveryRecordedEverywhere), so giving it up loses nothing. Left
   * out, a delivery is never taken as recorded.
   */
  deliveryRecorded?: ((delivery: GitHubWebhookDeliveryToCheck) => Promise<boolean>) | undefined;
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
  registerGivenUpCounter(deps);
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
    // covered, but never before the App's cutoff: migration 2023's snapshot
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
                    event: attempt.event ?? null,
                    installationId: attempt.installationId ?? null,
                    repositoryId: attempt.repositoryId ?? null,
                  },
                ];
          }),
          position: caughtUp
            ? { kind: "finished", through: topAt }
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
    // Only once every page is read: an older one may show it succeeded.
    if (caughtUp) await giveUpTooLarge(deps, claim.generation);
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
    const finished = await finishGitHubWebhookReconciliation(db, appId, claim.generation, {
      // More pages to read or more redeliveries due: the next tick continues.
      nextRunAt:
        caughtUp && !batch.more ? new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS) : now,
      outcome: {
        kind: "success",
        settledBefore,
        forgetBefore: new Date(keptSince - FORGET_MARGIN_MS),
      },
    });
    await reportExpired(deps, finished);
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

const GIVEN_UP_HELP =
  "GitHub App webhook deliveries the redelivery reconciler gave up without finding them recorded at every workspace they route to, by reason.";
const GIVE_UP_REASONS = Object.keys(GIVE_UP_MESSAGES) as GitHubWebhookGiveUpReason[];
/** Observers the counter's reasons were registered with, at zero. */
const givenUpRegistered = new WeakSet<object>();

/** Every reason's series exists from the first pass, so the first give-up shows as an increase. */
function registerGivenUpCounter(deps: GitHubWebhookReconcilerDeps): void {
  const observability = deps.observability;
  if (!observability?.incrementCounter || givenUpRegistered.has(observability)) return;
  givenUpRegistered.add(observability);
  for (const reason of GIVE_UP_REASONS) {
    observability.incrementCounter({
      name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
      help: GIVEN_UP_HELP,
      labels: { reason },
      amount: 0,
    });
  }
}

/** Count and log one delivery given up without Opengeni having recorded it. */
function reportGivenUp(
  deps: GitHubWebhookReconcilerDeps,
  delivery: { guid: string; event: string | null },
  reason: GitHubWebhookGiveUpReason,
  extra: Record<string, string | number> = {},
): void {
  deps.observability?.incrementCounter?.({
    name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
    help: GIVEN_UP_HELP,
    labels: { reason },
  });
  deps.observability?.warn(GIVE_UP_MESSAGES[reason], {
    op: "github_webhook_redelivery",
    reason,
    correlationId: delivery.guid,
    eventType: delivery.event ?? "unknown",
    ...extra,
  });
}

/** At most this many expired deliveries are named one by one per pass. */
const EXPIRED_LOGGED = 20;

/**
 * Deliveries a pass forgot because GitHub stopped keeping them before one got
 * through: the first EXPIRED_LOGGED are checked against what Opengeni
 * recorded and named; the rest are counted together.
 */
async function reportExpired(
  deps: GitHubWebhookReconcilerDeps,
  forgotten: { expired: number; expiredSample: GitHubWebhookExpiredDelivery[] },
): Promise<void> {
  if (forgotten.expired <= 0) return;
  const named = forgotten.expiredSample.slice(0, EXPIRED_LOGGED);
  for (const delivery of named) {
    if (!(await recordedEverywhere(deps, delivery))) reportGivenUp(deps, delivery, "expired");
  }
  const unnamed = forgotten.expired - named.length;
  if (unnamed <= 0) return;
  deps.observability?.incrementCounter?.({
    name: GITHUB_WEBHOOK_REDELIVERY_GIVEN_UP_COUNTER,
    help: GIVEN_UP_HELP,
    labels: { reason: "expired" },
    amount: unnamed,
  });
  deps.observability?.warn(
    "GitHub stopped keeping more webhook deliveries before a redelivery got through; giving them up",
    { op: "github_webhook_redelivery", reason: "expired", suppressedCount: unnamed },
  );
}

/**
 * Give up the deliveries whose latest attempt the receiver refused as too
 * large: this release would refuse another one the same way. An older
 * replica still takes only 1 MiB, so one it refused while a rolling update
 * lasts is given up too, as it always was, but counted.
 */
async function giveUpTooLarge(
  deps: GitHubWebhookReconcilerDeps,
  generation: number,
): Promise<void> {
  const settled = await settleTooLargeGitHubWebhookDeliveries(
    deps.db,
    deps.github.appId,
    generation,
    MAX_TOO_LARGE_PER_PASS,
  );
  for (const delivery of settled) {
    if (!(await recordedEverywhere(deps, delivery))) reportGivenUp(deps, delivery, "too_large");
  }
}

/** Whether Opengeni recorded the delivery everywhere it was meant to go; false when that can't be told. */
async function recordedEverywhere(
  deps: GitHubWebhookReconcilerDeps,
  delivery: {
    guid: string;
    installationId: number | null;
    repositoryId: number | null;
    firstAt: Date;
  },
): Promise<boolean> {
  if (!deps.deliveryRecorded) return false;
  try {
    return await deps.deliveryRecorded({
      deliveryId: delivery.guid,
      installationId: delivery.installationId,
      repositoryId: delivery.repositoryId,
      firstAt: delivery.firstAt,
    });
  } catch (error) {
    deps.observability?.warn(
      "Could not check whether Opengeni recorded a webhook delivery; taking it as not recorded",
      {
        op: "github_webhook_redelivery",
        correlationId: delivery.guid,
        "error.type": errorType(error),
      },
    );
    return false;
  }
}

/**
 * Whether GitHub would stop keeping the delivery's latest attempt before it
 * could be asked for again after one more request (or within
 * GONE_NEAR_RETENTION_END_MS of that).
 */
function lastChance(delivery: GitHubWebhookDueRedelivery, now: Date): boolean {
  const nextTry =
    now.getTime() +
    githubWebhookRedeliveryWaitMs(delivery.redeliveries + 1) +
    GONE_NEAR_RETENTION_END_MS;
  return nextTry >= delivery.latestAt.getTime() + GITHUB_DELIVERY_RETENTION_MS;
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
  /** The delivery was just given up: settled quietly when Opengeni recorded it, else reported. */
  const givenUp = async (
    delivery: GitHubWebhookDueRedelivery,
    reason: GitHubWebhookGiveUpReason,
    extra: Record<string, string | number> = {},
  ) => {
    if (await recordedEverywhere(deps, delivery)) {
      deps.observability?.info?.(
        "A webhook delivery GitHub won't redeliver was recorded already; settled",
        { op: "github_webhook_redelivery", reason, correlationId: delivery.guid },
      );
      return;
    }
    reportGivenUp(deps, delivery, reason, extra);
  };
  // Deliveries GitHub refused (400 or 422) or didn't find (404 or 410) since
  // it last took one. A refused request waits like any other (the others go
  // first, and its wait doubles), but GitHub also answers 422 when it
  // throttles, and 404 now and then for a delivery it has, so a refusal
  // counts toward giving the delivery up only when GitHub then takes a later
  // request.
  // With GitHub's last answer, so a give-up tells a 404 from a 422.
  const refused: Array<{ delivery: GitHubWebhookDueRedelivery; status: number }> = [];
  const countRefusals = async () => {
    for (const { delivery, status } of refused.splice(0)) {
      const outcome = await recordGitHubWebhookRedelivery(db, github.appId, generation, {
        guid: delivery.guid,
        outcome: "refusal_confirmed",
        giveUpAfter: REDELIVERY_REFUSALS_TO_GIVE_UP,
      });
      if (outcome.settled) await givenUp(delivery, "refused", { "error.status_code": status });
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
        const gone = await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "gone",
        });
        // Not given up when another replica holds the App now.
        if (gone.recorded) await givenUp(delivery, "attempt_id_unusable");
        continue;
      }
    } catch (error) {
      const status = httpStatus(error);
      const attributes = {
        op: "github_webhook_redelivery",
        correlationId: delivery.guid,
        "error.type": errorType(error),
        ...(status === null ? {} : { "error.status_code": status }),
      };
      const notFound = status === 404 || status === 410;
      if (notFound) {
        // Recorded everywhere already: nothing to ask for.
        if (await recordedEverywhere(deps, delivery)) {
          await recordGitHubWebhookRedelivery(db, github.appId, generation, {
            guid: delivery.guid,
            outcome: "settled",
          });
          deps.observability?.info?.(
            "GitHub didn't find a webhook delivery Opengeni recorded already; settled",
            attributes,
          );
          continue;
        }
        // GitHub stops keeping it before it could be asked for again.
        if (lastChance(delivery, clock())) {
          const gone = await recordGitHubWebhookRedelivery(db, github.appId, generation, {
            guid: delivery.guid,
            outcome: "gone",
          });
          if (gone.recorded) reportGivenUp(deps, delivery, "gone", { "error.status_code": status });
          continue;
        }
      }
      deps.observability?.warn(
        "GitHub webhook redelivery request failed; it will retry",
        attributes,
      );
      if (notFound || status === 400 || status === 422) {
        await recordGitHubWebhookRedelivery(db, github.appId, generation, {
          guid: delivery.guid,
          outcome: "refused",
          at: clock(),
        });
        refused.push({ delivery, status });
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
