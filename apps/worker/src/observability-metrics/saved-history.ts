import type { Observability } from "@opengeni/observability";

type Counter = Pick<Observability, "incrementCounter">;

function count(observability: Counter, outcome: "checked" | "changed"): void {
  observability.incrementCounter({
    name: "opengeni_worker_saved_history_turns_total",
    help: "Turn attempts whose saved conversation was compared with the running one, and those where it had changed.",
    labels: { outcome },
  });
}

/** One turn attempt compares its conversation with what is saved for the first time. */
export function recordSavedHistoryChecked(observability: Counter): void {
  count(observability, "checked");
}

/** An item that was saved is no longer the same in the running conversation. */
export function recordSavedHistoryChanged(
  observability: Counter & Pick<Observability, "warn">,
  scope: { workspaceId: string; sessionId: string; turnId: string },
  changed: { position: number; itemType: string },
): void {
  // Position and type only: the content may be private.
  observability.warn("A saved conversation item changed while its turn ran", {
    ...scope,
    itemPosition: changed.position,
    itemType: changed.itemType,
  });
  count(observability, "changed");
}
