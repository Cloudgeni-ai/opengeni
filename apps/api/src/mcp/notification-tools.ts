// Reaching the person the calling turn works for. A notification is a session event:
// it stays in the timeline, reaches webhook subscribers, opens an item in the
// person's inbox and, when new, alerts their phones. Posting the same key again
// updates that item in place without a new alert; once the person dismissed it,
// changed content opens it again and an unchanged repeat stays dismissed (the
// database decides, and notify_user reports which). Agents can withdraw their own
// notifications and, as the person allows, tidy others' or look after the whole
// inbox (see, snooze and dismiss any item) — but never answer a question or
// decide an approval on the person's behalf.
//
// An agent can also notify another member of its workspace, when that member
// allows other people's agents to (per workspace, off by default). It shows
// them who it came from: the person the session works for.
import {
  agentNotificationOrigin,
  DecisionCardDraft,
  CONNECTION_CARD_NOTICE_PREFIX,
  isConnectionCardNoticeKey,
  NOTIFICATION_BODY_MAX_CHARS,
  NOTIFICATION_FACT_LABEL_MAX_CHARS,
  NOTIFICATION_FACT_VALUE_MAX_CHARS,
  NOTIFICATION_FACTS_MAX,
  NOTIFICATION_LINK_LABEL_MAX_CHARS,
  NOTIFICATION_SUBTITLE_MAX_CHARS,
  NOTIFICATION_TITLE_MAX_CHARS,
  FIRST_PARTY_TOOL_UNLISTED_META_KEY,
  NotificationKey,
  SessionNotificationPostedPayload,
  SessionNotificationWithdrawnPayload,
  type AccessGrant,
} from "@opengeni/contracts";
import { hasPermission, type ApiRouteDeps } from "@opengeni/core";
import {
  countWebhookDeliveriesForEvent,
  dismissInboxNotification,
  getInboxTidyPolicy,
  getManagedUserByEmail,
  readInboxNoticeOutcome,
  readWorkspacePeople,
  workspacePersonId,
  type WorkspacePerson,
  getMemberNotificationsAllowed,
  getSession,
  getSessionInboxRecipient,
  getSessionTitles,
  listInboxItems,
  listWorkspaceMembers,
  updateInboxItemAttention,
  type InboxItemRow,
  type InboxNoticeOutcome,
} from "@opengeni/db";
import { appendAndPublishEvents, appendAndPublishTurnEventsFenced } from "@opengeni/events";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { DecisionCardNotices } from "./decision-card-tool";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";

type JsonResult = (value: unknown) => {
  content: { type: "text"; text: string }[];
};

type AttemptClaims = {
  callerTurnId: string;
  callerExecutionGeneration: number;
  callerAttemptId: string;
};

export type RegisterNotificationToolsInput = {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  sessionId: string;
  authorize: () => Promise<void>;
  /** The calling attempt; notifications are fenced to it. */
  attempt: () => AttemptClaims;
  json: JsonResult;
  /**
   * This chat's cards, when they replace its notifications. `notify_user` and
   * `notification_withdraw` then stay callable without being listed, because
   * earlier text or a Skill can still name them: what they post is a card.
   */
  cards?: (() => DecisionCardNotices) | undefined;
};

/** Questions, approvals and paused goals wait on the person; replies and notes don't. */
function needsPerson(item: InboxItemRow): boolean {
  return item.kind === "question" || item.kind === "approval" || item.kind === "goal_paused";
}

/** Whether `ancestorId` is `sessionId` or one of the sessions above it (bounded). */
async function isSelfOrAncestor(
  deps: ApiRouteDeps,
  workspaceId: string,
  ancestorId: string,
  sessionId: string,
): Promise<boolean> {
  let current: string | null = sessionId;
  for (let depth = 0; current && depth < 12; depth += 1) {
    if (current === ancestorId) return true;
    current = (await getSession(deps.db, workspaceId, current))?.parentSessionId ?? null;
  }
  return false;
}

type Member = { subjectId: string; label: string; personId: string };

/**
 * The workspace's members, each with the person id and name tools show
 * (readWorkspacePeople). A member without a known name is shown by their id.
 */
async function workspaceMembers(deps: ApiRouteDeps, workspaceId: string) {
  const members = await listWorkspaceMembers(deps.db, workspaceId);
  const people = await readWorkspacePeople(
    deps.db,
    workspaceId,
    members.map((member) => member.subjectId),
  ).catch(() => new Map<string, WorkspacePerson>());
  return members.map((member) => {
    const person = people.get(member.subjectId);
    const personId = person?.personId ?? workspacePersonId(member.subjectId);
    return {
      subjectId: member.subjectId,
      subjectLabel: member.subjectLabel?.trim() || null,
      label: person?.name ?? (member.subjectLabel?.trim() || personId),
      personId,
    };
  });
}

/**
 * The workspace member a `recipient` names: their person id (as tools show
 * it), their email, or their name (case-insensitive). Null when it names
 * nobody in the workspace, or more than one person.
 */
export async function resolveMember(
  deps: ApiRouteDeps,
  workspaceId: string,
  recipient: string,
): Promise<Member | null> {
  const members = await workspaceMembers(deps, workspaceId);
  const wanted = recipient.trim();
  const lowered = wanted.toLowerCase();
  const toMember = (member: (typeof members)[number]): Member => ({
    subjectId: member.subjectId,
    label: member.label,
    personId: member.personId,
  });
  const one = (found: typeof members) => (found.length === 1 ? toMember(found[0]!) : null);
  const byPersonId = one(members.filter((member) => member.personId === wanted));
  if (byPersonId) return byPersonId;
  // Integrations and older results may still pass the subject itself.
  const bySubject = members.find((member) => member.subjectId === wanted);
  if (bySubject) return toMember(bySubject);
  if (wanted.includes("@")) {
    const userId = await getManagedUserByEmail(deps.db, wanted).catch(() => null);
    const byEmail = userId
      ? members.find((member) => member.subjectId === `user:${userId}`)
      : members.find((member) => member.subjectLabel?.toLowerCase() === lowered);
    if (byEmail) return toMember(byEmail);
  }
  return one(
    members.filter(
      (member) =>
        member.subjectLabel?.toLowerCase() === lowered || member.label.toLowerCase() === lowered,
    ),
  );
}

/**
 * A failed lookup gives the agent exact recipients it can retry with, when its
 * grant may already read the workspace's members (`workspace:read`, like the
 * member-list API). A narrower grant keeps the plain refusal.
 */
export async function requireMember(
  deps: ApiRouteDeps,
  grant: Pick<AccessGrant, "workspaceId" | "permissions">,
  recipient: string,
): Promise<Member> {
  const member = await resolveMember(deps, grant.workspaceId, recipient);
  if (member) return member;
  const unresolved = `${recipient} is not a member of this workspace (or the name matches more than one member).`;
  if (!hasPermission(grant.permissions, "workspace:read")) {
    throw new ToolArgumentError(`${unresolved} Use their email.`);
  }
  const members = await workspaceMembers(deps, grant.workspaceId);
  const choices = members.map(
    (each) => `- ${JSON.stringify(each.label)}: recipient=${JSON.stringify(each.personId)}`,
  );
  throw new ToolArgumentError(
    `${unresolved} ` +
      "Retry with the exact recipient ID of the intended member below.\n" +
      (choices.length > 0
        ? `Workspace members:\n${choices.join("\n")}`
        : "No workspace members are available."),
  );
}

/**
 * How a person is named to other members (readWorkspacePeople): their
 * account's or product-sent name, else their member name, else their email.
 */
export async function personLabel(
  deps: ApiRouteDeps,
  workspaceId: string,
  subjectId: string,
): Promise<string> {
  const people = await readWorkspacePeople(deps.db, workspaceId, [subjectId]);
  return people.get(subjectId)?.name ?? "A teammate";
}

/**
 * An agent's own notification key. Connection-card keys belong to the chat's
 * connection cards, which mark it as needing the person until they are done,
 * so an agent can neither set nor clear that state through them.
 */
export function agentNotificationKey(key: string): string {
  const parsed = NotificationKey.parse(key);
  if (isConnectionCardNoticeKey(parsed))
    throw new ToolArgumentError(
      `Notification keys starting with "${CONNECTION_CARD_NOTICE_PREFIX}" are reserved for connection cards. Use another key.`,
    );
  return parsed;
}

function invalidNotification(issue: { path: PropertyKey[]; message: string } | undefined) {
  return new ToolArgumentError(
    `Invalid notification${issue ? ` (${issue.path.join(".") || "input"}): ${issue.message}` : ""}`,
  );
}

/** Why a post reached nobody, for the agent that made it; null when it did reach someone. */
function undelivered(target: string | null, outcome: InboxNoticeOutcome | null) {
  if (target === null) return { undeliveredReason: "no_human_recipient" };
  if (outcome === "still_dismissed") {
    return {
      undeliveredReason: "dismissed_unchanged",
      note: "They dismissed this notification and nothing in it changed, so it stays dismissed and they were not alerted.",
    };
  }
  if (outcome === "filed_late") {
    return {
      undeliveredReason: "newer_run_posted",
      note: "A newer run of this schedule has already posted its notification, so this one was filed under it and they were not alerted.",
    };
  }
  if (outcome === null) {
    return {
      undeliveredReason: "not_in_inbox",
      note: "It is in this session's timeline, but it did not reach their inbox.",
    };
  }
  return null;
}

// Seen only by an agent that searches for the replaced tool by its exact name.
const NOTIFY_AS_CARD =
  "decision_card replaces this tool in this chat: post a card with it, kind fyi for news. A call here still works. It posts your notification as an FYI card under the same key, without a phone alert; urgency time_sensitive, or another member as recipient, still sends a notification.";
const WITHDRAW_AS_CARD =
  "decision_card (action withdraw) replaces this tool in this chat. A call here still works: it takes back the FYI card or notification you posted under this key.";

const notifyUserInput = {
  title: z.string().trim().min(1).max(NOTIFICATION_TITLE_MAX_CHARS),
  subtitle: z.string().trim().max(NOTIFICATION_SUBTITLE_MAX_CHARS).optional(),
  message: z.string().trim().max(NOTIFICATION_BODY_MAX_CHARS).default(""),
  facts: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(NOTIFICATION_FACT_LABEL_MAX_CHARS),
        value: z.string().trim().min(1).max(NOTIFICATION_FACT_VALUE_MAX_CHARS),
      }),
    )
    .max(NOTIFICATION_FACTS_MAX)
    .optional(),
  link: z
    .object({
      url: z.string().trim().max(2000).describe("An https URL outside this session."),
      label: z.string().trim().min(1).max(NOTIFICATION_LINK_LABEL_MAX_CHARS),
    })
    .optional(),
  key: z
    .string()
    .max(120)
    .optional()
    .describe("Stable id for this notification, e.g. 'migration' or 'report-ready'."),
  urgency: z.enum(["normal", "time_sensitive"]).default("normal"),
  recipient: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe(
      "Another workspace member to notify, by person id, email or name. Omit to notify the person you work for.",
    ),
};

const notificationWithdrawInput = {
  key: z.string().min(1).max(120),
  recipient: z.string().trim().min(1).max(320).optional(),
};

const inboxTidyInput = {
  dismissItemIds: z.array(z.string().uuid()).max(50).default([]),
  snooze: z
    .array(
      z.object({
        itemId: z.string().uuid(),
        until: z.string().datetime({ offset: true }).describe("ISO time to hide the item until"),
      }),
    )
    .max(50)
    .default([]),
  unsnoozeItemIds: z.array(z.string().uuid()).max(50).default([]),
};

export function registerNotificationTools(input: RegisterNotificationToolsInput): void {
  const { server, deps, grant, sessionId, authorize, attempt, json, cards } = input;
  const replaced = cards && { _meta: { [FIRST_PARTY_TOOL_UNLISTED_META_KEY]: true } };

  const appendOwn = async (
    events: Array<{ type: string; payload: unknown }>,
  ): Promise<{ id: string | null; outcome: InboxNoticeOutcome | null }> => {
    const claims = attempt();
    let outcome: InboxNoticeOutcome | null = null;
    const appended = await appendAndPublishTurnEventsFenced(
      deps.db,
      deps.bus,
      grant.workspaceId,
      sessionId,
      claims.callerTurnId,
      claims.callerExecutionGeneration,
      claims.callerAttemptId,
      events as Parameters<typeof appendAndPublishTurnEventsFenced>[7],
      undefined,
      {
        rowProjection: "event",
        mutate: async () => true,
        // What the inbox made of the post, read in the transaction that wrote it.
        project: async (tx, _fence, inserted) => {
          outcome = null;
          const posted = inserted.find((event) => event.type === "session.notification.posted");
          if (posted) outcome = await readInboxNoticeOutcome(tx, posted.id);
        },
      },
    );
    if (!appended.accepted) {
      throw new ToolRefusal("The calling turn was replaced before the notification committed.");
    }
    return { id: appended.events[0]?.id ?? null, outcome };
  };

  server.registerTool(
    "notify_user",
    {
      ...replaced,
      description: cards
        ? NOTIFY_AS_CARD
        : [
            "Notify the person who owns this session: it goes to their inbox and, when new, to their phone. It always links back to this point in this session, so never add a link to the session yourself.",
            "Use it sparingly, for something they would want to know while away: a long task finished, a result is ready, or you are blocked on them. Questions and approvals already reach them; don't duplicate those.",
            "Write it like a good phone notification. title: what happened, a few words ('Release 2.4 is live'). subtitle (optional): what it's about ('Billing service'). message (optional): one or two short sentences or up to four '- ' bullets; **bold**, `code` and [links](https://…) render in the inbox and become plain text on the lock screen. facts (optional): up to four short label/value pairs for the numbers that matter ('Tests' / '412 passed'). link (optional): one https place outside the session worth opening, such as a pull request or dashboard. Keep secrets out.",
            "Give each notification a stable key: posting the same key again updates it in place without a new alert (for progress such as '7 of 10 done'). If they dismissed it, changed content brings it back and alerts them again, and an unchanged repeat stays dismissed. urgency time_sensitive breaks through Focus on their phone; use it only for what cannot wait. Withdraw it with notification_withdraw when it no longer applies.",
            "recipient (optional): notify another member of this workspace instead, by their person id (as another tool result gave it), email or name. They see who it came from (the person this session works for). It only reaches people who allow other members' agents to notify them; otherwise you get an error saying so. Don't retry then: tell the person you work for.",
          ].join(" "),
      inputSchema: notifyUserInput,
    },
    async ({ title, subtitle, message, facts, link, key, urgency, recipient }) => {
      await authorize();
      const resolvedKey = agentNotificationKey(key ?? `n-${crypto.randomUUID().slice(0, 8)}`);
      const owner = await getSessionInboxRecipient(
        deps.db,
        grant.workspaceId,
        sessionId,
        attempt().callerTurnId,
      );
      let member: Member | null = null;
      if (recipient) {
        // Only a session that works for a person can speak for them to others.
        if (!owner) {
          throw new ToolRefusal(
            "This session works for no person, so it cannot notify other members of the workspace.",
          );
        }
        member = await requireMember(deps, grant, recipient);
        if (member.subjectId === owner.subjectId) {
          member = null;
        } else if (
          !(await getMemberNotificationsAllowed(deps.db, {
            workspaceId: grant.workspaceId,
            subjectId: member.subjectId,
          }))
        ) {
          throw new ToolRefusal(
            `${member.label} hasn't allowed other people's agents to notify them in this workspace. They can turn it on in their inbox settings; until then, tell the person you work for instead.`,
          );
        }
      }
      const target = member?.subjectId ?? owner?.subjectId ?? null;
      const existing = target
        ? (
            await listInboxItems(deps.db, {
              accountId: grant.accountId,
              subjectId: target,
            })
          ).find(
            (item) =>
              item.sessionId === sessionId &&
              item.kind === "notification" &&
              item.sourceKey === resolvedKey,
          )
        : undefined;
      // An old notification still open under this key is updated where it is.
      if (cards && owner && !member && urgency === "normal" && !existing) {
        const card = DecisionCardDraft.safeParse({
          kind: "fyi",
          title,
          body: [subtitle, message].filter(Boolean).join("\n\n"),
          facts: facts ?? [],
          link: link ?? null,
        });
        if (!card.success) throw invalidNotification(card.error.issues[0]);
        const outcome = await cards().post(owner.subjectId, resolvedKey, card.data);
        // In a shared chat the key may hold another person's card. That stays
        // theirs, and this person is notified as before.
        if (outcome !== "not_theirs") {
          return json({
            ok: true,
            key: resolvedKey,
            ...(outcome === "still_dismissed"
              ? { delivered: false, ...undelivered(owner.subjectId, outcome) }
              : {
                  delivered: true,
                  note: "Posted as an FYI card. Use decision_card for the next.",
                }),
            updatedInPlace: outcome === "updated",
          });
        }
      }
      const parsed = SessionNotificationPostedPayload.safeParse({
        key: resolvedKey,
        title,
        ...(subtitle ? { subtitle } : {}),
        body: message,
        ...(facts && facts.length > 0 ? { facts } : {}),
        ...(link ? { link } : {}),
        urgency,
        replaced: Boolean(existing),
        ...(member && owner
          ? {
              recipientSubjectId: member.subjectId,
              sender: {
                subjectId: owner.subjectId,
                label: await personLabel(deps, grant.workspaceId, owner.subjectId),
              },
            }
          : {}),
        // Recorded on the event so integrations can deliver it themselves.
        ...(target === null ? { undeliveredReason: "no_human_recipient" as const } : {}),
        // Written by the agent, whatever its key looks like: hosts tell an
        // agent's own notices from Opengeni's by this, never by the key.
        origin: agentNotificationOrigin(),
      });
      if (!parsed.success) throw invalidNotification(parsed.error.issues[0]);
      const payload = parsed.data;
      const { id: postedEventId, outcome } = await appendOwn([
        { type: "session.notification.posted", payload },
      ]);
      // It says more now than the FYI card posted under this key before.
      if (cards && owner && !member) await cards().withdraw(resolvedKey, owner.subjectId);
      // No person owns this session (a key or service started it): Opengeni
      // notifies nobody itself, but an integration subscribed to notifications
      // through a webhook receives it and delivers it. Runs of an ownerless
      // scheduled task are not offered this tool at all.
      const handedToIntegration =
        target === null && postedEventId
          ? (await countWebhookDeliveriesForEvent(deps.db, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              eventId: postedEventId,
            })) > 0
          : false;
      const missed = undelivered(target, outcome);
      return json({
        ok: true,
        key: resolvedKey,
        // Handed off is not proof a person got it, and not a failure either.
        ...(handedToIntegration
          ? {
              handedToIntegration: true,
              note: "No person owns this session, so no one was notified directly. The notification was handed to the integration that delivers this workspace's notifications; don't retry it or report it as failed.",
            }
          : {
              delivered: missed === null,
              ...missed,
            }),
        ...(member ? { recipient: member.label, recipientId: member.personId } : {}),
        updatedInPlace: outcome === "updated",
      });
    },
  );

  server.registerTool(
    "notification_withdraw",
    {
      ...replaced,
      description: cards
        ? WITHDRAW_AS_CARD
        : "Withdraw a notification this session posted (by its key) once it no longer applies, for example when you are no longer blocked. It leaves the inbox and phone of everyone it reached; pass recipient to withdraw only the copy sent to that member.",
      inputSchema: notificationWithdrawInput,
    },
    async ({ key, recipient }) => {
      await authorize();
      let recipientSubjectId: string | undefined;
      if (recipient) {
        const member = await resolveMember(deps, grant.workspaceId, recipient);
        // Someone who has since left can still have their copy withdrawn by id.
        recipientSubjectId = member?.subjectId ?? recipient;
      }
      const payload = SessionNotificationWithdrawnPayload.parse({
        key: agentNotificationKey(key),
        ...(recipientSubjectId ? { recipientSubjectId } : {}),
      });
      await appendOwn([{ type: "session.notification.withdrawn", payload }]);
      if (cards && !recipient) await cards().withdraw(payload.key);
      return json({ ok: true, key: payload.key });
    },
  );

  server.registerTool(
    "inbox_tidy",
    {
      description:
        "See and look after the inbox of the person this session works for. Lists the open items you may manage: by default the agent notifications from this session and sessions under it; every session's notifications when the person lets any agent tidy; and, when the person gives agents full access, every open item (questions, approvals, paused goals, replies and notifications) with its session, so you can keep them up to date. Pass dismissItemIds to dismiss items that are done, stale or duplicated, snooze to hide items until a time, and unsnoozeItemIds to bring snoozed ones back. Dismissing a question or approval only clears it from the inbox; its session still waits. Never answer a question or decide an approval for the person: tell them, and they settle it.",
      inputSchema: inboxTidyInput,
    },
    async ({ dismissItemIds, snooze, unsnoozeItemIds }) => {
      await authorize();
      // The person whose message started this turn, as for notify_user: a
      // shared chat's other members never reach its owner's inbox.
      const owner = await getSessionInboxRecipient(
        deps.db,
        grant.workspaceId,
        sessionId,
        attempt().callerTurnId,
      );
      if (!owner) {
        return json({ ok: true, items: [], dismissed: [], snoozed: [], unsnoozed: [] });
      }
      const scope = { accountId: grant.accountId, subjectId: owner.subjectId };
      const policy = await getInboxTidyPolicy(deps.db, scope);
      const fullAccess = policy === "full_access";
      const allowed = async (item: InboxItemRow): Promise<boolean> => {
        if (fullAccess) return true;
        if (item.kind !== "notification") return false;
        // A connection card waits on the person as an approval does.
        if (isConnectionCardNoticeKey(item.sourceKey)) return false;
        if (policy === "any_agent") return true;
        return (
          item.workspaceId === grant.workspaceId &&
          (await isSelfOrAncestor(deps, grant.workspaceId, sessionId, item.sessionId))
        );
      };
      const items = await listInboxItems(deps.db, scope);
      const manageable: InboxItemRow[] = [];
      for (const item of items) if (await allowed(item)) manageable.push(item);
      const find = (itemId: string) => manageable.find((candidate) => candidate.id === itemId);
      const dismissed: string[] = [];
      for (const itemId of dismissItemIds) {
        const item = find(itemId);
        if (!item) continue;
        if (item.kind !== "notification") {
          // Clears it from the inbox only; the question or approval stays open in its session.
          if (await updateInboxItemAttention(deps.db, { itemId, ...scope, dismissed: true })) {
            dismissed.push(itemId);
          }
          continue;
        }
        if (await dismissInboxNotification(deps.db, { itemId, ...scope })) {
          dismissed.push(itemId);
          // Record the tidy on the posting session, so its timeline and hosts see it.
          await appendAndPublishEvents(deps.db, deps.bus, item.workspaceId, item.sessionId, [
            {
              type: "session.notification.withdrawn",
              payload: SessionNotificationWithdrawnPayload.parse({
                key: item.sourceKey,
                ...(item.sessionId === sessionId ? {} : { bySessionId: sessionId }),
                // Only this person's copy: the same key may also have reached others.
                recipientSubjectId: owner.subjectId,
              }),
            },
          ] as Parameters<typeof appendAndPublishEvents>[4]);
        }
      }
      const snoozed: Array<{ itemId: string; until: string }> = [];
      for (const { itemId, until } of snooze) {
        if (dismissed.includes(itemId) || !find(itemId)) continue;
        const at = new Date(until);
        if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
          throw new ToolArgumentError(`Snooze time for ${itemId} must be in the future`);
        }
        const iso = at.toISOString();
        if (await updateInboxItemAttention(deps.db, { itemId, ...scope, snoozedUntil: iso })) {
          snoozed.push({ itemId, until: iso });
        }
      }
      const unsnoozed: string[] = [];
      for (const itemId of unsnoozeItemIds) {
        const item = find(itemId);
        if (!item || dismissed.includes(itemId) || item.snoozedUntil === null) continue;
        if (await updateInboxItemAttention(deps.db, { itemId, ...scope, snoozedUntil: null })) {
          unsnoozed.push(itemId);
        }
      }
      const remaining = manageable.filter((item) => !dismissed.includes(item.id));
      const snoozeOf = (item: InboxItemRow): string | null => {
        if (unsnoozed.includes(item.id)) return null;
        return snoozed.find((each) => each.itemId === item.id)?.until ?? item.snoozedUntil;
      };
      if (!fullAccess) {
        return json({
          ok: true,
          policy,
          dismissed,
          snoozed,
          unsnoozed,
          notifications: remaining.map((item) => ({
            itemId: item.id,
            sessionId: item.sessionId,
            title: item.title,
            message: item.body,
            snoozedUntil: snoozeOf(item),
            updatedAt: item.updatedAt,
          })),
        });
      }
      const titles = new Map<string, string | null>();
      const byWorkspace = new Map<string, string[]>();
      for (const item of remaining) {
        byWorkspace.set(item.workspaceId, [
          ...(byWorkspace.get(item.workspaceId) ?? []),
          item.sessionId,
        ]);
      }
      for (const [workspaceId, sessionIds] of byWorkspace) {
        const found = await getSessionTitles(
          deps.db,
          workspaceId,
          [...new Set(sessionIds)],
          owner.subjectId,
        );
        for (const [id, title] of found) titles.set(id, title);
      }
      return json({
        ok: true,
        policy,
        dismissed,
        snoozed,
        unsnoozed,
        // Needs-you items first, then replies and notes; newest first within each.
        items: [
          ...remaining.filter((item) => needsPerson(item)),
          ...remaining.filter((item) => !needsPerson(item)),
        ].map((item) => ({
          itemId: item.id,
          kind: item.kind,
          needsPerson: needsPerson(item),
          sessionId: item.sessionId,
          sessionTitle: titles.get(item.sessionId) ?? null,
          title: item.title,
          ...(item.subtitle ? { subtitle: item.subtitle } : {}),
          message: item.body,
          ...(item.facts.length > 0 ? { facts: item.facts } : {}),
          ...(item.choices.length > 0 ? { choices: item.choices.map((each) => each.label) } : {}),
          urgency: item.urgency,
          unread: item.unread,
          snoozedUntil: snoozeOf(item),
          updatedAt: item.updatedAt,
        })),
      });
    },
  );
}
