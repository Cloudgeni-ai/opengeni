import type { PostgresWorkerJobs } from "./worker-jobs";

/**
 * The worker's own part of a Postgres engine started in place (a dormant
 * runtime's onActivated, docs/postgres-orchestrator.md §3.1), as two steps
 * started in order and retried from the first that fails at each check:
 * opening the job starter, which routes the workspace starts at once (it can
 * send jobs as soon as it is open), then `run` (its job lanes, the schedule
 * tick and the internal schedules). A failing `run` no longer keeps the
 * process refusing its listed workspaces' starts, which need only the
 * starter; lanes run in every control process of the engine.
 */
export function openPostgresWorkerJobsInPlace(input: {
  onActivated(start: () => Promise<{ close: () => Promise<void> }>): void;
  open(): Promise<PostgresWorkerJobs | undefined>;
  /** Routes the worker's workspace starts through `starts` (undefined: not any more). */
  routed(starts: PostgresWorkerJobs["workspaceStarts"]): void;
  run(jobs: PostgresWorkerJobs): Promise<{ close: () => Promise<void> } | undefined>;
}): void {
  const none = { close: async () => undefined };
  let opened: PostgresWorkerJobs | undefined;
  input.onActivated(async () => {
    const jobs = await input.open();
    if (!jobs) return none;
    opened = jobs;
    if (jobs.workspaceStarts) input.routed(jobs.workspaceStarts);
    return {
      close: async () => {
        if (opened === jobs) {
          opened = undefined;
          input.routed(undefined);
        }
        await jobs.close();
      },
    };
  });
  input.onActivated(async () => (opened ? ((await input.run(opened)) ?? none) : none));
}
