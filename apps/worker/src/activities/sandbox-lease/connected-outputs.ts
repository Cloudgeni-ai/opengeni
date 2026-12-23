import { OpState } from "@opengeni/agent-proto";
import { errorMessage } from "@opengeni/contracts/values";
import { type ConnectedRunnerReleaseMode, connectedRunnerReleaseMode } from "@opengeni/core";
import {
  type ConnectedCommandOutputExpiry,
  claimConnectedCommandOutputReleases,
  recordConnectedCommandOutputConsumption,
  settleConnectedCommandOutputReleaseClaim,
  settleConnectedCommandOutputRetry,
} from "@opengeni/db/session-background-commands";
import {
  type ControlRpc,
  NatsControlRpc,
  NatsOpStreamTransport,
  OpStreamExecClient,
  connectedCommandFailureReason,
  defaultSelfhostedRetryClock,
  isOpTombstone,
  querySelfhostedOp,
  replayConnectedCommandOutput,
  subjectFor,
  withoutWaking,
} from "@opengeni/runtime/sandbox";
import { captureConnectedCommandOutput } from "../../sandbox-routing";
import type { ControlActivityServices as ActivityServices } from "../types";
import {
  type ConnectedRunnerLookups,
  connectedCommandRunnerRetirement,
  recordConnectedCommandReconciliation,
} from "./connected-commands";
import {
  CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
  CONNECTED_COMMAND_RECONCILIATION_LIMIT,
  RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
} from "./limits";
import {
  SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
  forEachWithConcurrency,
  reaperReplayDeadline,
} from "./sweep-support";

/** Drain the durable terminal-output obligation independently of the launching
 * attempt or model completion notice. Existing terminal rows receive no inferred
 * receipt: they must replay and capture all retained bytes before any final ACK.
 * This is housekeeping, so each request is sent once: a runner that is not
 * there is asked again on a later pass. Waiting for each to reconnect would hold
 * up the rest of the maintenance pass. */
export async function reconcileConnectedCommandOutputReleases(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  bus: ActivityServices["bus"],
  controlRpcOverride?: ControlRpc,
): Promise<void> {
  const dueBefore = new Date();
  const deadline = Date.now() + settings.sandboxLeaseReaperPeriodMs;
  const controlRpc = withoutWaking(
    controlRpcOverride ?? new NatsControlRpc(async () => bus.getRequestConnection()),
  );
  const lookups: ConnectedOutputReleaseLookups = { runners: new Map(), modes: new Map() };
  do {
    let claims: Awaited<ReturnType<typeof claimConnectedCommandOutputReleases>>;
    const claimedAtMs = Date.now();
    try {
      claims = await claimConnectedCommandOutputReleases(db, {
        claimId: crypto.randomUUID(),
        dueBefore,
        limit: CONNECTED_COMMAND_RECONCILIATION_LIMIT,
        claimTtlMs: CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      });
    } catch (error) {
      recordConnectedCommandReconciliation(observability, "claim_failed");
      observability.warn("sandbox reaper: connected-command output claim failed", {
        error: errorMessage(error),
      });
      return;
    }
    await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) =>
      releaseClaimedConnectedCommandOutput(
        { db, settings, observability, bus, controlRpc, lookups, claimedAtMs },
        claim,
      ),
    );
    if (claims.length < CONNECTED_COMMAND_RECONCILIATION_LIMIT) break;
  } while (Date.now() < deadline);
}

type ConnectedOutputReleaseLookups = {
  runners: ConnectedRunnerLookups;
  modes: Map<string, Promise<ConnectedRunnerReleaseMode | null>>;
};

/** When output a runner never handed over stops being retried. A live runner
 * reports the completed operations it still retains, and that report collects
 * their output, so output still uncaptured a day after its command exited,
 * from a runner seen alive at least an hour after the exit, is no longer
 * retained there. A runner that is not seen again keeps it retried, backing
 * off, for a week. */
export const CONNECTED_OUTPUT_CAPTURE_EXPIRY: ConnectedCommandOutputExpiry = {
  afterRunnerSeenMs: 24 * 60 * 60_000,
  runnerSeenMarginMs: 60 * 60_000,
  abandonAfterMs: 7 * 24 * 60 * 60_000,
};

const CONNECTED_OUTPUT_RETRY_MAX_MS = 5 * 60_000;

/** A runner that reports its own inventory collects its output itself while
 * it talks; the database recheck only notices that it retired or that its
 * output expired, so it backs off further. A runner whose mode could not be
 * looked up keeps the ordinary schedule. */
const CONNECTED_OUTPUT_INVENTORY_RECHECK_MAX_MS = 6 * 60 * 60_000;

export function connectedOutputRetryMs(
  settings: Pick<ActivityServices["settings"], "sandboxLeaseReaperPeriodMs">,
  claim: { reconcileAttempts: number },
  maxMs = CONNECTED_OUTPUT_RETRY_MAX_MS,
): number {
  return Math.min(
    maxMs,
    Math.max(settings.sandboxLeaseReaperPeriodMs, 30_000) *
      2 ** Math.min(16, claim.reconcileAttempts - 1),
  );
}

/** Recover one claimed output obligation. A runner that reports its own
 * operation inventory (every compute sandbox agent, and a Connected Machine
 * whose live connection advertised `op_release`) is sent nothing from here:
 * its inventory, answered while it is talking, collects and releases what is
 * left, so this pass never reaches a sleeping sandbox. The obligation is
 * settled here only when that runner is retired (it retains nothing), and is
 * otherwise rechecked later in the database alone. A Connected Machine
 * without the capability keeps the attach and final ACK. */
export async function releaseClaimedConnectedCommandOutput(
  deps: {
    db: ActivityServices["db"];
    settings: ActivityServices["settings"];
    observability: ActivityServices["observability"];
    bus: ActivityServices["bus"];
    controlRpc: ControlRpc;
    lookups?: ConnectedOutputReleaseLookups;
    /** When the claim was taken; now when unknown. */
    claimedAtMs?: number;
  },
  claim: Awaited<ReturnType<typeof claimConnectedCommandOutputReleases>>[number],
): Promise<void> {
  const { db, settings, observability, bus, controlRpc } = deps;
  const claimedAtMs = deps.claimedAtMs ?? Date.now();
  const lookups = deps.lookups ?? { runners: new Map(), modes: new Map() };
  const modeKey = JSON.stringify([
    claim.controlWorkspaceId,
    claim.enrollmentId,
    claim.connectionInstanceId,
  ]);
  let modeLookup = lookups.modes.get(modeKey);
  if (!modeLookup) {
    modeLookup = connectedRunnerReleaseMode(db, claim).catch(() => null);
    lookups.modes.set(modeKey, modeLookup);
  }
  const mode = await modeLookup;
  if (mode !== "legacy") {
    const retired = mode === "retired";
    if (!retired) {
      const recorded = await settleConnectedCommandOutputRetry(db, {
        claim,
        retryAfterMs: connectedOutputRetryMs(
          settings,
          claim,
          mode === null ? CONNECTED_OUTPUT_RETRY_MAX_MS : CONNECTED_OUTPUT_INVENTORY_RECHECK_MAX_MS,
        ),
        uncapturedOutputExpiry: CONNECTED_OUTPUT_CAPTURE_EXPIRY,
      }).catch(() => null);
      recordConnectedCommandReconciliation(
        observability,
        recorded === "unavailable" ? "output_expired" : "output_runner_reports",
      );
      return;
    }
    const outcome = claim.receipt ? "not_retained" : "unavailable";
    await settleConnectedCommandOutputReleaseClaim(db, {
      claim,
      outcome,
      retryAfterMs: 0,
    }).catch(() => false);
    recordConnectedCommandReconciliation(
      observability,
      outcome === "not_retained" ? "output_released" : "output_unavailable",
    );
    return;
  }
  let receipt = claim.receipt;
  try {
    if (!bus.getOpStreamConnection)
      throw new Error("Connected command output transport unavailable");
    const rpcSubject = subjectFor(
      claim.controlWorkspaceId,
      claim.enrollmentId,
      claim.connectionInstanceId,
    );
    const controlTimeoutMs = Math.min(
      settings.sandboxSelfhostedControlTimeoutMs,
      RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
    );
    const client = new OpStreamExecClient({
      workspaceId: claim.controlWorkspaceId,
      agentId: claim.enrollmentId,
      connectionInstanceId: claim.connectionInstanceId,
      epoch: 0,
      controlRpc,
      rpcSubject,
      transport: new NatsOpStreamTransport(async () => bus.getOpStreamConnection?.() ?? null),
      controlTimeoutMs,
      retryClock: defaultSelfhostedRetryClock,
      journal: {
        attachGeneration: () => String(Date.now()),
        persistSettled: () => {
          throw new Error("Background output release requires its database receipt");
        },
      },
    });
    if (!receipt) {
      const status = await querySelfhostedOp({
        controlRpc,
        rpcSubject,
        opId: claim.opId,
        controlTimeoutMs,
      });
      // Lost, or cancelled before it ever began (its tombstone): there is
      // no output to read, so none is recorded and nothing is acknowledged.
      if (status.state === OpState.OP_STATE_LOST || isOpTombstone(status, claim.opId)) {
        if (
          !(await settleConnectedCommandOutputReleaseClaim(db, {
            claim,
            outcome: "unavailable",
            retryAfterMs: 0,
          }))
        )
          throw new Error("Connected command output loss no longer owns its exact claim");
        recordConnectedCommandReconciliation(observability, "output_unavailable");
        return;
      }
      if (status.state !== OpState.OP_STATE_COMPLETE)
        throw new Error("Terminal command output returned a live operation");
      const replay = await replayConnectedCommandOutput(
        client,
        claim.opId,
        true,
        async (frames) => captureConnectedCommandOutput(db, claim, bus)(claim.commandId, frames),
        reaperReplayDeadline(settings, claimedAtMs, controlTimeoutMs),
      );
      const terminal = replay.status === "completed" ? replay : replay.terminal;
      receipt =
        replay.outputReceipt ??
        (replay.status === "running" ? replay.terminal?.outputReceipt : undefined) ??
        null;
      if (!terminal || !receipt)
        throw new Error("Connected command output replay has no complete custody receipt");
      await recordConnectedCommandOutputConsumption(db, {
        ...claim,
        receipt,
        exitCode: terminal.outcome.response.exitCode,
      });
    }
    const outcome = await client.releaseCapturedOutput(claim.opId, receipt);
    if (
      !(await settleConnectedCommandOutputReleaseClaim(db, {
        claim,
        outcome,
        // A published final ACK is confirmed by a later look at the runner;
        // one that keeps finding the op retained backs off like a failure.
        retryAfterMs: outcome === "published" ? connectedOutputRetryMs(settings, claim) : 0,
      }))
    )
      throw new Error("Connected command output release no longer owns its exact claim");
    recordConnectedCommandReconciliation(
      observability,
      outcome === "published" ? "output_ack_published" : "output_released",
    );
  } catch (error) {
    const retired = await connectedCommandRunnerRetirement(db, claim, error, lookups.runners);
    // A retired runner retains nothing: captured output is released, and
    // output it never handed over is recorded as missing.
    if (
      retired &&
      (await settleConnectedCommandOutputReleaseClaim(db, {
        claim,
        outcome: receipt ? "not_retained" : "unavailable",
        retryAfterMs: 0,
      }).catch(() => false))
    ) {
      recordConnectedCommandReconciliation(
        observability,
        receipt ? "output_released" : "output_unavailable",
      );
      return;
    }
    const recorded = await settleConnectedCommandOutputRetry(db, {
      claim,
      retryAfterMs: connectedOutputRetryMs(settings, claim),
      uncapturedOutputExpiry: CONNECTED_OUTPUT_CAPTURE_EXPIRY,
    }).catch(() => null);
    if (recorded === "unavailable")
      recordConnectedCommandReconciliation(observability, "output_expired");
    observability.warn(
      recorded === "unavailable"
        ? "sandbox reaper: connected-command output expired uncaptured"
        : "sandbox reaper: connected-command output release deferred",
      {
        commandId: claim.commandId,
        reason: connectedCommandFailureReason(error),
        error: errorMessage(error),
      },
    );
  }
}
