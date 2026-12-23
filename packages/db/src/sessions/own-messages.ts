import type {
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
import { type SQL, and, asc, desc, eq, gt, inArray, not, or, sql } from "drizzle-orm";
import type { Database } from "../database";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import * as schema from "../schema";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";

type Person = { db: Database; workspaceId: string; sessionId: string; subjectId: string };

const turns = schema.sessionTurns;
const events = schema.sessionEvents;

/**
 * Reads a person's own messages in a chat, newest first.
 *
 * Theirs is what they submitted, also when they took over and sent an agent's
 * waiting message. What an agent submits for them is not, whatever surface it
 * came through.
 *
 * "Newest" is the order the chat accepted messages in. `position` is a place
 * in the queue, and `created_at` is each API server's own clock. A message the
 * person deleted before it ran does not count. One that ended without running
 * for any other reason (withdrawn for an edit or by a Stop, sender without
 * access) still counts as the newest, but gives no access. Only the chat's
 * first message may lack who submitted it; a later one that does could be
 * anyone's, so it too counts as the newest and gives none.
 */
function ownMessages({ db, workspaceId, sessionId, subjectId }: Person) {
  const accepted = and(
    eq(events.workspaceId, workspaceId),
    eq(events.sessionId, sessionId),
    eq(events.type, "turn.queued"),
  );
  // A chat's first message can lack `actor`; an agent's then names the agent.
  const own = and(
    eq(turns.initiatorKind, "subject"),
    eq(turns.initiatorSubjectId, subjectId),
    inArray(turns.source, ["user", "api"]),
    sql`coalesce(${turns.lineage}->>'actor',
      case when ${turns.initiatorContext} ? 'via' then 'agent_attempt' else 'human' end
    ) <> 'agent_attempt'`,
  );
  const first = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(accepted)
    .orderBy(asc(events.sequence))
    .limit(1);
  const isFirst = eq(events.sequence, first);
  const givesAccess = sql<boolean>`(
    (${turns.lineage}->>'actor' is not null or ${isFirst})
    and (${turns.startedAt} is not null or ${turns.status} not in ('cancelled', 'withdrawn_for_edit'))
  )`;
  // Walks the chat's messages back from the newest and stops at the first match.
  // Relies on a message and its `turn.queued` event being written together.
  const newest = async (match: SQL | undefined) => {
    const [row] = await db
      .select({
        id: turns.id,
        callEnd,
        givesAccess,
        delegations: turns.personalConnectionDelegations,
        accountBindings: turns.mcpAccountBindings,
        accountIntent: turns.connectionAccountIntent,
      })
      .from(events)
      .innerJoin(turns, and(eq(turns.workspaceId, workspaceId), eq(turns.id, events.turnId)))
      .where(
        and(
          accepted,
          eq(turns.sessionId, sessionId),
          match,
          sql`(${turns.status} = 'cancelled' and ${turns.cancelReason} = 'human_delete'
            and ${turns.cancelledBy} = ${subjectId} and ${turns.startedAt} is null) is not true`,
        ),
      )
      .orderBy(desc(events.sequence))
      .limit(1);
    if (!row) return null;
    const { delegations, givesAccess: gives, ...message } = row;
    return { ...message, delegations: gives ? delegations : null };
  };
  return { own, isFirst, givesAccess, newest };
}

/** The text a voice call leaves in the chat when it ends. */
const callEnd = sql<boolean>`(${turns.metadata} ? 'realtimeTailFlush')`;
const spokenRequest = sql<boolean>`(${turns.metadata} ? 'realtimeDelegation')`;

/**
 * The delegations of the person's latest own message in this chat, as a list
 * of one, or an empty list when it gives none. Only that message counts: if
 * they sent it without Your GitHub, nothing older is brought back.
 *
 * Until they write here themselves, the chat's first message counts with what
 * it was given for them: an agent can create the chat. The text a voice call
 * leaves when it ends is written by the server with the access of the call, so
 * it keeps that access only when their message before it gave it too.
 */
export async function latestOwnMessageDelegations(
  person: Person,
): Promise<McpPersonalConnectionDelegation[][]> {
  const { workspaceId, sessionId, subjectId } = person;
  const { own, isFirst, newest } = ownMessages(person);
  const latest = await newest(or(own, and(isFirst, eq(turns.initiatingHumanSubjectId, subjectId))));
  if (!latest) return [];
  const given = (message: typeof latest): McpPersonalConnectionDelegation[] => {
    if (message.delegations === null) return [];
    // One unreadable old snapshot must not stop this turn starting.
    try {
      return parsedPersonalConnectionDelegations(
        message.delegations,
        `session_turns:${workspaceId}:${sessionId}:own-github`,
      );
    } catch {
      console.warn(`[session-claim] skipped unreadable Your GitHub snapshot on turn ${message.id}`);
      return [];
    }
  };
  if (!latest.callEnd) return [given(latest)];
  const message = await newest(and(own, not(callEnd)));
  const messageGaveGitHub =
    !message ||
    given(message).some(
      (delegation) =>
        delegation.connectionType === "github_personal" && delegation.ownerSubjectId === subjectId,
    );
  return messageGaveGitHub ? [given(latest)] : [];
}

type CallAccounts = {
  personalConnectionDelegations: McpPersonalConnectionDelegation[];
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  connectionAccountIntent: ConnectionAccountIntent | null;
};

/**
 * The accounts a spoken request runs with: those of the newest message its
 * caller typed since the call began, or else those the call began with.
 *
 * When that message counts but gives no access, the newest one before it that
 * does decides instead, or else the call's start, and Your GitHub is left out.
 * Read under the chat's lock, so a message accepted before the request is seen.
 */
export async function callConnectionAccounts(
  person: Person & { realtimeId: string },
  callStart: CallAccounts,
): Promise<CallAccounts> {
  const { db, workspaceId, sessionId, realtimeId } = person;
  const began = db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.sessionId, sessionId),
        eq(events.type, "session.realtime.started"),
        sql`${events.payload}->>'realtimeId' = ${realtimeId}`,
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1);
  const { own, givesAccess, newest } = ownMessages(person);
  const typed = and(gt(events.sequence, began), own, not(callEnd), not(spokenRequest));
  const accountsOf = (message: Awaited<ReturnType<typeof newest>>): CallAccounts =>
    message
      ? {
          personalConnectionDelegations: parsedPersonalConnectionDelegations(
            message.delegations,
            `session_turns:${workspaceId}:${sessionId}:call`,
          ),
          mcpAccountBindings: parseAcceptedMcpAccountBindings(message.accountBindings),
          connectionAccountIntent: parseConnectionAccountIntent(message.accountIntent),
        }
      : callStart;
  const latest = await newest(typed);
  if (latest?.delegations !== null) return accountsOf(latest);
  const accounts = accountsOf(await newest(and(typed, givesAccess)));
  return {
    personalConnectionDelegations: accounts.personalConnectionDelegations.filter(
      ({ connectionType }) => connectionType !== "github_personal",
    ),
    mcpAccountBindings: accounts.mcpAccountBindings,
    // The choice cannot say "without Your GitHub", so work that continues this
    // request copies its accounts instead of resolving the choice again.
    connectionAccountIntent: null,
  };
}
