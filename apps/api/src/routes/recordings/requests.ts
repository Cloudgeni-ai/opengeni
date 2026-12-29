import type {
  Recording,
  RecordingTranscriptionOptions,
  RecordingTranscriptionRequest,
} from "@opengeni/contracts";
import { TranscriptionBillingRefusedError, TranscriptionServiceError } from "@opengeni/core";
import {
  RecordingConflictError,
  RecordingForbiddenError,
  RecordingNotFoundError,
} from "@opengeni/db";
import type { Context } from "hono";
import { z } from "zod";
import { ApiHttpError } from "../../http/api-error";

export const PLAYBACK_URL_SECONDS = 60 * 60;

/** Options as stored: a null language (detect) is the same as none. */
export function storedTranscription(
  requested: RecordingTranscriptionRequest,
): RecordingTranscriptionOptions {
  const { language, ...rest } = requested;
  return { ...rest, ...(language ? { language } : {}) };
}

export const base = "/v1/workspaces/:workspaceId/recordings";

/** A meeting as the workspace the request came through shows it. */
export function shownHere<T extends Recording>(
  recording: T,
  actor: { sourceWorkspace: { id: string; name: string } | null },
): T {
  return actor.sourceWorkspace
    ? { ...recording, sourceWorkspace: actor.sourceWorkspace }
    : recording;
}

export function recordingIdParam(c: Context): string {
  const recordingId = c.req.param("recordingId") ?? "";
  if (!z.string().uuid().safeParse(recordingId).success) throw notFound();
  return recordingId;
}

/** A credit refusal as the same 402 or 429 a session admission gives; null when admitted. */
export async function creditRefusal(
  admit: () => Promise<void> | undefined,
): Promise<ApiHttpError | null> {
  try {
    await admit();
    return null;
  } catch (error) {
    // Credits turned off in the workspace, or a payer that can't be
    // identified: a policy refusal, final until that changes (403).
    if (error instanceof TranscriptionServiceError && error.code === "policy_blocked") {
      return new ApiHttpError(403, {
        code: "forbidden",
        message: error.message,
        retryable: false,
        outcomeUnknown: false,
        details: { code: "policy_blocked" },
      });
    }
    if (!(error instanceof TranscriptionBillingRefusedError)) throw error;
    return new ApiHttpError(error.status, {
      code:
        error.code === "allowance_exhausted"
          ? "allowance_exhausted"
          : error.code === "insufficient_credits"
            ? "payment_required"
            : "limit_exceeded",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { ...error.details, code: error.code },
    });
  }
}

export function notFound(message = "Recording not found"): ApiHttpError {
  return new ApiHttpError(404, { code: "not_found", message, retryable: false });
}

export function invalid(message: string): ApiHttpError {
  return new ApiHttpError(400, { code: "validation_failed", message, retryable: false });
}

export async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RecordingNotFoundError) throw notFound(error.message);
    if (error instanceof RecordingForbiddenError) {
      throw new ApiHttpError(403, { code: "forbidden", message: error.message, retryable: false });
    }
    if (error instanceof RecordingConflictError) {
      throw new ApiHttpError(409, {
        code: "conflict",
        message: error.message,
        retryable: false,
        details: { code: error.code },
      });
    }
    throw error;
  }
}
