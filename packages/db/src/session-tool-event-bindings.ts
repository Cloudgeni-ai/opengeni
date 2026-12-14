import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { approvalIdentifier, McpConnectionAccountBindings } from "@opengeni/contracts";
import { loadVerifiedAttemptToolCatalogTx } from "./attempt-tool-catalogs";
import { type Database, withRlsContext } from "./database";
import { fromPostgresLosslessJson } from "./lossless-json";
import {
  connectorActionRequests as actions,
  sessionEvents as events,
  sessionTurns as turns,
} from "./schema";

type Match = {
  eventId: string;
  turnId: string;
  callId: string;
  toolName: string;
  connectionIndex: number;
  created: { id: string; sequence: number } | null;
};

/**
 * Match the host's connection pairs, not display metadata, against the exact
 * attempt that prepared a call. The caller must authorize session event reads.
 * No transcript, account, arguments or result bytes leave this read.
 */
export async function getSessionToolEventBindings(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    eventIds: string[];
    connections: { serverId: string; connectionId: string }[];
  },
): Promise<Match[]> {
  if (!input.eventIds.length || !input.connections.length) return [];
  return withRlsContext(db, input, async (tx) => {
    const scope = and(
      eq(events.accountId, input.accountId),
      eq(events.workspaceId, input.workspaceId),
      eq(events.sessionId, input.sessionId),
      eq(events.turnAssociation, "current"),
      isNull(events.duplicateOfEventId),
    );
    const fields = {
      id: events.id,
      turnId: events.turnId,
      attempt: events.turnAttemptId,
      generation: events.turnGeneration,
      sequence: events.sequence,
      callId: events.toolCallId,
      name: events.toolName,
      producer: events.producerId,
    };
    const requested = await tx
      .select({
        ...fields,
        type: events.type,
        approvalPayload: sql<unknown>`case when ${events.type} = 'session.requiresAction' then ${events.payload} end`,
        codec: events.payloadCodecVersion,
      })
      .from(events)
      .where(
        and(
          scope,
          inArray(events.id, input.eventIds),
          inArray(events.type, [
            "agent.toolCall.created",
            "agent.toolCall.output",
            "session.requiresAction",
          ]),
        ),
      );
    const candidates = requested.flatMap((e) => {
      if (!e.turnId || !e.attempt || !e.generation) return [];
      let ids: (string | null)[] = [e.callId];
      if (e.type === "session.requiresAction") {
        const data = fromPostgresLosslessJson(e.approvalPayload, e.codec) as {
          approvals?: unknown[];
        } | null;
        ids = Array.isArray(data?.approvals) ? data.approvals.map(approvalIdentifier) : [];
      }
      const unique = new Set<string | null>();
      const ambiguous = new Set<string | null>();
      for (const id of ids) {
        if (unique.has(id)) ambiguous.add(id);
        unique.add(id);
      }
      return ids
        .filter((id): id is string => !!id && Buffer.byteLength(id) <= 2048 && !ambiguous.has(id))
        .map((callId) => ({ event: e, turnId: e.turnId!, callId }));
    });
    if (!candidates.length) return [];
    const turnIds = [...new Set(candidates.map((c) => c.turnId))];
    const callIds = [...new Set(candidates.map((c) => c.callId))];
    const snapshots = await tx
      .select({ id: turns.id, bindings: turns.mcpAccountBindings })
      .from(turns)
      .where(
        and(
          eq(turns.workspaceId, input.workspaceId),
          eq(turns.sessionId, input.sessionId),
          inArray(turns.id, turnIds),
        ),
      );
    const routes = new Map(
      snapshots.map((t) => [t.id, McpConnectionAccountBindings.safeParse(t.bindings).data]),
    );
    // Use the partial call index, including on an output-only replay page.
    const calls = await tx
      .select({ ...fields, clientId: events.clientEventId })
      .from(events)
      .where(
        and(
          scope,
          sql`${events.type} in ('agent.toolCall.created', 'agent.toolCall.output') and ${events.toolCallId} is not null and octet_length(${events.toolCallId}) <= 2048`,
          eq(events.type, "agent.toolCall.created"),
          inArray(events.turnId, turnIds),
          inArray(events.toolCallId, callIds),
        ),
      );
    const requests = await tx
      .select({
        turnId: actions.turnId,
        callId: actions.approvalId,
        attempt: actions.creationAttemptId,
        generation: actions.creationExecutionGeneration,
        execution: actions.executionAttemptId,
        executionGeneration: actions.executionAttemptGeneration,
        serverId: actions.serverId,
        toolName: actions.toolName,
        connectionId: actions.connectionId,
      })
      .from(actions)
      .where(
        and(
          eq(actions.accountId, input.accountId),
          eq(actions.workspaceId, input.workspaceId),
          eq(actions.sessionId, input.sessionId),
          inArray(actions.turnId, turnIds),
          inArray(actions.approvalId, callIds),
        ),
      );
    // A replay page can span many large catalogs. Retain only the verified
    // identity fields needed on this page, never every tool schema.
    const identities = async (attemptId: string) => {
      const catalog = await loadVerifiedAttemptToolCatalogTx(tx, {
        workspaceId: input.workspaceId,
        attemptId,
      });
      if (
        !catalog ||
        catalog.accountId !== input.accountId ||
        catalog.workspaceId !== input.workspaceId ||
        catalog.sessionId !== input.sessionId ||
        catalog.attemptId !== attemptId
      )
        return null;
      return {
        turnId: catalog.turnId,
        executionGeneration: catalog.executionGeneration,
        entries: catalog.entries.map(({ identity, modelName, source }) => ({
          identity,
          modelName,
          source,
        })),
      };
    };
    const catalogs = new Map<string, Awaited<ReturnType<typeof identities>>>();
    const matches: Match[] = [];
    for (const { event, turnId, callId } of candidates) {
      const bindings = routes.get(turnId);
      if (
        !bindings?.some((b) =>
          input.connections.some(
            (c) => c.connectionId === b.connectionId && c.serverId === b.canonicalServerId,
          ),
        )
      )
        continue;
      const request = requests.find((r) => r.turnId === turnId && r.callId === callId);
      // Allowed calls need no ledger row. An approval or a result resumed
      // in another attempt must have one; never infer continuity by recency.
      if (event.type === "session.requiresAction" && !request) continue;
      const attempt = request?.attempt ?? event.attempt!;
      const generation = request?.generation ?? event.generation!;
      if (
        event.type !== "session.requiresAction" &&
        (event.attempt !== attempt || event.generation !== generation) &&
        !(
          event.type === "agent.toolCall.output" &&
          request?.execution === event.attempt &&
          request.executionGeneration === event.generation
        )
      )
        continue;
      const origins = calls.filter(
        (c) =>
          c.turnId === turnId &&
          c.callId === callId &&
          c.attempt === attempt &&
          c.generation === generation,
      );
      const origin = origins[0];
      if (
        origins.length > 1 ||
        (!origin && event.type !== "session.requiresAction") ||
        (origin && origin.sequence > event.sequence)
      )
        continue;
      if (event.type === "agent.toolCall.created" && origin?.id !== event.id) continue;
      // A resumed programmatic operation settles as its original producer.
      // An unrelated output with that id must not acquire a binding on replay
      // merely because the operation has since started in the same attempt.
      if (
        event.type === "agent.toolCall.output" &&
        origin?.clientId === `opengeni:codemode-tool-call-created:${callId}` &&
        (!origin.producer || event.producer !== origin.producer)
      )
        continue;
      if (!catalogs.has(attempt)) catalogs.set(attempt, await identities(attempt));
      const catalog = catalogs.get(attempt);
      if (!catalog || catalog.turnId !== turnId || catalog.executionGeneration !== generation)
        continue;
      const entries = catalog.entries.filter(
        (entry) =>
          (!origin || entry.modelName === origin.name) &&
          (!request ||
            (entry.identity.serverId === request.serverId &&
              entry.identity.toolName === request.toolName)),
      );
      const entry = entries[0];
      if (entries.length !== 1 || entry?.source !== "mcp") continue;
      const route = bindings.find((b) => b.serverId === entry.identity.serverId);
      if (!route || (request && request.connectionId !== route.connectionId)) continue;
      const connectionIndex = input.connections.findIndex(
        (c) => c.serverId === route.canonicalServerId && c.connectionId === route.connectionId,
      );
      if (connectionIndex >= 0)
        matches.push({
          eventId: event.id,
          turnId,
          callId,
          toolName: entry.identity.toolName,
          connectionIndex,
          created: origin ? { id: origin.id, sequence: origin.sequence } : null,
        });
    }
    return matches;
  });
}
