import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ClientResumableVoiceInputConfig } from "../recordings";
import { VoiceInputProviderId } from "./transcription";

/** A model a dictation can name, such as for one desktop dictation shortcut. */
export const DictationModelOption = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerId: VoiceInputProviderId,
      providerName: primitives.string.trim().min(1).max(128),
      model: primitives.string.trim().min(1).max(128),
      name: primitives.string.trim().min(1).max(128),
    })
    .strict(),
);

export type DictationModelOption = z.infer<typeof DictationModelOption>;

/** Client-safe voice-input capability projection. Never includes provider secrets. */
export const ClientVoiceInputConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      available: primitives.boolean,
      providers: z.array(VoiceInputProviderId).optional(),
      /** Every model a dictation may name, of each ready provider. */
      models: z.array(DictationModelOption).max(64).optional(),
      maxDurationSeconds: z.number().int().positive().max(600),
      maxSizeBytes: primitives.positiveInteger.max(25 * 1024 * 1024),
      acceptedMimeTypes: z.array(primitives.string.trim().min(1).max(128)).min(1).max(32),
      resumable: ClientResumableVoiceInputConfig.optional(),
    })
    .strict(),
);

export type ClientVoiceInputConfig = z.infer<typeof ClientVoiceInputConfig>;

/** Response from POST /v1/workspaces/:workspaceId/transcriptions. */
export const TranscribeAudioResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      text: z.string().max(1_000_000),
      languages: z.array(primitives.string.trim().min(1).max(64)).max(16).default([]),
    })
    .strict(),
);

export type TranscribeAudioResponse = z.infer<typeof TranscribeAudioResponse>;

/** Default safety ceiling for one-shot native voice input (60 seconds). */
export const VOICE_INPUT_MAX_DURATION_SECONDS = 60 as const;

export const VOICE_INPUT_MAX_SIZE_BYTES = 25 * 1024 * 1024;

export const VOICE_INPUT_ACCEPTED_MIME_TYPES = [
  "audio/webm",
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/ogg",
  "audio/ogg;codecs=opus",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/mp3",
  "audio/m4a",
] as const;
