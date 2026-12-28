// The workspace's voice input, as the chat composer and decision cards use it.
import { resolveWorkspaceVoiceInputEnabled } from "@opengeni/sdk/browser";
import type { ComponentProps } from "react";
import type { ChatComposer } from "../../components/chat-composer";
import { inferenceFeatureRestriction } from "../../inference-region";
import type { AppContextValue } from "../app-context";
import { t } from "./console-text";

/**
 * The composer's mic for this workspace. EU-only without an EU speech-to-text
 * route: the mic stays, switched off, and says "Not supported in EU". Voice
 * input not available here: no mic.
 */
export function composerTranscription(
  context: Pick<AppContextValue, "client" | "clientConfig" | "workspaces">,
  workspaceId: string,
  sessionId?: string,
): ComponentProps<typeof ChatComposer>["transcription"] {
  const restricted = inferenceFeatureRestriction(t, context.clientConfig, "voice_input");
  if (restricted) {
    return {
      client: null,
      workspaceId,
      capability: null,
      workspaceEnabled: false,
      messages: { unavailable: restricted },
    };
  }
  if (!context.clientConfig.voiceInput?.available) return undefined;
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId);
  return {
    client: context.client,
    workspaceId,
    // Dictated into an open chat: its agent can listen to the audio.
    ...(sessionId ? { sessionId } : {}),
    capability: context.clientConfig.voiceInput,
    workspaceEnabled: resolveWorkspaceVoiceInputEnabled(workspace?.settings) ?? true,
  };
}
