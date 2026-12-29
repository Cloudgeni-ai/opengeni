/**
 * One automation's own page: back to Automations, the header with its
 * actions, then Overview (on/off, the events it listens for, instructions,
 * setup) and Runs. Never a side sheet.
 */
import { Link } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BookmarkPlusIcon,
  CalendarClockIcon,
  CopyIcon,
  LinkIcon,
  LockIcon,
  PencilIcon,
  PlayIcon,
  ServerIcon,
  SparklesIcon,
  TextCursorInputIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { toast } from "sonner";
import { t } from "@opengeni/react/app/lib/console-text";
import { AutomationTemplateDialog, automationTemplateFromTask } from "@opengeni/react/automations";
import { modelDisplayName } from "@opengeni/react";

import { Button } from "@opengeni/react/ui/button";
import {
  DetailAside,
  DetailAsideItem,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "@opengeni/react/ui/detail-page";
import { DetailFact, DetailFacts, DetailSection } from "@opengeni/react/ui/detail-sheet";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { InlineHelp } from "@opengeni/react/ui/inline-help";
import {
  LineTabs,
  LineTabsContent,
  LineTabsList,
  LineTabsTrigger,
} from "@opengeni/react/ui/line-tabs";
import { ListRow, ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { Notice } from "@opengeni/react/ui/notice";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { SettingRow } from "@opengeni/react/ui/setting-row";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import { Switch } from "@opengeni/react/ui/switch";
import { modelPayerHint } from "@opengeni/react/app/lib/model-payer";
import { useAppContext } from "@opengeni/react/app/app-context";
import { hasWorkspacePermission } from "@opengeni/react/app/lib/permissions";
import { useAgent } from "@opengeni/react/app/lib/agents";
import { formatElapsedSeconds } from "@opengeni/react/app/lib/format";
import {
  markScheduledTaskAttentionSeen,
  notifyScheduledTaskAttentionUpdated,
} from "@/components/rail/use-scheduled-task-attention";
import {
  carryScheduledTaskDriftDismissal,
  dismissScheduledTaskDrift,
  scheduledTaskDriftDismissal,
} from "@/lib/scheduled-task-drift-dismissals";
import {
  scheduledTaskAccessFailuresText,
  scheduledTaskDescription,
  scheduledTaskRunSessionAccess,
  scheduledTaskRunTriggerIsRedundant,
  scheduledTaskRunTriggerLabel,
  scheduledTaskStateLabel,
  visibleScheduledTaskPolicyDrift,
} from "@/lib/scheduled-tasks";
import { sessionDisplayTitle } from "@opengeni/react/app/lib/session-rename";
import { useWorkspaceMachines } from "@opengeni/react/app/lib/use-workspace-machines";
import { useWorkspaceModelCatalog } from "@opengeni/react/app/lib/use-workspace-model-catalog";
import { useWorkspaceRigs } from "@opengeni/react/app/lib/use-workspace-rigs";
import { cn } from "@opengeni/react/app/lib/utils";
import type {
  ScheduledTask,
  ScheduledTaskAccessAttention,
  ScheduledTaskRun,
  Session,
} from "@opengeni/react/app/types";

import {
  NAME_MAX_LENGTH,
  automationWhenSentence,
  automationWhenWords,
  hasEventTriggers,
  isFinishedOnce,
  nextRunOf,
  ownerName,
  runsAsWorkspace,
  scheduleSetUpBy,
  runEventsLabel,
  runTimeLabel,
  scheduleErrorReference,
  scheduleErrorText,
  scheduleInheritsChatSettings,
} from "./schedule-model";
import {
  NextRunValue,
  OwnerValue,
  RunStatusBadge,
  ScheduleTile,
  eventSourcePath,
  inAppClick,
  schedulePath,
  schedulePermissions,
  scheduleSwitchedOn,
  useScheduleAccess,
  useScheduleNavigation,
  type ScheduleAccess,
} from "./schedule-parts";
import { useEventSourceLogo, useEventSources, useEventTriggersEnabled } from "./use-event-sources";
import { EventTriggerSummary } from "@opengeni/react/automations";
import type { EventSource } from "@opengeni/sdk";
import { scheduledRunErrorText, scheduledRunSkippedForPausedChat } from "@/lib/scheduled-run-error";
import { ScheduleBlockerNotice, SchedulePausedChatNotice } from "./schedule-blocker-notice";
import { ScheduledTaskAccessNotices } from "./schedule-access-notices";
import { ScheduleAccounts, scheduleAccountsDescription } from "./schedule-accounts";
import { useScheduleActions } from "./use-schedule-actions";
import { MoreMenu } from "@opengeni/react/ui/page-actions";

const POLL_MS = 30_000;

type Load =
  | { status: "loading" }
  | { status: "error"; error: Error; missing: boolean }
  | { status: "ready"; task: ScheduledTask };

type Runs =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; runs: ScheduledTaskRun[] };

function isMissing(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === 404 || /\b404\b/.test(error instanceof Error ? error.message : "");
}

export function ScheduleDetailPage({
  workspaceId,
  scheduleId,
}: {
  workspaceId: string;
  scheduleId: string;
}) {
  const { client, accessContext } = useAppContext();
  const access = useScheduleAccess(workspaceId);
  const go = useScheduleNavigation(workspaceId);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [runs, setRuns] = useState<Runs>({ status: "loading" });
  const [clock, setClock] = useState(() => new Date());
  const [tab, setTab] = useState("overview");
  const [renaming, setRenaming] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const eventTriggers = useEventTriggersEnabled();
  // Source names and states for the When section; read only when it has triggers.
  const listens = load.status === "ready" && hasEventTriggers(load.task);
  const eventSources = useEventSources(workspaceId, eventTriggers && listens);
  // Owner-only: this automation's latest run could not use a connector, or a
  // chosen account is gone. Advisory; a failed read keeps the last answer.
  const [attention, setAttention] = useState<ScheduledTaskAccessAttention | null>(null);
  const [refreshingAccess, setRefreshingAccess] = useState(false);
  // Bumped when the owner hides drift in this browser, so the page re-reads it.
  const [, setDriftDismissals] = useState(0);
  const titleRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(
    async (background = false) => {
      try {
        const [task, attentionItems] = await Promise.all([
          client.getScheduledTask(workspaceId, scheduleId),
          client.listScheduledTaskAccessAttention(workspaceId).catch(() => null),
        ]);
        setLoad({ status: "ready", task });
        if (Array.isArray(attentionItems)) {
          const mine = attentionItems.find((item) => item.taskId === task.id) ?? null;
          setAttention(mine);
          // Showing the notice here is the owner seeing it: clear the nav dot.
          if (mine) markScheduledTaskAttentionSeen(workspaceId, [mine]);
        }
      } catch (error) {
        if (!background) {
          setLoad({
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
            missing: isMissing(error),
          });
        }
        return;
      }
      try {
        const next = await client.listScheduledTaskRuns(workspaceId, scheduleId);
        setRuns({ status: "ready", runs: next });
      } catch {
        if (!background) setRuns({ status: "error" });
      }
      setClock(new Date());
    },
    [client, scheduleId, workspaceId],
  );

  useEffect(() => {
    setLoad({ status: "loading" });
    setRuns({ status: "loading" });
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const reconcile = () => {
      if (document.visibilityState === "visible") void refresh(true);
    };
    const interval = window.setInterval(reconcile, POLL_MS);
    window.addEventListener("focus", reconcile);
    document.addEventListener("visibilitychange", reconcile);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", reconcile);
      document.removeEventListener("visibilitychange", reconcile);
    };
  }, [refresh]);

  // The page opens in place, so focus moves to its title for screen readers.
  const ready = load.status === "ready";
  useEffect(() => {
    if (!ready) return;
    titleRef.current?.querySelector<HTMLElement>("h1, h2")?.focus?.();
  }, [ready]);

  const actions = useScheduleActions({
    workspaceId,
    onChanged: () => refresh(true),
    onDeleted: () => go.list(),
  });

  if (load.status === "loading") {
    return (
      <DetailPage back={{ label: "Automations", onClick: go.list }}>
        <div className="flex items-start gap-4 border-b border-border pb-4" aria-busy="true">
          <Skeleton className="size-10 rounded-[10px]" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-64" />
            <Skeleton className="h-4 w-80" />
          </div>
        </div>
        <span className="sr-only" role="status">
          Loading automation
        </span>
      </DetailPage>
    );
  }

  if (load.status === "error") {
    return (
      <DetailPage back={{ label: "Automations", onClick: go.list }}>
        {load.missing ? (
          <EmptyState
            variant="page"
            icon={<CalendarClockIcon />}
            title="This automation doesn't exist"
            description="It may have been deleted. Your other automations are on the list."
            action={
              <Button type="button" variant="outline" onClick={go.list}>
                Back to Automations
              </Button>
            }
            className="pt-12"
          />
        ) : (
          <ErrorMessage
            align="center"
            title="Couldn't load this automation"
            reference={scheduleErrorReference(load.error)}
            details={[{ label: "Error", value: scheduleErrorText(load.error) }]}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setLoad({ status: "loading" });
                  void refresh();
                }}
              >
                Try again
              </Button>
            }
          >
            Check your connection, then try again.
          </ErrorMessage>
        )}
      </DetailPage>
    );
  }

  const task = load.task;
  const perms = schedulePermissions(task, access);
  const busy = actions.busyTaskId === task.id || refreshingAccess;

  // One click re-freezes this schedule with the signed-in person's current
  // access. The server recomputes the refresh and refuses a changed schedule.
  // Defaults the owner hid stay off: the refresh leaves them out, and the
  // choice moves to the refreshed task head.
  const refreshAccess = async () => {
    setRefreshingAccess(true);
    try {
      const dismissal = scheduledTaskDriftDismissal(workspaceId, task);
      const drift = task.policyDrift;
      const connectors = drift?.missingConnectors
        .map((item) => item.id)
        .filter((id) => dismissal?.connectors.includes(id));
      const openGeniTools = drift?.missingOpenGeniTools.filter((tool) =>
        dismissal?.openGeniTools.includes(tool),
      );
      const refreshed = await client.refreshScheduledTaskAccess(workspaceId, task.id, {
        executionDigest: task.executionDigest,
        ...(connectors?.length || openGeniTools?.length
          ? {
              leaveOut: {
                ...(connectors?.length ? { connectors } : {}),
                ...(openGeniTools?.length ? { openGeniTools } : {}),
              },
            }
          : {}),
      });
      carryScheduledTaskDriftDismissal(workspaceId, task.id, dismissal, refreshed.executionDigest);
      toast.success("Access refreshed", {
        description: "New runs of this automation use it. Run it now to check.",
      });
      await refresh(true);
      notifyScheduledTaskAttentionUpdated();
    } catch (error) {
      toast.error("Couldn't refresh this automation's access", {
        description: scheduleErrorText(error),
      });
    } finally {
      setRefreshingAccess(false);
    }
  };

  // A display choice in this browser only: the defaults stay reported by the
  // server and nothing about the schedule changes.
  const dismissDrift = () => {
    if (!task.policyDrift) return;
    if (dismissScheduledTaskDrift(workspaceId, task, task.policyDrift)) {
      setDriftDismissals((value) => value + 1);
    } else {
      toast.error("Couldn't hide this in this browser");
    }
  };

  const accessNotices = (
    <ScheduledTaskAccessNotices
      className="mb-4"
      policyDrift={visibleScheduledTaskPolicyDrift(
        task.policyDrift,
        scheduledTaskDriftDismissal(workspaceId, task),
        task.executionDigest,
      )}
      attention={attention?.taskId === task.id ? attention : null}
      pinnedAccountsRequired={task.agentConfig.pinnedAccountsRequired === true}
      ownsTask={perms.own}
      busy={busy}
      onRefreshAccess={() => void refreshAccess()}
      onDismissDrift={dismissDrift}
    />
  );
  const runCount = runs.status === "ready" ? runs.runs.length : undefined;
  const latest = runs.status === "ready" ? runs.runs[0] : undefined;

  // Unpinning sends the remaining pins only; the server refuses a schedule
  // that changed since this page read it.
  const unpinConnector = async (connectorId: string) => {
    setRefreshingAccess(true);
    try {
      await client.updateScheduledTask(workspaceId, task.id, {
        pinnedAccounts: (task.agentConfig.pinnedAccounts ?? []).filter(
          (pin) => pin.serverId !== connectorId,
        ),
        expectedExecutionDigest: task.executionDigest,
      });
      toast.success("Uses your current accounts", {
        description: "The next run uses the accounts you have connected then.",
      });
      await refresh(true);
      notifyScheduledTaskAttentionUpdated();
    } catch (error) {
      toast.error("Couldn't change this automation's accounts", {
        description: scheduleErrorText(error),
      });
    } finally {
      setRefreshingAccess(false);
    }
  };
  const accountPlan = task.accountPlan;
  const accounts =
    accountPlan && accountPlan.connectors.length > 0 ? (
      <DetailSection title="Accounts" description={scheduleAccountsDescription(task, accountPlan)}>
        <ScheduleAccounts
          plan={accountPlan}
          skipsRuns={task.agentConfig.pinnedAccountsRequired === true}
          canEdit={perms.canEdit}
          busy={busy}
          onUseCurrentAccounts={(connectorId) => void unpinConnector(connectorId)}
          onReconnect={() => go.connections()}
          canReconnectShared={hasWorkspacePermission(
            accessContext,
            workspaceId,
            "connections:write",
          )}
        />
      </DetailSection>
    ) : null;

  const copyLink = () => {
    const url = new URL(schedulePath(workspaceId, task.id), window.location.origin).toString();
    void navigator.clipboard
      ?.writeText(url)
      .then(() => toast("Link copied", { description: "People in this workspace can open it." }))
      .catch(() => toast.error("Couldn't copy the link"));
  };

  return (
    <DetailPage back={{ label: "Automations", onClick: go.list }}>
      <LineTabs value={tab} onValueChange={setTab}>
        <div ref={titleRef}>
          <DetailPageHeader
            leading={<ScheduleTile task={task} />}
            title={task.name}
            chips={<StatusChip task={task} latest={latest} />}
            meta={[
              automationWhenWords(task, eventSources.sources ?? [], clock),
              ...(runsAsWorkspace(task)
                ? scheduleSetUpBy(task)
                  ? [`by ${scheduleSetUpBy(task)}`]
                  : []
                : [perms.own ? "by you" : `by ${ownerName(task)}`]),
            ]}
            actions={
              <>
                {perms.canEdit ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => go.edit(task.id)}
                    className="rounded-[10px] pointer-coarse:h-11"
                  >
                    <PencilIcon aria-hidden="true" />
                    Edit
                  </Button>
                ) : null}
                {task.status === "paused" && perms.canToggle ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void actions.resume(task)}
                    disabled={busy}
                    className="rounded-[10px] pointer-coarse:h-11"
                  >
                    <PlayIcon aria-hidden="true" />
                    Resume
                  </Button>
                ) : perms.canRun ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void actions.runNow(task)}
                    disabled={busy || !scheduledTaskStateLabel(task).active}
                    className="rounded-[10px] pointer-coarse:h-11"
                  >
                    <PlayIcon aria-hidden="true" />
                    Run now
                  </Button>
                ) : null}
                {!perms.canEdit && !perms.canRun && perms.canDuplicate ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => go.create({ from: task.id })}
                    className="rounded-[10px] pointer-coarse:h-11"
                  >
                    <CopyIcon aria-hidden="true" />
                    Duplicate
                  </Button>
                ) : null}
                <MoreMenu label={`More actions for ${task.name}`}>
                  {perms.canEdit ? (
                    <DropdownMenuItem onSelect={() => setRenaming(true)}>
                      <TextCursorInputIcon />
                      Rename
                    </DropdownMenuItem>
                  ) : null}
                  {perms.canDuplicate && (perms.canEdit || perms.canRun) ? (
                    <DropdownMenuItem onSelect={() => go.create({ from: task.id })}>
                      <CopyIcon />
                      Duplicate
                    </DropdownMenuItem>
                  ) : null}
                  {perms.canDuplicate ? (
                    <DropdownMenuItem
                      // A trigger's kind of source comes from its source.
                      disabled={listens && eventSources.sources === undefined}
                      onSelect={() => setSavingTemplate(true)}
                    >
                      <BookmarkPlusIcon />
                      Save as template
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuItem onSelect={copyLink}>
                    <LinkIcon />
                    Copy link
                  </DropdownMenuItem>
                  {perms.canPauseOrDelete ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        disabled={busy}
                        onSelect={() => actions.requestDelete(task)}
                      >
                        <Trash2Icon />
                        Delete
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </MoreMenu>
              </>
            }
            tabs={
              <LineTabsList aria-label={`${task.name} sections`}>
                <LineTabsTrigger value="overview">Overview</LineTabsTrigger>
                <LineTabsTrigger value="runs" count={runCount}>
                  Runs
                </LineTabsTrigger>
              </LineTabsList>
            }
          />
        </div>
        <LineTabsContent value="overview">
          <DetailPageBody
            aside={
              <ScheduleAside task={task} access={access} now={clock} workspaceId={workspaceId} />
            }
          >
            <Overview
              task={task}
              access={access}
              latest={latest}
              busy={busy}
              now={clock}
              workspaceId={workspaceId}
              accessNotices={accessNotices}
              accounts={accounts}
              eventSources={eventSources.sources}
              onEdit={() => go.edit(task.id)}
              onOpenSource={go.source}
              onActiveChange={(active) =>
                void (active ? actions.resume(task) : actions.pause(task))
              }
              onOpenSession={go.session}
            />
          </DetailPageBody>
        </LineTabsContent>
        <LineTabsContent value="runs">
          <DetailPageBody>
            <DetailSection className="pt-4">
              <RunsList
                task={task}
                runs={runs}
                access={access}
                now={clock}
                onRetry={() => {
                  setRuns({ status: "loading" });
                  void refresh();
                }}
                onOpenSession={go.session}
              />
            </DetailSection>
          </DetailPageBody>
        </LineTabsContent>
      </LineTabs>
      {actions.dialogs}
      <RenameDialog
        open={renaming}
        task={task}
        workspaceId={workspaceId}
        onOpenChange={setRenaming}
        onRenamed={() => void refresh(true)}
      />
      <AutomationTemplateDialog
        open={savingTemplate}
        onOpenChange={setSavingTemplate}
        mode="save"
        initial={{ name: task.name, description: "" }}
        onSubmit={async (values) => {
          const saved = await client.createAutomationTemplate(
            workspaceId,
            automationTemplateFromTask(t, task, eventSources.sources ?? [], {
              ...values,
              now: new Date(),
            }),
          );
          toast.success("Saved as a template", {
            description: saved.name,
            action: { label: "Templates", onClick: go.templates },
          });
        }}
      />
    </DetailPage>
  );
}

/* ----------------------------------------------------------------------------
   Header chip.
   -------------------------------------------------------------------------- */

/**
 * Only a state worth noticing: running, paused, finished or a failed last run.
 * A healthy automation has no chip.
 */
function StatusChip({ task, latest }: { task: ScheduledTask; latest?: ScheduledTaskRun }) {
  const state = scheduledTaskStateLabel(task);
  if (latest?.status === "dispatched") return <StatusBadge status="running" />;
  if (!state.active) {
    return <StatusBadge status="paused">{state.label}</StatusBadge>;
  }
  if (isFinishedOnce(task)) return <StatusBadge status="off">Finished</StatusBadge>;
  if (latest?.status === "failed") {
    return <StatusBadge status="failed">Last run failed</StatusBadge>;
  }
  if (scheduledRunSkippedForPausedChat(latest)) {
    return <StatusBadge status="paused">Last run: chat paused</StatusBadge>;
  }
  return null;
}

/* ----------------------------------------------------------------------------
   Overview.
   -------------------------------------------------------------------------- */

function Overview({
  task,
  access,
  latest,
  busy,
  now,
  workspaceId,
  accessNotices,
  accounts,
  eventSources,
  onEdit,
  onOpenSource,
  onActiveChange,
  onOpenSession,
}: {
  task: ScheduledTask;
  access: ScheduleAccess;
  latest?: ScheduledTaskRun;
  busy: boolean;
  now: Date;
  workspaceId: string;
  /** Frozen-access drift and connector failures, for the owner to act on. */
  accessNotices: ReactNode;
  /** Which account each connector would use now; only the owner receives it. */
  accounts: ReactNode;
  /** The event sources the viewer can see, for the When section. */
  eventSources: EventSource[] | undefined;
  onEdit: () => void;
  onOpenSource: (sourceId: string) => void;
  onActiveChange: (active: boolean) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const perms = schedulePermissions(task, access);
  const state = scheduledTaskStateLabel(task);
  const next = nextRunOf(task, now);
  const sentence = automationWhenSentence(task, now);
  const listens = hasEventTriggers(task);
  const finished = isFinishedOnce(task);
  const sourceLogo = useEventSourceLogo();
  const status =
    task.status === "paused"
      ? task.blocker?.state === "paused"
        ? "Paused itself, so it won't run until you turn it back on."
        : "Paused, so it won't run until you turn it back on."
      : !state.active
        ? `${state.label}, so it won't run.`
        : finished
          ? "It ran once and stopped listening. Turn it on to wait for the next matching event."
          : next
            ? `Next run ${runTimeLabel(next, now)}.`
            : listens || task.schedule.type === "manual"
              ? null
              : "It has no runs left.";
  const throttled = state.active && !finished ? task.events?.throttledSince : null;
  const owner = ownerName(task);
  const firstName = owner.split(" ")[0] ?? owner;
  const description = scheduledTaskDescription(task);
  return (
    <>
      {/* Nothing to say here (a paused one of yours): no empty band above Message. */}
      <DetailSection className="pt-6 [&:has(>div:empty)]:hidden">
        {accessNotices}
        {task.blocker ? (
          <ScheduleBlockerNotice
            blocker={task.blocker}
            onOpenChat={
              latest?.sessionId && access.canReadSessionIds
                ? () => onOpenSession(latest.sessionId!)
                : undefined
            }
          />
        ) : scheduledRunSkippedForPausedChat(latest) ? (
          <SchedulePausedChatNotice
            onOpenChat={
              latest?.sessionId && access.canReadSessionIds
                ? () => onOpenSession(latest.sessionId!)
                : undefined
            }
          />
        ) : null}
        {latest?.status === "failed" && !task.blocker ? (
          <Notice tone="failed" title="The last run failed" className="mb-4">
            {latest.error?.trim() || "Open the run's chat to see what went wrong."}
          </Notice>
        ) : null}
        {throttled ? (
          <Notice
            tone="waiting"
            title="Holding events back"
            className="mb-4"
            actionLayout="responsive"
            action={
              perms.canEdit ? (
                <Button type="button" variant="outline" size="sm" onClick={onEdit}>
                  Change the limit
                </Button>
              ) : undefined
            }
          >
            More events arrived than its {task.events?.maxRunsPerHour} event runs an hour allow. The
            rest wait and arrive together in its next run.
          </Notice>
        ) : null}
        {/* While paused, the header's chip and Resume already say it and fix it. */}
        {task.status === "paused" && perms.canToggle ? null : (
          <SettingRow
            label="Active"
            description={
              <>
                <span className="block">{sentence}</span>
                {status ? <span className="block">{status}</span> : null}
              </>
            }
            control={
              <Switch
                aria-label={`${task.name} is active`}
                checked={scheduleSwitchedOn(task)}
                onCheckedChange={onActiveChange}
                pending={busy}
                disabled={!perms.canToggle}
                disabledReason={
                  perms.own
                    ? "You need permission to manage automations in this workspace."
                    : `Only ${owner} can pause or resume it.`
                }
              />
            }
          />
        )}
        {!perms.own ? (
          <InlineHelp icon className="mt-3">
            {perms.canToggle
              ? `It runs with ${firstName}'s connected accounts, so only ${firstName} can change, run or delete it. Duplicate it to make your own.`
              : `It runs with ${firstName}'s connected accounts, so only ${firstName} can change, run, pause or delete it. Duplicate it to make your own.`}
          </InlineHelp>
        ) : null}
      </DetailSection>
      {listens ? (
        <DetailSection
          title="When"
          description={
            task.events?.once
              ? "The first matching event runs it once."
              : `Each matching event runs it, up to ${task.events?.maxRunsPerHour} runs an hour.`
          }
        >
          <EventTriggerSummary
            triggers={task.events?.triggers ?? []}
            sources={eventSources}
            sourceLogo={sourceLogo}
            sourceHref={(sourceId) => eventSourcePath(workspaceId, sourceId)}
            onOpenSource={(sourceId, event) => inAppClick(() => onOpenSource(sourceId))(event)}
          />
        </DetailSection>
      ) : null}
      <DetailSection title="Message">
        <Instructions text={task.agentConfig.prompt} />
      </DetailSection>
      <DetailSection title="Setup">
        <Setup
          task={task}
          access={access}
          workspaceId={workspaceId}
          description={description}
          onOpenSession={onOpenSession}
        />
      </DetailSection>
      {accounts}
    </>
  );
}

function Instructions({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  const id = useId();
  // Offer "Show more" only when the clamp actually hides text.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || expanded) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <div className="min-w-0">
      <p
        ref={ref}
        id={id}
        className={cn(
          "m-0 text-sm leading-5 break-words whitespace-pre-wrap text-fg",
          !expanded && "line-clamp-4",
        )}
      >
        {text}
      </p>
      {overflows || expanded ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
          className="mt-1.5 inline-flex rounded-[6px] text-xs leading-4.5 font-medium og-link pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

const EACH_RUN: Record<ScheduledTask["runMode"], string> = {
  new_session_per_run: "Starts a new chat",
  reusable_session: "Continues one ongoing chat",
  existing_session: "Continues an existing chat",
};

const IF_STILL_RUNNING: Record<ScheduledTask["overlapPolicy"], string> = {
  allow_concurrent: "Queue the next run",
  buffer_one: "Queue the next run",
  steer: "Steer the current run",
  skip: "Skip the next run",
};

function repositoryLabel(uri: string): string {
  const clean = uri.replace(/\.git$/, "").replace(/\/+$/, "");
  const match = /[:/]([^/:]+\/[^/]+)$/.exec(clean);
  return match?.[1] ?? clean;
}

function Setup({
  task,
  access,
  workspaceId,
  description,
  onOpenSession,
}: {
  task: ScheduledTask;
  access: ScheduleAccess;
  workspaceId: string;
  description: string;
  onOpenSession: (sessionId: string) => void;
}) {
  const { client, toolMcpServers } = useAppContext();
  const rigs = useWorkspaceRigs({ enabled: Boolean(task.rigId) });
  const [chat, setChat] = useState<Session | null>(null);
  const inheritsChatSettings = scheduleInheritsChatSettings(task);
  const targetId =
    task.runMode === "existing_session"
      ? task.targetSessionId
      : task.runMode === "reusable_session"
        ? task.reusableSessionId
        : null;
  useEffect(() => {
    setChat(null);
    if (!targetId || !access.canTargetSessions) return;
    let live = true;
    void client
      .getSession(workspaceId, targetId)
      .then((session) => {
        if (live) setChat(session);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [access.canTargetSessions, client, targetId, workspaceId]);

  const rigName = task.rigId ? rigs.rigs.find((rig) => rig.id === task.rigId)?.name : undefined;
  const repositories = task.agentConfig.resources.filter(
    (resource): resource is Extract<typeof resource, { kind: "repository" }> =>
      resource.kind === "repository",
  );
  const tools = task.agentConfig.tools
    .filter((tool) => tool.kind === "mcp")
    .map((tool) =>
      tool.id === "opengeni"
        ? "Workspace tools"
        : (toolMcpServers.find((server) => server.id === tool.id)?.name ?? tool.id),
    );
  return (
    <DetailFacts>
      <DetailFact label="Each run">{EACH_RUN[task.runMode]}</DetailFact>
      {inheritsChatSettings && targetId ? (
        <DetailFact label="Chat">
          {chat || access.canReadSessionIds ? (
            <button
              type="button"
              onClick={() => onOpenSession(targetId)}
              className="rounded-[6px] text-left font-medium og-link"
            >
              {chat ? sessionDisplayTitle(chat) : "Open the chat"}
            </button>
          ) : (
            <span className="text-fg-muted">A chat you can't open</span>
          )}
        </DetailFact>
      ) : null}
      {task.runMode !== "new_session_per_run" ? (
        <DetailFact label="If still running">
          {task.steersAnyTurn ? "Interrupt the chat" : IF_STILL_RUNNING[task.overlapPolicy]}
        </DetailFact>
      ) : null}
      {repositories.length > 0 ? (
        <DetailFact label={repositories.length === 1 ? "Repository" : "Repositories"}>
          <span className="flex min-w-0 flex-col">
            {repositories.map((repository) => (
              <span key={`${repository.uri}@${repository.ref}`} className="truncate">
                {repositoryLabel(repository.uri)}
                <span className="text-fg-muted"> · {repository.ref}</span>
              </span>
            ))}
          </span>
        </DetailFact>
      ) : null}
      {!inheritsChatSettings && task.rigId ? (
        <DetailFact label="Environment">
          <Link
            to="/workspaces/$workspaceId/rigs/$rigId"
            params={{ workspaceId, rigId: task.rigId }}
            className="rounded-[6px] font-medium og-link"
          >
            {rigName ?? (rigs.loading ? "Loading…" : "Attached sandbox environment")}
          </Link>
        </DetailFact>
      ) : null}
      {!inheritsChatSettings && tools.length > 0 ? (
        <DetailFact label="Tools">{tools.join(", ")}</DetailFact>
      ) : null}
      {description ? <DetailFact label="Description">{description}</DetailFact> : null}
    </DetailFacts>
  );
}

/* ----------------------------------------------------------------------------
   Aside.
   -------------------------------------------------------------------------- */

function ScheduleAside({
  task,
  access,
  now,
  workspaceId,
}: {
  task: ScheduledTask;
  access: ScheduleAccess;
  now: Date;
  workspaceId: string;
}) {
  const catalog = useWorkspaceModelCatalog(workspaceId);
  const machineId = task.agentConfig.machineTarget?.targetSandboxId;
  const fleet = useWorkspaceMachines({ enabled: Boolean(machineId) });
  // An automation that names no model runs on its agent's own model when the
  // agent has one this workspace can run, then on the workspace default.
  const followsDefault = !scheduleInheritsChatSettings(task) && !task.agentConfig.model;
  const ownAgent = useAgent(
    workspaceId,
    followsDefault ? (task.agentConfig.agentId ?? null) : null,
  ).agent;
  const agentModel = ownAgent?.model ?? null;
  const model = useMemo(() => {
    if (scheduleInheritsChatSettings(task)) return null;
    const chosen = task.agentConfig.model;
    const named = (id: string | undefined) => {
      const row = id ? catalog.rows.find((candidate) => candidate.id === id) : undefined;
      return row ? `${row.label} · ${modelPayerHint(row)}` : id ? modelDisplayName(id) : undefined;
    };
    if (chosen) return named(chosen) ?? chosen;
    if (agentModel && catalog.rows.some((row) => row.id === agentModel && row.selectable)) {
      return `Agent's model - ${named(agentModel)}`;
    }
    const name = named(catalog.defaultSelection?.model);
    return name ? `Workspace default - ${name}` : "Workspace default";
  }, [agentModel, catalog.defaultSelection?.model, catalog.rows, task]);
  const machine = machineId
    ? fleet.machines.find((candidate) => candidate.sandboxId === machineId)
    : undefined;
  const where = scheduleInheritsChatSettings(task)
    ? "Where the chat runs"
    : task.agentConfig.executionTarget === "workspace_default"
      ? "Workspace default"
      : machineId
        ? `${machine?.name ?? "Connected machine"}${
            task.agentConfig.machineTarget?.workingDir
              ? ` · ${task.agentConfig.machineTarget.workingDir}`
              : ""
          }`
        : task.runMode === "existing_session"
          ? "Where the chat runs"
          : "Managed sandbox";
  return (
    <DetailAside label={`About ${task.name}`}>
      <DetailAsideItem label="Runs as">
        <OwnerValue task={task} viewerSubjectId={access.viewerSubjectId} size="md" />
      </DetailAsideItem>
      {/* A paused one's chip says Paused, so no Next run. */}
      {task.status === "paused" ? null : (
        <DetailAsideItem
          label="Next run"
          icon={
            hasEventTriggers(task) && !nextRunOf(task, now) ? <ZapIcon /> : <CalendarClockIcon />
          }
        >
          <NextRunValue task={task} now={now} />
        </DetailAsideItem>
      )}
      {model ? (
        <DetailAsideItem label="Model" icon={<SparklesIcon />}>
          {catalog.loading ? "Loading…" : model}
        </DetailAsideItem>
      ) : null}
      {scheduleInheritsChatSettings(task) ? (
        <DetailAsideItem label="Settings">
          Uses the chat’s model, tools and machine.
        </DetailAsideItem>
      ) : (
        <DetailAsideItem label="Where it runs" icon={<ServerIcon />}>
          {where}
        </DetailAsideItem>
      )}
      <DetailAsideItem label="Created">
        <RelativeTime date={task.createdAt} format="date" />
      </DetailAsideItem>
    </DetailAside>
  );
}

/* ----------------------------------------------------------------------------
   Runs.
   -------------------------------------------------------------------------- */

function isRecent(iso: string, now: Date): boolean {
  return now.getTime() - new Date(iso).getTime() < 12 * 60 * 60 * 1000;
}

function durationLabel(run: ScheduledTaskRun): string | null {
  if (!run.completedAt) return null;
  const seconds = Math.round(
    (new Date(run.completedAt).getTime() - new Date(run.firedAt).getTime()) / 1000,
  );
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return formatElapsedSeconds(seconds);
}

/** Why a run that should interrupt its chat waited instead; short, since a phone's row is one line. */
const WAITED_IN_CHAT: Partial<Record<NonNullable<ScheduledTaskRun["steerOutcome"]>, string>> = {
  waits_no_access: "Didn't interrupt: no access to the chat.",
  waits_personal_machine: "Didn't interrupt a personal computer.",
  waits_own_event: "Didn't interrupt: the chat's own event.",
};

function runOutcome(run: ScheduledTaskRun): string | undefined {
  const accessFailures = scheduledTaskAccessFailuresText(run.accessFailures);
  if (run.error?.trim()) {
    const error = scheduledRunErrorText(run.error, {
      chatDeleted: run.sessionDeleted,
      retryable: run.admissionRefusal?.retryable,
    });
    return accessFailures ? `${error} ${accessFailures}` : error;
  }
  if (accessFailures) return accessFailures;
  if (run.status === "skipped") return "Skipped because the previous run was still working.";
  const waited = run.steerOutcome ? WAITED_IN_CHAT[run.steerOutcome] : undefined;
  if (waited) return waited;
  if (run.status === "queued") return "Waiting to start.";
  return undefined;
}

function RunsList({
  task,
  runs,
  access,
  now,
  onRetry,
  onOpenSession,
}: {
  task: ScheduledTask;
  runs: Runs;
  access: ScheduleAccess;
  now: Date;
  onRetry: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  if (runs.status === "loading") {
    return (
      <RowList label={`Runs of ${task.name}`} busy flush>
        <ListRowSkeleton count={3} />
      </RowList>
    );
  }
  if (runs.status === "error") {
    return (
      <ErrorMessage
        title="Couldn't load this automation's runs"
        action={
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    );
  }
  if (runs.runs.length === 0) {
    const next = nextRunOf(task, now);
    return (
      <EmptyState
        variant="inline"
        title="No runs yet."
        description={next ? `The first run is ${runTimeLabel(next, now)}.` : undefined}
        className="py-0"
      />
    );
  }
  return (
    <>
      <p className="m-0 mb-2 text-xs leading-4.5 text-fg-muted">
        {task.runMode === "new_session_per_run"
          ? "Each run opens its own chat. Open a run to see what it did."
          : "Runs continue in the same chat. Open a run to see what it did."}
      </p>
      <RowList label={`Runs of ${task.name}`} flush>
        {runs.runs.map((run) => {
          const sessionAccess = scheduledTaskRunSessionAccess(run, {
            canReadSessionIds: access.canReadSessionIds,
          });
          const sessionId = run.sessionId;
          const meta = [
            // First: on a narrow row the last facts are the ones cut off.
            sessionAccess === "restricted" ? (
              <span key="lock" className="inline-flex items-center gap-1">
                <LockIcon aria-hidden="true" className="size-3" />
                You can't open this chat
              </span>
            ) : sessionAccess === "deleted" ? (
              "Its chat was deleted"
            ) : null,
            durationLabel(run),
            scheduledTaskRunTriggerIsRedundant(run.triggerType)
              ? null
              : scheduledTaskRunTriggerLabel(run.triggerType),
          ].filter((part) => part !== null);
          return (
            <ListRow
              key={run.id}
              title={
                <RelativeTime
                  date={run.firedAt}
                  format={isRecent(run.firedAt, now) ? "relative" : "absolute"}
                />
              }
              titleAddon={<RunStatusBadge run={run} />}
              description={runOutcome(run) ?? runEventsLabel(run) ?? undefined}
              meta={meta}
              {...(sessionAccess === "open" && sessionId
                ? { onOpen: () => onOpenSession(sessionId), indicator: "open" as const }
                : {})}
            />
          );
        })}
      </RowList>
    </>
  );
}

/* ----------------------------------------------------------------------------
   Rename: a one-field prompt, so a small centered dialog.
   -------------------------------------------------------------------------- */

function RenameDialog({
  open,
  task,
  workspaceId,
  onOpenChange,
  onRenamed,
}: {
  open: boolean;
  task: ScheduledTask;
  workspaceId: string;
  onOpenChange: (open: boolean) => void;
  onRenamed: () => void;
}) {
  const { client } = useAppContext();
  const [name, setName] = useState(task.name);
  const [error, setError] = useState<string | undefined>();
  useEffect(() => {
    if (open) {
      setName(task.name);
      setError(undefined);
    }
  }, [open, task.name]);
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title="Rename automation"
      submitLabel="Rename"
      pendingLabel="Renaming…"
      onSubmit={async () => {
        const trimmed = name.trim();
        if (!trimmed) {
          setError("Enter a name.");
          return false;
        }
        if (trimmed.length > NAME_MAX_LENGTH) {
          setError(`Keep the name under ${NAME_MAX_LENGTH} characters.`);
          return false;
        }
        if (trimmed === task.name) return true;
        try {
          await client.updateScheduledTask(workspaceId, task.id, { name: trimmed });
        } catch (caught) {
          throw new Error(`Couldn't rename the automation. ${scheduleErrorText(caught)}`, {
            cause: caught,
          });
        }
        toast.success("Renamed", { description: trimmed });
        onRenamed();
        return true;
      }}
      onSubmitted={() => onOpenChange(false)}
    >
      <FieldStack>
        <Field label="Name" error={error} hint="Shown in the automations list.">
          <TextInput
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(undefined);
            }}
            suppressAutofill
          />
        </Field>
      </FieldStack>
    </FormDialog>
  );
}
