import { interactionControlFailureFromError } from "@opengeni/sdk/interaction";
import type { BrowserFrameStreamFailure } from "../../hooks/use-browser-frame-stream";
import type { OpenGeniText } from "../../messages/runtime";

/**
 * What went wrong with the live view, in the viewer's own words. Server and
 * transport messages are English diagnostics and are never shown.
 */
export function browserFailureText(
  t: OpenGeniText,
  error: Error | null,
  failure: BrowserFrameStreamFailure | null,
): string {
  switch (interactionControlFailureFromError(error)?.code) {
    case "agent_offline":
      return t("browserViewer.failureOffline");
    case "draining":
      return t("browserViewer.failureBusy");
    case "timeout":
      return t("browserViewer.failureTimeout");
    case "consent_required":
      return t("browserViewer.failureConsent");
    case "unsupported":
      return t("browserViewer.failureUnsupported");
    case "not_found":
      return t("browserViewer.failureNotFound");
    case "fenced":
      return t("browserViewer.failureChanged");
    case undefined:
      break;
    default:
      return t("browserViewer.failureMachine");
  }
  switch (failure?.kind) {
    case "stalled":
      return t("browserViewer.failureStalled");
    case "ended":
      return t("browserViewer.failureEnded");
    case "lost":
    case "invalid":
      return t("browserViewer.failureChanged");
    default:
      break;
  }
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return t("browserViewer.failureForbidden");
  if (status === 404 || status === 410) return t("browserViewer.failureNotFound");
  if (status === 409 || status === 412) return t("browserViewer.failureChanged");
  if (typeof status === "number" && status >= 400 && status < 500)
    return t("browserViewer.failureRefused");
  return t("browserViewer.failureUnreachable");
}

export function errorReference(error: Error | null): string | null {
  const reference = (error as { correlationId?: unknown } | null)?.correlationId;
  return typeof reference === "string" && reference ? reference : null;
}
