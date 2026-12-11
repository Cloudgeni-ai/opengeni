import type { BrowserSession, BrowserTarget } from "@opengeni/contracts";

/**
 * The order a browser's tabs are shown in, the same on every update so the
 * tab strip never jumps.
 *
 * - The person's own Chrome lists its tabs in their tab strip's order, so
 *   that order is kept as listed.
 * - A managed browser lists its tabs most recently used first (Chrome's
 *   DevTools target order), which changes whenever a tab is brought to the
 *   front, so its tabs are shown in the order they were opened.
 */
export function orderBrowserTargets(
  targets: readonly BrowserTarget[],
  session: Pick<BrowserSession, "placement"> | null,
): BrowserTarget[] {
  if (session?.placement.kind === "attached_device") return [...targets];
  // Array.prototype.sort is stable: tabs first seen together keep their order.
  return [...targets].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** The list with this tab's latest state, in the tab's place. A tab not in
 * the list yet is added at the end. */
export function replaceBrowserTarget(
  targets: readonly BrowserTarget[],
  target: BrowserTarget,
): BrowserTarget[] {
  const index = targets.findIndex((candidate) => candidate.id === target.id);
  if (index === -1) return [...targets, target];
  const next = [...targets];
  next[index] = target;
  return next;
}
