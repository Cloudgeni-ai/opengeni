import { resolveWorkspacePackageDutiesMode, sessionChatUrl } from "@opengeni/contracts";
import {
  getSessionGoal,
  getWorkspace,
  listInstalledAppDuties,
  sessionPackageDutyStartSince,
  sessionTurnPackageDutyFacts,
  type Database,
} from "@opengeni/db";
import {
  PACKAGE_DUTY_FINISH_MARKER,
  PACKAGE_DUTY_START_MARKER,
  PackageDutyDelivery,
} from "@opengeni/runtime";

/**
 * The turn's package-duty delivery, or null when none applies: the workspace
 * has injection off, the turn is maintenance, the chat is a worker of another
 * chat (its root chat keeps the record), or no installed app declares a duty.
 * Durable facts from earlier attempts of the same turn carry over, so a
 * replacement attempt neither repeats the start note nor forgets the work
 * (nor the answer it gave before its finish step).
 */
export async function preparePackageDutyDelivery(input: {
  db: Database;
  workspaceId: string;
  sessionId: string;
  rootSessionId: string;
  turnId: string;
  turnSource: string;
  viewerSubjectId: string | null;
  webBaseUrl: string | null | undefined;
  now?: Date;
  onDelivered?: (appended: string) => void;
}): Promise<PackageDutyDelivery | null> {
  if (input.turnSource === "compaction") return null;
  if (input.rootSessionId !== input.sessionId) return null;
  const workspace = await getWorkspace(input.db, input.workspaceId);
  if (resolveWorkspacePackageDutiesMode(workspace?.settings) !== "injection") return null;
  const apps = await listInstalledAppDuties(input.db, input.workspaceId, {
    subjectId: input.viewerSubjectId,
  });
  if (apps.length === 0) return null;
  const [goal, facts] = await Promise.all([
    getSessionGoal(input.db, input.workspaceId, input.sessionId),
    sessionTurnPackageDutyFacts(input.db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: input.turnId,
      startMarker: PACKAGE_DUTY_START_MARKER,
      finishMarker: PACKAGE_DUTY_FINISH_MARKER,
    }),
  ]);
  // A goal that was already running claimed its work when it began (the
  // start note followed goal_set). A goal set any other way (by a person, the
  // API, a chat start) has no claim yet: its first change gets the note.
  const goalClaimed =
    goal?.status === "active" &&
    (await sessionPackageDutyStartSince(input.db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      since: goal.createdAt,
      startMarker: PACKAGE_DUTY_START_MARKER,
    }));
  const delivery = new PackageDutyDelivery({
    apps,
    context: {
      sessionId: input.sessionId,
      rootSessionId: input.rootSessionId,
      chatUrl: sessionChatUrl(input.webBaseUrl, input.workspaceId, input.rootSessionId),
      today: (input.now ?? new Date()).toISOString().slice(0, 10),
    },
    goalActiveAtTurnStart: goalClaimed,
    startDelivered: facts.startDelivered,
    finishDelivered: facts.finishDelivered,
    recoveredAnswer: facts.answerBeforeFinish,
    ...(input.onDelivered ? { onDelivered: input.onDelivered } : {}),
  });
  if (facts.changed) delivery.noteWork();
  return delivery;
}

/**
 * Whether a turn about to end with this answer gets the finish note: it did
 * real work, ends with a non-empty answer (not a wait, an interruption or a
 * maintenance turn), its goal is not still running (a continuation follows
 * and the goal's last turn records it), and the note was not given yet.
 */
export function needsPackageDutyFinish(input: {
  delivery: PackageDutyDelivery | null | undefined;
  finalOutput: string;
  inputWaitYielded: boolean;
  maintenance: boolean;
  goalStillActive: boolean;
}): boolean {
  const delivery = input.delivery;
  if (!delivery || delivery.finishDelivered || !delivery.didWork) return false;
  if (input.maintenance || input.inputWaitYielded || input.goalStillActive) return false;
  if (input.finalOutput.trim().length === 0) return false;
  return delivery.finishNote() !== null;
}

/** The finish note as the one runtime message appended before the extra step. */
export function packageDutyFinishMessage(note: string) {
  return {
    type: "message" as const,
    role: "developer" as const,
    content: [{ type: "input_text" as const, text: note }],
  };
}
