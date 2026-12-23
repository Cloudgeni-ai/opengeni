import type { AgentMessageItem, StartupPhaseItem } from "../types";

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function assistantMessagePhase(value: unknown): AgentMessageItem["phase"] {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function elapsedDurationMs(startedAt: string, completedAt: string): number | null {
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** When a settled startup step ended, for ordering; unknown sorts last. */
export function failedAt(item: StartupPhaseItem): number {
  const at = item.completedAt === null ? Number.NaN : Date.parse(item.completedAt);
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
}
