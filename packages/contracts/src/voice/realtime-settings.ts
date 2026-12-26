import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/** Realtime voice models a voice conversation can run on. */
export const SessionRealtimeModel = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "opengeni-azure/gpt-live-1",
    "opengeni-azure/gpt-live-1.2",
    "gpt-live-1-boulder-alpha",
    "opengeni-openai/gpt-live-1.2",
    "opengeni-openai/gpt-live-1.1",
    "workspace-openai/gpt-live-1.2",
    "workspace-openai/gpt-live-1.1",
    "supergrok/grok-voice-think-fast-2.0",
    "opengeni-gateway/openai/gpt-realtime-2.1",
    "opengeni-gateway/openai/gpt-realtime-mini",
    "opengeni-gateway/xai/grok-voice-think-fast-2.0",
    "workspace-gateway/openai/gpt-realtime-2.1",
    "workspace-gateway/openai/gpt-realtime-mini",
    "workspace-gateway/xai/grok-voice-think-fast-2.0",
    "workspace-elevenlabs/eleven_realtime_v1_max",
    "workspace-elevenlabs/eleven_realtime_v1_mini",
  ]),
);

export type SessionRealtimeModel = z.infer<typeof SessionRealtimeModel>;

/** How readily a realtime voice model decides the speaker is done and answers. */
export const RealtimeTurnEagerness = /* @__PURE__ */ defineSchema(() =>
  z.enum(["low", "medium", "high"]),
);

export type RealtimeTurnEagerness = z.infer<typeof RealtimeTurnEagerness>;

/**
 * Voice settings for a realtime voice model. Every field is optional; an unset
 * field keeps the provider's default. A model offers only the settings its
 * catalog entry lists (`voices`/`customVoice`, `languages`, `turnEagerness`),
 * and a value it does not offer is ignored rather than failing the call.
 */
export const RealtimeVoiceSettings = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Voice the model speaks with: a listed voice id, or any provider voice id where `customVoice` is offered. */
      voice: primitives.string.trim().min(1).max(128).optional(),
      /** Conversation language (a catalog `languages` code or a BCP 47 tag), for models that need one. */
      language: primitives.string.trim().min(1).max(64).optional(),
      turnEagerness: RealtimeTurnEagerness.optional(),
    })
    .strict(),
);

export type RealtimeVoiceSettings = z.infer<typeof RealtimeVoiceSettings>;

const realtimeVoiceModelKey = () =>
  z
    .string()
    .min(1)
    .max(128)
    .refine((key) => !["__proto__", "constructor", "prototype"].includes(key), "Invalid model ID");

/**
 * PATCH value of the workspace setting `realtimeVoice`: voice settings by
 * realtime model id. Each listed model's settings are replaced; null removes
 * that model's settings; unlisted models keep theirs.
 */
export const WorkspaceRealtimeVoicePatch = /* @__PURE__ */ defineSchema(() =>
  z
    .record(realtimeVoiceModelKey(), RealtimeVoiceSettings.nullable())
    .refine((value) => Object.keys(value).length <= 64, "At most 64 voice models per patch"),
);

export type WorkspaceRealtimeVoicePatch = z.infer<typeof WorkspaceRealtimeVoicePatch>;
