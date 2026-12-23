/**
 * Small pieces the Automations list and the automation page share:
 * permissions, links, the tile, the Next run / Last run values, the owner and
 * the row menu.
 */
import type { ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  BotIcon,
  CalendarClockIcon,
  CopyIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";

import { Avatar, AvatarFallback } from "@opengeni/react/ui/avatar";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@opengeni/react/ui/dropdown-menu";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { useAppContext } from "@opengeni/react/app/app-context";
import { creatorInitials, creatorType } from "@opengeni/react/app/lib/creator-initials";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { automationListReturn, automationPageReturn } from "@/lib/automation-return";
import { scheduledTaskStateLabel } from "@/lib/scheduled-tasks";
import { scheduledRunErrorText, scheduledRunSkippedForPausedChat } from "@/lib/scheduled-run-error";
import { PausedChatRunBadge } from "./schedule-blocker-notice";
import { cn } from "@opengeni/react/app/lib/utils";
import type { ScheduledTask, ScheduledTaskRun } from "@opengeni/react/app/types";

import {
  hasEventTriggers,
  isFinishedOnce,
  nextRunOf,
  ownerName,
  ownsSchedule,
  runsAsWorkspace,
  type LastRunState,
} from "./schedule-model";

/* ----------------------------------------------------------------------------
   Permissions.
   -------------------------------------------------------------------------- */

export interface ScheduleAccess {
  viewerSubjectId: string;
  /** Create, edit, pause, resume and delete (your own). */
  canManage: boolean;
  /** Run now (your own). */
  canRun: boolean;
  /** Run rows carry their chat id only with sessions:control. */
  canReadSessionIds: boolean;
  /** Pick an existing chat as the target. */
  canTargetSessions: boolean;
  /** Workspace admin: may turn someone else's Workspace schedule off and on. */
  isAdmin?: boolean | undefined;
}

export function useScheduleAccess(workspaceId: string): ScheduleAccess {
  const { accessContext } = useAppContext();
  const can = (permission: Parameters<typeof hasWorkspacePermission>[2]) =>
    hasWorkspacePermission(accessContext, workspaceId, permission);
  const canReadSessionIds = can("sessions:control");
  return {
    viewerSubjectId: accessContext.subjectId,
    canManage: can("scheduled_tasks:manage"),
    canRun: can("scheduled_tasks:run"),
    canReadSessionIds,
    canTargetSessions: can("sessions:read") && canReadSessionIds,
    isAdmin: can("workspace:admin"),
  };
}

/** What this viewer can do with one schedule. */
export function schedulePermissions(task: ScheduledTask, access: ScheduleAccess) {
  const own = ownsSchedule(task, access.viewerSubjectId);
  return {
    own,
    canEdit: own && access.canManage,
    canRun: own && access.canRun,
    // An admin turns someone else's Workspace schedule off and on (it keeps
    // running as its owner), but never edits, runs or deletes it.
    canToggle:
      access.canManage &&
      (own
        ? // Locked to the app or key that made it: only an admin's status-only path.
          task.creatorLocked !== true || access.isAdmin === true
        : access.isAdmin === true && task.visibility !== "private"),
    canPauseOrDelete: own && access.canManage,
    canDuplicate: access.canManage,
  };
}

/* ----------------------------------------------------------------------------
   Links.
   -------------------------------------------------------------------------- */

export function schedulesPath(workspaceId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/automations`;
}

export function schedulePath(workspaceId: string, scheduleId: string): string {
  return `${schedulesPath(workspaceId)}/${encodeURIComponent(scheduleId)}`;
}

export function eventSourcePath(workspaceId: string, sourceId: string): string {
  return `${schedulesPath(workspaceId)}/sources/${encodeURIComponent(sourceId)}`;
}

export function newEventSourcePath(workspaceId: string, kind?: string): string {
  const path = `${schedulesPath(workspaceId)}/sources/new`;
  return kind ? `${path}?kind=${encodeURIComponent(kind)}` : path;
}

export function newAutomationPath(workspaceId: string, template: string): string {
  return `${schedulesPath(workspaceId)}/new?template=${encodeURIComponent(template)}`;
}

export type ScheduleNavigation = ReturnType<typeof useScheduleNavigation>;

export function useScheduleNavigation(workspaceId: string) {
  const navigate = useNavigate();
  return {
    list: () =>
      void navigate({
        to: "/workspaces/$workspaceId/automations",
        params: { workspaceId },
        search: automationListReturn,
      }),
    /** Connections, where a signed-out account is signed in again. */
    connections: () =>
      void navigate({
        to: "/workspaces/$workspaceId/plugins",
        params: { workspaceId },
        search: (previous) => ({ section: "connections", ...automationListReturn(previous) }),
      }),
    detail: (scheduleId: string, options: { replace?: boolean } = {}) =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/$automationId",
        params: { workspaceId, automationId: scheduleId },
        search: automationPageReturn,
        replace: options.replace,
      }),
    edit: (scheduleId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/$automationId/edit",
        params: { workspaceId, automationId: scheduleId },
        search: automationPageReturn,
      }),
    create: (
      search: { template?: string; from?: string; sourceSessionId?: string; source?: string } = {},
    ) =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/new",
        params: { workspaceId },
        search: (previous) => ({ ...automationPageReturn(previous), ...search }),
      }),
    sources: () =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/sources",
        params: { workspaceId },
        search: automationPageReturn,
      }),
    templates: () =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/templates",
        params: { workspaceId },
        search: automationPageReturn,
      }),
    source: (sourceId: string, options: { replace?: boolean } = {}) =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/sources/$sourceId",
        params: { workspaceId, sourceId },
        search: automationPageReturn,
        replace: options.replace,
      }),
    agent: (agentId: string, options: { replace?: boolean } = {}) =>
      void navigate({
        to: "/workspaces/$workspaceId/agents/$agentId",
        params: { workspaceId, agentId },
        replace: options.replace,
      }),
    newSource: (kind?: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/automations/sources/new",
        params: { workspaceId },
        search: (previous) => ({ ...automationPageReturn(previous), ...(kind ? { kind } : {}) }),
      }),
    session: (sessionId: string) =>
      void navigate({
        to: "/workspaces/$workspaceId/sessions/$sessionId",
        params: { workspaceId, sessionId },
      }),
  };
}

export { inAppClick } from "@opengeni/react/ui/in-app-click";

/* ----------------------------------------------------------------------------
   Values.
   -------------------------------------------------------------------------- */

/**
 * What kind of schedule it is. Never its state: a pause glyph here read as a
 * button. Paused shows in Next run, the switch and the page's status chip.
 */
export function ScheduleTile({ task }: { task: ScheduledTask }) {
  return (
    <LogoTile
      name={task.name}
      icon={hasEventTriggers(task) ? <ZapIcon /> : <CalendarClockIcon />}
    />
  );
}

/** Whether the list row shows the on/off switch: the viewer can pause it. */
export function canSwitchSchedule(task: ScheduledTask, access: ScheduleAccess): boolean {
  return schedulePermissions(task, access).canToggle;
}

/**
 * The switch reads On only while it can run. A run-once automation that
 * already ran reads Off; turning it on listens again.
 */
export function scheduleSwitchedOn(task: ScheduledTask): boolean {
  return task.status !== "paused" && !isFinishedOnce(task);
}

/**
 * The Next run column: the next scheduled time, or what starts it instead
 * (events, a person) and why nothing will (paused, finished, no runs left).
 */
export function NextRunValue({ task, now }: { task: ScheduledTask; now: Date }) {
  const state = scheduledTaskStateLabel(task);
  if (!state.active) return <span className="text-fg-subtle">{state.label}</span>;
  if (isFinishedOnce(task)) return <span className="text-fg-subtle">Finished</span>;
  const next = nextRunOf(task, now);
  if (next) return <RelativeTime date={next} format="absolute" />;
  if (runsOnEventsOnly(task, now)) return <span className="text-fg-subtle">On events</span>;
  if (task.schedule.type === "manual") return <span className="text-fg-subtle">On demand</span>;
  return <span className="text-fg-subtle">No runs left</span>;
}

/** Whether only events start it next: it is on, listening, and has no scheduled run. */
export function runsOnEventsOnly(task: ScheduledTask, now: Date): boolean {
  return (
    scheduledTaskStateLabel(task).active &&
    !isFinishedOnce(task) &&
    !nextRunOf(task, now) &&
    hasEventTriggers(task)
  );
}

const RUN_BADGE: Record<
  ScheduledTaskRun["status"],
  { status: "succeeded" | "failed" | "running" | "queued"; label?: string }
> = {
  succeeded: { status: "succeeded" },
  failed: { status: "failed" },
  dispatched: { status: "running" },
  queued: { status: "queued" },
  skipped: { status: "queued", label: "Skipped" },
};

export function RunStatusBadge({ run }: { run: Pick<ScheduledTaskRun, "status" | "error"> }) {
  if (scheduledRunSkippedForPausedChat(run)) return <PausedChatRunBadge />;
  const badge = RUN_BADGE[run.status] ?? { status: "queued" as const, label: run.status };
  return (
    <StatusBadge
      variant="dot"
      status={badge.status}
      className={cn(run.status === "failed" && "text-danger")}
    >
      {badge.label}
    </StatusBadge>
  );
}

export function LastRunValue({ state }: { state: LastRunState }) {
  if (state.kind === "unknown") return <span className="text-fg-subtle">Unknown</span>;
  if (state.kind === "never") return <span className="text-fg-subtle">Never run</span>;
  const { run } = state;
  // A failure says why on hover; the run's page has the rest.
  const reason =
    run.status === "failed" && run.error
      ? scheduledRunErrorText(run.error, { chatDeleted: run.sessionDeleted })
      : null;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1" title={reason ?? undefined}>
      <RunStatusBadge run={run} />
      <RelativeTime date={run.firedAt} inSentence className="min-w-0 truncate" />
    </span>
  );
}

export function OwnerValue({
  task,
  viewerSubjectId,
  size = "sm",
}: {
  task: ScheduledTask;
  viewerSubjectId: string;
  size?: "sm" | "md";
}): ReactNode {
  // Nobody owns it, so it doesn't run as the viewer either.
  if (runsAsWorkspace(task)) {
    return (
      <span data-runs-as-workspace="" className="text-fg-subtle">
        The workspace
      </span>
    );
  }
  if (ownsSchedule(task, viewerSubjectId)) {
    return <span className="text-fg-subtle">You</span>;
  }
  const name = ownerName(task);
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 align-middle">
      <Avatar className={size === "md" ? "size-6" : "size-5"}>
        <AvatarFallback className="bg-surface-3 text-2xs font-semibold text-fg-muted">
          {creatorType({ kind: "subject", subjectId: task.ownerSubjectId ?? "" }) === "api_key" ? (
            // An API key is not a person: no initials, the same bot icon as the sidebar.
            <BotIcon aria-hidden="true" data-owner-api-key className="size-3" />
          ) : (
            (creatorInitials({
              kind: "subject",
              subjectId: task.ownerSubjectId ?? "",
              label: name,
            }) ?? "?")
          )}
        </AvatarFallback>
      </Avatar>
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/* ----------------------------------------------------------------------------
   The row menu.
   -------------------------------------------------------------------------- */

export function ScheduleMenuItems({
  task,
  access,
  busy,
  onRunNow,
  onPause,
  onResume,
  onEdit,
  onDuplicate,
  onDelete,
  pauseItem = true,
}: {
  task: ScheduledTask;
  access: ScheduleAccess;
  busy: boolean;
  /** False where the row's switch already pauses and resumes. */
  pauseItem?: boolean;
  onRunNow: () => void;
  onPause: () => void;
  onResume: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const perms = schedulePermissions(task, access);
  // A run-once automation that already ran is as good as paused: Resume re-arms it.
  const paused = !scheduleSwitchedOn(task);
  const state = scheduledTaskStateLabel(task);
  const active = state.active;
  return (
    <>
      {perms.own ? null : (
        <>
          <DropdownMenuLabel className="max-w-64 px-2 py-1.5 text-xs leading-4.5 font-normal text-fg-muted">
            {ownerName(task)} owns this automation. It runs with their connected accounts, so only
            they can change or run it.
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
        </>
      )}
      {perms.canRun ? (
        <DropdownMenuItem disabled={busy || !active} onSelect={onRunNow}>
          <PlayIcon />
          Run now
        </DropdownMenuItem>
      ) : null}
      {pauseItem && perms.canToggle ? (
        <DropdownMenuItem disabled={busy} onSelect={paused ? onResume : onPause}>
          {paused ? <PlayIcon /> : <PauseIcon />}
          {paused ? "Resume" : "Pause"}
        </DropdownMenuItem>
      ) : null}
      {perms.canEdit ? (
        <DropdownMenuItem disabled={busy} onSelect={onEdit}>
          <PencilIcon />
          Edit
        </DropdownMenuItem>
      ) : null}
      {perms.canDuplicate ? (
        <DropdownMenuItem onSelect={onDuplicate}>
          <CopyIcon />
          Duplicate
        </DropdownMenuItem>
      ) : null}
      {perms.canPauseOrDelete ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={busy} onSelect={onDelete}>
            <Trash2Icon />
            Delete
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

/** A schedule the viewer can do nothing with has no ⋯ menu at all. */
export function hasMenuItems(task: ScheduledTask, access: ScheduleAccess): boolean {
  const perms = schedulePermissions(task, access);
  return (
    perms.canRun || perms.canToggle || perms.canPauseOrDelete || perms.canEdit || perms.canDuplicate
  );
}
