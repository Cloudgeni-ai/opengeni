import { z } from "zod";
import * as primitives from "../primitives";
import { SessionAvatar } from "../bots";
import { defineSchema } from "../define-schema";
import { HumanInputQuestionKind, HumanInputResponse } from "../sessions/human-input";
import { SkillReviewReference } from "../skills";
import {
  DECISION_CARD_DRAFT_LINE_MAX_CHARS,
  DECISION_CARD_DRAFT_TEXT_MAX_CHARS,
} from "../tool-review-text";

// Decision cards (docs/decision-cards.md): what agents need a person for, as
// one ordered stack across chats. A card is posted by an agent in its own
// chat; answering it sends that chat an ordinary message from the person.

export const DECISION_CARD_KEY_MAX_CHARS = 120;
export const DECISION_CARD_TITLE_MAX_CHARS = 140;
export const DECISION_CARD_IF_YOU_WAIT_MAX_CHARS = 200;
export const DECISION_CARD_BODY_MAX_CHARS = 1_200;
export const DECISION_CARD_BUTTON_MAX_CHARS = 24;
export const DECISION_CARD_CHOICES_MAX = 6;
export const DECISION_CARD_PICTURES_MAX = 4;
export const DECISION_CARD_FACTS_MAX = 5;
export const DECISION_CARD_DECIDERS_MAX = 5;
/** What an agent assumes, as a sentence that fits after "Otherwise:". */
export const DECISION_CARD_ASSUME_MAX_CHARS = 200;
export const DECISION_CARD_BECAUSE_MAX_CHARS = 300;
/** A card's own HTML. The inbox reads every waiting card at once, so it stays small. */
export const DECISION_CARD_HTML_MAX_CHARS = 20_000;
/** What the controls in a card's HTML say, sent with the answer. */
export const DECISION_CARD_FIELDS_MAX = 60;
export const DECISION_CARD_FIELDS_MAX_CHARS = 20_000;
export const DECISION_CARD_FIELDS_SAID_MAX_CHARS = 10_000;
/** How long a settled card stays in the stack response, for "Answered today". */
export const DECISION_CARD_SETTLED_HOURS = 48;

const line = (max: number) => z.string().trim().min(1).max(max);

// Agents read these in the card tool's schema, where a pattern costs more than
// the rest of the field together, so the check is ours and the schema names the format.
const cardFileId = () =>
  z
    .string()
    .refine((value) => primitives.uuid.safeParse(value).success, "Not a file id")
    .meta({ format: "uuid" });
const instant = () =>
  z
    .string()
    .refine(
      (value) => z.string().datetime({ offset: true }).safeParse(value).success,
      "Give a date and time with its UTC offset, such as 2026-03-01T15:00:00+01:00",
    )
    .meta({ format: "date-time" });

/** A picture on a card: a file of the workspace, and what it shows. */
export const DecisionCardPicture = /* @__PURE__ */ defineSchema(() =>
  z.object({ fileId: cardFileId(), shows: line(200) }),
);

export type DecisionCardPicture = z.infer<typeof DecisionCardPicture>;

/** One of the ways to answer a card that asks "which", not "yes or no". */
export const DecisionCardChoice = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: line(40),
    label: line(60),
    note: line(120).optional(),
    picture: DecisionCardPicture.optional(),
  }),
);

export type DecisionCardChoice = z.infer<typeof DecisionCardChoice>;

export const DecisionCardKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** Something the agent needs the person to settle. */
    "decision",
    /** Something worth knowing that asks for nothing. */
    "fyi",
  ]),
);

export type DecisionCardKind = z.infer<typeof DecisionCardKind>;

/**
 * What waiting costs the person, and so where a card stands in their stack:
 *
 * - 5: something is being lost or is broken right now.
 * - 4: after today it costs money, a deadline or a promise.
 * - 3: someone, or an agent, stands still until they answer.
 * - 2: no hurry. What a decision has unless its agent says otherwise.
 * - 1: good to know. What an FYI has unless its agent says otherwise.
 *
 * The highest comes first, then the nearest `decideBy`, then the oldest card.
 */
export const DecisionCardPriority = /* @__PURE__ */ defineSchema(() => z.literal([1, 2, 3, 4, 5]));

export type DecisionCardPriority = z.infer<typeof DecisionCardPriority>;

/** What a card says, apart from its title. Text renders as Markdown only where noted. */
export const DecisionCardContent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    body: z
      .string()
      .trim()
      .max(DECISION_CARD_BODY_MAX_CHARS)
      .default("")
      .describe("Short Markdown."),
    html: z
      .string()
      .trim()
      .min(1)
      .max(DECISION_CARD_HTML_MAX_CHARS)
      .nullable()
      .default(null)
      .describe(
        "Your own HTML fragment, shown in place of body. Only where words fall short: picking several of many, setting an amount, reading a chart, editing a text, comparing drawings. Read the visualize Skill first: same page and classes, but no site tools. The title and the buttons are drawn around it, so leave those out. It is about 320 px wide on a phone and 580 px on a computer. Give each control that goes with their yes a name, a label and the value you suggest, and data-says where its value doesn't read well. body still says it all in words, for where HTML can't be drawn; a yes without values is a yes to body.",
      ),
    ifYouWait: line(DECISION_CARD_IF_YOU_WAIT_MAX_CHARS)
      .nullable()
      .default(null)
      .describe("Required on a decision without assume."),
    assume: z
      .object({
        pick: line(DECISION_CARD_ASSUME_MAX_CHARS),
        choiceId: line(40).optional(),
        at: instant().optional(),
      })
      .nullable()
      .default(null),
    /** What the agent would pick, and what it costs. */
    suggestion: z
      .object({ pick: line(200), downside: line(300).optional() })
      .nullable()
      .default(null),
    facts: z
      .array(z.object({ label: line(40), value: line(120) }))
      .max(DECISION_CARD_FACTS_MAX)
      .default([]),
    draft: z
      .object({
        to: line(DECISION_CARD_DRAFT_LINE_MAX_CHARS).optional(),
        subject: line(DECISION_CARD_DRAFT_LINE_MAX_CHARS).optional(),
        text: z.string().trim().min(1).max(DECISION_CARD_DRAFT_TEXT_MAX_CHARS),
      })
      .nullable()
      .default(null),
    pictures: z.array(DecisionCardPicture).max(DECISION_CARD_PICTURES_MAX).default([]),
    choices: z.array(DecisionCardChoice).max(DECISION_CARD_CHOICES_MAX).default([]),
    /** A choice's id, or `no` for the no button. */
    suggestedChoiceId: line(40)
      .nullable()
      .default(null)
      .describe(
        'Starts selected. To suggest the noLabel button, give "no": that button then stands out.',
      ),
    link: z
      .object({
        url: z
          .string()
          .trim()
          .max(2_000)
          .regex(/^https:\/\//iu),
        label: line(60),
      })
      .nullable()
      .default(null),
    yesLabel: line(DECISION_CARD_BUTTON_MAX_CHARS).default("Yes"),
    /**
     * Only their own words can answer: the card has no yes button. `yesLabel`
     * stays a string beside it, for readers from before this.
     */
    wordsOnly: z.boolean().default(false),
    noLabel: line(DECISION_CARD_BUTTON_MAX_CHARS).nullable().default(null),
    changed: line(400).nullable().default(null),
  }),
);

export type DecisionCardContent = z.infer<typeof DecisionCardContent>;

/** A card as an agent writes it. `decisionCardContentOf` makes the content that is kept of it. */
export const DecisionCardDraft = /* @__PURE__ */ defineSchema(() =>
  DecisionCardContent.omit({ wordsOnly: true })
    .extend({
      yesLabel: line(DECISION_CARD_BUTTON_MAX_CHARS)
        .nullable()
        .default("Yes")
        .describe("null when only their own words can answer: no yes button"),
      kind: DecisionCardKind.default("decision"),
      title: line(DECISION_CARD_TITLE_MAX_CHARS),
      decideBy: instant().nullable().default(null).describe("When an answer comes too late."),
    })
    .superRefine((card, context) => {
      const problem = (path: string, message: string) =>
        context.addIssue({ code: "custom", path: [path], message });
      if (card.html && !card.body) {
        problem("body", "Say in body what html shows, for where it can't be drawn");
      }
      if (card.kind === "decision" && !card.ifYouWait && !card.assume) {
        problem(
          "ifYouWait",
          "A decision says what happens if the person waits, or what you assume",
        );
      }
      if (card.assume && card.kind === "fyi") {
        problem("assume", "An FYI asks for nothing, so there is nothing to assume");
      }
      if (card.assume && card.draft) {
        problem("assume", "Text goes out only on the person's yes, never on an assumption");
      }
      if (card.yesLabel === null && card.draft) {
        problem(
          "yesLabel",
          "Text goes out only on the person's yes, so this card needs a yes button",
        );
      }
      if (card.kind === "fyi" && (card.choices.length > 0 || card.noLabel)) {
        problem("kind", "An FYI asks for nothing, so it has no choices or no-button");
      }
      if (card.choices.length === 1) problem("choices", "Give at least two choices, or none");
      const ids = card.choices.map((choice) => choice.id);
      if (new Set(ids).size !== ids.length) problem("choices", "Choice ids must be different");
      // `yes` on a card without choices says what such a card shows anyway.
      const suggestible = [
        ...ids,
        ...(card.noLabel ? ["no"] : []),
        ...(ids.length === 0 && card.yesLabel !== null ? ["yes"] : []),
      ];
      if (card.suggestedChoiceId && !suggestible.includes(card.suggestedChoiceId)) {
        problem(
          "suggestedChoiceId",
          card.suggestedChoiceId === "no"
            ? "The card has no noLabel to suggest"
            : card.noLabel
              ? 'The suggested choice is not one of the choices, or "no" for the no button'
              : "The suggested choice is not one of the choices",
        );
      }
      if (card.assume?.choiceId && !ids.includes(card.assume.choiceId)) {
        problem("assume", "The assumed choice is not one of the choices");
      }
    }),
);

export type DecisionCardDraft = z.infer<typeof DecisionCardDraft>;

/**
 * What a card keeps of what its agent wrote. Without a yes label a decision
 * takes only words; an FYI and a card with choices have a button all the same.
 */
export function decisionCardContentOf(draft: DecisionCardDraft): DecisionCardContent {
  const { kind, title: _title, decideBy: _decideBy, yesLabel, ...content } = draft;
  return {
    ...content,
    yesLabel: yesLabel ?? "Yes",
    wordsOnly: yesLabel === null && kind === "decision" && content.choices.length === 0,
  };
}

/** Where a card stands for the person who reads it. */
export const DecisionCardState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** It needs the person. */
    "waiting",
    /** They put it away until `awayUntil`. */
    "away",
    /** Answered; the agent is working on the answer. */
    "with_agent",
    /** Answered, and the agent's turn on the answer has ended. */
    "done",
    /** The agent took it back. */
    "withdrawn",
    /** Nobody answered, so the agent went on with `assumed`. An answer still counts. */
    "assumed",
  ]),
);

export type DecisionCardState = z.infer<typeof DecisionCardState>;

/** How a card was answered. */
export const DecisionCardAnswerKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "yes",
    "no",
    "choice",
    /** The person wrote or said something instead of pressing a button. */
    "words",
    /**
     * The person closed it without an answer. An FYI was read, and nothing is sent to
     * the agent; a decision was dismissed, and the agent is told it got no answer.
     */
    "seen",
  ]),
);

export type DecisionCardAnswerKind = z.infer<typeof DecisionCardAnswerKind>;

/** The person's version of a card's draft: the parts the draft has, a subject they emptied as "". */
export const DecisionCardDraftVersion = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      to: line(DECISION_CARD_DRAFT_LINE_MAX_CHARS).optional(),
      subject: z.string().trim().max(DECISION_CARD_DRAFT_LINE_MAX_CHARS).optional(),
      text: z.string().trim().min(1).max(DECISION_CARD_DRAFT_TEXT_MAX_CHARS),
    })
    .strict(),
);

export type DecisionCardDraftVersion = z.infer<typeof DecisionCardDraftVersion>;

export const DecisionCardAnswer = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    /** The card revision it answered. */
    revision: primitives.positiveInteger,
    /** Whose answer it is. */
    by: z.object({ subjectId: primitives.string, label: primitives.string }),
    /** The chat whose agent answered for them; null when they answered themselves. */
    agentSessionId: primitives.nullableUuid,
    answer: DecisionCardAnswerKind,
    choiceId: primitives.nullableString,
    /** The words the agent got. */
    said: primitives.string,
    /** Their version of the draft, when they changed it on the card; null when they didn't. */
    draft: DecisionCardDraftVersion.nullable().default(null),
    createdAt: primitives.string,
    /** When the person took back an answer an agent had given for them. */
    takenBackAt: primitives.nullableString.default(null),
  }),
);

export type DecisionCardAnswer = z.infer<typeof DecisionCardAnswer>;

/** Why an agent changed the priority of another chat's card, for the person to read. */
export const DecisionCardPriorityReason = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The chat whose agent changed it. */
    agentSessionId: primitives.uuid,
    because: primitives.string,
  }),
);

export type DecisionCardPriorityReason = z.infer<typeof DecisionCardPriorityReason>;

/** What an agent went on with when nobody had answered. */
export const DecisionCardAssumed = /* @__PURE__ */ defineSchema(() =>
  z.object({
    pick: primitives.string,
    /** The card's choice, when it was one of them. */
    choiceId: primitives.nullableString,
    at: primitives.string,
    /** Whether the agent went on before the time the card named, or named none. */
    early: primitives.boolean,
    /** Why it went on, when the agent said so, for the person to read. */
    because: primitives.string.optional(),
  }),
);

export type DecisionCardAssumed = z.infer<typeof DecisionCardAssumed>;

/** What else than an agent's card can stand in the stack: a record that lives in its chat. */
export const DecisionCardRequestKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** A question the agent's turn waits on (`request_human_input`). */
    "question",
    /** A tool call that waits for approval. */
    "approval",
    /** An account or service the agent waits to be connected. */
    "access",
    /** A goal paused until the person acts. */
    "goal_paused",
    /** A Skill change an agent made for the person, which waits for their approval. */
    "skill_change",
  ]),
);

export type DecisionCardRequestKind = z.infer<typeof DecisionCardRequestKind>;

/** The record behind a card that isn't an agent's own. It is read and answered through its chat. */
export const DecisionCardRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: DecisionCardRequestKind,
    /** The question's or approval's id, the connection card's key, or the Skill's version. */
    sourceKey: primitives.string,
    /** Which of the call's questions this is, when an MCP server asks. */
    round: primitives.positiveInteger.nullable(),
    /** Set on a Skill change: the exact version to read, approve or decline. */
    skill: z.lazy(() => SkillReviewReference).optional(),
  }),
);

export type DecisionCardRequest = z.infer<typeof DecisionCardRequest>;

export const DecisionCard = /* @__PURE__ */ defineSchema(() =>
  DecisionCardContent.extend({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    sessionTitle: primitives.nullableString,
    /** The chat's own avatar, and the agent it was started with, to show who asks. */
    sessionAvatar: SessionAvatar.nullable(),
    agentId: primitives.nullableUuid,
    kind: DecisionCardKind,
    title: primitives.string,
    decideBy: primitives.nullableString,
    /** In the reader's stack: their own choice when they made one, otherwise an agent's. */
    priority: DecisionCardPriority.default(2),
    /** Set while another chat's agent has changed the priority for the reader. */
    priorityReason: DecisionCardPriorityReason.nullable().default(null),
    state: DecisionCardState,
    /** Send it back with an answer: a card that changed since is not answered. */
    revision: primitives.positiveInteger,
    awayUntil: primitives.nullableString,
    /** Whether an answer can carry the person's own version of the draft. */
    draftEditable: primitives.boolean.default(false),
    /** Whether the agent's turn on the latest answer failed. */
    failed: primitives.boolean,
    /** What the agent went on with; kept when the person answers it afterwards. */
    assumed: DecisionCardAssumed.nullable().default(null),
    /** Why the agent took it back, when it said so. */
    withdrawnBecause: primitives.nullableString.default(null),
    /** Set when this is a question, approval or other request from a chat, not an agent's card. */
    request: DecisionCardRequest.nullable().default(null),
    /** Every answer so far, oldest first. */
    answers: z.array(DecisionCardAnswer),
    /** The chat event that posted or last updated it. */
    eventSequence: z.number().int().positive().nullable(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type DecisionCard = z.infer<typeof DecisionCard>;

/** Only what puts an answer in words; the rest of a question stays in its chat. */
const AnsweredQuestion = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.string,
    // Lazy, since that module needs the priorities above.
    kind: z.lazy(() => HumanInputQuestionKind),
    required: primitives.boolean,
    validation: z.object({ minSelections: z.number().nullable().optional() }).nullable(),
    options: z.array(z.object({ id: primitives.string, label: primitives.string })),
  }),
);

/** What the person answered to a question or an approval, for the app to put in their language. */
export const DecisionCardRequestAnswer = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.object({ questions: z.array(AnsweredQuestion), response: z.lazy(() => HumanInputResponse) }),
    z.object({
      decision: z.enum(["approve", "reject"]),
      /** What was approved is the person's own version, not the agent's. */
      edited: z.literal(true).optional(),
      /** What the person wrote when they declined it. */
      words: z.string().optional(),
    }),
  ]),
);

export type DecisionCardRequestAnswer = z.infer<typeof DecisionCardRequestAnswer>;

/** A question or an approval the person answered themselves lately, wherever they did it. */
export const AnsweredDecisionCardRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    sessionTitle: primitives.nullableString,
    sessionAvatar: SessionAvatar.nullable(),
    agentId: primitives.nullableUuid,
    kind: z.enum(["question", "approval"]),
    /** The question's or approval's id. */
    sourceKey: primitives.string,
    title: primitives.string,
    answer: DecisionCardRequestAnswer,
    createdAt: primitives.string,
    answeredAt: primitives.string,
  }),
);

export type AnsweredDecisionCardRequest = z.infer<typeof AnsweredDecisionCardRequest>;

/** The person's stack: waiting cards first, in order, then the rest, newest first. */
export const ListDecisionCardsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Whether any workspace the person can read has decision cards turned on. */
    enabled: primitives.boolean,
    cards: z.array(DecisionCard),
    /** Only to look back on, newest first, for a client that asks for requests. */
    answered: z.array(AnsweredDecisionCardRequest).optional(),
    /** Which chat each of these chats was started from, and those in turn; one at the top is left out. */
    sessionParents: z.record(primitives.uuid, primitives.uuid).optional(),
  }),
);

export type ListDecisionCardsResponse = z.infer<typeof ListDecisionCardsResponse>;

/** What each named control in a card's HTML says: its value, or every value that is on. */
export const DecisionCardFields = /* @__PURE__ */ defineSchema(() =>
  z
    .record(z.string().min(1).max(60), z.union([z.string(), z.array(z.string()).max(200)]))
    .refine((fields) => Object.keys(fields).length <= DECISION_CARD_FIELDS_MAX, "Too many controls")
    .refine(
      (fields) => JSON.stringify(fields).length <= DECISION_CARD_FIELDS_MAX_CHARS,
      "The controls hold too much text",
    ),
);

export type DecisionCardFields = z.infer<typeof DecisionCardFields>;

export const AnswerDecisionCardRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Made once per answer on the device; a resend with it is the same answer. */
      answerId: primitives.uuid,
      /** The revision the person saw. */
      revision: primitives.positiveInteger,
      answer: DecisionCardAnswerKind,
      choiceId: line(40).optional(),
      /** What the person wrote or said; required for `words`, welcome with any button. */
      text: z.string().trim().max(20_000).optional(),
      /** What the controls in the card's own HTML say. */
      fields: DecisionCardFields.optional(),
      /** The same in words, as the person saw it beside the button. */
      fieldsSaid: z.string().trim().max(DECISION_CARD_FIELDS_SAID_MAX_CHARS).optional(),
      /** Their version of the draft, when they changed it: what goes out instead of the agent's. */
      draft: DecisionCardDraftVersion.optional(),
      /** The dictations the text was spoken as. */
      dictationRecordingIds: z.array(primitives.uuid).max(20).optional(),
      /** The person's IANA time zone. */
      timeZone: z.string().max(100).optional(),
    })
    .strict()
    .superRefine((value, context) => {
      if (value.answer === "words" && !value.text) {
        context.addIssue({ code: "custom", path: ["text"], message: "Say something" });
      }
      if ((value.answer === "choice") !== (value.choiceId !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["choiceId"],
          message: "Send choiceId with a choice, and only then",
        });
      }
    }),
);

export type AnswerDecisionCardRequest = z.infer<typeof AnswerDecisionCardRequest>;

/** The person's own handling of a card: put it away, bring it back or choose its priority. */
export const UpdateDecisionCardRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Away until then; null brings it back now. */
      awayUntil: z.string().datetime({ offset: true }).nullable().optional(),
      /** Theirs from now on: the agent no longer changes it. */
      priority: DecisionCardPriority.optional(),
      /**
       * Takes an account to connect or a paused goal out of the stack until it is asked
       * for anew. A question or an approval is answered instead, and an agent's card
       * is dismissed with the answer `seen`.
       */
      dismissed: z.literal(true).optional(),
      /**
       * @deprecated Use `priority`. Gives the card the priority that place now
       * means: 5 at the top, 1 at the bottom, the other card's beside it.
       */
      place: z
        .union([
          z.enum(["top", "bottom"]),
          z.object({ before: primitives.uuid }).strict(),
          z.object({ after: primitives.uuid }).strict(),
        ])
        .optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.awayUntil !== undefined ||
        value.priority !== undefined ||
        value.place !== undefined ||
        value.dismissed !== undefined,
      { message: "Nothing to change" },
    ),
);

export type UpdateDecisionCardRequest = z.infer<typeof UpdateDecisionCardRequest>;

/** The body of a 409: the card as it is now, with the answer that came first when there is one. */
export const DecisionCardConflict = /* @__PURE__ */ defineSchema(() =>
  z.object({
    reason: z.enum([
      /** Someone else answered first. */
      "answered",
      /** The agent changed it since the person saw it. */
      "changed",
      "withdrawn",
    ]),
    card: DecisionCard,
  }),
);

export type DecisionCardConflict = z.infer<typeof DecisionCardConflict>;

/**
 * @deprecated A stack orders itself by each card's priority, so no chat keeps
 * it. The setting is still stored and returned, but does nothing.
 */
export const DecisionCardSettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** A chat chosen earlier; null when there is none. */
    keeper: z
      .object({ workspaceId: primitives.uuid, sessionId: primitives.uuid })
      .strict()
      .nullable(),
  }),
);

export type DecisionCardSettings = z.infer<typeof DecisionCardSettings>;

/** `session.card.posted`: an agent posted a card in its chat, or updated one. */
export const SessionCardPostedPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    cardId: primitives.uuid,
    kind: DecisionCardKind,
    title: line(DECISION_CARD_TITLE_MAX_CHARS),
    revision: primitives.positiveInteger,
  }),
);

export type SessionCardPostedPayload = z.infer<typeof SessionCardPostedPayload>;

/** `session.card.withdrawn`: the agent closed a card nobody had answered. */
export const SessionCardWithdrawnPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({
    cardId: primitives.uuid,
    title: line(DECISION_CARD_TITLE_MAX_CHARS),
    /** Why it no longer needs the person. */
    because: line(DECISION_CARD_BECAUSE_MAX_CHARS).optional(),
    /** What the agent went on with instead. */
    chose: line(DECISION_CARD_ASSUME_MAX_CHARS).optional(),
  }),
);

export type SessionCardWithdrawnPayload = z.infer<typeof SessionCardWithdrawnPayload>;
