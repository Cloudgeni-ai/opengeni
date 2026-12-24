/**
 * Legacy id of the Temporal Schedule that used to start the dispatcher every
 * period whether or not anything was due. Current control workers delete it at
 * startup; older releases recreate it, so a rollback keeps its repair cadence.
 */
export const SESSION_WORKFLOW_WAKE_DISPATCHER_SCHEDULE_ID =
  "opengeni-session-workflow-wake-dispatcher";
export const SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_TYPE =
  "sessionWorkflowWakeDispatcherWorkflow";
/**
 * The single dispatcher execution. Immediate triggers and the control
 * worker's repair cadence signal-with-start this id, so a request that lands
 * while a sweep is running buffers exactly one more sweep instead of starting
 * a second execution.
 */
export const SESSION_WORKFLOW_WAKE_DISPATCHER_WORKFLOW_ID =
  "opengeni-session-workflow-wake-dispatcher";
export const SESSION_WORKFLOW_WAKE_DISPATCH_REQUESTED_SIGNAL = "dispatchRequested";
export const SESSION_WORKFLOW_WAKE_DISPATCHER_PERIOD_MS = 10_000;

/**
 * Temporal delivers activity cancellation through heartbeats. The worker's SDK
 * throttle, and a turn that expects a cancellation or could miss its live
 * announcement, stay at this bound so the end-to-end Pause/Steer
 * physical-cancellation contract is not already exhausted before sandbox/tool
 * quiescence and replacement admission begin.
 */
export const TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS = 500;
/**
 * How often a turn worker reads, for all its running turns together, whether
 * one was interrupted. The live event normally says so at once; an announcement
 * lost unnoticed delays the physical stop by at most this, inside the same
 * contract. A turn whose check is not up to date heartbeats this often itself.
 */
export const RUNNING_TURN_CHECK_INTERVAL_MS = 3_000;
/**
 * How often a turn heartbeats while both its live events and the shared check
 * would find a cancellation. It then only shows the engine that the worker is
 * alive. The last beat before an engine outage may be this old, and the turn is
 * given up TURN_ACTIVITY_HEARTBEAT_TIMEOUT_MS after it, so a longer interval
 * loses running turns, and the model calls they wait for, to shorter outages.
 */
export const TURN_ACTIVITY_HEARTBEAT_INTERVAL_MS = 15_000;
