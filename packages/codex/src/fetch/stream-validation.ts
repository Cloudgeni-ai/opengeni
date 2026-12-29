import { hasMeaningfulCodexOutput } from "../meaningful-output";
import type { CodexModerationBlock } from "../request-context";
import { type CodexSseEvent, classifyCodexSseTerminal } from "./semantic-terminal";
import { codexSseFailureError } from "./sse-failure";
import {
  CODEX_MODERATION_METADATA_KEY,
  addCodexModerationBlocks,
  codexEventResponseId,
  codexTerminalDiagnostics,
} from "./terminal-diagnostics";

/**
 * Preserve a live Responses SSE stream byte-for-byte while translating only
 * provider-specific terminal failures into typed transport errors. Successful
 * output reconstruction belongs to the model reducer, so this layer retains no
 * duplicate output-item graph.
 */
export function validateCodexStream(
  res: Response,
  onSemanticTerminal?: (
    phase: "completed" | "failed",
    meaningfulOutput?: boolean,
    refused?: boolean,
  ) => void,
  onParsedEof?: (error?: unknown) => Promise<void>,
): Response {
  if (!res.body) {
    onSemanticTerminal?.("failed");
    const error = codexSseFailureError(
      res,
      null,
      "invalid_sse_terminal",
      "The Codex response stream ended without a terminal response",
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    });
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let successfulTerminalSeen = false;
  let meaningfulOutput = false;
  const moderation: ModerationState = {};
  const observeOutput = (output: unknown) => {
    meaningfulOutput ||= hasMeaningfulCodexOutput(output);
  };
  // `providerTerminal` is true only for a failure the provider declared in the
  // stream (response.failed, error, response.incomplete). Before completed
  // output that is a definite answer, like an HTTP 5xx status; a stream that
  // ends without any terminal event stays unknown.
  const observeTerminal = (phase: "completed" | "failed", providerTerminal = false) =>
    onSemanticTerminal?.(
      phase,
      phase === "completed" && meaningfulOutput,
      phase === "failed" && !meaningfulOutput && providerTerminal,
    );
  const emitCompleteBlocks = (
    controller: TransformStreamDefaultController<Uint8Array>,
    final: boolean,
  ) => {
    let boundary = findSseBlockBoundary(buffer, final);
    while (boundary) {
      const block = buffer.slice(0, boundary.start);
      const separator = buffer.slice(boundary.start, boundary.end);
      buffer = buffer.slice(boundary.end);
      successfulTerminalSeen ||= inspectCodexSseBlock(
        block,
        res,
        moderation,
        observeTerminal,
        observeOutput,
      );
      controller.enqueue(encoder.encode(`${block}${separator}`));
      boundary = findSseBlockBoundary(buffer, final);
    }
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      try {
        buffer += decoder.decode(chunk, { stream: true });
        emitCompleteBlocks(controller, false);
      } catch (error) {
        // Parsing a provider failure throws before pipeThrough cancels its
        // source. Join request custody here: the worker must not classify
        // recovery while the refusal/unknown receipt is still being written.
        // Audit or settlement failure must preserve the provider diagnostic;
        // an unsuccessful custody write keeps the request's replay fence.
        await onParsedEof?.(error).catch(() => undefined);
        throw error;
      }
    },
    async flush(controller) {
      try {
        buffer += decoder.decode();
        emitCompleteBlocks(controller, true);
        if (buffer.length > 0) {
          successfulTerminalSeen ||= inspectCodexSseBlock(
            buffer,
            res,
            moderation,
            observeTerminal,
            observeOutput,
          );
          controller.enqueue(encoder.encode(buffer));
          buffer = "";
        }
        if (!successfulTerminalSeen) {
          observeTerminal("failed");
          throw codexSseFailureError(
            res,
            null,
            "invalid_sse_terminal",
            "The Codex response stream ended without a terminal response",
          );
        }
      } catch (error) {
        // A final buffered failure has the same diagnostic and custody rules
        // as a failure parsed from a complete chunk. Finalization must not
        // replace that failure with an audit or settlement rejection.
        await onParsedEof?.(error).catch(() => undefined);
        throw error;
      }
      // Raw transport EOF can precede parsing a final block without a blank
      // separator. Settle only after that parse; successful parsing still
      // propagates a failed custody/audit write to the caller.
      await onParsedEof?.();
    },
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(res.body.pipeThrough(transform), {
    status: res.status,
    headers,
  });
}

type SseBlockBoundary = { start: number; end: number };

/**
 * Find two consecutive SSE line endings without misreading one CRLF as a bare
 * CR followed by a bare LF. A trailing CR is intentionally held until the next
 * chunk (or final flush), because only then can it be distinguished from the
 * first byte of CRLF.
 */
function findSseBlockBoundary(value: string, final: boolean): SseBlockBoundary | null {
  for (let index = 0; index < value.length; index += 1) {
    const firstEnd = sseLineEndingEnd(value, index, final);
    if (firstEnd === null) continue;
    const secondEnd = sseLineEndingEnd(value, firstEnd, final);
    if (secondEnd !== null) {
      return { start: index, end: secondEnd };
    }
    index = firstEnd - 1;
  }
  return null;
}

function sseLineEndingEnd(value: string, index: number, final: boolean): number | null {
  const current = value[index];
  if (current === "\n") return index + 1;
  if (current !== "\r") return null;
  if (index + 1 < value.length) {
    return value[index + 1] === "\n" ? index + 2 : index + 1;
  }
  return final ? index + 1 : null;
}

/** The filters that blocked, from every event of the response so far. */
type ModerationState = { blocks?: CodexModerationBlock[] };

const CODEX_TERMINAL_TYPE_HINTS = [
  '"response.completed"',
  '"response.done"',
  '"response.failed"',
  '"response.incomplete"',
  '"response.error"',
  '"error"',
] as const;

/**
 * Parse terminal blocks and completed output items (retaining only a progress
 * boolean). Ordinary deltas pass without object allocation; failure terminals throw before the
 * model can mistake them for an ordinary response_done event.
 */
function inspectCodexSseBlock(
  block: string,
  source: Response,
  moderation: ModerationState,
  onSemanticTerminal?: (phase: "completed" | "failed", providerTerminal?: boolean) => void,
  onOutput?: (output: unknown) => void,
): boolean {
  const lines = block.split(/\r\n|\r|\n/);
  const dataStr = lines
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  if (!dataStr || dataStr === "[DONE]") {
    return false;
  }
  if (
    !dataStr.includes('"response.output_item.done"') &&
    !dataStr.includes(CODEX_MODERATION_METADATA_KEY) &&
    !CODEX_TERMINAL_TYPE_HINTS.some((terminalType) => dataStr.includes(terminalType))
  ) {
    return false;
  }
  let ev: CodexSseEvent;
  try {
    ev = JSON.parse(dataStr);
  } catch {
    return false;
  }
  const blocks = addCodexModerationBlocks(moderation.blocks, ev);
  if (blocks) moderation.blocks = blocks;
  const terminal = classifyCodexSseTerminal(ev);
  if (ev.type === "response.output_item.done") onOutput?.([ev.item]);
  if (terminal?.phase === "failed") {
    onSemanticTerminal?.("failed", true);
    const error = codexSseFailureError(
      source,
      terminal.rawError,
      terminal.fallbackCode,
      terminal.fallbackMessage,
      {
        eventType: ev.type,
        responseId: codexEventResponseId(ev),
        responseStatus: ev.response?.status,
      },
    );
    Object.defineProperty(error, "providerDiagnostics", {
      value: codexTerminalDiagnostics(ev, terminal.rawError, moderation.blocks),
      enumerable: false,
    });
    const usage = ev.response?.usage;
    if (usage && typeof usage === "object") {
      // The provider bills these tokens, and this event never reaches the
      // model. Not enumerable, so no log or stored failure copies it.
      Object.defineProperty(error, "terminalResponse", {
        value: {
          id: ev.response?.id,
          status:
            ev.type === "response.incomplete" || ev.response?.status === "incomplete"
              ? "incomplete"
              : "failed",
          usage,
        },
        enumerable: false,
      });
    }
    throw error;
  }
  if (terminal?.phase === "completed") {
    onOutput?.(ev.response?.output);
    onSemanticTerminal?.("completed");
    return true;
  }
  return false;
}
