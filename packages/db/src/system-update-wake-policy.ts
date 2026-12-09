import {
  isChildLifecycleSystemUpdateKind,
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionSystemUpdateKind,
} from "@opengeni/contracts";

/**
 * Whether one pending machine input may wake its idle session by itself. Its
 * producer applies this when it commits the input, and the session-work
 * reconciler applies the same rule to inputs still pending, so a held input
 * stays held and a lost wake is repaired.
 *
 * Only an `immediate` kind wakes; a `deferred` one rides with the next turn.
 * A background command result wakes only a held `wait_for_input`, never as an
 * idle-containment notice (`passive`), and never a failed session. A child
 * notice (completion, blocked-on-input, pause, capacity wait, progress) is
 * durable model memory but not new human intent: a completed goal, a goal
 * paused by intent or a failed parent is settled authority a late child may
 * not restart. A held wait is an explicit obligation of its own, so it wakes
 * for any immediate child notice. A parent with no goal (a chat that started
 * a worker and promised its result) wakes for the child's result or question,
 * and a child's question also wakes a parent whose goal is completed, without
 * reopening the goal.
 */
export function systemUpdateMayWakeSession(input: {
  kind: SessionSystemUpdateKind | string;
  /** An idle-containment command notice (`passiveCommandNoticeSql`). */
  passive: boolean;
  /** The session's `wait_for_input` declaration is held. */
  waitHeld: boolean;
  /** The session goal's status, or null without a goal. */
  goalStatus: string | null;
  sessionFailed: boolean;
}): boolean {
  const wakeClass =
    SESSION_SYSTEM_UPDATE_WAKE_CLASS[input.kind as SessionSystemUpdateKind] ?? "immediate";
  if (wakeClass !== "immediate") return false;
  if (input.kind === "background_command_result") {
    return !input.passive && input.waitHeld && !input.sessionFailed;
  }
  if (!isChildLifecycleSystemUpdateKind(input.kind as SessionSystemUpdateKind)) return true;
  if (input.sessionFailed) return false;
  return (
    input.goalStatus === "active" ||
    input.waitHeld ||
    ((input.kind === "child_terminal_result" || input.kind === "child_requires_action") &&
      input.goalStatus === null) ||
    (input.kind === "child_requires_action" && input.goalStatus === "completed")
  );
}
