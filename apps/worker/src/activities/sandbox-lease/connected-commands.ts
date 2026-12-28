import { OpLostReason, OpState, type OpStatus } from "@opengeni/agent-proto";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type ConnectedRunnerReleaseMode,
  agentConnectionCurrent,
  backgroundCommandWakeSender,
  connectedRunnerReleaseMode,
  releaseStoredConnectedCommandOutput,
} from "@opengeni/core";
import {
  computeSandboxOfEnrollment,
  getEnrollment,
  settleCollectedConnectedMachineBackgroundCommand,
} from "@opengeni/db";
import {
  type ConnectedMachineBackgroundCommandClaim,
  type ConnectedMachineBackgroundCommandProof,
  claimConnectedMachineSessionBackgroundCommands,
  connectedCommandReconciliationRetryMs,
  connectedCommandStopMayWake,
  deferConnectedMachineBackgroundCommandReconciliation,
} from "@opengeni/db/session-background-commands";
import {
  ComputeControlClient,
  type ControlRpc,
  NatsControlRpc,
  NatsOpStreamTransport,
  type NatsRequestConnection,
  OpReadCheckpoints,
  OpStreamExecClient,
  SelfhostedControlError,
  agentNotAnsweredReason,
  cancelSelfhostedOp,
  connectedCommandExitProof,
  connectedCommandFailureReason,
  defaultSelfhostedRetryClock,
  isAgentNotAnswered,
  querySelfhostedOp,
  replayConnectedCommandOutput,
  subjectFor,
  wakeComputeSandboxOnNoResponders,
  withoutWaking,
} from "@opengeni/runtime/sandbox";
import { captureConnectedCommandOutput } from "../../sandbox-routing";
import type { ControlActivityServices as ActivityServices } from "../types";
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
import { settleConnectedWorkspaceTransfer } from "./workspace-transfers";

/** How long after a stop was requested the reconciler may wake the compute
 * sandbox to deliver it. A sandbox whose agent works answers the first waking
 * delivery, or one of the few retries a wake refused for a full host or a
 * move gets. Past this window the stop is sent as a no-wake request, even
 * while the sandbox has a holder (a held sandbox may nap): a running
 * sandbox's agent receives it, and a sleeping one is answered at once without
 * waking anything, so a stop whose agent is gone or hung never keeps its
 * sandbox awake on a timer. When its host reports the sandbox awake again,
 * its pending stops become due, so the next pass delivers them while it runs.
 * The command meanwhile stays stopping; while its sandbox sleeps it does not
 * run. A Connected Machine never sleeps, and a no-wake request simply reaches
 * its agent. */
export const CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS = 15 * 60_000;

/** Whether delivering this claimed stop may wake its sandbox: only within
 * {@link CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS} of the stop's request, aged by
 * the database's clock. When that cannot be read, the delivery does not wake
 * (counted as `stop_wake_unreadable`); a later pass reads again. */
async function connectedStopMayWake(
  db: ActivityServices["db"],
  observability: ActivityServices["observability"],
  claim: ConnectedMachineBackgroundCommandClaim,
): Promise<boolean> {
  try {
    return await connectedCommandStopMayWake(db, claim, CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS);
  } catch {
    recordConnectedCommandReconciliation(observability, "stop_wake_unreadable");
    return false;
  }
}

type ConnectedCommandReconciliationOutcome =
  | "claim_failed"
  | "provider_running"
  | "provider_offline"
  | "provider_unanswered"
  | "provider_error"
  | "proof_exited"
  | "proof_lost"
  | "proof_checkpoint_failed"
  | "settled_exited"
  | "settled_lost"
  | "output_unavailable"
  | "output_expired"
  | "output_ack_published"
  | "output_released"
  | "output_runner_reports"
  | "settlement_failed"
  | "defer_failed"
  | "stop_wake_unreadable";

export function recordConnectedCommandReconciliation(
  observability: ActivityServices["observability"],
  outcome: ConnectedCommandReconciliationOutcome,
): void {
  observability.incrementCounter({
    name: "opengeni_connected_background_command_reconciliation_total",
    help: "Exact-locator Connected Machine background-command reconciliation outcomes.",
    labels: { outcome },
  });
}

/** Reasons a runner's own report settles a command lost under. */
const CONNECTED_COMMAND_REPORTED_LOSS_REASONS = [
  "op_lost_evicted",
  "op_lost_agent_restarted",
  "op_lost_machine_restarted",
  "op_lost_unspecified",
] as const;

export type ConnectedCommandLossReason = (typeof CONNECTED_COMMAND_REPORTED_LOSS_REASONS)[number];

/** Settlement reasons a lost connected command is counted under; anything
 *  else counts as `other`, so the label stays bounded. The last three are
 *  recorded by the database when it claims a command whose runner can never
 *  answer for it again (`claim_connected_machine_background_commands`). */
export const CONNECTED_COMMAND_LOSS_REASONS = [
  ...CONNECTED_COMMAND_REPORTED_LOSS_REASONS,
  "op_enrollment_revoked",
  "op_connection_replaced",
  "op_connection_stopped",
] as const;

const CONNECTED_COMMAND_LOSS_REASON_SET: ReadonlySet<string> = new Set(
  CONNECTED_COMMAND_LOSS_REASONS,
);

function recordConnectedCommandLoss(
  observability: ActivityServices["observability"],
  reason: string,
): void {
  observability.incrementCounter({
    name: "opengeni_connected_background_command_lost_total",
    help: "Connected Machine background commands settled lost, by why they were lost.",
    labels: { reason: CONNECTED_COMMAND_LOSS_REASON_SET.has(reason) ? reason : "other" },
  });
}

/** Why a connected command's runner can never answer for it again. */
type ConnectedRunnerRetirement =
  | "enrollment_revoked"
  | "connection_replaced"
  | "connection_stopped";

export type ConnectedRunnerLookups = Map<string, Promise<ConnectedRunnerRetirement | null>>;

/** Offline reasons after which the runner process has exited for good. */
const CONNECTED_RUNNER_STOPPED_REASONS = new Set([
  "GOING_OFFLINE_REASON_USER_STOP",
  "GOING_OFFLINE_REASON_UPDATE",
  "GOING_OFFLINE_REASON_HOST_SHUTDOWN",
]);

/**
 * A connected command's operation lives in the memory of the runner process
 * that launched it and is addressed through that process's connection
 * instance. No responder on that exact address is not proof by itself: the
 * machine may be offline or reconnecting. It is proof once the enrollment
 * also retires that process, by the same rules the running-command claim
 * applies: the enrollment was revoked, a different runner process now holds
 * the connection, or the runner went offline by stopping, updating or shutting
 * down. Anything else, including a failed read, keeps the existing retry. One
 * read per runner address per sweep.
 */
export async function connectedCommandRunnerRetirement(
  db: ActivityServices["db"],
  claim: { controlWorkspaceId: string; enrollmentId: string; connectionInstanceId: string },
  error: unknown,
  lookups: ConnectedRunnerLookups,
): Promise<ConnectedRunnerRetirement | null> {
  if (!(error instanceof SelfhostedControlError) || !error.agentOffline) return null;
  // A no-wake request names the missing responder as its reason instead.
  if (!error.neverSent && agentNotAnsweredReason(error) !== "no_responders") return null;
  const key = JSON.stringify([
    claim.controlWorkspaceId,
    claim.enrollmentId,
    claim.connectionInstanceId,
  ]);
  let lookup = lookups.get(key);
  if (!lookup) {
    lookup = (async (): Promise<ConnectedRunnerRetirement | null> => {
      const enrollment = await getEnrollment(db, claim.controlWorkspaceId, claim.enrollmentId);
      if (!enrollment) return null;
      if (enrollment.status === "revoked") return "enrollment_revoked";
      if (enrollment.connectionInstanceId) {
        return enrollment.connectionInstanceId === claim.connectionInstanceId
          ? null
          : "connection_replaced";
      }
      return CONNECTED_RUNNER_STOPPED_REASONS.has(enrollment.wentOfflineReason ?? "")
        ? "connection_stopped"
        : null;
    })().catch(() => null);
    lookups.set(key, lookup);
  }
  return await lookup;
}

/** A stop or query that no host receives wakes the compute sandbox it
 * addresses, as any other request to that sandbox does, and is retried at the
 * same locator; a Connected Machine keeps its ordinary offline retry. */
function connectedCommandControlOptions(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  deadlineAtMs: number,
): {
  connectionCurrent: (subject: string) => Promise<boolean>;
  onNoResponders?: (subject: string) => Promise<boolean>;
} {
  // A stop or query addressed to a replaced connection ends at once and never
  // wakes a sandbox: runner retirement settles its command.
  const connectionCurrent = agentConnectionCurrent(db);
  if (!settings.computeApiUrl || !settings.computeApiKey) return { connectionCurrent };
  return {
    connectionCurrent,
    onNoResponders: wakeComputeSandboxOnNoResponders({
      connectionCurrent,
      control: new ComputeControlClient({
        baseUrl: settings.computeApiUrl,
        apiKey: settings.computeApiKey,
        requestTimeoutMs: 10_000,
        maxAttempts: 2,
      }),
      sandboxOf: async (agent) => await computeSandboxOfEnrollment(db, agent, { deadlineAtMs }),
    }),
  };
}

/** How far this process has read each running command, kept from one pass to the
 * next: a pass then receives what a command produced since the last one, not
 * everything since it began. */
const runningCommandReads = new OpReadCheckpoints();

/** Reconcile commands only against the immutable physical locator copied at
 * adoption. A successor enrollment connection is intentionally irrelevant: no
 * query or cancellation is ever rebound to it.
 *
 * Recovering a running command is housekeeping: its query and output replay
 * are always sent without waking, whatever the runner (a Connected Machine's
 * agent simply receives them). When a runner that reports its own operation
 * inventory (every compute agent, and a Connected Machine advertising
 * `op_release`) does not answer, nothing is recorded and the command is left
 * to that runner, which reports the op again in its inventory while it is
 * talking: the command is not claimed again until such a report, a stop or the
 * runner's retirement. A runner that does not report its inventory is asked
 * again on a later pass, as when it is offline. When what the runner reports
 * cannot be read, the command is skipped for this pass with nothing recorded.
 * A stop is the user's own request and is delivered as before; it may wake
 * a compute sandbox only while it is fresh (CONNECTED_COMMAND_STOP_WAKE_WINDOW_MS),
 * and is sent without waking after that, so an agent that never answers it
 * cannot keep its sandbox awake. */
export async function reconcileConnectedMachineBackgroundCommands(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  bus: ActivityServices["bus"],
  controlRpcOverride?: ControlRpc,
  runnerModeOverride?: typeof connectedRunnerReleaseMode,
  wakeSessionWorkflow?: ActivityServices["wakeSessionWorkflow"],
  readCheckpoints: OpReadCheckpoints = runningCommandReads,
): Promise<void> {
  const wake = backgroundCommandWakeSender(wakeSessionWorkflow);
  const dueBefore = new Date();
  const deadline = Date.now() + settings.sandboxLeaseReaperPeriodMs;
  const offlineConnections = new Set<string>();
  const unansweredConnections = new Set<string>();
  const unreadableConnections = new Set<string>();
  const runnerMode = runnerModeOverride ?? connectedRunnerReleaseMode;
  const runnerModes = new Map<string, Promise<ConnectedRunnerReleaseMode | null>>();
  const firstConnectionProbes = new Map<string, Promise<void>>();
  // Drain the fixed due frontier with the existing concurrency. Yield to the
  // remaining maintenance work each period; retries belong to a later sweep.
  do {
    const claimId = crypto.randomUUID();
    const claimedAtMs = Date.now();
    let claims: ConnectedMachineBackgroundCommandClaim[];
    try {
      claims = await claimConnectedMachineSessionBackgroundCommands(db, {
        claimId,
        dueBefore,
        limit: CONNECTED_COMMAND_RECONCILIATION_LIMIT,
        claimTtlMs: CONNECTED_COMMAND_RECONCILIATION_CLAIM_TTL_MS,
      });
    } catch (error) {
      recordConnectedCommandReconciliation(observability, "claim_failed");
      observability.warn("sandbox reaper: connected-command claim failed", {
        error: errorMessage(error),
      });
      return;
    }

    const controlRpc =
      controlRpcOverride ??
      new NatsControlRpc(
        async (): Promise<NatsRequestConnection | null> => bus.getRequestConnection(),
        connectedCommandControlOptions(db, settings, deadline),
      );
    await forEachWithConcurrency(claims, SANDBOX_MAINTENANCE_ITEM_CONCURRENCY, async (claim) => {
      let proof = claim.proof;
      let outputReplay: Awaited<ReturnType<OpStreamExecClient["readExisting"]>> | null = null;
      const runnerKey = JSON.stringify([
        claim.controlWorkspaceId,
        claim.enrollmentId,
        claim.connectionInstanceId,
      ]);
      // Recovery never wakes; only delivering a fresh stop may.
      const recovery = !proof && claim.state === "running";
      const wakes = !proof && !recovery && (await connectedStopMayWake(db, observability, claim));
      const rpc = wakes ? controlRpc : withoutWaking(controlRpc);
      // Requests that may wake and those that may not observe the connection
      // differently (a sleeping sandbox leaves only the latter unanswered), so
      // each kind shares its own first probe and offline observation in this
      // pass. What is known of the runner itself is shared by both.
      const connectionKey = JSON.stringify([runnerKey, wakes]);
      if (!proof) {
        const firstProbe = firstConnectionProbes.get(connectionKey);
        if (firstProbe) await firstProbe;
        if (unreadableConnections.has(runnerKey)) return;
        if (recovery && unansweredConnections.has(runnerKey)) {
          await deferConnectedCommandClaim(
            db,
            settings,
            observability,
            claim,
            "provider_unanswered",
          );
          return;
        }
        if (offlineConnections.has(connectionKey)) {
          await deferConnectedCommandClaim(db, settings, observability, claim, "provider_offline");
          return;
        }
        // Share only the initial connection observation, never another command's result.
        let finishFirstProbe: (() => void) | undefined;
        if (!firstProbe) {
          firstConnectionProbes.set(
            connectionKey,
            new Promise<void>((resolve) => {
              finishFirstProbe = resolve;
            }),
          );
        }
        try {
          proof = await probeConnectedMachineBackgroundCommand(
            claim,
            rpc,
            Math.min(
              settings.sandboxSelfhostedControlTimeoutMs,
              RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
            ),
          );
          // Replay currently retained frames for running as well as completed
          // commands. This is attach-only and leaves final ACK/observation alone.
          if (proof?.outcome !== "lost") {
            if (!bus.getOpStreamConnection)
              throw new Error("Connected command output transport unavailable");
            const client = new OpStreamExecClient({
              workspaceId: claim.controlWorkspaceId,
              agentId: claim.enrollmentId,
              connectionInstanceId: claim.connectionInstanceId,
              epoch: 0,
              controlRpc: rpc,
              rpcSubject: subjectFor(
                claim.controlWorkspaceId,
                claim.enrollmentId,
                claim.connectionInstanceId,
              ),
              transport: new NatsOpStreamTransport(
                async () => bus.getOpStreamConnection?.() ?? null,
              ),
              controlTimeoutMs: Math.min(
                settings.sandboxSelfhostedControlTimeoutMs,
                RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
              ),
              retryClock: defaultSelfhostedRetryClock,
              journal: { attachGeneration: () => String(Date.now()), persistSettled: () => {} },
              readCheckpoints,
            });
            outputReplay = await replayConnectedCommandOutput(
              client,
              claim.opId,
              Boolean(proof),
              async (frames) => {
                await captureConnectedCommandOutput(db, claim, bus)(claim.commandId, frames);
              },
              reaperReplayDeadline(
                settings,
                claimedAtMs,
                Math.min(
                  settings.sandboxSelfhostedControlTimeoutMs,
                  RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
                ),
              ),
            );
          }
          if (!proof) {
            await deferConnectedCommandClaim(
              db,
              settings,
              observability,
              claim,
              "provider_running",
            );
            return;
          }
        } catch (error) {
          if (recovery && isAgentNotAnswered(error)) {
            let mode = runnerModes.get(runnerKey);
            if (!mode) {
              mode = runnerMode(db, claim).catch(() => null);
              runnerModes.set(runnerKey, mode);
            }
            const runner = await mode;
            if (runner === null) {
              // Unknown whether the runner reports its inventory: nothing is
              // recorded, and its commands wait for a later pass.
              unreadableConnections.add(runnerKey);
              return;
            }
            if (runner === "inventory") {
              // Once: the runner's inventory takes over from here.
              unansweredConnections.add(runnerKey);
              await deferConnectedCommandClaim(
                db,
                settings,
                observability,
                claim,
                "provider_unanswered",
              );
              return;
            }
          }
          const offline =
            (recovery && isAgentNotAnswered(error)) ||
            (error instanceof SelfhostedControlError &&
              (error.agentOffline || error.reason === "agent_reconnecting" || error.draining));
          if (offline) offlineConnections.add(connectionKey);
          if (!offline) {
            observability.warn("sandbox reaper: connected-command provider probe failed", {
              commandId: claim.commandId,
              enrollmentId: claim.enrollmentId,
              connectionInstanceId: claim.connectionInstanceId,
              reason: connectedCommandFailureReason(error),
              error: errorMessage(error),
            });
          }
          await deferConnectedCommandClaim(
            db,
            settings,
            observability,
            claim,
            offline ? "provider_offline" : "provider_error",
          );
          return;
        } finally {
          finishFirstProbe?.();
        }
      }

      try {
        const receipt =
          outputReplay?.outputReceipt ??
          (outputReplay?.status === "running" ? outputReplay.terminal?.outputReceipt : undefined);
        const terminal =
          outputReplay?.status === "completed" ? outputReplay : outputReplay?.terminal;
        if (
          terminal &&
          proof.outcome === "exited" &&
          terminal.outcome.response.exitCode !== proof.exitCode
        )
          throw new Error("Connected command replay conflicts with terminal provider proof");
        const settled = await settleCollectedConnectedMachineBackgroundCommand(db, {
          claim,
          proof,
          receipt,
          wake,
          publish: async (events) => {
            try {
              await bus.publish(claim.workspaceId, claim.sessionId, events);
            } catch (error) {
              observability.warn("sandbox reaper: connected-command event fanout failed", {
                commandId: claim.commandId,
                error: errorMessage(error),
              });
            }
          },
        });
        if (settled) {
          recordConnectedCommandReconciliation(observability, `settled_${proof.outcome}`);
          if (proof.outcome === "lost") recordConnectedCommandLoss(observability, proof.reason);
        }
        // An internal transfer job's end finishes what its receipt reports
        // (a browser download saved into the workspace), even when no
        // request reads the job's result.
        await settleConnectedWorkspaceTransfer(db, observability, claim);
        // Stored: release it on the runner now, in one answered exchange. A
        // runner without OpRelease, or a failure, leaves it to the release pass.
        if (receipt && proof.outcome === "exited")
          await releaseStoredConnectedCommandOutput(db, {
            command: claim,
            exitSeq: receipt.exitSeq,
            controlRpc,
            controlTimeoutMs: Math.min(
              settings.sandboxSelfhostedControlTimeoutMs,
              RETAINED_PROCESS_PROVIDER_PROBE_TIMEOUT_MS,
            ),
          }).catch(() => undefined);
      } catch (error) {
        recordConnectedCommandReconciliation(observability, "settlement_failed");
        observability.warn("sandbox reaper: connected-command settlement failed", {
          commandId: claim.commandId,
          reason: connectedCommandFailureReason(error),
          error: errorMessage(error),
        });
        await deferConnectedCommandClaim(db, settings, observability, claim, "settlement_failed");
      }
    });
    if (claims.length < CONNECTED_COMMAND_RECONCILIATION_LIMIT) break;
  } while (Date.now() < deadline);
}

export async function probeConnectedMachineBackgroundCommand(
  claim: ConnectedMachineBackgroundCommandClaim,
  controlRpc: ControlRpc,
  controlTimeoutMs: number,
  observedAt = new Date(),
): Promise<ConnectedMachineBackgroundCommandProof | null> {
  const input = {
    controlRpc,
    rpcSubject: subjectFor(
      claim.controlWorkspaceId,
      claim.enrollmentId,
      claim.connectionInstanceId,
    ),
    opId: claim.opId,
    controlTimeoutMs,
  };
  const status =
    claim.state === "stopping" ? await cancelSelfhostedOp(input) : await querySelfhostedOp(input);
  return connectedCommandProofFromStatus(status, observedAt);
}

export function connectedCommandProofFromStatus(
  status: OpStatus,
  observedAt: Date,
): ConnectedMachineBackgroundCommandProof | null {
  switch (status.state) {
    case OpState.OP_STATE_ACCEPTED:
    case OpState.OP_STATE_RUNNING:
      return null;
    case OpState.OP_STATE_COMPLETE: {
      const exit = status.exit;
      if (!exit) {
        throw new Error("Connected command completed without an exit record");
      }
      return connectedCommandExitProof(exit, observedAt);
    }
    case OpState.OP_STATE_LOST:
      return {
        outcome: "lost",
        exitCode: null,
        reason: connectedCommandLostReason(status.lostReason),
        observedAt,
      };
    default:
      throw new Error(`Connected command returned invalid op state ${status.state}`);
  }
}

/** The settlement reason of a connected command its runner reports lost. A
 *  value this release does not know (a newer runner's) is unspecified. */
export function connectedCommandLostReason(lostReason: OpLostReason): ConnectedCommandLossReason {
  switch (lostReason) {
    case OpLostReason.OP_LOST_REASON_EVICTED:
      return "op_lost_evicted";
    case OpLostReason.OP_LOST_REASON_AGENT_RESTARTED:
      return "op_lost_agent_restarted";
    case OpLostReason.OP_LOST_REASON_MACHINE_RESTARTED:
      return "op_lost_machine_restarted";
    // The server already released this output; no reason of its own is recorded.
    case OpLostReason.OP_LOST_REASON_RELEASED:
    default:
      return "op_lost_unspecified";
  }
}

async function deferConnectedCommandClaim(
  db: ActivityServices["db"],
  settings: ActivityServices["settings"],
  observability: ActivityServices["observability"],
  claim: ConnectedMachineBackgroundCommandClaim,
  outcome:
    | "provider_running"
    | "provider_offline"
    | "provider_unanswered"
    | "provider_error"
    | "settlement_failed",
): Promise<void> {
  const retryAfterMs = connectedCommandReconciliationRetryMs(
    claim.reconcileAttempts,
    settings.sandboxLeaseReaperPeriodMs,
  );
  try {
    if (
      !(await deferConnectedMachineBackgroundCommandReconciliation(db, {
        claim,
        outcome,
        retryAfterMs,
        // The runner reports the op again; until then nothing is due.
        leaveToRunner: outcome === "provider_unanswered",
      }))
    ) {
      throw new Error("Connected command defer lost its exact claim");
    }
    recordConnectedCommandReconciliation(observability, outcome);
  } catch (error) {
    recordConnectedCommandReconciliation(observability, "defer_failed");
    observability.warn("sandbox reaper: connected-command defer failed", {
      commandId: claim.commandId,
      error: errorMessage(error),
    });
  }
}
