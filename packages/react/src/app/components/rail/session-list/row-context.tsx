import type { SessionListPageOptions } from "@opengeni/sdk";
import { type ReactNode, createContext, useContext } from "react";
import { useActionShortcut } from "../../../lib/actions/actions-provider";
import { chordLabel, currentPlatform } from "../../../lib/actions/chords";
import { useHeldModifier } from "../../../lib/actions/held-modifier";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { scheduledRunsOf } from "../../../lib/sessions-group";

/** Top-level sessions by id, so a spawned row can act on its workstream. */
export const WorkstreamRootsContext = createContext<ReadonlyMap<string, Session> | null>(null);

/** How many older runs each expanded automation row shows, kept by the list. */
type ScheduledRunsRevealValue = {
  revealed: ReadonlyMap<string, number>;
  reveal: (sessionId: string, count: number) => void;
};

export const ScheduledRunsReveal = createContext<ScheduledRunsRevealValue | null>(null);

/** The contexts rows read from the list: workstream roots and revealed runs. */
export function WorkstreamRowContexts(props: {
  roots: ReadonlyMap<string, Session>;
  runsReveal: ScheduledRunsRevealValue;
  children: ReactNode;
}) {
  return (
    <WorkstreamRootsContext.Provider value={props.roots}>
      <ScheduledRunsReveal.Provider value={props.runsReveal}>
        {props.children}
      </ScheduledRunsReveal.Provider>
    </WorkstreamRootsContext.Provider>
  );
}

/**
 * The filters a folded automation row was counted under. Its older runs are
 * read with exactly these, so the count and the expanded runs are one set.
 */
export type ScheduledRunsReadFilters = Pick<
  SessionListPageOptions,
  | "needsYouOnly"
  | "mineOnly"
  | "search"
  | "siteConversations"
  | "channelId"
  | "createdBy"
  | "updatedFrom"
  | "updatedBefore"
  | "createdFrom"
  | "createdBefore"
>;

/** A folded row whose count carries the filters it was taken under. */
export function withScheduledRunsReadFilters<T extends Session>(
  session: T,
  readFilters: ScheduledRunsReadFilters,
): T {
  const runs = scheduledRunsOf(session);
  return runs ? { ...session, scheduledRuns: { ...runs, readFilters } } : session;
}

export function scheduledRunsReadFiltersOf(session: Session): ScheduledRunsReadFilters | undefined {
  return (scheduledRunsOf(session) as { readFilters?: ScheduledRunsReadFilters } | null)
    ?.readFilters;
}

/** The ⌘1 to ⌘9 number of each top-level pinned row; absent outside the Pinned section. */
export const PinnedJumpNumbers = createContext<ReadonlyMap<string, number> | null>(null);

/** The parent chat's title for each pinned sub-agent row; absent outside the Pinned section. */
export const PinnedParentTitles = createContext<ReadonlyMap<string, string> | null>(null);

/** "⌘3" while ⌘ is held on a pinned row that ⌘3 opens; otherwise nothing. */
export function usePinnedJumpKey(
  sessionId: string,
  depth: number,
  mobile: boolean,
): string | undefined {
  const jumpNumber = useContext(PinnedJumpNumbers)?.get(sessionId);
  // Only where ⌘1 to ⌘9 work: browsers keep those keys for their own tabs.
  const pinnedKeys = useActionShortcut("go.pinnedChat");
  const platform = currentPlatform();
  const held = useHeldModifier(
    platform,
    Boolean(pinnedKeys && jumpNumber && depth === 0 && !mobile),
  );
  if (!held || !pinnedKeys || !jumpNumber) return undefined;
  return chordLabel({ ...pinnedKeys.chord, code: `Digit${jumpNumber}` }, platform);
}
