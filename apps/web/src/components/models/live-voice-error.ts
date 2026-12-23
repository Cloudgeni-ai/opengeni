import { OpenGeniApiError } from "@opengeni/sdk/browser";

export function liveVoiceErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof OpenGeniApiError) {
    try {
      const body = JSON.parse(error.body);
      if (typeof body.error?.message === "string") return body.error.message;
    } catch {
      /* Keep the SDK message when the body has no structured error. */
    }
  }
  return error instanceof Error ? error.message : fallback;
}
