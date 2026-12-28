export type QueueCommandConflictCode =
  | "QUEUE_VERSION_CHANGED"
  | "QUEUE_PROMPT_STARTED"
  | "QUEUE_ANCHOR_CHANGED"
  | "PROMPT_CHANGED"
  | "DRAFT_CHANGED"
  | "DRAFT_NOT_EMPTY"
  | "EDIT_SOURCE_CHANGED"
  | "ONCE_ATTACHMENT_IMMUTABLE"
  | "WAITING_FOR_MACHINE_OWNER";

export class QueueCommandConflictError extends Error {
  readonly name = "QueueCommandConflictError";

  constructor(
    readonly code: QueueCommandConflictCode,
    message: string,
    readonly current: {
      queueVersion: number;
      turnVersion?: number;
      draftRevision?: number;
    },
  ) {
    super(message);
  }
}

/**
 * A session that keeps personal memory (a private session or a user-scoped
 * memory session) can only run work caused by a verified human: its owner for
 * a private session. Every turn resolves that owner before the model runs, so
 * admitting a prompt without one only produces a turn that fails on start.
 * Refuse it at admission with a reason the caller can act on.
 */
export class PersonalSessionInitiatorRequiredError extends Error {
  readonly name = "PersonalSessionInitiatorRequiredError";
  readonly code = "PERSONAL_SESSION_OWNER_REQUIRED";

  constructor() {
    super(
      "This session keeps personal memory, so it only accepts messages sent by its owner. Send it as that person, or use a shared session.",
    );
  }
}

/**
 * Mirrors the personal-destination guard every agent attempt applies on start
 * (`knowledge_resolve_actor` / `knowledge_learning_for_turn`, migration 0868).
 * A personal workspace alone is not personal memory without a human: work
 * there with no initiating human (a published Site's visitor, other service
 * work) starts in the Workspace destination with learning off, so its
 * follow-up prompts are admitted like its first one.
 */
export function assertPersonalSessionInitiator(input: {
  session: { visibility: string; memoryScope: string; ownerSubjectId: string | null };
  initiatingHumanSubjectId: string | null;
}): void {
  const subject = input.initiatingHumanSubjectId;
  const ownerMismatch =
    input.session.visibility === "user_private" && input.session.ownerSubjectId !== subject;
  if (subject && !ownerMismatch) return;
  const personal =
    input.session.visibility === "user_private" || input.session.memoryScope === "user";
  if (personal) throw new PersonalSessionInitiatorRequiredError();
}
