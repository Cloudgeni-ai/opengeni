import type { ThisComputer } from "@opengeni/agent-host";

import { within } from "./within";

export type ComputerSummary = Awaited<ReturnType<ThisComputer["summary"]>>;

/**
 * Whether quitting takes this computer away from agents that can use it now.
 * Quitting never depends on the agent answering: one that takes longer than
 * `milliseconds` is judged by what was last known about it.
 */
export async function asksBeforeQuitting(
  read: () => Promise<ComputerSummary>,
  lastKnown: ComputerSummary | null,
  milliseconds: number,
): Promise<boolean> {
  const summary = await within(milliseconds, read()).catch(() => lastKnown);
  return (
    summary !== null &&
    summary.running &&
    summary.management !== "service" &&
    !summary.handsBackOnQuit &&
    !summary.needsPermissions
  );
}
