import {
  type ChildLifecycleSystemUpdateKind,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type SessionSystemUpdatePayload,
  SubscriptionPersonalAuthorityV2,
  type SystemUpdateClassification,
  XaiProviderAccountAuthoritySnapshotV1,
  stableJson,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, retryRlsPersistence, withRlsContext } from "../database";
import {
  fromPostgresLosslessJson,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "../lossless-json";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { SessionControlInvariantError } from "../session-control/errors";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { type ChildLifecycleOutboxPayload, parseChildLifecycleOutboxPayload } from "./child-outbox";

/** The exact kind/payload pair of one child-lifecycle outbox row, correlated for typed re-insert. */
export type SessionSystemUpdateOutboxKindPayload = {
  [Kind in ChildLifecycleSystemUpdateKind]: {
    kind: Kind;
    payload: Extract<SessionSystemUpdatePayload, { type: Kind }>;
  };
}[ChildLifecycleSystemUpdateKind];

export type SessionSystemUpdateOutboxDelivery = {
  id: string;
  status: "pending" | "delivered";
  accountId: string;
  workspaceId: string;
  sourceSessionId: string;
  targetSessionId: string;
  dedupeKey: string;
  kind: ChildLifecycleSystemUpdateKind;
  classification: SystemUpdateClassification;
  sourceId: string;
  summary: string;
  payload: ChildLifecycleOutboxPayload;
  lineage: Record<string, unknown>;
  personalConnectionDelegations: McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1;
  /** Codex v2 (M3 PR 3b): the exact spawning parent turn's frozen value. */
  subscriptionAuthority: SubscriptionPersonalAuthorityV2 | null;
};

/** Narrow an outbox row back to its correlated typed kind/payload input variant. */
export function sessionSystemUpdateOutboxKindPayload(
  outbox: Pick<SessionSystemUpdateOutboxDelivery, "kind" | "payload">,
): SessionSystemUpdateOutboxKindPayload {
  if (outbox.payload.type !== outbox.kind) {
    throw new Error(`Outbox ${outbox.kind} carries a ${outbox.payload.type} payload`);
  }
  return {
    kind: outbox.kind,
    payload: outbox.payload,
  } as SessionSystemUpdateOutboxKindPayload;
}

function mapSystemUpdateOutboxRow(row: {
  id: string;
  account_id: string;
  workspace_id: string;
  source_session_id: string;
  target_session_id: string;
  dedupe_key: string;
  kind: string;
  classification: string;
  source_id: string;
  summary: string;
  summary_codec_version: number | null;
  payload: Record<string, unknown>;
  payload_codec_version: number | null;
  lineage: Record<string, unknown>;
  personal_connection_delegations: unknown;
  mcp_account_bindings: unknown;
  xai_provider_account_authority_snapshot: unknown;
  claude_provider_account_authority_snapshot: unknown;
  /** Absent from the claim routine's fixed columns; filled in after the claim. */
  subscription_authority?: unknown;
}): SessionSystemUpdateOutboxDelivery {
  const typed = parseChildLifecycleOutboxPayload(
    fromPostgresLosslessJson(row.payload, row.payload_codec_version),
    row.kind,
  );
  return {
    id: row.id,
    status: "pending",
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sourceSessionId: row.source_session_id,
    targetSessionId: row.target_session_id,
    dedupeKey: row.dedupe_key,
    kind: typed.kind,
    classification: row.classification as SystemUpdateClassification,
    sourceId: row.source_id,
    summary: fromPostgresLosslessText(row.summary, row.summary_codec_version),
    payload: typed.payload,
    lineage: row.lineage,
    personalConnectionDelegations: parsedPersonalConnectionDelegations(
      row.personal_connection_delegations,
      `session_system_update_outbox:${row.workspace_id}:${row.id}`,
    ),
    mcpAccountBindings: parseAcceptedMcpAccountBindings(row.mcp_account_bindings),
    xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1.parse(
      row.xai_provider_account_authority_snapshot,
    ),
    claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.parse(
      row.claude_provider_account_authority_snapshot,
    ),
    subscriptionAuthority: frozenSubscriptionAuthorityV2(row.subscription_authority),
  };
}

/** A carrier's frozen Codex v2 value (M3 PR 3b), or null when it froze none. */
export function frozenSubscriptionAuthorityV2(
  value: unknown,
): SubscriptionPersonalAuthorityV2 | null {
  return value === null || value === undefined
    ? null
    : SubscriptionPersonalAuthorityV2.parse(value);
}

/**
 * The Codex v2 value of a child's exact spawning parent turn (M3 PR 3b): a
 * child-lifecycle notice carries it like the v1 pools, never recomputed.
 */
async function childNoticeParentSubscriptionAuthorityTx(
  tx: Database,
  workspaceId: string,
  childSessionId: string,
): Promise<SubscriptionPersonalAuthorityV2 | null> {
  const [child] = await tx
    .select({
      parentSessionId: schema.sessions.parentSessionId,
      parentTurnId: schema.sessions.parentTurnId,
    })
    .from(schema.sessions)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, childSessionId)),
    )
    .limit(1);
  if (!child?.parentSessionId || !child.parentTurnId) return null;
  const [parentTurn] = await tx
    .select({ subscriptionAuthority: schema.sessionTurns.subscriptionAuthority })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, child.parentSessionId),
        eq(schema.sessionTurns.id, child.parentTurnId),
      ),
    )
    .limit(1);
  return frozenSubscriptionAuthorityV2(parentTurn?.subscriptionAuthority);
}

/**
 * Read the exact durable parent-update row created by terminal turn settlement.
 * Failure delivery must never upsert this row: settlement owns its payload and
 * turn provenance, while the activity layer only delivers the committed fact.
 */
export async function getSessionSystemUpdateOutboxByDedupeKey(
  db: Database,
  input: { accountId: string; workspaceId: string; dedupeKey: string },
): Promise<SessionSystemUpdateOutboxDelivery | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.sessionSystemUpdateOutbox)
        .where(
          and(
            eq(schema.sessionSystemUpdateOutbox.workspaceId, input.workspaceId),
            eq(schema.sessionSystemUpdateOutbox.dedupeKey, input.dedupeKey),
          ),
        )
        .limit(1);
      if (!row) return null;
      const typed = parseChildLifecycleOutboxPayload(
        fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
        row.kind,
      );
      return {
        id: row.id,
        status: row.status as "pending" | "delivered",
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sourceSessionId: row.sourceSessionId,
        targetSessionId: row.targetSessionId,
        dedupeKey: row.dedupeKey,
        kind: typed.kind,
        classification: row.classification as SystemUpdateClassification,
        sourceId: row.sourceId,
        summary: fromPostgresLosslessText(row.summary, row.summaryCodecVersion),
        payload: typed.payload,
        lineage: row.lineage,
        personalConnectionDelegations: parsedPersonalConnectionDelegations(
          row.personalConnectionDelegations,
          `session_system_update_outbox:${row.workspaceId}:${row.id}`,
        ),
        mcpAccountBindings: parseAcceptedMcpAccountBindings(row.mcpAccountBindings),
        xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1.parse(
          row.xaiProviderAccountAuthoritySnapshot,
        ),
        claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.parse(
          row.claudeProviderAccountAuthoritySnapshot,
        ),
        subscriptionAuthority: frozenSubscriptionAuthorityV2(row.subscriptionAuthority),
      };
    },
  );
}

export async function claimPendingSessionSystemUpdateOutbox(
  db: Database,
  limit = 100,
): Promise<SessionSystemUpdateOutboxDelivery[]> {
  const rows = await rawRows<{
    id: string;
    account_id: string;
    workspace_id: string;
    source_session_id: string;
    target_session_id: string;
    dedupe_key: string;
    kind: string;
    classification: string;
    source_id: string;
    summary: string;
    summary_codec_version: number | null;
    payload: Record<string, unknown>;
    payload_codec_version: number | null;
    lineage: Record<string, unknown>;
    personal_connection_delegations: unknown;
    mcp_account_bindings: unknown;
    xai_provider_account_authority_snapshot: unknown;
    claude_provider_account_authority_snapshot: unknown;
  }>(db, sql`select * from opengeni_private.claim_session_system_update_outbox_v2(${limit})`);
  // One unparseable row (for example a kind this image does not understand, or
  // a payload that no longer matches its schema) must not poison the whole
  // batch: dead-letter exactly that row with a bounded error and keep
  // delivering the rest. The row stays inspectable as `failed` + `last_error`.
  const deliveries: SessionSystemUpdateOutboxDelivery[] = [];
  for (const row of rows) {
    try {
      deliveries.push(mapSystemUpdateOutboxRow(row));
    } catch (error) {
      const message = `unrecognized outbox row: ${error instanceof Error ? error.message : String(error)}`;
      await withRlsContext(
        db,
        { accountId: row.account_id, workspaceId: row.workspace_id },
        async (scopedDb) => {
          await scopedDb
            .update(schema.sessionSystemUpdateOutbox)
            .set({
              status: "failed",
              lastError: message.slice(0, 500),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.sessionSystemUpdateOutbox.workspaceId, row.workspace_id),
                eq(schema.sessionSystemUpdateOutbox.id, row.id),
                eq(schema.sessionSystemUpdateOutbox.status, "pending"),
              ),
            );
        },
      );
    }
  }
  // The claim routine's fixed columns predate the Codex v2 slot (M3 PR 3b):
  // read the frozen values of the claimed rows, one query per workspace.
  const byWorkspace = new Map<string, SessionSystemUpdateOutboxDelivery[]>();
  for (const delivery of deliveries) {
    const group = byWorkspace.get(delivery.workspaceId) ?? [];
    group.push(delivery);
    byWorkspace.set(delivery.workspaceId, group);
  }
  for (const [workspaceId, group] of byWorkspace) {
    const values = await withRlsContext(
      db,
      { accountId: group[0]!.accountId, workspaceId },
      async (scopedDb) =>
        await scopedDb
          .select({
            id: schema.sessionSystemUpdateOutbox.id,
            subscriptionAuthority: schema.sessionSystemUpdateOutbox.subscriptionAuthority,
          })
          .from(schema.sessionSystemUpdateOutbox)
          .where(
            and(
              eq(schema.sessionSystemUpdateOutbox.workspaceId, workspaceId),
              inArray(
                schema.sessionSystemUpdateOutbox.id,
                group.map((delivery) => delivery.id),
              ),
            ),
          ),
    );
    const frozen = new Map(values.map((value) => [value.id, value.subscriptionAuthority]));
    for (const delivery of group) {
      delivery.subscriptionAuthority = frozenSubscriptionAuthorityV2(frozen.get(delivery.id));
    }
  }
  return deliveries;
}

export async function getOrCreateSessionSystemUpdateOutbox(
  db: Database,
  input: Omit<SessionSystemUpdateOutboxDelivery, "id" | "status" | "subscriptionAuthority"> & {
    /** Default: the source child's exact spawning parent turn's value. */
    subscriptionAuthority?: SubscriptionPersonalAuthorityV2 | null;
  },
): Promise<SessionSystemUpdateOutboxDelivery> {
  const persistence = {
    stage: "session_lifecycle_outbox.get_or_create",
    eventTypes: ["child_terminal_result"],
    maxAttempts: 3,
  };
  const context = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
  };
  return await retryRlsPersistence(db, context, persistence, async (scopedDb) => {
    const locks = await lockSessionEventWriteRows(scopedDb, {
      workspaceId: input.workspaceId,
      controlLock: "none",
      // The child's row serializes writers of this notice. Nothing of the
      // target is read or written here, so only its identity is held.
      sessionIds: [input.sourceSessionId],
      ...(input.targetSessionId !== input.sourceSessionId
        ? { identitySessionId: input.targetSessionId }
        : {}),
    });
    if (locks.sessions.length !== 1 || locks.identitySession === null) {
      throw new SessionControlInvariantError(
        "System-update outbox source and target sessions must exist in the same workspace",
      );
    }
    // The producing lifecycle transaction may already have committed this row
    // with content only it could freeze (the child's final answer, or its
    // consumption evidence). Enrichment adds facts on top of that content and
    // never replaces it, under the same row lock the upsert takes.
    const [committed] = await scopedDb
      .select({
        kind: schema.sessionSystemUpdateOutbox.kind,
        payload: schema.sessionSystemUpdateOutbox.payload,
        payloadCodecVersion: schema.sessionSystemUpdateOutbox.payloadCodecVersion,
      })
      .from(schema.sessionSystemUpdateOutbox)
      .where(
        and(
          eq(schema.sessionSystemUpdateOutbox.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdateOutbox.dedupeKey, input.dedupeKey),
        ),
      )
      .for("update")
      .limit(1);
    const payload = committed
      ? withCommittedChildResultContent(committed, input.payload)
      : input.payload;
    const [row] = await scopedDb
      .insert(schema.sessionSystemUpdateOutbox)
      .values(
        withLosslessContentWriteVersion(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sourceSessionId: input.sourceSessionId,
              targetSessionId: input.targetSessionId,
              dedupeKey: input.dedupeKey,
              kind: input.kind,
              classification: input.classification,
              sourceId: input.sourceId,
              summary: input.summary,
              payload,
              lineage: input.lineage,
              personalConnectionDelegations: input.personalConnectionDelegations,
              mcpAccountBindings: input.mcpAccountBindings,
              xaiProviderAccountAuthoritySnapshot: input.xaiProviderAccountAuthoritySnapshot,
              claudeProviderAccountAuthoritySnapshot: input.claudeProviderAccountAuthoritySnapshot,
              subscriptionAuthority:
                input.subscriptionAuthority !== undefined
                  ? input.subscriptionAuthority
                  : await childNoticeParentSubscriptionAuthorityTx(
                      scopedDb as unknown as Database,
                      input.workspaceId,
                      input.sourceSessionId,
                    ),
            },
            "summary",
            "summaryCodecVersion",
          ),
          "payload",
          "payloadCodecVersion",
        ),
      )
      .onConflictDoUpdate({
        target: [
          schema.sessionSystemUpdateOutbox.workspaceId,
          schema.sessionSystemUpdateOutbox.dedupeKey,
        ],
        set: withLosslessContentWriteVersion(
          withLosslessContentWriteVersion(
            {
              kind: input.kind,
              classification: input.classification,
              sourceId: input.sourceId,
              summary: input.summary,
              payload,
              updatedAt: new Date(),
            },
            "summary",
            "summaryCodecVersion",
          ),
          "payload",
          "payloadCodecVersion",
        ),
      })
      .returning();
    if (!row) throw new Error("Failed to persist system-update outbox row");
    // Skipped when the upsert updated an existing row.
    await copySubscriptionAuthorityCompatInTransaction(scopedDb as unknown as Database, [
      { kind: "session_system_update_outbox", workspaceId: input.workspaceId, id: row.id },
    ]);
    if (
      stableJson(parseAcceptedMcpAccountBindings(row.mcpAccountBindings)) !==
      stableJson(parseAcceptedMcpAccountBindings(input.mcpAccountBindings))
    ) {
      throw new Error("System-update outbox replay changed its accepted MCP accounts");
    }
    if (
      stableJson(
        XaiProviderAccountAuthoritySnapshotV1.parse(row.xaiProviderAccountAuthoritySnapshot),
      ) !== stableJson(input.xaiProviderAccountAuthoritySnapshot)
    ) {
      throw new Error("System-update outbox replay changed its xAI authority snapshot");
    }
    const storedXaiSubjectId = row.lineage.xaiAuthoritySubjectId;
    const inputXaiSubjectId = input.lineage.xaiAuthoritySubjectId;
    if (storedXaiSubjectId !== inputXaiSubjectId) {
      throw new Error("System-update outbox replay changed its xAI authority subject");
    }
    if (
      stableJson(
        ClaudeProviderAccountAuthoritySnapshotV1.parse(row.claudeProviderAccountAuthoritySnapshot),
      ) !== stableJson(input.claudeProviderAccountAuthoritySnapshot)
    ) {
      throw new Error("System-update outbox replay changed its Claude authority snapshot");
    }
    const storedClaudeSubjectId = row.lineage.claudeAuthoritySubjectId;
    const inputClaudeSubjectId = input.lineage.claudeAuthoritySubjectId;
    if (storedClaudeSubjectId !== inputClaudeSubjectId) {
      throw new Error("System-update outbox replay changed its Claude authority subject");
    }
    if (row.lineage.connectionAuthoritySubjectId !== input.lineage.connectionAuthoritySubjectId) {
      throw new Error("System-update outbox replay changed its connection authority subject");
    }
    const typed = parseChildLifecycleOutboxPayload(
      fromPostgresLosslessJson(row.payload, row.payloadCodecVersion),
      row.kind,
    );
    return {
      id: row.id,
      status: row.status as "pending" | "delivered",
      accountId: row.accountId,
      workspaceId: row.workspaceId,
      sourceSessionId: row.sourceSessionId,
      targetSessionId: row.targetSessionId,
      dedupeKey: row.dedupeKey,
      kind: typed.kind,
      classification: row.classification as SystemUpdateClassification,
      sourceId: row.sourceId,
      summary: fromPostgresLosslessText(row.summary, row.summaryCodecVersion),
      payload: typed.payload,
      lineage: row.lineage,
      personalConnectionDelegations: parsedPersonalConnectionDelegations(
        row.personalConnectionDelegations,
        `session_system_update_outbox:${row.workspaceId}:${row.id}`,
      ),
      mcpAccountBindings: parseAcceptedMcpAccountBindings(row.mcpAccountBindings),
      xaiProviderAccountAuthoritySnapshot: XaiProviderAccountAuthoritySnapshotV1.parse(
        row.xaiProviderAccountAuthoritySnapshot,
      ),
      claudeProviderAccountAuthoritySnapshot: ClaudeProviderAccountAuthoritySnapshotV1.parse(
        row.claudeProviderAccountAuthoritySnapshot,
      ),
      subscriptionAuthority: frozenSubscriptionAuthorityV2(row.subscriptionAuthority),
    };
  });
}

/** Content the child's own lifecycle transaction froze into its terminal
 * result. A committed payload that no longer parses is rewritten from the
 * enrichment alone, as before this content existed. */
const COMMITTED_CHILD_RESULT_CONTENT_KEYS = ["finalAnswer", "childEventEvidence"] as const;

function withCommittedChildResultContent(
  committed: { kind: string; payload: unknown; payloadCodecVersion: number | null },
  enrichment: ChildLifecycleOutboxPayload,
): ChildLifecycleOutboxPayload {
  let stored: Record<string, unknown>;
  try {
    stored = parseChildLifecycleOutboxPayload(
      fromPostgresLosslessJson(committed.payload, committed.payloadCodecVersion),
      committed.kind,
    ).payload as Record<string, unknown>;
  } catch {
    return enrichment;
  }
  if (stored.type !== enrichment.type) return enrichment;
  const merged: Record<string, unknown> = { ...enrichment };
  for (const key of COMMITTED_CHILD_RESULT_CONTENT_KEYS) {
    if (Object.hasOwn(stored, key) && !Object.hasOwn(merged, key)) merged[key] = stored[key];
  }
  return merged as ChildLifecycleOutboxPayload;
}

export async function markSessionSystemUpdateOutboxFailed(
  db: Database,
  input: Pick<SessionSystemUpdateOutboxDelivery, "accountId" | "workspaceId" | "id">,
  error: string,
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.sessionSystemUpdateOutbox)
        .set({ lastError: error.slice(0, 500), updatedAt: new Date() })
        .where(
          and(
            eq(schema.sessionSystemUpdateOutbox.workspaceId, input.workspaceId),
            eq(schema.sessionSystemUpdateOutbox.id, input.id),
            eq(schema.sessionSystemUpdateOutbox.status, "pending"),
          ),
        );
    },
  );
}

/** DB-only callback for addSessionSystemUpdateWithSourceMutation. */
export async function markSessionSystemUpdateOutboxDeliveredInTransaction(
  tx: Database,
  input: Pick<SessionSystemUpdateOutboxDelivery, "workspaceId" | "id">,
): Promise<void> {
  const [row] = await tx
    .update(schema.sessionSystemUpdateOutbox)
    .set({
      status: "delivered",
      deliveredAt: new Date(),
      lastError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.sessionSystemUpdateOutbox.workspaceId, input.workspaceId),
        eq(schema.sessionSystemUpdateOutbox.id, input.id),
        eq(schema.sessionSystemUpdateOutbox.status, "pending"),
      ),
    )
    .returning({ id: schema.sessionSystemUpdateOutbox.id });
  if (!row) {
    const [existing] = await tx
      .select({ status: schema.sessionSystemUpdateOutbox.status })
      .from(schema.sessionSystemUpdateOutbox)
      .where(
        and(
          eq(schema.sessionSystemUpdateOutbox.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdateOutbox.id, input.id),
        ),
      )
      .limit(1);
    if (existing?.status !== "delivered") {
      throw new Error(`System-update outbox row not pending: ${input.id}`);
    }
  }
}
