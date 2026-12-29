import {
  DirectSandboxOperationBudget,
  type SandboxDirectOperationAbandonedError,
  WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS,
} from "@opengeni/runtime/sandbox";
import { ApiHttpError } from "../../http/api-error";
import type { ChannelAServices } from "./types";

/** Bound one direct operation: it gives up after repeated provider failures
 * or at the deployment's hard deadline, and says so in a metric and a log. */
export function directOperationBudget(
  services: ChannelAServices,
  attributes: {
    workspaceId: string;
    sessionId: string;
    sandboxGroupId: string | null;
    backend: string;
    operation: string;
    holderId: string;
  },
  establishmentAllowanceMs?: number,
): DirectSandboxOperationBudget {
  return new DirectSandboxOperationBudget({
    deadlineMs: services.settings.sandboxDirectOperationDeadlineMs,
    failureWindowMs: services.settings.sandboxDirectOperationFailureWindowMs,
    ...(establishmentAllowanceMs !== undefined ? { establishmentAllowanceMs } : {}),
    onAbandon: (error) => {
      const observability = services.observability;
      if (!observability) return;
      try {
        observability.incrementCounter({
          name: "opengeni_sandbox_direct_operation_abandoned_total",
          help: "API-direct sandbox operations stopped after repeated provider failures or their hard deadline.",
          labels: {
            backend: attributes.backend,
            operation: attributes.operation,
            reason: error.reason,
          },
        });
      } catch {
        // Metrics never change whether the operation stops.
      }
      try {
        observability.warn("sandbox direct operation abandoned", {
          ...attributes,
          reason: error.reason,
          lastFailedOperation: error.lastFailedOperation,
          consecutiveFailures: error.consecutiveFailures,
          elapsedMs: error.elapsedMs,
          deadlineMs: error.deadlineMs,
        });
      } catch {
        // Logs never change whether the operation stops.
      }
    },
  });
}

/**
 * Release a direct holder whose operation answered while work it admitted was
 * still in flight. A provider call or write may still be running, and
 * releasing settles every unsettled admission of the holder as rejected, so
 * keep the holder (and its heartbeat) until the work settles. If it never
 * does, stop the heartbeat without releasing: the holder TTL reaper then
 * removes it as after a crashed pod, leaving the admission unsettled as a
 * fence.
 */
/** How long a stopped request's answer waits for its holder release. A
 * release blocked on the lease row (or failing) finishes, or is left to the
 * holder TTL, in the background; it never delays or replaces the answer. */
const ABANDONED_RELEASE_WAIT_MS = 2_000;

/** Release a stopped request's holder without letting the release delay its
 * answer past {@link ABANDONED_RELEASE_WAIT_MS} or replace it with an error. */
export async function releaseAfterAbandonment(
  services: ChannelAServices,
  input: {
    release: () => Promise<void>;
    dropHandle: () => Promise<void>;
    attributes: Record<string, string | null>;
  },
): Promise<void> {
  const released = input
    .release()
    .catch(() => {
      try {
        services.observability?.warn(
          "sandbox direct operation holder release failed; leaving its holder to expire",
          input.attributes,
        );
      } catch {
        // Logs never change the answer.
      }
    })
    .then(async () => await input.dropHandle().catch(() => undefined));
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    released,
    new Promise<void>((resolve) => {
      waitTimer = setTimeout(resolve, ABANDONED_RELEASE_WAIT_MS);
      (waitTimer as { unref?: () => void }).unref?.();
    }),
  ]);
  clearTimeout(waitTimer);
}

export function releaseAfterAdmittedWorkSettles(
  services: ChannelAServices,
  input: {
    unsettled: Promise<void>;
    capMs: number;
    stopHeartbeat: () => void;
    release: () => Promise<void>;
    dropHandle: () => Promise<void>;
    attributes: Record<string, string | null>;
  },
): void {
  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<"capped">((resolve) => {
    capTimer = setTimeout(() => resolve("capped"), input.capMs);
    (capTimer as { unref?: () => void }).unref?.();
  });
  void Promise.race([input.unsettled.then(() => "settled" as const), capped])
    .then(async (outcome) => {
      clearTimeout(capTimer);
      input.stopHeartbeat();
      if (outcome === "settled") {
        await input.release().catch(() => undefined);
      } else {
        try {
          services.observability?.warn(
            "sandbox direct operation work did not settle; leaving its holder to expire",
            input.attributes,
          );
        } catch {
          // Logs never change the release.
        }
      }
      await input.dropHandle().catch(() => undefined);
    })
    .catch(() => undefined);
}

/** The request's own cancellation combined with its budget's abandonment. */
export function operationSignalFor(
  waitSignal: AbortSignal | undefined,
  budget: DirectSandboxOperationBudget,
): AbortSignal {
  return waitSignal ? AbortSignal.any([waitSignal, budget.signal]) : budget.signal;
}

/** For a browser control client reached through an API-direct request: keep
 * the request's deadline above a long controller request (a browser state
 * transfer), with the same margin as file transfers. */
export function directOperationDeadlineExtender(
  extendDeadline: (minimumRemainingMs: number) => void,
): (timeoutMs: number) => void {
  return (timeoutMs) => extendDeadline(timeoutMs + WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS);
}

/** The HTTP answer for an operation its budget stopped. A read started nothing
 * and can simply be tried again; a mutation may have run, so its caller must
 * check the result before repeating it. */
export function directOperationAbandonedHttpError(
  error: SandboxDirectOperationAbandonedError,
  startsNothing: boolean,
): ApiHttpError {
  const readOnly = startsNothing;
  const stopped =
    error.reason === "deadline"
      ? `The sandbox operation reached its ${formatDirectOperationLimit(error.deadlineMs)} limit and was stopped.`
      : "The sandbox stopped responding, so the operation was stopped.";
  return new ApiHttpError(503, {
    code: "upstream_unavailable",
    message: readOnly
      ? `${stopped} Try again shortly.`
      : `${stopped} It may have made changes or left a command running; check before you repeat it.`,
    retryable: readOnly,
    ...(readOnly ? {} : { outcomeUnknown: true }),
    details: {
      code: "sandbox_direct_operation_abandoned",
      reason: error.reason,
    },
  });
}

function formatDirectOperationLimit(milliseconds: number): string {
  if (milliseconds < 120_000) {
    const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
    return `${seconds}-second`;
  }
  return `${Math.ceil(milliseconds / 60_000)}-minute`;
}
