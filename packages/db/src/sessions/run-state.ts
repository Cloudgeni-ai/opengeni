import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { measureJsonObjectText } from "../json-object-text-measurement";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";

export const APPROVAL_RUN_STATE_MAX_JSON_BYTES = 3 * 1024 * 1024;

export const APPROVAL_RUN_STATE_MAX_JSON_NODES = 65_536;

export const APPROVAL_RUN_STATE_MAX_JSON_PROPERTIES = 32_768;

export const APPROVAL_PENDING_MAX_JSON_BYTES = 256 * 1024;

export const APPROVAL_PENDING_MAX_ITEMS = 256;

export type ApprovalRunStateMaterializationLimits = {
  maximumJsonBytes: number;
  maximumJsonNodes: number;
  maximumJsonProperties: number;
  maximumPendingApprovalBytes: number;
  maximumPendingApprovalItems: number;
};

export type ApprovalRunStateLimitKind =
  | "json_bytes"
  | "json_nodes"
  | "json_properties"
  | "invalid_json"
  | "pending_approval_bytes"
  | "pending_approval_items";

export class ApprovalRunStateLimitExceededError extends Error {
  readonly code = "approval_run_state_too_large";

  constructor(
    readonly limitKind: ApprovalRunStateLimitKind,
    readonly actual: number,
    readonly maximum: number,
  ) {
    super(approvalRunStateLimitMessage(limitKind, actual, maximum));
    this.name = "ApprovalRunStateLimitExceededError";
  }
}

function approvalRunStateLimitMessage(
  kind: ApprovalRunStateLimitKind,
  actual: number,
  maximum: number,
): string {
  if (kind === "invalid_json") return "Approval run state is not a valid serialized JSON object.";
  const label =
    kind === "json_bytes"
      ? "UTF-8 JSON bytes"
      : kind === "json_nodes"
        ? "decoded JSON nodes"
        : kind === "json_properties"
          ? "decoded JSON object properties"
          : kind === "pending_approval_bytes"
            ? "pending-approval JSON bytes"
            : "pending approval items";
  return `Approval run state has ${actual} ${label}; the materialization limit is ${maximum}.`;
}

const DEFAULT_APPROVAL_RUN_STATE_LIMITS: ApprovalRunStateMaterializationLimits = {
  maximumJsonBytes: APPROVAL_RUN_STATE_MAX_JSON_BYTES,
  maximumJsonNodes: APPROVAL_RUN_STATE_MAX_JSON_NODES,
  maximumJsonProperties: APPROVAL_RUN_STATE_MAX_JSON_PROPERTIES,
  maximumPendingApprovalBytes: APPROVAL_PENDING_MAX_JSON_BYTES,
  maximumPendingApprovalItems: APPROVAL_PENDING_MAX_ITEMS,
};

type ApprovalRunStateMeasurement = {
  actualBytes: number;
  validJsonObject: boolean;
  actualNodes: number;
  actualProperties: number;
  pendingApprovalBytes: number;
  pendingApprovalItems: number;
};

function approvalRunStateMeasurementViolation(
  measured: ApprovalRunStateMeasurement,
  limits: ApprovalRunStateMaterializationLimits,
): ApprovalRunStateLimitExceededError | null {
  if (measured.actualBytes > limits.maximumJsonBytes) {
    return new ApprovalRunStateLimitExceededError(
      "json_bytes",
      measured.actualBytes,
      limits.maximumJsonBytes,
    );
  }
  if (!measured.validJsonObject) {
    return new ApprovalRunStateLimitExceededError("invalid_json", 1, 0);
  }
  if (measured.actualNodes > limits.maximumJsonNodes) {
    return new ApprovalRunStateLimitExceededError(
      "json_nodes",
      measured.actualNodes,
      limits.maximumJsonNodes,
    );
  }
  if (measured.actualProperties > limits.maximumJsonProperties) {
    return new ApprovalRunStateLimitExceededError(
      "json_properties",
      measured.actualProperties,
      limits.maximumJsonProperties,
    );
  }
  if (measured.pendingApprovalBytes > limits.maximumPendingApprovalBytes) {
    return new ApprovalRunStateLimitExceededError(
      "pending_approval_bytes",
      measured.pendingApprovalBytes,
      limits.maximumPendingApprovalBytes,
    );
  }
  if (measured.pendingApprovalItems > limits.maximumPendingApprovalItems) {
    return new ApprovalRunStateLimitExceededError(
      "pending_approval_items",
      measured.pendingApprovalItems,
      limits.maximumPendingApprovalItems,
    );
  }
  return null;
}

/**
 * Validate and count RunState text in-process (linear, no decoding). Counts are
 * reported as at most limit + 1, the bounded measurement callers already see.
 */
function boundedApprovalRunStateTextMeasurement(
  serializedRunState: string,
  actualBytes: number,
  limits: ApprovalRunStateMaterializationLimits,
): Pick<
  ApprovalRunStateMeasurement,
  "actualBytes" | "validJsonObject" | "actualNodes" | "actualProperties"
> {
  const measured = measureJsonObjectText(serializedRunState);
  return {
    actualBytes,
    validJsonObject: measured.validJsonObject,
    actualNodes: Math.min(measured.nodes, limits.maximumJsonNodes + 1),
    actualProperties: Math.min(measured.properties, limits.maximumJsonProperties + 1),
  };
}

export async function saveRunState(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    serializedRunState: string;
    pendingApprovals: unknown[];
  },
): Promise<boolean> {
  // Measured before the transaction; a stale attempt still reports stale first.
  const violation = approvalRunStateSaveViolation(input.serializedRunState, input.pendingApprovals);
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      return await scopedDb.transaction(async (tx) => {
        const allowed = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!allowed.allowed) return false;
        if (violation) throw violation;
        const [{ maxVersion } = { maxVersion: 0 }] = await tx
          .select({
            maxVersion: sql<number>`coalesce(max(${schema.agentRunStates.stateVersion}), 0)`,
          })
          .from(schema.agentRunStates)
          .where(
            and(
              eq(schema.agentRunStates.workspaceId, input.workspaceId),
              eq(schema.agentRunStates.sessionId, input.sessionId),
            ),
          );
        await tx.insert(schema.agentRunStates).values(
          withLosslessContentWriteVersion(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: input.turnId,
                stateVersion: Number(maxVersion) + 1,
                serializedRunState: input.serializedRunState,
                pendingApprovals: input.pendingApprovals,
              },
              "serializedRunState",
              "serializedRunStateCodecVersion",
            ),
            "pendingApprovals",
            "pendingApprovalsCodecVersion",
          ),
        );
        return true;
      });
    },
  );
}

/**
 * Check a RunState against its materialization envelope before any database
 * work. The measurement is linear in the text (see measureJsonObjectText), so
 * callers run it before opening their transaction and throw the returned error
 * at the point where they would otherwise insert the row.
 */
export function approvalRunStateSaveViolation(
  serializedRunState: string,
  pendingApprovals: unknown[],
): ApprovalRunStateLimitExceededError | null {
  const limits = DEFAULT_APPROVAL_RUN_STATE_LIMITS;
  const actualBytes = Buffer.byteLength(serializedRunState, "utf8");
  if (actualBytes > limits.maximumJsonBytes) {
    return new ApprovalRunStateLimitExceededError(
      "json_bytes",
      actualBytes,
      limits.maximumJsonBytes,
    );
  }
  if (pendingApprovals.length > limits.maximumPendingApprovalItems) {
    return new ApprovalRunStateLimitExceededError(
      "pending_approval_items",
      pendingApprovals.length,
      limits.maximumPendingApprovalItems,
    );
  }
  const pendingApprovalJson = JSON.stringify(pendingApprovals);
  const pendingApprovalBytes = Buffer.byteLength(pendingApprovalJson, "utf8");
  if (pendingApprovalBytes > limits.maximumPendingApprovalBytes) {
    return new ApprovalRunStateLimitExceededError(
      "pending_approval_bytes",
      pendingApprovalBytes,
      limits.maximumPendingApprovalBytes,
    );
  }
  return approvalRunStateMeasurementViolation(
    {
      ...boundedApprovalRunStateTextMeasurement(serializedRunState, actualBytes, limits),
      pendingApprovalBytes,
      pendingApprovalItems: pendingApprovals.length,
    },
    limits,
  );
}
