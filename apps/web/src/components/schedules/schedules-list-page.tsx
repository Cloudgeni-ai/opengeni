/**
 * Automations: one flat list of every automation in the workspace. Scheduled
 * ones by next run, then the ones waiting for events, then the ones that
 * won't fire. Each row's switch pauses or resumes it in one click. A row opens
 * the automation's own page; New automation opens the form page.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import {
  LayoutTemplateIcon,
  LockIcon,
  PlugIcon,
  PlusIcon,
  RadioTowerIcon,
  SparklesIcon,
  ZapIcon,
} from "lucide-react";

import {
  eventSourceReasonName,
  eventStatusReasonText,
  type AutomationTemplate,
} from "@opengeni/react/automations";
import { t } from "@opengeni/react/app/lib/console-text";
import type { EventSource } from "@opengeni/sdk";

import { Button } from "@opengeni/react/ui/button";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import {
  EmptyState,
  EmptyStateTemplate,
  EmptyStateTemplates,
} from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { ListRow, ListRowSkeleton, RowList, type RowListColumn } from "@opengeni/react/ui/list-row";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { Notice } from "@opengeni/react/ui/notice";
import { MoreMenu } from "@opengeni/react/ui/page-actions";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Switch } from "@opengeni/react/ui/switch";
import { RetryButton } from "@opengeni/react/ui/retry-button";
import { markScheduledTaskAttentionSeen } from "@/components/rail/use-scheduled-task-attention";
import { useAppContext } from "@opengeni/react/app/app-context";
import { isPersonalWorkspace } from "@opengeni/react/app/lib/managed-self-context";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { listViewState } from "@/lib/load-state";
import { sessionDisplayTitle } from "@opengeni/react/app/lib/session-rename";
import { scheduledTaskDriftDismissal } from "@/lib/scheduled-task-drift-dismissals";
import {
  loadSessionSchedules,
  scheduledTaskPolicyDriftLines,
  visibleScheduledTaskPolicyDrift,
} from "@/lib/scheduled-tasks";
import type {
  HiddenChatScheduledTask,
  ScheduledTask,
  ScheduledTaskAccessAttention,
} from "@opengeni/react/app/types";

import {
  automationWhenWords,
  lastRunState,
  listensForEvents,
  nextRunOf,
  ownsSchedule,
  runsAsWorkspace,
  scheduleTemplates,
  sortSchedulesForList,
  templateCadenceLabel,
  type LastRun,
} from "./schedule-model";
import {
  LastRunValue,
  NextRunValue,
  OwnerValue,
  ScheduleMenuItems,
  ScheduleTile,
  canSwitchSchedule,
  hasMenuItems,
  inAppClick,
  runsOnEventsOnly,
  schedulePath,
  schedulePermissions,
  scheduleSwitchedOn,
  useScheduleAccess,
  useScheduleNavigation,
} from "./schedule-parts";
import { scheduledTaskAttentionText } from "./schedule-access-notices";
import {
  HiddenChatAutomationRow,
  loadHiddenChatAutomations,
  useHiddenChatAutomationActions,
} from "./hidden-chat-automations";
import { PrivateScheduleSummaries } from "./private-schedule-summaries";
import { useScheduleActions } from "./use-schedule-actions";
import { useEventSources, useEventTriggersEnabled } from "./use-event-sources";
import { templateIcon } from "./use-automation-templates";
import {
  CreateWithOpenGeniButton,
  useCanCreateScheduleWithAgent,
  useCreateWithOpenGeni,
} from "./create-with-opengeni";

/**
 * Fan-out bound for the per-schedule last-run probe. The list is served with a
 * default limit of 100, so an unbounded Promise.all could open a hundred
 * connections at once on a page the user has only just landed on.
 */
const RUN_PROBE_CONCURRENCY = 8;
const SCHEDULES_POLL_MS = 30_000;

/**
 * The rendered list and its last-run facts, committed as one value so a row
 * never paints before its Last run is known and never reorders under the
 * pointer. A present key with `null` means the schedule has never run; an
 * absent key means the probe failed and we don't know.
 */
type ScheduleListSnapshot = {
  tasks: ScheduledTask[];
  lastRuns: Record<string, LastRun | null>;
  /** Schedules whose latest run could not use a connector, or cannot start (owner-only). */
  attention: Record<string, ScheduledTaskAccessAttention>;
  /** The viewer's own automations whose chat is hidden from them. */
  hidden: HiddenChatScheduledTask[];
};

const EMPTY_LIST: ScheduleListSnapshot = { tasks: [], lastRuns: {}, attention: {}, hidden: [] };

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * True on phone widths. The list drops its fact columns there, so the switch
 * sits by the ⋯ menu and every row keeps one height.
 */
function useNarrow(): boolean {
  const query = "(max-width: 639px)";
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia?.(query).matches === true,
  );
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return narrow;
}

const COLUMNS: RowListColumn[] = [
  { id: "next", label: "Next run", width: 128 },
  { id: "last", label: "Last run", width: 156 },
  { id: "owner", label: "Runs as", width: 112 },
];

export function SchedulesListPage({
  workspaceId,
  targetSessionId,
  capabilitiesTabs,
}: {
  workspaceId: string;
  /** Show only the automations that post into this chat (from the chat header). */
  targetSessionId?: string;
  /**
   * Shown as the Automations tab of Capabilities (the full console): the
   * Capabilities header with these tabs, and the list's own actions.
   */
  capabilitiesTabs?: ReactNode;
}) {
  const { client, accessContext, workspaces, managedSelfContext } = useAppContext();
  // In a personal workspace everything is only yours: no chip needs to say so.
  const currentWorkspace = workspaces?.find((row) => row.id === workspaceId) ?? null;
  const personal =
    currentWorkspace !== null && isPersonalWorkspace(currentWorkspace, managedSelfContext);
  const access = useScheduleAccess(workspaceId);
  const isAdmin = hasWorkspacePermission(accessContext, workspaceId, "workspace:admin");
  const go = useScheduleNavigation(workspaceId);
  const eventTriggers = useEventTriggersEnabled();
  const { simplified, productName } = useSimplifiedInterface();
  // Source names for the rows' "When" words; rows read without them meanwhile.
  const { sources } = useEventSources(workspaceId, eventTriggers);
  const [list, setList] = useState<ScheduleListSnapshot>(EMPTY_LIST);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [clock, setClock] = useState(() => new Date());
  const [filteredChat, setFilteredChat] = useState<{ id: string; title: string } | null>(null);
  // Switched rows show their new state before the server answers.
  const [switching, setSwitching] = useState<Record<string, ScheduledTask["status"]>>({});
  // After a switch the rows keep their order, so a row never moves away from
  // the pointer that just toggled it. Released when the pointer and focus
  // leave the list, or when the set of schedules changes.
  const [heldOrder, setHeldOrder] = useState<readonly string[] | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // Bumped when a switch starts and when it settles: a refresh that overlaps
  // either can't paint an old status over it. Each switch refreshes again
  // when it settles.
  const switchSeq = useRef(0);
  const viewState = listViewState({
    loading,
    error: loadError,
    count: list.tasks.length + list.hidden.length,
  });

  useEffect(() => {
    let cancelled = false;
    setFilteredChat(null);
    if (targetSessionId) {
      client.getSession(workspaceId, targetSessionId).then(
        (session) => {
          if (!cancelled) setFilteredChat({ id: session.id, title: sessionDisplayTitle(session) });
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [client, workspaceId, targetSessionId]);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Handles its own failures, so a reload error after a successful action can
  // never read as a failed action. A failed background refresh keeps the list.
  const refresh = useCallback(
    async (background = false) => {
      if (!background) setLoading(true);
      const seq = switchSeq.current;
      try {
        const [next, attention, hidden] = await Promise.all([
          targetSessionId
            ? loadSessionSchedules(client, workspaceId, targetSessionId, {
                include: ["runSummary"],
              })
            : client.listScheduledTasks(workspaceId, { include: ["runSummary"] }),
          // Advisory: a failed read only hides the notices until the next poll.
          client.listScheduledTaskAccessAttention(workspaceId).catch(() => null),
          targetSessionId ? [] : loadHiddenChatAutomations(client, workspaceId),
        ]);
        setLoadError(null);
        // Each schedule's run summary names its newest run. A server that
        // predates summaries leaves it out and gets one newest-run probe per
        // schedule instead; a summary that couldn't be read (null) leaves Last
        // run unknown until the next poll rather than add load. Full history
        // stays on each schedule's page.
        type LastRunProbe = readonly [string, LastRun | null];
        const summarized: LastRunProbe[] = [];
        const unsummarized: ScheduledTask[] = [];
        for (const task of next) {
          if (task.runSummary) summarized.push([task.id, task.runSummary.lastRun]);
          else if (task.runSummary === undefined) unsummarized.push(task);
        }
        const probes = await mapWithConcurrency<ScheduledTask, LastRunProbe | null>(
          unsummarized,
          RUN_PROBE_CONCURRENCY,
          async (task) => {
            try {
              const [newest] = await client.listScheduledTaskRuns(workspaceId, task.id, {
                limit: 1,
              });
              return [task.id, newest ?? null];
            } catch {
              return null;
            }
          },
        );
        if (seq !== switchSeq.current) return;
        setHeldOrder((held) => (held && sameIds(held, next) ? held : null));
        setList((current) => ({
          tasks: next,
          lastRuns: Object.fromEntries([
            ...summarized,
            ...probes.filter((entry): entry is LastRunProbe => entry !== null),
          ]),
          attention: Array.isArray(attention)
            ? Object.fromEntries(attention.map((item) => [item.taskId, item]))
            : {},
          // A failed background read keeps the rows it couldn't refresh, except
          // one whose chat came back: that is an ordinary row now.
          hidden: (hidden ?? (background ? current.hidden : [])).filter(
            (automation) => !next.some((task) => task.id === automation.id),
          ),
        }));
        // Showing the notices here is the owner seeing them: clear the
        // navigation dot. A session-filtered view lists only some schedules,
        // so only those count.
        if (Array.isArray(attention)) {
          const listed = new Set(next.map((task) => task.id));
          markScheduledTaskAttentionSeen(
            workspaceId,
            attention.filter((item) => listed.has(item.taskId)),
          );
        }
        setClock(new Date());
      } catch (error) {
        if (!background) {
          setLoadError(error instanceof Error ? error : new Error(String(error)));
        }
      } finally {
        if (!background) setLoading(false);
      }
    },
    [client, targetSessionId, workspaceId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const reconcileForeground = () => {
      if (document.visibilityState === "visible") {
        void refresh(true);
      }
    };
    const interval = window.setInterval(reconcileForeground, SCHEDULES_POLL_MS);
    window.addEventListener("focus", reconcileForeground);
    document.addEventListener("visibilitychange", reconcileForeground);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", reconcileForeground);
      document.removeEventListener("visibilitychange", reconcileForeground);
    };
  }, [refresh]);

  const actions = useScheduleActions({
    workspaceId,
    onChanged: () => refresh(true),
  });
  const hiddenActions = useHiddenChatAutomationActions({
    workspaceId,
    update: (change) => {
      switchSeq.current += 1;
      setList((current) => ({ ...current, hidden: change(current.hidden) }));
    },
    onChanged: () => void refresh(true),
  });

  // The order is fixed by the snapshot's clock, not the minute tick, so rows
  // don't move while someone is pointing at them.
  const sorted = useMemo(
    () => holdOrder(sortSchedulesForList(list.tasks, new Date()), heldOrder),
    [list, heldOrder],
  );

  const switchSchedule = async (task: ScheduledTask, on: boolean) => {
    const status: ScheduledTask["status"] = on ? "active" : "paused";
    switchSeq.current += 1;
    setHeldOrder(sorted.map((item) => item.id));
    setSwitching((current) => ({ ...current, [task.id]: status }));
    const updated = await actions.setPaused(task, !on);
    switchSeq.current += 1;
    if (updated) {
      setList((current) => ({
        ...current,
        tasks: current.tasks.map((item) => (item.id === task.id ? updated : item)),
      }));
    }
    // On failure dropping the override is the rollback; the refresh then
    // shows what the server holds, in case the change went through anyway.
    setSwitching(({ [task.id]: _settled, ...rest }) => rest);
    void refresh(true);
  };

  const releaseOrder = () => {
    const node = listRef.current;
    if (!node || node.contains(document.activeElement)) return;
    // A row's ⋯ menu renders outside the list; keep its row in place while open.
    if (node.querySelector('[aria-expanded="true"]')) return;
    try {
      if (node.matches(":hover")) return;
    } catch {
      // No hover state to read: release on focus alone.
    }
    setHeldOrder(null);
  };
  // Someone else's, or nobody's: either way the list says who it runs as.
  const shared = sorted.some(
    (task) => runsAsWorkspace(task) || !ownsSchedule(task, access.viewerSubjectId),
  );
  const narrow = useNarrow();
  const columns = narrow
    ? []
    : shared
      ? COLUMNS
      : COLUMNS.filter((column) => column.id !== "owner");
  const empty = viewState === "empty";
  const canCreate = access.canManage;
  const canAsk = useCanCreateScheduleWithAgent(workspaceId);
  const ask = useCreateWithOpenGeni(workspaceId);

  return (
    <>
      <PageHeader
        icon={capabilitiesTabs ? <PlugIcon /> : <ZapIcon />}
        title={capabilitiesTabs ? "Capabilities" : "Automations"}
        description={
          capabilitiesTabs
            ? "What your agents can use and know"
            : eventTriggers
              ? "Agent work that runs on a schedule or when something happens."
              : "Recurring agent work in this workspace."
        }
        tabs={capabilitiesTabs}
        actions={
          canCreate || eventTriggers ? (
            <>
              {/* Only once the list has loaded and holds something: an empty
                  list's empty state holds the create action instead. */}
              {canCreate && viewState !== "loading" && !empty ? (
                <Button
                  type="button"
                  onClick={() =>
                    go.create(targetSessionId ? { sourceSessionId: targetSessionId } : undefined)
                  }
                  className="pointer-coarse:h-11"
                >
                  <PlusIcon aria-hidden="true" />
                  New automation
                </Button>
              ) : null}
              {!targetSessionId && (canCreate || eventTriggers) ? (
                <MoreMenu label="More automation actions" size="md">
                  {canCreate && canAsk && !empty ? (
                    <DropdownMenuItem onSelect={ask.open}>
                      <SparklesIcon />
                      Create with {productName}
                    </DropdownMenuItem>
                  ) : null}
                  {canCreate ? (
                    <DropdownMenuItem onSelect={go.templates}>
                      <LayoutTemplateIcon />
                      Templates
                    </DropdownMenuItem>
                  ) : null}
                  {eventTriggers ? (
                    <DropdownMenuItem onSelect={go.sources}>
                      <RadioTowerIcon />
                      Event sources
                    </DropdownMenuItem>
                  ) : null}
                </MoreMenu>
              ) : null}
            </>
          ) : undefined
        }
      />
      {targetSessionId ? (
        <Notice
          className="mt-6"
          actionLayout="responsive"
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => go.list()}
              className="pointer-coarse:h-11"
            >
              Show all automations
            </Button>
          }
        >
          Automations for{" "}
          <Link
            to="/workspaces/$workspaceId/sessions/$sessionId"
            params={{ workspaceId, sessionId: targetSessionId }}
            className="break-words underline underline-offset-2"
          >
            {filteredChat?.id === targetSessionId ? filteredChat.title : "the selected chat"}
          </Link>
          .
        </Notice>
      ) : null}
      <div className="mt-6 min-w-0">
        {viewState === "loading" ? (
          <RowList label="Automations" columns={columns} flush busy>
            <ListRowSkeleton count={4} />
          </RowList>
        ) : viewState === "error" ? (
          <ErrorMessage
            align="center"
            title="Couldn't load automations"
            details={loadError ? [{ label: "Error", value: loadError.message }] : undefined}
            action={<RetryButton onRetry={() => refresh()} />}
          >
            Check your connection, then try again. Your automations keep running either way.
          </ErrorMessage>
        ) : empty ? (
          <SchedulesEmpty
            canCreate={canCreate}
            filtered={Boolean(targetSessionId)}
            templates={scheduleTemplates(eventTriggers, simplified)}
            eventTriggers={eventTriggers}
            simplified={simplified}
            now={clock}
            onNew={() =>
              go.create(targetSessionId ? { sourceSessionId: targetSessionId } : undefined)
            }
            onAsk={canAsk ? ask.open : undefined}
            onTemplate={(template) => go.create({ template })}
          />
        ) : (
          <div
            ref={listRef}
            onPointerLeave={() => window.setTimeout(releaseOrder)}
            onBlur={() => window.setTimeout(releaseOrder)}
          >
            <RowList label="Automations" columns={columns} flush>
              {sorted.map((listed) => {
                const pending = switching[listed.id];
                const task = pending ? { ...listed, status: pending } : listed;
                const perms = schedulePermissions(task, access);
                const switchable = canSwitchSchedule(listed, access);
                const busy = actions.busyTaskId === task.id || pending !== undefined;
                const href = schedulePath(workspaceId, task.id);
                return (
                  <ListRow
                    key={task.id}
                    leading={<ScheduleTile task={task} />}
                    // Titles stay in fg; a paused automation says so in its switch and Next run.
                    title={task.name}
                    titleAddon={
                      task.visibility === "private" && !personal ? (
                        <MetaChip icon={<LockIcon />}>Only me</MetaChip>
                      ) : undefined
                    }
                    status={accessBadge({
                      task,
                      attention: list.attention[task.id] ?? null,
                      own: perms.own,
                      workspaceId,
                      sources,
                    })}
                    description={
                      // A phone shows one fact: the next run, or the events it
                      // waits for, or why it won't run.
                      narrow && !runsOnEventsOnly(task, clock) ? (
                        <>
                          {nextRunOf(task, clock) ? "Next run: " : null}
                          <NextRunValue task={task} now={clock} />
                        </>
                      ) : (
                        automationWhenWords(task, sources ?? [], clock)
                      )
                    }
                    cells={{
                      next: <NextRunValue task={task} now={clock} />,
                      last: <LastRunValue state={lastRunState(list.lastRuns, task.id)} />,
                      ...(shared && (!perms.own || runsAsWorkspace(task))
                        ? {
                            owner: (
                              <OwnerValue task={task} viewerSubjectId={access.viewerSubjectId} />
                            ),
                          }
                        : {}),
                    }}
                    control={
                      switchable ? (
                        <Switch
                          checked={
                            pending !== undefined ? pending === "active" : scheduleSwitchedOn(task)
                          }
                          pending={pending !== undefined}
                          disabled={actions.busyTaskId === task.id}
                          onCheckedChange={(on) => void switchSchedule(listed, on)}
                          aria-label={task.name}
                        />
                      ) : null
                    }
                    menu={
                      hasMenuItems(task, access) ? (
                        <ScheduleMenuItems
                          task={task}
                          access={access}
                          busy={busy}
                          pauseItem={!switchable}
                          onRunNow={() => void actions.runNow(task)}
                          onPause={() => void actions.pause(task)}
                          onResume={() => void actions.resume(task)}
                          onEdit={() => go.edit(task.id)}
                          onDuplicate={() => go.create({ from: task.id })}
                          onDelete={() => actions.requestDelete(task)}
                        />
                      ) : undefined
                    }
                    menuLabel={`More actions for ${task.name}`}
                    href={href}
                    linkProps={{ onClick: inAppClick(() => go.detail(task.id)) }}
                  />
                );
              })}
              {list.hidden.map((automation) => (
                <HiddenChatAutomationRow
                  key={automation.id}
                  automation={automation}
                  now={clock}
                  narrow={narrow}
                  {...(access.canManage
                    ? {
                        onPause: () => void hiddenActions.pause(automation),
                        onDelete: () => hiddenActions.requestDelete(automation),
                      }
                    : {})}
                />
              ))}
            </RowList>
          </div>
        )}
      </div>
      {isAdmin && !targetSessionId ? (
        <PrivateScheduleSummaries workspaceId={workspaceId} now={clock} />
      ) : null}
      {actions.dialogs}
      {hiddenActions.dialog}
      {ask.dialog}
    </>
  );
}

/**
 * `fresh` in the order of `held` while both list the same schedules, so a
 * switched row stays where it is; otherwise `fresh` as sorted.
 */
export function holdOrder(fresh: ScheduledTask[], held: readonly string[] | null): ScheduledTask[] {
  if (!held || held.length !== fresh.length) return fresh;
  const byId = new Map(fresh.map((task) => [task.id, task]));
  const ordered = held.map((id) => byId.get(id));
  return ordered.every((task) => task !== undefined) ? (ordered as ScheduledTask[]) : fresh;
}

function sameIds(held: readonly string[], tasks: readonly ScheduledTask[]): boolean {
  const ids = new Set(held);
  return held.length === tasks.length && tasks.every((task) => ids.has(task.id));
}

/**
 * One quiet badge per row; the schedule's own page says what happened and
 * offers the refresh. A trigger that can't receive events and drift are shown
 * only to the owner, who can act on them.
 */
function accessBadge({
  task,
  attention,
  own,
  workspaceId,
  sources,
}: {
  task: ScheduledTask;
  attention: ScheduledTaskAccessAttention | null;
  own: boolean;
  workspaceId: string;
  sources: readonly EventSource[] | undefined;
}): ReactNode {
  const attentionText = scheduledTaskAttentionText(attention);
  if (attentionText) {
    return (
      <StatusBadge variant="dot" status="needs_you" reason={attentionText}>
        Needs attention
      </StatusBadge>
    );
  }
  if (!own) return undefined;
  const held = listensForEvents(task)
    ? task.events?.triggers.find((trigger) => trigger.status === "blocked")
    : undefined;
  if (held) {
    const heldSource = sources?.find((source) => source.id === held.sourceId);
    return (
      <StatusBadge
        variant="dot"
        status="needs_you"
        reason={
          eventStatusReasonText(
            t,
            {
              text: held.statusReason,
              code: held.statusReasonCode,
              detail: held.statusReasonDetail,
            },
            heldSource ? eventSourceReasonName(t, heldSource) : undefined,
          ) ?? "One of its event sources can't deliver events."
        }
      >
        Needs attention
      </StatusBadge>
    );
  }
  const drift = visibleScheduledTaskPolicyDrift(
    task.policyDrift,
    scheduledTaskDriftDismissal(workspaceId, task),
    task.executionDigest,
  );
  const lines = scheduledTaskPolicyDriftLines(drift);
  if (lines.length === 0) return undefined;
  return (
    <StatusBadge variant="dot" tone="attention" reason={lines.join(" ")}>
      Access out of date
    </StatusBadge>
  );
}

function SchedulesEmpty({
  canCreate,
  filtered,
  templates,
  eventTriggers,
  simplified,
  now,
  onNew,
  onAsk,
  onTemplate,
}: {
  canCreate: boolean;
  filtered: boolean;
  /** The templates this deployment can create. */
  templates: readonly AutomationTemplate[];
  eventTriggers: boolean;
  /** The simplified interface: its examples come from its own templates. */
  simplified: boolean;
  now: Date;
  onNew: () => void;
  /** "Create with Opengeni" (or Geni); absent without the permissions to start it. */
  onAsk?: () => void;
  onTemplate: (templateId: string) => void;
}) {
  if (filtered) {
    return (
      <EmptyState
        variant="inline"
        title="No automations for this chat"
        description={
          eventTriggers
            ? "Continue the conversation later, on a schedule or when something happens."
            : "Schedule a message to continue the conversation later."
        }
        action={
          canCreate ? (
            <Button type="button" onClick={onNew}>
              New automation
            </Button>
          ) : undefined
        }
      />
    );
  }
  return (
    <EmptyState
      variant="page"
      icon={<ZapIcon />}
      title="No automations yet"
      description={
        canCreate
          ? simplified
            ? "Have the agent do something on a rhythm, like a brief of your day each morning or an update for each client every Monday."
            : eventTriggers
              ? "Have the agent work on a rhythm, like a morning brief, or when something happens, like a new pull request."
              : "Have the agent do something on a rhythm, like a morning brief or a weekly dependency PR."
          : "Automations run agent work on their own. Ask a workspace admin for access to create one."
      }
      action={
        canCreate ? (
          <>
            {onAsk ? <CreateWithOpenGeniButton onClick={onAsk} /> : null}
            <Button type="button" onClick={onNew} className="pointer-coarse:h-11">
              <PlusIcon aria-hidden="true" />
              New automation
            </Button>
          </>
        ) : undefined
      }
      className="pt-12"
      templates={
        canCreate ? (
          <EmptyStateTemplates>
            {templates.map((template) => (
              <EmptyStateTemplate
                key={template.id}
                icon={templateIcon(template)}
                title={template.name}
                description={template.description}
                meta={templateCadenceLabel(template, now)}
                onSelect={() => onTemplate(template.id)}
              />
            ))}
          </EmptyStateTemplates>
        ) : undefined
      }
    />
  );
}
