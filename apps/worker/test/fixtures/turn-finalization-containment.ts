import type { Settings } from "@opengeni/config";
import type { Observability } from "@opengeni/observability";
import { createTurnCredentialLeases } from "../../src/activities/agent-turn/credential-leases";
import { finalizeTurnAttempt, type TurnFinalizationDeps } from "../../src/activities/agent-turn/finalization";
import { createTurnContext } from "../../src/activities/agent-turn/turn-context";
import { createWorkerCleanupContainment } from "../../src/worker-service-lifecycle";

// Exercise the production finalizer and host containment edge in an isolated
// process. A stalled finalizer requests drain before the host exit backstop;
// successful cleanup disarms containment without either request.
const settings = { workspaceCaptureEnabled: false } as Settings;
const context = createTurnContext({ settings, cancellationRequestedAt: null });
context.control.activityStatus = "idle";
context.control.turnMetricOutcome = "completed";
context.eventing.heartbeatDetails = { phase: "running", opAcks: { settled_op: "42" } };
const mode = process.argv[2];
const pending = new Promise<never>(() => {});
if (mode === "writers") {
  context.eventing.toolCancellationFenceRef.current = {
    cancel() {},
    waitForQuiescence: () => pending,
  };
}
if (mode.startsWith("secret-cleanup")) {
  context.eventing.toolCancellationFenceRef.current = {
    cancel() {},
    waitForQuiescence: async () => {},
    clearSecretFiles: () => {
      console.log("secret_cleanup_started");
      if (mode === "secret-cleanup-rejects") {
        return Bun.sleep(10).then(() => { throw new Error("cleanup failed"); });
      }
      if (mode === "secret-cleanup-throws") throw new Error("cleanup failed");
      return pending;
    },
  };
}
if (mode === "snapshot") context.sandboxState.snapshotInFlight = pending;
if (mode === "run-credentials") context.renewals.runCredentialSession = {};
if (mode === "rejected-clear") context.renewals.runCredentialSession = { exec: async () => { throw new Error("fixture rejection"); } };
let held = true;
const keepAlive = setInterval(() => {}, 1_000);
const observability = {
  incrementCounter() {}, incrementGauge() {}, observeHistogram() {},
  warn(message: string) { console.log(message); },
  error(message: string, attributes: unknown) { console.log(message, JSON.stringify(attributes)); },
  info() {},
  recordWorkerActivity(activity: unknown) { console.log("worker_activity", JSON.stringify(activity)); },
} as unknown as Observability;
// Use the complete production lease shape, including inactive providers. No
// lease is held, so finalization stops their heartbeats without database I/O.
const leases = createTurnCredentialLeases({
  db: {} as TurnFinalizationDeps["db"],
  observability,
  accountId: "account-1",
  workspaceId: "workspace-1",
  codexWorkspaceKey: "workspace-1",
  getTurnId: () => context.attempt.turnId,
});
const cancellation = new AbortController();
if (mode === "claude-observations" || mode === "claude-observations-cancelled") {
  context.attempt.turnId = "turn-1";
  context.providerTurn.claudeSubscriptionCore = {
    identity: {
      accountId: "account-1",
      workspaceId: "workspace-1",
      sessionId: "session-1",
      turnId: "turn-1",
      sessionOwnerSubjectId: null,
      sessionOwnerMembershipId: null,
      initiatingHumanSubjectId: null,
      acceptedAuthorityV2: { version: 2, personal: [] },
    },
    connectionId: "connection-1",
    placedRefreshGeneration: 1,
    personal: false,
    quota: { settled: () => pending },
  };
  leases.claude.held = true;
  leases.claude.releaseCurrent = async () => {
    console.log("claude_lease_released");
    return true;
  };
  if (mode === "claude-observations-cancelled") {
    context.control.activityStatus = "cancelled";
    cancellation.abort();
  }
}
const containment = createWorkerCleanupContainment({
  drain() {
    console.log("graceful_drain_requested");
    return true;
  },
  terminate() {
    console.log("host_exit_backstop");
    process.exit(1);
  },
  observability,
  timeoutMs: 50,
});
const deps = {
  ...context,
  input: { workspaceId: "workspace-1", sessionId: "session-1", attemptId: "attempt-1" },
  settings,
  activityStarted: performance.now(),
  activitySpan: { end() {} },
  sandboxResumeController: new AbortController(),
  cancellationSignal: cancellation.signal,
  activityContext: {
    heartbeat(details: unknown) { console.log(JSON.stringify(details)); },
  },
  observability,
  requestWorkerDrain: () => containment.request(),
  turnFinalizationTimeoutMs: 25,
  leases,
  machineOpObserver: { drainEvents: () => [] },
  stopLeaseHeartbeat() {},
  turnCompletionMemoryCollector: { schedule() {} },
  noteCancellationRequested() {},
  requireResolvedSandboxForMutation: () => ({}),
  runWorkspaceMutationForSandbox: async (_target: unknown, _op: string, write: () => Promise<void>) => {
    if (mode === "rejected-clear") await write().catch(() => console.log("settling_rejection"));
    return pending;
  },
} as unknown as TurnFinalizationDeps;
await finalizeTurnAttempt(deps);
containment.finished();
held = false;
console.log("finalizer_returned", held);
await Bun.sleep(75);
clearInterval(keepAlive);
