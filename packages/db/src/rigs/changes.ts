import type { RigChange, RigChangeKind, RigChangeStatus } from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessJson,
  withLosslessContentWriteVersion,
} from "../lossless-json";
import { RigChangeAlreadyVerifyingError, RigChangeTransitionError, mapRigChange } from "./rigs";

export async function createRigChange(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    rigId: string;
    baseVersionId?: string | null;
    kind: RigChangeKind;
    payload: Record<string, unknown>;
    proposedBy?: string | null;
  },
): Promise<RigChange> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.rigChanges)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              rigId: input.rigId,
              baseVersionId: input.baseVersionId ?? null,
              kind: input.kind,
              payload: input.payload,
              status: "proposed",
              proposedBy: input.proposedBy ?? null,
            },
            "payload",
            "payloadCodecVersion",
          ),
        )
        .returning();
      if (!row) {
        throw new Error("Failed to create sandbox environment change");
      }
      return mapRigChange(row);
    },
  );
}

export async function listRigChanges(
  db: Database,
  workspaceId: string,
  rigId: string,
  limit = 100,
): Promise<RigChange[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.rigId, rigId)),
      )
      .orderBy(desc(schema.rigChanges.createdAt))
      .limit(limit);
    return rows.map(mapRigChange);
  });
}

export type RigChangeMonitoringSummary = {
  id: string;
  rigId: string;
  baseVersionId: string | null;
  kind: RigChangeKind;
  status: RigChangeStatus;
  proposedBy: string | null;
  resultVersionId: string | null;
  commandPreview: string | null;
  commandOriginalChars: number | null;
  payloadBytes: number;
  verificationBytes: number;
  verificationLogBytes: number;
  verificationStartedAt: string | null;
  verificationFinishedAt: string | null;
  verificationPassed: boolean | null;
  createdAt: string;
  updatedAt: string;
};

/** Compact-by-query recent rig changes for the model-facing MCP surface. */
export async function listRigChangeMonitoringSummaries(
  db: Database,
  workspaceId: string,
  rigId: string,
  limit = 20,
): Promise<{
  changes: RigChangeMonitoringSummary[];
  hasMore: boolean;
  total: number;
}> {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        id: schema.rigChanges.id,
        rigId: schema.rigChanges.rigId,
        baseVersionId: schema.rigChanges.baseVersionId,
        kind: schema.rigChanges.kind,
        status: schema.rigChanges.status,
        proposedBy: sql<string | null>`left(${schema.rigChanges.proposedBy}, 200)`,
        resultVersionId: schema.rigChanges.resultVersionId,
        commandPreview: sql<string | null>`left(${schema.rigChanges.payload}->>'command', 600)`,
        commandOriginalChars: sql<
          number | null
        >`char_length(${schema.rigChanges.payload}->>'command')::int`,
        payloadBytes: sql<number>`octet_length(${schema.rigChanges.payload}::text)::int`,
        verificationBytes: sql<number>`octet_length(coalesce(${schema.rigChanges.verification}::text, 'null'))::int`,
        verificationLogBytes: sql<number>`octet_length(coalesce(${schema.rigChanges.verification}->>'log', ''))::int`,
        verificationStartedAt: sql<
          string | null
        >`left(${schema.rigChanges.verification}->>'startedAt', 64)`,
        verificationFinishedAt: sql<
          string | null
        >`left(${schema.rigChanges.verification}->>'finishedAt', 64)`,
        verificationPassed: sql<boolean | null>`case
          when ${schema.rigChanges.verification}->>'passed' = 'true' then true
          when ${schema.rigChanges.verification}->>'passed' = 'false' then false
          else null
        end`,
        createdAt: schema.rigChanges.createdAt,
        updatedAt: schema.rigChanges.updatedAt,
      })
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.rigId, rigId)),
      )
      .orderBy(desc(schema.rigChanges.createdAt), desc(schema.rigChanges.id))
      .limit(boundedLimit + 1);
    const [{ total } = { total: 0 }] = await scopedDb
      .select({ total: sql<number>`count(*)::int` })
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.rigId, rigId)),
      );
    return {
      changes: rows.slice(0, boundedLimit).map((row) => ({
        ...row,
        kind: row.kind as RigChangeKind,
        status: row.status as RigChangeStatus,
        commandOriginalChars:
          row.commandOriginalChars === null ? null : Number(row.commandOriginalChars),
        payloadBytes: Number(row.payloadBytes),
        verificationBytes: Number(row.verificationBytes),
        verificationLogBytes: Number(row.verificationLogBytes),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
      hasMore: rows.length > boundedLimit,
      total: Number(total),
    };
  });
}

export async function getRigChange(
  db: Database,
  workspaceId: string,
  changeId: string,
): Promise<RigChange | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .limit(1);
    return row ? mapRigChange(row) : null;
  });
}

// Advances a change's lifecycle. merged/rejected are terminal (any attempted
// transition throws RigChangeTransitionError). A supplied verification payload is
// shallow-merged onto the existing one so a status bump can enrich it (M4).
export async function updateRigChangeStatus(
  db: Database,
  workspaceId: string,
  changeId: string,
  input: {
    status: RigChangeStatus;
    verification?: Record<string, unknown> | null;
    resultVersionId?: string | null;
  },
): Promise<RigChange> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [current] = await scopedDb
      .select()
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .for("update")
      .limit(1);
    if (!current) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    const terminal = current.status === "merged" || current.status === "rejected";
    if (terminal) {
      throw new RigChangeTransitionError(changeId, current.status, input.status);
    }
    const currentVerification = fromPostgresLosslessJson(
      current.verification,
      current.verificationCodecVersion,
    );
    const mergedVerification = input.verification
      ? {
          ...((currentVerification as Record<string, unknown> | null) ?? {}),
          ...input.verification,
        }
      : undefined;
    const [row] = await scopedDb
      .update(schema.rigChanges)
      .set({
        status: input.status,
        ...(mergedVerification !== undefined
          ? {
              verification: mergedVerification,
              verificationCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
            }
          : {}),
        ...(input.resultVersionId !== undefined ? { resultVersionId: input.resultVersionId } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .returning();
    if (!row) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    return mapRigChange(row);
  });
}

export async function beginRigChangeVerificationAttempt(
  db: Database,
  workspaceId: string,
  changeId: string,
  input: {
    startedAt: string;
    allowAlreadyVerifying?: boolean;
  },
): Promise<RigChange> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [current] = await scopedDb
      .select()
      .from(schema.rigChanges)
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .for("update")
      .limit(1);
    if (!current) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    if (current.status === "verifying") {
      if (input.allowAlreadyVerifying) {
        return mapRigChange(current);
      }
      throw new RigChangeAlreadyVerifyingError(changeId);
    }
    if (current.status === "merged") {
      throw new RigChangeTransitionError(changeId, current.status, "verifying");
    }
    const previousVerification =
      (fromPostgresLosslessJson(current.verification, current.verificationCodecVersion) as Record<
        string,
        unknown
      > | null) ?? {};
    const previousAttempt =
      typeof previousVerification.attempt === "number" ? previousVerification.attempt : 0;
    const [row] = await scopedDb
      .update(schema.rigChanges)
      .set(
        withLosslessContentWriteVersion(
          {
            status: "verifying",
            verification: {
              ...previousVerification,
              attempt: previousAttempt + 1,
              startedAt: input.startedAt,
              checkResults: [],
              finishedAt: null,
              passed: null,
              error: null,
            },
            updatedAt: new Date(),
          },
          "verification",
          "verificationCodecVersion",
        ),
      )
      .where(
        and(eq(schema.rigChanges.workspaceId, workspaceId), eq(schema.rigChanges.id, changeId)),
      )
      .returning();
    if (!row) {
      throw new Error(`Sandbox Environment change not found: ${changeId}`);
    }
    return mapRigChange(row);
  });
}
