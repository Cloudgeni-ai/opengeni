import { createContext, lazy } from "react";

export const TimelineAnnotationSelection = lazy(() => import("../timeline-annotation-selection"));

export const TimelineAnnotationMarkers = lazy(() => import("../timeline-annotation-markers"));

/** How long live progress notes take to fold into (or out of) their work row. */
export const LIVE_NOTE_FOLD_MS = 220;

/** The timeline list's `gap-5`; a folded note gives it back with `-mt-5`. */
export const LIVE_NOTE_GAP_PX = 20;

/** The scroller's `pb-6`: the room below the last row at the true end. */
export const END_ROOM_PX = 24;

/**
 * The `h-6.75` end spacer kept under controls floating over the bottom edge:
 * with `pb-6`, 51px, so the last row clears the 32px controls 7px up by 12px.
 */
export const FLOATING_ROOM_PX = 27;

/** Longest a bottom-space loan waits for an opening work list to grow into it. */
export const LIVE_NOTE_RESERVE_MS = 700;

/** Lets a live work disclosure report whether it is open (see `reportLiveFold`). */
export const LiveNoteFoldContext = createContext<((workId: string, open: boolean) => void) | null>(
  null,
);

/** False when the host hides agent signals: turn rows then show only their status. */
export const AgentSignalsContext = createContext(true);

/** Whether user messages show the repositories they attached (`showMessageRepositories`). */
export const MessageRepositoriesVisibleContext = createContext(false);

/** The newest agent reply keeps its actions shown on touch; older ones fold them. */
export const LatestAgentMessageContext = createContext<string | null>(null);

/** Turns whose steps are not all loaded, for `TurnSummaryContext.unloadedSteps`. */
export const UnloadedStepTurnsContext = createContext<ReadonlySet<string>>(new Set());
