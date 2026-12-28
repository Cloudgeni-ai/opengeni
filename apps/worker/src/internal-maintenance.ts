import { temporalConnectionOptions, type Settings } from "@opengeni/config";
import {
  SESSION_WORKFLOW_WAKE_DISPATCH_REQUESTED_SIGNAL,
  SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS,
  SESSION_WORKFLOW_WAKE_DISPATCHER_SCHEDULE_ID,
  SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_ID,
  SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_TYPE,
} from "@opengeni/core";
import {
  type AgentTaskScope,
  agentTaskSearchesAvailable,
  automaticSessionTitleFanoutDue,
  automationRunCounterCompactionDue,
  compactAutomationRunCounters,
  evaluateBillingCreditAlerts,
  insightsUsageChargeRollupMaintenanceAvailable,
  listBillingCreditAlertAccounts,
  maintainInsightsUsageChargeRollups,
  maintainWorkspaceAllowances,
  maintainActivityHours,
  browserDeadlineCheckpointDue,
  checkUsageAllowanceBalances,
  decisionCardAssumptionsAvailable,
  type DueDecisionCard,
  knowledgeIndexDue,
  knowledgeSearchWindowPruneAvailable,
  listAgentTaskSearches,
  listDueDecisionCards,
  maintainSubscriptionPlans,
  pruneKnowledgeSearchWindows,
  sandboxIdleCheckpointDue,
  sandboxLeaseReaperDue,
  sandboxMaintenanceDue,
  searchAndSendAgentTaskNews,
  sessionWorkflowWakesDue,
  settleDueDecisionCard,
  siteAuthMaintenanceDue,
  subscriptionPoolNoticesAvailable,
  sweepSubscriptionPoolNotices,
  subscriptionPlanMaintenanceDue,
  subscriptionUsageHistoryPruneDue,
  pruneSubscriptionUsageHistory,
  usageAllowanceBalanceCheckAvailable,
  workspacePauseTimerDue,
  type Database,
  type UsageAllowanceBalanceState,
} from "@opengeni/db";
import type { DocumentServices } from "@opengeni/documents";
import { type EventBus, publishDurableSessionEvents } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import {
  Connection,
  ScheduleNotFoundError,
  Client as TemporalClient,
  WorkflowExecutionAlreadyStartedError,
} from "@temporalio/client";
import {
  startMaintenanceCadences,
  type MaintenanceCadence,
  type MaintenanceCadences,
  type MaintenanceStartResult,
} from "./maintenance-cadence";
import {
  BROWSER_DEADLINE_CHECKPOINT_SWEEP_ID,
  browserDeadlineCheckpointTaskQueue,
} from "./browser-deadline-checkpoint-contract";
import {
  SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID,
  SANDBOX_REAPER_V2_WORKFLOW_ID,
  sandboxLifecycleTaskQueue,
} from "./sandbox-reaper-contract";
import { recordKnowledgeIndexDueGauge } from "./observability-metrics/knowledge-index";
import { assertSandboxReaperActivityTimeout } from "./sandbox-reaper-timeout";
import { sandboxArchiveRetirementMayHaveWork } from "./sandbox-archive-retirement";
import type { TelemetryScheduler } from "./telemetry-scheduler";
import { errorMessage } from "@opengeni/contracts/values";

export const KNOWLEDGE_INDEXING_SCHEDULE_ID = "opengeni-knowledge-indexing";
export const KNOWLEDGE_INDEXING_WORKFLOW_ID = "opengeni-knowledge-indexing";
export const KNOWLEDGE_INDEXING_PERIOD_MS = 15_000;
export const SITE_AUTH_MAINTENANCE_SCHEDULE_ID = "opengeni-site-auth-maintenance";
export const SITE_AUTH_MAINTENANCE_WORKFLOW_ID = "opengeni-site-auth-maintenance";
/** Matches the minimum public site-auth health policy interval. */
export const SITE_AUTH_MAINTENANCE_PERIOD_MS = 60 * 1_000;
/** The Schedule earlier releases used to drive the sandbox lease reaper. */
export const SANDBOX_REAPER_SCHEDULE_ID = "opengeni-sandbox-lease-reaper";
/** Small bounded DB-only pass; no Temporal execution for plan maintenance. */
export const SUBSCRIPTION_PLAN_MAINTENANCE_PERIOD_MS = 60_000;
/** How often one process checks whether a subscription pool is about to run out. */
export const SUBSCRIPTION_POOL_NOTICE_PERIOD_MS = 10 * 60_000;
/** Spend's charge queues are folded within a few seconds of a charge. */
export const INSIGHTS_USAGE_CHARGE_FOLD_PERIOD_MS = 5_000;
/** Each tick folds and backfills for at most this long, so ticks stay short. */
export const INSIGHTS_USAGE_CHARGE_FOLD_BUDGET_MS = 3_000;
/**
 * Allowance debits are queued (2020) and folded into the counters here, then
 * maintained (rollover, notifications). Reads add the queue, so admission
 * never waits for this; it bounds the backlog and notification delay.
 */
export const USAGE_ALLOWANCE_FOLD_PERIOD_MS = 1_000;
/**
 * How often a control worker reads the age of the allowance queue and the
 * state of the balance check, and carries on the check's hourly round.
 */
export const USAGE_ALLOWANCE_BALANCE_CHECK_PERIOD_MS = 30_000;

/** How late a decision card may close after the time its agent named. */
export const DECISION_CARD_ASSUMPTIONS_PERIOD_MS = 10_000;
const DECISION_CARD_ASSUMPTIONS_PER_TICK = 100;

/** How soon after a task or its chat has changed a search for who must hear of it starts. */
export const AGENT_TASK_NEWS_PERIOD_MS = 1_000;
const AGENT_TASK_SEARCHES_PER_TICK = 100;
/** Expired Knowledge search windows are deleted within this long of expiring. */
export const KNOWLEDGE_SEARCH_WINDOW_SWEEP_PERIOD_MS = 10 * 60_000;

export const INTERNAL_MAINTENANCE_JOBS = [
  "session-workflow-wake-dispatcher",
  "session-workflow-wake-maintenance",
  "knowledge-indexing",
  "site-auth-maintenance",
  "sandbox-lease-reaper",
  "sandbox-idle-checkpoint",
  "browser-deadline-checkpoint",
  "subscription-plan-maintenance",
  "subscription-usage-retention",
  "billing-credit-alerts",
  "subscription-pool-notices",
  "automation-run-counter-compaction",
  "insights-usage-charge-fold",
  "usage-allowance-fold",
  "usage-allowance-balance-check",
  "insights-activity-hours",
  "decision-card-assumptions",
  "agent-task-news",
  "knowledge-search-window-sweep",
] as const;
export type InternalMaintenanceJob = (typeof INTERNAL_MAINTENANCE_JOBS)[number];

/** Schedules that earlier releases created for these jobs. A paused Schedule
 * still runs its scheduler workflow on every tick, so they are deleted. */
const LEGACY_SCHEDULE_IDS: Partial<Record<InternalMaintenanceJob, string>> = {
  "session-workflow-wake-dispatcher": SESSION_WORKFLOW_WAKE_DISPATCHER_SCHEDULE_ID,
  "knowledge-indexing": KNOWLEDGE_INDEXING_SCHEDULE_ID,
  "site-auth-maintenance": SITE_AUTH_MAINTENANCE_SCHEDULE_ID,
  // The old reaper Schedule fired a router workflow that started the drain
  // inventory, both checkpoint sweeps and the maintenance child on every tick.
  "sandbox-lease-reaper": SANDBOX_REAPER_SCHEDULE_ID,
};

export type WorkflowStarter = Pick<TemporalClient["workflow"], "start" | "signalWithStart">;
type ScheduleDeleter = { getHandle(id: string): { delete(): Promise<void> } };

/** Start a fixed-id maintenance workflow unless one is already running; the
 * running sweep's own claims cover whatever this tick saw. */
export async function startMaintenanceWorkflowOnce(
  workflow: WorkflowStarter,
  input: { workflowType: string; workflowId: string; taskQueue: string },
): Promise<MaintenanceStartResult> {
  try {
    await workflow.start(input.workflowType, {
      taskQueue: input.taskQueue,
      workflowId: input.workflowId,
      workflowIdReusePolicy: "ALLOW_DUPLICATE",
      args: [],
    });
    return "started";
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return "already_running";
    throw error;
  }
}

/** Remove the per-tick Schedules this release replaces. Absent is success. */
export async function deleteLegacyMaintenanceSchedules(
  schedule: ScheduleDeleter,
  jobs: readonly InternalMaintenanceJob[],
  observability: Observability,
): Promise<void> {
  for (const job of jobs) {
    const scheduleId = LEGACY_SCHEDULE_IDS[job];
    if (!scheduleId) continue;
    try {
      await schedule.getHandle(scheduleId).delete();
      observability.info(
        "Deleted a per-tick maintenance Schedule replaced by a work-checked cadence",
        {
          job,
          scheduleId,
        },
      );
    } catch (error) {
      if (!(error instanceof ScheduleNotFoundError)) throw error;
    }
  }
}

/**
 * What the control worker logs, once, when no credential can sign a document
 * embedding request: the state is a configuration gap, not a provider failure.
 */
export const KNOWLEDGE_EMBEDDING_UNCONFIGURED_MESSAGE =
  "Knowledge indexing is idle: no document embedding credential is configured. No text is sent to an embedding provider, and Knowledge and tool search match keywords only. Set OPENGENI_DOCUMENT_EMBEDDING_API_KEY (with OPENGENI_DOCUMENT_EMBEDDING_BASE_URL unless the provider is OpenAI's public API), or OPENGENI_DOCUMENT_EMBEDDING_AUTH=deployment_identity with OPENGENI_DOCUMENT_EMBEDDING_BASE_URL for Azure OpenAI.";

/** Where a remote embedder sends text, without credentials or a query string; null for a local one. */
function embeddingDestination(embedder: { local?: boolean; endpoint?: string }): string | null {
  if (embedder.local === true || !embedder.endpoint) return null;
  try {
    const url = new URL(embedder.endpoint);
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

// 10 s is a bucket bound: OpenGeniUsageAllowanceFoldSlow compares with it.
const USAGE_ALLOWANCE_FOLD_DURATION_BUCKETS = [0.005, 0.025, 0.1, 0.5, 1, 2.5, 5, 10, 30, 60];

function reportUsageAllowanceRoundAge(observability: Observability, seconds: number): void {
  observability.setGauge({
    name: "opengeni_usage_allowance_balance_round_age_seconds",
    help: "Time since every allowance balance was last checked against the credit ledger.",
    value: seconds,
  });
}

/**
 * The state is the deployment's, read from the database, so every control
 * worker exports the same values and alerts take their maximum.
 */
export function reportUsageAllowanceBalances(
  observability: Observability,
  state: UsageAllowanceBalanceState,
): void {
  observability.setGauge({
    name: "opengeni_usage_allowance_oldest_pending_seconds",
    help: "Age of the oldest allowance usage not folded into its balance yet; 0 with none.",
    value: state.oldestPendingSeconds,
  });
  observability.setGauge({
    name: "opengeni_usage_allowance_drifted_workspaces",
    help: "Workspaces whose allowance balance did not match the credit ledger when last checked.",
    value: state.drifted,
  });
  observability.setGauge({
    name: "opengeni_usage_allowance_drift_micros",
    help: "How far those balances are from the ledger in all, in USD micros.",
    value: state.driftMicros,
  });
  if (state.roundAgeSeconds !== null) {
    reportUsageAllowanceRoundAge(observability, state.roundAgeSeconds);
  }
  for (const drift of state.found) {
    observability.error("Allowance balance does not match the credit ledger", { ...drift });
  }
  if (state.failed > 0) {
    observability.warn("Allowance balances of some organizations could not be checked", {
      organizations: state.failed,
    });
  }
}

/**
 * Build the work-checked cadences for the deployment-wide dispatchers. Each
 * tick runs one cheap read-only check and touches Temporal only when the check
 * may find work, so an idle deployment writes no workflow history at all.
 */
export async function internalMaintenanceCadences(input: {
  settings: Settings;
  observability: Observability;
  db: Database;
  workflow: WorkflowStarter;
  /** Tells open clients what a job wrote in a chat; without it they read it on their next catch-up. */
  bus?: EventBus | undefined;
  documentServices?: DocumentServices;
  jobs?: readonly InternalMaintenanceJob[];
}): Promise<MaintenanceCadence[]> {
  const { settings, observability, db, workflow } = input;
  const jobs = new Set(input.jobs ?? INTERNAL_MAINTENANCE_JOBS);
  const taskQueue = settings.temporalTaskQueue;
  const cadences: MaintenanceCadence[] = [];
  if (jobs.has("usage-allowance-fold")) {
    cadences.push({
      job: "usage-allowance-fold",
      periodMs: USAGE_ALLOWANCE_FOLD_PERIOD_MS,
      // The definer returns at once when nothing is queued or due.
      hasWork: async () => true,
      start: async () => {
        const startedAt = performance.now();
        try {
          await maintainWorkspaceAllowances(db, { limit: 100 });
        } finally {
          // Failed passes too: one that ran into its timeout was the slowest.
          observability.observeHistogram({
            name: "opengeni_usage_allowance_fold_duration_seconds",
            help: "Duration of one pass that folds queued allowance usage into the balances.",
            buckets: USAGE_ALLOWANCE_FOLD_DURATION_BUCKETS,
            value: (performance.now() - startedAt) / 1_000,
          });
        }
        return "started";
      },
    });
  }
  if (jobs.has("decision-card-assumptions")) {
    // Until a release grants the list (DEFERRED_RUNTIME_PRIVATE_ROUTINES), a
    // card closes without an answer only when its agent says so.
    // The list also has decisions that still wait where cards were turned off.
    let available = false;
    let due: DueDecisionCard[] = [];
    cadences.push({
      job: "decision-card-assumptions",
      periodMs: DECISION_CARD_ASSUMPTIONS_PERIOD_MS,
      hasWork: async () => {
        available ||= await decisionCardAssumptionsAvailable(db);
        due = available ? await listDueDecisionCards(db, DECISION_CARD_ASSUMPTIONS_PER_TICK) : [];
        return due.length > 0;
      },
      start: async () => {
        for (const card of due) {
          try {
            const events = await settleDueDecisionCard(db, card);
            if (input.bus && events && events.length > 0) {
              await publishDurableSessionEvents(
                input.bus,
                card.workspaceId,
                card.sessionId,
                events,
              );
            }
          } catch (error) {
            // One chat's trouble must not hold back the others; the next tick tries again.
            observability.warn("A decision card could not be closed", {
              workspaceId: card.workspaceId,
              sessionId: card.sessionId,
              cardId: card.cardId,
              error: errorMessage(error),
            });
          }
        }
        return "started";
      },
    });
  }
  if (jobs.has("agent-task-news")) {
    // Until a release grants the list (DEFERRED_RUNTIME_PRIVATE_ROUTINES), no
    // chat hears of a task. The list has only workspaces with tasks turned on.
    let available = false;
    let due: AgentTaskScope[] = [];
    cadences.push({
      job: "agent-task-news",
      periodMs: AGENT_TASK_NEWS_PERIOD_MS,
      hasWork: async () => {
        available ||= await agentTaskSearchesAvailable(db);
        due = available ? await listAgentTaskSearches(db, AGENT_TASK_SEARCHES_PER_TICK) : [];
        return due.length > 0;
      },
      start: async () => {
        for (const scope of due) {
          const warn = (sessionId: string | null, error: unknown) =>
            observability.warn("News of agent tasks could not be sent", {
              workspaceId: scope.workspaceId,
              ...(sessionId === null ? {} : { sessionId }),
              error: errorMessage(error),
            });
          try {
            await searchAndSendAgentTaskNews(db, scope, warn);
          } catch (error) {
            // One workspace's trouble must not hold back the others. What wasn't
            // sent is found again by the next search.
            warn(null, error);
          }
        }
        return "started";
      },
    });
  }
  if (jobs.has("usage-allowance-balance-check")) {
    // Nothing to do until a release grants the definer
    // (DEFERRED_RUNTIME_PRIVATE_ROUTINES).
    let available = false;
    // A check that throws reports nothing itself, so its age keeps growing here.
    let completedAt: number | null = null;
    cadences.push({
      job: "usage-allowance-balance-check",
      periodMs: USAGE_ALLOWANCE_BALANCE_CHECK_PERIOD_MS,
      hasWork: async () => {
        available ||= await usageAllowanceBalanceCheckAvailable(db);
        return available;
      },
      start: async () => {
        completedAt ??= Date.now();
        let state: UsageAllowanceBalanceState;
        try {
          state = await checkUsageAllowanceBalances(db);
        } catch (error) {
          reportUsageAllowanceRoundAge(observability, (Date.now() - completedAt) / 1_000);
          throw error;
        }
        if (state.roundAgeSeconds !== null) {
          completedAt = Date.now() - state.roundAgeSeconds * 1_000;
        }
        reportUsageAllowanceBalances(observability, state);
        return "started";
      },
    });
  }
  if (jobs.has("insights-usage-charge-fold")) {
    // Until a release grants the definer (DEFERRED_RUNTIME_PRIVATE_ROUTINES),
    // there is nothing this process can do: Spend reads the debits.
    let available = false;
    cadences.push({
      job: "insights-usage-charge-fold",
      periodMs: INSIGHTS_USAGE_CHARGE_FOLD_PERIOD_MS,
      hasWork: async () => {
        available ||= await insightsUsageChargeRollupMaintenanceAvailable(db);
        return available;
      },
      start: async () => {
        await maintainInsightsUsageChargeRollups(db, {
          budgetMs: INSIGHTS_USAGE_CHARGE_FOLD_BUDGET_MS,
        });
        return "started";
      },
    });
  }
  if (jobs.has("insights-activity-hours")) {
    // The definer itself does the indexed due check. A separate probe would
    // need a second grant for the private queue. This job never calls Temporal.
    cadences.push({
      job: "insights-activity-hours",
      periodMs: 15_000,
      hasWork: async () => true,
      start: async () => {
        await maintainActivityHours(db);
        return "started";
      },
    });
  }
  if (jobs.has("knowledge-search-window-sweep")) {
    // Dormant until a release creates and grants the prune routine
    // (DEFERRED_RUNTIME_PRIVATE_ROUTINES). Checked on every tick: a migration
    // grants it, and a rolled-back release's role provisioning revokes it,
    // while this process runs. Each change is reported once.
    let available: boolean | undefined;
    cadences.push({
      job: "knowledge-search-window-sweep",
      periodMs: KNOWLEDGE_SEARCH_WINDOW_SWEEP_PERIOD_MS,
      hasWork: async () => {
        const now = await knowledgeSearchWindowPruneAvailable(db);
        if (now !== available) {
          observability.info(
            now
              ? "Knowledge search window sweep is available"
              : "Knowledge search window sweep is unavailable: its routine is not granted",
          );
          available = now;
        }
        return now;
      },
      start: async () => {
        await pruneKnowledgeSearchWindows(db);
        return "started";
      },
    });
  }
  if (jobs.has("automation-run-counter-compaction")) {
    cadences.push({
      job: "automation-run-counter-compaction",
      periodMs: 60_000,
      hasWork: async () => await automationRunCounterCompactionDue(db),
      start: async () => {
        await compactAutomationRunCounters(db);
        return "started";
      },
    });
  }
  if (jobs.has("billing-credit-alerts")) {
    let cursor: string | null = null;
    let accounts: string[] = [];
    cadences.push({
      job: "billing-credit-alerts",
      periodMs: 60_000,
      hasWork: async () => {
        accounts = await listBillingCreditAlertAccounts(db, cursor);
        if (accounts.length === 0) cursor = null;
        return accounts.length > 0;
      },
      start: async () => {
        for (const accountId of accounts) {
          try {
            await evaluateBillingCreditAlerts(db, accountId);
          } catch (error) {
            observability.warn("Credit alert evaluation failed", {
              accountId,
              error: errorMessage(error),
            });
          }
          cursor = accountId;
        }
        if (accounts.length < 50) cursor = null;
        return "started";
      },
    });
  }
  if (jobs.has("subscription-pool-notices")) {
    // Until a release grants the routines (DEFERRED_RUNTIME_PRIVATE_ROUTINES),
    // there is nothing this process can do.
    let available = false;
    cadences.push({
      job: "subscription-pool-notices",
      // Every process asks each minute; the claim lets one check per period.
      periodMs: 60_000,
      hasWork: async () => {
        available ||= await subscriptionPoolNoticesAvailable(db);
        return available;
      },
      start: async () => {
        await sweepSubscriptionPoolNotices(db, {
          periodSeconds: SUBSCRIPTION_POOL_NOTICE_PERIOD_MS / 1_000,
          providers: settings.claudeSubscriptionEnabled ? ["codex", "claude"] : ["codex"],
          onError: (error, accountId) =>
            observability.warn("Subscription pool notice check failed", {
              accountId,
              error: errorMessage(error),
            }),
        });
        return "started";
      },
    });
  }
  if (jobs.has("subscription-usage-retention")) {
    cadences.push({
      job: "subscription-usage-retention",
      periodMs: 60_000,
      hasWork: async () => await subscriptionUsageHistoryPruneDue(db),
      start: async () => {
        await pruneSubscriptionUsageHistory(db);
        return "started";
      },
    });
  }
  if (settings.subscriptionPlansEnabled && jobs.has("subscription-plan-maintenance")) {
    cadences.push({
      job: "subscription-plan-maintenance",
      periodMs: SUBSCRIPTION_PLAN_MAINTENANCE_PERIOD_MS,
      hasWork: async () => await subscriptionPlanMaintenanceDue(db),
      start: async () => {
        const result = await maintainSubscriptionPlans(db, {
          onError: (error, accountId) =>
            observability.warn("Subscription plan maintenance account failed", {
              accountId,
              error: errorMessage(error),
            }),
        });
        if (result.failedAccounts > 0)
          throw new Error(`${result.failedAccounts} subscription plan maintenance accounts failed`);
        return "started";
      },
    });
  }
  if (jobs.has("session-workflow-wake-dispatcher")) {
    cadences.push({
      job: "session-workflow-wake-dispatcher",
      periodMs: SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS,
      hasWork: async () => await sessionWorkflowWakesDue(db),
      start: async () => {
        await workflow.signalWithStart(SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_TYPE, {
          taskQueue,
          workflowId: SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_ID,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [],
          signal: SESSION_WORKFLOW_WAKE_DISPATCH_REQUESTED_SIGNAL,
        });
        return "started";
      },
    });
  }
  if (jobs.has("session-workflow-wake-maintenance")) {
    const { repairMissedSessionWorkflowWakes } = await import("./activities/parent-wake");
    cadences.push({
      job: "session-workflow-wake-maintenance",
      periodMs: SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS,
      hasWork: async () => {
        // Discovery may be slow or blocked; it is not on the delivery path.
        // Repaired wakes are picked up by the independent delivery cadence.
        await repairMissedSessionWorkflowWakes({ db, observability, settings });
        return (await workspacePauseTimerDue(db)) || (await automaticSessionTitleFanoutDue(db));
      },
      start: async () =>
        await startMaintenanceWorkflowOnce(workflow, {
          taskQueue,
          workflowType: "sessionWorkflowWakeMaintenanceWorkflow",
          workflowId: "opengeni-session-workflow-wake-maintenance",
        }),
    });
  }
  if (jobs.has("knowledge-indexing")) {
    let embedding:
      | Promise<{
          model: string;
          dimensions: number;
          available: boolean;
          destination: string | null;
        }>
      | undefined;
    let embeddingReported = false;
    const resolveEmbedding = async () => {
      const services =
        input.documentServices ??
        (await import("@opengeni/documents")).createDocumentServices(settings);
      return {
        model: services.embedder.model,
        dimensions: services.embedder.dimensions,
        available: services.embedder.available !== false,
        destination: embeddingDestination(services.embedder),
      };
    };
    cadences.push({
      job: "knowledge-indexing",
      periodMs: KNOWLEDGE_INDEXING_PERIOD_MS,
      hasWork: async () => {
        embedding ??= resolveEmbedding().catch((error) => {
          embedding = undefined;
          throw error;
        });
        const current = await embedding;
        // Without an embedding credential every batch fails before reaching the
        // provider, so queued jobs are not work this process can do. They stay
        // queued and index once the deployment configures a credential.
        if (!current.available) {
          if (!embeddingReported) {
            embeddingReported = true;
            observability.warn(KNOWLEDGE_EMBEDDING_UNCONFIGURED_MESSAGE, {
              job: "knowledge-indexing",
              model: current.model,
            });
          }
          return false;
        }
        // Say once where Knowledge text is sent, so an operator can check it
        // is the provider they meant (a local embedder sends nothing).
        if (!embeddingReported && current.destination) {
          embeddingReported = true;
          observability.info("Knowledge text is embedded by a remote provider", {
            job: "knowledge-indexing",
            model: current.model,
            endpoint: current.destination,
          });
        }
        const due = await knowledgeIndexDue(db, current);
        recordKnowledgeIndexDueGauge(observability, due);
        return due;
      },
      start: async () =>
        await startMaintenanceWorkflowOnce(workflow, {
          workflowType: "knowledgeIndexingWorkflow",
          workflowId: KNOWLEDGE_INDEXING_WORKFLOW_ID,
          taskQueue,
        }),
    });
  }
  if (jobs.has("site-auth-maintenance")) {
    const { SITE_AUTH_MAINTENANCE_CLAIM_TIMEOUT_MS } =
      await import("./activities/site-auth-maintenance");
    cadences.push({
      job: "site-auth-maintenance",
      periodMs: SITE_AUTH_MAINTENANCE_PERIOD_MS,
      hasWork: async () =>
        await siteAuthMaintenanceDue(db, {
          claimTimeoutMs: SITE_AUTH_MAINTENANCE_CLAIM_TIMEOUT_MS,
        }),
      start: async () =>
        await startMaintenanceWorkflowOnce(workflow, {
          workflowType: "siteAuthMaintenanceWorkflow",
          workflowId: SITE_AUTH_MAINTENANCE_WORKFLOW_ID,
          taskQueue,
        }),
    });
  }
  const sandboxJobs = (
    ["sandbox-lease-reaper", "sandbox-idle-checkpoint", "browser-deadline-checkpoint"] as const
  ).filter((job) => jobs.has(job));
  if (sandboxJobs.length > 0) {
    // The same period the old reaper Schedule used, so the boot invariants
    // (reaper period below the viewer holder TTL, and with the idle grace
    // below the provider lifetime) hold for every sandbox cadence.
    assertSandboxReaperActivityTimeout(settings);
    const periodMs = settings.sandboxLeaseReaperPeriodMs;
    const lifecycleQueue = sandboxLifecycleTaskQueue(taskQueue);
    const sandbox = await import("./activities/sandbox-lease");
    if (jobs.has("sandbox-lease-reaper")) {
      const { SANDBOX_CHECKPOINT_GC_CLAIM_TTL_MS } = sandbox;
      cadences.push({
        job: "sandbox-lease-reaper",
        periodMs,
        // The drain inventory and its maintenance pass act only on warm or held
        // leases, due reconciliation rows, or (with Modal) boxes still running in
        // the provider app. With none of those, the tick only refreshes the
        // pass's read-only gauges in this process.
        hasWork: async () => {
          if (
            (await sandboxLeaseReaperDue(db)) ||
            (await sandboxMaintenanceDue(db, {
              checkpointArtifactClaimTtlMs: SANDBOX_CHECKPOINT_GC_CLAIM_TTL_MS,
            })) ||
            (await sandbox.modalOrphanSweepMayHaveWork({ settings, observability }))
          ) {
            return true;
          }
          if (sandboxArchiveRetirementMayHaveWork(settings)) return true;
          await sandbox.refreshIdleSandboxReaperProjections({ db, settings, observability });
          return false;
        },
        start: async () =>
          await startMaintenanceWorkflowOnce(workflow, {
            workflowType: "sandboxReaperWorkflowV2",
            workflowId: SANDBOX_REAPER_V2_WORKFLOW_ID,
            taskQueue: lifecycleQueue,
          }),
      });
    }
    if (jobs.has("sandbox-idle-checkpoint")) {
      cadences.push({
        job: "sandbox-idle-checkpoint",
        periodMs,
        // The sweep's inventory is empty when ownership or snapshots are off.
        hasWork: async () =>
          settings.sandboxOwnershipEnabled &&
          settings.sandboxSnapshotIntervalMs > 0 &&
          (await sandboxIdleCheckpointDue(db, { intervalMs: settings.sandboxSnapshotIntervalMs })),
        start: async () =>
          await startMaintenanceWorkflowOnce(workflow, {
            workflowType: "sandboxIdleCheckpointSweepWorkflow",
            workflowId: SANDBOX_IDLE_CHECKPOINT_SWEEP_WORKFLOW_ID,
            taskQueue: lifecycleQueue,
          }),
      });
    }
    if (jobs.has("browser-deadline-checkpoint")) {
      cadences.push({
        job: "browser-deadline-checkpoint",
        periodMs,
        hasWork: async () => await browserDeadlineCheckpointDue(db),
        start: async () =>
          await startMaintenanceWorkflowOnce(workflow, {
            workflowType: "browserDeadlineCheckpointSweepWorkflow",
            workflowId: BROWSER_DEADLINE_CHECKPOINT_SWEEP_ID,
            taskQueue: browserDeadlineCheckpointTaskQueue(taskQueue),
          }),
      });
    }
  }
  return cadences;
}

/**
 * Run the deployment-wide maintenance dispatchers from this control worker.
 * Several control replicas may each run the cadence: an idle tick is only a
 * read, and a busy one converges on the same fixed workflow id.
 */
export async function startInternalMaintenanceCadences(input: {
  settings: Settings;
  observability: Observability;
  db: Database;
  bus?: EventBus | undefined;
  documentServices?: DocumentServices;
  jobs?: readonly InternalMaintenanceJob[];
  scheduler?: TelemetryScheduler;
  /**
   * The Postgres orchestrator's Temporal-shaped job starter
   * (docs/postgres-orchestrator.md §2.3). When given, the cadences start jobs
   * and no Temporal connection is opened.
   */
  workflow?: WorkflowStarter;
}): Promise<{ cadences: MaintenanceCadences; close: () => Promise<void> }> {
  if (input.workflow) {
    const jobs = input.jobs ?? INTERNAL_MAINTENANCE_JOBS;
    const cadences = startMaintenanceCadences({
      cadences: await internalMaintenanceCadences({ ...input, jobs, workflow: input.workflow }),
      observability: input.observability,
      ...(input.scheduler ? { scheduler: input.scheduler } : {}),
    });
    input.observability.info(
      "Started work-checked maintenance cadences on the Postgres orchestrator",
      {
        jobs: jobs.join(","),
      },
    );
    return { cadences, close: async () => await cadences.close() };
  }
  const connection = await Connection.connect(temporalConnectionOptions(input.settings));
  try {
    const temporal = new TemporalClient({
      connection,
      namespace: input.settings.temporalNamespace,
    });
    const jobs = input.jobs ?? INTERNAL_MAINTENANCE_JOBS;
    await deleteLegacyMaintenanceSchedules(temporal.schedule, jobs, input.observability);
    const cadences = startMaintenanceCadences({
      cadences: await internalMaintenanceCadences({ ...input, jobs, workflow: temporal.workflow }),
      observability: input.observability,
      ...(input.scheduler ? { scheduler: input.scheduler } : {}),
    });
    input.observability.info("Started work-checked maintenance cadences", {
      jobs: jobs.join(","),
    });
    return {
      cadences,
      close: async () => {
        await cadences.close();
        await connection.close();
      },
    };
  } catch (error) {
    await connection.close().catch(() => undefined);
    throw error;
  }
}
