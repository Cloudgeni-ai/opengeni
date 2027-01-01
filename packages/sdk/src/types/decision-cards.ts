// A person's decision cards: what agents need them for, as one ordered stack
// across their workspaces. Answering a card sends its chat an ordinary message.

import type { SessionAvatar } from "@opengeni/contracts";
import type {
  HumanInputQuestionKind,
  HumanInputResponse,
  SkillReviewReference,
} from "./human-input";

export type DecisionCardKind = "decision" | "fyi";
/**
 * What waiting costs the person. 5: something is being lost or is broken right
 * now. 4: after today it costs money, a deadline or a promise. 3: someone, or an
 * agent, stands still until they answer. 2: no hurry. 1: good to know.
 */
export type DecisionCardPriority = 1 | 2 | 3 | 4 | 5;
/**
 * `waiting` needs the person, `away` returns at `awayUntil`, `with_agent` is
 * answered and being worked on, `done` is answered and the agent's turn on it
 * has ended, `withdrawn` was taken back by the agent. `assumed`: nobody
 * answered, so the agent went on with `assumed`; it can still be answered.
 */
export type DecisionCardState =
  | "waiting"
  | "away"
  | "with_agent"
  | "done"
  | "withdrawn"
  | "assumed";
export type DecisionCardAnswerKind = "yes" | "no" | "choice" | "words" | "seen";

/** A picture on a card: a file of the workspace, and what it shows. */
export type DecisionCardPicture = { fileId: string; shows: string };

export type DecisionCardChoice = {
  id: string;
  label: string;
  note?: string | undefined;
  picture?: DecisionCardPicture | undefined;
};

/**
 * The person's own version of a card's draft: the parts the draft has. A subject
 * they emptied is "".
 */
export type DecisionCardDraftVersion = {
  to?: string | undefined;
  subject?: string | undefined;
  text: string;
};

export type DecisionCardAnswer = {
  id: string;
  /** The card revision it answered. */
  revision: number;
  by: { subjectId: string; label: string };
  /** The chat whose agent answered for them; null when they answered themselves. */
  agentSessionId: string | null;
  answer: DecisionCardAnswerKind;
  choiceId: string | null;
  /** The words the agent got. */
  said: string;
  /** Their version of the draft, when they changed it on the card. Older servers leave it out. */
  draft?: DecisionCardDraftVersion | null | undefined;
  createdAt: string;
  /** When the person took back an answer an agent had given for them. Older servers leave it out. */
  takenBackAt?: string | null | undefined;
};

/**
 * What else than an agent's card can stand in the stack: a question the agent's
 * turn waits on, a tool call that waits for approval, an account the agent waits
 * to be connected, a goal paused until the person acts, or a Skill change an
 * agent made for the person.
 */
export type DecisionCardRequestKind =
  | "question"
  | "approval"
  | "access"
  | "goal_paused"
  | "skill_change";

/** The record behind such a card. It is read and answered through its chat, as before. */
export type DecisionCardRequest = {
  kind: DecisionCardRequestKind;
  /** The question's or approval's id, the connection card's key, or the Skill's version. */
  sourceKey: string;
  /** Which of the call's questions this is, when an MCP server asks. */
  round: number | null;
  /** Set on a Skill change: the exact version to read, approve or decline. */
  skill?: SkillReviewReference | undefined;
};

export type DecisionCard = {
  id: string;
  workspaceId: string;
  sessionId: string;
  sessionTitle: string | null;
  /** The chat's own avatar, and the agent it was started with, to show who asks. */
  sessionAvatar: SessionAvatar | null;
  agentId: string | null;
  kind: DecisionCardKind;
  title: string;
  /** What the person must know to decide (short Markdown). */
  body: string;
  /**
   * The agent's own HTML fragment, shown in place of `body`; `body` says the same
   * in words, for where it can't be drawn. Render it in a sandboxed frame.
   */
  html?: string | null | undefined;
  /** What happens, and when, if nobody answers. A decision has this or `assume`. */
  ifYouWait: string | null;
  /**
   * What the agent goes on with if nobody answers: at `at`, or when it needs to.
   * A server from before assumptions leaves it out.
   */
  assume?:
    | { pick: string; choiceId?: string | undefined; at?: string | undefined }
    | null
    | undefined;
  /** What the agent would pick, and what it costs. */
  suggestion: { pick: string; downside?: string | undefined } | null;
  facts: Array<{ label: string; value: string }>;
  /** The exact text that goes out on a yes, such as an email. */
  draft: { to?: string | undefined; subject?: string | undefined; text: string } | null;
  pictures: DecisionCardPicture[];
  choices: DecisionCardChoice[];
  /** The choice the agent suggests, or `no` when it suggests the no button. */
  suggestedChoiceId: string | null;
  link: { url: string; label: string } | null;
  yesLabel: string;
  /** Only their own words can answer: no yes button. An older server leaves it out. */
  wordsOnly?: boolean | undefined;
  noLabel: string | null;
  /** What changed since the person's last answer, on a card that came back. */
  changed: string | null;
  /** After this, an answer comes too late. */
  decideBy: string | null;
  /**
   * In the reader's stack: their own choice when they made one, otherwise the
   * agent's. A server from before priorities leaves it out.
   */
  priority?: DecisionCardPriority | undefined;
  /** Set while another chat's agent has changed the priority for the reader, and why. */
  priorityReason?: { agentSessionId: string; because: string } | null | undefined;
  state: DecisionCardState;
  /** Send it back with an answer: a card that changed since is not answered. */
  revision: number;
  awayUntil: string | null;
  /** Whether an answer can carry the person's own version of `draft`. An older server leaves it out. */
  draftEditable?: boolean | undefined;
  /** Whether the agent's turn on the latest answer failed. */
  failed: boolean;
  /**
   * What the agent went on with when nobody had answered. Kept when the person
   * answers afterwards: their answer then corrects it.
   */
  assumed?:
    | {
        pick: string;
        choiceId: string | null;
        at: string;
        early: boolean;
        /** Why it went on, when the agent said so. */
        because?: string | undefined;
      }
    | null
    | undefined;
  /** Why the agent took it back, when it said so. */
  withdrawnBecause?: string | null | undefined;
  /**
   * Set when this is a request from a chat instead of an agent's card. Only sent
   * to a client that asks for them, and never answered with `answerDecisionCard`.
   */
  request?: DecisionCardRequest | null | undefined;
  /** Every answer so far, oldest first. */
  answers: DecisionCardAnswer[];
  /** The chat event that posted or last updated it. */
  eventSequence: number | null;
  createdAt: string;
  updatedAt: string;
};

/** What the person answered to a question or an approval. */
export type DecisionCardRequestAnswer =
  | {
      /** Only what puts the answer in words. */
      questions: Array<{
        id: string;
        kind: HumanInputQuestionKind;
        required: boolean;
        validation: { minSelections?: number | null | undefined } | null;
        options: Array<{ id: string; label: string }>;
      }>;
      response: HumanInputResponse;
    }
  /**
   * `edited`: what was approved is the person's own version, not the agent's.
   * `words`: what the person wrote when they declined it.
   */
  | { decision: "approve" | "reject"; edited?: true | undefined; words?: string | undefined };

/** A question or an approval the person answered themselves lately, in the stack or its chat. */
export type AnsweredDecisionCardRequest = {
  workspaceId: string;
  sessionId: string;
  sessionTitle: string | null;
  sessionAvatar: SessionAvatar | null;
  agentId: string | null;
  kind: "question" | "approval";
  /** The question's or approval's id. */
  sourceKey: string;
  title: string;
  answer: DecisionCardRequestAnswer;
  createdAt: string;
  answeredAt: string;
};

export type ListDecisionCardsResponse = {
  /** Whether any workspace the person can read has decision cards turned on. */
  enabled: boolean;
  /**
   * Waiting cards first, by priority, then the nearest deadline, then the oldest;
   * after them the rest, newest first.
   */
  cards: DecisionCard[];
  /**
   * What the person answered lately to questions and approvals, newest first: to
   * look back on, never to answer. Only for a client that asks for requests; an
   * older server leaves it out.
   */
  answered?: AnsweredDecisionCardRequest[] | undefined;
  /**
   * Which chat each chat above was started from, by id, and those in turn, up to
   * the first one the person can't open. A chat nobody started from another is
   * left out. An older server leaves out all of it.
   */
  sessionParents?: Record<string, string> | undefined;
};

export type AnswerDecisionCardRequest = {
  /** Made once per answer; sending it again with the same id changes nothing. */
  answerId: string;
  /** The revision the person saw. */
  revision: number;
  answer: DecisionCardAnswerKind;
  /** With `choice`, and only then. */
  choiceId?: string | undefined;
  /** What the person wrote or said: required for `words`, optional with any button. */
  text?: string | undefined;
  /** What the named controls in the card's own HTML say, by name. */
  fields?: Record<string, string | string[]> | undefined;
  /** The same in words, as the person saw it beside the button. */
  fieldsSaid?: string | undefined;
  /**
   * The person's version of the draft, when they changed it. It has the parts the
   * draft has, and goes with a yes, a choice or their own words, only on a card
   * that says `draftEditable`.
   */
  draft?: DecisionCardDraftVersion | undefined;
  dictationRecordingIds?: string[] | undefined;
  timeZone?: string | undefined;
};

export type UpdateDecisionCardRequest = {
  /** Away until then; null brings it back now. */
  awayUntil?: string | null | undefined;
  /** Theirs from now on: the agent no longer changes it. */
  priority?: DecisionCardPriority | undefined;
  /**
   * Takes an account to connect or a paused goal out of the stack until it is asked
   * for anew. An agent's card is dismissed with the answer `seen`.
   */
  dismissed?: true | undefined;
  /**
   * @deprecated Use `priority`. Gives the card the priority that place now means:
   * 5 at the top, 1 at the bottom, the other card's beside it.
   */
  place?: "top" | "bottom" | { before: string } | { after: string } | undefined;
};

/** The body of a 409: the card as it is now. */
export type DecisionCardConflict = {
  reason: "answered" | "changed" | "withdrawn";
  card: DecisionCard;
};

/** @deprecated Stored and returned, but it does nothing: a stack orders itself by priority. */
export type DecisionCardSettings = {
  /** A chat chosen earlier; null when there is none. */
  keeper: { workspaceId: string; sessionId: string } | null;
};
