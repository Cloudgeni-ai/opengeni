import {
  CLAUDE_REFUSAL_MESSAGE,
  readProviderRefusal,
  type ProviderRefusal,
} from "@opengeni/contracts/provider-refusal";
import { type ClaudeNativeModelProfile, claudeNativeModelProfile } from "@opengeni/config";
import type { Json } from "./values";

export class AnthropicProtocolError extends Error {
  readonly code: string = "anthropic_protocol_error";
  /** What the response held (stop reason, block types), never its content. */
  readonly detail: string | undefined;
  readonly requestId: string | undefined;
  constructor(message: string, diagnostic: { detail?: string; requestId?: string } = {}) {
    super(message);
    this.detail = diagnostic.detail;
    this.requestId = diagnostic.requestId;
  }
}

/**
 * Claude stopped with `schema_enforcement_failed`: a structured output (or a
 * strict tool call) never matched its schema. The request was valid and the
 * answer is a 200, but its content may be missing or cut short, so none of it
 * is used: no text, no tool call, no history.
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches
 */
export class AnthropicSchemaEnforcementError extends AnthropicProtocolError {
  override readonly code = "anthropic_schema_enforcement_failed";
  constructor(diagnostic: { detail?: string; requestId?: string } = {}) {
    super("Claude could not produce output that matches the requested schema", diagnostic);
  }
}

/**
 * Claude stopped with `model_context_window_exceeded`: the input fit, but the
 * answer reached the end of the context window. It is cut short like any
 * unfinished response; a smaller context lets it finish.
 */
export class AnthropicContextWindowError extends AnthropicProtocolError {
  override readonly code = "context_length_exceeded";
  constructor(diagnostic: { detail?: string; requestId?: string } = {}) {
    super("Claude reached the end of its context window before finishing", diagnostic);
  }
}

/** A completed response's shape for a failure detail: its stop reason and block types. */
export function anthropicResponseShape(message: Json): string {
  const blocks = Array.isArray(message.content)
    ? (message.content as Json[]).map((block) => String(block?.type))
    : [];
  return `stop_reason ${String(message.stop_reason)}; blocks ${blocks.join(", ") || "none"}`;
}

/**
 * The shape of a streamed response that ended before it was whole, for a
 * failure detail: its stop reason, whether the final message_delta came, and
 * each block's type and state. Never a tool name, input or text.
 */
export function anthropicStreamShape(
  message: Json,
  blocks: Iterable<{ block: Json; stopped: boolean }>,
  finalDelta: boolean,
): string {
  const states = [...blocks].map(
    ({ block, stopped }) => `${String(block.type)} ${stopped ? "closed" : "open"}`,
  );
  return `stop_reason ${String(message.stop_reason ?? "none")}; final message_delta ${
    finalDelta ? "yes" : "no"
  }; blocks ${states.join(", ") || "none"}`;
}

/**
 * Whether this model may write progress updates between tool calls as their
 * own `thinking` blocks (Claude Opus 5.5, Sonnet 5.5).
 *
 * Every Claude request asks for `display: "summarized"`, so each thinking
 * block, reasoning or progress update alike, comes back as Anthropic's
 * readable summary and is shown as a thought. That text is not the words the
 * model wrote (those stay inside the signed block) and it can claim things the
 * model never said. It is therefore reasoning: never the agent's message or
 * reply, and it never counts as a visible reply. A progress update is told
 * apart from reasoning by its signature (`anthropicThinkingIsProgressUpdate`)
 * and marked, so the wait_for_input guard asks for the verbatim `reply`
 * argument. Its signed block is replayed unchanged in place like any other
 * thinking block.
 */
export function anthropicWritesProgressUpdates(
  model: string,
  profile: ClaudeNativeModelProfile | undefined = claudeNativeModelProfile(model),
): boolean {
  return profile?.progressUpdates === true;
}

const PROGRESS_UPDATE_SIGNATURE_MARKER = "narration";

/**
 * Whether a thinking block is a progress update (a note the model wrote for
 * the person) rather than reasoning. Anthropic documents no field for this
 * under `display: "summarized"`, but a progress update's signature carries
 * the marker "narration" and a reasoning block's never does; Claude Code
 * relies on the same marker. Checked against every thinking block of a
 * long-running production chat: all 176 blocks that `display: "updates"`
 * returned with text (the progress updates) carry it, and none of the 3,460
 * empty (reasoning) blocks do. A signature that cannot be read counts as
 * reasoning.
 */
export function anthropicThinkingIsProgressUpdate(signature: string): boolean {
  if (!signature) return false;
  return Buffer.from(signature, "base64").includes(PROGRESS_UPDATE_SIGNATURE_MARKER);
}

/**
 * The response stream broke before its terminal event: it went silent past
 * the idle timeout, the connection ended without `message_stop`, or
 * `message_stop` came before the response was whole. This is a dropped
 * response, not a provider answer, so a caller may retry it.
 */
export class AnthropicStreamInterruptedError extends Error {
  readonly code = "anthropic_stream_interrupted";
  /** Set when the stream went silent: how long it waited for data. */
  readonly idleTimeoutMs: number | undefined;
  /** What the response held (stop reason, block types and state), never its content. */
  readonly detail: string | undefined;
  readonly requestId: string | undefined;
  constructor(
    message: string,
    diagnostic: { idleTimeoutMs?: number; detail?: string; requestId?: string } = {},
  ) {
    super(message);
    this.idleTimeoutMs = diagnostic.idleTimeoutMs;
    this.detail = diagnostic.detail;
    this.requestId = diagnostic.requestId;
  }
}

/** Whether Claude's own error text says the request exceeds the model's context window. */
export function isClaudeContextOverflow(detail: unknown): boolean {
  return (
    typeof detail === "string" &&
    /prompt is too long|context_length_exceeded|exceeds.*context window/i.test(detail)
  );
}

/**
 * Amazon Bedrock refuses a model the AWS account has no access to (or that
 * the deployment's AWS identity may not invoke) with HTTP 403. AWS
 * credentials it does not accept come back as 401, or as a 403 whose error is
 * an authentication error (expired token, unrecognized client, bad
 * signature).
 */
const BEDROCK_PERMISSION_DENIED =
  "Amazon Bedrock denied this request (HTTP 403). Check that the AWS account has access to this model in Amazon Bedrock and that the deployment's AWS identity may invoke it.";

export const BEDROCK_UNAUTHENTICATED =
  "Amazon Bedrock rejected the deployment's AWS credentials. Renew or replace the credentials the API and worker run with.";

/** Closed provider rejections carry authored copy, never arbitrary response text. */
export class AnthropicProviderRejection extends Error {
  readonly name = "AnthropicProviderRejection";
  /** Claude's own category and explanation for a refusal, when it gave any. */
  declare readonly refusal: ProviderRefusal | null;
  constructor(
    readonly code:
      | "anthropic_model_access_suspended"
      | "anthropic_permission_denied"
      | "content_policy_violation",
    readonly status: number,
    readonly request_id?: string,
    readonly suspendedUntil?: string,
    readonly headers: Record<string, string> = {},
    /** A subscription HTTP permission error, before any stream, with no recognized narrower scope. */
    readonly subscriptionHttpPermissionRefusal = false,
    /**
     * Amazon Bedrock answered: there is no connected Claude account to check.
     * `credentials` when it refused the AWS credentials rather than the model.
     */
    bedrock: false | "denied" | "credentials" = false,
    refusal: ProviderRefusal | null = null,
  ) {
    super(
      bedrock && code === "anthropic_permission_denied"
        ? bedrock === "credentials"
          ? BEDROCK_UNAUTHENTICATED
          : BEDROCK_PERMISSION_DENIED
        : code === "anthropic_model_access_suspended"
          ? suspendedUntil
            ? `Claude suspended access to this model for the connected account until ${suspendedUntil.replace("T", " ").replace(/(?:\.000)?Z$/, " UTC")}. Try again after that time.`
            : "Claude suspended access to this model for the connected account. Signing in again will not lift this restriction."
          : code === "content_policy_violation"
            ? CLAUDE_REFUSAL_MESSAGE
            : "Claude denied this request (HTTP 403). Check the connected account's permissions.",
    );
    // Claude's words about the request: kept off generic error serialization.
    Object.defineProperty(this, "refusal", { value: refusal, enumerable: false });
  }
}

/** The rejection for a response Claude ended with `stop_reason: "refusal"`. */
export function claudeRefusal(message: Json, requestId?: string): AnthropicProviderRejection {
  return new AnthropicProviderRejection(
    "content_policy_violation",
    200,
    requestId,
    undefined,
    {},
    false,
    false,
    readProviderRefusal(message.stop_details),
  );
}

function suspensionDeadline(error: Json): string | undefined {
  if (typeof error.message !== "string") return undefined;
  const raw =
    /^model: "[A-Za-z0-9._:/-]{1,128}" is suspended for this organization until (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)$/.exec(
      error.message,
    )?.[1];
  if (!raw) return undefined;
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) return undefined;
  const normalized = date.toISOString();
  return normalized.replace(/\.000Z$/, "Z") === raw.replace(/\.000Z$/, "Z")
    ? normalized
    : undefined;
}

export function providerRejection(
  status: number,
  detail: unknown,
  responseHeaders: Headers,
  subscriptionHttpResponse = false,
  bedrock = false,
): AnthropicProviderRejection | undefined {
  if (status !== 403) return undefined;
  const requestId = responseHeaders.get("request-id") ?? undefined;
  const headers = responseHeaders.has("retry-after")
    ? { "retry-after": responseHeaders.get("retry-after")! }
    : {};
  const error =
    detail && typeof detail === "object" && !Array.isArray(detail) ? (detail as Json) : {};
  if (error.type === "permission_error" && error.details?.error_code === "model_access_suspended")
    return new AnthropicProviderRejection(
      "anthropic_model_access_suspended",
      status,
      requestId,
      suspensionDeadline(error),
      headers,
    );
  return new AnthropicProviderRejection(
    "anthropic_permission_denied",
    status,
    requestId,
    undefined,
    headers,
    subscriptionHttpResponse && error.type === "permission_error",
    bedrock ? (error.type === "authentication_error" ? "credentials" : "denied") : false,
  );
}

/** Error text is diagnostic only: never delay a known HTTP failure indefinitely. */
export async function readErrorDetail(
  body: Response["body"],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let detail = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  // One budget for the entire diagnostic drain, including slow trickles. This
  // does not limit successful model requests, streams, or agent execution.
  const deadline = new Promise<undefined>((resolve, reject) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    if (signal) {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
  try {
    let bytes = 0;
    while (bytes < 65536) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (!chunk || chunk.done) break;
      detail += decoder.decode(chunk.value.subarray(0, 65536 - bytes), { stream: true });
      bytes += chunk.value.byteLength;
    }
  } catch {
    // A truncated/erroring diagnostic body must not hide status/Retry-After.
    signal?.throwIfAborted();
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    // Cancel immediately, but do not await untrusted transport cleanup: its
    // promise can itself stall after the diagnostic deadline or caller abort.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  signal?.throwIfAborted();
  return detail;
}
