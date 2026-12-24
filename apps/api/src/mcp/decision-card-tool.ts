// `decision_card`: what the agent needs its person for, as a card in the
// person's one stack (docs/decision-cards.md). The person's answer comes back
// into this chat as an ordinary message from them, so the tool never waits.
import {
  type AccessGrant,
  type DecisionCardAnswerKind,
  DECISION_CARD_DECIDERS_MAX,
  DECISION_CARD_KEY_MAX_CHARS,
  DecisionCardContent,
  DecisionCardDraft,
  SessionCardPostedPayload,
  SessionCardWithdrawnPayload,
  stableJson,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  decisionCardAnswerWords,
  decisionCardLabels,
  requireSessionAuthorizations,
  sendAgentSessionMessage,
} from "@opengeni/core";
import {
  type Database,
  type DecisionCardAnswerRow,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  DecisionCardPlaceError,
  type DecisionCardPlacement,
  type DecisionCardRow,
  type DecisionStackEntry,
  decisionCardChatAudience,
  getDecisionCardKeeper,
  getFilesForSubject,
  getMemberNotificationsAllowed,
  getSessionDecisionCard,
  getSessionInboxRecipient,
  listSessionDecisionCards,
  postDecisionCardInTransaction,
  readDecisionStack,
  readPlacedDecisionCards,
  settleDecisionCardInTransaction,
  updateDecisionCardPlace,
  withdrawDecisionCardInTransaction,
  withdrawEarlierRunCards,
  writeDecisionCardForAttempt,
} from "@opengeni/db";
import { appendAndPublishEvents, appendAndPublishTurnEventsFenced } from "@opengeni/events";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HTTPException } from "hono/http-exception";
import * as z from "zod/v4";
import { requireMember } from "./notification-tools";
import { ToolArgumentError, ToolRefusal } from "./tool-refusal";
import type { exactAgentCommandContext, JsonResult } from "./tool-support";

/** What the apps on every platform can show. */
const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

// What one `list` returns at most; the rest is counted, never dropped silently.
const STACK_SHOWN = 30;
const OWN_CARDS_SHOWN = 20;
const ANSWERS_SHOWN = 2;
const SAID_SHOWN_CHARS = 500;

const REPLACED = "The calling turn was replaced before the card was saved.";

const place = z.union([
  z.enum(["top", "bottom"]),
  z.object({ before: z.string().uuid() }).strict(),
  z.object({ after: z.string().uuid() }).strict(),
]);

/** How many calls at the same moment with one key are waited out. */
const AT_ONCE = 16;

/** What `notify_user` and `notification_withdraw` do in a chat whose cards replace them. */
export type DecisionCardNotices = {
  /**
   * The notification as an FYI card under its key. `still_dismissed`: they
   * read this card and nothing in it changed, so it stays read. `not_theirs`:
   * the chat's card under this key asks someone else, so nothing was posted.
   */
  post: (
    subjectId: string,
    key: string,
    card: z.input<typeof DecisionCardDraft>,
  ) => Promise<"posted" | "updated" | "still_dismissed" | "not_theirs">;
  /** Take back the FYI under this key, if one waits; with a person, only when it is theirs alone. */
  withdraw: (key: string, subjectId?: string) => Promise<void>;
};

export function registerDecisionCardTool(input: {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  sessionId: string;
  authorize: () => Promise<void>;
  /** The calling attempt; cards are fenced to it. */
  attempt: () => ReturnType<typeof exactAgentCommandContext>;
  json: JsonResult;
  /** This chat's cards replace `notify_user` (`decisionCardsReplaceNotices`). */
  replacesNotices?: boolean;
}): DecisionCardNotices {
  const { server, deps, grant, sessionId, authorize, attempt, json } = input;
  const { accountId, workspaceId } = grant;
  const { db } = deps;

  /** Everything the agent may know about its person's stack, read once per call. */
  const readStack = async (subjectId: string) => {
    const scope = { accountId, subjectId };
    const [{ entries }, keeper, audience] = await Promise.all([
      readDecisionStack(db, scope),
      getDecisionCardKeeper(db, scope),
      decisionCardChatAudience(db, { accountId, workspaceId, sessionId, subjectIds: [subjectId] }),
    ]);
    // What others in this chat could read must be theirs to read already: a
    // shared chat learns only of cards from its workspace's shared chats.
    const mayShow = (card: DecisionStackEntry): boolean =>
      audience.private || (card.workspaceId === workspaceId && !card.sessionPrivate);
    return {
      entries,
      shown: await agentReadable(entries.filter(mayShow)),
      keeper: keeper?.sessionId === sessionId,
    };
  };

  /**
   * Leaves out the cards of chats this agent may not read. A host that decides
   * that can only be asked about chats of this workspace.
   */
  const agentReadable = async (
    entries: readonly DecisionStackEntry[],
  ): Promise<DecisionStackEntry[]> => {
    const others = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.workspaceId === workspaceId && entry.sessionId !== sessionId
            ? [entry.sessionId]
            : [],
        ),
      ),
    ];
    const decisions =
      others.length === 0
        ? []
        : await requireSessionAuthorizations(deps, grant, {
            sessionIds: others,
            operation: "session.read",
            surface: "first_party_mcp",
          });
    const readable = new Set([sessionId]);
    decisions.forEach((decision, index) => {
      if (decision.status === "fulfilled") readable.add(others[index]!);
    });
    return entries.filter((entry) =>
      entry.workspaceId === workspaceId
        ? readable.has(entry.sessionId)
        : !deps.sessionAuthorization,
    );
  };

  const ownCard = (key: string) => getSessionDecisionCard(db, { workspaceId, sessionId, key });

  /** Save a card with its chat event. False when `write` declined; the turn must still be ours. */
  const append = async (
    event: { type: "session.card.posted" | "session.card.withdrawn"; payload: unknown },
    write: (tx: Database, eventSequence: number) => Promise<boolean>,
  ): Promise<boolean> => {
    const claims = attempt();
    let declined = false;
    const appended = await appendAndPublishTurnEventsFenced(
      db,
      deps.bus,
      workspaceId,
      sessionId,
      claims.callerTurnId,
      claims.callerExecutionGeneration,
      claims.callerAttemptId,
      [event],
      undefined,
      {
        rowProjection: "event",
        mutate: async (tx, fence) => {
          declined = false;
          if (!fence.allowed || !fence.session) return false;
          const written = await write(tx, fence.session.lastSequence + 1);
          declined = !written;
          return written;
        },
      },
    );
    if (!appended.accepted && !declined) throw new ToolRefusal(REPLACED);
    return appended.accepted;
  };

  /** A write that posts nothing in the chat, held to the calling turn as well. */
  const writeForAttempt = async (
    subjectId: string,
    write: (tx: Database) => Promise<void>,
  ): Promise<void> => {
    const saved = await writeDecisionCardForAttempt(db, { ...attempt(), subjectId }, write);
    if (!saved) throw new ToolRefusal(REPLACED);
  };

  const requirePictures = async (
    draft: z.infer<typeof DecisionCardDraft>,
    deciders: readonly string[],
  ): Promise<void> => {
    const fileIds = [
      ...draft.pictures.map((picture) => picture.fileId),
      ...draft.choices.flatMap((choice) => (choice.picture ? [choice.picture.fileId] : [])),
    ];
    if (fileIds.length === 0) return;
    for (const subjectId of deciders) {
      const files = await getFilesForSubject(db, { accountId, workspaceId, subjectId, fileIds });
      for (const fileId of fileIds) {
        const file = files.find((each) => each.id === fileId);
        if (file?.status !== "ready") {
          throw new ToolArgumentError(
            `Picture ${fileId} can't be opened by everyone the card asks. Publish the image from this chat first and use its file id.`,
          );
        }
        if (!PICTURE_TYPES.has(file.contentType.split(";")[0]!.trim().toLowerCase())) {
          throw new ToolArgumentError(
            `Picture ${fileId} is ${file.contentType}; use a PNG, JPEG, WebP or GIF image.`,
          );
        }
      }
    }
  };

  server.registerTool(
    "decision_card",
    {
      description: [
        "Ask the person you work for to decide something, or tell them something worth knowing, as a card in their one ordered stack across all their chats. They answer on their phone or computer with a tap or a few words; the answer reaches this chat as a message from them and wakes you. So post the card, then carry on with other work or end your turn: never wait for it, and don't repeat the question in the chat.",
        input.replacesNotices
          ? "It replaces notify_user and notification_withdraw: where instructions or a Skill name them, post a card, kind fyi for news, or withdraw it."
          : "For anything that needs their answer, use a card instead of notify_user, and don't also notify them about it.",
        "action post: needs key (your own stable name for the question, such as 'release-2.4') and card. Posting the same key again replaces the card and asks them again, with their earlier answers kept; say in changed what is different since they last answered. Do the work first, then write for someone who has not read this chat and has one minute: title is the question itself; body holds only what they need to decide; suggestion is what you would pick and its downside; ifYouWait says what happens, and when, if they don't answer. One decision per card. Use choices for 'which one', and draft for the exact text that goes out on a yes. pictures and choices take the file id of a published image: look at the image at full size first, since it must show exactly what the card says it shows. kind fyi asks for nothing, stays below every decision and never alerts; in a schedule's runs it takes the place of an earlier run's unread one with the same key. News they must see soon is a decision with yesLabel 'Seen'.",
        "place (with post, or action move): where your card goes in their stack. Look first with action list, then put it before or after another card by how soon each needs an answer and what waiting costs; top only when it should come before everything else. Without place, a new card goes to the bottom, one they answered or you withdrew comes back at the top, and one that still waits stays where it is. A new or changed decision that lands on top alerts their phone if they have one set up: phoneAlerted in the result says whether it did. Moving a card, or posting it unchanged in another place, never alerts. Something that can't wait for them to look needs a call instead.",
        "action withdraw: take your card back as soon as it no longer needs them. action list: the top of their stack as far as this chat may see it, and your own cards, waiting ones first, with their latest answers; it counts what it leaves out.",
        "action answer: record an answer for them, only when they have told you their answer in a message; pass their own words in theirWords. Name your own card by key, another chat's by cardId. Never answer from what you think they would say.",
      ].join(" "),
      inputSchema: {
        action: z.enum(["post", "move", "withdraw", "list", "answer"]),
        key: z
          .string()
          .trim()
          .min(1)
          .max(DECISION_CARD_KEY_MAX_CHARS)
          .optional()
          .describe("Your card's stable name in this chat."),
        cardId: z
          .string()
          .uuid()
          .optional()
          .describe("Another chat's card, as list returned it (move and answer)."),
        card: DecisionCardDraft.optional().describe("With post: the whole card."),
        place: place.optional().describe("top, bottom, or before or after another card's id."),
        deciders: z
          .array(z.string().trim().min(1).max(320))
          .min(1)
          .max(DECISION_CARD_DECIDERS_MAX)
          .optional()
          .describe(
            "Workspace members who may answer, by person id, email or name; the first answer counts. Omit for the person you work for.",
          ),
        answer: z
          .object({
            answer: z.enum(["yes", "no", "choice", "words"]),
            choiceId: z.string().max(40).optional(),
            theirWords: z.string().trim().min(1).max(4_000),
          })
          .strict()
          .optional()
          .describe("With answer: what the person told you."),
      },
    },
    async (args) => {
      await authorize();
      const owner = await getSessionInboxRecipient(
        db,
        workspaceId,
        sessionId,
        attempt().callerTurnId,
      );
      if (!owner) {
        throw new ToolRefusal("This chat works for no person, so there is nobody to ask.");
      }
      return await explained(async () => {
        switch (args.action) {
          case "post": {
            const read: AnswersRead = {};
            return json(await asItIsNow(() => post(owner.subjectId, args, read)));
          }
          case "withdraw":
            return json(await asItIsNow(() => withdraw(args.key)));
          case "list":
            return json(await list(owner.subjectId));
          case "move":
            return json(await move(owner.subjectId, args));
          case "answer":
            return json(await answer(owner.subjectId, args));
        }
      });
    },
  );

  /** Tells the agent why a card couldn't be changed. */
  async function explained<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof DecisionCardConflictError) {
        throw new ToolRefusal(
          error.reason === "answered"
            ? `${error.message}. Read the answer with action list.`
            : `${error.message}.`,
        );
      }
      if (error instanceof DecisionCardNotFoundError || error instanceof DecisionCardPlaceError) {
        throw new ToolArgumentError(error.message);
      }
      // A button the card doesn't have.
      if (error instanceof HTTPException && error.status === 422) {
        throw new ToolArgumentError(error.message);
      }
      throw error;
    }
  }

  /** Calls at the same moment with one key take turns, each on the card as the last one left it. */
  async function asItIsNow<T>(run: () => Promise<T>): Promise<T> {
    for (let left = AT_ONCE; ; left -= 1) {
      try {
        return await run();
      } catch (error) {
        const again = error instanceof DecisionCardConflictError && error.reason === "changed";
        if (!again || left <= 1) throw error;
      }
    }
  }

  type Args = {
    key?: string | undefined;
    cardId?: string | undefined;
    card?: z.infer<typeof DecisionCardDraft> | undefined;
    place?: DecisionCardPlacement | undefined;
    deciders?: string[] | undefined;
    answer?:
      | {
          answer: Exclude<DecisionCardAnswerKind, "seen">;
          choiceId?: string | undefined;
          theirWords: string;
        }
      | undefined;
  };

  /** Where a card stands among the decisions, or FYIs, waiting for the person now. */
  const standing = async (subjectId: string, cardId: string) => {
    const now = Date.now();
    const { entries } = await readDecisionStack(db, { accountId, subjectId });
    const mine = entries.find((each) => each.cardId === cardId);
    const awake = entries.filter(
      (each) =>
        each.kind === mine?.kind && (each.awayUntil === null || Date.parse(each.awayUntil) <= now),
    );
    const index = awake.findIndex((each) => each.cardId === cardId);
    return index < 0 ? {} : { position: index + 1, waiting: awake.length };
  };

  const requireVisiblePlace = async (
    subjectId: string,
    wanted: DecisionCardPlacement | undefined,
  ): Promise<void> => {
    if (!wanted || typeof wanted === "string") return;
    const { shown } = await readStack(subjectId);
    const target = "before" in wanted ? wanted.before : wanted.after;
    if (!shown.some((card) => card.cardId === target)) {
      throw new ToolArgumentError(`Card ${target} is not in the stack this chat can see.`);
    }
  };

  /** Earlier runs' FYIs that a new one takes the place of; each leaves a line in its own chat. */
  const replaceEarlierRuns = async (subjectId: string, key: string): Promise<void> => {
    try {
      const scope = { accountId, workspaceId, sessionId, subjectId, key };
      for (const card of await withdrawEarlierRunCards(db, scope)) {
        const payload = SessionCardWithdrawnPayload.parse({
          cardId: card.cardId,
          title: card.title,
        });
        await appendAndPublishEvents(db, deps.bus, workspaceId, card.sessionId, [
          { type: "session.card.withdrawn", payload },
        ]);
      }
    } catch (error) {
      // The new card is saved; an old one that stays only shows twice.
      deps.observability?.warn("Failed to replace an earlier run's card", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** How many answers the card had when a call first read it. */
  type AnswersRead = { answers?: number };

  /** `read` is null for a notice, which asks nothing and may replace one they have read. */
  const post = async (subjectId: string, args: Args, read: AnswersRead | null) => {
    const { key, card: draft } = args;
    if (!key || !draft) throw new ToolArgumentError("post needs key and card");
    const previous = await ownCard(key);
    if (previous && !args.deciders && !previous.deciders.includes(subjectId)) {
      throw new ToolArgumentError(
        `${key} is a card for someone else in this chat, not for the person you work for now. Post this under another key. Naming people in deciders here moves that card to them and away from the people it asks now.`,
      );
    }
    // One given since then the agent can't know of, whatever it wrote in card.changed.
    if (read) {
      const answers = previous?.answersTotal ?? 0;
      read.answers ??= answers;
      if (previous && answers > read.answers) {
        throw new DecisionCardConflictError("answered", previous.id);
      }
    }
    const deciders = args.deciders
      ? (await Promise.all(args.deciders.map((each) => requireMember(deps, grant, each)))).map(
          (member) => member.subjectId,
        )
      : (previous?.deciders ?? [subjectId]);
    const audience = await decisionCardChatAudience(db, {
      accountId,
      workspaceId,
      sessionId,
      subjectIds: deciders,
    });
    for (const decider of deciders) {
      if (!audience.canSee.has(decider)) {
        throw new ToolRefusal(
          "Someone the card asks can't open this chat, so they couldn't answer it. Ask only people who can, or have the person you work for share the chat.",
        );
      }
      if (
        decider !== subjectId &&
        !previous?.deciders.includes(decider) &&
        !(await getMemberNotificationsAllowed(db, { workspaceId, subjectId: decider }))
      ) {
        throw new ToolRefusal(
          "Someone the card asks hasn't allowed other people's agents to reach them in this workspace. They can turn it on in their inbox settings; until then, ask the person you work for.",
        );
      }
    }
    if (read && previous && previous.answers.length > 0 && !draft.changed) {
      throw new ToolArgumentError(
        "They already answered this card. Say in card.changed what is different since then, or use a new key for a new question.",
      );
    }
    await requirePictures(draft, deciders);
    await requireVisiblePlace(subjectId, args.place);
    const same =
      previous?.state === "waiting" &&
      stableJson([...previous.deciders].sort()) === stableJson([...deciders].sort()) &&
      stableJson(draftOf(previous)) === stableJson(comparable(draft));
    if (previous && same) {
      if (args.place) {
        await writeForAttempt(subjectId, (tx) =>
          updateDecisionCardPlace(tx, {
            accountId,
            workspaceId,
            cardId: previous.id,
            subjectId,
            placement: args.place,
          }),
        );
      }
      return {
        ok: true,
        cardId: previous.id,
        key,
        unchanged: true,
        ...(await standing(subjectId, previous.id)),
      };
    }
    const cardId = previous?.id ?? crypto.randomUUID();
    const hidden = new Map<string, ReadonlySet<string>>();
    for (const decider of new Set(deciders)) {
      hidden.set(decider, (await readDecisionStack(db, { accountId, subjectId: decider })).hidden);
    }
    let alerted: string[] = [];
    await append(
      {
        type: "session.card.posted",
        payload: SessionCardPostedPayload.parse({
          cardId,
          kind: draft.kind,
          title: draft.title,
          revision: (previous?.revision ?? 0) + 1,
        }),
      },
      async (tx, eventSequence) => {
        const posted = await postDecisionCardInTransaction(tx, {
          accountId,
          workspaceId,
          sessionId,
          cardId,
          key,
          draft,
          deciders,
          placement: args.place ? { subjectId, place: args.place } : undefined,
          replaces: previous?.revision ?? null,
          replacesState: previous?.state,
          hidden,
          eventSequence,
        });
        alerted = posted.alerted;
        return true;
      },
    );
    if (draft.kind === "fyi") await replaceEarlierRuns(subjectId, key);
    return {
      ok: true,
      cardId,
      key,
      ...(previous ? { updated: true } : {}),
      ...(await standing(subjectId, cardId)),
      // Only what is on its way to a phone of theirs.
      phoneAlerted: alerted.includes(subjectId),
    };
  };

  const withdraw = async (key: string | undefined) => {
    if (!key) throw new ToolArgumentError("withdraw needs key");
    const card = await ownCard(key);
    if (!card) throw new ToolArgumentError(`This chat has no card with the key ${key}`);
    if (card.state !== "waiting") {
      return { ok: true, key, state: card.state, withdrawn: false };
    }
    const withdrawn = await append(
      {
        type: "session.card.withdrawn",
        payload: SessionCardWithdrawnPayload.parse({ cardId: card.id, title: card.title }),
      },
      (tx) => withdrawDecisionCardInTransaction(tx, { accountId, workspaceId, cardId: card.id }),
    );
    if (withdrawn) return { ok: true, key, withdrawn };
    // Something came first: another call that took it back, or an answer.
    const now = await ownCard(key);
    if (now?.state === "withdrawn") return { ok: true, key, state: now.state, withdrawn };
    const answered = now?.state === "with_agent" || now?.state === "done";
    // Otherwise it was posted again since, and that one is still to withdraw.
    throw new DecisionCardConflictError(answered ? "answered" : "changed", card.id);
  };

  const list = async (subjectId: string) => {
    const [{ entries, shown, keeper }, own] = await Promise.all([
      readStack(subjectId),
      listSessionDecisionCards(db, {
        workspaceId,
        sessionId,
        limit: OWN_CARDS_SHOWN,
        answers: ANSWERS_SHOWN,
      }),
    ]);
    const [stack, labels] = await Promise.all([
      readPlacedDecisionCards(db, subjectId, shown.slice(0, STACK_SHOWN), 0),
      decisionCardLabels(db, own.cards),
    ]);
    const said = (answer: DecisionCardAnswerRow) => ({
      by: labels.get(answer.subjectId) ?? "A teammate",
      answer: answer.answer,
      ...(answer.choiceId ? { choiceId: answer.choiceId } : {}),
      said: answer.said.slice(0, SAID_SHOWN_CHARS),
      // The whole answer is the message this chat got.
      ...(answer.said.length > SAID_SHOWN_CHARS ? { saidShortened: true } : {}),
      at: answer.createdAt,
    });
    return {
      ok: true,
      // From the top; decisions first, then FYIs.
      stack: stack.map((card) => ({
        cardId: card.id,
        ...(card.sessionId === sessionId ? { key: card.key } : { chat: card.sessionTitle }),
        kind: card.kind,
        title: card.title,
        ifYouWait: DecisionCardContent.parse(card.content).ifYouWait,
        ...(card.decideBy ? { decideBy: card.decideBy } : {}),
        ...(card.awayUntil ? { awayUntil: card.awayUntil } : {}),
        waitingSince: card.updatedAt,
      })),
      ...(shown.length > STACK_SHOWN ? { moreBelow: shown.length - STACK_SHOWN } : {}),
      ...(entries.length > shown.length ? { notShownHere: entries.length - shown.length } : {}),
      ...(keeper ? { youKeepTheirStack: true } : {}),
      yourCards: own.cards.map((card) => ({
        key: card.key,
        cardId: card.id,
        title: card.title,
        state: card.state,
        ...(card.answers.length > 0 ? { answers: card.answers.map(said) } : {}),
        ...(card.answersTotal > card.answers.length
          ? { earlierAnswers: card.answersTotal - card.answers.length }
          : {}),
      })),
      ...(own.total > own.cards.length ? { yourOlderCards: own.total - own.cards.length } : {}),
    };
  };

  /** The card a move or an answer names: this chat's by key, any it can see by id. */
  const target = async (subjectId: string, args: Args) => {
    if ((args.key === undefined) === (args.cardId === undefined)) {
      throw new ToolArgumentError("Name the card by key (yours) or by cardId (another chat's)");
    }
    const { shown, keeper } = await readStack(subjectId);
    const entry = shown.find((each) =>
      args.key
        ? each.sessionId === sessionId && each.key === args.key
        : each.cardId === args.cardId,
    );
    const [card] = entry ? await readPlacedDecisionCards(db, subjectId, [entry], 0) : [];
    if (!card) throw new ToolArgumentError("That card is not waiting in the stack this chat sees.");
    return { card, keeper, own: card.sessionId === sessionId };
  };

  const move = async (subjectId: string, args: Args) => {
    if (!args.place) throw new ToolArgumentError("move needs place");
    const { card, keeper, own } = await target(subjectId, args);
    if (!own && !keeper) {
      throw new ToolRefusal(
        "Only the agent the person chose to keep their stack moves other chats' cards. Place your own card around them instead.",
      );
    }
    await requireVisiblePlace(subjectId, args.place);
    await writeForAttempt(subjectId, (tx) =>
      updateDecisionCardPlace(tx, {
        accountId,
        workspaceId: card.workspaceId,
        cardId: card.id,
        subjectId,
        placement: args.place,
      }),
    );
    return { ok: true, cardId: card.id, ...(await standing(subjectId, card.id)) };
  };

  const answer = async (subjectId: string, args: Args) => {
    const given = args.answer;
    if (!given) throw new ToolArgumentError("answer needs answer");
    const { card, own } = await target(subjectId, args);
    const { said } = decisionCardAnswerWords(card, {
      answer: given.answer,
      ...(given.choiceId ? { choiceId: given.choiceId } : {}),
      text: given.theirWords,
    });
    const answerId = crypto.randomUUID();
    const settle = (tx: Database, turnId: string | null) =>
      settleDecisionCardInTransaction(tx, {
        accountId,
        workspaceId: card.workspaceId,
        cardId: card.id,
        revision: card.revision,
        answerId,
        subjectId,
        agentSessionId: sessionId,
        answer: given.answer,
        choiceId: given.choiceId ?? null,
        said,
        turnId,
      });
    if (own) {
      // This chat has the person's message already; nothing more to send.
      await writeForAttempt(subjectId, (tx) => settle(tx, attempt().callerTurnId));
      return { ok: true, cardId: card.id, recorded: true };
    }
    if (card.workspaceId !== workspaceId) {
      throw new ToolRefusal(
        "That card's chat is in another workspace. Ask the person to answer it on the card.",
      );
    }
    await sendAgentSessionMessage(deps, attempt(), {
      targetSessionId: card.sessionId,
      text: `The person you work for answered your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.key)}) in another chat, and that chat's agent passes it on.\n\n${said}`,
      idempotencyKey: answerId,
      withMessage: (tx) => settle(tx, null),
    });
    return { ok: true, cardId: card.id, recorded: true, sentTo: card.sessionTitle };
  };

  return {
    post: (subjectId, key, written) => {
      const card = DecisionCardDraft.parse(written);
      const once = async () => {
        const previous = await ownCard(key);
        if (previous && !onlyFor(previous, subjectId)) return "not_theirs";
        if (previous?.kind === "decision" && previous.state === "waiting") {
          throw new ToolArgumentError(
            `${key} is your decision card, which still waits. Post that card again with decision_card, or use another key.`,
          );
        }
        const read = previous?.state === "done" || previous?.state === "with_agent";
        if (previous && read && stableJson(draftOf(previous)) === stableJson(comparable(card))) {
          return "still_dismissed";
        }
        await post(subjectId, { key, card }, null);
        return previous?.state === "waiting" ? "updated" : "posted";
      };
      return explained(() => asItIsNow(once));
    },
    withdraw: (key, subjectId) => {
      const once = async () => {
        const card = await ownCard(key);
        if (card?.kind !== "fyi" || card.state !== "waiting") return;
        if (subjectId !== undefined && !onlyFor(card, subjectId)) return;
        try {
          await withdraw(key);
        } catch (error) {
          // They read it at this very moment: it no longer waits, which is all this asks for.
          if (!(error instanceof DecisionCardConflictError && error.reason === "answered"))
            throw error;
        }
      };
      return explained(() => asItIsNow(once));
    },
  };
}

/** Whether the card asks this person and nobody else. */
function onlyFor(card: Pick<DecisionCardRow, "deciders">, subjectId: string): boolean {
  return card.deciders.length === 1 && card.deciders[0] === subjectId;
}

/** A posted card in the shape it was written in, to tell a repeat from a change. */
function draftOf(card: Pick<DecisionCardRow, "kind" | "title" | "decideBy" | "content">) {
  return comparable({
    ...DecisionCardContent.parse(card.content),
    kind: card.kind,
    title: card.title,
    decideBy: card.decideBy,
  });
}

function comparable(draft: z.infer<typeof DecisionCardDraft>) {
  return {
    ...draft,
    decideBy: draft.decideBy === null ? null : new Date(draft.decideBy).toISOString(),
  };
}
