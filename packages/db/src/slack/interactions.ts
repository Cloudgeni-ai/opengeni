import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { probeSlackInteractionTenancy } from "../slack-routing";
import type { SlackInteraction, SlackInteractionInboxEntry } from "./installations";
import { mapSlackInteractionInbox } from "./interaction-inbox";
import {
  slackRowDate,
  slackRowNullableBoolean,
  slackRowNullableDate,
  slackRowNullableString,
  slackRowNumber,
  slackRowString,
} from "./row-values";

export type SlackBotUserLink = {
  id: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  slackTeamId: string;
  slackUserId: string;
  subjectId: string;
  linkedBySubjectId: string;
  /**
   * The exact Slack interaction id that durably claimed this identity's
   * one-time onboarding hint, or `null` when the hint has not been shown.
   */
  firstTaskHintInteractionId: string | null;
  /** When this person muted occasional update messages about new agents. */
  updatesMutedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Resolve, exactly once, whether one Slack interaction's acknowledgement
 * renders the one-time onboarding hint, and freeze that answer on the
 * interaction row.
 *
 * `slack_bot_post_operations` binds one operation id to one request digest that
 * covers the message text, so an acknowledgement re-rendered after a crash, a
 * lost provider response, or a replica race must produce the same bytes or the
 * ledger rejects it. Rendering therefore reads a frozen fact instead of asking
 * a mutable question: the first call decides, every later call replays the
 * stored decision, and unlinking plus relinking the Slack identity cannot flip
 * an acknowledgement that was already rendered.
 *
 * The per-identity claim row is the single source of truth and is replay-stable:
 * the frozen answer is exactly "this identity's one claim names THIS
 * interaction". At most one interaction per Slack identity per installation is
 * therefore granted the hint, whichever resolver wins the claim, and the freeze
 * is a separate compare-and-set whose losers read back the stored byte rather
 * than their own recomputed one. This is deliberately not one transaction: the
 * claim is a home-tenancy row and the freeze is a target-tenancy row, and one
 * transaction carries one RLS scope. Failure raises instead of degrading to "no
 * hint": a caller must never bind a post operation to text that depends on an
 * unresolved answer.
 */
export async function resolveSlackInteractionFirstTaskHint(
  db: Database,
  input: {
    /** HOME: the installation workspace that owns the identity link. */
    workspaceId: string;
    connectionId: string;
    slackUserId: string;
    interactionId: string;
    /**
     * TARGET: the workspace that owns the interaction row. Defaults to HOME,
     * which is what every caller means until routing exists.
     */
    interactionWorkspaceId?: string;
  },
): Promise<boolean> {
  const identityWorkspaceId = input.workspaceId;
  const interactionWorkspaceId = input.interactionWorkspaceId ?? input.workspaceId;

  // `slack_bot_user_links` is a HOME row and `slack_interactions` is a TARGET
  // row. One transaction carries one RLS scope, so this cannot be a single
  // scoped transaction once the two differ. It does not need to be: the
  // per-identity claim is itself the source of truth, and it is replay-stable.
  //
  // The frozen answer is `the identity's one claim names THIS interaction`. Two
  // resolvers of the same interaction therefore always agree, whichever wins the
  // claim; two resolvers of different interactions elect exactly one winner; and
  // a crash between the claim and the freeze re-derives the same answer on the
  // next call. Failure still raises rather than degrading to "no hint": a caller
  // must never bind a post operation to text that depends on an unresolved
  // answer.
  const frozen = await withWorkspaceRls(db, interactionWorkspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ firstTaskHint: schema.slackInteractions.firstTaskHint })
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, interactionWorkspaceId),
          eq(schema.slackInteractions.id, input.interactionId),
        ),
      )
      .limit(1);
    if (!row) throw new Error("Slack first-task hint requires a durable interaction row");
    return row.firstTaskHint;
  });
  if (frozen !== null) return frozen;

  const granted = await withWorkspaceRls(db, identityWorkspaceId, async (scopedDb) => {
    const claimed = await scopedDb
      .update(schema.slackBotUserLinks)
      .set({ firstTaskHintInteractionId: input.interactionId })
      .where(
        and(
          eq(schema.slackBotUserLinks.workspaceId, identityWorkspaceId),
          eq(schema.slackBotUserLinks.connectionId, input.connectionId),
          eq(schema.slackBotUserLinks.slackUserId, input.slackUserId),
          isNull(schema.slackBotUserLinks.firstTaskHintInteractionId),
        ),
      )
      .returning({ id: schema.slackBotUserLinks.id });
    if (claimed.length > 0) return true;
    // Lost the claim, or replaying after a crash between the claim and the
    // freeze. The claim itself says which it was.
    const [existing] = await scopedDb
      .select({
        firstTaskHintInteractionId: schema.slackBotUserLinks.firstTaskHintInteractionId,
      })
      .from(schema.slackBotUserLinks)
      .where(
        and(
          eq(schema.slackBotUserLinks.workspaceId, identityWorkspaceId),
          eq(schema.slackBotUserLinks.connectionId, input.connectionId),
          eq(schema.slackBotUserLinks.slackUserId, input.slackUserId),
        ),
      )
      .limit(1);
    return existing?.firstTaskHintInteractionId === input.interactionId;
  });

  return await withWorkspaceRls(db, interactionWorkspaceId, async (scopedDb) => {
    const [written] = await scopedDb
      .update(schema.slackInteractions)
      .set({ firstTaskHint: granted, updatedAt: sql`now()` })
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, interactionWorkspaceId),
          eq(schema.slackInteractions.id, input.interactionId),
          isNull(schema.slackInteractions.firstTaskHint),
        ),
      )
      .returning({ firstTaskHint: schema.slackInteractions.firstTaskHint });
    if (written) return written.firstTaskHint ?? granted;
    // Another resolver of this exact interaction froze first. It computed the
    // same predicate, but return the stored byte rather than a recomputed one so
    // the digest-bound post ledger can never see two answers.
    const [current] = await scopedDb
      .select({ firstTaskHint: schema.slackInteractions.firstTaskHint })
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, interactionWorkspaceId),
          eq(schema.slackInteractions.id, input.interactionId),
        ),
      )
      .limit(1);
    if (!current) throw new Error("Slack first-task hint requires a durable interaction row");
    return current.firstTaskHint ?? granted;
  });
}

export async function getOrCreateSlackInteraction(
  db: Database,
  input: Omit<
    SlackInteraction,
    | "id"
    | "initiatingSlackUserId"
    | "sessionReservationId"
    | "sessionId"
    | "lastDeliveredSessionEventSequence"
    | "deliveryClaimHolderId"
    | "deliveryClaimExpiresAt"
    | "deliveryAttemptCount"
    | "deliveryRetryAt"
    | "deliveryLastErrorCode"
    | "ackSlackMessageTs"
    // Owned by `resolveSlackInteractionFirstTaskHint`, never by the creator.
    | "firstTaskHint"
    | "routedWorkspaceLabel"
    // Owned by `bindSlackInteractionSession`, frozen with the bound session.
    | "sessionDefaultsLine"
    | "startMessageLine"
    | "slackAgentId"
    | "handoffFromSlackAgentId"
    | "lastInboundProviderEventId"
    | "lastInboundSlackUserId"
    | "progressCount"
    | "terminalDeliveryState"
    | "createdAt"
    | "updatedAt"
  > & {
    initiatingSlackUserId?: string | null;
    routedWorkspaceLabel?: string | null;
    slackAgentId?: string | null;
    handoffFromSlackAgentId?: string | null;
  },
): Promise<{ created: boolean; interaction: SlackInteraction }> {
  const outcome = await withRlsContext(db, input, async (scopedDb) => {
    const [created] = await scopedDb
      .insert(schema.slackInteractions)
      .values({
        ...input,
        initiatingSlackUserId: input.initiatingSlackUserId ?? null,
        routedWorkspaceLabel: input.routedWorkspaceLabel ?? null,
        slackAgentId: input.slackAgentId ?? null,
        handoffFromSlackAgentId: input.handoffFromSlackAgentId ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (created) {
      return {
        created: true,
        interaction: mapSlackInteraction(created),
      } as const;
    }
    const [existing] = await scopedDb
      .select()
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.connectionId, input.connectionId),
          eq(schema.slackInteractions.routeKey, input.routeKey),
        ),
      )
      .limit(1);
    return existing
      ? ({
          created: false,
          interaction: mapSlackInteraction(existing),
        } as const)
      : ({ created: false, interaction: null } as const);
  });
  if (outcome.interaction) {
    return { created: outcome.created, interaction: outcome.interaction };
  }
  // The route unique index is connection-global while the recovery SELECT above
  // runs under the intended tenancy. A thread that already belongs to another
  // workspace in this organization therefore conflicts without being visible
  // here. Re-probe the connection-global route and adopt the existing row's
  // tenancy: a mapped thread keeps the workspace it was created in.
  const probed = await probeSlackInteractionTenancy(db, {
    accountId: input.accountId,
    connectionId: input.connectionId,
    routeKey: input.routeKey,
  });
  const adopted = probed
    ? await getSlackInteractionById(db, {
        accountId: probed.accountId,
        workspaceId: probed.workspaceId,
        interactionId: probed.interactionId,
      })
    : null;
  if (!adopted) throw new Error("Slack route idempotency conflict could not be resolved");
  return { created: false, interaction: adopted };
}

/**
 * Connection-scoped thread continuation. `slack_interactions_route_uq` is
 * `(connection_id, route_key)`, so one Slack thread maps to exactly one
 * interaction across every workspace this installation can address. The
 * content-free tenancy probe resolves which workspace that is; the full row is
 * then read under that workspace's own RLS scope, so nothing is widened.
 *
 * `accountId` is the organization the caller is acting for, and the probe is
 * fenced on it: crossing workspaces within one organization is the whole point,
 * crossing organizations never is.
 */
export async function getSlackInteractionByConnectionRoute(
  db: Database,
  input: { accountId: string; connectionId: string; routeKey: string },
): Promise<SlackInteraction | null> {
  const probed = await probeSlackInteractionTenancy(db, input);
  if (!probed) return null;
  return await getSlackInteractionById(db, {
    accountId: probed.accountId,
    workspaceId: probed.workspaceId,
    interactionId: probed.interactionId,
  });
}

/**
 * Workspace-fenced route lookup.
 *
 * This is NOT the thread-continuation read: `slack_interactions_route_uq` is
 * `(connection_id, route_key)` and therefore connection-global, so a thread that
 * belongs to another workspace this installation can address is invisible here.
 * Use `getSlackInteractionByConnectionRoute` for continuation.
 */
export async function getSlackInteractionByRoute(
  db: Database,
  workspaceId: string,
  connectionId: string,
  routeKey: string,
): Promise<SlackInteraction | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, workspaceId),
          eq(schema.slackInteractions.connectionId, connectionId),
          eq(schema.slackInteractions.routeKey, routeKey),
        ),
      )
      .limit(1);
    return row ? mapSlackInteraction(row) : null;
  });
}

export async function getSlackInteractionById(
  db: Database,
  input: { accountId: string; workspaceId: string; interactionId: string },
): Promise<SlackInteraction | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
          eq(schema.slackInteractions.id, input.interactionId),
        ),
      )
      .limit(1);
    return row ? mapSlackInteraction(row) : null;
  });
}

/**
 * Resolve an already-durable Slack task to its canonical interaction.
 *
 * Client event ids are unique only inside one session, so this lookup also
 * fences the exact workspace and Slack connection. The reservation id is the
 * canonical Slack session identity both before and after binding; joining it
 * lets a retry repair a crash after the task committed but before the route was
 * bound. Two matches indicate a cross-session collision and fail closed rather
 * than choosing an arbitrary route.
 */
export async function getSlackInteractionByClientEventId(
  db: Database,
  workspaceId: string,
  connectionId: string,
  clientEventId: string,
): Promise<{ interaction: SlackInteraction; eventSessionId: string } | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select({
        interaction: schema.slackInteractions,
        eventSessionId: schema.sessionEvents.sessionId,
      })
      .from(schema.slackInteractions)
      .innerJoin(
        schema.sessionEvents,
        and(
          eq(schema.sessionEvents.workspaceId, schema.slackInteractions.workspaceId),
          eq(schema.sessionEvents.sessionId, schema.slackInteractions.sessionReservationId),
        ),
      )
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, workspaceId),
          eq(schema.slackInteractions.connectionId, connectionId),
          eq(schema.sessionEvents.clientEventId, clientEventId),
          eq(schema.sessionEvents.type, "user.message"),
        ),
      )
      .limit(2);
    if (rows.length > 1) {
      throw new Error("Slack client event id resolved to multiple canonical interactions");
    }
    const row = rows[0];
    if (!row) return null;
    return {
      interaction: mapSlackInteraction(row.interaction),
      eventSessionId: row.eventSessionId,
    };
  });
}

/** Exact bound session only: a child never inherits its root's Slack destination. */
export async function getSlackInteractionForSession(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<SlackInteraction | null> {
  return await withRlsContext(db, input, async (tx) => {
    const [row] = await tx
      .select({ interaction: schema.slackInteractions })
      .from(schema.slackInteractions)
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.accountId, schema.slackInteractions.accountId),
          eq(schema.sessions.workspaceId, schema.slackInteractions.workspaceId),
          eq(schema.sessions.id, schema.slackInteractions.sessionId),
        ),
      )
      .where(
        and(
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
          eq(schema.slackInteractions.sessionId, input.sessionId),
          sql`(
            ${schema.slackInteractions.visibility} <> 'private'
            or nullif(current_setting('opengeni.subject_id', true), '') is null
            or ${schema.slackInteractions.owningSubjectId} = nullif(current_setting('opengeni.subject_id', true), '')
            or ${schema.slackInteractions.owningSubjectId} = nullif(current_setting('opengeni.initiating_human_subject_id', true), '')
          )`,
        ),
      )
      .limit(1);
    return row ? mapSlackInteraction(row.interaction) : null;
  });
}

export async function getSlackInteractionSessionAccess(
  db: Database,
  workspaceId: string,
  rootSessionId: string,
): Promise<Pick<SlackInteraction, "owningSubjectId" | "visibility"> | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        owningSubjectId: schema.slackInteractions.owningSubjectId,
        visibility: schema.slackInteractions.visibility,
      })
      .from(schema.slackInteractions)
      .where(
        and(
          eq(schema.slackInteractions.workspaceId, workspaceId),
          eq(schema.slackInteractions.sessionReservationId, rootSessionId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

/**
 * The person a private Slack interaction (a bot DM or a private handoff)
 * reserved this session's root for, or null. Session authorization fences such
 * a session to that person, so the files it produces belong to them alone, as
 * an Only-me session's do. A session that does not exist yet is its own root,
 * which covers a Slack session that is about to be created on its reservation.
 */
export async function getSlackPrivateSessionOwnerSubjectId(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ owning_subject_id: string }>(
      scopedDb,
      sql`
        select slack.owning_subject_id
        from ${schema.slackInteractions} slack
        where slack.workspace_id = ${workspaceId}
          and slack.visibility = 'private'
          and slack.session_reservation_id = coalesce(
            (
              select session.root_session_id
              from ${schema.sessions} session
              where session.workspace_id = ${workspaceId}
                and session.id = ${sessionId}::uuid
            ),
            ${sessionId}::uuid
          )
        limit 1
      `,
    );
    return row?.owning_subject_id ?? null;
  });
}

export async function bindSlackInteractionSession(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId" | "owningSubjectId"> & {
    sessionId: string;
    /**
     * Written only by the bind that wins; a replayed bind of the same session
     * returns the line the first bind froze and never rewrites it.
     */
    startMessageLine?: string | null;
  },
): Promise<SlackInteraction | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.slackInteractions)
      .set({
        sessionId: input.sessionId,
        startMessageLine: input.startMessageLine ?? null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.owningSubjectId, input.owningSubjectId),
          eq(schema.slackInteractions.sessionReservationId, input.sessionId),
          isNull(schema.slackInteractions.sessionId),
        ),
      )
      .returning();
    if (row) return mapSlackInteraction(row);
    const [existing] = await scopedDb
      .select()
      .from(schema.slackInteractions)
      .where(eq(schema.slackInteractions.id, input.id))
      .limit(1);
    return existing?.sessionId === input.sessionId ? mapSlackInteraction(existing) : null;
  });
}

export async function rekeySlackInteractionRoute(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    routeKey: string;
    slackChannelId?: string;
    slackThreadTs: string;
    ackSlackMessageTs: string;
    repairUnacknowledgedPrivateShortcutDelivery?: boolean;
  },
): Promise<SlackInteraction | null> {
  return await withRlsContext(db, input, async (scopedDb) => {
    const repairableDelivery = sql`(
      ${schema.slackInteractions.ackSlackMessageTs} is null
      and ${schema.slackInteractions.visibility} = 'private'
      and ${schema.slackInteractions.triggeringProviderEventId} like 'shortcut:%'
      and ${schema.slackInteractions.terminalDeliveryState} = 'failed'
      and ${schema.slackInteractions.deliveryLastErrorCode} in ('channel_not_found', 'not_in_channel')
    )`;
    const [row] = await scopedDb
      .update(schema.slackInteractions)
      .set({
        routeKey: input.routeKey,
        ...(input.slackChannelId ? { slackChannelId: input.slackChannelId } : {}),
        slackThreadTs: input.slackThreadTs,
        ackSlackMessageTs: input.ackSlackMessageTs,
        ...(input.repairUnacknowledgedPrivateShortcutDelivery
          ? {
              terminalDeliveryState: sql`case when ${repairableDelivery} then 'open' else ${schema.slackInteractions.terminalDeliveryState} end`,
              deliveryClaimHolderId: sql`case when ${repairableDelivery} then null else ${schema.slackInteractions.deliveryClaimHolderId} end`,
              deliveryClaimExpiresAt: sql`case when ${repairableDelivery} then null else ${schema.slackInteractions.deliveryClaimExpiresAt} end`,
              deliveryAttemptCount: sql`case when ${repairableDelivery} then 0 else ${schema.slackInteractions.deliveryAttemptCount} end`,
              deliveryRetryAt: sql`case when ${repairableDelivery} then null else ${schema.slackInteractions.deliveryRetryAt} end`,
              deliveryLastErrorCode: sql`case when ${repairableDelivery} then null else ${schema.slackInteractions.deliveryLastErrorCode} end`,
            }
          : {}),
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
        ),
      )
      .returning();
    return row ? mapSlackInteraction(row) : null;
  });
}

/**
 * Free a thread's route key so another chat can take the thread over: a
 * handoff to another Slack agent, or a person naming a different agent in the
 * thread. The old chat keeps its channel and thread, so anything it still
 * delivers lands in the same thread; it just no longer receives new messages.
 *
 * Idempotent for one interaction: the retired key is derived from its id.
 */
export async function retireSlackInteractionRoute(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId" | "routeKey">,
  /**
   * Why the chat lost its thread. A hand-off retires to `:moved:<id>`, which
   * lets the same chat finish an interrupted hand-off; a person moving the
   * thread to another agent retires to `:switched:<id>`, which does not.
   */
  reason: "handoff" | "switch" = "handoff",
): Promise<SlackInteraction | null> {
  // Idempotent: a key that is already retired stays as it is.
  const alreadyRetired =
    input.routeKey.endsWith(`:moved:${input.id}`) ||
    input.routeKey.endsWith(`:switched:${input.id}`);
  const suffix = reason === "switch" ? `:switched:${input.id}` : `:moved:${input.id}`;
  const retiredKey = alreadyRetired ? input.routeKey : `${input.routeKey.slice(0, 200)}${suffix}`;
  return await withRlsContext(db, input, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.slackInteractions)
      .set({ routeKey: retiredKey, updatedAt: sql`now()` })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
        ),
      )
      .returning();
    return row ? mapSlackInteraction(row) : null;
  });
}

/** Remember the latest Slack message a chat was given and who sent it. */
export async function recordSlackInteractionInbound(
  db: Database,
  input: Pick<SlackInteraction, "id" | "accountId" | "workspaceId"> & {
    providerEventId: string;
    slackUserId: string;
  },
): Promise<void> {
  await withRlsContext(db, input, async (scopedDb) => {
    await scopedDb
      .update(schema.slackInteractions)
      .set({
        lastInboundProviderEventId: input.providerEventId,
        lastInboundSlackUserId: input.slackUserId,
      })
      .where(
        and(
          eq(schema.slackInteractions.id, input.id),
          eq(schema.slackInteractions.accountId, input.accountId),
          eq(schema.slackInteractions.workspaceId, input.workspaceId),
        ),
      );
  });
}

/**
 * The Slack event a turn is answering, by its `slack:<provider event id>`
 * client event id. A delivered user message has no `turn_id`; the turn points
 * back at it through `trigger_event_id`, so that is read first.
 *
 * `turnFound` is false only when the turn is unknown. A known turn started by
 * something other than a Slack message has a null `providerEventId`.
 */
export async function getSlackProviderEventIdForTurn(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<{ turnFound: boolean; providerEventId: string | null }> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [trigger] = await scopedDb
      .select({ clientEventId: schema.sessionEvents.clientEventId })
      .from(schema.sessionTurns)
      .leftJoin(
        schema.sessionEvents,
        and(
          eq(schema.sessionEvents.id, schema.sessionTurns.triggerEventId),
          eq(schema.sessionEvents.workspaceId, schema.sessionTurns.workspaceId),
          eq(schema.sessionEvents.sessionId, schema.sessionTurns.sessionId),
        ),
      )
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
          eq(schema.sessionTurns.sessionId, input.sessionId),
          eq(schema.sessionTurns.id, input.turnId),
        ),
      )
      .limit(1);
    if (trigger?.clientEventId?.startsWith("slack:")) {
      return { turnFound: true, providerEventId: trigger.clientEventId.slice("slack:".length) };
    }
    const [row] = await scopedDb
      .select({ clientEventId: schema.sessionEvents.clientEventId })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, input.workspaceId),
          eq(schema.sessionEvents.sessionId, input.sessionId),
          eq(schema.sessionEvents.turnId, input.turnId),
          sql`${schema.sessionEvents.clientEventId} like 'slack:%'`,
        ),
      )
      .orderBy(desc(schema.sessionEvents.sequence))
      .limit(1);
    const fromTurnId = row?.clientEventId ? row.clientEventId.slice("slack:".length) : null;
    return { turnFound: trigger !== undefined || fromTurnId !== null, providerEventId: fromTurnId };
  });
}

/** The inbox row of one Slack event, read under the installation's HOME tenancy. */
export async function getSlackInteractionInboxByProviderEvent(
  db: Database,
  home: { accountId: string; workspaceId: string },
  input: { connectionId: string; providerEventId: string },
): Promise<SlackInteractionInboxEntry | null> {
  return await withRlsContext(db, home, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.slackInteractionInbox)
      .where(
        and(
          eq(schema.slackInteractionInbox.connectionId, input.connectionId),
          eq(schema.slackInteractionInbox.providerEventId, input.providerEventId),
        ),
      )
      .limit(1);
    return row ? mapSlackInteractionInbox(row) : null;
  });
}

export type SlackThreadContextMessage = {
  slackUserId: string;
  slackMessageTs: string;
  text: string;
  hasFiles: boolean;
};

/** Numeric order of two Slack message timestamps (`seconds.micros`). */
export function compareSlackMessageTs(left: string, right: string): number {
  const [leftSeconds = "", leftFraction = ""] = left.split(".");
  const [rightSeconds = "", rightFraction = ""] = right.split(".");
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const seconds = order(leftSeconds.padStart(20, "0"), rightSeconds.padStart(20, "0"));
  if (seconds !== 0) return seconds;
  return order(leftFraction.padEnd(12, "0"), rightFraction.padEnd(12, "0"));
}

/**
 * The untagged messages people posted in one Slack thread since Opengeni was
 * last invoked there, oldest first.
 *
 * In channels an untagged thread reply never starts a turn; its signed inbox
 * row is the record. When someone next mentions the bot in that thread, this
 * read supplies those rows as context without a rate-limited Slack history
 * call. The walk goes back from `beforeMessageTs` and stops at the previous
 * mention (the last invocation), at rows older than `notBefore` (the
 * interaction's creation, whose own invocation already imported the earlier
 * thread), or at `limit` messages, reported as `truncated`. Rows carry HOME
 * tenancy, the installation that received them.
 */
export async function listSlackThreadMessagesSinceLastInvocation(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    connectionId: string;
    slackChannelId: string;
    slackThreadTs: string;
    beforeMessageTs: string;
    notBefore: Date;
    /**
     * The invoking mention's own inbox row time. Rows recorded after it are
     * never read, so a busy thread or a retried mention cannot push the
     * messages before it out of the read window.
     */
    notAfter: Date;
    limit: number;
  },
): Promise<{ messages: SlackThreadContextMessage[]; truncated: boolean }> {
  const limit = Math.max(1, Math.min(Math.floor(input.limit), 100));
  const rows = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb
        .select({
          triggerKind: schema.slackInteractionInbox.triggerKind,
          slackUserId: schema.slackInteractionInbox.slackUserId,
          slackMessageTs: schema.slackInteractionInbox.slackMessageTs,
          text: schema.slackInteractionInbox.text,
          hasFiles: schema.slackInteractionInbox.hasFiles,
        })
        .from(schema.slackInteractionInbox)
        .where(
          and(
            eq(schema.slackInteractionInbox.accountId, input.accountId),
            eq(schema.slackInteractionInbox.workspaceId, input.workspaceId),
            eq(schema.slackInteractionInbox.connectionId, input.connectionId),
            eq(schema.slackInteractionInbox.slackChannelId, input.slackChannelId),
            eq(schema.slackInteractionInbox.slackThreadTs, input.slackThreadTs),
            gte(schema.slackInteractionInbox.createdAt, input.notBefore),
            lte(schema.slackInteractionInbox.createdAt, input.notAfter),
            inArray(schema.slackInteractionInbox.triggerKind, ["thread_reply", "app_mention"]),
          ),
        )
        .orderBy(
          desc(schema.slackInteractionInbox.createdAt),
          desc(schema.slackInteractionInbox.id),
        )
        // Mentions interleave with replies, so read past the message limit to
        // find the boundary; anything beyond is reported as truncated.
        .limit(limit * 2 + 1),
  );
  const newestFirst = rows
    .filter((row) => compareSlackMessageTs(row.slackMessageTs, input.beforeMessageTs) < 0)
    .sort((left, right) => compareSlackMessageTs(right.slackMessageTs, left.slackMessageTs));
  const messages: SlackThreadContextMessage[] = [];
  let truncated = false;
  for (const row of newestFirst) {
    if (row.triggerKind === "app_mention") break;
    if (messages.length >= limit) {
      truncated = true;
      break;
    }
    messages.push({
      slackUserId: row.slackUserId,
      slackMessageTs: row.slackMessageTs,
      text: row.text,
      hasFiles: row.hasFiles,
    });
  }
  if (!truncated && messages.length === newestFirst.length && rows.length > limit * 2) {
    // The read window filled without reaching the previous mention.
    truncated = true;
  }
  return { messages: messages.reverse(), truncated };
}

export function mapSlackInteraction(
  row: typeof schema.slackInteractions.$inferSelect | Record<string, unknown>,
): SlackInteraction {
  return {
    id: slackRowString(row, "id", "id"),
    accountId: slackRowString(row, "accountId", "account_id"),
    workspaceId: slackRowString(row, "workspaceId", "workspace_id"),
    connectionId: slackRowString(row, "connectionId", "connection_id"),
    slackTeamId: slackRowString(row, "slackTeamId", "slack_team_id"),
    slackChannelId: slackRowString(row, "slackChannelId", "slack_channel_id"),
    slackThreadTs: slackRowString(row, "slackThreadTs", "slack_thread_ts"),
    routeKey: slackRowString(row, "routeKey", "route_key"),
    triggeringProviderEventId: slackRowString(
      row,
      "triggeringProviderEventId",
      "triggering_provider_event_id",
    ),
    initiatingSlackUserId: slackRowNullableString(
      row,
      "initiatingSlackUserId",
      "initiating_slack_user_id",
    ),
    owningSubjectId: slackRowString(row, "owningSubjectId", "owning_subject_id"),
    visibility: slackRowString(row, "visibility", "visibility") as SlackInteraction["visibility"],
    sessionReservationId: slackRowString(row, "sessionReservationId", "session_reservation_id"),
    sessionId: slackRowNullableString(row, "sessionId", "session_id"),
    lastDeliveredSessionEventSequence: slackRowNumber(
      row,
      "lastDeliveredSessionEventSequence",
      "last_delivered_session_event_sequence",
    ),
    deliveryClaimHolderId: slackRowNullableString(
      row,
      "deliveryClaimHolderId",
      "delivery_claim_holder_id",
    ),
    deliveryClaimExpiresAt: slackRowNullableDate(
      row,
      "deliveryClaimExpiresAt",
      "delivery_claim_expires_at",
    ),
    deliveryAttemptCount: slackRowNumber(row, "deliveryAttemptCount", "delivery_attempt_count"),
    deliveryRetryAt: slackRowNullableDate(row, "deliveryRetryAt", "delivery_retry_at"),
    deliveryLastErrorCode: slackRowNullableString(
      row,
      "deliveryLastErrorCode",
      "delivery_last_error_code",
    ),
    ackSlackMessageTs: slackRowNullableString(row, "ackSlackMessageTs", "ack_slack_message_ts"),
    firstTaskHint: slackRowNullableBoolean(row, "firstTaskHint", "first_task_hint"),
    routedWorkspaceLabel: slackRowNullableString(
      row,
      "routedWorkspaceLabel",
      "routed_workspace_label",
    ),
    sessionDefaultsLine: slackRowNullableString(
      row,
      "sessionDefaultsLine",
      "session_defaults_line",
    ),
    startMessageLine: slackRowNullableString(row, "startMessageLine", "start_message_line"),
    slackAgentId: slackRowNullableString(row, "slackAgentId", "slack_agent_id"),
    handoffFromSlackAgentId: slackRowNullableString(
      row,
      "handoffFromSlackAgentId",
      "handoff_from_slack_agent_id",
    ),
    lastInboundProviderEventId: slackRowNullableString(
      row,
      "lastInboundProviderEventId",
      "last_inbound_provider_event_id",
    ),
    lastInboundSlackUserId: slackRowNullableString(
      row,
      "lastInboundSlackUserId",
      "last_inbound_slack_user_id",
    ),
    progressCount: slackRowNumber(row, "progressCount", "progress_count"),
    terminalDeliveryState: slackRowString(
      row,
      "terminalDeliveryState",
      "terminal_delivery_state",
    ) as SlackInteraction["terminalDeliveryState"],
    createdAt: slackRowDate(row, "createdAt", "created_at"),
    updatedAt: slackRowDate(row, "updatedAt", "updated_at"),
  };
}
