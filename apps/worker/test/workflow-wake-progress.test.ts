import { expect, test } from "bun:test";
import type { Context } from "@temporalio/activity";
import { SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION, type EventBus } from "@opengeni/events";
import { workflowWakeProgress } from "../src/activities/workflow-wake";
import {
  reconcileAutomaticSessionTitleFanout,
  reconcilePendingSessionWorkflowWakes,
  type NotifyServices,
} from "../src/activities/parent-wake";
import { deferred } from "./fixtures/telemetry-clock";

function titleFanoutRows(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    outboxId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
    event: {
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionId: "33333333-3333-4333-8333-333333333333",
    },
  }));
}

function titleFanoutServices(publishConfirmed: () => Promise<void>): NotifyServices {
  return {
    db: {},
    bus: {
      sessionEventDurableFanout: {
        version: SESSION_EVENT_DURABLE_FANOUT_CAPABILITY_VERSION,
        subscribeRecovery: () => () => {},
      },
      publishConfirmed,
    } as unknown as EventBus,
    settings: {},
    observability: {},
    wakeSessionWorkflow: null,
  } as unknown as NotifyServices;
}

test("title fanout reports progress per delivery, so a slow healthy batch keeps its attempt alive", async () => {
  const heartbeats: unknown[] = [];
  const progress = workflowWakeProgress({
    cancellationSignal: new AbortController().signal,
    heartbeat: (details: unknown) => {
      heartbeats.push(details);
    },
  } as Context);
  const rows = titleFanoutRows(60);
  const result = await reconcileAutomaticSessionTitleFanout(
    titleFanoutServices(async () => await Bun.sleep(2)),
    rows.length,
    {
      claimAutomaticSessionTitleFanout: (async () => rows) as never,
      markAutomaticSessionTitleFanoutDelivered: (async () => true) as never,
      markAutomaticSessionTitleFanoutFailed: (async () => true) as never,
    },
    progress,
  );
  expect(result).toEqual({ claimed: 60, delivered: 60, failed: 0 });
  // One beat per delivery: none of a long batch's rows goes unreported.
  expect(heartbeats).toHaveLength(60);
  expect(heartbeats[0]).toEqual({ stage: "title-fanout" });
});

test("a cancelled attempt stops title fanout instead of draining the rest of the batch", async () => {
  const abort = new AbortController();
  const progress = workflowWakeProgress({
    cancellationSignal: abort.signal,
    heartbeat: () => undefined,
  } as unknown as Context);
  const rows = titleFanoutRows(200);
  let published = 0;
  const marked: string[] = [];
  const work = reconcileAutomaticSessionTitleFanout(
    titleFanoutServices(async () => {
      published += 1;
      if (published === 40) abort.abort(new Error("attempt expired"));
      await Bun.sleep(1);
    }),
    rows.length,
    {
      claimAutomaticSessionTitleFanout: (async () => rows) as never,
      markAutomaticSessionTitleFanoutDelivered: (async () => true) as never,
      markAutomaticSessionTitleFanoutFailed: (async (_db: unknown, row: { outboxId: string }) => {
        marked.push(row.outboxId);
        return true;
      }) as never,
    },
    progress,
  );
  await expect(work).rejects.toThrow("attempt expired");
  await Bun.sleep(20);
  // Each of the 20 concurrent deliveries finishes its current row and stops;
  // the cancellation is never recorded as a delivery failure.
  expect(published).toBeLessThanOrEqual(60);
  expect(marked).toEqual([]);
});

test("wake heartbeat records real progress and stops cancelled attempts", async () => {
  const abort = new AbortController();
  const heartbeats: unknown[] = [];
  const progress = workflowWakeProgress({
    cancellationSignal: abort.signal,
    heartbeat: (details: unknown) => {
      heartbeats.push(details);
    },
  } as Context);
  progress("services");
  const claim = deferred<never[]>();
  const work = reconcilePendingSessionWorkflowWakes(
    { wakeSessionWorkflow: async () => undefined } as unknown as NotifyServices,
    10,
    { claimPendingSessionWorkflowWakes: async () => await claim.promise },
    () => progress("claim"),
  );
  // No timer can claim progress while the DB promise is blocked.
  expect(heartbeats).toEqual([{ stage: "services" }, { stage: "claim" }]);
  abort.abort(new Error("attempt expired"));
  claim.resolve([]);
  await expect(work).rejects.toThrow("attempt expired");
  expect(heartbeats).toHaveLength(2);
  expect(() => progress("late work")).toThrow("attempt expired");
});
