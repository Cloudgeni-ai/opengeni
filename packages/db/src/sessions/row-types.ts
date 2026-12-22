import type { Session, SessionWaitingOn } from "@opengeni/contracts";
import type * as schema from "../schema";
import type { SequencedSessionRow } from "../session-control/write-lock";

export type SessionEventInsertWithPayload = typeof schema.sessionEvents.$inferInsert & {
  payload: unknown;
};

export type SessionRow = SequencedSessionRow & {
  currentInputWait?: Session["inputWait"];
  /** Who the chat waits on now; see {@link withCurrentSessionWaitingOn}. */
  currentWaitingOn?: SessionWaitingOn | null;
  meaningfulSequence?: number;
  /** See sessionFailureHandledByParentSql. */
  failureHandled?: boolean;
  /** See sessionQuestionsWithAgentSql. */
  questionWithAgent?: boolean;
};

/**
 * A session row with its Skill folders, which a complete `Session` carries.
 * NULL means the row names a Skill set that is missing (see
 * `sessionSkillsColumn`); mapping it fails.
 */
export type SessionRowWithSkills = SessionRow & { skills: unknown[] | null };

/** A stored row as `sessionRowWithSkillsColumns` reads it, before its cursor sequence. */
export type StoredSessionRowWithSkills = Omit<SessionRowWithSkills, "lastSequence">;

/**
 * A Session for a response that never carries its Skill folders, such as the
 * compact chat projection. Its readers leave the folders unread.
 */
export type SessionWithoutSkills = Omit<Session, "skills">;

/** Whether a complete-Session reader also reads the Skill folders. */
export type SessionSkillsRead = "read" | "omit";
