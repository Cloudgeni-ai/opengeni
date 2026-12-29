import type { ApiRouteDeps } from "@opengeni/core";
import {
  claimSlackAppHomeRefresh,
  claimSlackInteractionDelivery,
  claimSlackInteractionInbox,
  closeSlackInteractionDelivery,
  deferSlackInteractionDelivery,
  releaseSlackAppHomeRefresh,
  releaseSlackInteractionInbox,
  renewSlackAppHomeRefreshClaim,
  resolveSlackInstallationRoute,
  sessionListChangesFor,
  settleSlackAppHomeRefresh,
  settleSlackInteractionInbox,
  slackInteractionDeliveryOpen,
} from "@opengeni/db";
import { startWakeablePump } from "../../queue-wake-pump";
import { SlackBotProviderError } from "../slack-bot/api";
import { publishSlackAppHome } from "./app-home";
import { deliverSlackSessionEvents } from "./delivery";
import {
  SlackInteractionPermanentError,
  permanentSlackDeliveryError,
  permanentSlackInteractionError,
  safeErrorCode,
  slackDeliveryErrorCode,
  slackDeliveryRetryMs,
} from "./errors";
import { processSlackInboxEntry } from "./process-inbox";
import { INBOX_MAX_ATTEMPTS } from "./text";

const INBOX_LEASE_MS = 30_000;

const APP_HOME_LEASE_MS = 300_000;

const DELIVERY_LEASE_MS = 30_000;

const MAX_DELIVERY_ATTEMPTS = 8;

export async function drainSlackInteractionsOnce(deps: ApiRouteDeps): Promise<boolean> {
  return (await drainSlackInboxOnce(deps)) || (await drainSlackDeliveryOnce(deps));
}

/** Claim and process one App Home refresh or inbox entry; false when none is due. */
export async function drainSlackInboxOnce(
  deps: ApiRouteDeps,
  onRetryAt?: (at: Date) => void,
): Promise<boolean> {
  const appHomeHolder = crypto.randomUUID();
  const refresh = await claimSlackAppHomeRefresh(deps.db, appHomeHolder, APP_HOME_LEASE_MS);
  if (refresh) {
    try {
      const installation = await resolveSlackInstallationRoute(deps.db, refresh.slackTeamId);
      if (
        !installation ||
        installation.accountId !== refresh.accountId ||
        installation.workspaceId !== refresh.workspaceId ||
        installation.connectionId !== refresh.connectionId
      ) {
        throw new SlackInteractionPermanentError("slack_app_home_installation_changed");
      }
      const renewLease = async () => {
        if (
          !(await renewSlackAppHomeRefreshClaim(deps.db, {
            refresh,
            claimHolderId: appHomeHolder,
            claimLeaseMs: APP_HOME_LEASE_MS,
          }))
        ) {
          throw new SlackInteractionPermanentError("slack_app_home_claim_lost");
        }
      };
      await renewLease();
      await publishSlackAppHome(deps, installation, refresh, renewLease);
      await settleSlackAppHomeRefresh(deps.db, {
        refresh,
        claimHolderId: appHomeHolder,
      });
    } catch (error) {
      const code = safeErrorCode(error);
      console.error("[slack-interactions] App Home refresh failed", {
        workspaceId: refresh.workspaceId,
        connectionId: refresh.connectionId,
        slackUserId: refresh.slackUserId,
        providerEventId: refresh.providerEventId,
        desiredRevision: refresh.desiredRevision,
        attemptCount: refresh.attemptCount,
        errorCode: code,
      });
      if (error instanceof SlackBotProviderError && error.code === "hash_conflict") {
        await settleSlackAppHomeRefresh(deps.db, {
          refresh,
          claimHolderId: appHomeHolder,
          errorCode: code,
        });
      } else if (
        refresh.attemptCount >= 5 ||
        error instanceof SlackInteractionPermanentError ||
        permanentSlackDeliveryError(error)
      ) {
        await settleSlackAppHomeRefresh(deps.db, {
          refresh,
          claimHolderId: appHomeHolder,
          errorCode: code,
        });
      } else {
        const retryAt = new Date(Date.now() + slackDeliveryRetryMs(error, refresh.attemptCount));
        await releaseSlackAppHomeRefresh(deps.db, {
          refresh,
          claimHolderId: appHomeHolder,
          errorCode: code,
          retryAt,
        });
        onRetryAt?.(retryAt);
      }
    }
    return true;
  }

  const holder = crypto.randomUUID();
  const entry = await claimSlackInteractionInbox(deps.db, holder, INBOX_LEASE_MS);
  if (entry) {
    try {
      await processSlackInboxEntry(deps, entry);
      await settleSlackInteractionInbox(deps.db, {
        entry,
        claimHolderId: holder,
        outcome: "processed",
      });
    } catch (error) {
      const code = safeErrorCode(error);
      console.error("[slack-interactions] inbox processing failed", {
        workspaceId: entry.workspaceId,
        connectionId: entry.connectionId,
        providerEventId: entry.providerEventId,
        triggerKind: entry.triggerKind,
        attemptCount: entry.attemptCount,
        errorCode: code,
      });
      if (
        entry.attemptCount >= INBOX_MAX_ATTEMPTS ||
        permanentSlackInteractionError(error) ||
        permanentSlackDeliveryError(error)
      ) {
        await settleSlackInteractionInbox(deps.db, {
          entry,
          claimHolderId: holder,
          outcome: "failed",
          errorCode: code,
        });
      } else {
        const retryAt = new Date(Date.now() + slackDeliveryRetryMs(error, entry.attemptCount));
        await releaseSlackInteractionInbox(deps.db, {
          entry,
          claimHolderId: holder,
          errorCode: code,
          retryAt,
        });
        onRetryAt?.(retryAt);
      }
    }
    return true;
  }
  return false;
}

/** Claim one Slack thread with a chat answer to post and post it; false when none is due. */
export async function drainSlackDeliveryOnce(
  deps: ApiRouteDeps,
  onRetryAt?: (at: Date) => void,
): Promise<boolean> {
  const deliveryHolder = crypto.randomUUID();
  const interaction = await claimSlackInteractionDelivery(
    deps.db,
    deliveryHolder,
    DELIVERY_LEASE_MS,
  );
  if (!interaction) return false;
  try {
    await deliverSlackSessionEvents(deps, interaction, deliveryHolder);
  } catch (error) {
    const errorCode = slackDeliveryErrorCode(error);
    if (
      interaction.deliveryAttemptCount >= MAX_DELIVERY_ATTEMPTS ||
      permanentSlackDeliveryError(error)
    ) {
      await closeSlackInteractionDelivery(deps.db, {
        ...interaction,
        claimHolderId: deliveryHolder,
        sequence: interaction.lastDeliveredSessionEventSequence,
        state: "failed",
        errorCode,
      }).catch(() => undefined);
    } else {
      const retryAt = new Date(
        Date.now() + slackDeliveryRetryMs(error, interaction.deliveryAttemptCount),
      );
      await deferSlackInteractionDelivery(deps.db, {
        ...interaction,
        claimHolderId: deliveryHolder,
        retryAt,
        errorCode,
      }).catch(() => undefined);
      onRetryAt?.(retryAt);
    }
  }
  return true;
}

/** How long the answer pump waits before asking again for an unavailable open-thread check. */
const OPEN_CHECK_RETRY_MS = 10 * 60_000;

export function startSlackInteractionPump(
  deps: ApiRouteDeps,
  options: { intervalMs?: number; maxPerTick?: number } = {},
): () => void {
  const maxPerTick = Math.max(1, Math.min(50, options.maxPerTick ?? 10));
  const intervalMs = Math.max(250, options.intervalMs ?? 1_000);
  const source = sessionListChangesFor(deps.db);
  // Until the open-thread check is granted (see migration 1711) the answer
  // pump claims every second; it asks again now and then.
  let openCheckUnavailableUntil = 0;
  const threadOpen = async (): Promise<boolean> => {
    if (Date.now() < openCheckUnavailableUntil) return true;
    const open = await slackInteractionDeliveryOpen(deps.db);
    if (open === null) openCheckUnavailableUntil = Date.now() + OPEN_CHECK_RETRY_MS;
    return open ?? true;
  };
  const claimFailed = (error: unknown) => {
    // A failed claim (for example a database connection terminated during a
    // deploy drain) leaves every durable interaction pending; the next tick
    // retries it. It must never escape as an unhandled rejection, which the
    // API fatal boundary turns into a process exit.
    try {
      deps.observability?.error("Slack interaction delivery claim failed", {
        errorClass: error instanceof Error ? error.name : "SlackInteractionPumpError",
        errorCode: safeErrorCode(error),
        origin: "api",
      });
    } catch {
      // An observer failure must not turn a recovered tick into a crash.
    }
    return true;
  };
  // Inbox entries and App Home refreshes: when idle it waits for the
  // database's hint that one was queued (see `startWakeablePump`).
  const stopInbox = startWakeablePump({
    queues: ["slack_interaction", "slack_app_home"],
    source,
    intervalMs,
    pass: async (context) => {
      let drained = 0;
      try {
        while (
          drained < maxPerTick &&
          (await drainSlackInboxOnce(deps, (at) => context.retryAt(at)))
        ) {
          drained += 1;
        }
        return drained > 0;
      } catch (error) {
        return claimFailed(error);
      }
    },
  });
  // Chat answers to post in Slack threads. An answer becomes due when the
  // chat writes an event, which sends no hint, so while any thread is open
  // this claims every interval, as before; it waits for a hint (a thread
  // opening) only when no thread is open.
  const stopDelivery = startWakeablePump({
    queues: ["slack_delivery"],
    source,
    intervalMs,
    pass: async (context) => {
      let drained = 0;
      try {
        while (
          drained < maxPerTick &&
          (await drainSlackDeliveryOnce(deps, (at) => context.retryAt(at)))
        ) {
          drained += 1;
        }
        return drained > 0 || (await threadOpen());
      } catch (error) {
        return claimFailed(error);
      }
    },
  });
  return () => {
    void stopInbox();
    void stopDelivery();
  };
}
