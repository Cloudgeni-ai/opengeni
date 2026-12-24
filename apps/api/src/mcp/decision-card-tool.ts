// `decision_card`: what the agent needs its person for, as a card in the
// person's one stack (docs/decision-cards.md). The person's answer comes back
// into this chat as an ordinary message from them, so the tool never waits.
import {
  type AccessGrant,
  type DecisionCardAnswerKind,
  DECISION_CARD_ASSUME_MAX_CHARS,
  DECISION_CARD_BECAUSE_MAX_CHARS,
  DECISION_CARD_DECIDERS_MAX,
  DECISION_CARD_KEY_MAX_CHARS,
  DecisionCardContent,
  DecisionCardDraft,
  DecisionCardPriority,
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
  assumeDecisionCardInTransaction,
  type Database,
  type DecisionCardAnswerRow,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  type DecisionCardRow,
  type DecisionStackEntry,
  decisionCardChatAudience,
  getFilesForSubject,
  getMemberNotificationsAllowed,
  getSessionDecisionCard,
  getSessionInboxRecipient,
  listSessionDecisionCards,
  listSharedChats,
  type PlacedDecisionCardRow,
  postDecisionCardInTransaction,
  readDecisionStack,
  readPlacedDecisionCards,
  setDecisionCardPriorityForPersonInTransaction,
  setDecisionCardPriorityInTransaction,
  settleDecisionCardInTransaction,
  withdrawDecisionCardInTransaction,
  writeDecisionCardForAttempt,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced } from "@opengeni/events";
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

/** How many calls at the same moment with one key are waited out. */
const AT_ONCE = 16;

export function registerDecisionCardTool(input: {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  sessionId: string;
  authorize: () => Promise<void>;
  /** The calling attempt; cards are fenced to it. */
  attempt: () => ReturnType<typeof exactAgentCommandContext>;
  json: JsonResult;
}): void {
  const { server, deps, grant, sessionId, authorize, attempt, json } = input;
  const { accountId, workspaceId } = grant;
  const { db } = deps;

  /**
   * Everything the agent may know about its person's stack: their cards from this
   * workspace, never what waits for them in another one.
   */
  const readStack = async (subjectId: string) => {
    const [entries, audience] = await Promise.all([
      readDecisionStack(db, { accountId, subjectId, workspaceId }),
      decisionCardChatAudience(db, { accountId, workspaceId, sessionId, subjectIds: [subjectId] }),
    ]);
    // What others in this chat could read must be theirs to read already: a
    // shared chat learns only of cards from shared chats.
    const mayShow = (card: DecisionStackEntry): boolean => audience.private || !card.sessionPrivate;
    const visible = entries.filter(mayShow);
    const readable = await readableChats(visible.map((entry) => entry.sessionId));
    const shown = visible.filter((entry) => readable.has(entry.sessionId));
    return { entries, shown, inPrivate: audience.private };
  };

  /** Which of these chats this agent may read. */
  const readableChats = async (chats: readonly string[]): Promise<Set<string>> => {
    const others = [...new Set(chats)].filter((chat) => chat !== sessionId);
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
    return readable;
  };

  /**
   * The cards with only the reasons this chat may learn. One was written in the
   * chat that changed the priority, so what others can read here must come from
   * a chat they could open.
   */
  const withoutPrivateReasons = async (
    cards: readonly PlacedDecisionCardRow[],
  ): Promise<PlacedDecisionCardRow[]> => {
    const from = cards.flatMap(({ priorityReason }) => priorityReason?.agentSessionId ?? []);
    const open = await readableChats([...(await listSharedChats(db, workspaceId, from))]);
    return cards.map((card) =>
      card.priorityReason && open.has(card.priorityReason.agentSessionId)
        ? card
        : { ...card, priorityReason: null },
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
        "Ask the person you work for to decide something, or tell them something worth knowing, as a card in their one stack across all their chats. They answer on their phone or computer with a tap or a few words; the answer reaches this chat as a message from them and wakes you. So post the card, then carry on with other work or end your turn: never wait for it, and don't repeat the question in the chat. For anything that needs their answer, use a card instead of notify_user, and don't also notify them about it.",
        "action post: needs key (your own stable name for the question, such as 'release-2.4') and card. Posting the same key again replaces the card and asks them again, with their earlier answers kept; say in changed what is different since they last answered. Do the work first, then write for someone who has not read this chat and has one minute: title is the question itself; body holds only what they need to decide; suggestion is what you would pick and its downside; ifYouWait says what happens, and when, if they don't answer. One decision per card. Use choices for 'which one', and draft for the exact text that goes out on a yes. pictures and choices take the file id of a published image: look at the image at full size first, since it must show exactly what the card says it shows. kind fyi asks for nothing.",
        "priority (with post) is what waiting costs them, and orders their stack. 5: something is being lost or is broken right now. 4: after today it costs money, a deadline or a promise. 3: someone, or you, stands still until they answer. 2: no hurry; what a decision gets without one. 1: good to know; what an fyi gets without one. Within a priority the nearest decideBy comes first, then the oldest card, so set decideBy when there is a real one. Choose by these meanings, never to be seen sooner: every agent uses the same scale. If they set a card's priority themselves, theirs stays. A new card, one that comes back after an answer, or a changed one whose priority rose alerts their phone, if they have one set up, when it is a decision with priority 5 or 4: phoneAlerted in the result says whether it did. Something that can't wait for them to look needs a call instead.",
        "assume (in card): if you can carry on without them, what you go on with when they don't answer. pick is a few words that fit after 'Otherwise:', and at is when. At that time the card closes with it and wakes you; without at, close it yourself once you go on. They can still change it afterwards, and their answer then reaches you as a message. Never assume a yes to something that needs their approval, such as sending, paying or deleting.",
        "action priority: change a waiting card's priority when what waiting costs has changed; it never alerts. Your own by key. Another chat's in this workspace by cardId, as they have agreed with you or asked, with because: the reason they see on the card, best in their own words. action withdraw: take your card back as soon as it no longer needs them, with because: why, for them to read. If you go on with something before they answer, pass chose instead, and the card closes with that. action list: the cards from this workspace that wait for them, from the top, as far as this chat may see them, and your own cards, waiting ones first, with their latest answers; it counts what it leaves out.",
        "action answer: record an answer for them, only when they have told you their answer in a message; pass their own words in theirWords. Name your own card by key, another chat's in this workspace by cardId. Never answer from what you think they would say.",
      ].join(" "),
      inputSchema: {
        action: z.enum(["post", "priority", "withdraw", "list", "answer"]),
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
          .describe("With priority or answer: another chat's card, as list returned it."),
        card: DecisionCardDraft.optional().describe("With post: the whole card."),
        priority: DecisionCardPriority.optional().describe(
          "5 being lost now, 4 costs something after today, 3 work stands still, 2 no hurry, 1 good to know. Omit to keep what the card has.",
        ),
        because: z
          .string()
          .trim()
          .min(1)
          .max(DECISION_CARD_BECAUSE_MAX_CHARS)
          .optional()
          .describe(
            "With withdraw, or priority on another chat's card: why, for the person to read.",
          ),
        chose: z
          .object({
            pick: z.string().trim().min(1).max(DECISION_CARD_ASSUME_MAX_CHARS),
            choiceId: z.string().max(40).optional(),
          })
          .strict()
          .optional()
          .describe("With withdraw: what you go on with instead of waiting for them."),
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
      try {
        switch (args.action) {
          case "post": {
            const read: AnswersRead = {};
            return json(await asItIsNow(() => post(owner.subjectId, args, read)));
          }
          case "withdraw":
            return json(await asItIsNow(() => withdraw(args)));
          case "list":
            return json(await list(owner.subjectId));
          case "priority":
            return json(await prioritise(owner.subjectId, args));
          case "answer":
            return json(await answer(owner.subjectId, args));
        }
      } catch (error) {
        if (error instanceof DecisionCardConflictError) {
          throw new ToolRefusal(
            error.reason === "answered"
              ? `${error.message}. Read the answer with action list.`
              : `${error.message}.`,
          );
        }
        if (error instanceof DecisionCardNotFoundError) {
          throw new ToolArgumentError(error.message);
        }
        // A button the card doesn't have.
        if (error instanceof HTTPException && error.status === 422) {
          throw new ToolArgumentError(error.message);
        }
        throw error;
      }
    },
  );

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
    priority?: DecisionCardPriority | undefined;
    because?: string | undefined;
    chose?: { pick: string; choiceId?: string | undefined } | undefined;
    deciders?: string[] | undefined;
    answer?:
      | {
          answer: Exclude<DecisionCardAnswerKind, "seen">;
          choiceId?: string | undefined;
          theirWords: string;
        }
      | undefined;
  };

  const priorityOf = (
    place: Pick<DecisionStackEntry, "priority" | "priorityByPerson"> &
      Partial<Pick<PlacedDecisionCardRow, "priorityReason">>,
  ) => ({
    priority: place.priority,
    ...(place.priorityByPerson ? { theySetPriority: true } : {}),
    ...(place.priorityReason ? { priorityBecause: place.priorityReason.because } : {}),
  });

  /** Where a card stands among those from this workspace that wait for the person now. */
  const standing = async (subjectId: string, cardId: string) => {
    const now = Date.now();
    const entries = await readDecisionStack(db, { accountId, subjectId, workspaceId });
    const mine = entries.find((each) => each.cardId === cardId);
    const awake = entries.filter(
      (each) => each.awayUntil === null || Date.parse(each.awayUntil) <= now,
    );
    const index = awake.findIndex((each) => each.cardId === cardId);
    return {
      ...(mine ? priorityOf(mine) : {}),
      ...(index < 0 ? {} : { position: index + 1, waiting: awake.length }),
    };
  };

  const changePriority = (subjectId: string, cardId: string, priority: DecisionCardPriority) =>
    writeForAttempt(subjectId, (tx) =>
      setDecisionCardPriorityInTransaction(tx, { accountId, workspaceId, cardId, priority }),
    );

  /** How many answers the card had when a call first read it. */
  type AnswersRead = { answers?: number };

  const post = async (subjectId: string, args: Args, read: AnswersRead) => {
    const { key, card: draft } = args;
    if (!key || !draft) throw new ToolArgumentError("post needs key and card");
    if (draft.assume?.at && Date.parse(draft.assume.at) <= Date.now()) {
      throw new ToolArgumentError(
        "card.assume.at has passed already. Give a time that leaves them a chance to answer, or go on without a card.",
      );
    }
    const previous = await ownCard(key);
    if (previous && !args.deciders && !previous.deciders.includes(subjectId)) {
      throw new ToolArgumentError(
        `${key} is a card for someone else in this chat, not for the person you work for now. Post this under another key. Naming people in deciders here moves that card to them and away from the people it asks now.`,
      );
    }
    // One given since then the agent can't know of, whatever it wrote in card.changed.
    const answers = previous?.answersTotal ?? 0;
    read.answers ??= answers;
    if (previous && answers > read.answers) {
      throw new DecisionCardConflictError("answered", previous.id);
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
    if (previous && previous.answers.length > 0 && !draft.changed) {
      throw new ToolArgumentError(
        "They already answered this card. Say in card.changed what is different since then, or use a new key for a new question.",
      );
    }
    await requirePictures(draft, deciders);
    const same =
      previous?.state === "waiting" &&
      stableJson([...previous.deciders].sort()) === stableJson([...deciders].sort()) &&
      stableJson(draftOf(previous)) === stableJson(comparable(draft));
    if (previous && same) {
      if (args.priority) await changePriority(subjectId, previous.id, args.priority);
      return {
        ok: true,
        cardId: previous.id,
        key,
        unchanged: true,
        ...(await standing(subjectId, previous.id)),
      };
    }
    const cardId = previous?.id ?? crypto.randomUUID();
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
          priority: args.priority,
          replaces: previous?.revision ?? null,
          replacesState: previous?.state,
          eventSequence,
          turnId: attempt().callerTurnId,
        });
        alerted = posted.alerted;
        return true;
      },
    );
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

  const withdraw = async ({ key, because, chose }: Args) => {
    if (!key) throw new ToolArgumentError("withdraw needs key");
    if (because && chose) {
      throw new ToolArgumentError(
        "Give because when the card no longer needs them, or chose when you go on with something yourself, not both",
      );
    }
    const card = await ownCard(key);
    if (!card) throw new ToolArgumentError(`This chat has no card with the key ${key}`);
    const closed = (state: DecisionCardRow["state"], assumed: DecisionCardRow["assumed"]) => ({
      ok: true,
      key,
      state,
      ...(assumed ? { wentWith: assumed.pick } : {}),
      withdrawn: false,
    });
    if (card.state !== "waiting") return closed(card.state, card.assumed);
    if (chose) requireMayAssume(card, chose);
    const target = { accountId, workspaceId, cardId: card.id };
    const withdrawn = await append(
      {
        type: "session.card.withdrawn",
        payload: SessionCardWithdrawnPayload.parse({
          cardId: card.id,
          title: card.title,
          ...(because ? { because } : {}),
          ...(chose ? { chose: chose.pick } : {}),
        }),
      },
      async (tx) =>
        chose
          ? (await assumeDecisionCardInTransaction(tx, {
              ...target,
              revision: card.revision,
              pick: chose,
            })) !== null
          : await withdrawDecisionCardInTransaction(tx, { ...target, because }),
    );
    if (withdrawn) return { ok: true, key, withdrawn, ...(chose ? { wentWith: chose.pick } : {}) };
    // Something came first: another call that took it back, its own time, or an answer.
    const now = await ownCard(key);
    if (now?.state === "withdrawn" || now?.state === "assumed") {
      return closed(now.state, now.assumed);
    }
    const answered = now?.state === "with_agent" || now?.state === "done";
    // Otherwise it was posted again since, and that one is still to withdraw.
    throw new DecisionCardConflictError(answered ? "answered" : "changed", card.id);
  };

  const list = async (subjectId: string) => {
    const [{ entries, shown, inPrivate }, own] = await Promise.all([
      readStack(subjectId),
      listSessionDecisionCards(db, {
        workspaceId,
        sessionId,
        limit: OWN_CARDS_SHOWN,
        answers: ANSWERS_SHOWN,
      }),
    ]);
    const [placed, labels] = await Promise.all([
      readPlacedDecisionCards(db, subjectId, shown.slice(0, STACK_SHOWN), 0),
      decisionCardLabels(db, own.cards),
    ]);
    const stack = inPrivate ? placed : await withoutPrivateReasons(placed);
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
      // From the top.
      stack: stack.map((card) => ({
        cardId: card.id,
        ...(card.sessionId === sessionId ? { key: card.key } : { chat: card.sessionTitle }),
        kind: card.kind,
        ...priorityOf(card),
        title: card.title,
        ...otherwiseOf(card),
        ...(card.decideBy ? { decideBy: card.decideBy } : {}),
        ...(card.awayUntil ? { awayUntil: card.awayUntil } : {}),
        waitingSince: card.updatedAt,
      })),
      ...(shown.length > STACK_SHOWN ? { moreBelow: shown.length - STACK_SHOWN } : {}),
      ...(entries.length > shown.length ? { notShownHere: entries.length - shown.length } : {}),
      yourCards: own.cards.map((card) => ({
        key: card.key,
        cardId: card.id,
        title: card.title,
        state: card.state,
        ...(card.assumed ? { wentWith: card.assumed.pick, wentWithAt: card.assumed.at } : {}),
        ...(card.answers.length > 0 ? { answers: card.answers.map(said) } : {}),
        ...(card.answersTotal > card.answers.length
          ? { earlierAnswers: card.answersTotal - card.answers.length }
          : {}),
      })),
      ...(own.total > own.cards.length ? { yourOlderCards: own.total - own.cards.length } : {}),
    };
  };

  /** The card a priority or an answer names: this chat's by key, any it can see by id. */
  const target = async (subjectId: string, args: Args) => {
    if ((args.key === undefined) === (args.cardId === undefined)) {
      throw new ToolArgumentError("Name the card by key (yours) or by cardId (another chat's)");
    }
    const { shown } = await readStack(subjectId);
    const entry = shown.find((each) =>
      args.key
        ? each.sessionId === sessionId && each.key === args.key
        : each.cardId === args.cardId,
    );
    const [card] = entry ? await readPlacedDecisionCards(db, subjectId, [entry], 0) : [];
    if (!card) throw new ToolArgumentError("That card is not waiting in the stack this chat sees.");
    return { card, own: card.sessionId === sessionId };
  };

  /** This chat's own card that it went on without an answer to: they may still give one. */
  const assumedCard = async (subjectId: string, { key, cardId }: Args) => {
    if (key === undefined || cardId !== undefined) return null;
    const card = await ownCard(key);
    if (card?.state !== "assumed" || !card.deciders.includes(subjectId)) return null;
    return { card, own: true };
  };

  const prioritise = async (subjectId: string, args: Args) => {
    const { because, key, priority } = args;
    if (!priority) throw new ToolArgumentError("priority needs priority");
    if (key !== undefined && args.cardId === undefined) {
      const card = await ownCard(key);
      if (!card) throw new ToolArgumentError(`This chat has no card with the key ${key}`);
      await changePriority(subjectId, card.id, priority);
      return { ok: true, cardId: card.id, key, ...(await standing(subjectId, card.id)) };
    }
    const { card, own } = await target(subjectId, args);
    if (own) await changePriority(subjectId, card.id, priority);
    else {
      if (!because) {
        throw new ToolArgumentError(
          "Another chat's card needs because: why its priority changes, for the person to read",
        );
      }
      await writeForAttempt(subjectId, (tx) =>
        setDecisionCardPriorityForPersonInTransaction(tx, {
          accountId,
          workspaceId,
          cardId: card.id,
          subjectId,
          priority,
          reason: { agentSessionId: sessionId, because },
        }),
      );
    }
    return { ok: true, cardId: card.id, ...(await standing(subjectId, card.id)) };
  };

  const answer = async (subjectId: string, args: Args) => {
    const given = args.answer;
    if (!given) throw new ToolArgumentError("answer needs answer");
    const { card, own } = (await assumedCard(subjectId, args)) ?? (await target(subjectId, args));
    const { said } = decisionCardAnswerWords(card, {
      answer: given.answer,
      ...(given.choiceId ? { choiceId: given.choiceId } : {}),
      text: given.theirWords,
    });
    const answerId = crypto.randomUUID();
    const settle = (tx: Database, turnId: string | null) =>
      settleDecisionCardInTransaction(tx, {
        accountId,
        workspaceId,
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
    await sendAgentSessionMessage(deps, attempt(), {
      targetSessionId: card.sessionId,
      text: `The person you work for answered your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.key)}) in another chat, and that chat's agent passes it on.\n\n${said}`,
      idempotencyKey: answerId,
      withMessage: (tx) => settle(tx, null),
    });
    return { ok: true, cardId: card.id, recorded: true, sentTo: card.sessionTitle };
  };
}

/** What the card says happens without an answer. */
function otherwiseOf(card: Pick<DecisionCardRow, "content">) {
  const { ifYouWait, assume } = DecisionCardContent.parse(card.content);
  return { ifYouWait, ...(assume ? { assume } : {}) };
}

/** Throws unless the agent may go on with this by itself. */
function requireMayAssume(
  card: Pick<DecisionCardRow, "kind" | "content">,
  chose: { choiceId?: string | undefined },
): void {
  const { choices, draft } = DecisionCardContent.parse(card.content);
  if (card.kind === "fyi") {
    throw new ToolArgumentError("An FYI asks nothing, so withdraw it without chose");
  }
  if (draft) {
    throw new ToolArgumentError(
      "This card holds text that goes out only on their yes, so you can't choose for them. Withdraw it with because, or wait.",
    );
  }
  if (chose.choiceId !== undefined && !choices.some((choice) => choice.id === chose.choiceId)) {
    throw new ToolArgumentError("chose.choiceId is not one of the card's choices");
  }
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
    assume: draft.assume?.at
      ? { ...draft.assume, at: new Date(draft.assume.at).toISOString() }
      : draft.assume,
  };
}
