import type { SessionStatus } from "@opengeni/sdk";
import type { ReactNode } from "react";
import type { ComposerState } from "../../hooks/use-composer/types";
import type { UseGoalResult } from "../../hooks/use-goal";
import type { ComposerQueuedRecall } from "../../hooks/use-queued-prompt-recall";
import type { UseTurnQueueResult } from "../../hooks/use-turn-queue";

export type SessionChromeSignalId =
  | "cards"
  | "needs"
  | "wait"
  | "incoming"
  | "steering"
  | "queue"
  | "goal"
  | "agents"
  | "commands";

export type SessionChromeSignalTone = "neutral" | "accent" | "waiting" | "running";

/** The agent's deliberate wait: its own reason and the deadline of its next check. */
export type SessionChromeWait = {
  reason: string;
  deadlineAt: string;
};

/**
 * What the chat waits on the person for: its open approvals or questions, by
 * the first one's card title (or question). `onOpen` shows that card.
 */
export type SessionChromeNeedsYou = {
  kind: "approval" | "question";
  title: string;
  count: number;
  onOpen: () => void;
};

/** What waits for the person in the chat and the chats below it, for a host that has decision cards. */
export type SessionChromeWaitingCards = {
  count: number;
  /** Shows them. */
  onOpen: () => void;
};

export type SessionChromeAgentsSignal = {
  count: number;
  detail?: string | undefined;
  tone?: SessionChromeSignalTone | undefined;
};

export type SessionChromeProps = {
  /** Authoritative execution status; omitted by older embedding hosts. */
  sessionStatus?: SessionStatus | undefined;
  /**
   * The person's decision cards from this chat and the chats below it. A chip
   * leads the row; tapping it calls `onOpen`. Nothing shows while `count` is 0.
   */
  waitingCards?: SessionChromeWaitingCards | null | undefined;
  /**
   * The open approval or question the chat waits on, from its card. It leads
   * the row; tapping it calls `onOpen`. Omit when nothing waits on the person.
   */
  needsYou?: SessionChromeNeedsYou | null | undefined;
  /**
   * The agent's wait (`session.inputWait` while the session is idle). It leads
   * the row; its panel carries the full reason and the next check time.
   */
  wait?: SessionChromeWait | null | undefined;
  queue: UseTurnQueueResult;
  /** Disallow editing, removing, or reordering queued prompts without disabling Steer. */
  queueReadOnly?: boolean | undefined;
  /** Open and focus an existing queued prompt without changing its delivery. */
  queueFocusTarget?: { turnId: string; requestId: number } | undefined;
  /** Needed for queue edit → composer checkout. Omit with `readOnly`. */
  composer?: ComposerState | undefined;
  /** Focus the composer after a successful queue checkout has applied its draft.
   * Connect to the composer controller's `focusInput`, or a custom input ref.
   * Never called for failed checkout or while replacement awaits confirmation.
   */
  onComposerFocus?: (() => void) | undefined;
  /** The composer's Up-arrow recall; its target row's Edit tip mentions ↑. */
  queuedRecall?: Pick<ComposerQueuedRecall, "turnId"> | undefined;
  goal?: UseGoalResult | null | undefined;
  /** Expanded agents body (host supplies tree / list). */
  agentsPanel?: ReactNode;
  /** Active commands only. The host mounts the body only when opened. */
  commandsPanel?: ReactNode;
  commandsCount?: number | undefined;
  /** Chip summary; when `count > 0` the agents segment appears. */
  agentsSignal?: SessionChromeAgentsSignal | undefined;
  /**
   * Optional inbox dismiss. Product pending-inputs have no remove API — hosts
   * (and the gallery) may still pass a handler so the action is visible.
   */
  onDismissIncoming?: ((inputId: string) => void) | undefined;
  /** Open a typed child update's source through the host's normal authorized route. */
  onOpenSession?: ((sessionId: string) => void) | undefined;
  readOnly?: boolean | undefined;
  className?: string | undefined;
  /**
   * Phone layout: the cards, Goal and Activity chips float as their own pills over
   * the conversation's bottom edge instead of taking a row; the wait, queue
   * and panels stay in the row. The chips sit just above the nearest
   * positioned ancestor, so the host makes its whole status row `relative`
   * and gives the timeline room at its end (MessageTimeline
   * `floatingControls`). Off by default.
   */
  floatingSignals?: boolean | undefined;
  /** Controlled active segment; omit for uncontrolled. */
  active?: SessionChromeSignalId | null | undefined;
  defaultActive?: SessionChromeSignalId | null | undefined;
  onActiveChange?: ((next: SessionChromeSignalId | null) => void) | undefined;
};
