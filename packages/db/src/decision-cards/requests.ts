import {
  CONNECTION_CARD_NOTICE_PREFIX,
  type DecisionCardPriority,
  type DecisionCardPriorityReason,
  type DecisionCardRequestKind,
  decisionCardRequestKind,
  type SessionAvatar,
  ToolAuthNeededPayload,
} from "@opengeni/contracts";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceSubjectRls } from "../database";
import {
  getInboxItem,
  type InboxItemRow,
  listInboxItems,
  updateInboxItemAttention,
} from "../inbox";
import {
  decisionRequestPriorities,
  sessionEvents,
  sessionHumanInputRequests,
  sessions,
} from "../schema";
import { readableApprovalToolName } from "../session-input-wait-reason";
import { anyOf } from "../sql-arrays";
import { approvalBody, approvalKey, approvalTitle, readApprovalsAboutTx } from "./approval-titles";
import { DecisionCardNotFoundError } from "./errors";
import { compareInStack, decisionRequestAlerts, type StackScope } from "./order";
import { cardsTurnedOn, type DecisionStackEntry, readDecisionStack } from "./read";

// Questions a turn waits on, tool approvals, access an agent waits for and
// goals paused for the person stand in the same stack as decision cards
// (docs/decision-cards.md). Each stays the one record it is, an open inbox
// item, and settles where it always did; only its priority is kept here (2234).

/** Work stands still until the person acts. */
export const DEFAULT_REQUEST_PRIORITY: DecisionCardPriority = 3;

/** Someone who wrote or answered in a chat this recently is working with it. */
const IN_THE_CHAT_MINUTES = 30;

/** What access is for when the agent gave no reason: true whether it stands still or went on. */
function accessWithoutReason(toolName: string | null | undefined): string {
  const tried = readableApprovalToolName(toolName);
  return tried === UNNAMED_TOOL
    ? "Something the agent tried in this chat needs it."
    : `The agent needs it for “${tried}”, which it tried in this chat.`;
}
const UNNAMED_TOOL = readableApprovalToolName(null);

/** Whom a request's own number counts for. */
export const EVERYONE = "";

/** Which request, as the inbox names it. */
export type StackRequestRef = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  kind: DecisionCardRequestKind;
  sourceKey: string;
};

/** An open request as it stands in one person's stack. */
export type StackRequestRow = StackRequestRef & {
  /** The inbox item's id. */
  id: string;
  /** Which of the call's questions this is, when an MCP server asks. */
  round: number | null;
  title: string;
  /** What the person reads instead, where the title alone says too little or not in their words. */
  personTitle?: string;
  body: string;
  /** What the person reads instead: how the first message starts, where a chat is to be started. */
  personBody?: string;
  /** When a question stops waiting; null when it doesn't. */
  decideBy: string | null;
  sessionTitle: string | null;
  sessionAvatar: SessionAvatar | null;
  agentId: string | null;
  /** Whether only its owner can see the chat. */
  sessionPrivate: boolean;
  priority: DecisionCardPriority;
  priorityByPerson: boolean;
  priorityReason: DecisionCardPriorityReason | null;
  awayUntil: string | null;
  eventSequence: number | null;
  createdAt: string;
  updatedAt: string;
};

/** What the person's open inbox asks of them in these workspaces, in no order. */
export async function listStackRequests(
  db: Database,
  person: StackScope,
  workspaceIds: ReadonlySet<string>,
): Promise<StackRequestRow[]> {
  if (workspaceIds.size === 0) return [];
  const byWorkspace = new Map<
    string,
    Array<{ item: InboxItemRow; kind: DecisionCardRequestKind }>
  >();
  for (const item of await listInboxItems(db, person)) {
    const kind = decisionCardRequestKind(item);
    if (!kind || !workspaceIds.has(item.workspaceId)) continue;
    byWorkspace.set(item.workspaceId, [
      ...(byWorkspace.get(item.workspaceId) ?? []),
      { item, kind },
    ]);
  }
  const found: StackRequestRow[] = [];
  for (const [workspaceId, asked] of byWorkspace) {
    found.push(...(await readRequests(db, { ...person, workspaceId }, asked)));
  }
  return found;
}

/** The number a request stands at for one person: their own, an agent's, or `otherwise`. */
export function chosenRequestPriority(
  given: ReadonlyArray<typeof decisionRequestPriorities.$inferSelect>,
  subjectId: string,
  otherwise: DecisionCardPriority,
): Pick<StackRequestRow, "priority" | "priorityByPerson" | "priorityReason"> {
  const chosen =
    given.find((each) => each.subjectId === subjectId) ??
    given.find((each) => each.subjectId === EVERYONE);
  return {
    priority: chosen?.priority ?? otherwise,
    priorityByPerson: chosen?.byPerson ?? false,
    priorityReason:
      chosen?.because && chosen.agentSessionId
        ? { agentSessionId: chosen.agentSessionId, because: chosen.because }
        : null,
  };
}

async function readRequests(
  db: Database,
  person: StackScope & { workspaceId: string },
  asked: ReadonlyArray<{ item: InboxItemRow; kind: DecisionCardRequestKind }>,
): Promise<StackRequestRow[]> {
  const { accountId, workspaceId, subjectId } = person;
  const chatIds = [...new Set(asked.map(({ item }) => item.sessionId))];
  const questionIds = asked.flatMap(({ item, kind }) =>
    kind === "question" ? [item.sourceKey] : [],
  );
  const accessNotices = asked.flatMap(({ item, kind }) =>
    kind === "access" && item.eventSequence !== null
      ? [{ sessionId: item.sessionId, sequence: item.eventSequence }]
      : [],
  );
  const waitingApprovals = asked.flatMap(({ item, kind }) =>
    kind === "approval" ? [{ sessionId: item.sessionId, approvalId: item.sourceKey }] : [],
  );
  const { chats, priorities, questions, accessCards, approvals } = await withWorkspaceSubjectRls(
    db,
    workspaceId,
    subjectId,
    async (tx) => ({
      chats: await tx
        .select({
          id: sessions.id,
          title: sessions.title,
          avatar: sessions.avatar,
          agentId: sessions.agentId,
          visibility: sessions.visibility,
        })
        .from(sessions)
        .where(
          and(
            eq(sessions.workspaceId, workspaceId),
            anyOf(sessions.id, chatIds),
            isNull(sessions.archivedAt),
            isNull(sessions.contentArchiveState),
          ),
        ),
      priorities: await tx
        .select()
        .from(decisionRequestPriorities)
        .where(
          and(
            eq(decisionRequestPriorities.workspaceId, workspaceId),
            anyOf(decisionRequestPriorities.sessionId, chatIds),
            anyOf(decisionRequestPriorities.subjectId, [EVERYONE, subjectId]),
          ),
        ),
      questions:
        questionIds.length === 0
          ? []
          : await tx
              .select({
                id: sessionHumanInputRequests.id,
                expiresAt: sessionHumanInputRequests.expiresAt,
              })
              .from(sessionHumanInputRequests)
              .where(
                and(
                  eq(sessionHumanInputRequests.workspaceId, workspaceId),
                  anyOf(sessionHumanInputRequests.id, questionIds),
                ),
              ),
      // The card in the chat is written right before its notice.
      accessCards:
        accessNotices.length === 0
          ? []
          : await tx
              .select({
                sessionId: sessionEvents.sessionId,
                sequence: sessionEvents.sequence,
                payload: sessionEvents.payload,
              })
              .from(sessionEvents)
              .where(
                and(
                  eq(sessionEvents.workspaceId, workspaceId),
                  eq(sessionEvents.type, "tool.auth_needed"),
                  or(
                    ...accessNotices.map((notice) =>
                      and(
                        eq(sessionEvents.sessionId, notice.sessionId),
                        eq(sessionEvents.sequence, notice.sequence - 1),
                      ),
                    ),
                  ),
                ),
              ),
      approvals: await readApprovalsAboutTx(tx, workspaceId, waitingApprovals),
    }),
  );
  const chatById = new Map(chats.map((chat) => [chat.id, chat]));
  const expiry = new Map(questions.map((question) => [question.id, question.expiresAt]));
  /**
   * What the agent asks access for, and why, in its own words when it gave a reason.
   * "Connected Machine" is the catalogue's name for what the person calls their computer.
   * One that is named is connected already, and only waits for its owner's permission.
   */
  const accessAbout = (item: InboxItemRow): { body: string; personTitle?: string } => {
    const card = accessCards.find(
      (each) =>
        each.sessionId === item.sessionId && each.sequence + 1 === (item.eventSequence ?? 0),
    );
    const read = ToolAuthNeededPayload.safeParse(card?.payload);
    const { capability, purpose, requestedSandboxId, setupRequest, toolName } = read.data ?? {};
    const computer = requestedSandboxId ? "Let agents use your computer" : "Connect your computer";
    return {
      ...(capability?.id === "api:connected-machine"
        ? { personTitle: purpose === "chrome" ? "Connect your Chrome" : computer }
        : {}),
      body: (capability ?? setupRequest)?.rationale.trim() || accessWithoutReason(toolName),
    };
  };
  return asked.flatMap(({ item, kind }) => {
    const chat = chatById.get(item.sessionId);
    if (!chat) return [];
    const given = priorities.filter(
      (each) =>
        each.sessionId === item.sessionId &&
        each.requestKind === kind &&
        each.sourceKey === item.sourceKey,
    );
    const about = approvals.get(approvalKey(item.sessionId, item.sourceKey));
    return [
      {
        id: item.id,
        accountId,
        workspaceId,
        sessionId: item.sessionId,
        kind,
        sourceKey: item.sourceKey,
        round: item.serverQuestion?.round ?? null,
        title: item.title,
        ...(kind === "approval"
          ? {
              personTitle: approvalTitle(item.title, about),
              personBody: approvalBody(item.body, about),
            }
          : {}),
        ...(kind === "access" ? accessAbout(item) : { body: item.body }),
        decideBy: expiry.get(item.sourceKey)?.toISOString() ?? null,
        sessionTitle: chat.title,
        sessionAvatar: chat.avatar,
        agentId: chat.agentId,
        sessionPrivate: chat.visibility === "user_private",
        ...chosenRequestPriority(given, subjectId, DEFAULT_REQUEST_PRIORITY),
        awayUntil: item.snoozedUntil,
        eventSequence: item.eventSequence,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      },
    ];
  });
}

/**
 * What a stack shows of these requests. A paused goal says no more than what
 * its chat already asks, with a card (`cardChats`) or a request, so then it is
 * left out. A Skill change is no reason why a goal stands still.
 */
export function requestsInStack(
  requests: readonly StackRequestRow[],
  cardChats: readonly string[],
): StackRequestRow[] {
  const asking = new Set([
    ...cardChats,
    ...requests.flatMap((each) =>
      each.kind === "goal_paused" || each.kind === "skill_change" ? [] : [each.sessionId],
    ),
  ]);
  return requests.filter((each) => each.kind !== "goal_paused" || !asking.has(each.sessionId));
}

/** Something that waits in a stack: a card, or a request. */
export type StackItem = Pick<
  StackRequestRow,
  | "id"
  | "sessionId"
  | "sessionPrivate"
  | "priority"
  | "priorityByPerson"
  | "decideBy"
  | "awayUntil"
  | "createdAt"
> &
  ({ card: DecisionStackEntry; request: null } | { card: null; request: StackRequestRow });

/** Everything that waits for the person in one workspace, from the top. */
export async function readStackItems(
  db: Database,
  scope: StackScope & { workspaceId: string },
): Promise<StackItem[]> {
  const [cards, requests] = await Promise.all([
    readDecisionStack(db, scope),
    listStackRequests(db, scope, new Set([scope.workspaceId])),
  ]);
  const cardChats = cards.flatMap((card) => (card.kind === "decision" ? [card.sessionId] : []));
  return [
    ...cards.map((card) => ({ ...card, id: card.cardId, card, request: null })),
    ...requestsInStack(requests, cardChats).map((request) => ({ ...request, card: null, request })),
  ].sort(compareInStack);
}

/** One open request of the person's by its inbox item; null when it is settled or not theirs. */
export async function getStackRequest(
  db: Database,
  person: StackScope & { workspaceId: string; id: string },
): Promise<StackRequestRow | null> {
  const item = await getInboxItem(db, { ...person, itemId: person.id });
  if (item?.status !== "open" || item.workspaceId !== person.workspaceId) return null;
  const open = await listStackRequests(db, person, new Set([person.workspaceId]));
  return open.find((request) => request.id === person.id) ?? null;
}

/** Choose a request's priority for one person, or for everyone it asks (`subjectId` null). */
export async function setStackRequestPriorityInTransaction(
  tx: Database,
  request: StackRequestRef,
  choice: {
    subjectId: string | null;
    priority: DecisionCardPriority;
    /** The person's own choice; otherwise an agent's, which never replaces theirs. */
    byPerson: boolean;
    reason: DecisionCardPriorityReason | null;
  },
): Promise<void> {
  const { priority, byPerson } = choice;
  const values = {
    priority,
    byPerson,
    because: choice.reason?.because ?? null,
    agentSessionId: choice.reason?.agentSessionId ?? null,
    updatedAt: new Date(),
  };
  await tx
    .insert(decisionRequestPriorities)
    .values({
      accountId: request.accountId,
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      requestKind: request.kind,
      sourceKey: request.sourceKey,
      subjectId: choice.subjectId ?? EVERYONE,
      ...values,
    })
    .onConflictDoUpdate({
      target: [
        decisionRequestPriorities.workspaceId,
        decisionRequestPriorities.sessionId,
        decisionRequestPriorities.requestKind,
        decisionRequestPriorities.sourceKey,
        decisionRequestPriorities.subjectId,
      ],
      set: values,
      ...(byPerson ? {} : { setWhere: sql`not ${decisionRequestPriorities.byPerson}` }),
    });
}

/** The person's own handling of a request: put it away, bring it back or choose its priority. */
export async function updateStackRequest(
  db: Database,
  person: StackScope,
  request: StackRequestRow,
  change: {
    awayUntil?: Date | null | undefined;
    priority?: DecisionCardPriority | undefined;
    dismissed?: boolean | undefined;
  },
): Promise<void> {
  const { priority, awayUntil, dismissed } = change;
  if (priority !== undefined) {
    await withWorkspaceSubjectRls(db, request.workspaceId, person.subjectId, (tx) =>
      setStackRequestPriorityInTransaction(tx, request, {
        subjectId: person.subjectId,
        priority,
        byPerson: true,
        reason: null,
      }),
    );
  }
  if (awayUntil === undefined && !dismissed) return;
  const theirs = await updateInboxItemAttention(db, {
    ...person,
    itemId: request.id,
    ...(awayUntil === undefined ? {} : { snoozedUntil: awayUntil?.toISOString() ?? null }),
    ...(dismissed ? { dismissed } : {}),
  });
  if (!theirs) throw new DecisionCardNotFoundError();
}

/**
 * Whether a queued phone alert about a question, an approval or an account to
 * connect goes out. Without decision cards it always does. With them it follows
 * the stack's one rule (`decisionRequestAlerts`): by the most pressing of what the
 * event asks, and by whether the person wrote, answered or decided something in
 * that chat, or the one that started it, lately. Only an app action's approval
 * records who decided it; another counts as the person's.
 */
export async function requestAlertStands(
  db: Database,
  input: { workspaceId: string; subjectId: string; sessionId: string; sequence: number },
): Promise<boolean> {
  const { workspaceId, subjectId, sessionId } = input;
  const lately = sql`now() - make_interval(mins => ${IN_THE_CHAT_MINUTES})`;
  return await withWorkspaceSubjectRls(
    db,
    workspaceId,
    subjectId,
    async (tx) => {
      const [found] = await rawRows<{ priority: DecisionCardPriority | null; there: boolean }>(
        tx,
        sql`select
            (select max(coalesce(theirs.priority, agents.priority, ${DEFAULT_REQUEST_PRIORITY}))::integer
              from (
                select 'question' as kind, event.payload #>> '{request,id}' as source_key
                where event.type = 'session.humanInput.requested'
                union all
                select 'approval', approval.value ->> 'id'
                from jsonb_array_elements(case when jsonb_typeof(event.payload -> 'approvals') = 'array'
                  then event.payload -> 'approvals' else '[]'::jsonb end) approval
                where event.type in ('session.requiresAction', 'session.approval.waiting')
                union all
                select 'access', event.payload ->> 'key'
                where event.type = 'session.notification.posted'
                  and starts_with(event.payload ->> 'key', ${CONNECTION_CARD_NOTICE_PREFIX})
              ) asked
              left join ${decisionRequestPriorities} theirs
                on theirs.workspace_id = event.workspace_id and theirs.session_id = event.session_id
                  and theirs.request_kind = asked.kind and theirs.source_key = asked.source_key
                  and theirs.subject_id = ${subjectId}
              left join ${decisionRequestPriorities} agents
                on agents.workspace_id = event.workspace_id and agents.session_id = event.session_id
                  and agents.request_kind = asked.kind and agents.source_key = asked.source_key
                  and agents.subject_id = ${EVERYONE}) as priority,
            exists (
              select 1 from sessions chat
              where chat.workspace_id = event.workspace_id and chat.id = event.session_id and (
                exists (
                  select 1 from session_turns turn
                  where turn.workspace_id = chat.workspace_id
                    and turn.session_id in (chat.id, chat.root_session_id)
                    and turn.initiator_kind = 'subject' and turn.source in ('user', 'api')
                    and turn.surface is distinct from 'agent'
                    and turn.initiator_subject_id = ${subjectId}
                    and turn.created_at > ${lately}
                ) or exists (
                  select 1 from ${sessionHumanInputRequests} answered
                  where answered.workspace_id = chat.workspace_id
                    and answered.session_id in (chat.id, chat.root_session_id)
                    and answered.responded_by = ${subjectId} and answered.responded_at > ${lately}
                ) or exists (
                  select 1 from session_events decided
                  where decided.workspace_id = chat.workspace_id
                    and decided.session_id in (chat.id, chat.root_session_id)
                    and decided.type = 'user.approvalDecision' and decided.occurred_at > ${lately}
                    -- Opengeni itself refused the call.
                    and decided.payload -> 'refusal' is null
                    and not exists (
                      select 1 from connector_action_requests action
                      where action.workspace_id = decided.workspace_id
                        and action.session_id = decided.session_id
                        and action.decision_event_id = decided.id
                        and action.decision_by_subject_id is distinct from ${subjectId}
                    )
                )
              )
            ) as there
          from session_events event
          join workspaces on workspaces.id = event.workspace_id
          where event.workspace_id = ${workspaceId}::uuid and event.session_id = ${sessionId}::uuid
            and event.sequence = ${input.sequence}::integer and ${cardsTurnedOn}`,
      );
      if (!found || found.priority === null) return true;
      return decisionRequestAlerts(found.priority, found.there);
    },
    undefined,
    "none",
  );
}

/**
 * Whether the question or approval an event asks for is still unanswered: the
 * question is pending, or one of the event's approvals has no decision yet.
 * Anything else, and an event this person can't see, counts as waiting.
 */
export async function requestStillWaits(
  db: Database,
  input: { workspaceId: string; subjectId: string; sessionId: string; sequence: number },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) => {
      const [found] = await rawRows<{ waits: boolean }>(
        tx,
        sql`select case replace(event.type, 'session.approval.waiting', 'session.requiresAction')
              when 'session.humanInput.requested' then not exists (
                select 1 from ${sessionHumanInputRequests} request
                where request.workspace_id = event.workspace_id
                  and request.session_id = event.session_id
                  and request.id::text = event.payload #>> '{request,id}'
                  and request.status <> 'pending')
              when 'session.requiresAction' then
                jsonb_typeof(event.payload -> 'approvals') is distinct from 'array'
                or event.payload -> 'approvals' = '[]'::jsonb
                or exists (
                  select 1 from jsonb_array_elements(case
                    when jsonb_typeof(event.payload -> 'approvals') = 'array'
                    then event.payload -> 'approvals' else '[]'::jsonb end) approval
                  where not exists (
                    select 1 from session_events decided
                    where decided.workspace_id = event.workspace_id
                      and decided.session_id = event.session_id
                      and decided.sequence > event.sequence
                      and decided.type = 'user.approvalDecision'
                      and decided.payload ->> 'approvalId' = approval.value ->> 'id'))
              else true end as waits
          from session_events event
          where event.workspace_id = ${input.workspaceId}::uuid
            and event.session_id = ${input.sessionId}::uuid
            and event.sequence = ${input.sequence}::integer`,
      );
      return found?.waits ?? true;
    },
    undefined,
    "none",
  );
}
