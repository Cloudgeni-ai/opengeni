import type {
  AccessGrant,
  ModelDecisionRequest,
  ModelDecisionResponse,
  ModelEmbeddingRequest,
} from "@opengeni/contracts";
import type { SingleModelCallRequest, SingleModelCallResult } from "@opengeni/runtime";

/**
 * Stateless single model calls: one request to one workspace model with no
 * tools, no agent loop and no session. The public chat completions endpoint
 * is the transport; agentic work uses sessions. The host-owned service picks
 * the model, credential and subscription account exactly as a turn would,
 * admits the call against the same funding rules and settles actual usage.
 */

export type ModelCallCaller = {
  grant: AccessGrant;
  accountId: string;
  workspaceId: string;
  /** The authenticated subject whose model and subscription authority apply. */
  subjectId: string;
};

export type ModelCallInput = ModelCallCaller & {
  /** Product model id or alias; null selects the workspace default model. */
  model: string | null;
  /** Reporting only. Never included in the provider request. */
  tenantLabel?: string;
  request: Omit<SingleModelCallRequest, "signal">;
  /** Server-generated identity; the settlement idempotency key derives from it. */
  requestId: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void | Promise<void>;
};

export type ModelCallOutput = {
  /** Canonical product model id that served the call. */
  model: string;
  result: SingleModelCallResult;
  /**
   * The Opengeni credits this call charged, in USD micros, settled before the
   * call returns: 0 for subscription and customer-key calls apart from the
   * bring-your-own-key platform fee. Null when the amount is unknown (no usage
   * report, or settlement failed).
   */
  creditsChargedMicros?: number | null | undefined;
};

export type ModelCallModel = {
  id: string;
  label: string;
  providerLabel: string;
  /** What a call may send this model: `image` admits image parts. */
  inputModalities: Array<"text" | "image" | "audio">;
  /** Whether `json_schema` output is accepted. */
  structuredOutput: boolean;
};

export type EmbeddingCallInput = ModelCallCaller & {
  request: ModelEmbeddingRequest;
  /** Server-generated identity; the settlement idempotency key derives from it. */
  requestId: string;
  signal?: AbortSignal;
};

export type EmbeddingCallOutput = {
  /** Canonical product model id that served the call. */
  model: string;
  /** The provider's response body, byte for byte as it sent it. */
  body: Uint8Array<ArrayBuffer>;
};

export interface ModelCallService {
  /** Models the caller may use for a single call, in catalog order. */
  listModels(caller: ModelCallCaller): Promise<ModelCallModel[]>;
  call(input: ModelCallInput): Promise<ModelCallOutput>;
  /**
   * One embeddings request to an organization OpenAI or Azure OpenAI
   * embedding model, admitted and settled like {@link call}.
   */
  embed(input: EmbeddingCallInput): Promise<EmbeddingCallOutput>;
}

export type DecisionCallInput = ModelCallCaller & {
  requestId: string;
  signal?: AbortSignal;
  request: ModelDecisionRequest;
};
export interface DecisionCallService {
  decide(input: DecisionCallInput): Promise<ModelDecisionResponse>;
  /** Drain off-path usage before the host closes its database. */
  flushUsage(): Promise<void>;
}

export type ModelCallErrorType =
  | "invalid_request_error"
  | "not_found_error"
  | "insufficient_quota"
  | "rate_limit_error"
  | "api_error"
  | "service_unavailable";

/**
 * A refusal or failure with a public status and an OpenAI-style error type.
 * Messages are safe to return to the caller.
 */
export class ModelCallError extends Error {
  readonly status: number;
  readonly type: ModelCallErrorType;
  readonly code: string | null;
  readonly param: string | null;
  /** Response headers to pass on, such as a provider's `retry-after`. */
  readonly headers: Readonly<Record<string, string>>;
  constructor(input: {
    status: number;
    type: ModelCallErrorType;
    message: string;
    code?: string | null;
    param?: string | null;
    headers?: Record<string, string>;
  }) {
    super(input.message);
    this.name = "ModelCallError";
    this.status = input.status;
    this.type = input.type;
    this.code = input.code ?? null;
    this.param = input.param ?? null;
    this.headers = input.headers ?? {};
  }
}
