import { classifyCodexEncryptedArtifactRejection } from "@opengeni/codex";
import { modelResponseUsageFromResponse } from "../run-events";

export function isFailedCompactionProviderResponse(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const record = response as Record<string, unknown>;
  return (
    record.status === "failed" ||
    record.status === "incomplete" ||
    (record.error !== null && record.error !== undefined)
  );
}

/** A checkpoint reply that selected a function tool is not a summary. */
export function compactionResponseCalledTool(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const output = (response as { output?: unknown }).output;
  // A provider-run search (Claude keeps its web search tool for the cached
  // prefix) is a tool call too: the summary must come from a tool-free reply.
  return (
    Array.isArray(output) &&
    output.some(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        ((item as { type?: unknown }).type === "function_call" ||
          (item as { type?: unknown }).type === "hosted_tool_call"),
    )
  );
}

/** Bounded provider diagnostics: identifiers and classifications, never messages or model data. */
export function compactionProviderFailureDiagnostics(error: unknown): Record<string, unknown> {
  let current = error;
  let errorName: string | null = null;
  let httpStatus: number | null = null;
  let responseStatus: string | null = null;
  let responseId: string | null = null;
  let code: string | null = null;
  let type: string | null = null;
  let requestId: string | null = null;
  let param: string | null = null;
  let eventType: string | null = null;
  let rejectionReason: CompactionRejectionReason | null = classifyCodexEncryptedArtifactRejection(
    error,
  )
    ? "encrypted_content_rejected"
    : null;
  const seen = new Set<object>();
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    rejectionReason ??= compactionRejectionReason(record);
    if (!errorName && current instanceof Error) {
      errorName = boundCompactionDiagnosticField(current.name);
    }
    // `error.param` names the rejected request field (an identifier path such
    // as `input[3].encrypted_content`), never conversation content.
    if (param === null && typeof record.param === "string" && record.param.length > 0) {
      param = boundCompactionDiagnosticField(record.param);
    }
    if (
      httpStatus === null &&
      typeof record.status === "number" &&
      Number.isFinite(record.status)
    ) {
      httpStatus = record.status;
    }
    if (responseStatus === null && typeof record.status === "string") {
      responseStatus = boundCompactionDiagnosticField(record.status);
    }
    const directResponseStatus = record.response_status ?? record.responseStatus;
    if (responseStatus === null && typeof directResponseStatus === "string") {
      responseStatus = boundCompactionDiagnosticField(directResponseStatus);
    }
    const directResponseId = record.response_id ?? record.responseId ?? record.id;
    if (responseId === null && typeof directResponseId === "string") {
      responseId = boundCompactionDiagnosticField(directResponseId);
    }
    if (code === null && typeof record.code === "string") {
      code = boundCompactionDiagnosticField(record.code);
    }
    if (type === null && typeof record.type === "string") {
      type = boundCompactionDiagnosticField(record.type);
    }
    const directEventType = record.event_type ?? record.eventType;
    if (eventType === null && typeof directEventType === "string") {
      eventType = boundCompactionDiagnosticField(directEventType);
    }
    if (requestId === null) {
      // `requestID` is the OpenAI SDK's APIError property; the others are
      // provider-body and legacy spellings.
      const directRequestId =
        record.request_id ?? record.requestId ?? record.requestID ?? record._request_id;
      if (typeof directRequestId === "string") {
        requestId = boundCompactionDiagnosticField(directRequestId);
      }
      const headers = record.headers;
      if (!requestId && headers && typeof headers === "object") {
        const get = (headers as { get?: unknown }).get;
        if (typeof get === "function") {
          const headerId = get.call(headers, "x-request-id");
          if (typeof headerId === "string") {
            requestId = boundCompactionDiagnosticField(headerId);
          }
        }
      }
    }
    const nestedError = record.error;
    if (nestedError && typeof nestedError === "object" && !seen.has(nestedError)) {
      const nested = nestedError as Record<string, unknown>;
      rejectionReason ??= compactionRejectionReason(nested);
      if (code === null && typeof nested.code === "string") {
        code = boundCompactionDiagnosticField(nested.code);
      }
      if (type === null && typeof nested.type === "string") {
        type = boundCompactionDiagnosticField(nested.type);
      }
      if (param === null && typeof nested.param === "string" && nested.param.length > 0) {
        param = boundCompactionDiagnosticField(nested.param);
      }
      const nestedResponseStatus = nested.response_status ?? nested.responseStatus;
      if (responseStatus === null && typeof nestedResponseStatus === "string") {
        responseStatus = boundCompactionDiagnosticField(nestedResponseStatus);
      }
      const nestedResponseId = nested.response_id ?? nested.responseId ?? nested.id;
      if (responseId === null && typeof nestedResponseId === "string") {
        responseId = boundCompactionDiagnosticField(nestedResponseId);
      }
      const nestedEventType = nested.event_type ?? nested.eventType;
      if (eventType === null && typeof nestedEventType === "string") {
        eventType = boundCompactionDiagnosticField(nestedEventType);
      }
    }
    current = record.cause;
  }
  return {
    errorName,
    httpStatus,
    responseStatus,
    responseId,
    code,
    type,
    param,
    requestId,
    ...(eventType ? { eventType } : {}),
    ...(rejectionReason ? { rejectionReason } : {}),
  };
}

/**
 * Closed provider rejection families the worker reacts to. Anything else is a
 * bounded status/code/param record with no classification.
 */
export type CompactionRejectionReason =
  | "missing_required_reasoning_item"
  | "encrypted_content_rejected";

function compactionRejectionReason(
  record: Record<string, unknown>,
): "missing_required_reasoning_item" | null {
  // Classify the known provider protocol rejection without persisting the
  // message, referenced item ids, or arbitrary provider-owned fields.
  return typeof record.message === "string" &&
    record.message.length <= 1024 &&
    /^Item '[A-Za-z0-9_-]+' of type '[a-z_]+' was provided without its required 'reasoning' item: '[A-Za-z0-9_-]+'\.$/.test(
      record.message,
    )
    ? "missing_required_reasoning_item"
    : null;
}

const COMPACTION_DIAGNOSTIC_FIELD_MAX_BYTES = 256;

const COMPACTION_DIAGNOSTIC_TRUNCATION_MARKER = "…[truncated]";

function boundCompactionDiagnosticField(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= COMPACTION_DIAGNOSTIC_FIELD_MAX_BYTES) return value;
  const markerBytes = Buffer.byteLength(COMPACTION_DIAGNOSTIC_TRUNCATION_MARKER, "utf8");
  let end = COMPACTION_DIAGNOSTIC_FIELD_MAX_BYTES - markerBytes;
  while (end > 0 && isUtf8ContinuationByte(bytes[end]!)) end -= 1;
  return `${bytes.subarray(0, end).toString("utf8")}${COMPACTION_DIAGNOSTIC_TRUNCATION_MARKER}`;
}

function isUtf8ContinuationByte(value: number): boolean {
  return (value & 0xc0) === 0x80;
}

/** Bounded, content-free diagnostics for a semantically empty checkpoint. */
export function compactionResponseDiagnostics(
  response: unknown,
  extractedText = extractResponseOutputText(response).trim(),
): Record<string, unknown> {
  if (!response || typeof response !== "object") {
    return {
      responseShape: typeof response,
      extractedTextLength: extractedText.length,
    };
  }
  const record = response as Record<string, unknown>;
  const output = Array.isArray(record.output) ? record.output : [];
  const outputItems = output.slice(0, 50).map((item) => {
    if (!item || typeof item !== "object") return { type: typeof item };
    const value = item as Record<string, unknown>;
    const content = Array.isArray(value.content) ? value.content : [];
    return {
      type: typeof value.type === "string" ? value.type : null,
      role: typeof value.role === "string" ? value.role : null,
      status: typeof value.status === "string" ? value.status : null,
      contentPartTypes: content
        .slice(0, 50)
        .map((part) =>
          part && typeof part === "object" && typeof (part as { type?: unknown }).type === "string"
            ? (part as { type: string }).type
            : typeof part,
        ),
      contentPartCount: content.length,
    };
  });
  const choices = Array.isArray(record.choices) ? record.choices : [];
  const usage = modelResponseUsageFromResponse(response)?.usage;
  const incomplete =
    record.incomplete_details && typeof record.incomplete_details === "object"
      ? (record.incomplete_details as Record<string, unknown>)
      : null;
  return {
    responseId: typeof record.id === "string" ? record.id : null,
    status: typeof record.status === "string" ? record.status : null,
    outputItemCount: output.length,
    outputItems,
    choiceCount: choices.length,
    finishReasons: choices
      .slice(0, 20)
      .map((choice) =>
        choice && typeof choice === "object"
          ? ((choice as Record<string, unknown>).finish_reason ?? null)
          : null,
      ),
    incompleteReason:
      incomplete && typeof incomplete.reason === "string" ? incomplete.reason : null,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    totalTokens: usage?.totalTokens ?? null,
    extractedTextLength: extractedText.length,
  };
}

/**
 * Pull the assistant text out of a Responses API result, shape-tolerant. Only
 * `role === "assistant"` message items contribute: a provider whose Responses
 * endpoint echoes the user input back as an output `message` item (Fireworks'
 * beta /v1/responses does exactly this — see docs/model-providers.md) would
 * otherwise corrupt the summary with the prompt it was given. The OpenAI/Azure
 * Responses API only emits assistant messages, so this guard is a no-op there.
 */
export function extractResponseOutputText(response: unknown): string {
  if (!response || typeof response !== "object") {
    return "";
  }
  const direct = (response as { output_text?: unknown }).output_text;
  if (typeof direct === "string") {
    return direct;
  }
  const output = (response as { output?: unknown }).output;
  if (!Array.isArray(output)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") {
      continue;
    }
    if ((item as { type?: unknown }).type !== "message") {
      continue;
    }
    // Read assistant messages only; skip any input-echo (role "user"/"system").
    if ((item as { role?: unknown }).role !== "assistant") {
      continue;
    }
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        parts.push((part as { text: string }).text);
      }
    }
  }
  return parts.join("");
}
