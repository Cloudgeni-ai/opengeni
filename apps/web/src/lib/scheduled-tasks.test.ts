import { describe, expect, test } from "bun:test";
import type { ScheduledTask, ScheduledTaskRun } from "@opengeni/react/app/types";
import {
  agentConfigFromFormState,
  scheduledTaskAwaitingHumanText,
  applyScheduledTaskCadence,
  formStateFromScheduledTask,
  newScheduledTaskFormState,
  recurringSessionTaskFormState,
  scheduleFromFormState,
  scheduledTaskCadence,
  loadSessionSchedules,
  namedList,
  scheduledTaskAccessFailureText,
  scheduledTaskAccessFailuresText,
  scheduledTaskDescription,
  scheduledTaskDriftIsDismissible,
  scheduledTaskPolicyDriftLines,
  scheduledTaskUnavailableAccountsText,
  visibleScheduledTaskPolicyDrift,
  scheduledTaskRunSessionAccess,
  scheduledTaskRunTriggerIsRedundant,
  scheduledTaskRunTriggerLabel,
  scheduledTaskStateLabel,
  taskMetadataFromFormState,
} from "./scheduled-tasks";

const connectionId = "11111111-1111-4111-8111-111111111111";

function scheduledTask(): ScheduledTask {
  const now = new Date(0).toISOString();
  return {
    id: "22222222-2222-4222-8222-222222222222",
    accountId: "33333333-3333-4333-8333-333333333333",
    workspaceId: "44444444-4444-4444-8444-444444444444",
    name: "Explicit Slack routing",
    ownerSubjectId: null,
    visibility: "workspace",
    status: "active",
    schedule: { type: "interval", everySeconds: 3_600 },
    temporalScheduleId: "scheduled-task-test",
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    action: { kind: "agent_turn" },
    authorityRevision: 1,
    executionDigest: "a".repeat(64),
    agentConfig: {
      prompt: "Use the selected OpenGeni Slack bot",
      resources: [],
      tools: [{ kind: "mcp", id: "opengeni" }],
      metadata: {},
      slackBotConnectionId: connectionId,
    },
    targetSessionId: null,
    reusableSessionId: null,
    rigId: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
  };
}

describe("scheduled task form projection", () => {
  test("a schedule that follows the workspace defaults saves only what a person changed", () => {
    const defaults = ["opengeni", "linear", "notion"];
    const task = scheduledTask();
    task.agentConfig = {
      ...task.agentConfig,
      tools: [
        { kind: "mcp", id: "opengeni" },
        { kind: "mcp", id: "github" },
      ],
      toolPolicy: { mode: "workspace_default", excludedMcpServerIds: ["notion"] },
    };
    const form = formStateFromScheduledTask(task, { workspaceDefaultToolIds: defaults });
    // The picker shows what the next run gets: its addition plus the defaults left on.
    expect(form.followsWorkspaceDefaults).toBe(true);
    expect([...(form.mcpServerIds ?? [])].sort()).toEqual(["github", "linear"]);
    // Saved back unchanged, it lists only the addition and keeps notion off.
    const saved = agentConfigFromFormState(form, task);
    expect(saved.toolPolicy).toEqual({
      mode: "workspace_default",
      excludedMcpServerIds: ["notion"],
    });
    expect(saved.tools.map((tool) => tool.id).filter((id) => id !== "opengeni")).toEqual([
      "github",
    ]);
    // Turning linear off and notion back on is saved as exclusions, never as a copy.
    const changed = agentConfigFromFormState({ ...form, mcpServerIds: ["github", "notion"] }, task);
    expect(changed.toolPolicy?.excludedMcpServerIds).toEqual(["linear"]);
    expect(changed.tools.map((tool) => tool.id).filter((id) => id !== "opengeni")).toEqual([
      "github",
    ]);
  });

  test("a new schedule starts from the defaults and a schedule with a fixed list keeps it", () => {
    const fresh = newScheduledTaskFormState(false, [], {
      workspaceDefaultToolIds: ["opengeni", "linear"],
    });
    expect(fresh.followsWorkspaceDefaults).toBe(true);
    expect(fresh.workspaceDefaultToolIds).toEqual(["linear"]);
    const fixed = scheduledTask();
    fixed.agentConfig = { ...fixed.agentConfig, tools: [{ kind: "mcp", id: "linear" }] };
    const form = formStateFromScheduledTask(fixed, { workspaceDefaultToolIds: ["notion"] });
    expect(form.followsWorkspaceDefaults).toBe(false);
    const saved = agentConfigFromFormState(form, fixed);
    expect(saved.toolPolicy).toBeUndefined();
    expect(saved.tools.map((tool) => tool.id)).toEqual(["linear"]);
  });

  test("keeps user pause distinct from active", () => {
    const task = scheduledTask();
    expect(scheduledTaskStateLabel(task)).toMatchObject({
      label: "Active",
      reason: "active",
    });
    expect(scheduledTaskStateLabel({ ...task, status: "paused" })).toMatchObject({
      label: "Paused",
      reason: "user_paused",
    });
  });

  test("round-trips an explicit connection and omits routing when cleared", () => {
    const task = scheduledTask();
    const form = formStateFromScheduledTask(task);
    expect(form.slackBotConnectionId).toBe(connectionId);
    expect(agentConfigFromFormState(form, task).slackBotConnectionId).toBe(connectionId);

    const cleared = { ...form, slackBotConnectionId: "" };
    expect(agentConfigFromFormState(cleared, task)).not.toHaveProperty("slackBotConnectionId");

    const fresh = newScheduledTaskFormState(true);
    expect(fresh.slackBotConnectionId).toBe("");
    expect(agentConfigFromFormState(fresh)).not.toHaveProperty("slackBotConnectionId");
  });

  test("round-trips the chosen Slack channel only with its bot and its own chats", () => {
    const task = scheduledTask();
    task.agentConfig.slackBotChannelId = "C0SCHED01";
    const form = formStateFromScheduledTask(task);
    expect(form.slackBotChannelId).toBe("C0SCHED01");
    expect(agentConfigFromFormState(form, task)).toMatchObject({
      slackBotConnectionId: connectionId,
      slackBotChannelId: "C0SCHED01",
    });
    expect(agentConfigFromFormState({ ...form, slackBotChannelId: "" }, task)).not.toHaveProperty(
      "slackBotChannelId",
    );
    expect(
      agentConfigFromFormState({ ...form, slackBotConnectionId: "" }, task),
    ).not.toHaveProperty("slackBotChannelId");
    expect(
      agentConfigFromFormState({ ...form, runMode: "existing_session" }, task),
    ).not.toHaveProperty("slackBotChannelId");
    expect(newScheduledTaskFormState(true).slackBotChannelId).toBe("");
  });

  test("keeps the automation's agent in every chat mode", () => {
    const task = scheduledTask();
    const agentId = "aaaaaaaa-0000-4000-8000-000000000009";
    task.agentConfig.agentId = agentId;
    const form = formStateFromScheduledTask(task);
    expect(form.agentId).toBe(agentId);
    expect(agentConfigFromFormState(form, task).agentId).toBe(agentId);
    for (const runMode of ["existing_session", "reusable_session"] as const)
      expect(agentConfigFromFormState({ ...form, runMode }, task).agentId).toBe(agentId);
  });

  test("keeps the human description separate from agent instructions", () => {
    const task = scheduledTask();
    task.metadata = {
      retained: true,
      scheduleDescription: "Reviews production health",
    };
    const form = formStateFromScheduledTask(task);

    expect(form.description).toBe("Reviews production health");
    expect(scheduledTaskDescription(task)).toBe("Reviews production health");
    expect(agentConfigFromFormState(form, task).prompt).toBe(task.agentConfig.prompt);
    expect(
      taskMetadataFromFormState({ ...form, description: "  Updated summary  " }, task),
    ).toEqual({ retained: true, scheduleDescription: "Updated summary" });
    expect(taskMetadataFromFormState({ ...form, description: "" }, task)).toEqual({
      retained: true,
    });
  });

  test("round-trips the model and reasoning selected for scheduled runs", () => {
    const task = scheduledTask();
    task.agentConfig.model = "codex/gpt-5.6-sol";
    task.agentConfig.reasoningEffort = "xhigh";

    const form = formStateFromScheduledTask(task);
    expect(form.model).toBe("codex/gpt-5.6-sol");
    expect(form.reasoningEffort).toBe("xhigh");
    expect(agentConfigFromFormState(form, task)).toMatchObject({
      model: "codex/gpt-5.6-sol",
      reasoningEffort: "xhigh",
    });

    const changed = {
      ...form,
      model: "openai/gpt-5.4",
      reasoningEffort: "medium" as const,
    };
    expect(agentConfigFromFormState(changed, task)).toMatchObject({
      model: "openai/gpt-5.4",
      reasoningEffort: "medium",
    });
  });

  test("a new schedule follows the resolved default model until one is picked", () => {
    const followed = newScheduledTaskFormState(false, [], {
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      modelFollowsDefault: true,
    });
    expect(followed).toMatchObject({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      modelFollowsDefault: true,
    });
    // Saved without a model so each run uses the default at that time.
    const config = agentConfigFromFormState(followed);
    expect(config).not.toHaveProperty("model");
    expect(config).not.toHaveProperty("reasoningEffort");

    const picked = {
      ...followed,
      model: "codex/gpt-6-sol",
      modelFollowsDefault: false,
    };
    expect(agentConfigFromFormState(picked)).toMatchObject({
      model: "codex/gpt-6-sol",
      reasoningEffort: "xhigh",
    });
  });

  test("an existing schedule keeps following only when it names no model policy", () => {
    const defaults = { model: "gpt-6-luna", reasoningEffort: "xhigh" as const };
    const following = scheduledTask();
    delete following.agentConfig.model;
    delete following.agentConfig.reasoningEffort;
    const form = formStateFromScheduledTask(following, {
      ...defaults,
      modelFollowsDefault: true,
    });
    expect(form).toMatchObject({
      model: "gpt-6-luna",
      modelFollowsDefault: true,
    });
    expect(agentConfigFromFormState(form, following)).not.toHaveProperty("model");

    const pinned = scheduledTask();
    pinned.agentConfig.model = "openrouter/free";
    const pinnedForm = formStateFromScheduledTask(pinned, {
      ...defaults,
      modelFollowsDefault: true,
    });
    expect(pinnedForm).toMatchObject({
      model: "openrouter/free",
      modelFollowsDefault: false,
    });
    expect(agentConfigFromFormState(pinnedForm, pinned)).toMatchObject({
      model: "openrouter/free",
    });
  });

  test("round-trips a Connected Machine target and never copies it to an existing session", () => {
    const targetSandboxId = "77777777-7777-4777-8777-777777777777";
    const task = scheduledTask();
    task.agentConfig.machineTarget = {
      targetSandboxId,
      workingDir: "/home/me/repos/app",
    };

    const form = formStateFromScheduledTask(task);
    expect(form).toMatchObject({
      executionTarget: "machine",
      machineSandboxId: targetSandboxId,
      workingDir: "/home/me/repos/app",
    });
    expect(agentConfigFromFormState(form, task).machineTarget).toEqual({
      targetSandboxId,
      workingDir: "/home/me/repos/app",
    });

    expect(
      agentConfigFromFormState(
        {
          ...form,
          runMode: "existing_session",
          targetSessionId: "88888888-8888-4888-8888-888888888888",
        },
        task,
      ),
    ).not.toHaveProperty("machineTarget");
  });

  test("new schedules follow the workspace execution default", () => {
    expect(
      newScheduledTaskFormState(false, [], {
        defaultSandboxBackend: "selfhosted",
        defaultMachineSandboxId: "99999999-9999-4999-8999-999999999999",
      }),
    ).toMatchObject({
      executionTarget: "workspace_default",
      sandboxBackend: "",
      machineSandboxId: "99999999-9999-4999-8999-999999999999",
    });
  });

  test("maps clean cadence presets onto the exact supported schedule specs", () => {
    const initial = newScheduledTaskFormState(false);
    const hourly = applyScheduledTaskCadence(initial, "hourly");
    expect(scheduledTaskCadence(hourly)).toBe("hourly");
    expect(scheduleFromFormState(hourly)).toEqual({
      type: "interval",
      everySeconds: 3_600,
    });

    const weekly = applyScheduledTaskCadence(initial, "weekly");
    expect(scheduledTaskCadence(weekly)).toBe("weekly");
    expect(scheduleFromFormState(weekly)).toMatchObject({
      type: "calendar",
      daysOfWeek: ["MONDAY"],
    });

    const interval = applyScheduledTaskCadence(initial, "interval");
    expect(scheduledTaskCadence(interval)).toBe("interval");
    expect(scheduleFromFormState(interval)).toEqual({
      type: "interval",
      everySeconds: 1_800,
    });
  });

  test("round-trips an exact existing-session target without changing cadence", () => {
    const targetSessionId = "55555555-5555-4555-8555-555555555555";
    const intervalTask = scheduledTask();
    intervalTask.runMode = "existing_session";
    intervalTask.targetSessionId = targetSessionId;
    const intervalForm = formStateFromScheduledTask(intervalTask);
    expect(intervalForm.targetSessionId).toBe(targetSessionId);
    expect(intervalForm.intervalMinutes).toBe(60);

    const calendarTask = scheduledTask();
    calendarTask.runMode = "existing_session";
    calendarTask.targetSessionId = targetSessionId;
    calendarTask.schedule = {
      type: "calendar",
      timeZone: "UTC",
      hour: 9,
      minute: 30,
    };
    const calendarForm = formStateFromScheduledTask(calendarTask);
    expect(calendarForm.targetSessionId).toBe(targetSessionId);
    expect(calendarForm.calendarTime).toBe("09:30");
    expect(calendarForm.timeZone).toBe("UTC");
  });

  test("carries the days of a weekly schedule through an untouched edit", () => {
    // The bug this covers: the form state dropped daysOfWeek entirely, so
    // opening Edit on a Mon/Wed/Fri schedule and saving anything at all
    // rewrote it to fire every day.
    const weekly = scheduledTask();
    weekly.schedule = {
      type: "calendar",
      timeZone: "Europe/Oslo",
      hour: 9,
      minute: 5,
      daysOfWeek: ["FRIDAY", "MONDAY", "WEDNESDAY"],
    };
    const weeklyForm = formStateFromScheduledTask(weekly);
    // Canonical Sunday-first order, so an equivalent stored order cannot
    // round-trip into a different-looking spec.
    expect(weeklyForm.calendarDaysOfWeek).toEqual(["MONDAY", "WEDNESDAY", "FRIDAY"]);
    expect(scheduleFromFormState(weeklyForm)).toEqual({
      type: "calendar",
      timeZone: "Europe/Oslo",
      hour: 9,
      minute: 5,
      daysOfWeek: ["MONDAY", "WEDNESDAY", "FRIDAY"],
    });

    // A schedule with no day filter stays filterless: the contract rejects an
    // empty daysOfWeek array, so the field is omitted rather than sent empty.
    const daily = scheduledTask();
    daily.schedule = { type: "calendar", timeZone: "UTC", hour: 0, minute: 0 };
    const dailyForm = formStateFromScheduledTask(daily);
    expect(dailyForm.calendarDaysOfWeek).toEqual([]);
    const dailySpec = scheduleFromFormState(dailyForm);
    expect(dailySpec).toEqual({
      type: "calendar",
      timeZone: "UTC",
      hour: 0,
      minute: 0,
    });
    expect(dailySpec).not.toHaveProperty("daysOfWeek");

    // All seven days is a stored fact of its own and survives as itself rather
    // than being normalized into the filterless form.
    const everyDay = scheduledTask();
    everyDay.schedule = {
      type: "calendar",
      timeZone: "UTC",
      hour: 6,
      minute: 30,
      daysOfWeek: ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"],
    };
    const everyDayForm = formStateFromScheduledTask(everyDay);
    expect(everyDayForm.calendarDaysOfWeek).toHaveLength(7);
    expect(scheduleFromFormState(everyDayForm)).toEqual(everyDay.schedule);

    // Switching a weekly schedule to another cadence carries no day filter into
    // a spec that has no such field.
    expect(scheduleFromFormState({ ...weeklyForm, scheduleType: "interval" })).toEqual({
      type: "interval",
      everySeconds: 3_600,
    });
  });

  test("prefills an explicit recurring editor without copying Slack content", () => {
    const targetSessionId = "55555555-5555-4555-8555-555555555555";
    const form = recurringSessionTaskFormState(targetSessionId, true);

    expect(form).toMatchObject({
      name: "",
      scheduleType: "interval",
      intervalMinutes: 60,
      runMode: "existing_session",
      targetSessionId,
      overlapPolicy: "skip",
      includeOpenGeniTool: true,
      slackBotConnectionId: "",
    });
    expect(form.prompt).not.toContain("Slack message");
  });
});

function scheduledTaskRun(overrides: Partial<ScheduledTaskRun> = {}): ScheduledTaskRun {
  const task = scheduledTask();
  return {
    id: "66666666-6666-4666-8666-666666666666",
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    taskAuthorityRevision: null,
    taskExecutionDigest: null,
    status: "succeeded",
    triggerType: "scheduled",
    scheduledAt: null,
    firedAt: "2024-05-01T09:00:00.000Z",
    sessionId: null,
    triggerEventId: null,
    actionKind: "agent_turn",
    knowledgeSyncRunId: null,
    knowledgeSummary: null,
    completedAt: null,
    error: null,
    createdAt: "2024-05-01T09:00:00.000Z",
    updatedAt: "2024-05-01T09:00:00.000Z",
    ...overrides,
  };
}

describe("scheduled task run rows", () => {
  test("names what started a run, leaving out the usual schedule", () => {
    expect(scheduledTaskRunTriggerLabel("manual")).toBe("Run now");
    expect(scheduledTaskRunTriggerLabel("provider_event")).toBe("Provider event");
    expect(scheduledTaskRunTriggerIsRedundant("scheduled")).toBe(true);
    expect(scheduledTaskRunTriggerIsRedundant("schedule")).toBe(true);
    expect(scheduledTaskRunTriggerIsRedundant("manual")).toBe(false);
  });

  test("tells a missing session apart from one this viewer may not open", () => {
    const linked = scheduledTaskRun({
      sessionId: "77777777-7777-4777-8777-777777777777",
      status: "dispatched",
    });
    expect(scheduledTaskRunSessionAccess(linked, { canReadSessionIds: true })).toBe("open");

    // scheduledTaskRunForGrant nulls sessionId without sessions:control, so a
    // dispatched agent run really did produce a session this viewer cannot open.
    const stripped = scheduledTaskRun({
      sessionId: null,
      status: "dispatched",
    });
    expect(scheduledTaskRunSessionAccess(stripped, { canReadSessionIds: false })).toBe(
      "restricted",
    );
    expect(scheduledTaskRunSessionAccess(stripped, { canReadSessionIds: true })).toBe("none");

    // A run that never dispatched has nothing to link to either way.
    const skipped = scheduledTaskRun({ status: "skipped", sessionId: null });
    expect(scheduledTaskRunSessionAccess(skipped, { canReadSessionIds: false })).toBe("none");
  });
});

describe("malformed scheduled tasks degrade instead of throwing", () => {
  test("survives a task with no action or metadata at all", () => {
    const partial = {
      ...scheduledTask(),
      action: undefined,
      metadata: undefined,
    } as unknown as ScheduledTask;
    expect(scheduledTaskStateLabel(partial)).toMatchObject({
      label: "Active",
      active: true,
    });
  });
});

test("session schedule navigation includes matches beyond the first page", async () => {
  const fixture = scheduledTask();
  const tasks = Array.from({ length: 205 }, (_, i) => ({
    ...fixture,
    id: `task-${i}`,
    status: i === 204 ? ("paused" as const) : ("active" as const),
  }));
  const offsets: number[] = [];
  const result = await loadSessionSchedules(
    {
      listScheduledTasks: async (workspaceId, options = {}) => {
        expect(workspaceId).toBe(fixture.workspaceId);
        expect(options.sessionId).toBe("target-session");
        offsets.push(options.offset ?? 0);
        return tasks.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 100));
      },
    },
    fixture.workspaceId,
    "target-session",
  );
  expect(offsets).toEqual([0, 100, 200]);
  expect(result).toEqual(tasks);
});

describe("scheduled task access in plain words", () => {
  test("names each failing connector and why the run could not use it", () => {
    const failure = {
      serverId: "slack",
      name: "Slack",
      providerDomain: "slack.com",
      reason: "personal_authority_unavailable" as const,
      count: 2,
      firstOccurredAt: "2026-09-17T08:00:05.000Z",
    };
    expect(scheduledTaskAccessFailureText(failure)).toBe(
      "Couldn't use Slack: your personal account is not available to this automation.",
    );
    expect(
      scheduledTaskAccessFailuresText([
        failure,
        { ...failure, serverId: "gmail", name: "Gmail", reason: "expired" },
      ]),
    ).toBe(
      "Couldn't use Slack: your personal account is not available to this automation. Couldn't use Gmail: its connection expired.",
    );
    expect(scheduledTaskAccessFailuresText([])).toBeNull();
    expect(scheduledTaskAccessFailuresText(undefined)).toBeNull();
  });

  test("lists names without an unbounded run-on", () => {
    expect(namedList(["Gmail"])).toBe("Gmail");
    expect(namedList(["Gmail", "Linear"])).toBe("Gmail and Linear");
    expect(namedList(["Gmail", "Linear", "Notion", "PostHog", "Grafana"])).toBe(
      "Gmail, Linear, Notion and 2 more",
    );
  });

  test("says what an access refresh would change, most urgent first", () => {
    expect(
      scheduledTaskPolicyDriftLines({
        missingConnectors: [{ id: "gmail", name: "Gmail" }],
        unavailableConnectors: [{ id: "old-crm", name: "old-crm" }],
        missingOpenGeniTools: ["browser_read", "browser_screenshot"],
        unavailableAccounts: [{ id: "slack", name: "Slack" }],
        canRefresh: true,
      }),
    ).toEqual([
      "The account pinned for Slack can no longer be used, so runs go ahead without Slack.",
      "New automations in this workspace also get Gmail; this one does not.",
      "2 newer Opengeni tools are not available to it: browser read and browser screenshot.",
      "old-crm is no longer set up in this workspace and will be removed.",
    ]);
    expect(scheduledTaskPolicyDriftLines(null)).toEqual([]);
    expect(scheduledTaskPolicyDriftLines(undefined)).toEqual([]);
  });

  test("says a blocked account once when a louder notice already names it", () => {
    const drift = {
      missingConnectors: [],
      unavailableConnectors: [],
      missingOpenGeniTools: [],
      unavailableAccounts: [
        { id: "slack", name: "Slack" },
        { id: "gmail", name: "Gmail" },
      ],
      canRefresh: true,
    };
    expect(scheduledTaskUnavailableAccountsText(drift.unavailableAccounts)).toBe(
      "The account pinned for Slack and Gmail can no longer be used, so runs go ahead without Slack and Gmail.",
    );
    expect(
      scheduledTaskUnavailableAccountsText(drift.unavailableAccounts, {
        skipsRuns: true,
      }),
    ).toBe("The account pinned for Slack and Gmail can no longer be used, so runs are skipped.");
    expect(scheduledTaskUnavailableAccountsText([])).toBeNull();
    expect(scheduledTaskPolicyDriftLines(drift, { omitUnavailableAccounts: true })).toEqual([]);
  });

  test("hides only the defaults the owner kept off, and only for the task head they saw", () => {
    const drift = {
      missingConnectors: [
        { id: "gmail", name: "Gmail" },
        { id: "notion", name: "Notion" },
      ],
      unavailableConnectors: [],
      missingOpenGeniTools: ["browser_read" as const],
      unavailableAccounts: [],
      canRefresh: true,
    };
    const head = "a".repeat(64);
    const dismissal = {
      executionDigest: head,
      connectors: ["gmail"],
      openGeniTools: [],
    };
    expect(visibleScheduledTaskPolicyDrift(drift, dismissal, head)).toEqual({
      ...drift,
      missingConnectors: [{ id: "notion", name: "Notion" }],
    });
    // Everything dismissed: nothing left to show.
    expect(
      visibleScheduledTaskPolicyDrift(
        drift,
        {
          executionDigest: head,
          connectors: ["gmail", "notion"],
          openGeniTools: ["browser_read"],
        },
        head,
      ),
    ).toBeNull();
    // A broken account is never hidden by a dismissal.
    const blocked = {
      ...drift,
      unavailableAccounts: [{ id: "slack", name: "Slack" }],
    };
    expect(
      visibleScheduledTaskPolicyDrift(
        blocked,
        {
          executionDigest: head,
          connectors: ["gmail", "notion"],
          openGeniTools: ["browser_read"],
        },
        head,
      ),
    ).toMatchObject({
      missingConnectors: [],
      unavailableAccounts: [{ id: "slack" }],
    });
    // A dismissal made for another task head no longer applies.
    expect(visibleScheduledTaskPolicyDrift(drift, dismissal, "b".repeat(64))).toBe(drift);
    expect(visibleScheduledTaskPolicyDrift(null, dismissal, head)).toBeNull();
    expect(scheduledTaskDriftIsDismissible(drift)).toBe(true);
    expect(
      scheduledTaskDriftIsDismissible({
        ...blocked,
        missingConnectors: [],
        missingOpenGeniTools: [],
      }),
    ).toBe(false);
  });
});

describe("scheduledTaskAwaitingHumanText", () => {
  test("says when the latest run waits on a person and when the timeout answers", () => {
    expect(scheduledTaskAwaitingHumanText(null)).toBeNull();
    expect(
      scheduledTaskAwaitingHumanText({
        since: "2026-09-29T08:00:00.000Z",
        expiresAt: null,
      }),
    ).toBe("The latest run is waiting for a person to approve a tool or answer a question.");
    expect(
      scheduledTaskAwaitingHumanText({
        since: "2026-09-29T08:00:00.000Z",
        expiresAt: "2026-09-29T09:00:00.000Z",
      }),
    ).toContain("the scheduler rejects it automatically");
  });
});

test("workspace execution defaults round-trip without a stale pinned target", () => {
  const task = scheduledTask();
  task.agentConfig.executionTarget = "workspace_default";
  const form = formStateFromScheduledTask(task);
  expect(form.executionTarget).toBe("workspace_default");
  expect(agentConfigFromFormState(form, task)).toMatchObject({
    executionTarget: "workspace_default",
  });
  const pinned = agentConfigFromFormState(
    { ...form, executionTarget: "managed", sandboxBackend: "docker" },
    task,
  );
  expect(pinned.sandboxBackend).toBe("docker");
  expect(pinned).not.toHaveProperty("executionTarget");
  const inherited = agentConfigFromFormState({ ...form, runMode: "existing_session" }, task);
  expect(inherited).not.toHaveProperty("executionTarget");
});
