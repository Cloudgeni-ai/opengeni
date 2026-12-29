import {
  PERSONAL_INSTRUCTIONS_MAX_CHARS,
  type PersonalInstructionAgentReceipt,
} from "@opengeni/contracts";
import {
  freezeAgentLearningPolicy,
  getPersonalInstructions,
  isSubjectOwnPersonalWorkspace,
  savePersonalInstructions,
  type Database,
  type KnowledgeContext,
  type PrivateSubjectId,
} from "@opengeni/db";

/**
 * The agent's side of personal instructions (instruction_policy_get/save with
 * target "personal"): the person the turn works for, never anyone else, and
 * the Instructions learning mode decides whether a change applies (with Undo
 * in chat) or waits as a suggestion.
 */
export class PersonalInstructionToolError extends Error {
  constructor(
    readonly code:
      | "personal_instructions_unavailable"
      | "personal_instructions_conflict"
      | "personal_instructions_invalid"
      | "personal_instructions_off",
    message: string,
  ) {
    super(message);
  }
}

/** `left`: the person the turn works for no longer has access to the workspace. */
type Person = {
  accountId: string;
  workspaceId: string;
  subjectId: PrivateSubjectId | null;
  left: boolean;
};

/**
 * In the person's own personal workspace the workspace instructions are
 * already theirs, so target "personal" means its global workspace policy.
 */
export async function personalTargetIsWorkspacePolicy(
  db: Database,
  person: Person,
): Promise<boolean> {
  if (!person.subjectId) return false;
  return isSubjectOwnPersonalWorkspace(db, {
    accountId: person.accountId,
    workspaceId: person.workspaceId,
    subjectId: person.subjectId,
  });
}

export const PERSONAL_WORKSPACE_POLICY_TARGET = {
  kind: "policy",
  scope: "global",
  roleKey: null,
} as const;

async function requirePerson(db: Database, person: Person): Promise<PrivateSubjectId> {
  if (person.left)
    throw new PersonalInstructionToolError(
      "personal_instructions_unavailable",
      "The person this task works for no longer has access to this workspace, so their personal instructions can't be read or changed.",
    );
  if (!person.subjectId)
    throw new PersonalInstructionToolError(
      "personal_instructions_unavailable",
      "No person started this task, so there are no personal instructions to read or change.",
    );
  const key = {
    accountId: person.accountId,
    workspaceId: person.workspaceId,
    subjectId: person.subjectId,
  };
  if (await isSubjectOwnPersonalWorkspace(db, key))
    throw new PersonalInstructionToolError(
      "personal_instructions_unavailable",
      "This is the person's own personal workspace: its workspace instructions are already theirs. Use the workspace target instead.",
    );
  return person.subjectId;
}

export async function getPersonalInstructionForAgent(db: Database, person: Person) {
  const subjectId = await requirePerson(db, person);
  const state = await getPersonalInstructions(db, { workspaceId: person.workspaceId, subjectId });
  return {
    target: "personal" as const,
    expectedCurrentRevisionId: state.revisionId,
    expectedActivationVersion: state.version,
    content: state.revisionId ? state.content : null,
  };
}

export async function savePersonalInstructionForAgent(
  db: Database,
  context: KnowledgeContext,
  person: Person,
  input: {
    operationId: string;
    editMode: "append" | "edit";
    content?: string | undefined;
    oldText?: string | undefined;
    newText?: string | undefined;
    expectedCurrentRevisionId: string | null;
    expectedActivationVersion: number;
    reason: string;
  },
): Promise<PersonalInstructionAgentReceipt> {
  const subjectId = await requirePerson(db, person);
  const policy = await freezeAgentLearningPolicy(db, context);
  const mode = policy.effective.instructions;
  if (mode === "off")
    throw new PersonalInstructionToolError(
      "personal_instructions_off",
      "Nothing was saved. Agent learning for instructions is Off. Tell the person in your reply that it was not saved and that turning it on in Agent learning settings would let you save it; your other work can continue.",
    );
  const key = { workspaceId: person.workspaceId, subjectId };
  const current = await getPersonalInstructions(db, key);
  const stale = () =>
    new PersonalInstructionToolError(
      "personal_instructions_conflict",
      "These personal instructions changed. Read them again and retry the same intended edit against the current baseline.",
    );
  // The baseline is checked when saving, after an exact retry of a change
  // that already landed has replayed its first receipt.
  let next: string;
  if (input.editMode === "append") {
    const addition = input.content?.trim();
    if (!addition || input.oldText !== undefined || input.newText !== undefined)
      throw new PersonalInstructionToolError(
        "personal_instructions_invalid",
        "Append changes need non-empty content and no oldText or newText.",
      );
    next = current.content.trim() ? `${current.content.trimEnd()}\n\n${addition}` : addition;
  } else {
    if (!input.oldText || input.newText === undefined || input.content !== undefined)
      throw new PersonalInstructionToolError(
        "personal_instructions_invalid",
        "An exact edit needs oldText that occurs once and newText (empty to remove the text).",
      );
    const first = current.content.indexOf(input.oldText);
    if (first < 0 || current.content.indexOf(input.oldText, first + 1) >= 0)
      throw new PersonalInstructionToolError(
        "personal_instructions_invalid",
        "oldText must occur exactly once in the current personal instructions. Read them again and use a localized exact passage.",
      );
    next =
      current.content.slice(0, first) +
      input.newText +
      current.content.slice(first + input.oldText.length);
  }
  if (next.length > PERSONAL_INSTRUCTIONS_MAX_CHARS)
    throw new PersonalInstructionToolError(
      "personal_instructions_invalid",
      `Personal instructions are limited to ${PERSONAL_INSTRUCTIONS_MAX_CHARS} characters. Keep them short: tighten or replace an existing line instead.`,
    );
  try {
    const saved = await savePersonalInstructions(db, {
      accountId: person.accountId,
      ...key,
      content: next,
      expectedVersion: input.expectedActivationVersion,
      expectedRevisionId: input.expectedCurrentRevisionId,
      source: "agent",
      status: mode === "automatic" ? "applied" : "pending",
      operationId: input.operationId,
      sessionId: context.actor.kind === "agent" ? context.actor.sessionId : null,
      reason: input.reason.slice(0, 1024),
    });
    return {
      target: "personal",
      operationId: input.operationId,
      revisionId: saved.revision.id,
      outcome: saved.revision.status === "pending" ? "pending" : "published",
      replayed: saved.replayed,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "personal_instructions_conflict") throw stale();
      if (error.code === "personal_instructions_operation_reused")
        throw new PersonalInstructionToolError(
          "personal_instructions_invalid",
          "This operation ID was already used with different input. Reuse it only for an exact retry.",
        );
    }
    throw error;
  }
}
