import type { PostgresWorkerJobs } from "./worker-jobs";

/**
 * The worker's own part of a Postgres engine started in place (a dormant
 * runtime's onActivated, docs/postgres-orchestrator.md §3.1), as two steps
 * started in order and retried from the first that fails at each check:
 * opening the job starter, which routes the workspace starts at once (it can
 * send jobs as soon as it is open), then `run` (its job lanes, the schedule
 * tick and the internal schedules). A failing `run` no longer keeps the
 * process refusing its listed workspaces' starts, which need only the
 * starter; lanes run in every control process of the engine. The second
 * step fails while the first has not opened, so it is never counted as
 * started before the lanes could run, however the steps are retried.
 */
export function openPostgresWorkerJobsInPlace(input: {
  onActivated(start: () => Promise<{ close: () => Promise<void> }>): void;
  open(): Promise<PostgresWorkerJobs | undefined>;
  /** Routes the worker's workspace starts through `starts` (undefined: not any more). */
  routed(starts: PostgresWorkerJobs["workspaceStarts"]): void;
  run(jobs: PostgresWorkerJobs): Promise<{ close: () => Promise<void> } | undefined>;
}): void {
  const none = { close: async () => undefined };
  // undefined: not open; null: open, with no jobs to run (not a control worker).
  let opened: PostgresWorkerJobs | null | undefined;
  input.onActivated(async () => {
    const jobs = await input.open();
    if (!jobs) {
      opened = null;
      return {
        close: async () => {
          opened = undefined;
        },
      };
    }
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
  input.onActivated(async () => {
    if (opened === undefined) throw new Error("the Postgres job starter is not open");
    return opened ? ((await input.run(opened)) ?? none) : none;
  });
}
