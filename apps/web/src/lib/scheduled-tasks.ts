import type { OpenGeniClient } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { localDateTimeValue, formatTimestamp } from "@opengeni/react/app/lib/format";
import type {
  ReasoningEffort,
  ResourceRef,
  SandboxBackend,
  ScheduledTask,
  ScheduledTaskAgentConfig,
  ScheduledTaskPolicyDrift,
  ScheduledTaskRun,
  ScheduledTaskRunAccessFailure,
  ScheduledTaskScheduleSpec,
} from "@opengeni/react/app/types";

type CalendarSchedule = Extract<ScheduledTaskScheduleSpec, { type: "calendar" }>;
export type ScheduledTaskCalendarDay = NonNullable<CalendarSchedule["daysOfWeek"]>[number];

/**
 * Canonical day order. The contract declares the enum Sunday-first and the API
 * hands that array to Temporal unchanged, so both the label and the picker
 * render that order instead of inventing a locale-specific week start.
 */
export const CALENDAR_DAY_ORDER = [
  "SUNDAY",
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
] as const satisfies readonly ScheduledTaskCalendarDay[];

const SCHEDULE_DESCRIPTION_METADATA_KEY = "scheduleDescription";

export type ScheduledTaskCadence = "once" | "hourly" | "daily" | "weekly" | "interval";

/**
 * Deduplicated selection in canonical order. Every day fact in this module -
 * the label, the form state, and the spec written back - goes through here, so
 * a stored `["FRIDAY","MONDAY"]` and a stored `["MONDAY","FRIDAY"]` cannot
 * round-trip into two different-looking schedules that fire identically.
 * An empty result means "no day filter", which is what Temporal does with no
 * `dayOfWeek` entry and what the contract expresses by omitting the field.
 */
export function normalizeCalendarDays(
  days: readonly ScheduledTaskCalendarDay[] | undefined,
): ScheduledTaskCalendarDay[] {
  return CALENDAR_DAY_ORDER.filter((day) => days?.includes(day));
}

export type ScheduledTaskFormState = {
  /** Each run is a chat with this agent (an agent's "Starts when"). */
  agentId?: string;
  agentLearning?: import("@opengeni/sdk").AgentLearningOverrides;
  agentLearningVersion?: number;
  agentLearningBaselineScope?: "workspace" | "personal";
  agentLearningDestinationKey?: string;
  agentLearningDirty?: boolean;
  name: string;
  description: string;
  prompt: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /**
   * True while the model and reasoning shown are only the workspace's resolved
   * default. The task is then saved without a model, so every run uses the
   * default at that time (a later subscription or credit purchase included).
   */
  modelFollowsDefault?: boolean;
  scheduleType: "once" | "interval" | "calendar";
  runAt: string;
  intervalMinutes: number;
  calendarTime: string;
  /**
   * Days a calendar schedule fires on, empty meaning every day. Carried in form
   * state even when the editor is not showing the picker: dropping it on the
   * way in silently rewrote a Mon/Wed/Fri schedule to daily on the next save.
   */
  calendarDaysOfWeek: ScheduledTaskCalendarDay[];
  timeZone: string;
  runMode: ScheduledTask["runMode"];
  targetSessionId: string;
  executionTarget: "workspace_default" | "managed" | "machine";
  sandboxBackend: SandboxBackend | "";
  machineSandboxId: string;
  workingDir: string;
  overlapPolicy: ScheduledTask["overlapPolicy"];
  includeOpenGeniTool: boolean;
  mcpServerIds?: string[];
  /**
   * The schedule follows the workspace's default connectors at each run, like
   * a new chat; `mcpServerIds` then shows what it gets now. Saving keeps the
   * defaults a person turned off off, and lists only connectors added on top.
   */
  followsWorkspaceDefaults?: boolean;
  /** The workspace defaults `mcpServerIds` was built from. */
  workspaceDefaultToolIds?: string[];
  /**
   * Accounts a person pinned for a schedule that starts its own session.
   * Connectors without a pin use the owner's current accounts at each run;
   * an existing-chat schedule never has pins.
   */
  pinnedAccounts?: import("@opengeni/sdk").McpConnectionAccountSelection[];
  slackBotConnectionId: string;
  /** Channel a person chose for the Opengeni bot's posts; empty means no posting. */
  slackBotChannelId: string;
  resources: ResourceRef[];
  /**
   * What each run's agent can do. Undefined follows the workspace's agent
   * defaults (nothing is sent); a value is frozen into the schedule.
   */
  agentCapabilities?: import("@opengeni/contracts").AgentCapabilities;
};

/** The state chip a schedule shows in lists and on its page. */
export function scheduledTaskStateLabel(task: ScheduledTask): {
  label: string;
  active: boolean;
  reason: "active" | "user_paused";
} {
  if (task.status === "paused") {
    return { label: "Paused", active: false, reason: "user_paused" };
  }
  return { label: "Active", active: true, reason: "active" };
}

function withoutCarrier(ids: readonly string[]): string[] {
  return [...new Set(ids)].filter((id) => id !== "opengeni");
}

/**
 * The connectors a schedule's next run gets, as a picker selection: its own
 * tools, plus, when it follows the workspace defaults, every default it has
 * not turned off.
 */
export function scheduledTaskConnectorSelection(
  task: Pick<ScheduledTask, "agentConfig">,
  workspaceDefaultToolIds: readonly string[],
): string[] {
  const own = task.agentConfig.tools
    .filter((tool) => tool.id !== "opengeni")
    .map((tool) => tool.id);
  const policy = task.agentConfig.toolPolicy;
  if (!policy) return own;
  const excluded = new Set(policy.excludedMcpServerIds);
  return withoutCarrier([
    ...own.filter((id) => !excluded.has(id)),
    ...withoutCarrier(workspaceDefaultToolIds).filter((id) => !excluded.has(id)),
  ]);
}

/**
 * How a picker selection is saved for a schedule that follows the workspace
 * defaults: the defaults left unselected are turned off, and only connectors
 * outside the defaults are listed. Nothing about the defaults themselves is
 * copied into the schedule.
 */
export function scheduledTaskConnectorPolicyFromSelection(
  selection: readonly string[],
  workspaceDefaultToolIds: readonly string[],
): {
  toolPolicy: NonNullable<ScheduledTaskAgentConfig["toolPolicy"]>;
  additions: string[];
} {
  const chosen = new Set(withoutCarrier(selection));
  const defaults = withoutCarrier(workspaceDefaultToolIds);
  const defaultSet = new Set(defaults);
  return {
    toolPolicy: {
      mode: "workspace_default",
      excludedMcpServerIds: defaults.filter((id) => !chosen.has(id)).sort(),
    },
    additions: [...chosen].filter((id) => !defaultSet.has(id)),
  };
}

export function newScheduledTaskFormState(
  includeOpenGeniTool: boolean,
  resources: ResourceRef[] = [],
  defaults: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    /** The model/reasoning above are the resolved default, not a choice. */
    modelFollowsDefault?: boolean;
    defaultSandboxBackend?: SandboxBackend;
    defaultMachineSandboxId?: string;
    workspaceDefaultToolIds?: readonly string[];
  } = {},
): ScheduledTaskFormState {
  const machineDefault = defaults.defaultSandboxBackend === "selfhosted";
  return {
    name: "",
    description: "",
    prompt: "",
    model: defaults.model ?? "",
    reasoningEffort: defaults.reasoningEffort ?? "high",
    ...(defaults.modelFollowsDefault ? { modelFollowsDefault: true } : {}),
    scheduleType: "once",
    runAt: localDateTimeValue(new Date(Date.now() + 60 * 60 * 1000)),
    intervalMinutes: 60,
    calendarTime: "09:00",
    calendarDaysOfWeek: [],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    runMode: "new_session_per_run",
    targetSessionId: "",
    executionTarget: "workspace_default",
    sandboxBackend: "",
    machineSandboxId: machineDefault ? (defaults.defaultMachineSandboxId ?? "") : "",
    workingDir: "",
    overlapPolicy: "steer",
    includeOpenGeniTool,
    // A new schedule that starts its own session follows the defaults, like a new chat.
    followsWorkspaceDefaults: true,
    ...(defaults.workspaceDefaultToolIds
      ? {
          workspaceDefaultToolIds: withoutCarrier(defaults.workspaceDefaultToolIds),
        }
      : {}),
    slackBotConnectionId: "",
    slackBotChannelId: "",
    resources,
  };
}

/**
 * Explicit editor defaults for a Slack-originated "Make recurring" launch.
 * The source session remains the authority for prior conversation context; no
 * Slack text is copied into the URL or silently persisted as a new prompt.
 */
export function recurringSessionTaskFormState(
  sessionId: string,
  includeOpenGeniTool: boolean,
  defaults: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    modelFollowsDefault?: boolean;
    defaultSandboxBackend?: SandboxBackend;
    defaultMachineSandboxId?: string;
    workspaceDefaultToolIds?: readonly string[];
  } = {},
): ScheduledTaskFormState {
  return {
    ...newScheduledTaskFormState(includeOpenGeniTool, [], defaults),
    name: "",
    prompt: "Continue this task using the current session context and report the result.",
    scheduleType: "interval",
    intervalMinutes: 60,
    runMode: "existing_session",
    targetSessionId: sessionId,
    overlapPolicy: "skip",
  };
}

export function formStateFromScheduledTask(
  task: ScheduledTask,
  defaults: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    modelFollowsDefault?: boolean;
    defaultSandboxBackend?: SandboxBackend;
    defaultMachineSandboxId?: string;
    workspaceDefaultToolIds?: readonly string[];
  } = {},
): ScheduledTaskFormState {
  const schedule = task.schedule;
  const base = newScheduledTaskFormState(
    task.agentConfig.tools.some((tool) => tool.kind === "mcp" && tool.id === "opengeni"),
    task.agentConfig.resources,
    defaults,
  );
  if (schedule.type === "interval") {
    base.scheduleType = "interval";
    base.intervalMinutes = Math.max(1, Math.round(schedule.everySeconds / 60));
  } else if (schedule.type === "calendar") {
    base.scheduleType = "calendar";
    base.calendarTime = `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
    base.calendarDaysOfWeek = normalizeCalendarDays(schedule.daysOfWeek);
    base.timeZone = schedule.timeZone;
  } else if (schedule.type === "once") {
    base.scheduleType = "once";
    base.runAt = localDateTimeValue(new Date(schedule.runAt));
    base.timeZone = schedule.timeZone ?? base.timeZone;
  } else {
    base.scheduleType = "interval";
    base.intervalMinutes = 60;
  }
  return {
    ...base,
    // A schedule that follows the defaults shows what its next run gets. One
    // that posts into a chat has no connectors of its own; if it is switched
    // to start its own session, it starts from the defaults like a new one.
    mcpServerIds:
      task.runMode === "existing_session"
        ? withoutCarrier(defaults.workspaceDefaultToolIds ?? [])
        : scheduledTaskConnectorSelection(task, defaults.workspaceDefaultToolIds ?? []),
    followsWorkspaceDefaults:
      task.runMode === "existing_session" || task.agentConfig.toolPolicy !== undefined,
    pinnedAccounts:
      task.runMode === "existing_session" ? [] : (task.agentConfig.pinnedAccounts ?? []),
    name: task.name,
    description: scheduledTaskDescription(task),
    prompt: task.agentConfig.prompt,
    model: task.agentConfig.model ?? defaults.model ?? "",
    reasoningEffort: task.agentConfig.reasoningEffort ?? defaults.reasoningEffort ?? "high",
    // A task saved without any model policy keeps following the default; one
    // that names a model or reasoning keeps that choice.
    modelFollowsDefault:
      !task.agentConfig.model &&
      !task.agentConfig.reasoningEffort &&
      defaults.modelFollowsDefault === true,
    runMode: task.runMode,
    targetSessionId: task.targetSessionId ?? "",
    executionTarget:
      task.agentConfig.executionTarget === "workspace_default"
        ? "workspace_default"
        : task.agentConfig.machineTarget || task.agentConfig.sandboxBackend === "selfhosted"
          ? "machine"
          : "managed",
    sandboxBackend:
      task.agentConfig.sandboxBackend && task.agentConfig.sandboxBackend !== "selfhosted"
        ? task.agentConfig.sandboxBackend
        : "",
    machineSandboxId: task.agentConfig.machineTarget?.targetSandboxId ?? "",
    workingDir: task.agentConfig.machineTarget?.workingDir ?? "",
    overlapPolicy: task.overlapPolicy,
    slackBotConnectionId: task.agentConfig.slackBotConnectionId ?? "",
    slackBotChannelId: task.agentConfig.slackBotChannelId ?? "",
    ...(task.agentConfig.agent?.capabilities !== undefined
      ? { agentCapabilities: task.agentConfig.agent.capabilities }
      : {}),
    // The agent each run starts a chat with; continuing a chat drops it.
    ...(task.agentConfig.agentId ? { agentId: task.agentConfig.agentId } : {}),
  };
}

/** Human-facing summary stored alongside, but never mixed into, agent instructions. */
export function scheduledTaskDescription(task: ScheduledTask): string {
  const value = task.metadata?.[SCHEDULE_DESCRIPTION_METADATA_KEY];
  return typeof value === "string" ? value : "";
}

/** Preserve every non-UI metadata fact while updating the optional description. */
export function taskMetadataFromFormState(
  form: ScheduledTaskFormState,
  existingTask?: ScheduledTask,
): Record<string, unknown> {
  const metadata = { ...(existingTask?.metadata ?? {}) };
  const description = form.description.trim();
  if (description) {
    metadata[SCHEDULE_DESCRIPTION_METADATA_KEY] = description;
  } else {
    delete metadata[SCHEDULE_DESCRIPTION_METADATA_KEY];
  }
  return metadata;
}

/** The clean preset that exactly describes the current wire schedule. */
export function scheduledTaskCadence(form: ScheduledTaskFormState): ScheduledTaskCadence {
  if (form.scheduleType === "once") return "once";
  if (form.scheduleType === "interval") {
    return form.intervalMinutes === 60 ? "hourly" : "interval";
  }
  const days = normalizeCalendarDays(form.calendarDaysOfWeek);
  if (days.length === 0 || days.length === CALENDAR_DAY_ORDER.length) return "daily";
  return "weekly";
}

/** Apply one preset without discarding unrelated form or execution settings. */
export function applyScheduledTaskCadence(
  form: ScheduledTaskFormState,
  cadence: ScheduledTaskCadence,
): ScheduledTaskFormState {
  if (cadence === "once") return { ...form, scheduleType: "once" };
  if (cadence === "hourly") {
    return { ...form, scheduleType: "interval", intervalMinutes: 60 };
  }
  if (cadence === "daily") {
    return { ...form, scheduleType: "calendar", calendarDaysOfWeek: [] };
  }
  if (cadence === "weekly") {
    const selected = normalizeCalendarDays(form.calendarDaysOfWeek);
    return {
      ...form,
      scheduleType: "calendar",
      calendarDaysOfWeek:
        selected.length > 0 && selected.length < CALENDAR_DAY_ORDER.length ? selected : ["MONDAY"],
    };
  }
  return {
    ...form,
    scheduleType: "interval",
    intervalMinutes: form.scheduleType === "interval" ? form.intervalMinutes : 30,
  };
}

/**
 * Whole form state in, one spec out. Deliberately not a positional argument
 * list: the calendar branch quietly lost `daysOfWeek` while the caller kept
 * passing the same five values, and every field a schedule carries has to be
 * visible here for that to stay impossible.
 */
export function scheduleFromFormState(form: ScheduledTaskFormState): ScheduledTaskScheduleSpec {
  if (form.scheduleType === "interval") {
    return {
      type: "interval",
      everySeconds: Math.max(60, Math.round(form.intervalMinutes * 60)),
    };
  }
  if (form.scheduleType === "calendar") {
    const [hourRaw, minuteRaw] = form.calendarTime.split(":");
    const daysOfWeek = normalizeCalendarDays(form.calendarDaysOfWeek);
    return {
      type: "calendar",
      timeZone: form.timeZone,
      hour: Number(hourRaw ?? 9),
      minute: Number(minuteRaw ?? 0),
      // Omitted rather than sent empty: the contract requires at least one day
      // when the field is present, and no filter is exactly "every day".
      ...(daysOfWeek.length > 0 ? { daysOfWeek } : {}),
    };
  }
  return {
    type: "once",
    runAt: new Date(form.runAt).toISOString(),
    timeZone: form.timeZone,
  };
}

export function agentConfigFromFormState(
  form: ScheduledTaskFormState,
  existingTask?: ScheduledTask,
  initial?: ScheduledTaskFormState,
): ScheduledTaskAgentConfig {
  const savedTools = new Map(existingTask?.agentConfig.tools.map((tool) => [tool.id, tool]));
  // A schedule that starts its own session and follows the defaults saves
  // which defaults are off and what is added on top, never the defaults.
  const followsDefaults =
    form.followsWorkspaceDefaults === true &&
    form.runMode !== "existing_session" &&
    form.mcpServerIds !== undefined;
  const connectorPolicy = followsDefaults
    ? scheduledTaskConnectorPolicyFromSelection(
        form.mcpServerIds!,
        form.workspaceDefaultToolIds ?? [],
      )
    : null;
  const tools = (
    (connectorPolicy ? connectorPolicy.additions : form.mcpServerIds)?.map(
      (id) => savedTools.get(id) ?? { kind: "mcp" as const, id },
    ) ??
    existingTask?.agentConfig.tools ??
    []
  ).filter((tool) => !(tool.kind === "mcp" && tool.id === "opengeni"));
  if (form.includeOpenGeniTool) {
    tools.push(savedTools.get("opengeni") ?? { kind: "mcp", id: "opengeni" });
  }
  const unchangedModel =
    existingTask &&
    initial &&
    form.modelFollowsDefault === initial.modelFollowsDefault &&
    (form.modelFollowsDefault ||
      (form.model === initial.model && form.reasoningEffort === initial.reasoningEffort));
  // Keep what the form doesn't edit (identity, renderer, instructions) as saved.
  const { capabilities: _savedCapabilities, ...savedAgent } = existingTask?.agentConfig.agent ?? {};
  // Preserve fields this editor does not expose. Editable optional fields are
  // removed first so clearing a model/machine/Slack selection still works.
  const {
    model: _model,
    reasoningEffort: _effort,
    machineTarget: _machine,
    sandboxBackend: _backend,
    executionTarget: _executionTarget,
    slackBotConnectionId: _bot,
    slackBotChannelId: _channel,
    agent: _agent,
    agentId: _agentId,
    // Pins travel as their own request field, never inside the config.
    pinnedAccounts: _pins,
    pinnedAccountsRequired: _pinsRequired,
    toolPolicy: _toolPolicy,
    ...retainedConfig
  } = {
    pinnedAccounts: undefined,
    pinnedAccountsRequired: undefined,
    toolPolicy: undefined,
    agentId: undefined,
    ...existingTask?.agentConfig,
  };
  const agent =
    form.runMode === "existing_session"
      ? undefined
      : {
          ...savedAgent,
          ...(form.agentCapabilities !== undefined ? { capabilities: form.agentCapabilities } : {}),
        };
  return {
    ...retainedConfig,
    ...(form.agentId ? { agentId: form.agentId } : {}),
    prompt: existingTask ? form.prompt : form.prompt.trim(),
    ...(agent && Object.keys(agent).length > 0 ? { agent } : {}),
    resources: form.resources,
    tools,
    ...(connectorPolicy ? { toolPolicy: connectorPolicy.toolPolicy } : {}),
    metadata: existingTask?.agentConfig.metadata ?? {},
    ...(form.slackBotConnectionId ? { slackBotConnectionId: form.slackBotConnectionId } : {}),
    // A task that continues an existing chat never posts on its own.
    ...(form.slackBotConnectionId && form.slackBotChannelId && form.runMode !== "existing_session"
      ? { slackBotChannelId: form.slackBotChannelId }
      : {}),
    ...(unchangedModel
      ? {
          ...(existingTask.agentConfig.model !== undefined
            ? { model: existingTask.agentConfig.model }
            : {}),
          ...(existingTask.agentConfig.reasoningEffort !== undefined
            ? { reasoningEffort: existingTask.agentConfig.reasoningEffort }
            : {}),
        }
      : form.modelFollowsDefault
        ? {}
        : {
            ...(form.model ? { model: form.model } : {}),
            reasoningEffort: form.reasoningEffort,
          }),
    ...(form.runMode !== "existing_session" && form.executionTarget === "workspace_default"
      ? { executionTarget: "workspace_default" as const }
      : form.runMode !== "existing_session" &&
          form.executionTarget === "machine" &&
          form.machineSandboxId
        ? {
            machineTarget: {
              targetSandboxId: form.machineSandboxId,
              ...(form.workingDir.trim() ? { workingDir: form.workingDir.trim() } : {}),
            },
          }
        : form.runMode !== "existing_session" &&
            form.executionTarget === "managed" &&
            form.sandboxBackend
          ? { sandboxBackend: form.sandboxBackend }
          : {}),
  };
}

const RUN_TRIGGER_LABEL: Record<ScheduledTaskRun["triggerType"], string> = {
  scheduled: "Scheduled",
  manual: "Run now",
  initial: "First run",
  provider_event: "Provider event",
  event: "Event",
  retry: "Retry",
  repair: "Repair",
};

/** Sentence-case cause for a run row; falls back to the raw wire value. */
export function scheduledTaskRunTriggerLabel(triggerType: ScheduledTaskRun["triggerType"]): string {
  return RUN_TRIGGER_LABEL[triggerType] ?? triggerType;
}

/** Current and legacy persisted values that add no information on this page. */
export function scheduledTaskRunTriggerIsRedundant(triggerType: unknown): boolean {
  return triggerType === "scheduled" || triggerType === "schedule";
}

export type ScheduledTaskRunSessionAccess =
  /** The run produced a session this viewer may open. */
  | "open"
  /** The run produced a session, but this viewer may not open it. */
  | "restricted"
  /** No session exists to link to. */
  | "none";

/**
 * Whether a run row can offer a session link.
 *
 * `run.sessionId` is nulled by `scheduledTaskRunForGrant` for any viewer without
 * `sessions:control`, so a null id is ambiguous on its own. An agent run that
 * reached dispatch definitely produced a session; when the viewer cannot see the
 * id, saying "you cannot open it" is the honest reading. A dead link or a
 * silently dropped row would both misdescribe what happened.
 *
 * `canReadSessionIds` is exactly that `sessions:control` grant - the thing that
 * decides whether the id was stripped - and not the wider pair the page needs
 * before it can actually navigate.
 */
export function scheduledTaskRunSessionAccess(
  run: ScheduledTaskRun,
  options: { canReadSessionIds: boolean },
): ScheduledTaskRunSessionAccess {
  if (run.sessionId) return "open";
  // With the id readable, a null genuinely means there is no chat to open: the
  // run never reached dispatch, or its chat was deleted afterwards.
  if (options.canReadSessionIds) return "none";
  if (run.actionKind !== "agent_turn") return "none";
  return run.status === "dispatched" || run.status === "succeeded" ? "restricted" : "none";
}

/** Fetch every matching schedule without truncating the session navigation at one page. */
export async function loadSessionSchedules(
  client: Pick<ChatClient<OpenGeniClient>, "listScheduledTasks">,
  workspaceId: string,
  sessionId: string,
  options: { include?: ReadonlyArray<"runSummary"> } = {},
): Promise<ScheduledTask[]> {
  const tasks = new Map<string, ScheduledTask>();
  const limit = 100;
  let offset = 0;
  while (true) {
    const page = await client.listScheduledTasks(workspaceId, {
      sessionId,
      limit,
      offset,
      ...(options.include ? { include: options.include } : {}),
    });
    for (const task of page) tasks.set(task.id, task);
    if (page.length < limit) return [...tasks.values()];
    offset += page.length;
  }
}

/** Identity of the execution destination being edited, excluding unrelated form fields. */
export function scheduledLearningDestinationKey(form: ScheduledTaskFormState): string {
  return JSON.stringify([form.runMode, form.targetSessionId]);
}

const ACCESS_FAILURE_REASON: Record<ScheduledTaskRunAccessFailure["reason"], string> = {
  missing_connection: "no account is connected for it",
  expired: "its connection expired",
  insufficient_scope: "its connection is missing a permission it needs",
  refresh_failed: "its connection could not be renewed",
  personal_authority_unavailable: "your personal account is not available to this automation",
  unsupported_auth: "its sign-in is not supported for automation runs",
  resource_scope_unavailable: "the resources it was allowed to use are no longer available",
  designated_credential_unavailable: "the account chosen for it is no longer available",
  account_scope_fixed: "the connected account doesn't include the access it needs",
};

/** "Couldn't use Slack: your personal account is not available to this schedule." */
export function scheduledTaskAccessFailureText(failure: ScheduledTaskRunAccessFailure): string {
  const reason = ACCESS_FAILURE_REASON[failure.reason] ?? "it could not be reached";
  return `Couldn't use ${failure.name}: ${reason}.`;
}

/** One sentence per failing connector, in the order the run hit them. */
export function scheduledTaskAccessFailuresText(
  failures: readonly ScheduledTaskRunAccessFailure[] | undefined,
): string | null {
  if (!failures || failures.length === 0) return null;
  return failures.map(scheduledTaskAccessFailureText).join(" ");
}

/** "Gmail", "Gmail and Linear", "Gmail, Linear, Notion and 2 more". */
export function namedList(names: readonly string[], limit = 3): string {
  const unique = [...new Set(names)];
  if (unique.length <= 1) return unique[0] ?? "";
  if (unique.length <= limit) {
    return `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
  }
  return `${unique.slice(0, limit).join(", ")} and ${unique.length - limit} more`;
}

function openGeniToolLabel(tool: string): string {
  return tool.replaceAll("_", " ");
}

/** "The latest run is waiting for a person to approve a tool or answer a question." */
export function scheduledTaskAwaitingHumanText(
  awaitingHuman: { since: string; expiresAt: string | null } | null | undefined,
): string | null {
  if (!awaitingHuman) return null;
  const base = "The latest run is waiting for a person to approve a tool or answer a question.";
  return awaitingHuman.expiresAt
    ? `${base} If nobody answers by ${formatTimestamp(awaitingHuman.expiresAt)}, the scheduler rejects it automatically.`
    : base;
}

/**
 * "The account pinned for Slack can no longer be used, so runs go ahead without
 * Slack." `skipsRuns` when the schedule requires its pinned accounts.
 */
export function scheduledTaskUnavailableAccountsText(
  connectors: readonly { name: string }[] | undefined,
  options: { skipsRuns?: boolean } = {},
): string | null {
  if (!connectors || connectors.length === 0) return null;
  const names = namedList(connectors.map((item) => item.name));
  return options.skipsRuns
    ? `The account pinned for ${names} can no longer be used, so runs are skipped.`
    : `The account pinned for ${names} can no longer be used, so runs go ahead without ${names}.`;
}

/**
 * Plain sentences naming what the access refresh would change. Empty when the
 * task is up to date (or the viewer cannot act on it). `omitUnavailableAccounts`
 * leaves out the blocked-account sentence when a louder notice already says it.
 */
export function scheduledTaskPolicyDriftLines(
  drift: ScheduledTaskPolicyDrift | null | undefined,
  options: { omitUnavailableAccounts?: boolean; skipsRuns?: boolean } = {},
): string[] {
  if (!drift) return [];
  const lines: string[] = [];
  const names = (items: readonly { name: string }[]) => namedList(items.map((item) => item.name));
  const unavailableAccounts = options.omitUnavailableAccounts
    ? null
    : scheduledTaskUnavailableAccountsText(drift.unavailableAccounts, {
        skipsRuns: options.skipsRuns === true,
      });
  if (unavailableAccounts) lines.push(unavailableAccounts);
  if (drift.missingConnectors.length > 0) {
    lines.push(
      `New automations in this workspace also get ${names(drift.missingConnectors)}; this one does not.`,
    );
  }
  if (drift.missingOpenGeniTools.length > 0) {
    const count = drift.missingOpenGeniTools.length;
    lines.push(
      `${count} newer Opengeni ${count === 1 ? "tool is" : "tools are"} not available to it: ${namedList(
        drift.missingOpenGeniTools.map(openGeniToolLabel),
        4,
      )}.`,
    );
  }
  if (drift.unavailableConnectors.length > 0) {
    lines.push(
      `${names(drift.unavailableConnectors)} ${drift.unavailableConnectors.length === 1 ? "is" : "are"} no longer set up in this workspace and will be removed.`,
    );
  }
  return lines;
}

/**
 * Defaults the owner chose to keep off one schedule, for the task head they
 * looked at. Only additions a person may deliberately decline are dismissible:
 * workspace default connectors and Opengeni tools. A broken account or a
 * connector the workspace removed is never hidden.
 */
export type ScheduledTaskDriftDismissal = {
  executionDigest: string;
  connectors: string[];
  openGeniTools: string[];
};

export function scheduledTaskDriftIsDismissible(
  drift: ScheduledTaskPolicyDrift | null | undefined,
): boolean {
  return Boolean(
    drift && (drift.missingConnectors.length > 0 || drift.missingOpenGeniTools.length > 0),
  );
}

/**
 * The drift still worth showing after the owner's dismissal. A dismissal made
 * for another task head no longer applies. Null when nothing is left.
 */
export function visibleScheduledTaskPolicyDrift(
  drift: ScheduledTaskPolicyDrift | null | undefined,
  dismissal: ScheduledTaskDriftDismissal | null,
  executionDigest: string,
): ScheduledTaskPolicyDrift | null {
  if (!drift) return null;
  if (!dismissal || dismissal.executionDigest !== executionDigest) return drift;
  const connectors = new Set(dismissal.connectors);
  const tools = new Set(dismissal.openGeniTools);
  const visible: ScheduledTaskPolicyDrift = {
    ...drift,
    missingConnectors: drift.missingConnectors.filter((item) => !connectors.has(item.id)),
    missingOpenGeniTools: drift.missingOpenGeniTools.filter((tool) => !tools.has(tool)),
  };
  return visible.missingConnectors.length > 0 ||
    visible.missingOpenGeniTools.length > 0 ||
    visible.unavailableAccounts.length > 0 ||
    visible.unavailableConnectors.length > 0
    ? visible
    : null;
}
