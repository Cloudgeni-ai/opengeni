import {
  CAPABILITY_SETUP_COMPLETED_NAME_MAX_CHARS,
  type CapabilitySetupContinuationSkipReason,
  ClaudeProviderAccountAuthoritySnapshotV1,
  type SessionEvent,
  type SessionNotificationPostedPayload,
  type SessionSystemUpdate,
  ToolAuthNeededPayload,
  XaiProviderAccountAuthoritySnapshotV1,
  capabilitySetupCompletedSummary,
  connectionCardNotice,
} from "@opengeni/contracts";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceSessionActivityRls } from "../database";
import { workspaceHasDecisionCardsTx } from "../decision-cards/read";
import { turnHuman } from "../inbox-execution-context";
import { parseAcceptedMcpAccountBindings } from "../mcp-account-bindings";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import {
  type AppendEventInput,
  appendSessionEvents,
  mutateAndAppendSessionEventsForTurnAttempt,
} from "./event-append";
import { addSessionSystemUpdateWithSourceMutation, mapSessionSystemUpdate } from "./system-updates";

export type EnqueueCapabilitySetupContinuationInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  capabilityId: string;
  /**
   * The capability's MCP endpoint. An agent's request to add a server
   * (custom_mcp_setup_request) posts its card before the capability exists, so
   * that card names the endpoint rather than a capability id.
   */
  endpointUrl?: string;
  /**
   * The card is a connected account's own notice (expired access, more access
   * a tool needs) rather than a capability card: find it by this connection.
   */
  connectionId?: string;
  /** The live catalog's name for the capability, shown to the agent. */
  capabilityName: string;
  /**
   * Whether the caller verified the capability's tools are in the chat (not
   * only assumed because the chat's tool list was too long to check).
   */
  toolsVerified: boolean;
  /** The authenticated person who finished setup. */
  requesterSubjectId: string;
  /**
   * Set by a card that found its setup already done: the card the caller
   * checked readiness against. Nothing is queued once a newer card replaced
   * it, or once the person has written since: when setup was finished isn't
   * known here, so their message may have come after it and carries on.
   */
  cardEventId?: string;
};

export type EnqueueCapabilitySetupContinuationResult =
  | {
      outcome: "queued" | "already_queued";
      update: SessionSystemUpdate;
      shouldWake: boolean;
      workflowWakeRevision: number | null;
      temporalWorkflowId: string | null;
      events: SessionEvent[];
    }
  | {
      outcome: "not_needed";
      reason: Extract<
        CapabilitySetupContinuationSkipReason,
        "no_card" | "later_message" | "not_requester" | "session_closed" | "not_ready"
      >;
    };

class CapabilitySetupContinuationNotNeeded extends Error {
  constructor(readonly reason: "later_message" | "not_requester" | "not_ready") {
    super(`capability setup continuation not needed: ${reason}`);
  }
}

/**
 * How old a card may be and still start its agent when its setup may have been
 * finished earlier: opening an old chat never starts one on a task the person
 * has likely moved on from.
 */
export const CAPABILITY_CARD_CONTINUES_FOR_MS = 24 * 60 * 60 * 1000;

/** The card's dedupe key: at most one continuation per posted card. */
export function capabilitySetupContinuationDedupeKey(cardEventId: string): string {
  return `capability-setup-continuation:${cardEventId}`;
}

/**
 * Wake the agent once after the person finished setup from the latest card it
 * posted for `capabilityId`. The caller has already checked that the
 * capability is usable in this chat. Nothing is sent when no such card exists,
 * when the request the card belongs to is someone else's, or when the person has
 * written since the card (their message carries on).
 *
 * In a workspace with decision cards, what they wrote before finishing setup on
 * the card doesn't matter: the agent may have answered it already, and it can't
 * know that setup is done since. A message sent in the same moment costs one turn
 * too many at most. A card that found its setup already done (`cardEventId`) can't
 * tell which came first, and one older than `CAPABILITY_CARD_CONTINUES_FOR_MS` may
 * be finished long ago, so a message still ends both.
 *
 * The update runs in the person's receiving context, exactly as their own next
 * message would.
 */
export async function enqueueCapabilitySetupContinuation(
  db: Database,
  input: EnqueueCapabilitySetupContinuationInput,
): Promise<EnqueueCapabilitySetupContinuationResult> {
  const read = await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scoped) => {
    const tx = scoped as unknown as Database;
    const [card] = await latestAuthCardTx(tx, input);
    if (!card) return { kind: "skip", reason: "no_card" } as const;
    // A newer card replaced the one the caller checked: its readiness was
    // never checked, so the caller checks again before anything is queued.
    if (input.cardEventId && card.id !== input.cardEventId)
      return { kind: "skip", reason: "not_ready" } as const;
    const [existing] = await tx
      .select()
      .from(schema.sessionSystemUpdates)
      .where(
        and(
          eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
          eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          eq(schema.sessionSystemUpdates.dedupeKey, capabilitySetupContinuationDedupeKey(card.id)),
        ),
      )
      .limit(1);
    if (existing) return { kind: "existing", update: mapSessionSystemUpdate(existing) } as const;
    const [session] = await tx
      .select({
        status: schema.sessions.status,
        contentArchiveState: schema.sessions.contentArchiveState,
        executionContextTurnId: schema.sessions.executionContextTurnId,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (!session || session.status === "cancelled" || session.contentArchiveState !== null) {
      return { kind: "skip", reason: "session_closed" } as const;
    }
    const messageEnds =
      input.cardEventId !== undefined ||
      Date.now() - card.occurredAt.getTime() > CAPABILITY_CARD_CONTINUES_FOR_MS ||
      !(await workspaceHasDecisionCardsTx(tx, input.workspaceId));
    if (messageEnds && (await userMessageAfterSequenceTx(tx, input, card.sequence))) {
      return { kind: "skip", reason: "later_message" } as const;
    }
    if (!session.executionContextTurnId) return { kind: "skip", reason: "not_requester" } as const;
    const [context] = await tx
      .select()
      .from(schema.sessionTurns)
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, session.executionContextTurnId),
        ),
      )
      .limit(1);
    // The continuation stands in for the requester's own "done", so it runs
    // on their receiving context: the person who made the request, or for a
    // request no person made (a host server's own key) that same principal.
    // Someone else finishing setup in a shared chat can simply say so.
    if (
      !context ||
      (turnHuman(context) ?? context.initiatorSubjectId) !== input.requesterSubjectId
    ) {
      return { kind: "skip", reason: "not_requester" } as const;
    }
    return { kind: "card", card, context, messageEnds } as const;
  });
  if (read.kind === "skip") return { outcome: "not_needed", reason: read.reason };
  if (read.kind === "existing") {
    return {
      outcome: "already_queued",
      update: read.update,
      shouldWake: false,
      workflowWakeRevision: null,
      temporalWorkflowId: null,
      events: [],
    };
  }
  const { card, context, messageEnds } = read;
  const human = turnHuman(context);
  // The receiving context's exact authority, as a goal continuation copies
  // its causal turn's: the claim then admits it into that context and
  // resolves the person's current accounts, including the one just set up.
  const personalConnectionDelegations = parsedPersonalConnectionDelegations(
    context.personalConnectionDelegations,
    `session_turns:${input.workspaceId}:${input.sessionId}:${context.id}`,
  );
  const xaiProviderAccountAuthoritySnapshot = XaiProviderAccountAuthoritySnapshotV1.parse(
    context.xaiProviderAccountAuthoritySnapshot,
  );
  const claudeProviderAccountAuthoritySnapshot = ClaudeProviderAccountAuthoritySnapshotV1.parse(
    context.claudeProviderAccountAuthoritySnapshot,
  );
  const name = input.capabilityName.trim().slice(0, CAPABILITY_SETUP_COMPLETED_NAME_MAX_CHARS);
  try {
    const result = await addSessionSystemUpdateWithSourceMutation(
      db,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        kind: "capability_setup_completed",
        classification: "success",
        sourceId: card.id,
        dedupeKey: capabilitySetupContinuationDedupeKey(card.id),
        summary: capabilitySetupCompletedSummary(name || input.capabilityId, input.toolsVerified),
        payload: {
          type: "capability_setup_completed",
          capabilityId: input.capabilityId,
          name: name || input.capabilityId.slice(0, CAPABILITY_SETUP_COMPLETED_NAME_MAX_CHARS),
          cardEventId: card.id,
        },
        lineage: {
          causalTurnId: context.id,
          ...(human && personalConnectionDelegations.length > 0
            ? { connectionAuthoritySubjectId: human }
            : {}),
          ...(human && xaiProviderAccountAuthoritySnapshot.scope === "user"
            ? { xaiAuthoritySubjectId: human }
            : {}),
          ...(human && claudeProviderAccountAuthoritySnapshot.scope === "user"
            ? { claudeAuthoritySubjectId: human }
            : {}),
        },
        personalConnectionDelegations,
        mcpAccountBindings: parseAcceptedMcpAccountBindings(context.mcpAccountBindings),
        xaiProviderAccountAuthoritySnapshot,
        claudeProviderAccountAuthoritySnapshot,
      },
      async () => undefined,
      {
        // Re-check under the session lock: a new receiving context committed
        // since the read wins over this continuation, and so does a message,
        // where one ends it, or a newer card than the one the caller checked.
        prepareSource: async (tx) => {
          const [locked] = await tx
            .select({ executionContextTurnId: schema.sessions.executionContextTurnId })
            .from(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .limit(1);
          if (messageEnds && (await userMessageAfterSequenceTx(tx, input, card.sequence))) {
            throw new CapabilitySetupContinuationNotNeeded("later_message");
          }
          if (input.cardEventId) {
            const [latest] = await latestAuthCardTx(tx, input);
            if (latest?.id !== card.id) throw new CapabilitySetupContinuationNotNeeded("not_ready");
          }
          if (locked?.executionContextTurnId !== context.id) {
            throw new CapabilitySetupContinuationNotNeeded("not_requester");
          }
        },
      },
    );
    if (result.reason === "session_cancelled") {
      return { outcome: "not_needed", reason: "session_closed" };
    }
    return {
      outcome: result.added ? "queued" : "already_queued",
      update: result.update,
      shouldWake: result.shouldWake,
      workflowWakeRevision: result.workflowWakeRevision,
      temporalWorkflowId: result.temporalWorkflowId,
      events: result.events,
    };
  } catch (error) {
    if (error instanceof CapabilitySetupContinuationNotNeeded) {
      return { outcome: "not_needed", reason: error.reason };
    }
    throw error;
  }
}

/** The latest card the continuation answers: a capability card, or an account's own. */
async function latestAuthCardTx(
  tx: Database,
  input: Pick<
    EnqueueCapabilitySetupContinuationInput,
    "workspaceId" | "sessionId" | "capabilityId" | "connectionId" | "endpointUrl"
  >,
): Promise<Array<{ id: string; sequence: number; payload: unknown; occurredAt: Date }>> {
  const capabilityCard = sql`${schema.sessionEvents.payload} -> 'capability' ->> 'id' = ${input.capabilityId}`;
  // The card keeps the address as the agent gave it; ignore case and a
  // trailing slash so the saved server's address still finds it.
  const setupRequestCard = input.endpointUrl
    ? sql`rtrim(lower(${schema.sessionEvents.payload} -> 'setupRequest' ->> 'endpointUrl'), '/') = rtrim(lower(${input.endpointUrl}), '/')`
    : null;
  return await tx
    .select({
      id: schema.sessionEvents.id,
      sequence: schema.sessionEvents.sequence,
      payload: schema.sessionEvents.payload,
      occurredAt: schema.sessionEvents.occurredAt,
    })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.type, "tool.auth_needed"),
        input.connectionId
          ? sql`${schema.sessionEvents.payload} ->> 'connectionId' = ${input.connectionId}`
          : setupRequestCard
            ? sql`(${capabilityCard} or ${setupRequestCard})`
            : capabilityCard,
      ),
    )
    .orderBy(desc(schema.sessionEvents.sequence))
    .limit(1);
}

/**
 * The latest auth notice this chat showed for one connected account, so the
 * caller can check the account now has what the notice asked for before it
 * continues the request. Null when the chat showed none.
 */
export async function latestConnectionAuthNotice(
  db: Database,
  input: { workspaceId: string; sessionId: string; connectionId: string },
): Promise<{ id: string; payload: Record<string, unknown> } | null> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scoped) => {
    const [card] = await latestAuthCardTx(scoped as unknown as Database, {
      ...input,
      capabilityId: "",
    });
    if (!card) return null;
    const payload =
      card.payload && typeof card.payload === "object" && !Array.isArray(card.payload)
        ? (card.payload as Record<string, unknown>)
        : {};
    return { id: card.id, payload };
  });
}

/**
 * The latest auth notice this chat showed for one capability, such as a
 * Connected Machine, with whom it asked, so the caller can
 * tell which request is still open, and for whom, before it clears that
 * request's wait. With `endpointUrl`, an agent's request to add that server
 * (posted before the capability existed) counts as the capability's card.
 * Null when the chat showed none.
 */
export async function latestCapabilityAuthNotice(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    capabilityId: string;
    endpointUrl?: string;
    /** Find the account's own card (a reconnect) instead of the capability's. */
    connectionId?: string;
  },
): Promise<{
  id: string;
  payload: Record<string, unknown>;
  /** When the card was posted. */
  occurredAt: string;
  /** The person whose turn posted it, or the chat's creator for a service turn. */
  askedBySubjectId: string;
  /** The notice keys the chat still waits on the person for. */
  awaitingConnectionKeys: string[];
} | null> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scoped) => {
    const tx = scoped as unknown as Database;
    const capabilityCard = sql`${schema.sessionEvents.payload} -> 'capability' ->> 'id' = ${input.capabilityId}`;
    // The same address match the continuation uses (latestAuthCardTx).
    const setupRequestCard = input.endpointUrl
      ? sql`rtrim(lower(${schema.sessionEvents.payload} -> 'setupRequest' ->> 'endpointUrl'), '/') = rtrim(lower(${input.endpointUrl}), '/')`
      : null;
    const [card] = await tx
      .select({
        id: schema.sessionEvents.id,
        payload: schema.sessionEvents.payload,
        occurredAt: schema.sessionEvents.occurredAt,
        initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      })
      .from(schema.sessionEvents)
      .leftJoin(schema.sessionTurns, eq(schema.sessionTurns.id, schema.sessionEvents.turnId))
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(schema.sessionEvents.type, "tool.auth_needed"),
          input.connectionId
            ? sql`${schema.sessionEvents.payload} ->> 'connectionId' = ${input.connectionId}`
            : setupRequestCard
              ? sql`(${capabilityCard} or ${setupRequestCard})`
              : capabilityCard,
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    if (!card) return null;
    const [session] = await tx
      .select({
        awaitingKeys: schema.sessions.awaitingConnectionKeys,
        createdBySubjectId: schema.sessions.createdBySubjectId,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    const payload =
      card.payload && typeof card.payload === "object" && !Array.isArray(card.payload)
        ? (card.payload as Record<string, unknown>)
        : {};
    return {
      id: card.id,
      payload,
      occurredAt: card.occurredAt.toISOString(),
      askedBySubjectId: card.initiatingHumanSubjectId ?? session?.createdBySubjectId ?? "",
      awaitingConnectionKeys: session?.awaitingKeys ?? [],
    };
  });
}

/**
 * Append events (a card's notice withdrawal) only while `card` is still the
 * chat's latest auth card for its capability, server or account, checked
 * under the chat's event lock: a request that read an older card never
 * clears the wait a newer card opened for the same thing.
 * With `ownCapabilityId` (an account's card that carries a capability, whose
 * notice is keyed by it), the card must also still be the latest for that
 * capability: a newer card for it, from another account, keeps its wait.
 */
export async function appendSessionEventsIfLatestAuthCard(
  db: Database,
  workspaceId: string,
  sessionId: string,
  card: {
    eventId: string;
    capabilityId: string;
    endpointUrl?: string;
    connectionId?: string;
    ownCapabilityId?: string;
  },
  inputs: AppendEventInput[],
): Promise<SessionEvent[]> {
  return await appendSessionEvents(db, workspaceId, sessionId, inputs, {
    onlyIf: async (tx) => {
      const [latest] = await latestAuthCardTx(tx, {
        workspaceId,
        sessionId,
        capabilityId: card.capabilityId,
        ...(card.endpointUrl ? { endpointUrl: card.endpointUrl } : {}),
        ...(card.connectionId ? { connectionId: card.connectionId } : {}),
      });
      if (latest?.id !== card.eventId) return false;
      if (!card.ownCapabilityId) return true;
      const [latestForCapability] = await latestAuthCardTx(tx, {
        workspaceId,
        sessionId,
        capabilityId: card.ownCapabilityId,
      });
      return latestForCapability?.id === card.eventId;
    },
  });
}

async function userMessageAfterSequenceTx(
  tx: Database,
  input: Pick<EnqueueCapabilitySetupContinuationInput, "workspaceId" | "sessionId">,
  sequence: number,
): Promise<boolean> {
  const [message] = await tx
    .select({ id: schema.sessionEvents.id })
    .from(schema.sessionEvents)
    .where(
      and(
        eq(schema.sessionEvents.workspaceId, input.workspaceId),
        eq(schema.sessionEvents.sessionId, input.sessionId),
        eq(schema.sessionEvents.type, "user.message"),
        gt(schema.sessionEvents.sequence, sequence),
      ),
    )
    .limit(1);
  return message !== undefined;
}

/**
 * A connection card's events with the notice that tells the person they are
 * needed (`connectionCardNotice`), after the card so the card stays first.
 */
export function withConnectionCardNotice<T extends { type: string; payload?: unknown }>(
  events: readonly T[],
): Array<T | { type: "session.notification.posted"; payload: SessionNotificationPostedPayload }> {
  return events.flatMap((event) => {
    if (event.type !== "tool.auth_needed") return [event];
    const parsed = ToolAuthNeededPayload.safeParse(event.payload);
    const notice = parsed.success ? connectionCardNotice(parsed.data) : null;
    return notice
      ? [event, { type: "session.notification.posted" as const, payload: notice }]
      : [event];
  });
}

/**
 * Append a capability card for the calling turn unless that turn already shows
 * a current card for the same capability (and, for a card that names the
 * machine it asks for, the same machine, and for a card with a purpose such as
 * the Chrome setup card, the same purpose). The lookup runs inside the attempt
 * write fence, which locks the session row, so parallel callers in one turn
 * cannot both append. Cards for other capabilities are never consulted.
 * Only the same kind of card counts: a first connection, or a reconnect of the
 * same connection. With `sinceLatestMessage`, a current card of any turn since
 * the person's latest message counts instead of only this turn's: repeated
 * requests do not stack cards while the person has not written, and a card
 * from before their latest message, which may be stale, is not reused. A chat
 * with no message from a person (a scheduled run) reuses only this turn's.
 */
export async function appendTurnCapabilityCardOnce(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  executionGeneration: number,
  attemptId: string,
  capabilityId: string,
  input: AppendEventInput,
  requestedSandboxId: string | null = null,
  options: { sinceLatestMessage?: boolean } = {},
): Promise<{ events: SessionEvent[]; accepted: boolean; existingEventId: string | null }> {
  let existingEventId: string | null = null;
  const payloadPurpose = (input.payload as { purpose?: unknown } | undefined)?.purpose;
  const purpose = typeof payloadPurpose === "string" ? payloadPurpose : "";
  const payloadText = (key: string) => {
    const value = (input.payload as Record<string, unknown> | undefined)?.[key];
    return typeof value === "string" ? value : "";
  };
  const scope = options.sinceLatestMessage
    ? sql`and coalesce(sequence > (
              select max(message.sequence) from session_events message
              where message.workspace_id = ${workspaceId}::uuid
                and message.session_id = ${sessionId}::uuid
                and message.type = 'user.message'
            ), turn_id = ${turnId}::uuid)`
    : sql`and turn_id = ${turnId}::uuid`;
  const result = await mutateAndAppendSessionEventsForTurnAttempt(
    db,
    workspaceId,
    sessionId,
    turnId,
    executionGeneration,
    attemptId,
    // The card needs the person: its notice reaches the inbox and the phone.
    withConnectionCardNotice([input]),
    {
      rowProjection: "event",
      mutate: async (tx) => {
        const [existing] = await rawRows<{ id: string }>(
          tx,
          sql`
          select id from session_events
          where workspace_id = ${workspaceId}::uuid
            and session_id = ${sessionId}::uuid
            ${scope}
            and type = 'tool.auth_needed'
            and duplicate_of_event_id is null
            and (turn_association is null or turn_association = 'current')
            and payload -> 'capability' ->> 'id' = ${capabilityId}
            and coalesce(payload ->> 'requestedSandboxId', '') = ${requestedSandboxId ?? ""}
            and coalesce(payload ->> 'purpose', '') = ${purpose}
            and coalesce(payload ->> 'reason', '') = ${payloadText("reason")}
            and coalesce(payload ->> 'connectionId', '') = ${payloadText("connectionId")}
          order by sequence
          limit 1
        `,
        );
        existingEventId = existing?.id ?? null;
        return existingEventId === null;
      },
    },
  );
  return {
    events: result.events,
    accepted: result.accepted || existingEventId !== null,
    existingEventId,
  };
}
