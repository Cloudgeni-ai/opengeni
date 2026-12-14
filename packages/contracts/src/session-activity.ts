import type { SessionStatus } from "./session-topology-primitives";

/**
 * What a chat is doing, in one word every surface shares: lists, counts, the
 * archive check and apps built on the API.
 *
 * - `working`: its agent is running, queued, recovering or waiting for capacity.
 * - `waiting`: it waits on a person (a question, an approval or a connection
 *   card), or on its own timer (`wait_for_input`).
 * - `paused`: it, an ancestor or the workspace is paused. Work held for Resume
 *   (a parked turn) is paused, not working.
 * - `idle`, `failed`, `cancelled`: nothing is happening.
 *
 * A paused chat that asks a person something still reads `waiting`: the
 * question or card is open until someone answers it. A prompt held by an access
 * block (`admissionBlock`) waits on a person too, unless the chat is paused.
 */
export const SESSION_ACTIVITIES = [
  "working",
  "waiting",
  "paused",
  "idle",
  "failed",
  "cancelled",
] as const;
export type SessionActivity = (typeof SESSION_ACTIVITIES)[number];

export type SessionActivityInput = {
  status: SessionStatus;
  /** Omitted or null by older servers: read as active. */
  effectiveControl?: { state: "active" | "paused" } | null | undefined;
  inputWait?: unknown;
  admissionBlock?: unknown;
  /** A connection card the idle chat waits on. */
  awaitingConnectionSince?: unknown;
};

export function sessionActivity(session: SessionActivityInput): SessionActivity {
  switch (session.status) {
    case "cancelled":
    case "failed":
      return session.status;
    case "requires_action":
      if (!session.admissionBlock || session.effectiveControl?.state !== "paused") {
        return "waiting";
      }
      break;
    case "idle":
      if (session.awaitingConnectionSince) return "waiting";
      break;
  }
  if (session.effectiveControl?.state === "paused") return "paused";
  if (session.status !== "idle") return "working";
  return session.inputWait ? "waiting" : "idle";
}
