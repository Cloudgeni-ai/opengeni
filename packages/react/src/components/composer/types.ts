import type { EffectiveSessionControl } from "@opengeni/sdk";
import type { ClipboardEvent } from "react";
import type { SlashCommand } from "../../commands/types";
import type { ChatComposerMessages } from "../../composer-messages";
import type { ComposerState } from "../../hooks/use-composer/types";
import type { UseFileAttachmentsResult } from "../../hooks/use-file-attachments";
import type { ComposerQueuedRecall } from "../../hooks/use-queued-prompt-recall";
import type { SlashCommandContext } from "../../hooks/use-slash-commands";

export type ComposerDelivery = Pick<
  ComposerState,
  | "value"
  | "setValue"
  | "send"
  | "sendToQueue"
  | "busySend"
  | "singleSend"
  | "alternateSend"
  | "sendAlternate"
  | "working"
  | "steer"
  | "sending"
  | "canSend"
  | "preparing"
  | "error"
  | "clearError"
  | "canBuyCredits"
  | "reconnecting"
  | "serviceMaintenance"
  | "annotations"
  | "requestAnnotationReview"
> &
  /** Present where Send can name the dictations taken into the chat (`useComposer`). */
  Partial<Pick<ComposerState, "addDictation">>;

export type ComposerDraftState = Pick<
  ComposerState,
  | "draftConflict"
  | "draftSaving"
  | "resolveDraftConflict"
  | "restoredResources"
  | "removeRestoredResource"
> &
  Partial<Pick<ComposerState, "fileSource" | "draftLoading">>;

export type ComposerControlState = Pick<
  ComposerState,
  | "pause"
  | "pausing"
  | "resume"
  | "resumeScope"
  | "resuming"
  | "stop"
  | "stopping"
  | "stopConfirmation"
  | "confirmStop"
  | "cancelStopConfirmation"
>;

export type ComposerControlLinks = {
  workspaceHref?: string | undefined;
  sessionHref?: ((sessionId: string) => string) | undefined;
};

export type ComposerSubmitMode = "queue" | "steer";

export type ComposerSubmitBlocker =
  | "disabled"
  | "attachment"
  | "sending"
  | "command"
  | "annotations"
  | "empty"
  | null;

/**
 * How the composer offers run control.
 * - `stop` (default): a Stop control while the conversation works. Stop ends
 *   what runs now; the chat is left idle, not paused, and nothing starts again
 *   until the next message. Escape never stops. Pauses applied elsewhere still
 *   show the paused strip.
 * - `pause`: the workstream Pause control instead of Stop.
 * - `none`: no run control.
 */
export type ComposerRunControl = "pause" | "stop" | "none";

export type UseChatComposerControllerOptions = {
  delivery: ComposerDelivery;
  draft?: ComposerDraftState | undefined;
  control?: ComposerControlState | undefined;
  effectiveControl?: EffectiveSessionControl | null | undefined;
  queuedAheadCount?: number | undefined;
  canControlWorkspace?: boolean | undefined;
  controlLinks?: ComposerControlLinks | undefined;
  disabled?: boolean | undefined;
  attachments?: UseFileAttachmentsResult | undefined;
  commands?: readonly SlashCommand[] | undefined;
  commandContext?: SlashCommandContext | undefined;
  onClearView?: (() => void) | undefined;
  onPaste?: ((event: ClipboardEvent<HTMLTextAreaElement>) => void) | undefined;
  messages?: Partial<ChatComposerMessages> | undefined;
  /** Run control presentation. Defaults to `stop`. */
  runControl?: ComposerRunControl | undefined;
  /**
   * A response is in progress, or work this conversation started is still
   * running or a wake (an agent's timed wait or a scheduled run) is pending:
   * keeps Stop (or Pause) available while the conversation itself is idle.
   */
  running?: boolean | undefined;
  /**
   * A voice call is live (or reconnecting) in this composer. The call's own
   * controls own the row then: Stop is not offered, and the person stops work
   * by saying so. Stop comes back once the call ends or fails.
   */
  callActive?: boolean | undefined;
  /** Up in an empty composer pulls the latest waiting prompt back for editing. */
  queuedRecall?: ComposerQueuedRecall | undefined;
  /**
   * Opt-in: each attached image gets a numbered tag, `[Image 1]`, in the text
   * where the person was writing, and its chip shows that number, so they can
   * say which comment goes with which image. The tags are plain text; image N
   * is the Nth image, the order the images reach the agent. Off by default.
   */
  imageTags?: boolean | undefined;
};
