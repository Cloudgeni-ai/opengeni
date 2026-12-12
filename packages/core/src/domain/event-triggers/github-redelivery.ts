import type { Settings } from "@opengeni/config";
import { errorMessage } from "@opengeni/contracts/values";
import {
  claimGitHubWebhookReconciliation,
  finishGitHubWebhookReconciliation,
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
 * One replica at a time runs a pass, every RECONCILE_INTERVAL_MS. A pass reads
 * the attempts newest first, back to where the last pass left everything
 * settled (on the first pass, as far as GitHub keeps them). A delivery is
 * settled once an attempt of it succeeded, or failed in a way that asking
 * again can't fix (the receiver refused it). Otherwise (no response, 408, 429
 * or a 5xx) it is redelivered once its wait since its latest attempt is over:
 * one minute after the first, doubling with each attempt GitHub shows, so the
 * waits come from GitHub's own record and need no state per delivery here.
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
const FIRST_REDELIVERY_WAIT_MS = 60_000;

export type GitHubWebhookAttempt = {
  id: number;
  guid: string;
  deliveredAt: Date;
  statusCode: number;
};

/** The App's webhook settings and delivery record on GitHub. */
export type GitHubWebhookRedeliveryPort = {
  appId: string;
  getWebhookUrl(): Promise<string | null>;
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
  | { ran: true; redelivered: number; unsettled: number };

function retryable(statusCode: number): boolean {
  return statusCode === 0 || statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function succeeded(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300;
}

function sameUrl(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

/** One reconciler pass, if one is due and no other replica runs it. */
export async function reconcileGitHubWebhookDeliveries(
  deps: GitHubWebhookReconcilerDeps,
): Promise<GitHubWebhookReconcileResult> {
  const { github } = deps;
  const claim = await claimGitHubWebhookReconciliation(deps.db, github.appId, RECONCILE_LEASE_MS);
  if (!claim) return { ran: false };
  const now = deps.now?.() ?? new Date();
  const nextRunAt = new Date(now.getTime() + GITHUB_RECONCILE_INTERVAL_MS);
  try {
    const baseUrl = inboundWebhookBaseUrl(deps.settings);
    const receiver = baseUrl ? githubWebhookUrl(baseUrl) : null;
    const webhookUrl = await github.getWebhookUrl();
    if (!receiver || !webhookUrl || !sameUrl(webhookUrl, receiver)) {
      // Not ours to repeat; nothing before now needs looking at later.
      await finishGitHubWebhookReconciliation(deps.db, github.appId, claim.generation, {
        nextRunAt,
        outcome: { kind: "success", settledBefore: now },
      });
      return { ran: true, redelivered: 0, unsettled: 0 };
    }
    const oldestKept = now.getTime() - GITHUB_DELIVERY_RETENTION_MS;
    const readBack = Math.max(
      oldestKept,
      claim.settledBefore ? claim.settledBefore.getTime() - LISTING_DELAY_MS : oldestKept,
    );
    const byDelivery = new Map<string, GitHubWebhookAttempt[]>();
    let cursor: string | null = null;
    do {
      const page = await github.listAttempts(cursor);
      let reachedBack = page.attempts.length === 0;
      for (const attempt of page.attempts) {
        if (attempt.deliveredAt.getTime() < readBack) {
          reachedBack = true;
          continue;
        }
        const attempts = byDelivery.get(attempt.guid) ?? [];
        attempts.push(attempt);
        byDelivery.set(attempt.guid, attempts);
      }
      cursor = reachedBack ? null : page.nextCursor;
    } while (cursor !== null);

    let redelivered = 0;
    let unsettled = 0;
    let unsettledSince: number | null = null;
    for (const attempts of byDelivery.values()) {
      if (attempts.some((attempt) => succeeded(attempt.statusCode))) continue;
      const latest = attempts.reduce((last, attempt) =>
        attempt.deliveredAt > last.deliveredAt ? attempt : last,
      );
      if (!retryable(latest.statusCode)) continue;
      unsettled += 1;
      const first = Math.min(...attempts.map((attempt) => attempt.deliveredAt.getTime()));
      unsettledSince = unsettledSince === null ? first : Math.min(unsettledSince, first);
      const waitMs = FIRST_REDELIVERY_WAIT_MS * 2 ** Math.min(attempts.length - 1, 20);
      if (latest.deliveredAt.getTime() + waitMs > now.getTime()) continue;
      try {
        await github.redeliver(latest.id);
        redelivered += 1;
      } catch (error) {
        deps.observability?.warn("GitHub webhook redelivery request failed; it will retry", {
          guid: latest.guid,
          error: errorMessage(error),
        });
      }
    }
    const settledBefore = new Date(
      Math.min(now.getTime() - LISTING_DELAY_MS, unsettledSince ?? Number.POSITIVE_INFINITY),
    );
    await finishGitHubWebhookReconciliation(deps.db, github.appId, claim.generation, {
      nextRunAt,
      outcome: { kind: "success", settledBefore },
    });
    return { ran: true, redelivered, unsettled };
  } catch (error) {
    await finishGitHubWebhookReconciliation(deps.db, github.appId, claim.generation, {
      nextRunAt,
      outcome: { kind: "failure", error: errorMessage(error) },
    });
    throw error;
  }
}
