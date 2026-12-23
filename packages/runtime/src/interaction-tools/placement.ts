import { type InteractionPlacement, userSetupBlocker } from "@opengeni/contracts";
import { type InteractionTransport, OpenGeniApiError, type OpenGeniClient } from "@opengeni/sdk";
import type { z } from "zod";
import type { WorkingCopyTransport } from "./browser-resume";
import type { BrowserOpenPlacement } from "./schemas/browser-sessions";

export type InteractionPlacementTransport = InteractionTransport &
  Partial<Pick<OpenGeniClient, "getSession" | "listMachines" | "swapActiveSandbox">> &
  WorkingCopyTransport;

/** Where a placement-less open creates its session: the machine the chat is
 * routed to now. No active sandbox means the session's own group sandbox; a
 * swapped chat uses the machine it swapped to. Read at call time, since
 * sandbox_swap can move the chat mid-turn. Null when the transport cannot
 * read the session. */
export async function readCurrentInteractionPlacement(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sessionId: string,
): Promise<z.infer<typeof InteractionPlacement> | null> {
  if (!transport.getSession) return null;
  const session = await transport.getSession(workspaceId, sessionId, { fresh: true });
  return session.activeSandboxId === null
    ? { kind: "sandbox_group", sandboxGroupId: session.sandboxGroupId }
    : { kind: "connected_machine", sandboxId: session.activeSandboxId };
}

/**
 * A refused move of this chat to the machine an open asked for. It names that
 * machine, so a setup card for it (a personal machine whose owner has not
 * allowed this chat yet) leads with allowing exactly that machine.
 */
export class MachineMoveRefusedError extends OpenGeniApiError {
  readonly requestedSandboxId: string;
  constructor(requestedSandboxId: string, code: string | undefined, reason: string | undefined) {
    super(code && userSetupBlocker(code) ? 403 : 409, "", {
      code,
      retryable: false,
      displayMessage: `This chat could not move to that machine: ${reason ?? "the move was refused"}`,
    });
    this.name = "MachineMoveRefusedError";
    this.requestedSandboxId = requestedSandboxId;
  }
}

/** Whether an open moved this chat to the machine it named. */
export type ChatMoveRecord = { moved: boolean };

/** The session in the person's Chrome an open replaced, when the one it named
 * had ended because that Chrome reconnected. */
export type ReattachedBrowserRecord = { from: string | null };

/** The browser an open chose for itself but replaced with a new one, because
 * it can never be continued, and why. */
export type ReplacedBrowserRecord = { from: string | null; reason: string | null };

/** The line an open's result adds when it opened a new browser in place of
 * the one it would have continued: the new one starts without the old one's
 * sign-ins and tabs. */
export function replacedBrowserNote(
  replacedBrowserSessionId: string,
  reason: string,
  browserSessionId: string,
): string {
  return `BrowserSession ${replacedBrowserSessionId} cannot be continued (${reason}), so this opened a new browser, BrowserSession ${browserSessionId}, without its sign-ins and tabs. The old one is kept; use the new ID from now on.`;
}

/** The line an open's result adds when it continued in a new session because
 * the one it named had ended: later calls must use the new ID. */
export function reattachedBrowserNote(
  endedBrowserSessionId: string,
  browserSessionId: string,
): string {
  return `BrowserSession ${endedBrowserSessionId} ended when the person's Chrome reconnected; this continues in the same Chrome profile as BrowserSession ${browserSessionId}. Use the new ID from now on.`;
}

/** The line an open's result adds when it moved this chat to another machine:
 * the move outlasts the open, so later commands and files run there too. */
export const CHAT_MOVED_NOTE =
  "This chat moved to the requested machine; its commands and files now run there too.";

/**
 * Run an open that may move this chat, so a failure after the move still says
 * the chat moved: the model must not assume it is on its old machine. The
 * note leads the error's message, which every error result is built from, so
 * bounding a long message never drops it.
 */
export async function reportingChatMove<T>(
  chatMove: ChatMoveRecord,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw chatMove.moved ? withChatMovedNote(error) : error;
  }
}

/**
 * A copy of `error` whose message leads with the moved note: the same type and
 * fields (status, code, retryable and the rest), so it is handled exactly as
 * the original. The original is never changed: its message may be read-only
 * (a DOMException's is) and the SDK may share one failed read between callers.
 * An error that cannot be copied is returned unchanged.
 */
function withChatMovedNote(error: unknown): unknown {
  if (!(error instanceof Error) || error.message.startsWith(CHAT_MOVED_NOTE)) return error;
  const message = `${CHAT_MOVED_NOTE} ${error.message}`;
  try {
    // A DOMException keeps its name and message in internal slots, so only its
    // own constructor makes one (TimeoutError and AbortError from the SDK).
    if (typeof DOMException !== "undefined" && error instanceof DOMException)
      return new DOMException(message, error.name);
    const copy = Object.create(
      Object.getPrototypeOf(error) as object,
      Object.getOwnPropertyDescriptors(error),
    ) as Error;
    Object.defineProperty(copy, "message", {
      value: message,
      writable: true,
      configurable: true,
      enumerable: false,
    });
    return copy;
  } catch {
    return error;
  }
}

/**
 * Move this chat to the Connected Machine an open names when it runs on
 * another one, so computer_open and browser_open reach any of the person's
 * machines in one call, exactly as sandbox_swap followed by the open would.
 * The move is the chat's, not only this session's: later commands and files
 * run there too, as after sandbox_swap. A personal machine whose owner has not
 * allowed this chat yet refuses with the blocker that shows them the card to
 * allow it. Returns the chat's placement after the move, or null when there
 * was nothing to move (another placement, a transport that cannot read or
 * move the chat, or a failed read, which leaves the server to say where the
 * chat is). Records in `chatMove` whether the chat actually moved, so the
 * open's result can say so.
 */
export async function moveChatToRequestedMachine(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sessionId: string,
  placement: z.infer<typeof BrowserOpenPlacement> | undefined,
  chatMove: ChatMoveRecord,
): Promise<z.infer<typeof InteractionPlacement> | null> {
  if (placement?.kind !== "connected_machine" || !transport.swapActiveSandbox) return null;
  const current = await readCurrentInteractionPlacement(transport, workspaceId, sessionId).catch(
    () => null,
  );
  if (!current) return null;
  if (placementFieldsMatch(current, placement)) return current;
  const moved = await transport.swapActiveSandbox(workspaceId, sessionId, {
    target: placement.sandboxId,
  });
  if (!moved.swapped)
    throw new MachineMoveRefusedError(placement.sandboxId, moved.code, moved.reason);
  chatMove.moved = true;
  return { kind: "connected_machine", sandboxId: moved.activeSandboxId ?? placement.sandboxId };
}

export function compatibleInteractionPlacement(
  candidate: z.infer<typeof InteractionPlacement>,
  requested: z.infer<typeof BrowserOpenPlacement> | undefined,
  current: z.infer<typeof InteractionPlacement> | null = null,
): boolean {
  if (!requested) {
    if (candidate.kind === "attached_device") return false;
    // Without a placement only a session on the chat's current machine is
    // reused, never one left on a machine the chat has since swapped away from.
    return current === null || placementFieldsMatch(candidate, current);
  }
  // A session on a Connected Machine the chat is not routed to cannot be used
  // from here: it keeps running there until the chat moves back. Opening a new
  // one instead returns the error that says how to move the chat to that
  // machine. The chat's own sandbox group stays usable from any route.
  if (
    requested.kind === "connected_machine" &&
    current !== null &&
    !placementFieldsMatch(current, requested)
  ) {
    return false;
  }
  return placementFieldsMatch(candidate, requested);
}

/** The Connected Machine this session runs on now (its sandbox ID), or null on
 * a managed sandbox or when the transport cannot read the session. */
export async function readCurrentMachineSandboxId(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  // Only a preference: a failed read means no machine is preferred.
  const placement = await readCurrentInteractionPlacement(transport, workspaceId, sessionId).catch(
    () => null,
  );
  return placement?.kind === "connected_machine" ? placement.sandboxId : null;
}

export function placementFieldsMatch(
  candidate: z.infer<typeof InteractionPlacement>,
  wanted: z.infer<typeof BrowserOpenPlacement> | z.infer<typeof InteractionPlacement>,
): boolean {
  return Object.entries(wanted).every(
    ([key, value]) => (candidate as Record<string, unknown>)[key] === value,
  );
}

export function newestRelevant<
  T extends {
    lifecycle: string;
    associations: Array<{ sessionId: string; lastUsedAt: string }>;
    lastUsedAt: string;
  },
>(sessions: readonly T[], sourceSessionId: string): T | null {
  return (
    sessions
      .filter(
        (session) =>
          !["ending", "ended", "failed", "lost", "repair_required"].includes(session.lifecycle) &&
          session.associations.some((association) => association.sessionId === sourceSessionId),
      )
      .sort((left, right) => Date.parse(right.lastUsedAt) - Date.parse(left.lastUsedAt))[0] ?? null
  );
}
