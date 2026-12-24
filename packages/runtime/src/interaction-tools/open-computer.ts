import type { AttemptToolExecutionContext } from "@opengeni/codemode";
import type {
  ComputerActionReceipt,
  ComputerObservation,
  ComputerSession,
  ComputerTarget,
} from "@opengeni/contracts";
import { type InteractionTransport, OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import { openComputerAppWindow } from "./computer-apps";
import { derivedOperationId } from "./computer-batches";
import {
  type ChatMoveRecord,
  type InteractionPlacementTransport,
  compatibleInteractionPlacement,
  moveChatToRequestedMachine,
  newestRelevant,
  readCurrentInteractionPlacement,
} from "./placement";
import type { ComputerOpenInput, ComputerOpenOutput } from "./schemas/computers";
import { screenshotFailureReason } from "./screenshots";
import { boundedErrorMessage } from "./tool-errors";

export async function openComputer(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sourceSessionId: string,
  value: z.output<typeof ComputerOpenInput>,
  context: AttemptToolExecutionContext,
  chatMove: ChatMoveRecord = { moved: false },
): Promise<z.input<typeof ComputerOpenOutput> & { unavailable?: string }> {
  let session: z.infer<typeof ComputerSession>;
  if (value.computerSessionId) {
    session = await transport.getComputerSession(workspaceId, value.computerSessionId);
  } else {
    const moved = await moveChatToRequestedMachine(
      transport,
      workspaceId,
      sourceSessionId,
      value.placement,
      chatMove,
    );
    const [listed, currentPlacement] = await Promise.all([
      value.mode === "new"
        ? { sessions: [] }
        : transport.listComputerSessions(workspaceId, {
            associatedSessionId: sourceSessionId,
            includeTerminal: false,
          }),
      value.mode === "new" || moved
        ? moved
        : value.placement?.kind === "connected_machine"
          ? // Only a preference here: a failed read must not fail the open.
            readCurrentInteractionPlacement(transport, workspaceId, sourceSessionId).catch(
              () => null,
            )
          : value.placement
            ? null
            : readCurrentInteractionPlacement(transport, workspaceId, sourceSessionId),
    ]);
    const reusable = newestRelevant(
      listed.sessions.filter((candidate) =>
        compatibleInteractionPlacement(candidate.placement, value.placement, currentPlacement),
      ),
      sourceSessionId,
    );
    if (reusable) session = reusable;
    else {
      const created = await transport.createComputerSession(workspaceId, {
        operationId: context.operationId,
        sessionId: sourceSessionId,
        ...(value.name ? { name: value.name } : {}),
        ...(value.placement ? { placement: value.placement } : {}),
      });
      session = created.session;
      // A computer that failed to start is not a result to act on: report
      // why, as browser_open does, instead of an opened computer without
      // screens.
      const startError = created.operation?.error;
      if (startError && session.lifecycle === "failed") {
        throw new OpenGeniApiError(
          startError.code === "unsupported" ? 422 : 502,
          `ComputerSession ${session.id} did not start: ${startError.message}`,
          { code: startError.code, retryable: startError.retryable },
        );
      }
    }
  }
  if (session.lifecycle !== "active") return { session, targets: [] };
  try {
    return {
      session,
      targets: (await transport.listComputerTargets(workspaceId, session.id)).targets,
    };
  } catch (error) {
    // 423: the computer is open, but its screen is locked or shows another
    // user's session, so it has no target to offer until a person acts.
    if (error instanceof OpenGeniApiError && error.status === 423 && !error.outcomeUnknown)
      return {
        session,
        targets: [],
        unavailable: lockedScreenText(error.message),
      };
    throw error;
  }
}

/** The controller's own reason, without the API's status prefix. */
function lockedScreenText(message: string): string {
  return boundedErrorMessage(message.replace(/^API 423: /u, "").replace(/ Reference: \S+\.$/u, ""));
}

/**
 * Find `applicationId` already open in a computer `computer_open` just opened,
 * or launch it. A macOS launch finds a running app exactly, so there it is
 * launched first; only when macOS refuses it, as for an app run from a folder
 * it does not know (a downloaded app opened in place), is a listed window of
 * the running app observed. Windows and Linux start another copy, so a listed
 * window of the app is observed first. A launch acts on no window's contents, so any listed
 * target carries it (see launchCarrier). Its receipt observes the app's window,
 * and names that window as its target: the carrier is an implementation detail,
 * and naming another app's window would read as having acted on it. A launch
 * that cannot run is a note on the opened result, never
 * an error that would hide the open computer. A retried call sends the same
 * operation ID; when the computer refuses it because the launch already ran
 * (with another fence) or the reply was lost, the recorded receipt answers.
 */
export async function launchOpenedComputerApp(
  transport: InteractionTransport,
  workspaceId: string,
  opened: {
    session: { id: string; platform: "linux" | "macos" | "windows" | null };
    targets: readonly ComputerTarget[];
  },
  applicationId: string,
  context: AttemptToolExecutionContext,
): Promise<
  | { launch: z.input<typeof ComputerActionReceipt> }
  | { existing: z.input<typeof ComputerObservation> }
  | { note: string }
> {
  const openWindow = async (): Promise<z.input<typeof ComputerObservation> | null> => {
    const open = openComputerAppWindow(opened.targets, applicationId);
    if (!open) return null;
    return await Promise.resolve()
      .then(() => transport.observeComputerTarget(workspaceId, opened.session.id, open.id))
      .catch(() => null);
  };
  const macos = opened.session.platform === "macos";
  if (!macos) {
    // A window that cannot be read (closed meanwhile) is launched as usual.
    const existing = await openWindow();
    if (existing) return { existing };
  }
  const carrier = launchCarrier(opened.targets);
  if (!carrier)
    return {
      note: `The computer opened, but it has no screen or window to launch ${applicationId} from.`,
    };
  const operationId = derivedOperationId(
    "computer-open-launch",
    context.operationId,
    opened.session.id,
  );
  // macOS refused the launch and ran nothing: the app may still be running.
  const refusedOnMac = async <T>(
    fallback: T,
  ): Promise<T | { existing: z.input<typeof ComputerObservation> }> => {
    if (!macos) return fallback;
    const existing = await openWindow();
    return existing ? { existing } : fallback;
  };
  try {
    const launch = launchReceiptOnAppWindow(
      await transport.actInComputer(workspaceId, opened.session.id, {
        operationId,
        targetId: carrier.id,
        expectedTargetGeneration: carrier.targetGeneration,
        expectedObservationId: null,
        expectedFrameId: null,
        action: { type: "launch", applicationId },
      }),
    );
    return launch.state === "failed" ? await refusedOnMac({ launch }) : { launch };
  } catch (error) {
    const recorded = await Promise.resolve()
      .then(() => transport.getComputerActionReceipt(workspaceId, opened.session.id, operationId))
      .catch(() => null);
    if (recorded) {
      const launch = launchReceiptOnAppWindow(recorded);
      return launch.state === "failed" ? await refusedOnMac({ launch }) : { launch };
    }
    if (error instanceof OpenGeniApiError && error.outcomeUnknown)
      return {
        note: `${launchMayHaveRunNote(applicationId)} (${screenshotFailureReason(error)})`,
      };
    return await refusedOnMac({
      note: `The computer opened, but ${applicationId} could not be launched: ${screenshotFailureReason(error)}`,
    });
  }
}

export function launchMayHaveRunNote(applicationId: string): string {
  return `The computer opened, but the launch of ${applicationId} has no known outcome: it may have started. Check computer_targets for its window before launching it again.`;
}

/**
 * The listed target a launch is sent through. A launch acts on no target's
 * contents, but the computer starts it from a target and, when that target is
 * one of the launched app's windows, observes that window rather than another
 * of the app's (an app may already show windows other agents work in). So:
 * the screen when there is one, else the target this computer was last
 * observed or acted on in, else the focused window, else any readable one.
 */
export function launchCarrier(targets: readonly ComputerTarget[]): ComputerTarget | null {
  const readable = targets.filter((target) => !target.offScreen);
  return (
    targets.find((target) => target.kind === "screen") ??
    readable.find((target) => target.current) ??
    readable.find((target) => target.kind === "window" && target.focused) ??
    readable.find((target) => target.kind === "window") ??
    readable[0] ??
    targets[0] ??
    null
  );
}

/** A launch receipt naming the app window it observed as its target, rather
 * than the target it was sent through. */
export function launchReceiptOnAppWindow<T extends z.input<typeof ComputerActionReceipt>>(
  receipt: T,
): T {
  const observed = receipt.observation?.target;
  return observed && observed.kind === "window" && observed.id !== receipt.targetId
    ? { ...receipt, targetId: observed.id }
    : receipt;
}

/** A mutation whose request was sent but whose answer never arrived (the
 * connection broke, or the response could not be read). */
export function isLostMutationResponse(error: unknown): boolean {
  return error instanceof OpenGeniApiError && error.status === 0 && error.outcomeUnknown === true;
}
