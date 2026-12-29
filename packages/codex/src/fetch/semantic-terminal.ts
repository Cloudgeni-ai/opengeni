export type CodexSseEvent = {
  type?: string;
  response?: Record<string, unknown>;
  error?: unknown;
  code?: unknown;
  message?: unknown;
  param?: unknown;
  item?: unknown;
  response_id?: unknown;
  metadata?: unknown;
};

type CodexSseTerminalClassification =
  | { phase: "completed" }
  | {
      phase: "failed";
      rawError: unknown;
      fallbackCode: string;
      fallbackMessage: string;
    }
  | null;

export function classifyCodexSseTerminal(ev: CodexSseEvent): CodexSseTerminalClassification {
  if (ev.type === "response.failed") {
    return {
      phase: "failed",
      rawError: ev.response?.error,
      fallbackCode: "response_failed",
      fallbackMessage: "The Codex response failed",
    };
  }
  if (ev.type === "error" || ev.type === "response.error") {
    return {
      phase: "failed",
      rawError: ev.error ?? ev.response?.error ?? ev,
      fallbackCode: "response_error",
      fallbackMessage: "The Codex response stream reported an error",
    };
  }
  if (ev.type === "response.incomplete") {
    const details = ev.response?.incomplete_details;
    const reason =
      details && typeof details === "object"
        ? (details as Record<string, unknown>).reason
        : undefined;
    return {
      phase: "failed",
      rawError: {
        code: "response_incomplete",
        message:
          typeof reason === "string" && reason.length > 0
            ? `The Codex response was incomplete (${reason})`
            : "The Codex response was incomplete",
      },
      fallbackCode: "response_incomplete",
      fallbackMessage: "The Codex response was incomplete",
    };
  }
  if (ev.type !== "response.completed" && ev.type !== "response.done") {
    return null;
  }
  if (!ev.response) {
    return null;
  }

  const responseStatus = ev.response.status;
  if (
    (responseStatus !== undefined && responseStatus !== "completed") ||
    (ev.response.error !== null && ev.response.error !== undefined)
  ) {
    const incomplete = responseStatus === "incomplete";
    return {
      phase: "failed",
      rawError: ev.response.error,
      fallbackCode: incomplete ? "response_incomplete" : "response_failed",
      fallbackMessage: incomplete
        ? "The Codex response was incomplete"
        : "The Codex response failed",
    };
  }
  return { phase: "completed" };
}
