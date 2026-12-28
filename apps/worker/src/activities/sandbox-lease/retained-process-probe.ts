import type { LeaseSnapshot, SandboxRetainedProcess } from "@opengeni/db";
import {
  PROCESS_GROUP_STOP_EXIT,
  type ProviderCommandPersistence,
  isProviderCommandObservationUnavailableError,
  isTurnShellMarkerPath,
  processGroupStopCommand,
} from "@opengeni/runtime";
import {
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  isExecSessionLostBanner,
  isProviderSandboxGoneDuringRoutedOperation,
  isProviderSandboxNotFoundError,
  parseExecBannerExitCode,
  resolveModalCheckpointProviderBinding,
  resolveModalCheckpointProviderBindingForSession,
  resumeExactSandboxSession,
  sandboxBackendForSdkBackendId,
  sandboxProviderInstanceIdFromEnvelope,
} from "@opengeni/runtime/sandbox";
import type { ControlActivityServices as ActivityServices } from "../types";
import {
  RETAINED_PROCESS_GROUP_STOP_YIELD_MS,
  RETAINED_PROCESS_GROUP_TERM_GRACE_MS,
  RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES,
  RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS,
  RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS,
  RETAINED_PROCESS_STOP_SETTLE_WAIT_MS,
} from "./limits";
import {
  RETAINED_PROCESS_PROBE_TIMEOUT,
  type RetainedProcessProbeClient,
  type RetainedProcessProbeSession,
  withRetainedProcessProbeTimeout,
} from "./probe-session";
import type {
  RetainedProcessDrainBudget,
  RetainedProcessProbeResult,
  WorkspaceTransferSettler,
} from "./types";
import { sweepWorkspaceTransferJobs } from "./workspace-transfers";

/** A command's exit is reported only after both output streams reach EOF, so a
 * finished command with a large backlog looks running until it is read. While a
 * backlog remains, keep reading within the per-claim and per-sweep budgets, so
 * it settles in this claim instead of one page per backoff step. Every page,
 * including `first`, is captured here. */
export async function drainRetainedCommandBacklog(
  session: RetainedProcessProbeSession,
  providerSessionId: number,
  first: unknown,
  capturePage: (value: unknown) => Promise<void>,
  budget?: RetainedProcessDrainBudget,
): Promise<RetainedProcessProbeResult> {
  // Measure before capture: capturing a byte-offset page consumes its receipt.
  let backlog = retainedBacklogRemains(session, first);
  await capturePage(first);
  let observation = classifyRetainedProcessPollResult(first, providerSessionId, session);
  if (typeof session.writeStdin !== "function") return observation;
  const until = Math.min(
    Date.now() + RETAINED_PROCESS_OUTPUT_DRAIN_BUDGET_MS,
    budget?.until ?? Number.POSITIVE_INFINITY,
  );
  for (
    let reads = 0;
    backlog &&
    observation.status === "deferred" &&
    observation.reason === "provider_running" &&
    reads < RETAINED_PROCESS_OUTPUT_DRAIN_MAX_READS &&
    Date.now() < until;
    reads++
  ) {
    let next: unknown;
    try {
      next = await withRetainedProcessProbeTimeout(
        session.writeStdin({
          sessionId: providerSessionId,
          chars: "",
          yieldTimeMs: 1_000,
          maxOutputTokens: 2_000,
        }),
      );
    } catch {
      // The observation already made stays authoritative; the next sweep
      // classifies any provider failure through the ordinary path.
      break;
    }
    backlog = retainedBacklogRemains(session, next);
    await capturePage(next);
    observation = classifyRetainedProcessPollResult(next, providerSessionId, session);
  }
  return backlog && observation.status === "deferred" && observation.reason === "provider_running"
    ? { ...observation, outputBacklog: true }
    : observation;
}

/** Whether a byte-offset page leaves a backlog worth reading now: the provider
 * reports the process exited but its output is not yet read to EOF, or a live
 * process produced a large page. Must run before the page is captured, which
 * consumes its receipt. Supervised commands are left to their proof path. */
function retainedBacklogRemains(session: RetainedProcessProbeSession, result: unknown): boolean {
  const page = session.getProviderCommandOutput?.(result);
  if (!page?.expected || page.command.kind !== "modal-router-v1") return false;
  if (page.command.supervision || page.exitCode !== null) return false;
  if (page.providerExited) return true;
  const { command, expected } = page;
  return (["stdout", "stderr"] as const).some(
    (stream) =>
      command.streams[stream].byteOffset - expected.streams[stream].byteOffset >=
      RETAINED_PROCESS_OUTPUT_BACKLOG_BYTES,
  );
}

/** Consumed SDK output cannot be polled again. Retain the receipt across
 * persistence retries in this worker; a worker crash remains unreplayable. */
const pendingRetainedProbeOutput = new Map<string, { result: unknown; chunkId: string }>();

export async function captureRetainedProbeOutput(
  processId: string,
  result: unknown,
  capture: (result: unknown, chunkId: string) => Promise<void>,
): Promise<void> {
  const pending = pendingRetainedProbeOutput.get(processId) ?? {
    result,
    chunkId: crypto.randomUUID(),
  };
  pendingRetainedProbeOutput.set(processId, pending);
  await capture(pending.result, pending.chunkId);
  pendingRetainedProbeOutput.delete(processId);
}

export async function probeRetainedProcessAtProvider(
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
  process: SandboxRetainedProcess,
  mode: "observe" | "cancel" = "observe",
  captureOutput?: (
    result: unknown,
    chunkId: string,
    stream?: "stdout" | "stderr",
    streamFidelity?: "separate" | "merged",
  ) => Promise<void>,
  providerPersistence?: ProviderCommandPersistence,
  drainBudget?: RetainedProcessDrainBudget,
  processGroupMarker?: string | null,
  settleWorkspaceTransfers?: WorkspaceTransferSettler,
): Promise<RetainedProcessProbeResult> {
  if (
    lease.id !== process.leaseId ||
    lease.sandboxGroupId !== process.sandboxGroupId ||
    lease.leaseEpoch !== process.leaseEpoch ||
    lease.backend !== process.providerBackend ||
    lease.instanceId !== process.providerInstanceId ||
    !lease.resumeBackendId ||
    sandboxBackendForSdkBackendId(lease.resumeBackendId) !== process.providerBackend ||
    process.routeTargetId !== null
  ) {
    return { status: "deferred", reason: "identity_mismatch" };
  }
  if (!lease.resumeState) {
    return { status: "deferred", reason: "resume_state_missing" };
  }
  const pending = pendingRetainedProbeOutput.get(process.id);
  if (pending) {
    if (!captureOutput) throw new Error("Pending command output requires its persistence callback");
    await captureRetainedProbeOutput(process.id, pending.result, captureOutput);
    const pendingObservation = classifyRetainedProcessPollResult(
      pending.result,
      process.providerSessionId,
    );
    // Capture of a previous page must not consume the only deadline stop
    // attempt. Terminal proof needs no further provider call.
    if (mode !== "cancel" || pendingObservation.status === "proved") return pendingObservation;
  }
  const envelopeBackend = (lease.resumeState as { backendId?: unknown }).backendId;
  if (
    envelopeBackend !== undefined &&
    (typeof envelopeBackend !== "string" ||
      sandboxBackendForSdkBackendId(envelopeBackend) !== process.providerBackend)
  ) {
    return { status: "deferred", reason: "identity_mismatch" };
  }
  if (sandboxProviderInstanceIdFromEnvelope(lease.resumeState) !== process.providerInstanceId) {
    return { status: "deferred", reason: "identity_mismatch" };
  }

  let configuredModalBinding: Awaited<
    ReturnType<typeof resolveModalCheckpointProviderBinding>
  > | null = null;
  if (process.providerBackend === "modal" && process.providerBindingKey) {
    try {
      configuredModalBinding = await withRetainedProcessProbeTimeout(
        resolveModalCheckpointProviderBinding(settings),
      );
    } catch (error) {
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
        failure: { stage: "binding", error },
      };
    }
    if (configuredModalBinding.key !== process.providerBindingKey) {
      return { status: "deferred", reason: "provider_binding_mismatch" };
    }
  }

  let client: RetainedProcessProbeClient | undefined;
  try {
    client = createSandboxClientForBackend(process.providerBackend as never, settings) as
      | RetainedProcessProbeClient
      | undefined;
  } catch (error) {
    return { status: "deferred", reason: "provider_error", failure: { stage: "client", error } };
  }
  if (
    !client ||
    sandboxBackendForSdkBackendId(client.backendId) !== process.providerBackend ||
    !client.resume
  ) {
    return { status: "deferred", reason: "backend_unsupported" };
  }
  const envelopeSessionState =
    (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
  let resumedState: unknown;
  try {
    resumedState = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelopeSessionState,
      process.providerInstanceId,
    );
  } catch (error) {
    return {
      status: "deferred",
      reason: "provider_error",
      failure: { stage: "deserialize", error },
    };
  }
  if (resumedState === undefined) {
    return { status: "deferred", reason: "resume_state_missing" };
  }

  let session: RetainedProcessProbeSession;
  try {
    const resumed = await withRetainedProcessProbeTimeout(
      resumeExactSandboxSession(
        client,
        process.providerBackend,
        resumedState,
        process.providerInstanceId,
      ),
    );
    session = resumed.session as RetainedProcessProbeSession;
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      return { status: "deferred", reason: "provider_timeout" };
    }
    if (isProviderSandboxNotFoundError(client.backendId, error)) {
      if (process.providerBackend === "modal" && !process.providerBindingKey) {
        return { status: "deferred", reason: "provider_binding_missing" };
      }
      return {
        status: "proved",
        proof: {
          outcome: "lost",
          exitCode: null,
          reason: "provider_instance_not_found",
        },
      };
    }
    return { status: "deferred", reason: "provider_error", failure: { stage: "resume", error } };
  }
  if (typeof session.writeStdin !== "function") {
    return { status: "deferred", reason: "backend_unsupported" };
  }
  let legacyPty = false;
  if (process.providerBackend === "modal") {
    let liveBinding: Awaited<ReturnType<typeof resolveModalCheckpointProviderBindingForSession>>;
    try {
      liveBinding = await withRetainedProcessProbeTimeout(
        resolveModalCheckpointProviderBindingForSession(settings, session),
      );
    } catch (error) {
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
        failure: { stage: "binding", error },
      };
    }
    if (!process.providerBindingKey) {
      return {
        status: "binding",
        providerBindingKey: liveBinding.key,
        providerBinding: liveBinding.binding,
      };
    }
    if (
      liveBinding.key !== process.providerBindingKey ||
      configuredModalBinding?.key !== process.providerBindingKey
    ) {
      return { status: "deferred", reason: "provider_binding_mismatch" };
    }
    // Legacy SDK-local handles cannot be reconstructed. New commands carry
    // an opaque provider locator retained outside the sandbox's authority.
    const command = await providerPersistence?.load();
    if (!command || !providerPersistence || !session.bindProviderCommand)
      return { status: "deferred", reason: "process_observation_unavailable" };
    session.bindProviderCommand(process.providerSessionId, command, providerPersistence);
    legacyPty = command.pty === true;
  }
  const capturePage = async (value: unknown): Promise<void> => {
    if (!captureOutput) {
      if (session.getProviderCommandOutput?.(value))
        throw new Error("Provider command output requires durable capture before settlement");
      return;
    }
    if (session.getProviderCommandOutput?.(value)) {
      if (
        typeof value !== "string" ||
        !session.captureCommandOutput ||
        !(await session.captureCommandOutput(value))
      )
        throw new Error("Byte-offset output requires atomic capture before settlement");
      return;
    }
    await captureRetainedProbeOutput(process.id, value, captureOutput);
    if (typeof value === "string") await session.acknowledgeCommandOutput?.(value);
  };

  let result: unknown;
  try {
    const { supervisedCancelled, readWaitMs } = await stopRetainedProcessBeforeRead(session, {
      mode,
      providerSessionId: process.providerSessionId,
      providerDeadline: lease.rotationReason === "provider_deadline",
      processGroupMarker: processGroupMarker ?? null,
      budgetUntil: drainBudget?.until ?? Infinity,
    });
    result = await withRetainedProcessProbeTimeout(
      session.writeStdin({
        sessionId: process.providerSessionId,
        // Ctrl-C is a signal only through a PTY. For a non-PTY command it is
        // ordinary stdin data and can corrupt the command's input.
        chars:
          mode === "cancel" &&
          !supervisedCancelled &&
          (process.providerBackend !== "modal" || legacyPty)
            ? "\u0003"
            : "",
        yieldTimeMs: readWaitMs,
        maxOutputTokens: 2_000,
      }),
      readWaitMs - 1_000,
    );
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      return { status: "deferred", reason: "provider_timeout" };
    }
    if (isProviderSandboxGoneDuringRoutedOperation(client.backendId, error)) {
      if (process.providerBackend === "modal" && !process.providerBindingKey) {
        return { status: "deferred", reason: "provider_binding_missing" };
      }
      return {
        status: "proved",
        proof: {
          outcome: "lost",
          exitCode: null,
          reason: "provider_instance_not_found",
        },
      };
    }
    if (isProviderCommandObservationUnavailableError(error)) {
      // A forgotten exec/read failure is not sandbox loss. Keep the writer
      // until exact proof or the existing idle/deadline drain, and preserve
      // this diagnosis instead of repeatedly reporting an opaque provider error.
      return {
        status: "deferred",
        reason: "process_observation_unavailable",
        failure: { stage: "observation", error },
      };
    }
    return {
      status: "deferred",
      reason: "provider_error",
      failure: { stage: "observation", error },
    };
  }
  // Cancellation keeps draining with empty reads too: a stopped command's exit
  // is also reported only after its unread output reaches EOF.
  const observation = await drainRetainedCommandBacklog(
    session,
    process.providerSessionId,
    result,
    capturePage,
    drainBudget,
  );
  // A transfer job's process ended (exited, killed, contained or lost on a
  // box that still answers): finish what its finished jobs report and remove
  // what a job killed outright left behind (its signed configuration and
  // partial file), even when no request ever reads it again.
  if (
    observation.status === "proved" &&
    observation.proof.reason !== "provider_instance_not_found" &&
    process.purpose === "workspace_transfer" &&
    settleWorkspaceTransfers
  )
    await sweepWorkspaceTransferJobs(
      session,
      settleWorkspaceTransfers,
      process.transferPartialPath,
    );
  if (
    observation.status === "deferred" &&
    observation.reason === "provider_running" &&
    lease.rotationRequestedAt !== null &&
    mode !== "cancel" &&
    !process.cancellationRequestedAt &&
    legacyPty &&
    !(await providerPersistence
      ?.load()
      .then((command) => command?.kind === "modal-router-v1" && command.supervision))
  ) {
    // A background PTY cannot outlive the finite provider box. Interrupt only
    // this exact durable provider session after rotation admission is fenced;
    // settlement still requires an exit/loss banner on this or a later sweep.
    try {
      const interrupted = await withRetainedProcessProbeTimeout(
        session.writeStdin({
          sessionId: process.providerSessionId,
          chars: "\u0003",
          yieldTimeMs: 1_000,
          maxOutputTokens: 2_000,
        }),
      );
      await capturePage(interrupted);
      return classifyRetainedProcessPollResult(interrupted, process.providerSessionId, session);
    } catch (error) {
      if (isProviderSandboxGoneDuringRoutedOperation(client.backendId, error)) {
        if (process.providerBackend === "modal" && !process.providerBindingKey) {
          return { status: "deferred", reason: "provider_binding_missing" };
        }
        return {
          status: "proved",
          proof: {
            outcome: "lost",
            exitCode: null,
            reason: "provider_instance_not_found",
          },
        };
      }
      return {
        status: "deferred",
        reason: error === RETAINED_PROCESS_PROBE_TIMEOUT ? "provider_timeout" : "provider_error",
      };
    }
  }
  return observation;
}

/**
 * The stop a probe makes before its provider read, and how long that read may
 * wait for the stopped command to exit. A supervised command is cancelled
 * through its supervisor. An unsupervised one has no supervisor, and a non-PTY
 * command no provider signal, so in `cancel` mode its process group is stopped
 * in the box through the wrapper's persisted marker. Either stop is best
 * effort: the following read remains the only exit proof.
 */
export async function stopRetainedProcessBeforeRead(
  session: Pick<RetainedProcessProbeSession, "cancelSupervisedCommand" | "execCommand">,
  input: {
    mode: "observe" | "cancel";
    providerSessionId: number;
    providerDeadline: boolean;
    processGroupMarker: string | null;
    budgetUntil: number;
  },
): Promise<{ supervisedCancelled: boolean; groupStopped: boolean; readWaitMs: number }> {
  const supervisedCancelled =
    input.mode === "cancel" || input.providerDeadline
      ? ((await session.cancelSupervisedCommand?.(
          input.providerSessionId,
          input.providerDeadline ? "provider_deadline" : "explicit_stop",
        )) ?? false)
      : false;
  // The group stop can take its whole yield; skip it when that would overrun
  // the sweep's budget. The command stays stopping and the next sweep retries.
  const groupStopped =
    input.mode === "cancel" &&
    !supervisedCancelled &&
    input.processGroupMarker &&
    Date.now() + RETAINED_PROCESS_GROUP_STOP_YIELD_MS < input.budgetUntil
      ? await stopRetainedProcessGroup(session, input.processGroupMarker)
      : false;
  // A stopped command takes up to the supervisor's KILL escalation to exit.
  // Wait for it here, within the sweep's budget, so the stop settles now
  // instead of after a backoff; the read returns as soon as it exits.
  const readWaitMs =
    (supervisedCancelled || groupStopped) &&
    Date.now() + RETAINED_PROCESS_STOP_SETTLE_WAIT_MS < input.budgetUntil
      ? RETAINED_PROCESS_STOP_SETTLE_WAIT_MS
      : 1_000;
  return { supervisedCancelled, groupStopped, readWaitMs };
}

/**
 * Run the turn shell's token/PGID-guarded TERM/KILL helper for an unsupervised
 * command's process group, as a separate exec on the same box, with the same
 * TERM grace as a supervised stop. True only when the helper proves the group
 * absent (exit 0). A missing marker (the wrapper already exited, or never
 * recorded its group) is not a stop. Never exit proof: a malformed marker, a
 * missing exec surface, a timeout or any failure returns false, and the
 * caller's provider read still decides settlement.
 */
export async function stopRetainedProcessGroup(
  session: Pick<RetainedProcessProbeSession, "execCommand">,
  processGroupMarker: string,
): Promise<boolean> {
  if (!isTurnShellMarkerPath(processGroupMarker) || typeof session.execCommand !== "function")
    return false;
  try {
    const result = await withRetainedProcessProbeTimeout(
      session.execCommand({
        cmd: processGroupStopCommand(processGroupMarker, {
          termGraceMs: RETAINED_PROCESS_GROUP_TERM_GRACE_MS,
        }),
        tty: false,
        yieldTimeMs: RETAINED_PROCESS_GROUP_STOP_YIELD_MS,
        maxOutputTokens: 128,
      }),
      RETAINED_PROCESS_GROUP_STOP_YIELD_MS,
    );
    const exitCode = typeof result === "string" ? parseExecBannerExitCode(result) : null;
    return exitCode === PROCESS_GROUP_STOP_EXIT.stopped;
  } catch {
    return false;
  }
}

/** Classify only exact SDK control banners. Arbitrary output, malformed text,
 * and a running marker are observations to retry; none is physical exit proof. */
export function classifyRetainedProcessPollResult(
  result: unknown,
  providerSessionId: number,
  source?: object,
): RetainedProcessProbeResult {
  if (typeof result !== "string") {
    return { status: "deferred", reason: "provider_unknown" };
  }
  if (isExecSessionLostBanner(result, providerSessionId, source)) {
    return {
      status: "proved",
      proof: {
        outcome: "lost",
        exitCode: null,
        reason: "provider_session_lost_banner",
      },
    };
  }
  const exitCode = parseExecBannerExitCode(result);
  if (exitCode !== null) {
    return {
      status: "proved",
      proof: { outcome: "exited", exitCode, reason: "provider_exit_banner" },
    };
  }
  return {
    status: "deferred",
    reason: result.includes("Process running with session ID")
      ? "provider_running"
      : "provider_unknown",
  };
}
