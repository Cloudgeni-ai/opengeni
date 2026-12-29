import type { App } from "@microsoft/teams.apps";
import { withoutProviderTrackingInText } from "@opengeni/contracts/citation-urls";
import { rewriteClaudeCiteTags } from "@opengeni/contracts/claude-cite-tags";
import { withoutProviderCitationHandles } from "@opengeni/contracts/provider-citation-handles";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type TeamsReplyClaim,
  claimTeamsReply,
  pruneTeamsReplyClaims,
  releaseTeamsReply,
} from "@opengeni/db";
import {
  type TeamsExperienceReply,
  type TeamsNoticeLink,
  teamsAiGeneratedEntity,
  teamsMarkdown,
  teamsMarkdownParts,
  teamsNoticeCard,
  teamsPlainPreview,
} from "../teams-experience";
import type { TeamsOnboardingReservation } from "../teams-onboarding-limit";
import { teamsServiceUrl } from "../teams-protocol";
import type { TeamsTarget } from "./context";

export function deliveryConversation(m: TeamsTarget): string {
  return m.threadId && !m.conversationId.includes(";messageid=")
    ? `${m.conversationId};messageid=${m.threadId}`
    : m.conversationId;
}

/**
 * The id of a message Teams accepted, or null when it accepted it without one.
 * Teams may answer a send, notably one carrying a card, with an empty 202
 * ("accepted for processing"): the message is still delivered, so a missing id
 * is never a failure to retry.
 */
export function teamsReceipt(response: unknown): string | null {
  const id = (response as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id ? id : null;
}

/**
 * A notice from Opengeni with a link, as a message whose card shows the text
 * and a button that opens the link. A card has no message text, so the
 * message carries a plain-text `summary` and the card its `fallbackText`, for
 * channels and clients that can't show cards.
 */
export function teamsNoticeActivity(text: string, link: TeamsNoticeLink, threadId: string | null) {
  // The SDK's input type omits the Bot Framework `summary` field.
  const summary: { summary?: string } = { summary: teamsPlainPreview(text) };
  return {
    type: "message" as const,
    ...summary,
    ...(threadId ? { replyToId: threadId } : {}),
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: teamsNoticeCard(text, link),
      },
    ],
  };
}

/**
 * Text is Teams Markdown. An agent reply carries Teams' AI label and feedback
 * buttons. A notice with a link goes out as a card whose button opens it.
 */
export async function send(
  app: App,
  m: TeamsTarget,
  text: string,
  options: { ai?: boolean; link?: TeamsNoticeLink } = {},
): Promise<string | null> {
  const client = app.api.fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) });
  const response = await client.conversations.createActivity(
    deliveryConversation(m),
    options.link
      ? teamsNoticeActivity(text, options.link, m.threadId)
      : {
          type: "message",
          text,
          textFormat: "markdown",
          ...(m.threadId ? { replyToId: m.threadId } : {}),
          ...(options.ai
            ? {
                entities: [teamsAiGeneratedEntity()],
                channelData: { feedbackLoop: { type: "default" } },
              }
            : {}),
        },
  );
  return teamsReceipt(response);
}

/**
 * A deterministic reply: Markdown text and, when it has one, a card button.
 * A link button carries an identity proof, so it is only ever sent in a
 * personal chat; elsewhere the reply goes out as text alone.
 */
export async function sendTeamsReply(
  app: App,
  m: TeamsTarget & { personal: boolean },
  reply: TeamsExperienceReply,
  linkUrl?: () => string,
): Promise<string | null> {
  const action =
    reply.action?.kind === "link"
      ? m.personal && linkUrl
        ? { type: "Action.OpenUrl", title: reply.action.title, url: linkUrl() }
        : null
      : reply.action?.kind === "command"
        ? {
            type: "Action.Submit",
            title: reply.action.title,
            data: { msteams: { type: "imBack", value: reply.action.command } },
          }
        : null;
  // A switch card: one button per row, each sending its command back as the
  // person's own message. The numbered text works without the buttons too.
  const choices = (reply.choices ?? []).slice(0, TEAMS_CARD_CHOICES).map((choice) => ({
    type: "ActionSet",
    actions: [
      {
        type: "Action.Submit",
        title: choice.title.slice(0, 80),
        data: { msteams: { type: "imBack", value: choice.command } },
      },
    ],
  }));
  const client = app.api.fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) });
  const response = await client.conversations.createActivity(deliveryConversation(m), {
    type: "message",
    text: reply.text,
    textFormat: "markdown",
    ...(m.threadId ? { replyToId: m.threadId } : {}),
    ...(action || choices.length
      ? {
          attachments: [
            {
              contentType: "application/vnd.microsoft.card.adaptive",
              content: {
                $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
                type: "AdaptiveCard",
                version: "1.2",
                ...(choices.length ? { body: choices } : {}),
                ...(action ? { actions: [action] } : {}),
              },
            },
          ],
        }
      : {}),
  });
  return teamsReceipt(response);
}

/** The most buttons one switch card shows; every row is still numbered in its text. */
const TEAMS_CARD_CHOICES = 25;

/**
 * Sends a reserved reply, giving the reservation back when Teams clearly
 * refused it, so a redelivery can still answer. A throttled reply keeps its
 * count: Teams throttles per conversation, so a person flooding their own chat
 * could otherwise retry without limit and use up the shared budgets. Their own
 * caps bound those retries, and a redelivery falls back to the short reminder.
 */
export async function sendReserved(
  reservation: TeamsOnboardingReservation,
  reply: () => Promise<unknown>,
): Promise<void> {
  try {
    await reply();
  } catch (error) {
    const failure = teamsSendFailure(error);
    // A duplicate delivery sent nothing; the first delivery keeps its own count.
    if (error instanceof TeamsDuplicateReply || (failure.refused && !failure.throttled))
      await reservation.release().catch(() => {
        // The reservation then lapses with its window.
      });
    throw error;
  }
}

/**
 * Whether a failed Teams send clearly didn't reach the person (`refused`),
 * whether Teams redelivering the activity could help (`retry`), and whether
 * Teams throttled it (`throttled`). A send that may have arrived, such as a
 * timeout, a reset connection or a Teams 5xx, is none of these.
 */
export function teamsSendFailure(error: unknown): {
  refused: boolean;
  retry: boolean;
  throttled: boolean;
} {
  const e = error as { response?: { status?: unknown }; code?: unknown } | null | undefined;
  const httpStatus = e?.response?.status;
  if (typeof httpStatus === "number")
    return {
      refused: httpStatus >= 400 && httpStatus < 500,
      retry: httpStatus === 429,
      throttled: httpStatus === 429,
    };
  const code = e?.code;
  // Thrown before any request, such as a rejected service URL.
  if (typeof code !== "string") return { refused: true, retry: false, throttled: false };
  const unsent = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code);
  return { refused: unsent, retry: unsent, throttled: false };
}

export const DUPLICATE_REPLY = Symbol("duplicate_reply");

/** Thrown instead of sending when another delivery of the activity already replied. */
class TeamsDuplicateReply extends Error {
  constructor() {
    super("teams_reply_duplicate");
  }
}

export type TeamsReplies = {
  /** Sends through this client claim the activity first. */
  app: App;
  /** Runs a reply, returning DUPLICATE_REPLY when another delivery already replied. */
  once<T>(reply: () => Promise<T>): Promise<T | typeof DUPLICATE_REPLY>;
  /** Whether a send was skipped because another delivery already replied. */
  duplicate(): boolean;
};

/**
 * Replies the bot sends itself for one activity (help, link, unlink, the
 * onboarding, reminder and notice replies) don't go through the inbox, and
 * Teams redelivers an activity after a slow or failed response, to any
 * replica. The first send for an activity claims it in the database, so a
 * redelivery isn't answered twice; later sends for the same delivery reuse the
 * claim. The claim is taken only when a reply is about to go out, so activities
 * that get no reply write nothing. When nothing of the delivery reached the
 * person and Teams clearly refused the send, the claim is given back so a
 * redelivery can answer. If the claim can't be made, the reply goes out
 * anyway: a rare repeat is better than silence. Only
 * `api.fromServiceUrl(...).conversations.createActivity`, the send path of
 * every reply helper here, is claimed; a helper that sends another way must
 * be covered here too.
 */
export function teamsReplies(
  deps: ApiRouteDeps,
  app: App,
  activity: { tenantId: string; conversationId: string; activityId: string },
): TeamsReplies {
  let claimed: Promise<TeamsReplyClaim | "unclaimed" | null> | undefined;
  let sent = false;
  let duplicate = false;
  const claim = () =>
    (claimed ??= claimTeamsReply(deps.db, activity).then(
      (held) => {
        if (held)
          void pruneTeamsReplyClaims(deps.db).catch(() => {
            // Pruning is housekeeping; the next reply tries again.
          });
        return held;
      },
      () => "unclaimed" as const,
    ));
  const createActivity =
    (conversations: { createActivity: (...args: never[]) => Promise<unknown> }) =>
    async (...args: never[]) => {
      const held = await claim();
      if (held === null) {
        duplicate = true;
        throw new TeamsDuplicateReply();
      }
      try {
        const response = await conversations.createActivity(...args);
        sent = true;
        return response;
      } catch (error) {
        if (!sent && held !== "unclaimed" && teamsSendFailure(error).refused) {
          claimed = undefined;
          await releaseTeamsReply(deps.db, held).catch(() => {
            // The claim then lapses at the end of its window.
          });
        }
        throw error;
      }
    };
  const bound = <T extends object>(target: T, prop: string | symbol) => {
    const value = Reflect.get(target, prop) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  };
  const fromServiceUrl = (...args: Parameters<App["api"]["fromServiceUrl"]>) => {
    const client = app.api.fromServiceUrl(...args);
    return new Proxy(client, {
      get: (target, prop) =>
        prop === "conversations"
          ? new Proxy(target.conversations, {
              get: (conversations, name) =>
                name === "createActivity"
                  ? createActivity(conversations as never)
                  : bound(conversations, name),
            })
          : bound(target, prop),
    });
  };
  const api = new Proxy(app.api, {
    get: (target, prop) => (prop === "fromServiceUrl" ? fromServiceUrl : bound(target, prop)),
  });
  return {
    app: new Proxy(app, {
      get: (target, prop) => (prop === "api" ? api : bound(target, prop)),
    }),
    once: async (reply) => {
      try {
        return await reply();
      } catch (error) {
        if (error instanceof TeamsDuplicateReply || duplicate) return DUPLICATE_REPLY;
        throw error;
      }
    },
    duplicate: () => duplicate,
  };
}

/** One chat's typing loop: the message it is for and how to tell it's answered. */
export type TeamsTypingLoop = {
  eventId: string;
  pending: () => Promise<boolean>;
  deadline: number;
  /** Bumped when a newer message takes over the loop. */
  version: number;
};

/**
 * Keeps Teams' typing indicator up while the reply to a message is being
 * produced: from the moment the message is accepted until `pending` reports
 * it answered or refused, or `maxMs` passes. One loop per chat; a newer
 * message in the same chat takes over the running loop and restarts its
 * deadline.
 */
export async function keepTeamsTyping(input: {
  loops: Map<string, TeamsTypingLoop>;
  key: string;
  eventId: string;
  send: () => Promise<void>;
  pending: () => Promise<boolean>;
  intervalMs?: number;
  maxMs?: number;
}): Promise<void> {
  const maxMs = input.maxMs ?? 5 * 60_000;
  const live = input.loops.get(input.key);
  if (live) {
    live.eventId = input.eventId;
    live.pending = input.pending;
    live.deadline = Date.now() + maxMs;
    live.version += 1;
    return;
  }
  const state: TeamsTypingLoop = {
    eventId: input.eventId,
    pending: input.pending,
    deadline: Date.now() + maxMs,
    version: 0,
  };
  input.loops.set(input.key, state);
  try {
    for (;;) {
      await input.send();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, input.intervalMs ?? 3000);
        (timer as { unref?: () => void }).unref?.();
      });
      const version = state.version;
      const pending = Date.now() < state.deadline && (await state.pending());
      // A newer message that took over while this was checked keeps the loop going.
      if (!pending && version === state.version) return;
    }
  } finally {
    input.loops.delete(input.key);
  }
}

/**
 * An agent's reply as Teams message parts. Claude citation tags left in the
 * text become their quoted text instead of raw markup; links the Claude
 * transport already made from them stay Markdown links. Web-search citation
 * handles that name no openable page are removed, and source links lose the
 * tracking a hosted web search tagged onto them. Markdown Teams can't show in a
 * text message is rewritten into what it can (see teamsMarkdown).
 */
export function teamsReplyParts(text: string): string[] {
  return teamsTextParts(
    teamsMarkdown(
      withoutProviderTrackingInText(rewriteClaudeCiteTags(withoutProviderCitationHandles(text))),
    ),
  );
}

/** Message parts within the Teams size limit; code blocks survive a split. */
export function teamsTextParts(text: string): string[] {
  return teamsMarkdownParts(text);
}
