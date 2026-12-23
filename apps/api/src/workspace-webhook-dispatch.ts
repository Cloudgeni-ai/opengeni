import { randomUUID } from "node:crypto";
import {
  type EnvironmentsEncryptionKey,
  environmentsEncryptionKeyring,
  type Settings,
} from "@opengeni/config";
import {
  OPENGENI_DELIVERY_ID_HEADER,
  OPENGENI_EVENT_ID_HEADER,
  OPENGENI_SIGNATURE_HEADER,
  signOpenGeniPayload,
} from "@opengeni/contracts";
import {
  claimWorkspaceWebhookDeliveries,
  claimOrganizationWebhookDeliveries,
  decryptEnvironmentValue,
  maintainSessionUsageLimits,
  maintainWorkspaceAllowances,
  pruneOrganizationWebhookDeliveries,
  pruneWorkspaceWebhookDeliveries,
  QUEUE_DUE_WAKE_TRIGGERS,
  queueEarliestDueInMs,
  sessionListChangesFor,
  settleOrganizationWebhookDelivery,
  settleWorkspaceWebhookDelivery,
  type ClaimedWorkspaceWebhookDelivery,
  type Database,
} from "@opengeni/db";
import { pinnedFetch } from "@opengeni/network";
import type { Observability } from "@opengeni/observability";
import { recordSessionUsageLimitEvent } from "@opengeni/core";
import { queueWakeTriggersReady, startWakeablePump } from "./queue-wake-pump";

export const WORKSPACE_WEBHOOK_DISPATCH_BATCH_SIZE = 32;
const CLAIM_SECONDS = 60;
const POLL_INTERVAL_MS = 2_000;
/**
 * The longest an idle pump waits while it hears hints. Every write that makes
 * a delivery or usage maintenance due hints with its due time; only a claim
 * left by a crashed replica waits for this.
 */
const IDLE_MAX_MS = 60_000;
/** The shortest gap between hint-driven passes, plus up to `WAKE_JITTER_MS` at random. */
export const WAKE_GAP_MS = 500;
export const WAKE_JITTER_MS = 250;
const DELIVERY_TIMEOUT_MS = 10_000;
const PRUNE_EVERY_MS = 10 * 60_000;
/** Full batches drained back to back in one pass before yielding. */
const MAX_BATCHES_PER_PASS = 10;

export type WorkspaceWebhookDispatchDeps = {
  db: Database;
  settings: Settings;
  observability?: Pick<Observability, "info" | "warn" | "error"> &
    Partial<Pick<Observability, "incrementCounter">>;
  fetch?: typeof pinnedFetch;
};

export type WorkspaceWebhookBatchResult = {
  claimed: number;
  delivered: number;
  failed: number;
  /** Usage maintenance items this pass worked on; more may be due at once. */
  maintained?: number;
};

function errorText(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    return `${error.name}: ${error.message}`.slice(0, 500);
  }
  return String(error).slice(0, 500);
}

async function deliverOne(
  deps: WorkspaceWebhookDispatchDeps,
  key: EnvironmentsEncryptionKey,
  claimId: string,
  delivery: ClaimedWorkspaceWebhookDelivery,
  organization = false,
): Promise<"delivered" | "failed"> {
  let status: number | null = null;
  let error: string | null = null;
  try {
    const body = JSON.stringify(delivery.payload);
    const secret = decryptEnvironmentValue(key, delivery.secretEncrypted);
    const response = await (deps.fetch ?? pinnedFetch)(
      delivery.url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "OpenGeni-Webhooks/1",
          [OPENGENI_SIGNATURE_HEADER]: await signOpenGeniPayload(secret, body),
          [OPENGENI_EVENT_ID_HEADER]: delivery.eventId,
          [OPENGENI_DELIVERY_ID_HEADER]: delivery.deliveryId,
        },
        body,
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      },
      deps.settings,
      {
        label: organization ? "Organization webhook" : "Workspace webhook",
        requireHttpsOutsideLocalTest: true,
      },
    );
    status = response.status;
    await response.body?.cancel().catch(() => undefined);
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (caught) {
    error = errorText(caught);
  }
  await (organization ? settleOrganizationWebhookDelivery : settleWorkspaceWebhookDelivery)(
    deps.db,
    {
      deliveryId: delivery.deliveryId,
      claimId,
      status,
      error,
    },
  );
  return error === null ? "delivered" : "failed";
}

/**
 * One bounded, resumable page of the per-task usage limit legacy import.
 * Roots created before the feature stay `preparing` (never shown or
 * admitted as $0 for a write) until this converges them. A failure is retried
 * on a later tick (per-root exponential backoff with its SQLSTATE kept) and
 * never blocks webhook delivery. The same pass discloses lost single-call
 * custody markers as unpriced so a crashed process cannot block a task forever.
 */
async function importLegacySessionUsage(deps: WorkspaceWebhookDispatchDeps): Promise<number> {
  const sink = deps.observability?.incrementCounter ? deps.observability : null;
  const metrics = sink as Pick<Observability, "incrementCounter"> | null;
  try {
    const result = await maintainSessionUsageLimits(deps.db);
    recordSessionUsageLimitEvent(metrics, "import", "imported", result.processed);
    recordSessionUsageLimitEvent(metrics, "import", "import_failed", result.failed);
    recordSessionUsageLimitEvent(metrics, "single_call", "lost_resolved", result.resolvedLost);
    if (result.failed > 0) {
      deps.observability?.warn("Session usage limit import pages failed", {
        failed: result.failed,
        sqlstates: JSON.stringify(result.errors),
      });
    }
    return result.processed + result.failed + result.resolvedLost;
  } catch (error) {
    recordSessionUsageLimitEvent(metrics, "import", "import_failed");
    deps.observability?.warn("Session usage limit import failed", { error: errorText(error) });
    return 0;
  }
}

/** Claim and deliver one globally bounded batch. At-least-once: receivers dedupe on event id. */
export async function drainWorkspaceWebhookDeliveries(
  deps: WorkspaceWebhookDispatchDeps,
): Promise<WorkspaceWebhookBatchResult> {
  // Usage-limit maintenance contains its own failures, so it runs first: a
  // failing allowance pass cannot keep lost custody markers (and the tasks
  // they park) unresolved.
  const imported = await importLegacySessionUsage(deps);
  // Allowance rollover/expiry does not depend on webhook secrets, usage
  // readers, inference or having any pending delivery.
  const maintained = imported + (await maintainWorkspaceAllowances(deps.db));
  const key = environmentsEncryptionKeyring(deps.settings);
  if (!key) return { claimed: 0, delivered: 0, failed: 0, maintained };
  const claimId = randomUUID();
  const claims = await claimWorkspaceWebhookDeliveries(deps.db, {
    claimId,
    limit: WORKSPACE_WEBHOOK_DISPATCH_BATCH_SIZE,
    claimSeconds: CLAIM_SECONDS,
  });
  // Each lane is bounded; the shared pump does not starve organization queues
  // behind a sustained workspace backlog.
  const organizationClaims = await claimOrganizationWebhookDeliveries(deps.db, {
    claimId,
    limit: WORKSPACE_WEBHOOK_DISPATCH_BATCH_SIZE,
    claimSeconds: CLAIM_SECONDS,
  });
  const outcomes = await Promise.all(
    [
      ...claims.map((delivery) => ({ delivery, organization: false })),
      ...organizationClaims.map((delivery) => ({ delivery, organization: true })),
    ].map(async ({ delivery, organization }) => {
      try {
        return await deliverOne(deps, key, claimId, delivery, organization);
      } catch (error) {
        deps.observability?.warn("Workspace webhook settlement failed", {
          deliveryId: delivery.deliveryId,
          error: errorText(error),
        });
        return "failed" as const;
      }
    }),
  );
  return {
    claimed: claims.length + organizationClaims.length,
    delivered: outcomes.filter((outcome) => outcome === "delivered").length,
    failed: outcomes.filter((outcome) => outcome === "failed").length,
    maintained,
  };
}

/**
 * One non-overlapping loop per API replica. PostgreSQL claims coordinate
 * replicas; a crash only delays a delivery until its claim expires. It claims
 * every 2 s while it finds work; when idle it waits for the database's hint
 * that a delivery or usage maintenance came due (migration 1714), and claims
 * every 2 s while hints can't be heard (see `startWakeablePump`).
 */
export function startWorkspaceWebhookDispatchPump(
  deps: WorkspaceWebhookDispatchDeps,
  options: {
    intervalMs?: number;
    idleMaxMs?: number;
    drain?: (deps: WorkspaceWebhookDispatchDeps) => Promise<WorkspaceWebhookBatchResult>;
  } = {},
): () => Promise<void> {
  const intervalMs = Math.max(100, options.intervalMs ?? POLL_INTERVAL_MS);
  const drain = options.drain ?? drainWorkspaceWebhookDeliveries;
  let prunedAt = Date.now();
  let stopped = false;
  const stop = startWakeablePump({
    name: "workspace_webhook",
    queues: ["workspace_webhook", "usage_maintenance"],
    source: sessionListChangesFor(deps.db),
    intervalMs,
    idleMaxMs: options.idleMaxMs ?? IDLE_MAX_MS,
    // Every replica hears every delivery's hint and races the same claim:
    // under steady traffic each claims at most about every 0.5-0.75 s
    // (still sooner than the old 2 s), while a delivery after a quiet spell
    // is claimed at once.
    minWakeGapMs: WAKE_GAP_MS,
    wakeJitterMs: WAKE_JITTER_MS,
    earliestDueInMs: () => queueEarliestDueInMs(deps.db, "workspace_webhook"),
    observability: deps.observability,
    // Many retries coming due claim no more often than the fixed interval did.
    dueGapMs: intervalMs,
    hintsReady: queueWakeTriggersReady(deps.db, [
      ...QUEUE_DUE_WAKE_TRIGGERS.workspace_webhook,
      ...QUEUE_DUE_WAKE_TRIGGERS.usage_maintenance,
    ]),
    pass: async () => {
      try {
        let worked = 0;
        // A full batch means a backlog: drain it now instead of one batch per interval.
        for (let batch = 0; batch < MAX_BATCHES_PER_PASS; batch += 1) {
          if (stopped) break;
          const result = await drain(deps);
          worked += result.claimed + (result.maintained ?? 0);
          if (result.claimed > 0)
            deps.observability?.info("Workspace webhook batch settled", result);
          if (result.claimed < WORKSPACE_WEBHOOK_DISPATCH_BATCH_SIZE) break;
        }
        if (!stopped && Date.now() - prunedAt >= PRUNE_EVERY_MS) {
          prunedAt = Date.now();
          await pruneWorkspaceWebhookDeliveries(deps.db);
          await pruneOrganizationWebhookDeliveries(deps.db);
        }
        return worked > 0;
      } catch (error) {
        deps.observability?.error("Workspace webhook dispatch failed", { error: errorText(error) });
        return "failed";
      }
    },
  });
  return async () => {
    stopped = true;
    await stop();
  };
}
