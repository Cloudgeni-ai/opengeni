import type { Observability } from "@opengeni/observability";

/** One pending update was dropped for good, whether its claim was refused or a running turn left it out. */
export function recordRefusedUpdate(
  observability: Pick<Observability, "warn" | "incrementCounter">,
  scope: { workspaceId: string; sessionId: string },
  refused: { id: string; kind: string; errorClass: string },
): void {
  observability.warn("Dropped a pending update that could not be admitted", {
    sessionId: scope.sessionId,
    workspaceId: scope.workspaceId,
    updateId: refused.id,
    updateKind: refused.kind,
    errorClass: refused.errorClass,
  });
  observability.incrementCounter({
    name: "opengeni_worker_refused_system_updates_total",
    help: "Pending updates dropped because their claim was refused for good.",
    labels: { kind: refused.kind, error_class: refused.errorClass },
  });
}
