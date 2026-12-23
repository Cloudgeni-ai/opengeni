import { type InteractionIntervention } from "@opengeni/sdk/interaction";
import { type BrowserSession } from "@opengeni/sdk/interaction";
import { type ComputerSession } from "@opengeni/sdk/interaction";

export function countInterventions(
  interventions: readonly InteractionIntervention[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const intervention of interventions) {
    counts.set(intervention.resourceId, (counts.get(intervention.resourceId) ?? 0) + 1);
  }
  return counts;
}

export function isLiveBrowser(session: BrowserSession): boolean {
  return !["ending", "ended", "failed", "lost"].includes(session.lifecycle);
}

export function isLiveComputer(session: ComputerSession): boolean {
  return !["ending", "ended", "failed", "lost"].includes(session.lifecycle);
}

export function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
