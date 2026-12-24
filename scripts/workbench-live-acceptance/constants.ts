import { NUMERIC_PERFORMANCE_BUDGETS } from "../workbench-acceptance-contract";

export const WORKBENCH_CANARY_PERMISSIONS = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "files:read",
  "files:write",
  "stream:view",
  "stream:acknowledge",
  "terminal:attach",
] as const;

export const OBSERVABILITY_PROBE_PERMISSIONS = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
] as const;

export const SETTLED = new Set(["idle", "failed", "error", "cancelled"]);

export const CHANNEL_A_PATH = /\/sessions\/[^/]+\/(?:fs|git|terminal)\//;

export const CAPTURE_FILE_PATH = /\/sessions\/[^/]+\/workspace\/capture\/file$/;

export const OPTIONAL_ANALYTICS_CHUNK_PATH = /^\/assets\/analytics-consent-[A-Za-z0-9_-]+\.js$/;

export const MANAGED_SESSION_PATH = /^\/v1\/auth\/get-session$/;

export const WORKSPACE_SURFACE_SELECTOR = "[data-workspace-surface]";

export const CHANGES_LAYOUT_SELECTOR = "[data-workbench-changes-layout]";

export const PANEL_TOOL_CURRENT_SELECTOR = "[data-dock-tool-current]";

export const SANDBOX_FILES_VIEWER_SELECTOR = "#sandbox-files-viewer";

export const FILE_TREE_READY_SELECTOR =
  '[role="tree"][aria-activedescendant]:not([aria-activedescendant=""])';

export const FILE_TREE_MAX_NAVIGATION_STEPS = 4_096;

export const FILE_TREE_MAX_DIAGNOSTIC_ROWS = 8;

export const FILE_TREE_DIAGNOSTIC_FIELD_LENGTH = 80;

export const TERMINAL_SELECTOR = "[data-opengeni-terminal]";

export const INTERACTIVE_TERMINAL_SELECTOR =
  '[data-opengeni-terminal][data-opengeni-terminal-status="open"]' +
  '[data-opengeni-terminal-interactive="true"]';

export const CAPTURE_API_P95_MS = maximumMillisecondBudget(
  "performance.capture-api-response",
  "p95",
);

export const CAPTURE_USABLE_WORKBENCH_P95_MS = maximumMillisecondBudget(
  "performance.capture-usable-workbench",
  "p95",
);

export const CONTROL_CANCELLATION_WORST_MS = maximumMillisecondBudget(
  "performance.control-cancellation",
  "worst",
);

/**
 * From sending a control fixture prompt to its running command's marker: one
 * model step plus the command's two-second yield. A slower start means the
 * fixture is not being run as instructed (for example without `background`,
 * which the runtime then holds for its 60-second finish floor), and the
 * repetitions could not finish inside the control budget anyway.
 */
export const CONTROL_FIXTURE_READY_MS = 45_000;

/** How long the hostile Pause fixture sleeps after printing its ready marker
 * before it writes its zombie artifact. Pause marks an adopted background
 * command stopping and the sandbox lease reaper ends its process group on its
 * next sweep (every 30 s by default, plus the sweep's own work), so the window
 * must cover the time to click Pause plus one reaper period with room to
 * spare. A shorter window would race the reaper instead of testing Pause. */
export const PAUSE_FIXTURE_DELAYED_WRITE_SECONDS = 120;

/** Zombie probes after Pause run only once the fixture's delayed write would
 * have happened, plus this margin, so a process Pause failed to stop is caught
 * by the first probe instead of slipping past it. */
export const PAUSE_ZOMBIE_PROBE_MARGIN_MS = 5_000;

/** Default wall-clock budget for every Steer repetition plus the final Pause. */
export const DEFAULT_CONTROL_BUDGET_MS = 25 * 60_000;

/** How often a long wait reports that it is still waiting. */
export const WAIT_PROGRESS_INTERVAL_MS = 15_000;

function maximumMillisecondBudget(requirementId: string, statistic: "p95" | "worst"): number {
  const budget = NUMERIC_PERFORMANCE_BUDGETS[requirementId];
  if (
    !budget ||
    budget.direction !== "maximum" ||
    budget.unit !== "ms" ||
    budget.statistic !== statistic
  ) {
    throw new Error(`missing maximum millisecond budget for ${requirementId}`);
  }
  return budget.limit;
}
