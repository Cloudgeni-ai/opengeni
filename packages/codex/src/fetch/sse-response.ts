import { hasMeaningfulCodexOutput } from "../meaningful-output";
import type { CodexModerationBlock, CodexTerminalDiagnostics } from "../request-context";
import {
  type RequestAudit,
  type SemanticTerminalState,
  emitRequestEvent,
  markSemanticTerminal,
  providerRequestId,
  requestFailureCause,
  settleProviderRequest,
} from "./request-audit";
import { type CodexSseEvent, classifyCodexSseTerminal } from "./semantic-terminal";
import { codexSseFailureProjection } from "./sse-failure";
import {
  addCodexModerationBlocks,
  codexEventResponseId,
  codexTerminalDiagnostics,
} from "./terminal-diagnostics";

/**
 * Collapse a Responses SSE stream into the single JSON Response object a
 * non-streaming `responses.create` caller expects: the terminal response.*
 * event carries the full `response` payload.
 */
export async function sseToJsonResponse(
  res: Response,
  audit: RequestAudit,
  semanticTerminal: SemanticTerminalState,
): Promise<Response> {
  const upstreamRequestId = providerRequestId(res.headers);
  const text = await res.text();
  let final: Record<string, unknown> | null = null;
  let terminalError: Response | null = null;
  let moderationBlocks: CodexModerationBlock[] | undefined;
  let provider: CodexTerminalDiagnostics | undefined;
  const items: unknown[] = []; // assembled from output_item.done (the codex backend
  // leaves response.completed.response.output empty and emits the items separately).
  for (const data of sseDataPayloads(text)) {
    if (!data || data === "[DONE]") {
      continue;
    }
    try {
      const ev = JSON.parse(data) as CodexSseEvent;
      if (ev.type === "response.output_item.done" && ev.item !== undefined) {
        items.push(ev.item);
      } else {
        moderationBlocks = addCodexModerationBlocks(moderationBlocks, ev);
        const terminal = classifyCodexSseTerminal(ev);
        if (terminal?.phase === "failed") {
          provider = codexTerminalDiagnostics(ev, terminal.rawError, moderationBlocks);
          terminalError = codexSseFailureResponse(
            res,
            terminal.rawError,
            terminal.fallbackCode,
            terminal.fallbackMessage,
            {
              eventType: ev.type,
              responseId: codexEventResponseId(ev),
              responseStatus: ev.response?.status,
            },
          );
        } else if (terminal?.phase === "completed") {
          final = ev.response ?? null;
        }
      }
    } catch {
      /* ignore non-JSON keepalive lines */
    }
  }
  if (terminalError) {
    markSemanticTerminal(semanticTerminal, "failed");
    // The provider itself terminated this response with a failure event
    // (response.failed, error, response.incomplete). Before any completed
    // output that is a definite answer, exactly like an HTTP 5xx status: no
    // model response was produced, so the request is safe to run again. A
    // failure after completed output stays unknown.
    if (!hasMeaningfulCodexOutput(items)) {
      await settleProviderRequest(audit, "refused");
    }
    await emitRequestEvent(audit, {
      phase: "failed",
      failureCause: {
        ...requestFailureCause("transport_error"),
        ...(provider ? { provider } : {}),
      },
      responseObserved: true,
      status: res.status,
      ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
    });
    return terminalError;
  }
  if (!final) {
    markSemanticTerminal(semanticTerminal, "failed");
    await emitRequestEvent(audit, {
      phase: "failed",
      failureCause: requestFailureCause("stream_reset"),
      responseObserved: true,
      status: res.status,
      ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
    });
    return codexSseFailureResponse(
      res,
      null,
      "invalid_sse_terminal",
      "The Codex response stream ended without a terminal response",
    );
  }
  if (final && items.length > 0) {
    final = { ...final, output: items }; // prefer the assembled items over an empty output array
  }
  if (process.env.CODEX_DEBUG) {
    console.error(
      `[codex-debug] sse->json items=${items.length} outputLen=${Array.isArray(final?.output) ? (final.output as unknown[]).length : "?"}`,
    );
  }
  markSemanticTerminal(semanticTerminal, "completed");
  await emitRequestEvent(audit, {
    phase: "completed",
    meaningfulOutput: hasMeaningfulCodexOutput(final?.output),
    responseObserved: true,
    status: res.status,
    ...(upstreamRequestId ? { providerRequestId: upstreamRequestId } : {}),
  });
  const headers = new Headers(res.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(JSON.stringify(final), { status: 200, headers });
}

/**
 * Project the data payloads from a complete SSE body. EventSource accepts LF,
 * CRLF, and bare CR line endings; splitting only on `\n\n` can therefore merge
 * a standards-valid terminal failure into the preceding event and silently
 * turn it into `{}`. Preserve the SSE rule that multiple data lines are joined
 * with `\n`, and tolerate a final event without a trailing blank line as the
 * previous transport parser did.
 */
function sseDataPayloads(text: string): string[] {
  const payloads: string[] = [];
  let dataLines: string[] = [];
  const dispatch = () => {
    if (dataLines.length > 0) payloads.push(dataLines.join("\n"));
    dataLines = [];
  };

  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") {
      dispatch();
      continue;
    }
    if (line === "data") {
      dataLines.push("");
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  dispatch();
  return payloads;
}

/**
 * Convert a terminal error carried inside an HTTP-200 SSE stream into the
 * ordinary non-2xx JSON error contract expected by the OpenAI SDK. Codex CLI
 * treats the same events as provider failures; returning a successful `{}`
 * loses the actual cause and makes compaction look semantically empty.
 */
function codexSseFailureResponse(
  source: Response,
  rawError: unknown,
  fallbackCode: string,
  fallbackMessage: string,
  metadata: {
    eventType?: unknown;
    responseId?: unknown;
    responseStatus?: unknown;
  } = {},
): Response {
  const projection = codexSseFailureProjection(
    source,
    rawError,
    fallbackCode,
    fallbackMessage,
    metadata,
  );
  return new Response(JSON.stringify({ error: projection.error }), {
    status: projection.status,
    headers: projection.headers,
  });
}
