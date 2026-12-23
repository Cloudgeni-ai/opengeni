import {
  SANDBOX_CARD_REQUIRED_AGENT_MESSAGE,
  SANDBOX_CARD_REQUIRED_CODE,
  type SetupCardReader,
  type UserSetupBlocker,
  userSetupBlocker,
  userSetupCardShownMessage,
  userSetupCardUnpostedMessage,
  userSetupUnavailableMessage,
} from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import { MachineMoveRefusedError } from "./placement";

/**
 * Posts a blocker's setup card. Once it is posted, resolves where the person
 * reads this chat and, when they may read it elsewhere, the chat link;
 * "unavailable" when the card's capability is off on this deployment, or null
 * when it could not be posted.
 */
export type UserSetupCardPoster = (
  blocker: UserSetupBlocker,
  toolName: string,
  /** The machine the refused call asked for, so its card can lead with it. */
  options?: { requestedSandboxId?: string },
) => Promise<{ reader: SetupCardReader; chatUrl: string | null } | "unavailable" | null>;

/**
 * Records, in the calling turn, that a tool was refused for a missing verified
 * card (a `sandbox.card_required` event), at most once per turn attempt.
 */
export type CardRequiredPoster = (toolName: string) => Promise<void>;

/**
 * A tool was refused for something the person can fix themselves (a missing
 * machine, extension or permission; see USER_SETUP_BLOCKERS). Put its setup
 * card in the chat right away, so the person sees the fix on the first attempt
 * instead of having to ask, and tell the model the card is there so it neither
 * repeats its steps nor posts another. Without a card (no poster, or posting
 * failed), tell the model to offer the fix itself; when the deployment can't
 * offer the fix, say so. Every other error is
 * returned unchanged.
 */
export async function withUserSetupCard(
  error: unknown,
  toolName: string,
  post: UserSetupCardPoster | undefined,
  /** Whether this agent has capability_authorization_request to post it itself. */
  cardTool: boolean,
  /** Where this deployment's browser extension installs from. */
  installUrl: string,
  postCardRequired?: CardRequiredPoster | undefined,
): Promise<unknown> {
  if (!(error instanceof OpenGeniApiError)) return error;
  const cardRequired = sandboxCardRequiredRefusal(error);
  if (cardRequired) {
    // The prompt is the chat's to show; the record only keeps it there for a
    // chat read again later, so one that could not be written changes nothing
    // the model is told.
    try {
      await postCardRequired?.(toolName);
    } catch {
      // Told above: the refusal reads the same without the record.
    }
    return cardRequired;
  }
  const blocker = userSetupBlocker(error.code);
  if (!blocker) return error;
  let posted: Awaited<ReturnType<UserSetupCardPoster>> = null;
  if (post) {
    try {
      posted = await post(
        blocker,
        toolName,
        error instanceof MachineMoveRefusedError
          ? { requestedSandboxId: error.requestedSandboxId }
          : undefined,
      );
    } catch {
      posted = null;
    }
  }
  return new OpenGeniApiError(
    error.status,
    posted === "unavailable"
      ? userSetupUnavailableMessage(blocker)
      : posted
        ? userSetupCardShownMessage(blocker, posted)
        : userSetupCardUnpostedMessage(blocker, cardTool, installUrl),
    // Not retryable: finishing the card continues the chat, so a retry only
    // repeats the refusal. The reference ID stays for support.
    { code: blocker.code, retryable: false, correlationId: error.correlationId },
  );
}

/**
 * A tool was refused because the organization has no verified card (the API
 * answers 403 with `details.code` `sandbox_card_required`). The chat shows the
 * person an Add a card prompt at the refused step and continues by itself once
 * the card is verified, so the result keeps that code for the chat to read and
 * tells the model to point to the prompt instead of working around it. Null
 * for every other error.
 */
export function sandboxCardRequiredRefusal(error: unknown): OpenGeniApiError | null {
  if (!(error instanceof OpenGeniApiError)) return null;
  if (
    error.code !== SANDBOX_CARD_REQUIRED_CODE &&
    error.details?.code !== SANDBOX_CARD_REQUIRED_CODE
  ) {
    return null;
  }
  return new OpenGeniApiError(403, SANDBOX_CARD_REQUIRED_AGENT_MESSAGE, {
    code: SANDBOX_CARD_REQUIRED_CODE,
    // Not retryable: nothing starts until the card is added, and the chat
    // continues by itself then. The reference ID stays for support.
    retryable: false,
    correlationId: error.correlationId,
    displayMessage: SANDBOX_CARD_REQUIRED_AGENT_MESSAGE,
  });
}
