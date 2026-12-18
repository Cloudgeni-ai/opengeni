import { expect, test } from "bun:test";
import {
  createWorkerServiceLifecycle,
  WorkerForceStoppedError,
} from "../src/worker-service-lifecycle";

for (const engine of ["postgres", "temporal"]) {
  test(`${engine}: poller force time does not close resources under cancellation`, async () => {
    const poller = Promise.withResolvers<void>();
    const events: string[] = [];
    let active = 2;
    const service = createWorkerServiceLifecycle({
      role: "turn",
      worker: {
        run: () => poller.promise,
        shutdown: () => {
          if (engine === "postgres") poller.resolve();
          else
            poller.reject(
              Object.assign(new Error(), { name: "GracefulShutdownPeriodExpiredError" }),
            );
        },
        inFlightActivities: () => active,
      },
      observability: {
        info: (_: string, attrs: { outcome?: string }) => {
          if (attrs.outcome) events.push(attrs.outcome);
        },
      } as never,
      processExitDeadlineMs: 1000,
      terminateWorker: () => events.push("terminate"),
      closeOwnedResources: async () => {
        events.push("close");
      },
    });
    const result = service.run().catch((error: unknown) => error);
    service.drain();
    const closing = service.close();
    await Bun.sleep(5);
    active--;
    await Bun.sleep(10);
    events.push("dispatch committed");
    active--;
    const error = await result;
    await closing;
    expect(events).not.toContain("stopped");
    expect(events).not.toContain("terminate");
    expect(events.indexOf("close")).toBeGreaterThan(events.indexOf("dispatch committed"));
    expect(error).toBeInstanceOf(WorkerForceStoppedError);
  });
}

test("a permanently stuck writer reaches host termination before teardown", async () => {
  const events: string[] = [];
  const poller = Promise.withResolvers<void>();
  const service = createWorkerServiceLifecycle({
    role: "turn",
    worker: {
      run: () => poller.promise,
      shutdown: () => poller.resolve(),
      inFlightActivities: () => 1,
    },
    cleanupContainmentRequested: () => true,
    processExitDeadlineMs: 35,
    terminateWorker: () => events.push("terminate"),
    observability: {} as never,
    closeOwnedResources: async () => {
      events.push("close");
    },
  });
  const result = service.run().catch((error: unknown) => error);
  service.drain();
  expect(await result).toMatchObject({ reason: "cleanup_containment" });
  expect(events[0]).toBe("terminate");
}, 1000);
