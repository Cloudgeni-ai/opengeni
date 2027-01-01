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
  decisionCardContentOf,
  DecisionCardPriority,
  SessionCardPostedPayload,
  SessionCardWithdrawnPayload,
  stableJson,
} from "@opengeni/contracts";
import {
  acceptSessionUserMessage,
  type ApiRouteDeps,
  DECISION_CARD_ANSWER_EVENT_PREFIX,
  decisionCardAnswerContext,
  decisionCardAnswerWords,
  decisionCardLabels,
  requireSessionAuthorizations,
  sendAgentSessionMessage,
} from "@opengeni/core";
import {
  assumeDecisionCardInTransaction,
  compareInStack,
  type Database,
  type DecisionCardAnswerRow,
  DecisionCardConflictError,
  DecisionCardNotFoundError,
  type DecisionCardRow,
  decisionCardAssumptionsAvailable,
  decisionCardChatAudience,
  getFilesForSubject,
  getInboxItem,
  getMemberNotificationsAllowed,
  getSessionDecisionCard,
  getSessionInboxRecipient,
  listSessionDecisionCards,
  listSharedChats,
  type PlacedDecisionCardRow,
  postDecisionCardInTransaction,
  readPlacedDecisionCards,
  readStackItems,
  setDecisionCardPriorityForPersonInTransaction,
  setDecisionCardPriorityInTransaction,
  setStackRequestPriorityInTransaction,
  settleDecisionCardInTransaction,
  type StackItem,
  type StackRequestRow,
  withdrawConnectorActionWaitInTransaction,
  withdrawDecisionCardInTransaction,
  withWorkspaceSubjectRls,
  WORKSPACE_CONTENT_FLOW_REFUSED_MESSAGE,
  writeDecisionCardForAttempt,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced } from "@opengeni/events";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HTTPException } from "hono/http-exception";
import * as z from "zod/v4";
import {
  type CardsElsewhere,
  EVERY_WORKSPACE,
  readableCardWorkspaces,
  requireCardWorkspace,
} from "./decision-cards-elsewhere";
import { requireMember } from "./notification-tools";
import type { SessionAdminReach } from "./session-admin-access-tools";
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

const decidersInput = z
  .array(z.string().trim().min(1).max(320))
  .min(1)
  .max(DECISION_CARD_DECIDERS_MAX);

/**
 * The draft, and two fields that belong beside it but that agents also write
 * inside it: `post` counts them when they don't stand beside it. The schema
 * agents read stays the draft's own.
 */
const cardInput = DecisionCardDraft.safeExtend({
  priority: z.unknown().optional(),
  deciders: z.unknown().optional(),
}).meta({
  properties: z.toJSONSchema(DecisionCardDraft, { io: "input", target: "draft-7" }).properties,
});

const decisionCardInput = {
  action: z.enum(["post", "priority", "withdraw", "list", "answer"]),
  key: z.string().trim().min(1).max(DECISION_CARD_KEY_MAX_CHARS).optional(),
  cardId: z
    .string()
    .max(60)
    .optional()
    .describe("As list returned it, or as an email's result gave it."),
  workspaceId: z
    .string()
    .max(60)
    .optional()
    .describe(
      "Only in a private chat with full access. For list: another workspace's id, or all for every workspace in one order. For priority and answer: as list returned it. Omit for this workspace.",
    ),
  card: cardInput.optional().describe("With post: the whole card."),
  priority: DecisionCardPriority.optional().describe("Omit to keep what the card has."),
  because: z
    .string()
    .trim()
    .min(1)
    .max(DECISION_CARD_BECAUSE_MAX_CHARS)
    .optional()
    .describe("Why, for them to read."),
  chose: z
    .object({
      pick: z.string().trim().min(1).max(DECISION_CARD_ASSUME_MAX_CHARS),
      choiceId: z.string().max(40).optional(),
    })
    .strict()
    .optional()
    .describe("With withdraw."),
  deciders: decidersInput
    .optional()
    .describe(
      "With post: workspace members who may answer, by person id, email or name; the first answer counts. Omit for the person you work for.",
    ),
  answer: z
    .object({
      answer: z.enum(["yes", "no", "choice", "words"]),
      choiceId: z.string().max(40).optional(),
      theirWords: z.string().trim().min(1).max(4_000),
    })
    .strict()
    .optional(),
};

export function registerDecisionCardTool(input: {
  server: McpServer;
  deps: ApiRouteDeps;
  grant: AccessGrant;
  sessionId: string;
  authorize: () => Promise<void>;
  /** The calling attempt; cards are fenced to it. */
  attempt: () => ReturnType<typeof exactAgentCommandContext>;
  /** What full access lets this turn do in the person's other workspaces. */
  reach: SessionAdminReach | null;
  json: JsonResult;
}): void {
  const { server, deps, grant, sessionId, authorize, attempt, reach, json } = input;
  const { accountId, workspaceId } = grant;
  const { db } = deps;
  const tools = grant.metadata?.["firstPartyMcpTools"];
  const asksForSecrets = Array.isArray(tools) && tools.includes("secret_search");

  /**
   * Everything the agent may know about its person's stack in one workspace,
   * cards and requests: this one, or another that full access opened.
   */
  const readStack = async (subjectId: string, there: AccessGrant = grant) => {
    const [items, inPrivate] = await Promise.all([
      readStackItems(db, { accountId, subjectId, workspaceId: there.workspaceId }),
      chatIsPrivate(subjectId),
    ]);
    // What others in this chat could read must be theirs to read already: a
    // shared chat learns only of what waits in shared chats.
    const visible = items.filter((item) => inPrivate || !item.sessionPrivate);
    const readable = await readableChats(
      visible.map((item) => item.sessionId),
      there,
    );
    const shown = visible.filter((item) => readable.has(item.sessionId));
    return { items, shown, inPrivate };
  };

  const chatIsPrivate = async (subjectId: string): Promise<boolean> =>
    (
      await decisionCardChatAudience(db, {
        accountId,
        workspaceId,
        sessionId,
        subjectIds: [subjectId],
      })
    ).private;

  const elsewhere = async (
    subjectId: string,
    args: Record<string, unknown>,
  ): Promise<CardsElsewhere> => ({
    here: grant,
    inPrivate: await chatIsPrivate(subjectId),
    reach,
    subjectId,
    call: { toolName: "decision_card", arguments: args, input: decisionCardInput },
  });

  /** Which of these chats this agent may read. */
  const readableChats = async (
    chats: readonly string[],
    there: AccessGrant = grant,
  ): Promise<Set<string>> => {
    const others = [...new Set(chats)].filter((chat) => chat !== sessionId);
    const decisions =
      others.length === 0
        ? []
        : await requireSessionAuthorizations(deps, there, {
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
   * The chats whose reasons this chat may learn. A reason was written in the
   * chat that changed the priority, so what others can read here must come from
   * a chat they could open.
   */
  const chatsWithOpenReasons = async (
    rows: ReadonlyArray<Pick<PlacedDecisionCardRow, "priorityReason">>,
  ): Promise<Set<string>> => {
    const from = rows.flatMap(({ priorityReason }) => priorityReason?.agentSessionId ?? []);
    return await readableChats([...(await listSharedChats(db, workspaceId, from))]);
  };

  const ownCard = (key: string) => getSessionDecisionCard(db, { workspaceId, sessionId, key });

  /** Save a card with its chat event. False when `write` declined; the turn must still be ours. */
  const append = async (
    event: {
      type: "session.card.posted" | "session.card.withdrawn" | "session.approval.withdrawn";
      payload: unknown;
    },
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
    /** The transaction it belongs to, when there is one already. */
    within: Database = db,
  ): Promise<void> => {
    const saved = await writeDecisionCardForAttempt(within, { ...attempt(), subjectId }, write);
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
        "Put something your person must decide, or should know, on a card in their one stack across all their chats. They answer with a tap or a few words, and the answer reaches this chat as a message from them and wakes you. So post the card, then carry on with other work or end your turn: never wait for it, repeat the question in the chat or also notify them. If you need their answer to go on, ask on a card, not at the end of your reply, even while they are in the chat. For anything that needs their answer, use a card instead of notify_user. Use request_human_input only when this turn can do nothing without the answer; it stands in the same stack.",
        `Never ask for a password, key or code on a card${asksForSecrets ? ": use request_human_input with kind secret" : ""}.`,
        "When a tool call itself asks for their approval, just make it: that approval is the card. If it would run without asking and they must say yes first, ask on a card before you make it, with the exact text in draft.",
        "post needs key (your stable name for the question, such as 'release-2.4') and card. The same key again replaces the card and asks them again, with their earlier answers kept; say in changed what is different since they last answered. Do the work first, then write for someone who hasn't read this chat and has one minute. title is the question itself, body only what they need to decide, suggestion what you would pick and its downside, ifYouWait what happens, and when, if they don't answer. One decision per card. Use choices for 'which one', and draft for the exact text that goes out on a yes. A picture is a published image's file id: look at the image at full size first, since it must show exactly what the card says it shows. kind fyi asks for nothing.",
        "priority is what waiting costs them. 5: something is being lost or is broken right now. 4: after today it costs money, a deadline or a promise. 3: someone, or you, stands still until they answer. 2: no hurry; the default. 1: good to know; the default for an fyi. Choose by these meanings, never to be seen sooner: every agent uses the same scale. Equals stand by the nearest decideBy, then the oldest, so set decideBy when there is a real one. A priority they set themselves stays. A decision at 5 or 4 alerts their phone, if they have one set up, when it is new, comes back after an answer or rises: phoneAlerted says whether it did. What can't wait for them to look needs a call instead.",
        "assume is what you go on with if they don't answer: pick, a few words that fit after 'Otherwise:', and at, when. The card then closes with it and wakes you. Without at, close it yourself once you go on. They can still change it afterwards, and you get their answer as a message. Never assume a yes to something that needs their approval, such as sending, paying or deleting.",
        "action priority changes a waiting card when what waiting costs has changed; it never alerts. Yours by key. Another chat's in this workspace, or a question or approval, by cardId, as they agreed with you or asked, with because: the reason they see, best in their own words. withdraw takes your card back as soon as it no longer needs them, with because; if you go on with something before they answer, pass chose too and the card closes with that. list shows what waits for them from this workspace, from the top, questions and approvals too, as far as this chat may see it, then your own cards with their latest answers; it counts what it leaves out.",
        "action answer records an answer they have told you in a message, with their own words in theirWords: on your card by key, on another chat's in this workspace by cardId. Never answer from what you think they would say. If list shows theyTookBack, they took that answer back: answer again only with what they tell you afterwards. Questions and approvals only they can answer.",
      ].join(" "),
      inputSchema: decisionCardInput,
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
        if (args.workspaceId === workspaceId) args.workspaceId = undefined;
        requireWorkspaceFits(args);
        switch (args.action) {
          case "post": {
            const read: AnswersRead = {};
            return json(await asItIsNow(() => post(owner.subjectId, args, read)));
          }
          case "withdraw":
            return json(await asItIsNow(() => withdraw(owner.subjectId, args)));
          case "list":
            return json(await list(owner.subjectId, args));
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
    workspaceId?: string | undefined;
    card?: z.infer<typeof cardInput> | undefined;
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
    place: Pick<StackItem, "priority" | "priorityByPerson"> &
      Partial<Pick<PlacedDecisionCardRow, "priorityReason">>,
  ) => ({
    priority: place.priority,
    ...(place.priorityByPerson ? { theySetPriority: true } : {}),
    ...(place.priorityReason ? { priorityBecause: place.priorityReason.because } : {}),
  });

  /** Where a card stands among what waits for the person in its workspace now. */
  const standing = async (subjectId: string, cardId: string, there = workspaceId) => {
    const now = Date.now();
    const items = await readStackItems(db, { accountId, subjectId, workspaceId: there });
    const mine = items.find((each) => each.id === cardId);
    const awake = items.filter(
      (each) => each.awayUntil === null || Date.parse(each.awayUntil) <= now,
    );
    const index = awake.findIndex((each) => each.id === cardId);
    return {
      ...(mine ? priorityOf(mine) : {}),
      ...(index < 0 ? {} : { position: index + 1, waiting: awake.length }),
    };
  };

  const changePriority = (subjectId: string, cardId: string, priority: DecisionCardPriority) =>
    writeForAttempt(subjectId, (tx) =>
      setDecisionCardPriorityInTransaction(tx, { accountId, workspaceId, cardId, priority }),
    );

  /** What stands inside the card instead of beside it, held to what it must be there. */
  const insideCard = <T>(name: string, schema: z.ZodType<T>, value: unknown): T | undefined => {
    if (value === undefined) return undefined;
    const read = schema.safeParse(value);
    if (read.success) return read.data;
    const { path, message } = read.error.issues[0]!;
    throw new ToolArgumentError(`${["card", name, ...path].join(".")}: ${message}`);
  };

  /** How many answers the card had when a call first read it. */
  type AnswersRead = { answers?: number };

  const post = async (subjectId: string, args: Args, read: AnswersRead) => {
    if (!args.key || !args.card) throw new ToolArgumentError("post needs key and card");
    const { key } = args;
    const { priority: priorityInside, deciders: decidersInside, ...draft } = args.card;
    const priority = args.priority ?? insideCard("priority", DecisionCardPriority, priorityInside);
    const named = args.deciders ?? insideCard("deciders", decidersInput, decidersInside);
    if (draft.assume?.at && Date.parse(draft.assume.at) <= Date.now()) {
      throw new ToolArgumentError(
        "card.assume.at has passed already. Give a time that leaves them a chance to answer, or go on without a card.",
      );
    }
    if (draft.assume?.at && !(await decisionCardAssumptionsAvailable(db))) {
      throw new ToolArgumentError(
        "Cards can't close by themselves at a time here yet. Post it again with assume but without at, and close it yourself with withdraw and chose when you go on.",
      );
    }
    const previous = await ownCard(key);
    if (previous && !named && !previous.deciders.includes(subjectId)) {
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
    const deciders = named
      ? (await Promise.all(named.map((each) => requireMember(deps, grant, each)))).map(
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
    if (previous?.answers.some((each) => !each.takenBackAt) && !draft.changed) {
      throw new ToolArgumentError(
        "They already answered this card. Say in card.changed what is different since then, or use a new key for a new question.",
      );
    }
    await requirePictures(draft, deciders);
    const same =
      previous?.state === "waiting" &&
      stableJson([...previous.deciders].sort()) === stableJson([...deciders].sort()) &&
      stableJson(draftOf(previous)) ===
        stableJson(comparable({ ...draft, ...decisionCardContentOf(draft) }));
    if (previous && same) {
      if (priority) await changePriority(subjectId, previous.id, priority);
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
          priority,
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

  /**
   * An email of this chat that waits without its turn, by the id its tool
   * result gave or the one it stands under in the person's list.
   */
  const withdrawEmail = async (subjectId: string, id: string, because: string | undefined) => {
    const item = z.uuid().safeParse(id).success
      ? await getInboxItem(db, { itemId: id, accountId, subjectId })
      : null;
    const approvalId =
      item?.kind === "approval" && item.sessionId === sessionId ? item.sourceKey : id;
    const withdrawn = await append(
      {
        type: "session.approval.withdrawn",
        payload: { approvalId, ...(because ? { because } : {}) },
      },
      async (tx) =>
        await withdrawConnectorActionWaitInTransaction(tx, { workspaceId, sessionId, approvalId }),
    );
    if (withdrawn) return { ok: true, cardId: id, withdrawn };
    throw new ToolArgumentError(
      `No undecided email of this chat has the id ${id}. An email that was already approved, declined or taken back can't be withdrawn. To withdraw one of your own cards, use its key.`,
    );
  };

  const withdraw = async (subjectId: string, { key, cardId, because, chose }: Args) => {
    if (!key && cardId) return await withdrawEmail(subjectId, cardId, because);
    if (!key) throw new ToolArgumentError("withdraw needs key");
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
              because,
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

  const list = async (subjectId: string, args: Args) => {
    const asked = args.workspaceId;
    const others = asked
      ? await readableCardWorkspaces(deps, await elsewhere(subjectId, args), asked)
      : { open: [], refused: [] };
    const names = new Map(others.open.map((each) => [each.grant.workspaceId, each.name]));
    const stacks = await Promise.all([
      ...(asked && asked !== EVERY_WORKSPACE ? [] : [readStack(subjectId)]),
      ...others.open.map((each) => readStack(subjectId, each.grant)),
    ]);
    const items = stacks.flatMap((each) => each.items);
    const shown = stacks.flatMap((each) => each.shown).sort(compareInStack);
    const inPrivate = stacks.every((each) => each.inPrivate);
    const own = await listSessionDecisionCards(db, {
      workspaceId,
      sessionId,
      limit: OWN_CARDS_SHOWN,
      answers: ANSWERS_SHOWN,
    });
    const top = shown.slice(0, STACK_SHOWN);
    const [placed, labels] = await Promise.all([
      readPlacedDecisionCards(
        db,
        subjectId,
        top.flatMap((item) => item.card ?? []),
        // The newest tells whether they took back what an agent answered.
        1,
      ),
      decisionCardLabels(db, own.cards),
    ]);
    const reasons = inPrivate
      ? null
      : await chatsWithOpenReasons([...placed, ...top.flatMap((item) => item.request ?? [])]);
    const cards = new Map(placed.map((card) => [card.id, card]));
    const priority = (row: PlacedDecisionCardRow | StackRequestRow) => {
      const from = row.priorityReason?.agentSessionId;
      const open = from !== undefined && (reasons?.has(from) ?? true);
      return priorityOf(open ? row : { ...row, priorityReason: null });
    };
    const said = (answer: DecisionCardAnswerRow, whole: boolean) => ({
      by: labels.get(answer.subjectId) ?? "A teammate",
      answer: answer.answer,
      ...(answer.choiceId ? { choiceId: answer.choiceId } : {}),
      said: answer.said.slice(0, SAID_SHOWN_CHARS),
      // The whole answer is the message this chat got.
      ...(answer.said.length > SAID_SHOWN_CHARS ? { saidShortened: true } : {}),
      ...(answer.draft ? { draftTheyChanged: whole ? answer.draft : true } : {}),
      at: answer.createdAt,
      ...(answer.takenBackAt ? { takenBack: true } : {}),
    });
    return {
      ok: true,
      // From the top.
      stack: top.flatMap(({ id, request }) => {
        const card = cards.get(id);
        const row = request ?? card;
        // Settled since the stack was read.
        if (!row) return [];
        const last = card?.answers.at(-1);
        return {
          cardId: id,
          ...(row.sessionId !== sessionId
            ? { chat: row.sessionTitle }
            : card
              ? { key: card.key }
              : { chat: "this chat" }),
          ...(row.workspaceId === workspaceId
            ? {}
            : { workspaceId: row.workspaceId, workspace: names.get(row.workspaceId) }),
          kind: row.kind,
          ...priority(row),
          title: row.title,
          ...(card ? otherwiseOf(card) : {}),
          ...(last?.takenBackAt ? { theyTookBack: last.said.slice(0, SAID_SHOWN_CHARS) } : {}),
          ...(row.decideBy ? { decideBy: row.decideBy } : {}),
          ...(row.awayUntil ? { awayUntil: row.awayUntil } : {}),
          waitingSince: card?.updatedAt ?? row.createdAt,
        };
      }),
      ...(shown.length > STACK_SHOWN ? { moreBelow: shown.length - STACK_SHOWN } : {}),
      ...(items.length > shown.length ? { notShownHere: items.length - shown.length } : {}),
      ...(others.refused.length > 0
        ? {
            leftOut: {
              workspaces: others.refused,
              because: WORKSPACE_CONTENT_FLOW_REFUSED_MESSAGE,
            },
          }
        : {}),
      yourCards: own.cards.map((card) => ({
        key: card.key,
        cardId: card.id,
        title: card.title,
        state: card.state,
        ...(card.assumed ? { wentWith: card.assumed.pick, wentWithAt: card.assumed.at } : {}),
        ...(card.answers.length > 0
          ? {
              // What to send, for a card whose answer is still being acted on.
              answers: card.answers.map((answer, at) =>
                said(answer, card.state === "with_agent" && at === card.answers.length - 1),
              ),
            }
          : {}),
        ...(card.answersTotal > card.answers.length
          ? { earlierAnswers: card.answersTotal - card.answers.length }
          : {}),
      })),
      ...(own.total > own.cards.length ? { yourOlderCards: own.total - own.cards.length } : {}),
    };
  };

  /** What a priority or an answer names: this chat's card by key, anything it can see by id. */
  const target = async (
    subjectId: string,
    args: Args,
    there?: AccessGrant,
  ): Promise<{ request: StackRequestRow } | { card: PlacedDecisionCardRow; own: boolean }> => {
    if ((args.key === undefined) === (args.cardId === undefined)) {
      throw new ToolArgumentError("Name the card by key (yours) or by cardId (another chat's)");
    }
    const { shown } = await readStack(subjectId, there);
    const item = shown.find((each) =>
      args.key
        ? each.sessionId === sessionId && each.card?.key === args.key
        : each.id === args.cardId,
    );
    if (item?.request) return { request: item.request };
    const [card] = item ? await readPlacedDecisionCards(db, subjectId, [item.card], 0) : [];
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
    const there = args.workspaceId
      ? await requireCardWorkspace(deps, await elsewhere(subjectId, args), args.workspaceId, "read")
      : null;
    if (key !== undefined && args.cardId === undefined) {
      const card = await ownCard(key);
      if (!card) throw new ToolArgumentError(`This chat has no card with the key ${key}`);
      await changePriority(subjectId, card.id, priority);
      return { ok: true, cardId: card.id, key, ...(await standing(subjectId, card.id)) };
    }
    const found = await target(subjectId, args, there?.grant);
    const cardId = "request" in found ? found.request.id : found.card.id;
    if ("own" in found && found.own) await changePriority(subjectId, cardId, priority);
    else {
      if (!because) {
        throw new ToolArgumentError(
          "This needs because: why its priority changes, for the person to read",
        );
      }
      const reason = { agentSessionId: sessionId, because };
      const write = (tx: Database) =>
        "request" in found
          ? setStackRequestPriorityInTransaction(tx, found.request, {
              subjectId,
              priority,
              byPerson: false,
              reason,
            })
          : setDecisionCardPriorityForPersonInTransaction(tx, {
              accountId,
              workspaceId: there?.grant.workspaceId ?? workspaceId,
              cardId,
              subjectId,
              priority,
              reason,
            });
      await writeForAttempt(subjectId, (tx) =>
        there ? withWorkspaceSubjectRls(tx, there.grant.workspaceId, subjectId, write) : write(tx),
      );
    }
    return { ok: true, cardId, ...(await standing(subjectId, cardId, there?.grant.workspaceId)) };
  };

  const answer = async (subjectId: string, args: Args) => {
    const given = args.answer;
    if (!given) throw new ToolArgumentError("answer needs answer");
    const there = args.workspaceId
      ? await requireCardWorkspace(
          deps,
          await elsewhere(subjectId, args),
          args.workspaceId,
          "write",
        )
      : null;
    const found =
      (await assumedCard(subjectId, args)) ?? (await target(subjectId, args, there?.grant));
    if ("request" in found) {
      throw new ToolRefusal(
        "Only the person can answer a question or an approval themselves, in their stack or in that chat.",
      );
    }
    const { card, own } = found;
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
    if (there) {
      // Agents message each other only within a workspace, so there it is the
      // person's own message, as when they answer the card themselves.
      await acceptSessionUserMessage(deps, there.grant, card.workspaceId, card.sessionId, {
        text: said,
        modelContext: decisionCardAnswerContext(
          card,
          "in another chat, and that chat's agent passes it on",
        ),
        clientEventId: `${DECISION_CARD_ANSWER_EVENT_PREFIX}${answerId}`,
        delivery: "add_or_send",
        origin: "operator",
        withAcceptedTurn: async (tx, turnId) => {
          // Still the calling turn's to do, though the message is another chat's.
          await writeForAttempt(subjectId, async () => {}, tx);
          await settle(tx, turnId);
        },
      });
      return { ok: true, cardId: card.id, recorded: true, sentTo: card.sessionTitle };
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

/** Another workspace is only for what `list` shows there, by its id. */
function requireWorkspaceFits(args: {
  action: string;
  key?: string | undefined;
  workspaceId?: string | undefined;
}): void {
  const { action, key, workspaceId } = args;
  if (workspaceId === undefined || action === "list") return;
  if (action !== "priority" && action !== "answer") {
    throw new ToolArgumentError(`${action} works only on this chat's own cards: omit workspaceId`);
  }
  if (workspaceId === EVERY_WORKSPACE || key !== undefined) {
    throw new ToolArgumentError(
      `${action} needs the workspaceId and cardId of one card, as list gave them`,
    );
  }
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

function comparable(
  draft: DecisionCardContent & Pick<DecisionCardDraft, "kind" | "title" | "decideBy">,
) {
  return {
    ...draft,
    decideBy: draft.decideBy === null ? null : new Date(draft.decideBy).toISOString(),
    assume: draft.assume?.at
      ? { ...draft.assume, at: new Date(draft.assume.at).toISOString() }
      : draft.assume,
  };
}
