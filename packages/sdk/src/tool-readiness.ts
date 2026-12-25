import type {
  ToolGatewayIdentity,
  ToolGatewayResult,
  ToolGatewaySiteReadinessResponse,
} from "./types";
import type { OpenGeniToolTransport, OpenGeniWorkspaceTools } from "./tools";

export class OpenGeniToolCallError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly outcomeUnknown: boolean;

  constructor(readonly result: ToolGatewayResult) {
    const structured = result.structuredContent as
      | {
          error?: {
            code?: unknown;
            message?: unknown;
            retryable?: unknown;
            outcomeUnknown?: unknown;
          };
        }
      | undefined;
    super(
      typeof structured?.error?.message === "string"
        ? structured.error.message
        : "Tool call failed",
    );
    this.name = "OpenGeniToolCallError";
    this.code = typeof structured?.error?.code === "string" ? structured.error.code : "tool_error";
    this.retryable = structured?.error?.retryable === true;
    this.outcomeUnknown = structured?.error?.outcomeUnknown === true;
  }
}

/**
 * The person has to approve again: a catalog refresh invalidated the
 * single-use approval capability for this call, or (`reason`
 * `"account_changed"`) a different account was connected after the call was
 * shown, and nothing was approved.
 */
export class OpenGeniToolReapprovalRequiredError extends Error {
  readonly code = "tool_reapproval_required" as const;
  readonly retryable = false;

  constructor(
    readonly operationId: string,
    readonly previousCatalogDigest: string,
    readonly catalogDigest: string,
    readonly identity: ToolGatewayIdentity,
    readonly reason: "catalog_changed" | "account_changed" = "catalog_changed",
  ) {
    super(
      reason === "account_changed"
        ? "The account connected to this tool changed after it was shown, so nothing was approved. Show the tool with its current account and ask for approval again."
        : "The workspace tool catalog changed after approval. Request a new approval for the refreshed tool identity and retry with the same operation ID.",
    );
    this.name = "OpenGeniToolReapprovalRequiredError";
  }
}

/** `$readiness` over one workspace's tool routes. */
export function toolReadiness(
  transport: OpenGeniToolTransport,
  base: string,
): OpenGeniWorkspaceTools["$readiness"] {
  return async (targets, options = {}) =>
    await transport.requestJson<ToolGatewaySiteReadinessResponse>(
      "POST",
      `${base}/readiness`,
      {
        targets: [...targets],
        ...(options.siteArtifactId ? { siteArtifactId: options.siteArtifactId } : {}),
        ...(options.siteVersionId ? { siteVersionId: options.siteVersionId } : {}),
      },
      {},
      options.signal ? { signal: options.signal } : {},
    );
}
