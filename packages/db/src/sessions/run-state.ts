import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { measureJsonObjectText } from "../json-object-text-measurement";
import {
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "../lossless-json";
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

function approvalRunStateLimits(
  overrides: Partial<ApprovalRunStateMaterializationLimits>,
): ApprovalRunStateMaterializationLimits {
  const limits = { ...DEFAULT_APPROVAL_RUN_STATE_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  return limits;
}

function safeEnvelopeInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} is not a non-negative safe integer: ${String(value)}`);
  }
  return parsed;
}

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

function assertApprovalRunStateMeasurement(
  measured: ApprovalRunStateMeasurement,
  limits: ApprovalRunStateMaterializationLimits,
): void {
  const violation = approvalRunStateMeasurementViolation(measured, limits);
  if (violation) throw violation;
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

function approvalRunStateNullableDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Approval run state has a malformed provider artifact invalidation timestamp");
  }
  return parsed;
}

/**
 * Read the one approval/human-input RunState through a bounded envelope: the
 * database withholds text over the byte bound, and the JSON shape of the rest
 * is measured in one linear pass before anything decodes it.
 * Ordinary turns never call this path; they use canonical history items only.
 */
export async function getLatestRunState(
  db: Database,
  workspaceId: string,
  sessionId: string,
  limitOverrides: Partial<ApprovalRunStateMaterializationLimits> = {},
): Promise<{
  id: string;
  turnId: string | null;
  serializedRunState: string;
  pendingApprovals: unknown[];
  providerArtifactInvalidatedAt: Date | null;
} | null> {
  const limits = approvalRunStateLimits(limitOverrides);
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{
      id: string;
      turn_id: string | null;
      serialized_run_state: string | null;
      serialized_run_state_codec_version: number | null;
      pending_approvals: unknown[] | null;
      pending_approvals_codec_version: number | null;
      provider_artifact_invalidated_at: Date | string | null;
      actual_bytes: string;
      pending_approval_bytes: string;
      pending_approval_items: string;
    }>(
      scopedDb,
      sql`
        with latest as materialized (
          select id, turn_id, serialized_run_state, serialized_run_state_codec_version,
                 pending_approvals, pending_approvals_codec_version,
                 provider_artifact_invalidated_at, state_version, created_at
          from agent_run_states
          where workspace_id = ${workspaceId}
            and session_id = ${sessionId}
          order by created_at desc, state_version desc
          limit 1
        ), measured as materialized (
          select latest.*,
                 octet_length(serialized_run_state)::bigint as actual_bytes,
                 octet_length(pending_approvals::text)::bigint as pending_approval_bytes,
                 case when jsonb_typeof(pending_approvals) = 'array'
                   then jsonb_array_length(pending_approvals)::bigint
                   else ${limits.maximumPendingApprovalItems + 1}::bigint
                 end as pending_approval_items
          from latest
        )
        select id,
               turn_id,
               case
                 when actual_bytes <= ${limits.maximumJsonBytes}
                 then serialized_run_state
                 else null
               end as serialized_run_state,
               case
                 when pending_approval_bytes <= ${limits.maximumPendingApprovalBytes}
                   and pending_approval_items <= ${limits.maximumPendingApprovalItems}
                 then pending_approvals
                 else null
               end as pending_approvals,
               serialized_run_state_codec_version,
               pending_approvals_codec_version,
               provider_artifact_invalidated_at,
               actual_bytes::text as actual_bytes,
               pending_approval_bytes::text as pending_approval_bytes,
               pending_approval_items::text as pending_approval_items
        from measured
      `,
    );
    if (!row) return null;
    // Only text within the byte bound leaves the database. Its JSON shape is
    // measured here in one linear pass, before anything decodes it.
    const actualBytes = safeEnvelopeInteger(row.actual_bytes, "approval run-state bytes");
    assertApprovalRunStateMeasurement(
      {
        ...(row.serialized_run_state === null
          ? { actualBytes, validJsonObject: false, actualNodes: 0, actualProperties: 0 }
          : boundedApprovalRunStateTextMeasurement(row.serialized_run_state, actualBytes, limits)),
        pendingApprovalBytes: safeEnvelopeInteger(
          row.pending_approval_bytes,
          "pending-approval JSON bytes",
        ),
        pendingApprovalItems: safeEnvelopeInteger(
          row.pending_approval_items,
          "pending approval items",
        ),
      },
      limits,
    );
    if (row.serialized_run_state === null || row.pending_approvals === null) {
      throw new Error("Approval run-state envelope passed without materialized bounded values");
    }
    return {
      id: row.id,
      turnId: row.turn_id ?? null,
      serializedRunState: fromPostgresLosslessText(
        row.serialized_run_state,
        row.serialized_run_state_codec_version,
      ),
      pendingApprovals: fromPostgresLosslessJson(
        row.pending_approvals,
        row.pending_approvals_codec_version,
      ),
      providerArtifactInvalidatedAt: approvalRunStateNullableDate(
        row.provider_artifact_invalidated_at,
      ),
    };
  });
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
