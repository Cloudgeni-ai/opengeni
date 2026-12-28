import { type ReactNode, useContext, useMemo } from "react";
import type { TimelineGroup } from "../../timeline";
import { TimelineSearchRevealContext } from "../timeline-search";
import { timelineGroupItemIds } from "./group-identity";

/**
 * A search hit inside a nested work row opens that row only. The reveal key
 * is provided per top-level group, so without narrowing every nested row of
 * a folded quiet-cycle run would open at once.
 */
export function NestedSearchReveal({
  group,
  children,
}: {
  group: TimelineGroup;
  children: ReactNode;
}) {
  const revealKey = useContext(TimelineSearchRevealContext);
  const itemId = useMemo(() => {
    if (!revealKey) return null;
    try {
      const [id] = JSON.parse(revealKey) as unknown[];
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }, [revealKey]);
  const value = itemId && timelineGroupItemIds(group).includes(itemId) ? revealKey : null;
  return (
    <TimelineSearchRevealContext.Provider value={value}>
      {children}
    </TimelineSearchRevealContext.Provider>
  );
}
