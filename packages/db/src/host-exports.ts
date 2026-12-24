import {
  type HostEventExport,
  HostEventExport as HostEventExportContract,
  type HostEventExportBatch,
  HostEventExportBatch as HostEventExportBatchContract,
  HostExportConsumerId,
  type HostLifecycleFactExport,
  HostLifecycleFactExport as HostLifecycleFactExportContract,
  type HostLifecycleFactExportBatch,
  HostLifecycleFactExportBatch as HostLifecycleFactExportBatchContract,
  type HostUsageExport,
  HostUsageExport as HostUsageExportContract,
  type HostUsageExportBatch,
  HostUsageExportBatch as HostUsageExportBatchContract,
  OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows } from "./database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  toPostgresLosslessText,
} from "./lossless-json";

// ---------------------------------------------------------------------------
// Durable host export
// ---------------------------------------------------------------------------

export type HostExportKind = "session_event" | "usage_event" | "lifecycle_fact";

/**
 * A leased row did not satisfy this consumer build's export contract. Only
 * bounded schema diagnostics are retained here; the source payload is never
 * copied into the error. The lease can therefore be failed visibly, or an
 * operator can re-claim it with a known token and explicitly dead-letter the
 * reported head cursor.
 */
export class HostExportPayloadError extends Error {
  override readonly name = "HostExportPayloadError";

  constructor(
    readonly kind: HostExportKind,
    readonly consumerId: string,
    readonly leaseToken: string,
    readonly cursor: string,
    readonly schemaIssues: string[],
  ) {
    super(
      `Host export ${kind} cursor ${cursor} failed schema validation: ${schemaIssues.join("; ")}`,
    );
  }
}

export type HostExportConsumerStatus = {
  exportKind: HostExportKind;
  consumerId: string;
  checkpoint: string;
  enabled: boolean;
  consecutiveFailures: number;
  nextAttemptAt: string;
  lastError: string | null;
  lastErrorAt: string | null;
  blockedAt: string | null;
  leaseExpiresAt: string | null;
  maxCursor: string;
  pendingCount: string;
  unassignedCount: string;
  prunedThrough: string;
};

type HostExportRow = {
  consumer_id: string;
  export_kind: HostExportKind;
  checkpoint: string | number | bigint;
  lease_token: string;
  lease_through: string | number | bigint;
  export_cursor: string | number | bigint;
  source_id: string;
  // Null only for lifecycle facts (person-level, or organization-level facts).
  account_id: string | null;
  workspace_id: string | null;
  session_id: string | null;
  root_session_id: string | null;
  turn_id: string | null;
  turn_generation: number | null;
  turn_attempt_id: string | null;
  session_sequence: number | null;
  client_event_id: string | null;
  turn_association: string | null;
  duplicate_of_event_id: string | null;
  duplicate_reason: string | null;
  event_type: string;
  idempotency_key: string;
  initiator: unknown;
  initiator_context: unknown;
  origin: string | null;
  surface: string | null;
  model_provider: string | null;
  tool_family: string | null;
  payload: unknown;
  payload_codec_version: number | null;
  occurred_at: Date | string;
  source_recorded_at: Date | string;
};

type HostExportClaimRow = Omit<
  HostExportRow,
  "root_session_id" | "payload_codec_version" | "surface" | "model_provider" | "tool_family"
>;

type HostExportClaimSidecarRow = {
  export_cursor: string | number | bigint;
  root_session_id: string | null;
  payload_codec_version: number | null;
};

type HostExportClaimAnalyticsSidecarRow = {
  export_cursor: string | number | bigint;
  surface: string | null;
  model_provider: string | null;
  tool_family: string | null;
};

function hostExportCursor(value: string | number | bigint): string {
  return BigInt(value).toString();
}

function hostExportTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function validateHostExportKind(kind: HostExportKind): void {
  if (kind !== "session_event" && kind !== "usage_event" && kind !== "lifecycle_fact") {
    throw new Error(`Unknown host export kind: ${kind}`);
  }
}

function validateHostExportIdentity(kind: HostExportKind, consumerId: string): void {
  validateHostExportKind(kind);
  HostExportConsumerId.parse(consumerId);
}

/**
 * Enable a named consumer. This call deliberately requires a database handle
 * authenticated as the separately provisioned host-export role; the ordinary
 * tenant-scoped app role cannot execute this cross-workspace API.
 */
export async function registerHostExportConsumer(
  db: Database,
  input: { kind: HostExportKind; consumerId: string },
): Promise<void> {
  validateHostExportIdentity(input.kind, input.consumerId);
  await db.execute(sql`
    select opengeni_host_export.register_host_export_consumer(
      ${input.kind}, ${input.consumerId}
    )
  `);
}

export async function disableHostExportConsumer(
  db: Database,
  input: { kind: HostExportKind; consumerId: string },
): Promise<void> {
  validateHostExportIdentity(input.kind, input.consumerId);
  await db.execute(sql`
    select opengeni_host_export.disable_host_export_consumer(
      ${input.kind}, ${input.consumerId}
    )
  `);
}

/**
 * Permanently remove a quiesced consumer and release its retention floor.
 * Unlike disable, re-registering this name later starts at the retained floor.
 */
export async function retireHostExportConsumer(
  db: Database,
  input: { kind: HostExportKind; consumerId: string },
): Promise<void> {
  validateHostExportIdentity(input.kind, input.consumerId);
  await db.execute(sql`
    select opengeni_host_export.retire_host_export_consumer(
      ${input.kind}, ${input.consumerId}
    )
  `);
}

export async function claimHostExportBatch(
  db: Database,
  input: {
    kind: "session_event";
    consumerId: string;
    leaseToken: string;
    leaseHolderId: string;
    leaseSeconds?: number;
    limit?: number;
    maxBytes?: number;
  },
): Promise<HostEventExportBatch | null>;

export async function claimHostExportBatch(
  db: Database,
  input: {
    kind: "usage_event";
    consumerId: string;
    leaseToken: string;
    leaseHolderId: string;
    leaseSeconds?: number;
    limit?: number;
    maxBytes?: number;
  },
): Promise<HostUsageExportBatch | null>;

export async function claimHostExportBatch(
  db: Database,
  input: {
    kind: "lifecycle_fact";
    consumerId: string;
    leaseToken: string;
    leaseHolderId: string;
    leaseSeconds?: number;
    limit?: number;
    maxBytes?: number;
  },
): Promise<HostLifecycleFactExportBatch | null>;

export async function claimHostExportBatch(
  db: Database,
  input: {
    kind: HostExportKind;
    consumerId: string;
    leaseToken: string;
    leaseHolderId: string;
    leaseSeconds?: number;
    limit?: number;
    maxBytes?: number;
  },
): Promise<HostEventExportBatch | HostUsageExportBatch | HostLifecycleFactExportBatch | null>;

export async function claimHostExportBatch(
  db: Database,
  input: {
    kind: HostExportKind;
    consumerId: string;
    leaseToken: string;
    leaseHolderId: string;
    leaseSeconds?: number;
    limit?: number;
    maxBytes?: number;
  },
): Promise<HostEventExportBatch | HostUsageExportBatch | HostLifecycleFactExportBatch | null> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const rows = await db.transaction(async (tx) => {
    const transaction = tx as unknown as Database;
    const claimedRows = await rawRows<HostExportClaimRow>(
      transaction,
      sql`
        select * from opengeni_host_export.claim_host_export_batch(
          ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid,
          ${input.leaseHolderId}, ${input.leaseSeconds ?? 60},
          ${input.limit ?? 100}, ${input.maxBytes ?? 1_048_576}
        )
      `,
    );
    if (claimedRows.length === 0) return null;
    const claimedFirst = claimedRows[0]!;
    if (
      claimedRows.some(
        (row) =>
          row.consumer_id !== claimedFirst.consumer_id ||
          row.export_kind !== claimedFirst.export_kind ||
          row.lease_token !== claimedFirst.lease_token ||
          hostExportCursor(row.checkpoint) !== hostExportCursor(claimedFirst.checkpoint) ||
          hostExportCursor(row.lease_through) !== hostExportCursor(claimedFirst.lease_through),
      )
    ) {
      throw new Error("Host export claim returned inconsistent batch metadata");
    }

    const sidecars = await rawRows<HostExportClaimSidecarRow>(
      transaction,
      sql`
        select * from opengeni_host_export.host_export_claim_sidecars(
          ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid
        )
      `,
    );
    const sidecarByExportCursor = new Map(
      sidecars.map((row) => [hostExportCursor(row.export_cursor), row]),
    );
    const analyticsSidecars = await rawRows<HostExportClaimAnalyticsSidecarRow>(
      transaction,
      sql`
        select * from opengeni_host_export.host_export_claim_analytics_sidecars(
          ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid
        )
      `,
    );
    const analyticsByExportCursor = new Map(
      analyticsSidecars.map((row) => [hostExportCursor(row.export_cursor), row]),
    );
    const materializedRows = claimedRows.map((row): HostExportRow => {
      const cursor = hostExportCursor(row.export_cursor);
      const sidecar = sidecarByExportCursor.get(cursor);
      if (!sidecar) {
        throw new Error(`Host export sidecar lookup omitted leased cursor ${cursor}`);
      }
      const analytics = analyticsByExportCursor.get(cursor);
      if (!analytics) {
        throw new Error(`Host export analytics sidecar lookup omitted leased cursor ${cursor}`);
      }
      return {
        ...row,
        root_session_id: sidecar.root_session_id,
        payload_codec_version: sidecar.payload_codec_version,
        surface: analytics.surface,
        model_provider: analytics.model_provider,
        tool_family: analytics.tool_family,
      };
    });
    return materializedRows;
  });
  if (!rows) return null;
  const first = rows[0]!;

  if (input.kind === "session_event") {
    const events = rows.map((row): HostEventExport => {
      const parsed = HostEventExportContract.safeParse({
        schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
        cursor: hostExportCursor(row.export_cursor),
        idempotencyKey: row.idempotency_key,
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        rootSessionId: row.root_session_id,
        initiator: row.initiator,
        initiatorContext: row.initiator_context,
        origin: row.origin,
        surface: row.surface,
        modelProvider: row.model_provider,
        toolFamily: row.tool_family,
        event: {
          id: row.source_id,
          workspaceId: row.workspace_id,
          sessionId: row.session_id,
          sequence: row.session_sequence,
          type: row.event_type,
          payload: fromPostgresLosslessJson(row.payload, row.payload_codec_version),
          occurredAt: hostExportTimestamp(row.occurred_at),
          clientEventId: row.client_event_id,
          turnId: row.turn_id,
          turnGeneration: row.turn_generation,
          turnAttemptId: row.turn_attempt_id,
          turnAssociation: row.turn_association,
          duplicateOfEventId: row.duplicate_of_event_id,
          duplicateReason: row.duplicate_reason,
        },
      });
      if (!parsed.success) {
        throw hostExportPayloadError(input, row, parsed.error.issues);
      }
      return parsed.data;
    });
    return HostEventExportBatchContract.parse({
      schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
      consumerId: first.consumer_id,
      leaseToken: first.lease_token,
      checkpoint: hostExportCursor(first.checkpoint),
      throughCursor: hostExportCursor(first.lease_through),
      events,
    });
  }

  if (input.kind === "lifecycle_fact") {
    const facts = rows.map((row): HostLifecycleFactExport => {
      const payload =
        row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {};
      const initiator =
        row.initiator && typeof row.initiator === "object" && !Array.isArray(row.initiator)
          ? (row.initiator as Record<string, unknown>)
          : null;
      const parsed = HostLifecycleFactExportContract.safeParse({
        schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
        cursor: hostExportCursor(row.export_cursor),
        idempotencyKey: row.idempotency_key,
        accountId: row.account_id,
        workspaceId: row.workspace_id,
        fact: {
          id: row.source_id,
          type: row.event_type,
          attribute: payload.attribute ?? null,
          subjectKind: payload.subjectKind,
          subjectId: initiator?.subjectId ?? null,
          occurredAt: hostExportTimestamp(row.occurred_at),
        },
      });
      if (!parsed.success) {
        throw hostExportPayloadError(input, row, parsed.error.issues);
      }
      return parsed.data;
    });
    return HostLifecycleFactExportBatchContract.parse({
      schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
      consumerId: first.consumer_id,
      leaseToken: first.lease_token,
      checkpoint: hostExportCursor(first.checkpoint),
      throughCursor: hostExportCursor(first.lease_through),
      events: facts,
    });
  }

  const events = rows.map((row): HostUsageExport => {
    const parsed = HostUsageExportContract.safeParse({
      schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
      cursor: hostExportCursor(row.export_cursor),
      accountId: row.account_id,
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      rootSessionId: row.root_session_id,
      turnId: row.turn_id,
      turnAttemptId: row.turn_attempt_id,
      initiator: row.initiator,
      initiatorContext: row.initiator_context,
      origin: row.origin,
      surface: row.surface,
      modelProvider: row.model_provider,
      usage: row.payload,
    });
    if (!parsed.success) {
      throw hostExportPayloadError(input, row, parsed.error.issues);
    }
    return parsed.data;
  });
  return HostUsageExportBatchContract.parse({
    schemaRevision: OPENGENI_HOST_EXPORT_SCHEMA_REVISION,
    consumerId: first.consumer_id,
    leaseToken: first.lease_token,
    checkpoint: hostExportCursor(first.checkpoint),
    throughCursor: hostExportCursor(first.lease_through),
    events,
  });
}

function hostExportPayloadError(
  input: { kind: HostExportKind; consumerId: string; leaseToken: string },
  row: HostExportRow,
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): HostExportPayloadError {
  const schemaIssues = issues.slice(0, 8).map((issue) => {
    const path = issue.path.map(String).join(".") || "envelope";
    return `${path}: ${issue.message}`.slice(0, 240);
  });
  return new HostExportPayloadError(
    input.kind,
    input.consumerId,
    input.leaseToken,
    hostExportCursor(row.export_cursor),
    schemaIssues.length > 0 ? schemaIssues : ["invalid envelope"],
  );
}

export async function acknowledgeHostExportBatch(
  db: Database,
  input: { kind: HostExportKind; consumerId: string; leaseToken: string },
): Promise<string> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const [row] = await rawRows<{ checkpoint: string | number | bigint }>(
    db,
    sql`
      select opengeni_host_export.ack_host_export_batch(
        ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid
      ) as checkpoint
    `,
  );
  if (!row) throw new Error("Host export acknowledgement returned no checkpoint");
  return hostExportCursor(row.checkpoint);
}

export async function failHostExportBatch(
  db: Database,
  input: {
    kind: HostExportKind;
    consumerId: string;
    leaseToken: string;
    error: string;
    maxFailures?: number;
  },
): Promise<number> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const [row] = await rawRows<{ failures: number }>(
    db,
    sql`
      select opengeni_host_export.fail_host_export_batch(
        ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid,
        ${toPostgresLosslessText(input.error)}, ${input.maxFailures ?? 20},
        ${LOSSLESS_CONTENT_CODEC_VERSION}
      ) as failures
    `,
  );
  if (!row) throw new Error("Host export failure settlement returned no result");
  return Number(row.failures);
}

export async function deadLetterHostExportHead(
  db: Database,
  input: {
    kind: HostExportKind;
    consumerId: string;
    leaseToken: string;
    cursor: string;
    reason: string;
  },
): Promise<string> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const cursor = hostExportCursor(input.cursor);
  const [row] = await rawRows<{ checkpoint: string | number | bigint }>(
    db,
    sql`
      select opengeni_host_export.dead_letter_host_export_head(
        ${input.kind}, ${input.consumerId}, ${input.leaseToken}::uuid,
        ${cursor}::bigint, ${input.reason}
      ) as checkpoint
    `,
  );
  if (!row) throw new Error("Host export dead-letter settlement returned no checkpoint");
  return hostExportCursor(row.checkpoint);
}

export async function resumeHostExportConsumer(
  db: Database,
  input: { kind: HostExportKind; consumerId: string },
): Promise<void> {
  validateHostExportIdentity(input.kind, input.consumerId);
  await db.execute(sql`
    select opengeni_host_export.resume_host_export_consumer(
      ${input.kind}, ${input.consumerId}
    )
  `);
}

export async function rewindHostExportConsumer(
  db: Database,
  input: { kind: HostExportKind; consumerId: string; checkpoint: string },
): Promise<void> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const checkpoint = hostExportCursor(input.checkpoint);
  await db.execute(sql`
    select opengeni_host_export.rewind_host_export_consumer(
      ${input.kind}, ${input.consumerId}, ${checkpoint}::bigint
    )
  `);
}

export async function pruneHostExportOutbox(
  db: Database,
  input: { kind: HostExportKind; graceSeconds?: number; limit?: number },
): Promise<number> {
  validateHostExportKind(input.kind);
  const [row] = await rawRows<{ deleted: number }>(
    db,
    sql`
      select opengeni_host_export.prune_host_export_outbox(
        ${input.kind}, ${input.graceSeconds ?? 3600}, ${input.limit ?? 1000}
      ) as deleted
    `,
  );
  return Number(row?.deleted ?? 0);
}

export async function getHostExportConsumerStatus(
  db: Database,
  input: { kind: HostExportKind; consumerId: string },
): Promise<HostExportConsumerStatus | null> {
  validateHostExportIdentity(input.kind, input.consumerId);
  const [row] = await rawRows<{
    export_kind: HostExportKind;
    consumer_id: string;
    checkpoint: string | number | bigint;
    enabled: boolean;
    consecutive_failures: number;
    next_attempt_at: Date | string;
    last_error: string | null;
    last_error_codec_version: number | null;
    last_error_at: Date | string | null;
    blocked_at: Date | string | null;
    lease_expires_at: Date | string | null;
    max_cursor: string | number | bigint;
    pending_count: string | number | bigint;
    unassigned_count: string | number | bigint;
    pruned_through: string | number | bigint;
  }>(
    db,
    sql`
      select status.*, sidecar.last_error_codec_version
      from opengeni_host_export.host_export_consumer_status(
        ${input.kind}, ${input.consumerId}
      ) status
      left join lateral opengeni_host_export.host_export_consumer_status_sidecar(
        ${input.kind}, ${input.consumerId}
      ) sidecar on true
    `,
  );
  if (!row) return null;
  const optionalTimestamp = (value: Date | string | null): string | null =>
    value === null ? null : hostExportTimestamp(value);
  return {
    exportKind: row.export_kind,
    consumerId: row.consumer_id,
    checkpoint: hostExportCursor(row.checkpoint),
    enabled: row.enabled,
    consecutiveFailures: Number(row.consecutive_failures),
    nextAttemptAt: hostExportTimestamp(row.next_attempt_at),
    lastError:
      row.last_error === null
        ? null
        : fromPostgresLosslessText(row.last_error, row.last_error_codec_version),
    lastErrorAt: optionalTimestamp(row.last_error_at),
    blockedAt: optionalTimestamp(row.blocked_at),
    leaseExpiresAt: optionalTimestamp(row.lease_expires_at),
    maxCursor: hostExportCursor(row.max_cursor),
    pendingCount: hostExportCursor(row.pending_count),
    unassignedCount: hostExportCursor(row.unassigned_count),
    prunedThrough: hostExportCursor(row.pruned_through),
  };
}
