import { createPinnedIntegrationTransport } from "@opengeni/capabilities";
import type { McpServerConfig, Settings } from "@opengeni/config";
import {
  normalizeSlackScopes,
  OPENGENI_SLACK_DIRECT_MESSAGE_EVENT_SCOPES,
  type ConnectionMetadata,
  type EventCondition,
  type McpConnectionAccountBinding,
} from "@opengeni/contracts";
import {
  createEventSource,
  listListeningEventTriggers,
  listListeningSlackPersonalSources,
  recordEventDelivery,
  wakeEventSourceFeed,
  type Database,
  type EventSourceRecord,
  type EventStatusReason,
  type ListeningSlackPersonalSource,
} from "@opengeni/db";
import { readResponseJsonBounded } from "@opengeni/network";
import { isOfficialSlackMcpConfig } from "@opengeni/runtime/slack-rest-mcp";
import { HTTPException } from "hono/http-exception";
import { sha256Hex } from "./delivery-intake";
import type {
  EventSourceFeedAdapter,
  EventSourceFeedReadContext,
  EventSourceFeedReadOutcome,
} from "./event-source-feeds";
import { eventRouteSecret } from "./github-source";
import { eventMatchesTrigger, eventTypeMatches, type MatchableTrigger } from "./matching";
import {
  McpEventSourceUnavailableError,
  ownerConnectionAccounts,
  ownerConnectionCredential,
  ownerMcpServers,
  type EventSourceOwner,
  type McpEventsFetch,
} from "./mcp-event-source-client";
import { boundEvent } from "./normalize";
import {
  SLACK_PERSONAL_MESSAGE_RECEIVED,
  SLACK_PERSONAL_MESSAGE_SENT,
  slackPersonalDeliveryBody,
  slackPersonalMessageEvent,
  type SlackDirectMessage,
  type SlackPersonalMessage,
} from "./slack-personal-events";
import { EventSourceBlockedError, eventStatusReason } from "./status-reason";

/**
 * "Slack (your DMs)": the direct messages between one person and other people
 * in Slack, for that person's own automations. Slack sends them to the same
 * address as the bot's events, for everyone who connected their Slack account
 * to Opengeni's Slack app, one callback per message however many of them can
 * see it. So for each message intake:
 *
 * - is called only once the message is known not to be in one of the bot's own
 *   conversations (the API's Slack events route decides that);
 * - looks only at sources a runnable automation listens to for this type;
 * - proves that the source's owner takes part in that conversation: they wrote
 *   it, Slack's callback names them, or Slack shows the conversation to their
 *   own token. The Slack team alone never decides;
 * - stores the message for that owner only when one of their automations fires
 *   on it. Otherwise nothing about it is stored or logged.
 *
 * What can't be decided in time is reported, so Slack sends it again; what was
 * stored already is found by its message and not stored twice.
 *
 * The source's feed reads no messages. It checks that the owner's connection
 * still works, so their automations show as blocked when it doesn't.
 */

export const SLACK_PERSONAL_EVENT_SOURCE_NAME = "Slack (your DMs)";

const CONNECTION_CHECK_MS = 15 * 60_000;
const SLACK_API_BASE = "https://slack.com/api/";
const SLACK_REQUEST_TIMEOUT_MS = 10_000;
const SLACK_RESPONSE_MAX_BYTES = 1024 * 1024;
/** Who takes part in a direct conversation never changes; names and permissions can. */
const ANSWER_KEPT_FOR_MS = 10 * 60_000;
const ANSWERS_KEPT_MAX = 10_000;
const SLACKBOT_USER_ID = "USLACKBOT";
const RECONNECT = "Reconnect Slack to keep your direct messages coming";
const ALLOW_DIRECT_MESSAGES =
  "Slack doesn't let Opengeni read your direct messages. Reconnect Slack and allow it.";

export type SlackPersonalSourceDeps = {
  db: Database;
  settings: Settings;
  /** Replaces the pinned integration transport, for tests. */
  fetch?: McpEventsFetch | undefined;
};

/** Slack refused a request, or didn't answer it. */
export class SlackPersonalApiError extends Error {
  constructor(readonly code: string) {
    super(`Slack answered ${code}`);
    this.name = "SlackPersonalApiError";
  }
}

const SIGN_IN_CODES = new Set([
  "account_inactive",
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
]);
const PERMISSION_CODES = new Set(["missing_scope", "no_permission", "not_allowed_token_type"]);
const PASSING_CODES = new Set([
  "fatal_error",
  "internal_error",
  "invalid_response",
  "rate_limited",
  "ratelimited",
  "request_timeout",
  "service_unavailable",
  "transport_error",
]);

function slackFailurePasses(code: string): boolean {
  return PASSING_CODES.has(code) || /^http_(408|429|5\d\d)$/u.test(code);
}

/** What a person has to fix when Slack refuses; null when retrying may help. */
export function slackPersonalBlockedReason(error: unknown): EventStatusReason | null {
  if (!(error instanceof SlackPersonalApiError)) return null;
  if (SIGN_IN_CODES.has(error.code)) return eventStatusReason("reconnect", RECONNECT);
  if (PERMISSION_CODES.has(error.code)) {
    return eventStatusReason("missing_permission", ALLOW_DIRECT_MESSAGES);
  }
  return null;
}

type SlackUser = { teamId: string; userId: string };

export function slackPersonalSourceKey(user: SlackUser): string {
  return `team:${user.teamId}:user:${user.userId}`;
}

function slackPersonalSourceUser(externalKey: string | null): SlackUser | null {
  const found = /^team:([^:]+):user:([^:]+)$/u.exec(externalKey ?? "");
  return found ? { teamId: found[1]!, userId: found[2]! } : null;
}

export function isSlackPersonalServer(server: McpServerConfig): boolean {
  return isOfficialSlackMcpConfig(server.url, server.connectionRef);
}

/** One Slack account a person connected themselves. */
export type SlackPersonalAccount = SlackUser & {
  connectionId: string;
  teamName: string | null;
  /** Slack granted everything the source needs. */
  canRead: boolean;
  binding: McpConnectionAccountBinding;
};

function recorded(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The person's own sign-ins to Slack, never a shared one or the bot's. The
 * same Slack account connected twice is one account, unless `all`: the
 * connection that can read direct messages first, then this workspace's own.
 */
export function slackPersonalAccounts(
  workspaceId: string,
  bindings: readonly McpConnectionAccountBinding[],
  connections: readonly ConnectionMetadata[],
  options: { all?: boolean } = {},
): SlackPersonalAccount[] {
  const byId = new Map(connections.map((connection) => [connection.id, connection]));
  const found = bindings.flatMap((binding): SlackPersonalAccount[] => {
    const connection = byId.get(binding.connectionId);
    if (!connection || binding.subjectScope !== "subject") return [];
    const teamId = recorded(connection.metadata, "slackTeamId");
    const userId = recorded(connection.metadata, "slackUserId");
    if (!teamId || !userId) return [];
    const granted = new Set(normalizeSlackScopes(connection.grantedScopes));
    return [
      {
        teamId,
        userId,
        connectionId: binding.connectionId,
        teamName: recorded(connection.metadata, "slackTeamName"),
        canRead: OPENGENI_SLACK_DIRECT_MESSAGE_EVENT_SCOPES.every((scope) => granted.has(scope)),
        binding,
      },
    ];
  });
  const rank = (account: SlackPersonalAccount) =>
    (account.canRead ? 0 : 2) + (account.binding.originWorkspaceId === workspaceId ? 0 : 1);
  found.sort((left, right) => rank(left) - rank(right));
  if (options.all) return found;
  const accounts = new Map<string, SlackPersonalAccount>();
  for (const account of found) {
    const key = slackPersonalSourceKey(account);
    if (!accounts.has(key)) accounts.set(key, account);
  }
  return [...accounts.values()];
}

/** Named as its source will be: with the Slack workspace when the person has several. */
export function slackPersonalSourceName(
  account: SlackPersonalAccount,
  accounts: readonly SlackPersonalAccount[],
): string {
  return accounts.length > 1 && account.teamName
    ? `Slack (your DMs in ${account.teamName.slice(0, 80)})`
    : SLACK_PERSONAL_EVENT_SOURCE_NAME;
}

type SlackPersonalApi = {
  connectionId: string;
  call(method: string, params?: Record<string, string>): Promise<Record<string, unknown>>;
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Slack's Web API as one of the owner's own accounts. */
function slackPersonalApi(
  deps: SlackPersonalSourceDeps,
  owner: EventSourceOwner,
  server: McpServerConfig,
  account: SlackPersonalAccount,
): SlackPersonalApi {
  const resolveCredential = ownerConnectionCredential(deps, owner, server, account.binding, {
    toolName: "events",
    reconnect: RECONNECT,
  });
  const transport =
    deps.fetch ?? createPinnedIntegrationTransport({ network: deps.settings }).fetch;
  const request = async (
    method: string,
    params: Record<string, string>,
    forceRefresh: boolean,
  ): Promise<Record<string, unknown>> => {
    const url = `${SLACK_API_BASE}${method}`;
    const credential = await resolveCredential(url, forceRefresh);
    let response: Response;
    try {
      response = await transport(url, {
        method: "POST",
        headers: {
          ...credential.headers,
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(params).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(SLACK_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new SlackPersonalApiError("transport_error");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SlackPersonalApiError(`http_${response.status}`);
    }
    let payload: Record<string, unknown>;
    try {
      payload = object(
        await readResponseJsonBounded(response, SLACK_RESPONSE_MAX_BYTES, "Slack response"),
      );
    } catch {
      throw new SlackPersonalApiError("invalid_response");
    }
    if (payload.ok === true) return payload;
    const code = typeof payload.error === "string" ? payload.error : "";
    throw new SlackPersonalApiError(/^[a-z_]{1,64}$/u.test(code) ? code : "unknown_error");
  };
  return {
    connectionId: account.connectionId,
    async call(method, params = {}) {
      try {
        return await request(method, params, false);
      } catch (error) {
        if (!(error instanceof SlackPersonalApiError) || !SIGN_IN_CODES.has(error.code)) {
          throw error;
        }
        return await request(method, params, true);
      }
    },
  };
}

async function ownerSlackAccounts(
  deps: SlackPersonalSourceDeps,
  owner: EventSourceOwner,
): Promise<{ servers: McpServerConfig[]; accounts: SlackPersonalAccount[] }> {
  const servers = (await ownerMcpServers(deps, owner)).servers.filter(isSlackPersonalServer);
  if (servers.length === 0) {
    throw new McpEventSourceUnavailableError(
      "connector_removed",
      "Slack is no longer added to this workspace",
    );
  }
  const { bindings, connections } = await ownerConnectionAccounts(deps, owner, servers);
  return {
    servers,
    accounts: slackPersonalAccounts(owner.workspaceId, bindings, connections, { all: true }),
  };
}

function serverOf(servers: readonly McpServerConfig[], account: SlackPersonalAccount) {
  const server = servers.find(
    (candidate) =>
      candidate.id === account.binding.canonicalServerId ||
      candidate.id === account.binding.serverId,
  );
  if (!server) throw new McpEventSourceUnavailableError("reconnect", RECONNECT);
  return server;
}

/** Slack's Web API as a source's owner: the Slack account the source was made for, never another. */
async function sourceSlackApi(
  deps: SlackPersonalSourceDeps,
  source: Pick<
    EventSourceRecord,
    "accountId" | "workspaceId" | "ownerSubjectId" | "externalKey" | "connectionId"
  >,
): Promise<{ api: SlackPersonalApi; user: SlackUser }> {
  const user = slackPersonalSourceUser(source.externalKey);
  const ownerSubjectId = source.ownerSubjectId;
  if (!user || !ownerSubjectId) {
    throw new McpEventSourceUnavailableError("unavailable", "This source has no Slack account");
  }
  const owner = { accountId: source.accountId, workspaceId: source.workspaceId, ownerSubjectId };
  const { servers, accounts } = await ownerSlackAccounts(deps, owner);
  // Reconnecting can leave a new connection of the same account: any will do.
  const same = accounts.filter(
    (account) => account.teamId === user.teamId && account.userId === user.userId,
  );
  const account =
    same.find((candidate) => candidate.canRead && candidate.connectionId === source.connectionId) ??
    same[0];
  if (!account) {
    if (accounts.some((candidate) => candidate.connectionId === source.connectionId)) {
      throw new McpEventSourceUnavailableError(
        "account_changed",
        "Your Slack connection now signs in as another Slack account. Connect the one this source was made for.",
      );
    }
    throw new McpEventSourceUnavailableError("reconnect", RECONNECT);
  }
  if (!account.canRead) {
    throw new McpEventSourceUnavailableError("missing_permission", ALLOW_DIRECT_MESSAGES);
  }
  return { api: slackPersonalApi(deps, owner, serverOf(servers, account), account), user };
}

/** Slack still accepts the sign-in, for the account the source was made for. */
async function checkSignIn(api: SlackPersonalApi, user: SlackUser): Promise<void> {
  const identity = await api.call("auth.test");
  if (identity.team_id !== user.teamId || identity.user_id !== user.userId) {
    throw new McpEventSourceUnavailableError(
      "account_changed",
      "Your Slack connection now signs in as another Slack account. Connect the one this source was made for.",
    );
  }
}

/** Add the caller's own Slack direct messages as a source, or return the one they have. */
export async function createSlackPersonalEventSource(input: {
  db: Database;
  settings: Settings;
  fetch?: McpEventsFetch | undefined;
  accountId: string;
  workspaceId: string;
  createdBySubjectId: string;
  ownerSubjectId: string | null;
  connectionId?: string | undefined;
  name?: string | undefined;
}): Promise<EventSourceRecord> {
  const ownerSubjectId = input.ownerSubjectId;
  if (!ownerSubjectId) {
    throw new HTTPException(422, {
      message:
        "A Slack (your DMs) source carries one person's direct messages. Create it as that person.",
    });
  }
  const routeSecret = eventRouteSecret(input.settings);
  if (!input.settings.slackSigningSecret || !routeSecret) {
    throw new HTTPException(422, {
      message: "This deployment has no Slack app that sends events, so it can't receive your DMs",
    });
  }
  const owner = { accountId: input.accountId, workspaceId: input.workspaceId, ownerSubjectId };
  let account: SlackPersonalAccount;
  let name: string;
  try {
    const { servers, accounts } = await ownerSlackAccounts(input, owner);
    const distinct = [
      ...new Map(
        [...accounts].reverse().map((entry) => [slackPersonalSourceKey(entry), entry]),
      ).values(),
    ];
    const chosen = input.connectionId
      ? accounts.find((candidate) => candidate.connectionId === input.connectionId)
      : distinct[0];
    if (!chosen) throw new McpEventSourceUnavailableError("reconnect", RECONNECT);
    if (!input.connectionId && distinct.length > 1) {
      throw new HTTPException(422, {
        message: "You have more than one Slack account connected. Choose which one to use.",
      });
    }
    if (!chosen.canRead) {
      throw new HTTPException(422, {
        message: "Reconnect Slack and allow reading your direct messages, then try again",
      });
    }
    account = chosen;
    name = slackPersonalSourceName(chosen, distinct);
    await checkSignIn(slackPersonalApi(input, owner, serverOf(servers, chosen), chosen), chosen);
  } catch (error) {
    if (error instanceof HTTPException) throw error;
    if (error instanceof EventSourceBlockedError) {
      throw new HTTPException(422, {
        message:
          error.reason.code === "connector_removed"
            ? "Slack isn't added to this workspace. Add it, connect your account, then try again."
            : error.reason.code === "reconnect"
              ? "Connect your Slack account first, then add it as a source"
              : error.reason.text,
      });
    }
    const blocked = slackPersonalBlockedReason(error);
    if (blocked) throw new HTTPException(422, { message: blocked.text });
    throw new HTTPException(503, { message: "Couldn't reach Slack. Try again shortly." });
  }
  const { source } = await createEventSource(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    createdBySubjectId: input.createdBySubjectId,
    kind: "slack_personal",
    name: input.name ?? name,
    ownerSubjectId,
    visibility: "private",
    externalKey: slackPersonalSourceKey(account),
    connectionId: account.connectionId,
    slackTeamId: account.teamId,
    routeSecret,
  });
  return source;
}

async function checkSlackPersonalFeed(
  context: EventSourceFeedReadContext,
): Promise<EventSourceFeedReadOutcome> {
  const { api, user } = await sourceSlackApi(context.deps, context.source);
  await checkSignIn(api, user);
  return { cursor: "{}", nextActionAt: new Date(context.now.getTime() + CONNECTION_CHECK_MS) };
}

export const slackPersonalFeed: EventSourceFeedAdapter = {
  appName: "Slack",
  read: checkSlackPersonalFeed,
  blockedReason: (error) => slackPersonalBlockedReason(error),
};

/** What Slack said, kept for a while. A question still open is shared, and a failure isn't kept. */
const answers = new Map<string, { answer: Promise<unknown>; until: number }>();

async function kept<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const known = answers.get(key);
  if (known && known.until > Date.now()) return (await known.answer) as T;
  const entry = { answer: ask() as Promise<unknown>, until: Date.now() + ANSWER_KEPT_FOR_MS };
  answers.delete(key);
  answers.set(key, entry);
  while (answers.size > ANSWERS_KEPT_MAX) answers.delete(answers.keys().next().value!);
  entry.answer.catch(() => {
    if (answers.get(key) === entry) answers.delete(key);
  });
  return (await entry.answer) as T;
}

/** A refusal that says this person can't see it, rather than that asking failed. */
function refused(error: unknown): boolean {
  return (
    error instanceof SlackPersonalApiError &&
    !slackFailurePasses(error.code) &&
    slackPersonalBlockedReason(error) === null
  );
}

type SeenConversation = { kind: "direct" | "group"; otherUserId: string | null };

/** The direct conversation as the token's own person sees it; null when they aren't in it. */
async function seenConversation(
  api: SlackPersonalApi,
  channelId: string,
): Promise<SeenConversation | null> {
  return await kept(JSON.stringify([api.connectionId, "conversation", channelId]), async () => {
    let channel: Record<string, unknown>;
    try {
      channel = object((await api.call("conversations.info", { channel: channelId })).channel);
    } catch (error) {
      if (refused(error)) return null;
      throw error;
    }
    if (channel.id !== channelId) return null;
    if (channel.is_im === true) {
      return {
        kind: "direct" as const,
        otherUserId: typeof channel.user === "string" ? channel.user : null,
      };
    }
    return channel.is_mpim === true && channel.is_member !== false
      ? { kind: "group" as const, otherUserId: null }
      : null;
  });
}

type SlackPerson = { name: string | null; isApp: boolean };

/** Someone in Slack; null when Slack won't say who they are. */
async function slackPerson(api: SlackPersonalApi, userId: string): Promise<SlackPerson | null> {
  if (userId === SLACKBOT_USER_ID) return { name: "Slackbot", isApp: true };
  return await kept(JSON.stringify([api.connectionId, "person", userId]), async () => {
    let user: Record<string, unknown>;
    try {
      user = object((await api.call("users.info", { user: userId })).user);
    } catch (error) {
      if (refused(error)) return null;
      throw error;
    }
    const profile = object(user.profile);
    const name = [profile.display_name, profile.real_name, user.real_name, user.name].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    return { name: name?.trim().slice(0, 200) ?? null, isApp: user.is_bot === true };
  });
}

/** A source that may get a direct message, with the triggers listening for its type. */
export type SlackPersonalListener = {
  source: ListeningSlackPersonalSource;
  user: SlackUser;
  triggers: Array<MatchableTrigger & { blocked: boolean }>;
};

/** The other person in a one-to-one conversation, when Slack's callback names them. */
function namedOther(message: SlackDirectMessage): string | null {
  if (message.kind !== "direct") return null;
  return message.visibleTo.find((entry) => entry.userId !== message.authorId)?.userId ?? null;
}

/**
 * The sources that may get this message: made for a Slack account in one of
 * the teams the callback names, with a runnable automation listening for what
 * the message is to their owner. Only candidates: whether the owner takes part
 * in the conversation is proven when it is recorded.
 */
export async function slackPersonalListeners(
  deps: SlackPersonalSourceDeps,
  message: SlackDirectMessage,
): Promise<SlackPersonalListener[]> {
  const routeSecret = eventRouteSecret(deps.settings);
  if (deps.settings.eventTriggersEnabled !== true || !routeSecret) return [];
  const other = namedOther(message);
  const sources = await listListeningSlackPersonalSources(deps.db, routeSecret, message.teamIds);
  const listeners = await Promise.all(
    sources.map(async (source): Promise<SlackPersonalListener[]> => {
      const user = slackPersonalSourceUser(source.externalKey);
      if (!user) return [];
      const sent = user.userId === message.authorId;
      if (other !== null && !sent && user.userId !== other) return [];
      const type = sent ? SLACK_PERSONAL_MESSAGE_SENT : SLACK_PERSONAL_MESSAGE_RECEIVED;
      const triggers = (await listListeningEventTriggers(deps.db, source.workspaceId, source.id))
        .filter(
          (trigger) =>
            trigger.eventTypes.some((pattern) => eventTypeMatches(pattern, type)) &&
            (trigger.includeOwnEvents || !message.sentWithOpengeni),
        )
        .map((trigger) => ({ ...trigger, conditions: trigger.conditions as EventCondition[] }));
      return triggers.length > 0 ? [{ source, user, triggers }] : [];
    }),
  );
  return listeners.flat();
}

/** Conditions that read a name, which an event may lack while Slack isn't answering. */
const NAME_FIELDS = new Set(["actor.name", "data.user_name", "data.to_name", "summary"]);

async function recordForListener(
  deps: SlackPersonalSourceDeps,
  message: SlackDirectMessage,
  listener: SlackPersonalListener,
  other: string | null,
  receivedAt: Date,
): Promise<void> {
  const { source, user } = listener;
  const { api } = await sourceSlackApi(deps, source);
  const sent = user.userId === message.authorId;
  const direct = message.kind === "direct";
  // They wrote it, or Slack's callback names them as someone who can see it.
  const proven =
    (sent && message.authorTeamIds.includes(user.teamId)) ||
    message.visibleTo.some((entry) => entry.userId === user.userId && entry.teamId === user.teamId);
  let toId = direct && sent ? other : null;
  if (!proven || (direct && sent && toId === null)) {
    const seen = await seenConversation(api, message.channelId);
    if (!proven && seen?.kind !== message.kind) return;
    if (direct && sent) toId ??= seen?.otherUserId ?? null;
    else if (direct && !proven && seen?.otherUserId !== message.authorId) return;
  }
  // Only conversations with other people: not notes to oneself, and not
  // Slackbot or an app.
  if (direct && sent) {
    if (toId === null || toId === user.userId) return;
    if ((await slackPerson(api, toId))?.isApp) return;
  }
  if (!sent && (message.sentWithApp || message.authorId === SLACKBOT_USER_ID)) {
    const author = await slackPerson(api, message.authorId);
    if (!author || author.isApp) return;
  }
  // Names are extra: without them the event still says who, by Slack id.
  let nameFailed = false;
  const nameOf = async (userId: string | null) => {
    if (userId === null) return null;
    try {
      return (await slackPerson(api, userId))?.name ?? null;
    } catch {
      nameFailed = true;
      return null;
    }
  };
  const [userName, toName] = await Promise.all([nameOf(message.authorId), nameOf(toId)]);
  const mine: SlackPersonalMessage = {
    direction: sent ? "sent" : "received",
    teamId: user.teamId,
    channelId: message.channelId,
    kind: message.kind,
    userId: message.authorId,
    userName,
    toId,
    toName,
    sentWithOpengeni: message.sentWithOpengeni,
    text: message.text,
    files: message.files,
    ts: message.ts,
    threadTs: message.threadTs,
  };
  const event = boundEvent(slackPersonalMessageEvent(mine, receivedAt), receivedAt);
  if (!listener.triggers.some((trigger) => eventMatchesTrigger(event, trigger))) {
    const needsName = listener.triggers.some((trigger) =>
      trigger.conditions.some((condition) => NAME_FIELDS.has(condition.field)),
    );
    if (nameFailed && needsName) throw new SlackPersonalApiError("transport_error");
    return;
  }
  const body = slackPersonalDeliveryBody(mine);
  await recordEventDelivery(deps.db, {
    accountId: source.accountId,
    workspaceId: source.workspaceId,
    sourceId: source.id,
    status: "accepted",
    reason: null,
    // Slack resends a callback, and can send one message as several events.
    dedupeKey: `slack_dm:${message.channelId}:${message.ts}`,
    body,
    bodyBytes: body.byteLength,
    bodySha256: sha256Hex(body),
    headers: {},
    events: [event],
    match: eventMatchesTrigger,
  });
}

/**
 * Record a direct message between people for each listener who takes part in
 * it. `undecided` when Slack or the database didn't answer before the
 * deadline for someone: Slack should then send the callback again. Work that
 * outlasts the deadline still finishes, so the next try finds its answers.
 *
 * Call it only for a conversation that isn't the bot's own.
 */
export async function recordSlackPersonalMessage(
  deps: SlackPersonalSourceDeps,
  input: {
    message: SlackDirectMessage;
    listeners: readonly SlackPersonalListener[];
    /** Milliseconds since the epoch. */
    deadline: number;
    receivedAt?: Date;
  },
): Promise<{ undecided: boolean }> {
  const { message, listeners } = input;
  const receivedAt = input.receivedAt ?? new Date();
  const wake = async (listener: SlackPersonalListener) => {
    await wakeEventSourceFeed(deps.db, listener.source.workspaceId, listener.source.id).catch(
      () => undefined,
    );
  };
  const recordOne = async (
    listener: SlackPersonalListener,
    other: string | null,
  ): Promise<boolean> => {
    try {
      await recordForListener(deps, message, listener, other, receivedAt);
      // Its connection works, so a block on its automations is out of date.
      if (listener.triggers.some((trigger) => trigger.blocked)) await wake(listener);
      return false;
    } catch (error) {
      if (error instanceof EventSourceBlockedError || slackPersonalBlockedReason(error) !== null) {
        // Their connection needs them: the feed's check blocks their
        // automations and says why. Sending the message again wouldn't help.
        if (listener.triggers.some((trigger) => !trigger.blocked)) await wake(listener);
        return false;
      }
      // Only what failed, never the message: a database error's text holds it.
      console.warn("[event-triggers] a Slack direct message wasn't recorded; Slack resends it", {
        sourceId: listener.source.id,
        error:
          error instanceof SlackPersonalApiError
            ? error.code
            : error instanceof Error
              ? error.name
              : "unknown",
      });
      return true;
    }
  };
  const work = (async () => {
    let other = namedOther(message);
    const author = listeners.find((listener) => listener.user.userId === message.authorId);
    if (message.kind === "direct" && other === null && author && listeners.length > 1) {
      // The author's own Slack knows who they wrote to, so nobody else's is asked.
      other = await sourceSlackApi(deps, author.source)
        .then(({ api }) => seenConversation(api, message.channelId))
        .then((seen) => seen?.otherUserId ?? null)
        .catch(() => null);
    }
    const undecided = await Promise.all(
      listeners
        .filter(
          ({ user }) => other === null || user.userId === message.authorId || user.userId === other,
        )
        .map((listener) => recordOne(listener, other)),
    );
    return { undecided: undecided.some(Boolean) };
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<{ undecided: true }>((resolve) => {
        timer = setTimeout(
          () => resolve({ undecided: true }),
          Math.max(0, input.deadline - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Forget what Slack said, for tests. */
export function forgetSlackPersonalAnswers(): void {
  answers.clear();
}
