// The person's inbox: what waits on them across their workspaces. Session
// events open and close items (migration 0655); these routes read them and
// record the person's own attention. Answering a question or deciding an
// approval happens through the session's ordinary events, which close the item.
import {
  inboxEntryNeedsYou,
  inboxResponseAttention,
  InboxSettings,
  ListInboxResponse,
  MemberNotificationsSetting,
  SessionInboxMute,
  UpdateInboxItemRequest,
  type AccessGrant,
  type InboxItem,
  type InboxNotice,
} from "@opengeni/contracts";
import {
  requireAccessContext,
  requireAccessGrant,
  requireSessionAuthorization,
  requireSessionAuthorizations,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  withResolvedSessionAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  getInboxItem,
  getInboxSettings,
  getMemberNotificationsAllowed,
  getSessionReplyMuteScope,
  getSessionRepliesMuted,
  getSessionTitles,
  listInboxEntries,
  listBillingCreditNotifications,
  setInboxSettings,
  setMemberNotificationsAllowed,
  setSessionRepliesMuted,
  updateInboxItemAttention,
  type InboxItemRow,
  type InboxNoticeRow,
} from "@opengeni/db";
import { withoutProviderCitationHandles } from "@opengeni/contracts/provider-citation-handles";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { parseRequestBody } from "../http/request-body";
import { personAccounts, readableWorkspaces, requirePerson } from "./person-scope";

/** The most sessions checked at once, so a long inbox stays a bounded read. */
const SESSIONS_PER_CHECK = 20;

/** Which of these sessions the person may open; any refusal or failure counts as no. */
async function readableSessions(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionIds: readonly string[],
): Promise<string[]> {
  try {
    const decisions = await requireSessionAuthorizations(deps, grant, {
      sessionIds,
      operation: "session.read",
      surface: "http",
    });
    return sessionIds.filter((_, index) => decisions[index]?.status === "fulfilled");
  } catch {
    return [];
  }
}

/**
 * The items another member's agent sent from a session the person cannot
 * open (such as that member's private session). Those show no session: no
 * title and no link. The person's own items are never checked here; reading
 * their titles as that person finds a session that became private since.
 */
export async function itemsWithUnavailableSession(
  rows: readonly InboxItemRow[],
  readable: (workspaceId: string, sessionIds: readonly string[]) => Promise<readonly string[]>,
): Promise<Set<string>> {
  const sent = rows.filter((row) => row.sender);
  const sessionsByWorkspace = new Map<string, Set<string>>();
  for (const row of sent) {
    const sessions = sessionsByWorkspace.get(row.workspaceId) ?? new Set<string>();
    sessionsByWorkspace.set(row.workspaceId, sessions.add(row.sessionId));
  }
  const open = new Set<string>();
  // One read at a time, so a long inbox holds one connection.
  for (const [workspaceId, sessions] of sessionsByWorkspace) {
    const ids = [...sessions];
    for (let start = 0; start < ids.length; start += SESSIONS_PER_CHECK) {
      const checked = await readable(workspaceId, ids.slice(start, start + SESSIONS_PER_CHECK));
      for (const id of checked) open.add(id);
    }
  }
  return new Set(sent.filter((row) => !open.has(row.sessionId)).map((row) => row.id));
}

/**
 * An inbox row as the person sees it. A reply or notification an agent wrote
 * after a web search loses citation handles that name no openable page; the
 * stored row, which agents read through their notification tools, keeps the
 * exact text.
 */
export function presentInboxItem(
  row: InboxItemRow,
  sessionTitle: string | null,
  sessionAvailable: boolean,
): InboxItem {
  const shown = {
    ...row,
    title: withoutProviderCitationHandles(row.title),
    body: withoutProviderCitationHandles(row.body),
    needsYou: inboxEntryNeedsYou(row),
    thread: row.thread && {
      ...row.thread,
      earlier: row.thread.earlier.map((note) => ({
        ...note,
        title: withoutProviderCitationHandles(note.title),
        subtitle: withoutProviderCitationHandles(note.subtitle),
      })),
    },
  };
  return sessionAvailable
    ? { ...shown, sessionTitle, sessionAvailable: true }
    : { ...shown, sessionTitle: null, eventSequence: null, sessionAvailable: false, thread: null };
}

/**
 * A notice about something other than a chat (such as a subscription account
 * that needs signing in again): no session, and its link, stored as a path in
 * the web app, made absolute with the deployment's web address when one is set.
 */
export function presentInboxNotice(
  row: InboxNoticeRow,
  webBaseUrl: string | undefined,
): InboxNotice {
  const base = webBaseUrl?.replace(/\/+$/u, "");
  const url = row.link.url.startsWith("/") && base ? `${base}${row.link.url}` : row.link.url;
  return {
    ...row,
    needsYou: inboxEntryNeedsYou(row),
    link: { ...row.link, url },
    sessionTitle: null,
    eventSequence: null,
    sessionAvailable: false,
  };
}

function isNeedsYou(kind: InboxItem["kind"]): boolean {
  return kind === "question" || kind === "approval" || kind === "goal_paused";
}

// The mute routes name a target session outside the session module, so they
// call the session seam themselves; a session the caller cannot see is absent.
function muteSessionError(error: unknown): never {
  if (error instanceof SessionAuthorizationDeniedError)
    throw new HTTPException(404, { message: "Session not found" });
  if (error instanceof SessionAuthorizationUnavailableError)
    throw new HTTPException(503, { message: "Session authorization unavailable" });
  throw error;
}

export function registerInboxRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/inbox", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const workspaceFilter = c.req.query("workspaceId") ?? null;
    const accountIds = await personAccounts(deps, context);
    const billingAccountIds =
      workspaceFilter === null
        ? context.accountGrants
            .filter(
              (grant) =>
                grant.permissions.includes("billing:read") ||
                grant.permissions.includes("account:admin"),
            )
            .map((grant) => grant.accountId)
        : [];
    const [accountEntries, accountBillingNotifications] = await Promise.all([
      Promise.all(
        accountIds.map((accountId) => listInboxEntries(deps.db, { accountId, subjectId })),
      ),
      Promise.all(
        billingAccountIds.map((accountId) =>
          listBillingCreditNotifications(deps.db, { accountId, subjectId, currentOnly: true }),
        ),
      ),
    ]);
    const entries = accountEntries
      .flat()
      .filter((row) => workspaceFilter === null || row.workspaceId === workspaceFilter);
    const readable = await readableWorkspaces(
      c,
      deps,
      entries.map((row) => row.workspaceId),
    );
    const visibleEntries = entries.filter((row) => readable.has(row.workspaceId));
    const visible = visibleEntries.filter((row): row is InboxItemRow => row.sessionId !== null);
    const notices = visibleEntries.filter((row): row is InboxNoticeRow => row.sessionId === null);
    const unavailable = await itemsWithUnavailableSession(visible, (workspaceId, sessionIds) =>
      readableSessions(deps, readable.get(workspaceId)!, sessionIds),
    );
    const titles = new Map<string, string | null>();
    await Promise.all(
      [...readable.keys()].map(async (workspaceId) => {
        const ids = visible.filter(
          (row) => row.workspaceId === workspaceId && !unavailable.has(row.id),
        );
        const found = await getSessionTitles(
          deps.db,
          workspaceId,
          ids.map((row) => row.sessionId),
          subjectId,
        );
        for (const [id, title] of found) titles.set(id, title);
        for (const row of ids) if (!found.has(row.sessionId)) unavailable.add(row.id);
      }),
    );
    const now = Date.now();
    const webBaseUrl = deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl;
    const items: InboxItem[] = visible
      .map((row) =>
        presentInboxItem(row, titles.get(row.sessionId) ?? null, !unavailable.has(row.id)),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const noticeEntries = notices
      .map((row) => presentInboxNotice(row, webBaseUrl))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const awake = items.filter(
      (item) => item.snoozedUntil === null || Date.parse(item.snoozedUntil) <= now,
    );
    c.header("cache-control", "private, no-store");
    return c.json(
      ListInboxResponse.parse({
        items,
        notices: noticeEntries,
        billingNotifications: accountBillingNotifications.flat(),
        needsYouCount: awake.filter((item) => isNeedsYou(item.kind)).length,
        unreadCount: awake.filter((item) => item.unread).length,
        // The one count of what the listed items and notices ask of the person.
        attention: inboxResponseAttention({ items, notices: noticeEntries }, now),
      }),
    );
  });

  app.patch("/v1/inbox/items/:itemId", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const parsed = parseRequestBody(UpdateInboxItemRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid inbox update",
    });
    const itemId = c.req.param("itemId");
    // A relay pinned to one workspace passes it, so an item elsewhere is absent.
    const workspaceFilter = c.req.query("workspaceId") ?? null;
    for (const accountId of await personAccounts(deps, context)) {
      const item = await getInboxItem(deps.db, { itemId, accountId, subjectId });
      if (!item || (workspaceFilter !== null && item.workspaceId !== workspaceFilter)) continue;
      await requireAccessGrant(c, deps, item.workspaceId, "sessions:read");
      await updateInboxItemAttention(deps.db, {
        itemId,
        accountId,
        subjectId,
        ...(parsed.seen ? { seen: true } : {}),
        ...(parsed.snoozedUntil !== undefined ? { snoozedUntil: parsed.snoozedUntil } : {}),
        ...(parsed.dismissed ? { dismissed: true } : {}),
      });
      return c.json({ ok: true });
    }
    throw new HTTPException(404, { message: "Inbox item not found" });
  });

  app.get("/v1/inbox/settings", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const accountId = context.defaultAccountId ?? (await personAccounts(deps, context))[0];
    if (!accountId) {
      return c.json(
        InboxSettings.parse({
          tidyPolicy: "own_sessions",
          pausedGoals: false,
          replies: false,
          timeSensitiveNeedsYou: false,
        }),
      );
    }
    return c.json(InboxSettings.parse(await getInboxSettings(deps.db, { accountId, subjectId })));
  });

  app.put("/v1/inbox/settings", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const parsed = parseRequestBody(InboxSettings, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid inbox settings",
    });
    // The setting is the person's own; apply it in every organization they belong to.
    let settings: InboxSettings = {
      tidyPolicy: "own_sessions",
      pausedGoals: false,
      replies: false,
      timeSensitiveNeedsYou: false,
    };
    for (const accountId of await personAccounts(deps, context)) {
      settings = await setInboxSettings(deps.db, {
        accountId,
        subjectId,
        tidyPolicy: parsed.tidyPolicy,
        pausedGoals: parsed.pausedGoals,
        replies: parsed.replies,
        timeSensitiveNeedsYou: parsed.timeSensitiveNeedsYou,
      });
    }
    return c.json(InboxSettings.parse(settings));
  });

  // Whether other members' agents may notify this person in one workspace.
  // Each person decides for themselves; off by default.
  app.get("/v1/workspaces/:workspaceId/inbox/member-notifications", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    c.header("cache-control", "private, no-store");
    return c.json(
      MemberNotificationsSetting.parse({
        allowOthers: await getMemberNotificationsAllowed(deps.db, { workspaceId, subjectId }),
      }),
    );
  });

  app.put("/v1/workspaces/:workspaceId/inbox/member-notifications", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const parsed = parseRequestBody(
      MemberNotificationsSetting,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid member notification setting" },
    );
    return c.json(
      MemberNotificationsSetting.parse({
        allowOthers: await setMemberNotificationsAllowed(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          subjectId,
          allowed: parsed.allowOthers,
        }),
      }),
    );
  });

  // The person's own mute on one session: its replies stop reaching their
  // inbox and phone; its notifications, questions and approvals still arrive.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/inbox-mute", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const authorization = await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.read",
      surface: "http",
    }).catch(muteSessionError);
    const read = async () => {
      const muted = await getSessionRepliesMuted(deps.db, { workspaceId, sessionId, subjectId });
      return muted === null
        ? null
        : { muted, scope: await getSessionReplyMuteScope(deps.db, { workspaceId, sessionId }) };
    };
    const state = authorization
      ? await withResolvedSessionAuthorization(authorization, read)
      : await read();
    if (state === null) throw new HTTPException(404, { message: "Session not found" });
    c.header("cache-control", "private, no-store");
    return c.json(SessionInboxMute.parse({ repliesMuted: state.muted, scope: state.scope }));
  });

  app.put("/v1/workspaces/:workspaceId/sessions/:sessionId/inbox-mute", async (c) => {
    const context = await requireAccessContext(c, deps);
    const subjectId = requirePerson(context);
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const parsed = parseRequestBody(SessionInboxMute, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid session mute",
    });
    const repliesMuted = parsed.repliesMuted;
    const authorization = await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation: "session.attention.write",
      surface: "http",
    }).catch(muteSessionError);
    const write = async () => {
      const muted = await setSessionRepliesMuted(deps.db, {
        workspaceId,
        sessionId,
        subjectId,
        muted: repliesMuted,
      });
      return muted === null
        ? null
        : { muted, scope: await getSessionReplyMuteScope(deps.db, { workspaceId, sessionId }) };
    };
    const state = authorization
      ? await withResolvedSessionAuthorization(authorization, write)
      : await write();
    if (state === null) throw new HTTPException(404, { message: "Session not found" });
    return c.json(SessionInboxMute.parse({ repliesMuted: state.muted, scope: state.scope }));
  });
}
