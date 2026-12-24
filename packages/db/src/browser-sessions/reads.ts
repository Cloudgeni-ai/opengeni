import {
  BrowserRevisionMaterialization,
  BrowserSessionListResponse,
  type BrowserSessionListResponse as BrowserSessionListResponseValue,
  type InteractionPlacement,
  NetworkRouteConfiguration,
  NetworkRouteConsistency,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, lt, ne, notInArray, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { readWorkspaceInteractionRevision } from "../interaction-revisions";
import {
  BrowserSessionNotFoundError,
  BrowserSessionOperationConflictError,
  BrowserSessionStateError,
  CONSISTENT_READ,
} from "./capabilities";
import {
  type BrowserAssociationRow,
  type BrowserSessionRow,
  type InteractionOperationRow,
  assertOperationResource,
  browserSessionFromRows,
  loadAssociations,
  loadBrowserSession,
  loadOperation,
  safeInteger,
} from "./rows";
import type {
  BrowserPrivateCheckpointAuthority,
  BrowserSessionControlRecord,
  BrowserSessionNetworkRouteAuthority,
} from "./types";

/** Lifecycles that never return to use; `includeTerminal: false` omits them in SQL. */
const TERMINAL_INTERACTION_LIFECYCLES = ["ended", "failed"] as const;

/**
 * Saveable browsers on one controller, least recently used first, that a full
 * controller may suspend to make room for a new browser. Only active browsers
 * with a private checkpoint, bound to this exact placement instance, unused
 * since `idleBefore` and with no lifecycle operation in flight qualify.
 */
export async function listBrowserCapacitySuspendCandidates(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    placement: InteractionPlacement;
    placementInstanceId: string;
    excludeBrowserSessionId: string;
    idleBefore: Date;
    limit: number;
  },
): Promise<string[]> {
  const placementFilter =
    input.placement.kind === "connected_machine"
      ? and(
          eq(schema.browserSessions.placementKind, "connected_machine"),
          eq(schema.browserSessions.connectedSandboxId, input.placement.sandboxId),
        )
      : input.placement.kind === "sandbox_group"
        ? and(
            eq(schema.browserSessions.placementKind, "sandbox_group"),
            eq(schema.browserSessions.sandboxGroupId, input.placement.sandboxGroupId),
          )
        : null;
  if (!placementFilter) return [];
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const rows = await scopedDb
        .select({ id: schema.browserSessions.id })
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.lifecycle, "active"),
            placementFilter,
            eq(schema.browserSessions.placementInstanceId, input.placementInstanceId),
            sql`${schema.browserSessions.controllerGeneration} is not null`,
            sql`(${schema.browserSessions.capabilities} ->> 'privateCheckpoint') = 'true'`,
            lt(schema.browserSessions.lastUsedAt, input.idleBefore),
            ne(schema.browserSessions.id, input.excludeBrowserSessionId),
            sql`not exists (
              select 1 from ${schema.interactionOperations}
              where ${schema.interactionOperations.workspaceId} = ${input.workspaceId}
                and ${schema.interactionOperations.resourceKind} = 'browser_session'
                and ${schema.interactionOperations.resourceId} = ${schema.browserSessions.id}
                and ${schema.interactionOperations.state} in ('prepared', 'dispatched')
            )`,
          ),
        )
        .orderBy(schema.browserSessions.lastUsedAt, schema.browserSessions.id)
        .limit(input.limit);
      return rows.map((row) => row.id);
    },
    CONSISTENT_READ,
  );
}

/**
 * Of these browsers of one Connected Machine, which its controller holds none
 * of, the ones that can never be used again, so their files there can go:
 * ended or failed, or lost when their chat moved to another machine. A lost
 * one may still name the controller it had; that controller no longer holds
 * it. Any other lost browser may still be continued from its files and is left
 * out, as is an id with no record.
 */
export async function listFinishedMachineBrowserSessions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectedSandboxId: string;
    browserSessionIds: readonly string[];
  },
): Promise<string[]> {
  if (input.browserSessionIds.length === 0) return [];
  return await withRlsContext(db, input, async (scopedDb) => {
    const rows = await scopedDb
      .select({ id: schema.browserSessions.id })
      .from(schema.browserSessions)
      .where(
        and(
          eq(schema.browserSessions.workspaceId, input.workspaceId),
          eq(schema.browserSessions.placementKind, "connected_machine"),
          eq(schema.browserSessions.connectedSandboxId, input.connectedSandboxId),
          inArray(schema.browserSessions.id, [...input.browserSessionIds]),
          or(
            inArray(schema.browserSessions.lifecycle, [...TERMINAL_INTERACTION_LIFECYCLES]),
            and(
              eq(schema.browserSessions.lifecycle, "lost"),
              eq(schema.browserSessions.failureCode, "source_placement_changed"),
            ),
          ),
        ),
      );
    return rows.map((row) => row.id);
  });
}

export async function listBrowserSessions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    /** Only sessions with any association to this agent session. */
    associatedSessionId?: string;
    /** Defaults to true (complete history). */
    includeTerminal?: boolean;
  },
): Promise<BrowserSessionListResponseValue> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const rows = await scopedDb
        .select()
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            input.includeTerminal === false
              ? notInArray(schema.browserSessions.lifecycle, [...TERMINAL_INTERACTION_LIFECYCLES])
              : undefined,
            input.associatedSessionId
              ? sql`exists (
                  select 1 from ${schema.browserSessionAssociations}
                  where ${schema.browserSessionAssociations.workspaceId} = ${input.workspaceId}
                    and ${schema.browserSessionAssociations.browserSessionId} = ${schema.browserSessions.id}
                    and ${schema.browserSessionAssociations.sessionId} = ${input.associatedSessionId}
                    and ${schema.browserSessionAssociations.relationship} = 'created'
                )`
              : undefined,
          ),
        )
        .orderBy(desc(schema.browserSessions.lastUsedAt), desc(schema.browserSessions.id));
      const associations = await loadAssociations(
        scopedDb,
        input.workspaceId,
        rows.map((row) => row.id),
      );
      const associationsByResource = new Map<string, BrowserAssociationRow[]>();
      for (const association of associations) {
        const current = associationsByResource.get(association.browserSessionId) ?? [];
        current.push(association);
        associationsByResource.set(association.browserSessionId, current);
      }
      return BrowserSessionListResponse.parse({
        revision: await readWorkspaceInteractionRevision(scopedDb, input.workspaceId),
        sessions: rows.map((row) =>
          browserSessionFromRows(row, associationsByResource.get(row.id) ?? []),
        ),
      });
    },
    CONSISTENT_READ,
  );
}

function liveConnectedMachineBrowserFilter(input: { workspaceId: string; enrollmentId: string }) {
  return and(
    eq(schema.browserSessions.workspaceId, input.workspaceId),
    eq(schema.browserSessions.placementKind, "connected_machine"),
    eq(schema.sandboxes.enrollmentId, input.enrollmentId),
    inArray(schema.browserSessions.lifecycle, [
      "starting",
      "active",
      "suspending",
      "suspended",
      "restoring",
      "repair_required",
      "ending",
    ]),
    sql`(${schema.browserSessions.lifecycle} <> 'suspended' or ${schema.browserSessions.controllerGeneration} is not null)`,
  );
}

/** Statuses of a session whose turn is underway: working, about to start,
 * recovering, or paused mid-turn for a person or for capacity. Its open
 * browsers may be in use. */
const BROWSER_USING_SESSION_STATUSES = [
  "queued",
  "running",
  "recovering",
  "requires_action",
  "waiting_capacity",
] as const;

/** The live managed browsers on one Connected Machine, and how many of them a working session
 * may be using now: a session associated with the browser (the one that
 * opened it, or one that attached to it) has a turn underway, or waits for
 * input within its turn and will continue it. A live browser no such
 * session holds is open but idle. Counts the machine's browsers in this
 * workspace only. */
export async function connectedMachineBrowserUse(
  db: Database,
  input: { accountId: string; workspaceId: string; enrollmentId: string },
): Promise<{ live: number; inUse: number }> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        live: sql<number>`count(*)::int`,
        inUse: sql<number>`(count(*) filter (where exists (
          select 1
          from ${schema.browserSessionAssociations} association
          join ${schema.sessions} session
            on session.workspace_id = association.workspace_id
           and session.id = association.session_id
          where association.workspace_id = ${schema.browserSessions.workspaceId}
            and association.browser_session_id = ${schema.browserSessions.id}
            and (
              session.status in (${sql.join(
                BROWSER_USING_SESSION_STATUSES.map((status) => sql`${status}`),
                sql`, `,
              )})
              or (session.input_wait_turn_id is not null and session.input_wait_until > now())
            )
        )))::int`,
      })
      .from(schema.browserSessions)
      .innerJoin(
        schema.sandboxes,
        and(
          eq(schema.sandboxes.workspaceId, schema.browserSessions.workspaceId),
          eq(schema.sandboxes.id, schema.browserSessions.connectedSandboxId),
        ),
      )
      .where(liveConnectedMachineBrowserFilter(input));
    return { live: row?.live ?? 0, inUse: row?.inUse ?? 0 };
  });
}

export async function getBrowserSession(
  db: Database,
  input: { accountId: string; workspaceId: string; browserSessionId: string },
) {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const session = await loadBrowserSession(scopedDb, input.workspaceId, input.browserSessionId);
      if (!session) throw new BrowserSessionNotFoundError("BrowserSession not found");
      return session;
    },
    CONSISTENT_READ,
  );
}

export async function getBrowserSessionControlRecord(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    operationId?: string;
  },
): Promise<BrowserSessionControlRecord> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.accountId, input.accountId),
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
          ),
        )
        .limit(1);
      if (!row) throw new BrowserSessionNotFoundError("BrowserSession not found");

      const operation = input.operationId
        ? await loadOperation(scopedDb, input.workspaceId, input.operationId)
        : null;
      if (input.operationId) assertOperationResource(operation, input.browserSessionId);
      return await controlRecordFromRows(scopedDb, input.workspaceId, row, operation);
    },
    CONSISTENT_READ,
  );
}

export async function getBrowserPrivateCheckpointAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; browserSessionId: string },
): Promise<BrowserPrivateCheckpointAuthority | null> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const [session] = await scopedDb
        .select({
          id: schema.browserSessions.id,
          artifactId: schema.browserSessions.privateCheckpointArtifactId,
        })
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.accountId, input.accountId),
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, input.browserSessionId),
          ),
        )
        .limit(1);
      if (!session) throw new BrowserSessionNotFoundError("BrowserSession not found");
      if (!session.artifactId) return null;
      const [artifact] = await scopedDb
        .select()
        .from(schema.browserStateArtifacts)
        .where(
          and(
            eq(schema.browserStateArtifacts.workspaceId, input.workspaceId),
            eq(schema.browserStateArtifacts.id, session.artifactId),
          ),
        )
        .limit(1);
      if (
        !artifact ||
        artifact.sourceBrowserSessionId !== session.id ||
        artifact.purpose !== "private_checkpoint" ||
        artifact.state !== "available" ||
        artifact.encryptedDataKey === null
      ) {
        throw new BrowserSessionStateError(
          "BrowserSession private checkpoint authority is inconsistent",
        );
      }
      return {
        artifactId: artifact.id,
        sourceBrowserSessionId: artifact.sourceBrowserSessionId,
        objectKey: artifact.objectKey,
        encryptedDataKey: artifact.encryptedDataKey,
        format: artifact.format,
        artifactDigest: artifact.artifactDigest,
        contentDigest: artifact.contentDigest,
        manifestDigest: artifact.manifestDigest,
        sizeBytes: safeInteger(artifact.sizeBytes, "browser checkpoint artifact size"),
        materialization: BrowserRevisionMaterialization.parse(artifact.materialization),
        createdAt: artifact.createdAt.toISOString(),
      };
    },
    CONSISTENT_READ,
  );
}

/** Resolve an idempotency key before inspecting mutable placement. This keeps
 * a retried create bound to its original BrowserSession even if the source
 * session's active sandbox pointer has since changed. */
export async function findBrowserSessionControlRecordByOperation(
  db: Database,
  input: { accountId: string; workspaceId: string; operationId: string },
): Promise<BrowserSessionControlRecord | null> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) => {
      const operation = await loadOperation(scopedDb, input.workspaceId, input.operationId);
      if (!operation) return null;
      if (operation.resourceKind !== "browser_session") {
        throw new BrowserSessionOperationConflictError(
          "Interaction operation is bound to another resource",
        );
      }
      const [row] = await scopedDb
        .select()
        .from(schema.browserSessions)
        .where(
          and(
            eq(schema.browserSessions.accountId, input.accountId),
            eq(schema.browserSessions.workspaceId, input.workspaceId),
            eq(schema.browserSessions.id, operation.resourceId),
          ),
        )
        .limit(1);
      if (!row) throw new Error("BrowserSession operation references a missing resource");
      return await controlRecordFromRows(scopedDb, input.workspaceId, row, operation);
    },
    CONSISTENT_READ,
  );
}

async function controlRecordFromRows(
  db: Database,
  workspaceId: string,
  row: BrowserSessionRow,
  operation: InteractionOperationRow | null,
): Promise<BrowserSessionControlRecord> {
  const associations = await loadAssociations(db, workspaceId, [row.id]);
  const createdAssociations = associations.filter(
    (association) => association.relationship === "created",
  );
  if (createdAssociations.length !== 1) {
    // Row security hides the association when the chat that opened the browser
    // is private to someone else, so to this caller the browser doesn't exist.
    if (associations.length === 0) {
      throw new BrowserSessionNotFoundError("BrowserSession not found");
    }
    throw new Error("BrowserSession must have exactly one creation association");
  }
  return {
    session: browserSessionFromRows(row, associations),
    tokenGeneration: row.tokenGeneration,
    sourceSessionId: createdAssociations[0]!.sessionId,
    deviceWorkspaceId: row.deviceId ? (row.deviceWorkspaceId ?? row.workspaceId) : null,
    controllerHostSandboxGroupId: row.controllerHostSandboxGroupId,
    createOperationId: row.createOperationId,
    networkRouteAuthority: networkRouteAuthorityFromRow(row),
    operation: operation
      ? {
          operationId: operation.operationId,
          kind: operation.kind,
          state: operation.state,
          controllerGeneration: operation.controllerGeneration,
          actorSubjectId: operation.actorSubjectId,
        }
      : null,
  };
}

export function networkRouteAuthorityFromRow(
  row: BrowserSessionRow,
): BrowserSessionNetworkRouteAuthority | null {
  if (!row.networkRouteId) return null;
  if (!row.networkRouteVersion || !row.networkRouteConfiguration || !row.networkRouteConsistency) {
    throw new Error("BrowserSession network route is missing its pinned authority");
  }
  return {
    routeId: row.networkRouteId,
    routeVersion: row.networkRouteVersion,
    credentialVersion: row.networkRouteCredentialVersion,
    authorityDigest: row.networkRouteAuthorityDigest,
    configuration: NetworkRouteConfiguration.parse(row.networkRouteConfiguration),
    consistency: NetworkRouteConsistency.parse(row.networkRouteConsistency),
  };
}
