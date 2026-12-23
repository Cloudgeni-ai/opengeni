import { z } from "zod";
import * as primitives from "../primitives";
import { SessionAvatar } from "../bots";
import { defineSchema } from "../define-schema";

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
/** How long a settled card stays in the stack response, for "Answered today". */
export const DECISION_CARD_SETTLED_HOURS = 48;

const line = (max: number) => z.string().trim().min(1).max(max);

/** A picture on a card: a file of the workspace, and what it shows. */
export const DecisionCardPicture = /* @__PURE__ */ defineSchema(() =>
  z.object({ fileId: primitives.uuid, shows: line(200).describe("What to see in it.") }),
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
    /** Something worth knowing that asks for nothing. Always below decisions. */
    "fyi",
  ]),
);

export type DecisionCardKind = z.infer<typeof DecisionCardKind>;

/** What a card says, apart from its title. Text renders as Markdown only where noted. */
export const DecisionCardContent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    body: z
      .string()
      .trim()
      .max(DECISION_CARD_BODY_MAX_CHARS)
      .default("")
      .describe("What they must know to decide, as short Markdown."),
    ifYouWait: line(DECISION_CARD_IF_YOU_WAIT_MAX_CHARS)
      .nullable()
      .default(null)
      .describe("What happens, and when, if nobody answers. Every decision needs it."),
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
        to: line(200).optional(),
        subject: line(200).optional(),
        text: z.string().trim().min(1).max(8_000),
      })
      .nullable()
      .default(null)
      .describe("The exact text that goes out on a yes, such as an email."),
    pictures: z.array(DecisionCardPicture).max(DECISION_CARD_PICTURES_MAX).default([]),
    choices: z.array(DecisionCardChoice).max(DECISION_CARD_CHOICES_MAX).default([]),
    suggestedChoiceId: line(40)
      .nullable()
      .default(null)
      .describe("The choice you would pick; it starts selected."),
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
    noLabel: line(DECISION_CARD_BUTTON_MAX_CHARS).nullable().default(null),
    changed: line(400)
      .nullable()
      .default(null)
      .describe("On a card that comes back: what is different since their last answer."),
  }),
);

export type DecisionCardContent = z.infer<typeof DecisionCardContent>;

/** A card as an agent writes it. */
export const DecisionCardDraft = /* @__PURE__ */ defineSchema(() =>
  DecisionCardContent.extend({
    kind: DecisionCardKind.default("decision"),
    title: line(DECISION_CARD_TITLE_MAX_CHARS),
    decideBy: z
      .string()
      .datetime({ offset: true })
      .nullable()
      .default(null)
      .describe("When an answer comes too late, with its UTC offset."),
  }).superRefine((card, context) => {
    const problem = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (card.kind === "decision" && !card.ifYouWait) {
      problem("ifYouWait", "A decision says what happens if the person waits");
    }
    if (card.kind === "fyi" && (card.choices.length > 0 || card.noLabel)) {
      problem("kind", "An FYI asks for nothing, so it has no choices or no-button");
    }
    if (card.choices.length === 1) problem("choices", "Give at least two choices, or none");
    const ids = card.choices.map((choice) => choice.id);
    if (new Set(ids).size !== ids.length) problem("choices", "Choice ids must be different");
    if (card.suggestedChoiceId && !ids.includes(card.suggestedChoiceId)) {
      problem("suggestedChoiceId", "The suggested choice is not one of the choices");
    }
  }),
);

export type DecisionCardDraft = z.infer<typeof DecisionCardDraft>;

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
    /** An FYI was read; nothing is sent to the agent. */
    "seen",
  ]),
);

export type DecisionCardAnswerKind = z.infer<typeof DecisionCardAnswerKind>;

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
    createdAt: primitives.string,
  }),
);

export type DecisionCardAnswer = z.infer<typeof DecisionCardAnswer>;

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
    state: DecisionCardState,
    /** Send it back with an answer: a card that changed since is not answered. */
    revision: primitives.positiveInteger,
    awayUntil: primitives.nullableString,
    /** Whether the agent's turn on the latest answer failed. */
    failed: primitives.boolean,
    /** Every answer so far, oldest first. */
    answers: z.array(DecisionCardAnswer),
    /** The chat event that posted or last updated it. */
    eventSequence: z.number().int().positive().nullable(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type DecisionCard = z.infer<typeof DecisionCard>;

/** The person's stack: waiting cards first, in order, then the rest, newest first. */
export const ListDecisionCardsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Whether any workspace the person can read has decision cards turned on. */
    enabled: primitives.boolean,
    cards: z.array(DecisionCard),
  }),
);

export type ListDecisionCardsResponse = z.infer<typeof ListDecisionCardsResponse>;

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

/** The person's own handling of a card in their stack: put it away, bring it back or move it. */
export const UpdateDecisionCardRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Away until then; null brings it back now. */
      awayUntil: z.string().datetime({ offset: true }).nullable().optional(),
      place: z
        .union([
          z.enum(["top", "bottom"]),
          z.object({ before: primitives.uuid }).strict(),
          z.object({ after: primitives.uuid }).strict(),
        ])
        .optional(),
    })
    .strict()
    .refine((value) => value.awayUntil !== undefined || value.place !== undefined, {
      message: "Nothing to change",
    }),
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

/** The person's own settings for their stack. */
export const DecisionCardSettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The chat whose agent may see and order every card; null when nobody does. */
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

/** `session.card.withdrawn`: the agent took a card back. */
export const SessionCardWithdrawnPayload = /* @__PURE__ */ defineSchema(() =>
  z.object({ cardId: primitives.uuid, title: line(DECISION_CARD_TITLE_MAX_CHARS) }),
);

export type SessionCardWithdrawnPayload = z.infer<typeof SessionCardWithdrawnPayload>;
