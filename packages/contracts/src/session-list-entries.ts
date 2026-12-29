import type { Session } from "./sessions/sessions";
import type { SessionListEntry } from "./sessions/lists";
import { sessionActivity } from "./session-activity";
import {
  deriveAutomaticSessionTitlePreview,
  deriveSessionDisplayTitle,
  sessionTitleIsPending,
} from "./session-titles";

/** Explicit list projection. Detail/configuration remains available from getSession. */
export type SessionListEntryInput = Omit<
  SessionListEntry,
  | "displayTitle"
  | "renameSeed"
  | "scheduledTaskId"
  | "siteOrigin"
  | "pinned"
  | "pinnedAt"
  | "pinVersion"
  | "unread"
  | "activelyWorking"
  | "attentionVersion"
  | "archived"
  | "archivedAt"
  | "archiveVersion"
  | "description"
  | "avatar"
  | "agentId"
  | "latestTurn"
  | "activity"
> & {
  /** Absent from older servers' rows and SDK-projected sessions. */
  description?: string | null | undefined;
  avatar?: Session["avatar"] | undefined;
  agentId?: Session["agentId"] | undefined;
} & Partial<
    Pick<
      Session,
      | "pinned"
      | "pinnedAt"
      | "pinVersion"
      | "unread"
      | "activelyWorking"
      | "attentionVersion"
      | "archived"
      | "archivedAt"
      | "archiveVersion"
    >
  > &
  Pick<Session, "metadata" | "initialMessage">;

export function sessionListEntry(session: SessionListEntryInput): SessionListEntry {
  const origin = session.metadata._opengeniSiteOrigin as
    | { siteId?: unknown; title?: unknown }
    | undefined;
  const siteOrigin =
    origin &&
    typeof origin.siteId === "string" &&
    /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(origin.siteId) &&
    typeof origin.title === "string"
      ? { siteId: origin.siteId, title: origin.title }
      : null;
  const scheduledTaskId = session.metadata.scheduledTaskId;
  return {
    id: session.id,
    workspaceId: session.workspaceId,
    accountId: session.accountId,
    status: session.status,
    activeTurnId: session.activeTurnId,
    backgroundCommandActivity: session.backgroundCommandActivity,
    hasSchedules: session.hasSchedules,
    hasUpcomingSchedules: session.hasUpcomingSchedules,
    waitingForEvents: session.waitingForEvents,
    automationWait: session.automationWait,
    title: session.title,
    titleSource: session.titleSource,
    description: session.description ?? null,
    avatar: session.avatar ?? null,
    // Lets a row show the agent's icon; absent from older servers' rows.
    ...(session.agentId !== undefined ? { agentId: session.agentId } : {}),
    displayTitle: deriveSessionDisplayTitle(session),
    renameSeed: sessionTitleIsPending(session)
      ? (deriveAutomaticSessionTitlePreview(session.initialMessage) ?? "")
      : (session.title?.trim() ?? ""),
    scheduledTaskId:
      typeof scheduledTaskId === "string" && scheduledTaskId.length > 0 ? scheduledTaskId : null,
    siteOrigin,
    ...(session.model ? { model: session.model } : {}),
    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
    createdBy: session.createdBy,
    channelId: session.channelId,
    parentSessionId: session.parentSessionId,
    rootSessionId: session.rootSessionId,
    effectiveControl: session.effectiveControl,
    inputWait: session.inputWait,
    ...(session.waitingOn ? { waitingOn: session.waitingOn } : {}),
    lastSequence: session.lastSequence,
    pinned: session.pinned ?? false,
    pinnedAt: session.pinnedAt ?? null,
    pinVersion: session.pinVersion ?? 0,
    unread: session.unread ?? false,
    ...(session.failureHandled ? { failureHandled: true } : {}),
    ...(session.questionWithAgent ? { questionWithAgent: true } : {}),
    activelyWorking: session.activelyWorking ?? false,
    attentionVersion: session.attentionVersion ?? 0,
    archived: session.archived ?? false,
    archivedAt: session.archivedAt ?? null,
    importedArchive: session.importedArchive,
    ...(session.retention ? { retention: session.retention } : {}),
    archiveVersion: session.archiveVersion ?? 0,
    treeStats: session.treeStats,
    requiresActionSince: session.requiresActionSince,
    ...(session.scheduledRuns ? { scheduledRuns: session.scheduledRuns } : {}),
    awaitingConnectionSince: session.awaitingConnectionSince,
    // Lets lists tell a runtime-held session apart from one waiting on a person.
    ...(session.admissionBlock !== undefined ? { admissionBlock: session.admissionBlock } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    activity: sessionActivity(session),
  };
}
