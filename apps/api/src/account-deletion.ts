import {
  AccountDeletionWork,
  accountDeletionAvailable,
  accountDeletionWork,
  cancelClosedOrganizationWorkspaceSession,
  completeOrganizationRetentionDeletion,
  endOrganizationRetentionSandboxes,
  listOrganizationRetentionDeletionObjects,
  ORGANIZATION_RETENTION_STEP_LIMIT,
  QUEUE_DUE_WAKE_TRIGGERS,
  queueEarliestDueInMs,
  recordOrganizationRetentionObjectDeleted,
  safeDatabaseErrorFacts,
  sessionListChangesFor,
} from "@opengeni/db";
import {
  OrganizationRetentionDatabaseProgress,
  OrganizationRetentionDeletionClaim,
} from "@opengeni/contracts";
import type {
  ApiRouteDeps,
  ManagedEmailDeliveryResult,
  ManagedEmailTransport,
} from "@opengeni/core";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { revokeManagedAppleTokens } from "./auth/apple-sign-in";
import { MANAGED_EMAIL_RECIPIENT_REFUSED } from "./auth/managed-email";
import {
  deleteClosedOrganizationStripeCustomers,
  StripeCustomerDeletionBlocked,
} from "./billing-stripe-customer";
import { deleteWorkspaceForRequest } from "./workspace-deletion";
import { dropSiteSqlDatabases } from "./site-sql/manage";
import { queueWakeTriggersReady, startWakeablePump } from "./queue-wake-pump";

const ACCOUNT_DELETION_DISPATCH_INTERVAL_MS = 15_000;
/**
 * Every dispatch check time hints (migration 1714), so an idle dispatcher
 * needs to look only this often, which also refreshes the gauges.
 */
const ACCOUNT_DELETION_IDLE_MAX_MS = 5 * 60_000;
/** How often the gauges are refreshed; their thresholds are days. */
const ACCOUNT_DELETION_GAUGES_EVERY_MS = 60_000;

const retentionInventory = z.array(
  z.object({
    organizationId: z.uuid(),
    membershipId: z.uuid(),
    dueAt: z.iso.datetime({ offset: true }),
  }),
);
const closureInventory = z.object({
  workspaceIds: z.array(z.uuid()),
  stripeCustomers: z.array(
    z.object({ provider: z.enum(["stripe", "stripe:live", "stripe:test"]), id: z.string() }),
  ),
});
const cleanupInventory = z.array(z.object({ organizationId: z.uuid(), workspaceId: z.uuid() }));
const workspaceCleanup = z.array(
  z.object({
    kind: z.enum(["object", "site_sql"]),
    key: z.string(),
    bucket: z.string().nullable(),
  }),
);
const deletionGauges = z.object({
  blocked: z.number(),
  terminal: z.number(),
  overdue: z.number(),
  stalled: z.number(),
});

class DeletionBlocked extends Error {
  constructor(
    readonly reason: string,
    readonly terminal = false,
  ) {
    super(reason);
  }
}

/**
 * Whether the confirmation email step is finished. A failed step is retried,
 * and the retry sends again under the same delivery key. A provider that keeps
 * the key collapses those sends into one message. Plain SMTP keeps none, so an
 * ambiguous send, which the relay may already have queued, ends the step
 * instead of being repeated: deletion must not wait on a notice that may have
 * been delivered, and does not knowingly resend it. A crash between a sent
 * message and the step's progress record can still send it twice; the stable
 * Message-ID lets many receiving systems drop the copy. A send the relay
 * definitely refused is retried, unless the provider refused the recipient
 * address itself: no retry can deliver that, so the step ends.
 */
export function accountDeletionConfirmationSettled(
  result: ManagedEmailDeliveryResult,
  idempotency: ManagedEmailTransport["idempotency"],
): boolean {
  if (result.status === "sent") return true;
  if (result.status === "failed" && result.errorClass === MANAGED_EMAIL_RECIPIENT_REFUSED) {
    return true;
  }
  return result.status === "outcome_unknown" && idempotency.unkeyed === true;
}

export async function dispatchAccountDeletion(deps: ApiRouteDeps, id: string) {
  if (!deps.workflowClient.startAccountDeletion) return;
  await deps.workflowClient.startAccountDeletion(id);
  await accountDeletionWork(deps.db, "dispatched", { requestId: id }, z.null());
}

/** The accepted DB request is its own outbox. Neither a crashed API nor an
 * ambiguous Temporal start can lose it. All replicas use the same workflow ID.
 * Each dispatch check time hints when written (migration 1714), so an idle
 * replica sleeps until the next one; it looks every 15 s while it can't hear
 * hints. */
export function startAccountDeletionDispatch(deps: ApiRouteDeps) {
  if (!deps.workflowClient.startAccountDeletion) return async () => {};
  let stopped = false;
  let available = false;
  let gaugesAt = Number.NEGATIVE_INFINITY;
  const stop = startWakeablePump({
    name: "account_deletion",
    queues: ["account_deletion"],
    source: sessionListChangesFor(deps.db),
    intervalMs: ACCOUNT_DELETION_DISPATCH_INTERVAL_MS,
    idleMaxMs: ACCOUNT_DELETION_IDLE_MAX_MS,
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.account_deletion),
    earliestDueInMs: () => queueEarliestDueInMs(deps.db, "account_deletion"),
    observability: deps.observability,
    pass: async () => {
      try {
        // Once available it stays so; the routes refuse requests until then.
        available ||= await accountDeletionAvailable(deps.db);
        if (!available) return false;
        if (Date.now() - gaugesAt >= ACCOUNT_DELETION_GAUGES_EVERY_MS) {
          gaugesAt = Date.now();
          const counts = await accountDeletionWork(deps.db, "metrics", {}, deletionGauges);
          for (const [state, value] of Object.entries(counts)) {
            deps.observability?.setGauge({
              name: "opengeni_account_deletion_requests",
              help: "Durable account deletions requiring attention.",
              labels: { state },
              value,
            });
          }
        }
        const due = await accountDeletionWork(deps.db, "due", {}, z.array(z.uuid()));
        for (const id of due) {
          if (stopped) break;
          await dispatchAccountDeletion(deps, id).catch(() => {
            deps.observability?.warn("Account deletion dispatch is pending", { requestId: id });
          });
        }
        // A full page (50) means more are due now.
        return due.length >= 50;
      } catch {
        deps.observability?.warn("Account deletion dispatch inventory will retry");
        return "failed";
      }
    },
  });
  return async () => {
    stopped = true;
    await stop();
  };
}

/** One bounded phase per activity, with PII kept in the API/DB and never put
 * in Temporal histories or error messages. */
export async function runAccountDeletionStep(
  deps: ApiRouteDeps,
  handle: { requestId: string; ticket: string },
) {
  const row = await accountDeletionWork(deps.db, "open", handle, AccountDeletionWork.nullable());
  if (!row) return null;
  if (row.terminalFailure) return { done: true, waitMs: 0 };
  let step = "retention";
  const progress = (key: string) =>
    accountDeletionWork(deps.db, "progress", { ...handle, step: key }, z.null());
  try {
    const appleRelay = row.email?.toLowerCase().endsWith("@privaterelay.appleid.com") === true;
    // Erase identity before any provider can block, except when Apple must
    // keep a relay address deliverable for the data-erasure confirmation.
    if ((!appleRelay || row.progress.email) && !row.progress.apple) {
      step = "apple";
      if (await accountDeletionWork(deps.db, "apple_needed", handle, z.boolean())) {
        if (!deps.managedAuth) throw new Error("Managed sign-in is unavailable");
        const result = await revokeManagedAppleTokens(
          deps.managedAuth,
          deps.settings,
          row.authUserId,
        );
        if (result !== "revoked") throw new Error("Linked Apple credential was not resolved");
      }
      await progress(step);
      return { done: false, waitMs: 0 };
    }
    if ((!appleRelay || row.progress.email) && !row.progress.identity) {
      step = "identity";
      await accountDeletionWork(deps.db, "identity", handle, z.null());
      return { done: false, waitMs: 0 };
    }
    // Read the inventory live: an organization's retention deadline starts
    // at offboarding and is outside Opengeni's identity-erasure timeline.
    const retention = await accountDeletionWork(deps.db, "retention", handle, retentionInventory);
    const isClosing = (id: string) =>
      row.plan.some((org) => org.organizationId === id && org.kind === "close");
    const due = retention.find((candidate) => Date.parse(candidate.dueAt) <= Date.now());
    if (due) {
      step = `retention:${due.membershipId}`;
      const storage = deps.objectStorage;
      const objectBucket = storage?.bucket ?? "unconfigured";
      const scope = { organizationId: due.organizationId, membershipId: due.membershipId };
      const claim = await accountDeletionWork(
        deps.db,
        "claim",
        { ...handle, ...scope },
        OrganizationRetentionDeletionClaim.nullable(),
      );
      if (!claim) throw new DeletionBlocked("retention_claim_unavailable");
      const target = { ...scope, operationId: claim.operationId, objectBucket };
      const rows = await accountDeletionWork(
        deps.db,
        "finalize_retention",
        {
          ...handle,
          ...scope,
          operationId: claim.operationId,
          bucket: objectBucket,
          stepLimit: String(ORGANIZATION_RETENTION_STEP_LIMIT),
        },
        OrganizationRetentionDatabaseProgress.nullable(),
      );
      if (rows) {
        if (rows.busyGroups.length > 0) {
          await endOrganizationRetentionSandboxes(deps.db, {
            organizationId: due.organizationId,
            groups: rows.busyGroups,
          });
        }
        if (Object.values(rows.taken).some((count) => count > 0)) {
          return { done: false, waitMs: 0 };
        }
        // Only what still runs is left. A later step tries it again.
        throw new DeletionBlocked("retention_content_in_use");
      }
      const objects = await listOrganizationRetentionDeletionObjects(deps.db, {
        ...target,
        limit: 10,
      });
      if (!objects.length) {
        await completeOrganizationRetentionDeletion(deps.db, target);
      } else {
        for (const object of objects) {
          if (object.objectKind === "site_sql") {
            const result = await dropSiteSqlDatabases(deps, [object.objectKey]);
            if (result.status === "not_configured")
              throw new DeletionBlocked("site_sql_gateway_not_configured", true);
            if (!result.dropped.includes(object.objectKey))
              throw new Error("Site SQL cleanup is unavailable");
          } else {
            if (!storage || object.objectBucket !== storage.bucket)
              throw new Error("Retention bucket mismatch or storage not configured");
            await storage.deleteObject(object.objectKey);
          }
          if (
            !(await recordOrganizationRetentionObjectDeleted(deps.db, {
              ...target,
              ...object,
              siteSqlHandled: object.objectKind === "site_sql",
            }))
          ) {
            throw new Error("Retention object receipt rejected");
          }
        }
      }
      return { done: false, waitMs: 0 };
    }
    const retentionWait =
      Math.min(...retention.map((candidate) => Date.parse(candidate.dueAt))) - Date.now();
    const retainedCleanup = Number.isFinite(retentionWait)
      ? { done: false, waitMs: Math.max(1, retentionWait) }
      : { done: true };
    const [pendingCleanup] = await accountDeletionWork(
      deps.db,
      "cleanup_inventory",
      handle,
      cleanupInventory,
    );
    if (pendingCleanup) {
      step = `workspace_cleanup:${pendingCleanup.workspaceId}`;
      const target = { ...handle, ...pendingCleanup };
      const obligations = await accountDeletionWork(
        deps.db,
        "cleanup_workspace",
        target,
        workspaceCleanup,
      );
      if (!obligations.length) throw new Error("Workspace cleanup inventory is not ready");
      for (const obligation of obligations) {
        if (obligation.kind === "site_sql") {
          const result = await dropSiteSqlDatabases(deps, [obligation.key], target);
          if (result.status === "not_configured")
            throw new DeletionBlocked("site_sql_gateway_not_configured", true);
          if (!result.dropped.includes(obligation.key))
            throw new Error("Site SQL cleanup is unavailable");
        } else {
          if (!deps.objectStorage || deps.objectStorage.bucket !== obligation.bucket)
            throw new Error("Workspace object bucket unavailable");
          await deps.objectStorage.deleteObject(obligation.key);
        }
        await accountDeletionWork(
          deps.db,
          "record_workspace_cleanup",
          { ...target, ...obligation },
          z.null(),
        );
      }
      return { done: false, waitMs: 0 };
    }
    if (row.status === "completed") {
      if (retainedCleanup.done)
        await accountDeletionWork(deps.db, "workflow_finished", handle, z.null());
      return retainedCleanup;
    }
    const org = row.plan.find(
      (candidate) =>
        candidate.kind === "close" && !row.progress[`organization:${candidate.organizationId}`],
    );
    if (org) {
      step = `organization:${org.organizationId}`;
      if (
        retention.some(
          (candidate) =>
            candidate.organizationId === org.organizationId && isClosing(candidate.organizationId),
        )
      ) {
        throw new Error("Closed organization retention is not due");
      }
      const scope = { ...handle, organizationId: org.organizationId };
      const inventory = await accountDeletionWork(
        deps.db,
        "close_inventory",
        scope,
        closureInventory,
      );
      const workspaceId = inventory.workspaceIds[0];
      if (workspaceId) {
        const cancelled = await cancelClosedOrganizationWorkspaceSession(deps.db, {
          ...scope,
          workspaceId,
        });
        if (cancelled?.outcome === "changed") {
          if (cancelled.wakeCount > 0) {
            await deps.workflowClient.requestSessionWorkflowWakeDispatch?.().catch(() => undefined);
          }
          return { done: false, waitMs: 0 };
        }
        await deleteWorkspaceForRequest(deps, {
          accountId: org.organizationId,
          workspaceId,
          accountDeletionRequestId: row.id,
          beforeClosureCascade: (tx) =>
            accountDeletionWork(
              tx,
              "freeze_workspace",
              {
                ...scope,
                workspaceId,
                bucket: deps.objectStorage?.bucket ?? null,
              },
              z.null(),
            ),
        }).catch((error: unknown) => {
          if (!(error instanceof HTTPException && error.status === 404)) throw error;
        });
        return { done: false, waitMs: 0 };
      }
      await deleteClosedOrganizationStripeCustomers(
        deps.settings,
        org.organizationId,
        inventory.stripeCustomers,
        row.progress,
        progress,
      );
      await accountDeletionWork(deps.db, "close_finish", scope, z.null());
      return { done: false, waitMs: 0 };
    }
    if (!row.progress.email) {
      step = "email";
      if (!row.email) throw new Error("Confirmation address is missing");
      // Some passkey-only accounts intentionally have no routable address.
      if (!row.email.toLowerCase().endsWith(".invalid")) {
        const text = appleRelay
          ? "We’ve deleted the data covered by your Opengeni account deletion request. We’re now removing your sign-in information and disconnecting Sign in with Apple."
          : "Your Opengeni account has been deleted.";
        const result = await deps.managedEmailTransport.send({
          kind: "account_deletion_completed",
          from: deps.managedEmailTransport.sender,
          to: row.email,
          subject: appleRelay
            ? "Your Opengeni account deletion"
            : "Your Opengeni account was deleted",
          text,
          html: `<p>${text}</p>`,
          idempotencyKey: `account-deletion-confirmation:${row.id}`,
        });
        if (!accountDeletionConfirmationSettled(result, deps.managedEmailTransport.idempotency)) {
          throw new Error("Confirmation email was not sent");
        }
      }
      await progress(step);
      return { done: false, waitMs: 0 };
    }
    step = "completion";
    const done = await accountDeletionWork(deps.db, "finish", handle, z.boolean());
    if (!done) throw new Error("Deletion completion was refused");
    if (retainedCleanup.done)
      await accountDeletionWork(deps.db, "workflow_finished", handle, z.null());
    return retainedCleanup;
  } catch (error) {
    const stall =
      row.blockedStep === step &&
      row.stalledSince !== null &&
      Date.now() - Date.parse(row.stalledSince) > 24 * 60 * 60 * 1000;
    const blocked =
      error instanceof DeletionBlocked || error instanceof StripeCustomerDeletionBlocked;
    const reason = blocked ? error.reason : "step_failed";
    const terminal = (blocked && error.terminal) || stall;
    await accountDeletionWork(
      deps.db,
      "block",
      { ...handle, step, reason, terminal: String(terminal) },
      z.null(),
    );
    const { plpgsql, ...facts } = safeDatabaseErrorFacts(error);
    deps.observability?.warn(
      terminal ? "Account deletion needs operator attention" : "Account deletion step will retry",
      {
        requestId: row.id,
        step,
        reason,
        terminal,
        ...facts,
        ...(plpgsql?.length ? { location: plpgsql.join(", ") } : {}),
      },
    );
    return {
      done: terminal,
      waitMs: terminal ? 0 : step.startsWith("retention:") ? 60_000 : 5 * 60_000,
    };
  }
}
