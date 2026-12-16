/**
 * The workspace's "Send while the agent works" preference (`settings.busySend`),
 * read without the root module so the native app can follow it too. The root
 * module re-exports this and keeps the `WorkspaceBusySend` schema.
 *
 * Absent or invalid is `queue`: a Send runs after the current turn. `steer`
 * has the agent read it at its next model step.
 */
export function resolveWorkspaceBusySend(settings: unknown): "queue" | "steer" {
  const value =
    settings !== null && typeof settings === "object"
      ? (settings as { busySend?: unknown }).busySend
      : undefined;
  return value === "steer" ? "steer" : "queue";
}
