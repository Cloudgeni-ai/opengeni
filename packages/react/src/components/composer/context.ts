import { createContext, useContext } from "react";
import type { ChatComposerController } from "./controller";

export const ComposerContext = createContext<ChatComposerController | null>(null);

/**
 * Whether a {@link SendButton} is mounted in this composer. While one is, Send
 * is the Stop control and {@link StopButton} renders nothing; a custom
 * composer with its own send control keeps the standalone Stop.
 */
export const ComposerSendPresenceContext = createContext<{
  sendMounted: boolean;
  registerSend: () => () => void;
} | null>(null);

export function useComposerController(): ChatComposerController {
  const controller = useContext(ComposerContext);
  if (!controller) throw new Error("useChatComposer must be used inside <Composer.Root>");
  return controller;
}

export type ChatComposerContextValue = Pick<
  ChatComposerController,
  | "id"
  | "value"
  | "setValue"
  | "addDictation"
  | "focusInput"
  | "submit"
  | "canSubmit"
  | "submitBlocker"
  | "disabled"
  | "sending"
  | "error"
  | "clearError"
  | "attachments"
  | "messages"
  | "effectiveControl"
  | "paused"
  | "hasControl"
  | "pausing"
  | "resuming"
  | "pause"
  | "resume"
  | "resumeScope"
>;

/** Read the nearest compound composer's safe accessory-facing state and actions. */
export function useChatComposer(): ChatComposerContextValue {
  return useComposerController();
}
