import { describe, expect, spyOn, test } from "bun:test";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  BrowserActionCommand,
  BrowserExternalAuthCommand,
  BrowserObservation,
  BrowserTarget,
} from "@opengeni/contracts";
import {
  BrowserControlServer,
  CdpTransportError,
  BrowserSupervisor,
  SqliteBrowserOperationJournal,
  BROWSER_STATE_ARTIFACT_CONTENT_TYPE,
  restoreEncryptedBrowserProfile,
  type BrowserStateUploadAuthority,
  type BrowserSupervisorDriver,
  type BrowserSupervisorDriverContext,
  type BrowserDownloadStore,
  type SqliteBrowserStateTransferJournal,
} from "../src";
import {
  SqliteBrowserWorkingRuntimeJournal,
  type BrowserWorkingRuntimeReceipt,
} from "../src/working-runtime-journal";
import { RECENT_USE_UPDATE_HOLD_MS } from "../src/update-admission";
import { BROWSER_WAIT_HOLD_MAX_MS } from "@opengeni/contracts";
import { engineContinuesProfile } from "../src/supervisor/restore-authority";
import { offscreenBrowserNotice } from "../src/supervisor";
import type { SqliteInteractionOperationJournal } from "../src/operation-journal";
import { writeAttachedTabLedger } from "../src/attached-tab-ledger";
import { openSqliteFile } from "../src/sqlite-file";
import {
  adoptionPaths,
  readActiveAdoption,
  readAdoptionRecord,
  workingCopyManifest,
} from "../src/working-copy-adoption";
import { UnsettledCleanupError } from "../src/cleanup-error";
import type { BrowserRelaunchedTabs } from "../src/stopped-browser-tabs";
import { tabUrlHash } from "../src/stopped-browser-tabs";

describe("BrowserSupervisor", () => {
  test("propagates failed process cleanup during controller shutdown", async () => {
    await withSupervisor(
      async ({ supervisor }) => {
        await supervisor.createSession({ ...reference(1), headed: false });
        await expect(supervisor.close()).rejects.toThrow("browser supervisor shutdown failed");
        expect(supervisor.isIdle()).toBe(false);
      },
      {
        expectShutdownFailure: true,
        driverHooks: {
          close: () => {
            throw new Error("owned process cleanup failed");
          },
        },
      },
    );
  });

  test.each([false, true])(
    "retains failed creation cleanup only when unconfirmed (%s)",
    async (failed) => {
      await withSupervisor(
        async ({ supervisor }) => {
          await expect(
            supervisor.createSession({ ...reference(3), headed: false }),
          ).rejects.toThrow();
          expect(supervisor.listSessions()).toEqual([]);
          expect(supervisor.isIdle()).toBe(!failed);
        },
        {
          expectShutdownFailure: failed,
          driverHooks: {
            start: () => {
              throw new Error("fixture launch failed");
            },
            close: () => {
              if (failed) throw new Error("fixture process stop failed");
            },
          },
        },
      );
    },
  );

  test("retains cleanup failure from a factory which never returned a driver", async () => {
    await withSupervisor(
      async ({ supervisor }) => {
        await expect(supervisor.createSession({ ...reference(4), headed: false })).rejects.toThrow(
          "fixture factory cleanup failed",
        );
        expect(supervisor.listSessions()).toEqual([]);
        expect(supervisor.isIdle()).toBe(false);
      },
      {
        expectShutdownFailure: true,
        onFactory: () => {
          throw new UnsettledCleanupError([], "fixture factory cleanup failed");
        },
      },
    );
  });

  test("protects creation and pending shutdown even when active inventory is empty", async () => {
    const directory = await mkdtemp("/tmp/ogb-update-idle-");
    const started = deferred(),
      startGate = deferred(),
      ending = deferred(),
      endGate = deferred();
    const supervisor = await BrowserSupervisor.open({
      rootDirectory: join(directory, "state"),
      createDriver: async (context) => {
        const driver = fakeDriver(context);
        return {
          ...driver,
          async start(url) {
            started.resolve();
            await startGate.promise;
            return await driver.start(url);
          },
          async close() {
            ending.resolve();
            await endGate.promise;
            await driver.close();
          },
        };
      },
    });
    try {
      expect(supervisor.isIdle()).toBe(true);
      const creating = supervisor.createSession({ ...reference(45), headed: false });
      expect(supervisor.isIdle()).toBe(false);
      await started.promise;
      expect(supervisor.listSessions()).toEqual([]);
      expect(supervisor.isIdle()).toBe(false);
      startGate.resolve();
      await creating;
      expect(supervisor.isIdle()).toBe(false);
      const closing = supervisor.endSession(reference(45));
      await ending.promise;
      expect(supervisor.listSessions()).toEqual([]);
      expect(supervisor.isIdle()).toBe(false);
      endGate.resolve();
      await closing;
      expect(supervisor.isIdle()).toBe(true);
    } finally {
      startGate.resolve();
      endGate.resolve();
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("reports the display a headed browser was launched with, and says plainly when it has no window", async () => {
    const directory = await mkdtemp("/tmp/ogb-display-");
    const displays: Record<string, "window" | "offscreen" | null> = {
      [reference(61).browserSessionId]: "offscreen",
      [reference(62).browserSessionId]: "window",
      [reference(63).browserSessionId]: null,
    };
    const supervisor = await BrowserSupervisor.open({
      rootDirectory: join(directory, "state"),
      createDriver: async (context) => ({
        ...fakeDriver(context),
        display: displays[context.browserSessionId] ?? null,
      }),
    });
    try {
      const offscreen = await supervisor.createSession({ ...reference(61), headed: true });
      expect(offscreen.display).toBe("offscreen");
      expect(offscreen.notice).toBe(offscreenBrowserNotice(process.platform));
      // Asking again for the live browser reports the same display; the
      // notice belongs to the launch only.
      const again = await supervisor.createSession({ ...reference(61), headed: true });
      expect(again.display).toBe("offscreen");
      expect(again.notice).toBeUndefined();

      const windowed = await supervisor.createSession({ ...reference(62), headed: true });
      expect(windowed.display).toBe("window");
      expect(windowed.notice).toBeUndefined();

      const unreported = await supervisor.createSession({ ...reference(63), headed: false });
      expect("display" in unreported).toBe(false);
      expect(unreported.notice).toBeUndefined();
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("names what to use instead when a headed browser has no window", () => {
    // Model-visible text: exact strings and bytes, kept short because a Mac
    // managed browser is offscreen by default.
    const mac = offscreenBrowserNotice("darwin");
    expect(mac).toBe(
      "A person sees it only in the live view; for a step they must do at this Mac, use placement attached_device, or computer_open then browser_open with linkedComputerSessionId.",
    );
    expect(Buffer.byteLength(mac)).toBe(172);
    const linux = offscreenBrowserNotice("linux");
    expect(linux).toBe(
      "A person sees it only in the live view; for a step that needs a real window, use placement attached_device.",
    );
    expect(Buffer.byteLength(linux)).toBe(107);
  });

  test("holds the browser's windows presented for each use and while a live view is open", async () => {
    const directory = await mkdtemp("/tmp/ogb-window-presence-");
    let holders = 0;
    const holdersDuring: Record<string, number> = {};
    let frameStreamClosed = false;
    const supervisor = await BrowserSupervisor.open({
      rootDirectory: join(directory, "state"),
      createDriver: async (context) => {
        const driver = fakeDriver(context);
        return {
          ...driver,
          async acquirePresence() {
            holders += 1;
            let released = false;
            return () => {
              if (released) return;
              released = true;
              holders -= 1;
            };
          },
          async observe(targetId) {
            holdersDuring.observe = holders;
            return await driver.observe(targetId);
          },
          async dispatch(input) {
            holdersDuring.dispatch = holders;
            return await driver.dispatch(input as never);
          },
          async subscribeFrames() {
            return {
              async close() {
                frameStreamClosed = true;
              },
              async *[Symbol.asyncIterator]() {},
            };
          },
        };
      },
    });
    try {
      const created = await supervisor.createSession({ ...reference(48), headed: true });
      await supervisor.observe(reference(48), created.observation.target.id);
      expect(holdersDuring.observe).toBe(1);
      expect(holders).toBe(0);
      await supervisor.action(command(created.observation));
      expect(holdersDuring.dispatch).toBe(1);
      expect(holders).toBe(0);
      const frames = await supervisor.subscribeFrames(reference(48), created.observation.target.id);
      expect(holders).toBe(1);
      await frames.close();
      expect(frameStreamClosed).toBe(true);
      expect(holders).toBe(0);
      await frames.close();
      expect(holders).toBe(0);
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("keeps windows presented through startup and moves every outstanding use to a recovered browser", async () => {
    const directory = await mkdtemp("/tmp/ogb-window-presence-recovery-");
    const holders: number[] = [0, 0, 0];
    const holdersAt: Record<string, number[]> = {};
    let instances = 0;
    let firstLost = false;
    const supervisor = await BrowserSupervisor.open({
      rootDirectory: join(directory, "state"),
      createDriver: async (context) => {
        instances += 1;
        const instance = instances;
        const driver = fakeDriver(
          context,
          { available: (index) => index > 1 || !firstLost },
          instance,
        );
        return {
          ...driver,
          async acquirePresence() {
            holders[instance]! += 1;
            let released = false;
            return () => {
              if (released) return;
              released = true;
              holders[instance]! -= 1;
            };
          },
          async start(url) {
            holdersAt[`start-${instance}`] = [...holders];
            return await driver.start(url);
          },
          async observe(targetId) {
            holdersAt[`observe-${instance}`] = [...holders];
            return await driver.observe(targetId);
          },
          async subscribeFrames() {
            return {
              async close() {},
              async *[Symbol.asyncIterator]() {},
            };
          },
        };
      },
    });
    try {
      const session = reference(49);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: { kind: "managed" },
      });
      // Startup itself is a use: nothing may park the windows mid-start.
      expect(holdersAt["start-1"]).toEqual([0, 1, 0]);
      expect(holders).toEqual([0, 0, 0]);

      const frames = await supervisor.subscribeFrames(session, created.observation.target.id);
      expect(holders).toEqual([0, 1, 0]);

      firstLost = true;
      await supervisor.listTargets(session);
      // The replacement restored its tabs presented, the live view's hold and
      // the recovering read moved to it, and nothing remains on the old one.
      expect(instances).toBe(2);
      expect(holdersAt["start-2"]![2]).toBeGreaterThanOrEqual(1);
      expect(holders).toEqual([0, 0, 1]);

      await supervisor.observe(session, (await supervisor.listTargets(session))[0]!.id);
      expect(holdersAt["observe-2"]).toEqual([0, 0, 2]);
      expect(holders).toEqual([0, 0, 1]);

      await frames.close();
      expect(holders).toEqual([0, 0, 0]);
    } finally {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("hosts independent sessions and journals each causal action", async () => {
    await withSupervisor(async ({ supervisor, contexts }) => {
      const first = reference(1);
      const second = reference(2);
      const [firstCreated, secondCreated] = await Promise.all([
        supervisor.createSession({
          ...first,
          headed: false,
          initialUrl: "https://one.test/",
        }),
        supervisor.createSession({
          ...second,
          headed: true,
          initialUrl: "https://two.test/",
        }),
      ]);
      expect(firstCreated.observation.target.url).toBe("https://one.test/");
      expect(secondCreated.observation.target.url).toBe("https://two.test/");
      expect(supervisor.listSessions()).toHaveLength(2);
      expect(contexts.get(first.browserSessionId)?.profileDirectory).not.toBe(
        contexts.get(second.browserSessionId)?.profileDirectory,
      );

      const receipt = await supervisor.action(command(firstCreated.observation));
      expect(receipt.state).toBe("completed");
      expect(supervisor.receipt(first, receipt.operationId)).toEqual(receipt);
      expect(
        await exists(
          join(contexts.get(first.browserSessionId)!.sessionDirectory, "operations.sqlite"),
        ),
      ).toBe(true);
    });
  });

  test("returns the launch observation without rebuilding the same fresh page", async () => {
    let starts = 0;
    let lists = 0;
    let observations = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const created = await supervisor.createSession({
          ...reference(37),
          headed: false,
          initialUrl: "https://fresh.test/",
        });
        expect(created.observation.target.url).toBe("https://fresh.test/");
        expect({ starts, lists, observations }).toEqual({ starts: 1, lists: 0, observations: 0 });
      },
      {
        driverHooks: {
          start: () => {
            starts += 1;
          },
          listTargets: () => {
            lists += 1;
          },
          observe: () => {
            observations += 1;
          },
        },
      },
    );
  });

  test("serializes provider authentication and fences ordinary mutations while it reconfigures", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let authCalls = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(41);
        const created = await supervisor.createSession({ ...session, headed: false });
        const base = {
          browserSessionId: session.browserSessionId,
          controllerGeneration: session.controllerGeneration,
          authRunId: randomUUID(),
          adapterId: "kernel",
          connectionId: "managed-auth-1",
          action: "poll" as const,
        };
        const first = supervisor.externalAuth({
          ...base,
          operationId: randomUUID(),
        });
        await started;
        await expect(supervisor.action(command(created.observation))).rejects.toThrow(
          "changing state",
        );
        const second = supervisor.externalAuth({
          ...base,
          operationId: randomUUID(),
        });
        expect(authCalls).toBe(1);
        releaseFirst();
        expect(await first).toMatchObject({ state: "in_progress" });
        expect(await second).toMatchObject({ state: "in_progress" });
        expect(authCalls).toBe(2);
        expect(await supervisor.listTargets(session)).toHaveLength(1);
      },
      {
        driverHooks: {
          async externalAuth() {
            authCalls += 1;
            if (authCalls === 1) {
              firstStarted();
              await release;
            }
            return {
              state: "in_progress",
              externalAction: null,
              interactiveUrl: null,
              failureCode: null,
              profileLoaded: false,
            };
          },
        },
      },
    );
  });

  test("opening a tab relaunches a browser that had already ended", async () => {
    let ended = false;
    let factories = 0;
    const opened: number[] = [];
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(16);
        await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        ended = true;
        const observation = await supervisor.openTarget(session, "https://next.test/");
        expect(observation.target.url).toBe("https://next.test/");
        expect(opened).toEqual([2]);
        expect(factories).toBe(2);
      },
      {
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          available: (instance) => instance > 1 || !ended,
          connectionState: () => undefined,
          openTarget: (instance) => void opened.push(instance),
        },
      },
    );
  });

  test("opening a tab tries a relaunch that fails only once", async () => {
    let ended = false;
    let factories = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(18);
        await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        ended = true;
        await expect(supervisor.openTarget(session)).rejects.toThrow("fixture cannot start");
        expect(factories).toBe(2);
        // The next call can try again.
        expect((await supervisor.openTarget(session)).target.url).toBe("about:blank");
        expect(factories).toBe(3);
      },
      {
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          available: (instance) => instance > 1 || !ended,
          connectionState: () => undefined,
          start: (instance) => {
            if (instance === 2) throw new Error("fixture cannot start");
          },
        },
      },
    );
  });

  test("a browser that ends while it opens a tab is relaunched but never asked again", async () => {
    let ended = false;
    let factories = 0;
    const opened: number[] = [];
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(17);
        await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        await expect(supervisor.openTarget(session, "https://next.test/")).rejects.toThrow(
          "fixture connection closed",
        );
        expect(opened).toEqual([1]);
        expect(factories).toBe(2);
      },
      {
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          available: (instance) => instance > 1 || !ended,
          connectionState: () => undefined,
          openTarget: (instance) => {
            opened.push(instance);
            ended = true;
            throw new Error("fixture connection closed");
          },
        },
      },
    );
  });

  test.each(["chromium", "lightpanda"] as const)(
    "repairs a lost managed %s browser without replaying an ambiguous action",
    async (engine) => {
      let firstDriverLost = false;
      let factoryCalls = 0;
      let dispatches = 0;
      const noted: Array<{ instance: number; relaunched: BrowserRelaunchedTabs }> = [];
      await withSupervisor(
        async ({ supervisor }) => {
          const session = reference(11);
          const created = await supervisor.createSession({
            ...session,
            headed: false,
            initialUrl: "https://recovery.test/",
            transport: { kind: "managed", engine },
          });
          const operationId = randomUUID();
          const receipt = await supervisor.action(command(created.observation, operationId));
          expect(receipt.state).toBe("outcome_unknown");
          expect(receipt.error?.code).toBe("controller_lost");
          expect(dispatches).toBe(1);
          expect(factoryCalls).toBe(2);

          const recovered = await supervisor.listTargets(session);
          expect(recovered).toHaveLength(1);
          expect(recovered[0]!.id).not.toBe(created.observation.target.id);
          expect(recovered[0]!.url).toBe("https://recovery.test/");
          // The relaunched browser can say what became of the lost tab.
          expect(noted).toEqual([
            {
              instance: 2,
              relaunched: {
                reason: "browser_lost",
                tabs: [
                  { targetId: created.observation.target.id, replacementId: recovered[0]!.id },
                ],
                restoredTargetIds: [recovered[0]!.id],
              },
            },
          ]);

          expect(await supervisor.action(command(created.observation, operationId))).toEqual(
            receipt,
          );
          expect(dispatches).toBe(1);
          const stale = await supervisor.action(command(created.observation));
          expect(stale.state).toBe("failed");
          expect(stale.error?.code).toBe("target_not_found");
        },
        {
          onFactory: () => {
            factoryCalls += 1;
          },
          driverHooks: {
            available: (instance) => instance > 1 || !firstDriverLost,
            noteRelaunchedTabs: (instance, relaunched) => noted.push({ instance, relaunched }),
            async dispatch(instance) {
              dispatches += 1;
              if (instance === 1) {
                firstDriverLost = true;
                throw new Error("fixture browser transport disappeared after dispatch");
              }
            },
          },
        },
      );
    },
  );

  test("refuses implicit headless-shell recovery that would discard uncaptured session authentication", async () => {
    let available = true;
    let factories = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(11);
        await supervisor.createSession({ ...session, headed: false });
        available = false;
        await expect(supervisor.listTargets(session)).rejects.toMatchObject({
          code: "resource_unavailable",
        });
        await expect(supervisor.listTargets(session)).rejects.toThrow(
          "restore saved browser state",
        );
        expect(factories).toBe(1);
        await supervisor.endSession(session, { removeState: true });
        expect(supervisor.listSessions()).toEqual([]);
      },
      {
        onFactory: () => {
          factories += 1;
        },
        driverHooks: { available: () => available, requiresExplicitProfileRestore: true },
      },
    );
  });

  test("restarts a managed browser whose process stopped answering", async () => {
    let hung = false;
    const closes: Array<{ instance: number; hung: boolean }> = [];
    const noted: Array<{ instance: number; relaunched: BrowserRelaunchedTabs }> = [];
    let probes = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(12);
        const created = await supervisor.createSession({
          ...session,
          headed: false,
          initialUrl: "https://hung.test/",
          transport: { kind: "managed", engine: "chromium" },
        });
        hung = true;
        // The call that found the hung browser still fails; recovery has
        // already replaced the browser when it returns.
        const recovered = await supervisor.listTargets(session);
        expect(probes).toBe(3);
        expect(closes).toEqual([{ instance: 1, hung: true }]);
        expect(recovered).toHaveLength(1);
        expect(recovered[0]!.url).toBe("https://hung.test/");
        expect(noted).toEqual([
          {
            instance: 2,
            relaunched: {
              reason: "browser_hung",
              tabs: [{ targetId: created.observation.target.id, replacementId: recovered[0]!.id }],
              restoredTargetIds: [recovered[0]!.id],
            },
          },
        ]);
        expect(await supervisor.listTargets(session)).toHaveLength(1);
      },
      {
        hungBrowserProbes: 3,
        hungBrowserProbeIntervalMs: 1,
        driverHooks: {
          hung: (instance) => instance === 1 && hung,
          connectionState: (instance) => {
            if (instance === 1 && hung) probes += 1;
            return undefined;
          },
          close: (instance, options) => closes.push({ instance, hung: options?.hung === true }),
          noteRelaunchedTabs: (instance, relaunched) => noted.push({ instance, relaunched }),
        },
      },
    );
  });

  test("keeps a browser whose process answers again before it counts as hung", async () => {
    let stalls = 0;
    let factories = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(13);
        await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        stalls = 2;
        await expect(supervisor.listTargets(session)).rejects.toThrow("CDP command timed out");
        expect(factories).toBe(1);
        expect(await supervisor.listTargets(session)).toHaveLength(1);
        expect(factories).toBe(1);
      },
      {
        hungBrowserProbes: 3,
        hungBrowserProbeIntervalMs: 1,
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          // The triggering call and the first probe find it busy; the second
          // probe gets an answer.
          hung: () => stalls > 0,
          connectionState: () => {
            stalls = Math.max(0, stalls - 1);
            return undefined;
          },
        },
      },
    );
  });

  test("leaves a live browser alone when one page stops answering", async () => {
    let factories = 0;
    const closes: number[] = [];
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(14);
        const created = await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        const receipt = await supervisor.action(command(created.observation));
        expect(receipt.error?.code).toBe("tab_not_responding");
        expect(factories).toBe(1);
        expect(closes).toEqual([]);
      },
      {
        hungBrowserProbes: 3,
        hungBrowserProbeIntervalMs: 1,
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          connectionState: () => undefined,
          close: (instance) => closes.push(instance),
          dispatch() {
            throw new InteractionDefiniteDriverError(
              "tab_not_responding",
              "fixture page keeps its main thread busy",
            );
          },
        },
      },
    );
  });

  test("a call still waiting on a hung browser does not hold its restart", async () => {
    let hung = false;
    let factories = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(15);
        const created = await supervisor.createSession({
          ...session,
          headed: false,
          transport: { kind: "managed", engine: "chromium" },
        });
        // An action whose answer never comes: only stopping the browser ends it.
        const waiting = supervisor.action(command(created.observation));
        await Bun.sleep(5);
        hung = true;
        const recovered = await supervisor.listTargets(session);
        expect(recovered).toHaveLength(1);
        expect(factories).toBe(2);
        const receipt = await waiting;
        expect(receipt.state).not.toBe("succeeded");
      },
      {
        hungBrowserProbes: 2,
        hungBrowserProbeIntervalMs: 1,
        onFactory: () => {
          factories += 1;
        },
        driverHooks: {
          hung: (instance) => instance === 1 && hung,
          connectionState: () => undefined,
          hangDispatch: (instance) => instance === 1,
        },
      },
    );
  });

  test("deduplicates concurrent creation and rejects stale or conflicting bindings", async () => {
    let factoryCalls = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(1);
        const [first, second] = await Promise.all([
          supervisor.createSession({ ...session, headed: false }),
          supervisor.createSession({ ...session, headed: false }),
        ]);
        expect(first.browserSessionId).toBe(second.browserSessionId);
        expect(factoryCalls).toBe(1);
        await expect(
          supervisor.createSession({
            ...session,
            controllerGeneration: "controller-stale",
            headed: false,
          }),
        ).rejects.toMatchObject({ code: "controller_stale" });
        await expect(supervisor.createSession({ ...session, headed: true })).rejects.toMatchObject({
          code: "operation_conflict",
        });
      },
      {
        onFactory: () => {
          factoryCalls += 1;
        },
      },
    );
  });

  test("launches a headed browser inside one exact ComputerSession environment", async () => {
    await withSupervisor(async ({ supervisor, contexts }) => {
      const session = reference(1);
      const linkedComputer = {
        computerSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        controllerGeneration: "computer-controller-1",
      };
      await supervisor.createSession({
        ...session,
        headed: true,
        linkedComputer,
        launchEnvironment: {
          DISPLAY: ":101",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
        },
      });
      expect(contexts.get(session.browserSessionId)).toMatchObject({
        launchEnvironment: {
          DISPLAY: ":101",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
        },
      });
      await expect(
        supervisor.createSession({
          ...session,
          headed: true,
          linkedComputer: {
            ...linkedComputer,
            controllerGeneration: "computer-controller-2",
          },
          launchEnvironment: { DISPLAY: ":101" },
        }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
    });
  });

  test("fences queued work during end and can remove all private session state", async () => {
    const firstDispatch = deferred();
    const release = deferred();
    let dispatches = 0;
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const session = reference(1);
        const created = await supervisor.createSession({
          ...session,
          headed: false,
        });
        const first = supervisor.action(command(created.observation, randomUUID()));
        await firstDispatch.promise;
        const queued = supervisor.action(command(created.observation, randomUUID()));
        const sessionDirectory = contexts.get(session.browserSessionId)!.sessionDirectory;
        const ended = supervisor.endSession(session, { removeState: true });
        release.resolve();
        await ended;
        await first;
        const queuedReceipt = await queued;
        expect(queuedReceipt.state).toBe("failed");
        expect(queuedReceipt.error?.code).toBe("resource_unavailable");
        expect(dispatches).toBe(1);
        expect(await exists(sessionDirectory)).toBe(false);
        await expect(supervisor.listTargets(session)).rejects.toMatchObject({
          code: "resource_not_found",
        });
      },
      {
        driverHooks: {
          async dispatch() {
            dispatches += 1;
            firstDispatch.resolve();
            await release.promise;
          },
        },
      },
    );
  });

  test("enforces placement capacity without evicting an active session", async () => {
    await withSupervisor(
      async ({ supervisor }) => {
        const first = reference(1);
        const second = reference(2);
        await supervisor.createSession({ ...first, headed: false });
        await expect(supervisor.createSession({ ...second, headed: false })).rejects.toMatchObject({
          code: "capacity_exhausted",
          retryable: false,
          message: expect.stringContaining("limit of 1 managed browsers"),
        });
        await supervisor.endSession(first);
        expect(
          (await supervisor.createSession({ ...second, headed: false })).browserSessionId,
        ).toBe(second.browserSessionId);
      },
      { maxSessions: 1 },
    );
  });

  test("retires lost ephemeral sessions before admission while preserving peers and generation fences", async () => {
    const terminal = new Set<number>();
    const closed: number[] = [];
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const ephemeral = (i: number) => ({
          ...reference(i),
          headed: false,
          transport: { kind: "managed" as const, ephemeralPartition: "a".repeat(64) },
        });
        const peer = await supervisor.createSession(ephemeral(1));
        for (let i = 2; i <= 5; i++) {
          const created = await supervisor.createSession(ephemeral(i));
          const receipt = await supervisor.action(command(created.observation));
          terminal.add(i);
          expect(supervisor.listSessions()).toHaveLength(1);
          // Retrying the lost generation triggers retirement, never a fresh identity.
          await expect(supervisor.createSession(ephemeral(i))).rejects.toThrow(
            "generation already issued",
          );
          expect(closed).toContain(i);
          const journalPath = join(
            contexts.get(reference(i).browserSessionId)!.sessionDirectory,
            "operations.sqlite",
          );
          if (await exists(journalPath + "-wal"))
            expect((await stat(journalPath + "-wal")).size).toBe(0);
          const journal = await SqliteBrowserOperationJournal.open({
            path: journalPath,
            ...reference(i),
          });
          try {
            expect(journal.read(receipt.operationId)?.receipt).toEqual(receipt);
          } finally {
            journal.close();
          }
          expect(
            (await supervisor.observe(reference(1), peer.observation.target.id)).target.id,
          ).toBe(peer.observation.target.id);
        }
        expect(closed).not.toContain(1);
      },
      {
        maxSessions: 2,
        ephemeralContextPoolEnabled: true,
        driverHooks: {
          isTerminal: (i) => terminal.has(i),
          close: (i) => {
            closed.push(i);
          },
        },
      },
    );
  });

  test("terminal retirement waits for dispatched receipt persistence before closing journals", async () => {
    const dispatched = deferred(),
      release = deferred();
    let terminal = false,
      closed = false;
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const original = await supervisor.createSession({ ...reference(1), headed: false });
        const operation = supervisor.action(command(original.observation));
        await dispatched.promise;
        terminal = true;
        const replacement = supervisor.createSession({ ...reference(2), headed: false });
        await Bun.sleep(0);
        expect(closed).toBe(false);
        release.resolve();
        const receipt = await operation;
        await replacement;
        expect(closed).toBe(true);
        const journal = await SqliteBrowserOperationJournal.open({
          path: join(
            contexts.get(reference(1).browserSessionId)!.sessionDirectory,
            "operations.sqlite",
          ),
          ...reference(1),
        });
        try {
          expect(journal.read(receipt.operationId)?.receipt).toEqual(receipt);
        } finally {
          journal.close();
        }
      },
      {
        maxSessions: 1,
        driverHooks: {
          isTerminal: (i) => i === 1 && terminal,
          dispatch: async () => {
            dispatched.resolve();
            await release.promise;
          },
          close: (i) => {
            if (i === 1) closed = true;
          },
        },
      },
    );
  });

  test("does not reclaim a terminal session when process cleanup fails", async () => {
    let terminal = false,
      permitClose = false,
      factories = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        await supervisor.createSession({ ...reference(1), headed: false });
        terminal = true;
        await expect(supervisor.createSession({ ...reference(2), headed: false })).rejects.toThrow(
          "cleanup did not complete cleanly",
        );
        expect(factories).toBe(1);
        permitClose = true;
        await supervisor.createSession({ ...reference(2), headed: false });
        expect(factories).toBe(2);
      },
      {
        maxSessions: 1,
        onFactory: () => {
          factories++;
        },
        driverHooks: {
          isTerminal: (i) => i === 1 && terminal,
          close: (i) => {
            if (i === 1 && !permitClose) throw new Error("owned process cleanup failed");
          },
        },
      },
    );
  });

  test("a quiescent attached Chrome session does not hold back an update", async () => {
    const gate = deferred();
    const dispatched = deferred();
    let clock = 1_000_000;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(2);
        const created = await supervisor.createSession({
          ...session,
          headed: true,
          transport: {
            kind: "attached_chrome" as const,
            deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            connectionGeneration: "chrome-state-1",
            browserName: "Chrome",
            browserVersion: "151.0.0.0",
          },
        });
        // The user's Chrome keeps its tabs and pages across a controller
        // restart; an idle attached session has nothing to lose once its
        // agent has paused.
        clock += RECENT_USE_UPDATE_HOLD_MS;
        expect(supervisor.isIdle()).toBe(true);
        const action = supervisor.action(command(created.observation!));
        await dispatched.promise;
        expect(supervisor.isIdle()).toBe(false);
        gate.resolve();
        await action;
        // Mid-task: a restart now would fail the agent's next call.
        expect(supervisor.updateBlockers()).toEqual([
          { kind: "browser_recent_use", resourceId: session.browserSessionId, count: 1 },
        ]);
        clock += RECENT_USE_UPDATE_HOLD_MS;
        expect(supervisor.isIdle()).toBe(true);
      },
      {
        now: () => clock,
        driverHooks: {
          async dispatch() {
            dispatched.resolve();
            await gate.promise;
          },
        },
      },
    );
  });

  test("a settled attached transport failure does not retain update admission", async () => {
    const dispatched = deferred();
    const fail = deferred();
    let clock = 1_000_000;
    await withSupervisor(
      async ({ supervisor }) => {
        const created = await supervisor.createSession({
          ...reference(2),
          headed: true,
          transport: {
            kind: "attached_chrome",
            deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            connectionGeneration: "chrome-state-1",
            browserName: "Chrome",
            browserVersion: "151.0.0.0",
          },
        });
        const action = supervisor.action(command(created.observation!));
        await dispatched.promise;
        expect(supervisor.isIdle()).toBe(false);
        fail.resolve();
        expect((await action).state).toBe("outcome_unknown");
        // The uncertain action stays in its journal, but no dispatched work
        // remains. Restart does not replay the action or close the user's tabs.
        clock += RECENT_USE_UPDATE_HOLD_MS;
        expect(supervisor.isIdle()).toBe(true);
        expect(supervisor.updateBlockers()).toEqual([]);
      },
      {
        now: () => clock,
        driverHooks: {
          async dispatch() {
            dispatched.resolve();
            await fail.promise;
            throw new CdpTransportError("attached event stream unavailable");
          },
        },
      },
    );
  });

  test("binds attached Chrome to one exact live profile generation", async () => {
    await withSupervisor(async ({ supervisor, contexts }) => {
      const session = reference(1);
      const transport = {
        kind: "attached_chrome" as const,
        deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        connectionGeneration: "chrome-generation-1",
        browserName: "Chrome",
        browserVersion: "151.0.0.0",
      };
      await expect(
        supervisor.createSession({ ...session, headed: false, transport }),
      ).rejects.toThrow("always headed");
      await supervisor.createSession({ ...session, headed: true, transport });
      expect(contexts.get(session.browserSessionId)?.transport).toEqual(transport);
      await expect(
        supervisor.captureState({
          ...session,
          operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          objectKey:
            "workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/publications/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/chromium-profile.ogbs",
          afterCapture: "restart",
          dataKey: Buffer.alloc(32),
          aad: Buffer.from("attached"),
          upload: uploadAuthority(),
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: {
            ...withoutProxyAuthority(proxyRoute()),
            kind: "direct",
            consistency: {
              ...proxyRoute().consistency,
              dns: "placement",
              webRtc: "proxy_only",
            },
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });
  });

  test("binds one exact proxy authority and permits only a secretless replay", async () => {
    await withSupervisor(async ({ supervisor, contexts }) => {
      const session = reference(1);
      const route = proxyRoute("http://user:password@proxy.test:8443/");
      await supervisor.createSession({
        ...session,
        headed: false,
        networkRoute: route,
      });
      expect(contexts.get(session.browserSessionId)?.networkRoute).toEqual(route);

      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: withoutProxyAuthority(route),
        }),
      ).resolves.toMatchObject(session);
      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: { ...route, authorityDigest: `ogr.${"z".repeat(43)}` },
        }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: {
            ...route,
            proxyUrl: "http://user:other@proxy.test:8443/",
          },
        }),
      ).rejects.toMatchObject({ code: "operation_conflict" });
    });

    await withSupervisor(async ({ supervisor }) => {
      const session = reference(2);
      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: withoutProxyAuthority(proxyRoute()),
        }),
      ).rejects.toMatchObject({
        code: "resource_unavailable",
        retryable: true,
      });
    });
  });

  test("rejects route guarantees that its browser transport cannot provide", async () => {
    await withSupervisor(async ({ supervisor }) => {
      const session = reference(1);
      const transport = {
        kind: "attached_chrome" as const,
        deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        connectionGeneration: "chrome-generation-1",
        browserName: "Chrome",
        browserVersion: "151.0.0.0",
      };
      await expect(
        supervisor.createSession({
          ...session,
          headed: true,
          transport,
          networkRoute: proxyRoute(),
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      await expect(
        supervisor.createSession({
          ...session,
          headed: false,
          networkRoute: {
            ...proxyRoute(),
            consistency: { ...proxyRoute().consistency, dns: "placement" },
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });
  });

  test("binds managed egress to its exact external provider transport", async () => {
    await withSupervisor(async ({ supervisor, contexts }) => {
      const session = reference(1);
      const route = managedRoute();
      const transport = {
        kind: "external_provider" as const,
        providerId: "kernel" as const,
        placementId: "default",
        authority: { apiKey: "kernel-private-key" },
      };
      await supervisor.createSession({ ...session, headed: false, transport, networkRoute: route });
      expect(contexts.get(session.browserSessionId)?.networkRoute).toEqual(route);
      await expect(
        supervisor.createSession({
          ...reference(2),
          headed: false,
          transport: { ...transport, providerId: "browserbase" },
          networkRoute: route,
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
      await expect(
        supervisor.createSession({
          ...reference(3),
          headed: false,
          networkRoute: route,
        }),
      ).rejects.toMatchObject({ code: "unsupported" });
    });
  });

  test("quiesces, captures, restarts, uploads, and replays one exact profile revision", async () => {
    const key = Buffer.alloc(32, 7);
    const aad = Buffer.from("workspace:identity:operation", "utf8");
    let uploaded: Buffer | null = null;
    let uploads = 0;
    let factoryCalls = 0;
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const session = reference(1);
        const created = await supervisor.createSession({
          ...session,
          headed: false,
          initialUrl: "https://profile.test/",
        });
        const originalTarget = created.observation.target;
        const profileDirectory = contexts.get(session.browserSessionId)!.profileDirectory;
        await writeFile(join(profileDirectory, "Cookies"), "durable-cookie-state");
        const operationId = "22222222-2222-4222-8222-222222222222";
        const input = {
          ...session,
          operationId,
          objectKey: `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/publications/${operationId}/chromium-profile.ogbs`,
          afterCapture: "restart" as const,
          dataKey: key,
          aad,
          upload: uploadAuthority(),
        };
        const captured = await supervisor.captureState(input);
        expect(captured.manifest.tabs).toEqual([{ url: "https://profile.test/", selected: true }]);
        expect(uploads).toBe(1);
        expect(factoryCalls).toBe(2);
        expect(uploaded).not.toBeNull();

        const current = (await supervisor.listTargets(session))[0]!;
        expect(current.id).not.toBe(originalTarget.id);
        expect(current.targetGeneration).not.toBe(originalTarget.targetGeneration);
        const stale = await supervisor.action(
          command({
            ...created.observation,
            target: originalTarget,
          }),
        );
        expect(stale.state).toBe("failed");
        expect(stale.error?.code).toBe("target_not_found");

        expect(await supervisor.captureState(input)).toEqual(captured);
        expect(uploads).toBe(1);
        expect(factoryCalls).toBe(2);

        const uploadedPath = join(profileDirectory, "..", "uploaded.ogbs");
        const restored = join(profileDirectory, "..", "restored-profile");
        await writeFile(uploadedPath, uploaded!);
        await restoreEncryptedBrowserProfile({
          artifactPath: uploadedPath,
          outputProfileDirectory: restored,
          dataKey: key,
          aad,
          expectedArtifactDigest: captured.artifactDigest,
          expectedContentDigest: captured.contentDigest,
          expectedSizeBytes: captured.sizeBytes,
        });
        expect(await readFile(join(restored, "Cookies"), "utf8")).toBe("durable-cookie-state");
      },
      {
        onFactory: () => {
          factoryCalls += 1;
        },
        uploadArtifact: async (path) => {
          uploads += 1;
          uploaded = await readFile(path);
        },
      },
    );
  });

  test("quiesces, captures, and leaves one exact session stopped for durable suspension", async () => {
    const key = Buffer.alloc(32, 8);
    const aad = Buffer.from("workspace:session:suspension", "utf8");
    let uploads = 0;
    let factoryCalls = 0;
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const session = reference(9);
        await supervisor.createSession({
          ...session,
          headed: false,
          initialUrl: "https://suspend.test/",
        });
        const operationId = "99999999-9999-4999-8999-999999999999";
        const input = {
          ...session,
          operationId,
          objectKey: `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/checkpoints/${operationId}/chromium-profile.ogbs`,
          afterCapture: "stop" as const,
          dataKey: key,
          aad,
          upload: uploadAuthority(),
        };

        const captured = await supervisor.captureState(input);
        expect(captured.manifest.tabs).toEqual([{ url: "https://suspend.test/", selected: true }]);
        expect(supervisor.listSessions()).toEqual([]);
        expect(uploads).toBe(1);
        expect(factoryCalls).toBe(1);

        const unavailable = await supervisor.listTargets(session).catch((error) => error);
        expect(unavailable).toMatchObject({ code: "resource_unavailable" });
        expect(await supervisor.captureState(input)).toEqual(captured);
        expect(uploads).toBe(1);
        expect(factoryCalls).toBe(1);

        await supervisor.endSession(session, { removeState: true });
        expect(await exists(contexts.get(session.browserSessionId)!.sessionDirectory)).toBe(false);
      },
      {
        onFactory: () => {
          factoryCalls += 1;
        },
        uploadArtifact: async () => {
          uploads += 1;
        },
      },
    );
  });

  test.each([false, true])(
    "captures a lost managed profile without replaying input (lost=%s)",
    async (lost) => {
      let unavailable = false;
      let factories = 0;
      let uploads = 0;
      let dispatches = 0;
      await withSupervisor(
        async ({ supervisor, contexts }) => {
          const session = reference(42);
          await supervisor.createSession({
            ...session,
            headed: false,
            initialUrl: "https://capture.test/",
          });
          const profile = contexts.get(session.browserSessionId)!.profileDirectory;
          await writeFile(join(profile, "Cookies"), "retained-authentication");
          unavailable = lost;
          const operationId = randomUUID();
          const input = {
            ...session,
            operationId,
            objectKey: `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/checkpoints/${operationId}/chromium-profile.ogbs`,
            afterCapture: "stop" as const,
            dataKey: Buffer.alloc(32, 8),
            aad: Buffer.from("capture-recovery"),
            upload: uploadAuthority(),
          };
          const captured = await supervisor.captureState(input);
          expect(captured.manifest.tabs).toEqual([
            { url: "https://capture.test/", selected: true },
          ]);
          expect(await readFile(join(profile, "Cookies"), "utf8")).toBe("retained-authentication");
          expect(supervisor.listSessions()).toEqual([]);
          expect(factories).toBe(lost ? 2 : 1);
          expect(uploads).toBe(1);
          expect(dispatches).toBe(0);
          expect(await supervisor.captureState(input)).toEqual(captured);
          expect(uploads).toBe(1);
          expect(factories).toBe(lost ? 2 : 1);
        },
        {
          onFactory: () => {
            factories += 1;
          },
          uploadArtifact: async () => {
            uploads += 1;
          },
          driverHooks: {
            available: (instance) => instance > 1 || !unavailable,
            dispatch: async () => {
              dispatches += 1;
            },
          },
        },
      );
    },
  );

  test("capture refuses unsafe headless-shell recovery and leaves the operation retryable", async () => {
    let available = true;
    let factories = 0;
    let uploads = 0;
    await withSupervisor(
      async ({ supervisor }) => {
        const session = reference(43);
        await supervisor.createSession({ ...session, headed: false });
        const operationId = randomUUID();
        const input = {
          ...session,
          operationId,
          objectKey: `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/checkpoints/${operationId}/chromium-profile.ogbs`,
          afterCapture: "stop" as const,
          dataKey: Buffer.alloc(32, 8),
          aad: Buffer.from("capture-explicit-restore"),
          upload: uploadAuthority(),
        };
        available = false;
        await expect(supervisor.captureState(input)).rejects.toMatchObject({
          code: "resource_unavailable",
        });
        expect(factories).toBe(1);
        expect(uploads).toBe(0);
        available = true;
        await supervisor.captureState(input);
        expect(factories).toBe(1);
        expect(uploads).toBe(1);
      },
      {
        onFactory: () => {
          factories += 1;
        },
        uploadArtifact: async () => {
          uploads += 1;
        },
        driverHooks: { available: () => available, requiresExplicitProfileRestore: true },
      },
    );
  });

  test("restores one immutable profile into a fresh session and binds exact retries", async () => {
    const key = Buffer.alloc(32, 7);
    const aad = Buffer.from("workspace:identity:restored-revision", "utf8");
    let uploaded: Buffer | null = null;
    let engineVersion = "140.0.0.0";
    await withSupervisor(
      async ({ supervisor, contexts }) => {
        const source = reference(1);
        await supervisor.createSession({
          ...source,
          headed: false,
          initialUrl: "https://authenticated.test/account",
        });
        const sourceProfile = contexts.get(source.browserSessionId)!.profileDirectory;
        await writeFile(join(sourceProfile, "Cookies"), "session=durable");
        await writeFile(join(sourceProfile, "Local State"), "identity-state");
        const operationId = "33333333-3333-4333-8333-333333333333";
        const objectKey = `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/revisions/${operationId}/chromium-profile.ogbs`;
        const captured = await supervisor.captureState({
          ...source,
          operationId,
          objectKey,
          afterCapture: "restart",
          dataKey: key,
          aad,
          upload: uploadAuthority(),
        });
        expect(uploaded).not.toBeNull();
        await supervisor.endSession(source, { removeState: true });

        const storage = Bun.serve({
          port: 0,
          fetch() {
            return new Response(new Uint8Array(uploaded!), {
              headers: { "content-length": String(uploaded!.byteLength) },
            });
          },
        });
        const target = reference(2);
        const materialization = {
          portability:
            captured.manifest.profileCrypto === "platform_bound"
              ? ("placement_bound" as const)
              : ("portable" as const),
          reason:
            captured.manifest.profileCrypto === "platform_bound"
              ? "Profile encryption depends on this placement."
              : null,
          platform: captured.manifest.platform,
          architecture: captured.manifest.architecture,
          engine: captured.manifest.engine,
          engineVersion: captured.manifest.engineVersion,
          driverId: captured.manifest.driverId,
          driverSchemaVersion: captured.manifest.driverSchemaVersion,
          profileCrypto: captured.manifest.profileCrypto,
          providerId: null,
          placement:
            captured.manifest.profileCrypto === "platform_bound"
              ? {
                  kind: "sandbox_group" as const,
                  sandboxGroupId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                }
              : null,
        };
        const restore = {
          objectKey,
          format: captured.format,
          artifactDigest: captured.artifactDigest,
          contentDigest: captured.contentDigest,
          manifestDigest: canonicalDigest(captured.manifest),
          sizeBytes: captured.sizeBytes,
          dataKey: key,
          aad,
          materialization,
          download: {
            url: `${storage.url}/profile?signature=first`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        };
        try {
          const restored = await supervisor.createSession({
            ...target,
            headed: false,
            restore,
          });
          expect(restored.observation.target.url).toBe("https://authenticated.test/account");
          const targetProfile = contexts.get(target.browserSessionId)!.profileDirectory;
          expect(await readFile(join(targetProfile, "Cookies"), "utf8")).toBe("session=durable");
          expect(await readFile(join(targetProfile, "Local State"), "utf8")).toBe("identity-state");

          expect(
            (
              await supervisor.createSession({
                ...target,
                headed: false,
                restore: {
                  ...restore,
                  download: {
                    ...restore.download,
                    url: `${storage.url}/profile?signature=renewed`,
                  },
                },
              })
            ).browserSessionId,
          ).toBe(target.browserSessionId);
          await expect(
            supervisor.createSession({
              ...target,
              headed: false,
              restore: { ...restore, dataKey: Buffer.alloc(32, 8) },
            }),
          ).rejects.toMatchObject({ code: "operation_conflict" });

          const invalid = reference(3);
          await expect(
            supervisor.createSession({
              ...invalid,
              headed: false,
              restore: { ...restore, dataKey: Buffer.alloc(32, 8) },
            }),
          ).rejects.toMatchObject({ code: "driver_failed" });
          expect(
            await exists(
              join(supervisor.rootDirectory, "sessions", invalid.browserSessionId, "profile"),
            ),
          ).toBe(false);

          // A newer Chromium continues the saved profile, as when the browser
          // updated itself since the save; an older one cannot read it.
          engineVersion = "141.0.7390.54";
          const newer = reference(4);
          expect(
            (
              await supervisor.createSession({
                ...newer,
                headed: false,
                restore,
              })
            ).browserSessionId,
          ).toBe(newer.browserSessionId);
          const newerProfile = contexts.get(newer.browserSessionId)!.profileDirectory;
          expect(await readFile(join(newerProfile, "Cookies"), "utf8")).toBe("session=durable");

          engineVersion = "139.0.7258.154";
          const incompatible = reference(5);
          await expect(
            supervisor.createSession({
              ...incompatible,
              headed: false,
              restore,
            }),
          ).rejects.toThrow(
            "saved browser state was saved by Chromium 140.0.0.0 and needs that build or a newer one, but this placement runs Chromium 139.0.7258.154; open it on a placement with a newer Chromium, or update Chromium here",
          );
          expect(
            await exists(
              join(supervisor.rootDirectory, "sessions", incompatible.browserSessionId, "profile"),
            ),
          ).toBe(false);
        } finally {
          storage.stop(true);
        }
      },
      {
        driverHooks: { engineVersion: () => engineVersion },
        uploadArtifact: async (path) => {
          uploaded = await readFile(path);
        },
      },
    );
  });
});

describe("caches of a browser whose session ends or stops", () => {
  const state = ["opengeni", "agent", "browserd", "scopes", "s", "state"];

  /** A supervisor whose state lives under ~/.config, as the native agent's
   * does on Linux, so Chromium's ~/.cache counterpart applies. */
  async function withHomeSupervisor(
    callback: (fixture: {
      supervisor: BrowserSupervisor;
      contexts: Map<string, BrowserSupervisorDriverContext>;
      mirror: (browserSessionId: string) => string;
    }) => Promise<void>,
  ): Promise<void> {
    const previousHome = process.env.HOME;
    let home = "";
    try {
      await withSupervisor(
        async (fixture) =>
          await callback({
            ...fixture,
            mirror: (browserSessionId) =>
              join(home, ".cache", ...state, "sessions", browserSessionId),
          }),
        {
          rootDirectory: (directory) => {
            home = directory;
            process.env.HOME = directory;
            return join(directory, ".config", ...state);
          },
        },
      );
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  }

  async function put(path: string): Promise<void> {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "x");
  }

  async function present(path: string): Promise<boolean> {
    return await stat(path).then(
      () => true,
      () => false,
    );
  }

  /** What a browser leaves: state a resume needs and caches it does not. */
  async function browse(context: BrowserSupervisorDriverContext, mirror: string): Promise<void> {
    await put(join(context.profileDirectory, "Default", "Cookies"));
    await put(join(context.profileDirectory, "Default", "Local Storage", "leveldb", "000003.log"));
    await put(join(context.downloadDirectory, "report.pdf"));
    await put(join(context.sessionDirectory, "browser-cache", "Default", "Cache", "data_0"));
    await put(join(context.profileDirectory, "Default", "Code Cache", "js", "index"));
    await put(join(mirror, "profile", "Default", "Cache", "Cache_Data", "data_1"));
  }

  test("an end that keeps the session keeps only its state; a removing end leaves nothing", async () => {
    await withHomeSupervisor(async ({ supervisor, contexts, mirror }) => {
      const kept = { ...reference(91), headed: false };
      const removed = { ...reference(92), headed: false };
      await supervisor.createSession(kept);
      await supervisor.createSession(removed);
      for (const session of [kept, removed]) {
        await browse(contexts.get(session.browserSessionId)!, mirror(session.browserSessionId));
      }
      const keptContext = contexts.get(kept.browserSessionId)!;
      await supervisor.endSession(kept, { removeState: false });
      expect(await present(join(keptContext.profileDirectory, "Default", "Cookies"))).toBe(true);
      expect(
        await present(join(keptContext.profileDirectory, "Default", "Local Storage", "leveldb")),
      ).toBe(true);
      expect(await present(join(keptContext.downloadDirectory, "report.pdf"))).toBe(true);
      expect(await present(join(keptContext.sessionDirectory, "browser-cache"))).toBe(false);
      expect(await present(join(keptContext.profileDirectory, "Default", "Code Cache"))).toBe(
        false,
      );
      expect(await present(mirror(kept.browserSessionId))).toBe(false);
      // The other browser still runs and keeps its caches.
      const removedContext = contexts.get(removed.browserSessionId)!;
      expect(await present(join(removedContext.sessionDirectory, "browser-cache"))).toBe(true);
      expect(await present(mirror(removed.browserSessionId))).toBe(true);

      await supervisor.endSession(removed, { removeState: true });
      expect(await present(removedContext.sessionDirectory)).toBe(false);
      expect(await present(mirror(removed.browserSessionId))).toBe(false);
    });
  });

  test("startup cleanup leaves a browser this controller holds alone", async () => {
    await withHomeSupervisor(async ({ supervisor, contexts, mirror }) => {
      const held = { ...reference(93), headed: false };
      await supervisor.createSession(held);
      const context = contexts.get(held.browserSessionId)!;
      await browse(context, mirror(held.browserSessionId));
      const ended = "11111111-1111-4111-8111-000000000094";
      await put(join(mirror(ended), "profile", "Default", "Cache", "Cache_Data", "data_0"));
      expect(await supervisor.releaseStoppedBrowserCaches()).toEqual([ended]);
      expect(await present(mirror(ended))).toBe(false);
      expect(await present(join(context.sessionDirectory, "browser-cache"))).toBe(true);
      expect(await present(mirror(held.browserSessionId))).toBe(true);
    });
  });
});

describe("which Chromium build continues a saved profile", () => {
  test("the build that saved it or a newer one, compared by dotted number", () => {
    expect(engineContinuesProfile("140.0.7339.80", "140.0.7339.80")).toBe(true);
    expect(engineContinuesProfile("140.0.7339.207", "140.0.7339.80")).toBe(true);
    expect(engineContinuesProfile("141.0.7390.54", "140.0.7339.207")).toBe(true);
    expect(engineContinuesProfile("1000.0.0.0", "999.9.9999.9")).toBe(true);
    expect(engineContinuesProfile("140", "140.0.0.0")).toBe(true);
    expect(engineContinuesProfile("140.0.7339.79", "140.0.7339.80")).toBe(false);
    expect(engineContinuesProfile("99.0.0.0", "100.0.0.0")).toBe(false);
  });

  test("a version that is not dotted numbers continues only an identical one", () => {
    expect(engineContinuesProfile(null, null)).toBe(true);
    expect(engineContinuesProfile("dev", "dev")).toBe(true);
    expect(engineContinuesProfile("141.0.0.0", null)).toBe(false);
    expect(engineContinuesProfile(null, "140.0.0.0")).toBe(false);
    expect(engineContinuesProfile("141.0.0.0-beta", "140.0.0.0")).toBe(false);
    expect(engineContinuesProfile("141.0.0.0.1", "140.0.0.0")).toBe(false);
  });
});

describe("restored launch that fails before completion", () => {
  // Synthetic sequence: restore a private checkpoint, the launch throws before
  // its working-runtime receipt completes, creation cleanup closes the driver
  // and removes the restored profile, then the browser is resumed again.
  test.each(["settled", "legacy-dispatched"] as const)(
    "exact cleanup succeeds and a later resume restores again from the checkpoint (%s)",
    async (mode) => {
      await withFailedRestoredLaunch(mode, async ({ supervisor, target, restoreInput }) => {
        const sessionDirectory = join(
          supervisor.rootDirectory,
          "sessions",
          target.browserSessionId,
        );
        // Other generations and non-restore launches still cannot use this history.
        await expect(
          supervisor.endSession(
            { browserSessionId: target.browserSessionId, controllerGeneration: "controller-other" },
            { removeState: true },
          ),
        ).rejects.toThrow("preserved");
        await expect(supervisor.createSession(target)).rejects.toThrow("preserved");
        expect(await exists(join(sessionDirectory, "working-runtime.sqlite"))).toBe(true);

        // The control plane's cleanup after a definite resume failure.
        await supervisor.endSession(
          {
            browserSessionId: target.browserSessionId,
            controllerGeneration: target.controllerGeneration,
          },
          { removeState: true },
        );
        expect(await exists(sessionDirectory)).toBe(false);

        // The next resume binds a new generation and restores the same checkpoint.
        const resumed = { ...target, controllerGeneration: "controller-resumed" };
        const restored = await supervisor.createSession({ ...resumed, restore: restoreInput() });
        expect(restored.observation!.target.url).toBe("https://authenticated.test/account");
        expect(await readFile(join(sessionDirectory, "profile", "Cookies"), "utf8")).toBe(
          "session=durable",
        );
        expect(await latestWorkingReceipt(sessionDirectory, resumed)).toMatchObject({
          intent: "launch",
          state: "completed",
          authority: workingAuthority,
        });
        await supervisor.endSession(resumed, { removeState: true });
      });
    },
  );

  test("an exact retry of the same resume generation restores again without cleanup", async () => {
    await withFailedRestoredLaunch(
      "settled",
      async ({ supervisor, target, restoreInput, failed }) => {
        const sessionDirectory = join(
          supervisor.rootDirectory,
          "sessions",
          target.browserSessionId,
        );
        const restored = await supervisor.createSession({ ...target, restore: restoreInput() });
        expect(restored.observation!.target.url).toBe("https://authenticated.test/account");
        expect(await readFile(join(sessionDirectory, "profile", "Cookies"), "utf8")).toBe(
          "session=durable",
        );
        const completed = await latestWorkingReceipt(sessionDirectory, target);
        expect(completed).toMatchObject({ intent: "launch", state: "completed" });
        expect(completed?.operationId).not.toBe(failed.operationId);
        expect(completed?.restoreAuthorityDigest).toBe(failed.restoreAuthorityDigest);
        // A mismatched checkpoint authority is still refused for the live binding.
        await expect(
          supervisor.createSession({
            ...target,
            restore: { ...restoreInput(), dataKey: Buffer.alloc(32, 8) },
          }),
        ).rejects.toMatchObject({ code: "operation_conflict" });
        await supervisor.endSession(target, { removeState: true });
      },
    );
  });
});

async function withFailedRestoredLaunch(
  mode: "settled" | "legacy-dispatched",
  callback: (fixture: {
    supervisor: BrowserSupervisor;
    target: Parameters<BrowserSupervisor["createSession"]>[0] & {
      browserSessionId: string;
      controllerGeneration: string;
    };
    restoreInput: () => NonNullable<Parameters<BrowserSupervisor["createSession"]>[0]["restore"]>;
    failed: BrowserWorkingRuntimeReceipt;
  }) => Promise<void>,
) {
  const aad = Buffer.from("workspace:identity:private-checkpoint", "utf8");
  let uploaded: Buffer | null = null;
  // Only the first restored launch of the target fails, after Chrome started.
  let failingInstance = 0;
  let driverInstances = 0;
  await withSupervisor(
    async ({ supervisor, contexts }) => {
      const source = reference(1);
      await supervisor.createSession({
        ...source,
        headed: false,
        initialUrl: "https://authenticated.test/account",
      });
      await writeFile(
        join(contexts.get(source.browserSessionId)!.profileDirectory, "Cookies"),
        "session=durable",
      );
      const operationId = "44444444-4444-4444-8444-444444444444";
      const objectKey = `workspaces/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/browser-state/revisions/${operationId}/chromium-profile.ogbs`;
      const captured = await supervisor.captureState({
        ...source,
        operationId,
        objectKey,
        afterCapture: "restart",
        dataKey: Buffer.alloc(32, 7),
        aad,
        upload: uploadAuthority(),
      });
      await supervisor.endSession(source, { removeState: true });
      const storage = Bun.serve({
        port: 0,
        fetch() {
          return new Response(new Uint8Array(uploaded!), {
            headers: { "content-length": String(uploaded!.byteLength) },
          });
        },
      });
      const platformBound = captured.manifest.profileCrypto === "platform_bound";
      const restoreInput = () => ({
        objectKey,
        format: captured.format,
        artifactDigest: captured.artifactDigest,
        contentDigest: captured.contentDigest,
        manifestDigest: canonicalDigest(captured.manifest),
        sizeBytes: captured.sizeBytes,
        dataKey: Buffer.alloc(32, 7),
        aad: Buffer.from(aad),
        materialization: {
          portability: platformBound ? ("placement_bound" as const) : ("portable" as const),
          reason: platformBound ? "Profile encryption depends on this placement." : null,
          platform: captured.manifest.platform,
          architecture: captured.manifest.architecture,
          engine: captured.manifest.engine,
          engineVersion: captured.manifest.engineVersion,
          driverId: captured.manifest.driverId,
          driverSchemaVersion: captured.manifest.driverSchemaVersion,
          profileCrypto: captured.manifest.profileCrypto,
          providerId: null,
          placement: platformBound
            ? {
                kind: "sandbox_group" as const,
                sandboxGroupId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
              }
            : null,
        },
        download: {
          url: `${storage.url}/profile?signature=fixture`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
      const target = { ...reference(2), headed: false, workingRuntimeAuthority: workingAuthority };
      const sessionDirectory = join(supervisor.rootDirectory, "sessions", target.browserSessionId);
      failingInstance = driverInstances + 1;
      // A build without failed settlement left the receipt dispatched.
      const legacy =
        mode === "legacy-dispatched" && "fail" in SqliteBrowserWorkingRuntimeJournal.prototype
          ? spyOn(SqliteBrowserWorkingRuntimeJournal.prototype, "fail").mockImplementation(
              (receipt) => receipt,
            )
          : null;
      try {
        try {
          await expect(
            supervisor.createSession({ ...target, restore: restoreInput() }),
          ).rejects.toThrow("synthetic launch failure after restore");
        } finally {
          legacy?.mockRestore();
        }
        const failed = (await latestWorkingReceipt(sessionDirectory, target))!;
        expect(await exists(join(sessionDirectory, "profile"))).toBe(false);
        expect(failed).toMatchObject({
          intent: "launch",
          process: null,
          ...(mode === "settled"
            ? { state: "failed", failureCode: "internal", directoryLaunchAllowed: false }
            : { state: "dispatched" }),
        });
        expect(failed.restoreAuthorityDigest).toMatch(/^[0-9a-f]{64}$/u);
        await callback({ supervisor, target, restoreInput, failed });
      } finally {
        storage.stop(true);
      }
    },
    {
      onFactory: () => {
        driverInstances++;
      },
      driverHooks: {
        listTargets: (instance) => {
          if (instance === failingInstance) {
            throw new Error("synthetic launch failure after restore");
          }
        },
      },
      uploadArtifact: async (path) => {
        uploaded = await readFile(path);
      },
    },
  );
}

async function latestWorkingReceipt(
  sessionDirectory: string,
  session: { browserSessionId: string; controllerGeneration: string },
): Promise<BrowserWorkingRuntimeReceipt | null> {
  const journal = await SqliteBrowserWorkingRuntimeJournal.open(
    { ...session, sessionDirectory },
    true,
  );
  try {
    return journal.latest();
  } finally {
    journal.close();
  }
}

async function withSupervisor(
  callback: (fixture: {
    supervisor: BrowserSupervisor;
    contexts: Map<string, BrowserSupervisorDriverContext>;
  }) => Promise<void>,
  options: {
    expectShutdownFailure?: boolean;
    maxSessions?: number;
    ephemeralContextPoolEnabled?: boolean;
    onFactory?: () => void;
    hungBrowserProbes?: number;
    hungBrowserProbeIntervalMs?: number;
    driverHooks?: {
      start?: (instance: number) => void;
      listTargets?: (instance: number) => void;
      observe?: (instance: number) => void;
      dispatch?: (instance: number) => void | Promise<void>;
      externalAuth?: (
        instance: number,
        command: BrowserExternalAuthCommand,
      ) => ReturnType<NonNullable<BrowserSupervisorDriver["externalAuth"]>>;
      engineVersion?: () => string;
      available?: (instance: number) => boolean;
      isTerminal?: (instance: number) => boolean;
      close?: (instance: number, options?: { hung?: boolean }) => void;
      hung?: (instance: number) => boolean;
      connectionState?: (instance: number) => "connected" | "lost" | "unresponsive" | undefined;
      hangDispatch?: (instance: number) => boolean;
      openTarget?: (instance: number) => void;
      requiresExplicitProfileRestore?: boolean;
      noteRelaunchedTabs?: (instance: number, relaunched: BrowserRelaunchedTabs) => void;
    };
    uploadArtifact?: (path: string, authority: BrowserStateUploadAuthority) => Promise<void>;
    now?: () => number;
    /** The state root inside the fixture's temporary directory. */
    rootDirectory?: (directory: string) => string;
  } = {},
): Promise<void> {
  const directory = await mkdtemp("/tmp/ogb-supervisor-");
  const contexts = new Map<string, BrowserSupervisorDriverContext>();
  let driverInstance = 0;
  const supervisor = await BrowserSupervisor.open({
    rootDirectory: options.rootDirectory?.(directory) ?? join(directory, "state"),
    ...(options.maxSessions ? { maxSessions: options.maxSessions } : {}),
    ephemeralContextPoolEnabled: options.ephemeralContextPoolEnabled ?? false,
    createDriver: async (context) => {
      options.onFactory?.();
      contexts.set(context.browserSessionId, context);
      driverInstance += 1;
      return fakeDriver(context, options.driverHooks, driverInstance);
    },
    ...(options.uploadArtifact ? { uploadArtifact: options.uploadArtifact } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.hungBrowserProbes ? { hungBrowserProbes: options.hungBrowserProbes } : {}),
    ...(options.hungBrowserProbeIntervalMs !== undefined
      ? { hungBrowserProbeIntervalMs: options.hungBrowserProbeIntervalMs }
      : {}),
  });
  try {
    await callback({ supervisor, contexts });
  } finally {
    if (options.expectShutdownFailure)
      await expect(supervisor.close()).rejects.toThrow("browser supervisor shutdown failed");
    else await supervisor.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function fakeDriver(
  context: BrowserSupervisorDriverContext,
  hooks: {
    start?: (instance: number) => void;
    listTargets?: (instance: number) => void;
    observe?: (instance: number) => void;
    dispatch?: (instance: number) => void | Promise<void>;
    externalAuth?: (
      instance: number,
      command: BrowserExternalAuthCommand,
    ) => ReturnType<NonNullable<BrowserSupervisorDriver["externalAuth"]>>;
    engineVersion?: () => string;
    available?: (instance: number) => boolean;
    isTerminal?: (instance: number) => boolean;
    close?: (instance: number, options?: { hung?: boolean }) => void;
    /** The browser process answers nothing: calls fail with a command
     * deadline, and liveness probes go unanswered, as a hung Chrome's do. */
    hung?: (instance: number) => boolean;
    /** Exposes connectionState; returning undefined derives it from the
     * driver's state (closed or unavailable: lost; hung: unresponsive). */
    connectionState?: (instance: number) => "connected" | "lost" | "unresponsive" | undefined;
    /** Dispatch waits until the driver is closed. */
    hangDispatch?: (instance: number) => boolean;
    openTarget?: (instance: number) => void;
    requiresExplicitProfileRestore?: boolean;
    noteRelaunchedTabs?: (instance: number, relaunched: BrowserRelaunchedTabs) => void;
    /** The page a tab shows when started without a URL. */
    tabUrl?: string;
  } = {},
  instance = 1,
): BrowserSupervisorDriver {
  const target: BrowserTarget = {
    id: `target-${context.browserSessionId}-${instance}`,
    browserSessionId: context.browserSessionId,
    controllerGeneration: context.controllerGeneration,
    targetGeneration: `target-${instance}`,
    documentGeneration: `document-${instance}`,
    kind: "page",
    title: "Fixture",
    url: hooks.tabUrl ?? "about:blank",
    selected: true,
    attached: true,
    createdAt: "2026-08-09T12:00:00.000Z",
  };
  let closed = false;
  const closeWaiters: Array<() => void> = [];
  const observation = (): BrowserObservation => ({
    protocolVersion: 1,
    observationId: randomUUID(),
    browserSessionId: context.browserSessionId,
    target: { ...target },
    frameId: "frame-1",
    semantic: { kind: "snapshot", roots: [], nodeCount: 0 },
    screenshot: null,
    focusedRef: null,
    changedRegions: [],
    diagnostics: {
      consoleErrorCount: 0,
      failedRequestCount: 0,
      downloadCount: 0,
      pageErrorCount: 0,
    },
    dialog: null,
    observedAt: "2026-08-09T12:00:00.000Z",
  });
  const requireOpen = () => {
    if (closed) throw new Error("driver closed");
    if (hooks.hung?.(instance)) throw new Error("CDP command timed out");
    if (hooks.available && !hooks.available(instance)) throw new Error("driver unavailable");
  };
  return {
    ...(hooks.requiresExplicitProfileRestore ? { requiresExplicitProfileRestore: true } : {}),
    ...(hooks.connectionState
      ? {
          async connectionState() {
            const state = hooks.connectionState!(instance);
            if (state) return state;
            if (closed || (hooks.available && !hooks.available(instance))) return "lost";
            return hooks.hung?.(instance) ? "unresponsive" : "connected";
          },
        }
      : {}),
    ...(hooks.noteRelaunchedTabs
      ? {
          noteRelaunchedTabs: (relaunched: BrowserRelaunchedTabs) =>
            hooks.noteRelaunchedTabs!(instance, relaunched),
        }
      : {}),
    async start(url) {
      requireOpen();
      hooks.start?.(instance);
      target.url = url ?? hooks.tabUrl ?? "about:blank";
      return observation();
    },
    async target(targetId) {
      requireOpen();
      return targetId === target.id ? { ...target } : null;
    },
    async listTargets() {
      requireOpen();
      hooks.listTargets?.(instance);
      return [{ ...target }];
    },
    async openTarget(url) {
      requireOpen();
      hooks.openTarget?.(instance);
      target.url = url ?? "about:blank";
      return observation();
    },
    async selectTarget() {
      requireOpen();
      return observation();
    },
    async closeTarget() {
      requireOpen();
      return [];
    },
    async observe() {
      requireOpen();
      hooks.observe?.(instance);
      return observation();
    },
    async targetState() {
      requireOpen();
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration,
        frameId: "frame-1",
      };
    },
    async readDom(_targetId, request) {
      requireOpen();
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration,
        frameId: "frame-1",
        kind: request.kind,
        count: request.kind === "element" ? 1 : 0,
        truncated: false,
      };
    },
    async dispatch() {
      requireOpen();
      if (hooks.hangDispatch?.(instance)) {
        await new Promise<void>((resolve) => closeWaiters.push(resolve));
        throw new Error("fixture browser stopped while the action waited");
      }
      await hooks.dispatch?.(instance);
      return observation();
    },
    async externalAuth(authCommand) {
      requireOpen();
      if (hooks.externalAuth) return await hooks.externalAuth(instance, authCommand);
      return {
        state: "in_progress",
        externalAction: null,
        interactiveUrl: null,
        failureCode: null,
        profileLoaded: false,
      };
    },
    async captureScreenshot() {
      requireOpen();
      return {
        frameId: randomUUID(),
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        documentGeneration: target.documentGeneration!,
        sequence: 1,
        mediaType: "image/png",
        width: 1,
        height: 1,
        deviceScaleFactor: 1,
        scrollX: 0,
        scrollY: 0,
        capturedAt: "2026-08-09T12:00:00.000Z",
        data: new Uint8Array([1]),
      };
    },
    async subscribeFrames() {
      throw new Error("unused");
    },
    async debug() {
      requireOpen();
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        targetId: target.id,
        targetGeneration: target.targetGeneration,
        entries: [],
        cursor: 0,
        truncated: false,
      };
    },
    readClipboard() {
      return {
        browserSessionId: context.browserSessionId,
        controllerGeneration: context.controllerGeneration,
        revision: 0,
        text: "",
        source: "empty",
        sourceTargetId: null,
        updatedAt: null,
      };
    },
    async runtimeSnapshot() {
      requireOpen();
      return {
        engine: "chromium" as const,
        engineVersion: hooks.engineVersion?.() ?? "140.0.0.0",
        tabs: [{ url: target.url, selected: target.selected }],
      };
    },
    async isAvailable() {
      // Like the managed Chromium driver, a command deadline does not count
      // as a lost browser.
      return !closed && (hooks.available?.(instance) ?? true);
    },
    isTerminal: () => hooks.isTerminal?.(instance) ?? false,
    async close(options?: { hung?: boolean }) {
      hooks.close?.(instance, options);
      closed = true;
      for (const wake of closeWaiters.splice(0)) wake();
    },
  };
}

function reference(sequence: number) {
  return {
    browserSessionId: `11111111-1111-4111-8111-${sequence.toString().padStart(12, "0")}`,
    controllerGeneration: `controller-${sequence}`,
  };
}

function proxyRoute(proxyUrl = "http://user:password@proxy.test:8443/") {
  return {
    routeId: "22222222-2222-4222-8222-222222222222",
    routeVersion: 1,
    authorityDigest: `ogr.${"a".repeat(43)}`,
    kind: "proxy" as const,
    consistency: {
      dns: "proxy" as const,
      expectedPublicIp: null,
      expectedRegion: null,
      locale: "en-US",
      timezone: "Europe/Oslo",
      geolocation: {
        latitude: 59.9139,
        longitude: 10.7522,
        accuracyMeters: 50,
      },
      webRtc: "disable_non_proxied_udp" as const,
      stability: "session" as const,
    },
    proxyUrl,
  };
}

function managedRoute() {
  return {
    routeId: "33333333-3333-4333-8333-333333333333",
    routeVersion: 2,
    authorityDigest: `ogr.${"m".repeat(43)}`,
    kind: "managed" as const,
    consistency: {
      dns: "provider" as const,
      expectedPublicIp: null,
      expectedRegion: "NO",
      locale: "nb-NO",
      timezone: "Europe/Oslo",
      geolocation: { latitude: 59.9139, longitude: 10.7522, accuracyMeters: 25 },
      webRtc: "disable_non_proxied_udp" as const,
      stability: "session" as const,
    },
    providerRoute: {
      providerId: "kernel" as const,
      routeId: "kernel-proxy-7",
      egressClass: "isp" as const,
      region: "NO",
    },
  };
}

function withoutProxyAuthority(route: ReturnType<typeof proxyRoute>) {
  const { proxyUrl: _proxyUrl, ...authority } = route;
  return authority;
}

function command(
  observation: BrowserObservation,
  operationId = randomUUID(),
): BrowserActionCommand {
  return {
    protocolVersion: 1,
    operationId,
    browserSessionId: observation.browserSessionId,
    controllerGeneration: observation.target.controllerGeneration,
    targetId: observation.target.id,
    expectedTargetGeneration: observation.target.targetGeneration,
    expectedDocumentGeneration: observation.target.documentGeneration,
    expectedFrameId: observation.frameId,
    actor: { kind: "system", subjectId: "fixture" },
    action: { type: "click", locator: { kind: "ref", ref: "e1" } },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function uploadAuthority(): BrowserStateUploadAuthority {
  return {
    url: "https://storage.test/upload?signature=fixture",
    requiredHeaders: { "content-type": BROWSER_STATE_ARTIFACT_CONTENT_TYPE },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function canonicalDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(value)), "utf8")
    .digest("hex");
}

function canonicalValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  const input = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(input)
      .sort()
      .map((key) => [key, canonicalValue(input[key])]),
  );
}

const workingAuthority = {
  tokenGeneration: 1,
  placementDigest: "a".repeat(64),
  controlDigest: "b".repeat(64),
  viewDigest: "c".repeat(64),
};

describe("same-working-directory controller restart", () => {
  test.each(
    (["failed-close", "failed-detach", "suspend-write", "completion-write"] as const).flatMap(
      (failure) => (["live", "exited"] as const).map((browser) => [failure, browser] as const),
    ),
  )(
    "%s during shutdown admits recovery only once the browser is gone (%s)",
    async (failure, browser) => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const first = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "live",
          createDriver: async (context) => ({
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              if (failure === "failed-close") throw new Error("synthetic close failure");
            },
            ...(failure === "failed-detach"
              ? {
                  detach: async () => {
                    throw new Error("synthetic detach failure");
                  },
                }
              : {}),
          }),
        });
        await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const journal = (
          first as unknown as {
            sessions: Map<
              string,
              {
                workingJournal: SqliteBrowserWorkingRuntimeJournal;
              }
            >;
          }
        ).sessions.get(options.browserSessionId)!.workingJournal;
        const spy =
          failure === "suspend-write"
            ? spyOn(journal, "suspend").mockImplementation((receipt) => {
                // Persist uncertainty, then fail before process shutdown.
                journal.begin({ ...receipt, intent: "suspend" });
                throw new Error("synthetic suspend persistence failure");
              })
            : failure === "completion-write"
              ? spyOn(journal, "complete").mockImplementation(() => {
                  throw new Error("synthetic completion failure");
                })
              : null;
        await expect(first.close()).rejects.toThrow("shutdown failed");
        spy?.mockRestore();
        let launches = 0;
        const second = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => browser,
          createDriver: async (context) => {
            launches++;
            return {
              ...fakeDriver(context),
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            };
          },
        });
        try {
          const recovery = second.createSession({
            ...options,
            recoverExistingWorkingDirectory: true,
          });
          if (browser === "live") {
            // The stopped controller's transport may still hold a live browser.
            await expect(recovery).rejects.toThrow("preserved");
            expect(launches).toBe(0);
          } else {
            // The browser died with its controller: its profile is relaunched,
            // as after an idle release, with its sign-ins intact.
            await recovery;
            expect(launches).toBe(1);
            expect(
              (
                second as unknown as {
                  sessions: Map<string, { workingReceipt: BrowserWorkingRuntimeReceipt }>;
                }
              ).sessions.get(options.browserSessionId)!.workingReceipt,
            ).toMatchObject({ intent: "launch", state: "completed" });
          }
        } finally {
          await second.close();
          // Explicit cleanup is still allowed for the retained synthetic holder.
          if (failure === "failed-close") {
            const runtime = (
              first as unknown as { sessions: Map<string, { driver: BrowserSupervisorDriver }> }
            ).sessions.get(options.browserSessionId)!;
            runtime.driver.close = async () => {};
          }
          await first.endSession(options);
        }
      });
    },
  );

  test("explicit end racing shutdown never acknowledges recoverable suspension as retirement", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let beginClose!: () => void, finishClose!: () => void;
      const closing = new Promise<void>((resolve) => {
        beginClose = resolve;
      });
      const closed = new Promise<void>((resolve) => {
        finishClose = resolve;
      });
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          close: async () => {
            beginClose();
            await closed;
          },
        }),
      });
      await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
      const shutdown = supervisor.close();
      await closing;
      const end = supervisor.endSession(options).then(
        () => null,
        (error: unknown) => error,
      );
      finishClose();
      await shutdown;
      expect(await end).toMatchObject({ code: "resource_unavailable" });
    });
  });

  test("an explicit end of a browser this controller lost stops its exact process and removes its state", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      // The controller that launched the browser is gone (agent restart): a
      // fresh supervisor holds nothing in memory for this session.
      const stopped: Array<{ profileDirectory: string; pid: number | null }> = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        stopEndedProcess: async (profileDirectory, recorded) => {
          stopped.push({ profileDirectory, pid: recorded?.pid ?? null });
        },
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        // Recovery stays preserved for anything but a person's explicit,
        // discarding end of this exact generation. Cleanup after a failed or
        // expired resume ends with removeState alone and must not discard it.
        await expect(supervisor.endSession(exact)).rejects.toThrow("preserved");
        await expect(supervisor.endSession(exact, { removeState: true })).rejects.toThrow(
          "preserved",
        );
        await expect(
          supervisor.endSession(
            { ...exact, controllerGeneration: "controller-other" },
            { removeState: true, discardWorkingRuntime: true },
          ),
        ).rejects.toThrow("preserved");
        expect(stopped).toEqual([]);
        expect(await exists(join(sessionDirectory, "working-runtime.sqlite"))).toBe(true);

        await supervisor.endSession(exact, { removeState: true, discardWorkingRuntime: true });
        expect(stopped).toEqual([
          { profileDirectory: join(sessionDirectory, "profile"), pid: 2001 },
        ]);
        expect(await exists(sessionDirectory)).toBe(false);
        // Ending again finds nothing, which the control plane treats as ended.
        await expect(supervisor.endSession(exact, { removeState: true })).rejects.toMatchObject({
          code: "resource_not_found",
        });
      } finally {
        await supervisor.close();
      }
    });
  });

  test("retiring a browser this controller lost stops its exact process and keeps its state", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      // The task moved to another machine after an agent restart left this
      // browser running detached: the control plane retires the exact
      // generation and keeps the profile and downloads on disk.
      const stopped: Array<{ profileDirectory: string; pid: number | null }> = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        stopEndedProcess: async (profileDirectory, recorded) => {
          stopped.push({ profileDirectory, pid: recorded?.pid ?? null });
        },
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        await expect(
          supervisor.endSession(
            { ...exact, controllerGeneration: "controller-other" },
            { removeState: false, discardWorkingRuntime: true },
          ),
        ).rejects.toThrow("preserved");
        expect(stopped).toEqual([]);

        await supervisor.endSession(exact, { removeState: false, discardWorkingRuntime: true });
        expect(stopped).toEqual([
          { profileDirectory: join(sessionDirectory, "profile"), pid: 2001 },
        ]);
        expect(await exists(join(sessionDirectory, "profile"))).toBe(true);
        const journal = await SqliteBrowserWorkingRuntimeJournal.open(
          { sessionDirectory, ...exact },
          true,
        );
        try {
          expect(journal.latest()).toMatchObject({
            intent: "retire",
            state: "completed",
            process: null,
          });
        } finally {
          journal.close();
        }
        // A retried retirement is idempotent; it only rechecks for survivors.
        await supervisor.endSession(exact, { removeState: false, discardWorkingRuntime: true });
        expect(stopped.at(-1)).toEqual({
          profileDirectory: join(sessionDirectory, "profile"),
          pid: null,
        });
        // A resume can never adopt the retired directory as a live browser.
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow();
      } finally {
        await supervisor.close();
      }
    });
  });

  test("an interrupted launch is set aside intact only when no browser runs its profile", async () => {
    await withInterruptedLaunchFixture(async ({ options, rootDirectory }) => {
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const profileDirectory = join(sessionDirectory, "profile");
      await writeFile(join(profileDirectory, "synthetic-profile-state"), "retained");
      let profileUnused = false;
      const proofs: string[] = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        assertProfileUnused: async (profile) => {
          proofs.push(profile);
          if (!profileUnused) throw new Error("synthetic profile owner");
        },
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        // The launch never recorded completion, so it can't be adopted, and
        // ordinary cleanup keeps refusing because its profile was retained.
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow("preserved");
        await expect(supervisor.endSession(exact, { removeState: true })).rejects.toThrow(
          "preserved",
        );
        // Setting aside needs removeState, the exact generation and a proof
        // that no browser runs the profile; otherwise nothing moves.
        await expect(
          supervisor.endSession(exact, { setAsideInterruptedLaunch: true }),
        ).rejects.toThrow("preserved");
        await expect(
          supervisor.endSession(
            { ...exact, controllerGeneration: "controller-other" },
            { removeState: true, setAsideInterruptedLaunch: true },
          ),
        ).rejects.toThrow("preserved");
        await expect(
          supervisor.endSession(exact, { removeState: true, setAsideInterruptedLaunch: true }),
        ).rejects.toThrow("preserved");
        expect(proofs).toEqual([profileDirectory]);
        expect(await readFile(join(profileDirectory, "synthetic-profile-state"), "utf8")).toBe(
          "retained",
        );

        profileUnused = true;
        const identity = await stat(sessionDirectory);
        await supervisor.endSession(exact, { removeState: true, setAsideInterruptedLaunch: true });
        const setAside = join(
          rootDirectory,
          "set-aside",
          options.browserSessionId,
          options.controllerGeneration,
        );
        expect(await exists(sessionDirectory)).toBe(false);
        // The whole directory moved as is: same inode, profile bytes and receipts.
        expect((await stat(setAside)).ino).toBe(identity.ino);
        expect(await readFile(join(setAside, "profile", "synthetic-profile-state"), "utf8")).toBe(
          "retained",
        );
        const journal = await SqliteBrowserWorkingRuntimeJournal.open(
          { ...exact, sessionDirectory: setAside },
          true,
        );
        try {
          expect(journal.latest()).toMatchObject({
            intent: "launch",
            state: "dispatched",
            process: null,
          });
        } finally {
          journal.close();
        }

        // A retry finds nothing left, which the control plane treats as ended,
        // and never touches the set-aside copy.
        await expect(
          supervisor.endSession(exact, { removeState: true, setAsideInterruptedLaunch: true }),
        ).rejects.toMatchObject({ code: "resource_not_found" });
        // The same browser can launch again under a new generation.
        const next = await supervisor.createSession({
          ...options,
          controllerGeneration: "controller-97",
        });
        expect(next.controllerGeneration).toBe("controller-97");
        expect(await readFile(join(setAside, "profile", "synthetic-profile-state"), "utf8")).toBe(
          "retained",
        );
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a completed launch is never set aside", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const proofs: string[] = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        assertProfileUnused: async (profile) => {
          proofs.push(profile);
        },
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        await expect(
          supervisor.endSession(
            {
              browserSessionId: options.browserSessionId,
              controllerGeneration: options.controllerGeneration,
            },
            { removeState: true, setAsideInterruptedLaunch: true },
          ),
        ).rejects.toThrow("preserved");
        expect(proofs).toEqual([]);
        expect(await exists(join(sessionDirectory, "working-runtime.sqlite"))).toBe(true);
        expect(await exists(join(rootDirectory, "set-aside"))).toBe(false);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("an existing set-aside copy is never overwritten", async () => {
    await withInterruptedLaunchFixture(async ({ options, rootDirectory }) => {
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      await writeFile(join(sessionDirectory, "profile", "synthetic-profile-state"), "current");
      // A copy of this generation was already set aside (for example by an
      // earlier attempt whose session directory was later recreated).
      const setAside = join(
        rootDirectory,
        "set-aside",
        options.browserSessionId,
        options.controllerGeneration,
      );
      await mkdir(join(setAside, "profile"), { recursive: true });
      await writeFile(join(setAside, "profile", "synthetic-profile-state"), "retained earlier");
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        await expect(
          supervisor.endSession(
            {
              browserSessionId: options.browserSessionId,
              controllerGeneration: options.controllerGeneration,
            },
            { removeState: true, setAsideInterruptedLaunch: true },
          ),
        ).rejects.toThrow("preserved");
        // Both copies stay exactly where and as they were.
        expect(
          await readFile(join(sessionDirectory, "profile", "synthetic-profile-state"), "utf8"),
        ).toBe("current");
        expect(await exists(join(sessionDirectory, "working-runtime.sqlite"))).toBe(true);
        expect(await readFile(join(setAside, "profile", "synthetic-profile-state"), "utf8")).toBe(
          "retained earlier",
        );
      } finally {
        await supervisor.close();
      }
    });
  });

  test("update idle proof admits quiescent preserved sessions and blocks in-flight or unrecoverable ones", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const dispatched = deferred(),
        release = deferred();
      let clock = 1_000_000;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        now: () => clock,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context, {
            dispatch: async () => {
              dispatched.resolve();
              await release.promise;
            },
          }),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
        }),
      });
      try {
        const created = await supervisor.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        // A quiescent session whose owned browser shutdown preserves is no
        // reason to refuse a restart once its agent has paused.
        expect(supervisor.isIdle()).toBe(false);
        clock += RECENT_USE_UPDATE_HOLD_MS;
        expect(supervisor.isIdle()).toBe(true);
        const running = supervisor.action(command(created.observation!));
        await dispatched.promise;
        expect(supervisor.isIdle()).toBe(false);
        release.resolve();
        await running;
        await Bun.sleep(1);
        expect(supervisor.isIdle()).toBe(false);
        clock += RECENT_USE_UPDATE_HOLD_MS;
        expect(supervisor.isIdle()).toBe(true);
        // A launch without a durable working runtime cannot be reattached.
        await supervisor.createSession({ ...reference(46), headed: false });
        expect(supervisor.isIdle()).toBe(false);
      } finally {
        release.resolve();
        await supervisor.close();
      }
    });
  });

  test("graceful shutdown preserves exact profile recovery without replaying uncertain input", async () => {
    // Without live detach, recovery relaunches in the exact preserved profile.
    await withWorkingCrashFixture(async ({ options, action, rootDirectory }) => {
      let dispatches = 0;
      const contexts: BrowserSupervisorDriverContext[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => {
            contexts.push(context);
            return {
              ...fakeDriver(context, {
                dispatch: () => {
                  dispatches++;
                },
              }),
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            };
          },
        });
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      const profile = contexts[0]!.profileDirectory;
      const identity = await stat(profile);
      await writeFile(join(profile, "synthetic-profile-state"), "retained");
      await first.close();
      const second = await open();
      try {
        const result = await second.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        expect(result.browserSessionId).toBe(options.browserSessionId);
        expect(result.controllerGeneration).toBe(options.controllerGeneration);
        expect(contexts[1]!.profileDirectory).toBe(profile);
        expect((await stat(profile)).ino).toBe(identity.ino);
        expect(await readFile(join(profile, "synthetic-profile-state"), "utf8")).toBe("retained");
        expect((await second.action(action)).state).toBe("outcome_unknown");
        expect(dispatches).toBe(0);
      } finally {
        await second.close();
      }
    });
  });

  test.each(["live", "exited"] as const)(
    "completed %s receipt preserves exact directory and never replays an accepted action",
    async (processState) => {
      await withWorkingCrashFixture(async ({ options, action, rootDirectory }) => {
        let drivers = 0,
          dispatches = 0;
        const contexts: BrowserSupervisorDriverContext[] = [];
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => processState,
          createDriver: async (context) => {
            drivers++;
            contexts.push(context);
            const driver = fakeDriver(context, {
              dispatch: () => {
                dispatches++;
              },
            });
            return {
              ...driver,
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            };
          },
        });
        try {
          const result = await supervisor.createSession({
            ...options,
            recoverExistingWorkingDirectory: true,
          });
          expect(result.browserSessionId === options.browserSessionId).toBe(true);
          expect(result.controllerGeneration === options.controllerGeneration).toBe(true);
          expect(drivers).toBe(1);
          expect(
            contexts[0]?.recoverOwnedProcess?.profileDirectory === contexts[0]?.profileDirectory,
          ).toBe(true);
          expect(contexts[0]?.restoredProfile).toBe(false);
          expect(result.observation!.target.url).toBe("about:blank");
          const receipt = await supervisor.action(action);
          expect(receipt.state).toBe("outcome_unknown");
          expect(dispatches).toBe(0);
          expect((await supervisor.action(action)).state).toBe("outcome_unknown");
          expect(dispatches).toBe(0);
        } finally {
          await supervisor.close();
        }
      });
    },
  );

  test.each([
    "missing",
    "symlink",
    "replaced",
    "generation",
    "token",
    "placement",
    "headed",
    "unknown",
    "no-proof",
  ] as const)(
    "%s recovery evidence denies before driver creation and preserves the directory",
    async (kind) => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        const profile = join(sessionDirectory, "profile");
        if (kind === "missing") await rm(profile, { recursive: true });
        if (kind === "symlink") {
          const target = join(rootDirectory, "synthetic-profile");
          await mkdir(target);
          await rm(profile, { recursive: true });
          await symlink(target, profile);
        }
        if (kind === "replaced") {
          await rename(profile, `${profile}.original`);
          await mkdir(profile);
        }
        if (kind === "unknown" || kind === "no-proof") {
          const journal = await SqliteBrowserWorkingRuntimeJournal.open({
            ...options,
            sessionDirectory,
          });
          const previous = journal.latest()!;
          const claim = journal.begin({ ...previous, process: null });
          if (kind === "no-proof") journal.complete(claim, null);
          journal.close();
        }
        let drivers = 0;
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "live",
          createDriver: async (context) => {
            drivers++;
            return fakeDriver(context);
          },
        });
        const requested = {
          ...options,
          recoverExistingWorkingDirectory: true as const,
          ...(kind === "generation" ? { controllerGeneration: "different-generation" } : {}),
          ...(kind === "headed" ? { headed: true } : {}),
          workingRuntimeAuthority: {
            ...workingAuthority,
            ...(kind === "token" ? { tokenGeneration: 2 } : {}),
            ...(kind === "placement" ? { placementDigest: "d".repeat(64) } : {}),
          },
        };
        try {
          const before = await readFile(join(sessionDirectory, "working-runtime.sqlite"));
          await expect(supervisor.createSession(requested)).rejects.toThrow("preserved");
          expect(drivers).toBe(0);
          expect(
            (await readFile(join(sessionDirectory, "working-runtime.sqlite"))).equals(before),
          ).toBe(true);
          expect(supervisor.listSessions()).toEqual([]);
          if (kind === "missing") expect(await exists(profile)).toBe(false);
        } finally {
          await supervisor.close();
        }
      });
    },
  );

  test.each(["unknown-process", "headless-exit", "unadmitted-create"] as const)(
    "%s cannot turn a completed receipt into a new launch",
    async (kind) => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        let drivers = 0;
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => {
            if (kind === "unknown-process") throw new Error("synthetic unproven identity");
            return "exited";
          },
          createDriver: async (context) => {
            drivers++;
            return fakeDriver(context);
          },
        });
        try {
          await expect(
            supervisor.createSession({
              ...options,
              ...(kind === "unadmitted-create" ? {} : { recoverExistingWorkingDirectory: true }),
            }),
          ).rejects.toThrow("preserved");
          expect(drivers).toBe(0);
        } finally {
          await supervisor.close();
        }
      }, kind === "headless-exit");
    },
  );

  test("failed accepted reattach detaches transport, preserves owned Chrome, and reinstates its receipt", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        drivers = 0;
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const before = await SqliteBrowserWorkingRuntimeJournal.open(
        { ...options, sessionDirectory },
        true,
      );
      const base = before.latest()!;
      before.close();
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => {
          drivers++;
          return {
            ...fakeDriver(context),
            async start() {
              throw new Error("synthetic accepted transport disappeared");
            },
            async close() {
              closes++;
            },
            async detach() {
              detaches++;
            },
          };
        },
      });
      try {
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow();
        const journal = await SqliteBrowserWorkingRuntimeJournal.open(
          { ...options, sessionDirectory },
          true,
        );
        try {
          // The live browser it started from is recorded as the latest again.
          const latest = journal.latest()!;
          expect(latest.operationId === base.operationId).toBe(false);
          expect(latest).toMatchObject({
            intent: base.intent,
            state: "completed",
            process: base.process,
            profile: base.profile,
            directoryLaunchAllowed: base.directoryLaunchAllowed,
          });
        } finally {
          journal.close();
        }
        // So the same browser can be recovered again rather than refused.
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow("synthetic accepted transport disappeared");
        expect({ closes, detaches, drivers }).toEqual({ closes: 0, detaches: 2, drivers: 2 });
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a failed relaunch closes the browser it started, so the next recovery relaunches", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        starts = 0,
        relaunchedRunning = false;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        // The recorded browser is gone, so recovery relaunches the profile.
        inspectOwnedProcess: async () => "exited",
        // The profile counts as in use while a relaunched browser runs.
        assertProfileUnused: async () => {
          if (relaunchedRunning) throw new Error("synthetic profile in use");
        },
        createDriver: async (context) => {
          const driver = fakeDriver(context);
          return {
            ...driver,
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            async start(url?: string) {
              relaunchedRunning = true;
              starts++;
              if (starts === 1) throw new Error("synthetic start failure after launch");
              return await driver.start(url);
            },
            async close() {
              closes++;
              relaunchedRunning = false;
              await driver.close();
            },
            async detach() {
              detaches++;
            },
          };
        },
      });
      try {
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow();
        // The browser this recovery launched was stopped, not left running.
        expect({ closes, detaches, relaunchedRunning }).toEqual({
          closes: 1,
          detaches: 0,
          relaunchedRunning: false,
        });
        const result = await supervisor.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        expect(result.browserSessionId).toBe(options.browserSessionId);
        expect(starts).toBe(2);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a failed reattach whose transport did not detach keeps the browser refused", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let drivers = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => {
          drivers++;
          return {
            ...fakeDriver(context),
            async start() {
              throw new Error("synthetic accepted transport disappeared");
            },
            async detach() {
              throw new Error("synthetic detach failed");
            },
          };
        },
      });
      try {
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow();
        const journal = await SqliteBrowserWorkingRuntimeJournal.open(
          {
            ...options,
            sessionDirectory: join(rootDirectory, "sessions", options.browserSessionId),
          },
          true,
        );
        try {
          expect(journal.latest()?.state).toBe("dispatched");
        } finally {
          journal.close();
        }
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow("preserved");
        expect(drivers).toBe(1);
      } finally {
        // Closing reports the same unsettled cleanup.
        await expect(supervisor.close()).rejects.toThrow("shutdown failed");
      }
    });
  });

  test("a reattach cut short by a controller restart is recovered from the receipt it started from", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const writer = await SqliteBrowserWorkingRuntimeJournal.open({
        ...options,
        sessionDirectory,
      });
      const base = writer.latest()!;
      // The earlier controller claimed the reattach and died before it settled.
      writer.begin({ ...base, intent: "launch", process: null }, base.operationId);
      writer.close();
      let drivers = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => {
          drivers++;
          return {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          };
        },
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(drivers).toBe(1);
        const journal = await SqliteBrowserWorkingRuntimeJournal.open(
          { ...options, sessionDirectory },
          true,
        );
        try {
          expect(journal.latest()).toMatchObject({
            intent: "launch",
            state: "completed",
            process: base.process,
          });
        } finally {
          journal.close();
        }
      } finally {
        await supervisor.close();
      }
    });
  });

  test("startup preserves durable owned/unknown histories; explicit close retires exactly that directory", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      // Invalid PID sidecar proves startup never enters the destructive reaper
      // for this durable history. No real process/browser is probed or killed.
      await writeFile(join(sessionDirectory, "browser.pid"), "invalid");
      const startup = await BrowserSupervisor.open({ rootDirectory });
      await startup.close();
      expect(await readFile(join(sessionDirectory, "browser.pid"), "utf8")).toBe("invalid");
      let closed = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          async close() {
            closed++;
          },
        }),
      });
      await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
      await supervisor.endSession(options);
      expect(closed).toBe(1);
      const journal = await SqliteBrowserWorkingRuntimeJournal.open(
        { ...options, sessionDirectory },
        true,
      );
      try {
        expect(journal.latest()?.intent).toBe("retire");
        expect(journal.latest()?.state).toBe("completed");
      } finally {
        journal.close();
      }
      await expect(
        supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
      ).rejects.toThrow("preserved");
      expect(closed).toBe(1);
      await supervisor.close();
      // Unrelated old directories still pass through existing bounded cleanup.
      await rm(join(sessionDirectory, "working-runtime.sqlite"));
      await expect(BrowserSupervisor.open({ rootDirectory })).rejects.toThrow("PID is invalid");
    });
  });

  test("failed retirement start preserves the live process and exact cleanup holder before any close", async () => {
    await withWorkingCrashFixture(async ({ options, action, rootDirectory }) => {
      let closes = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          async close() {
            closes++;
          },
        }),
      });
      await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
      const sessions = (
        supervisor as unknown as {
          sessions: Map<
            string,
            {
              lifecycle: string;
              sessionDirectory: string;
              driver: BrowserSupervisorDriver;
              workingJournal: SqliteBrowserWorkingRuntimeJournal;
              workingReceipt: BrowserWorkingRuntimeReceipt;
              journal: SqliteBrowserOperationJournal;
              stateJournal: SqliteBrowserStateTransferJournal;
              downloadStore: BrowserDownloadStore;
            }
          >;
        }
      ).sessions;
      const runtime = sessions.get(options.browserSessionId)!;
      const directory = await stat(runtime.sessionDirectory);
      const originalReceipt = runtime.workingReceipt;
      const journal = (
        runtime.workingJournal as unknown as {
          journal: SqliteInteractionOperationJournal<BrowserWorkingRuntimeReceipt>;
        }
      ).journal;
      const originalWrite = journal.write.bind(journal);
      const failure = new Error("synthetic retirement dispatch persistence failure");
      const write = spyOn(journal, "write").mockImplementationOnce((record) => {
        expect(record.receipt.intent).toBe("retire");
        expect(record.receipt.state).toBe("prepared");
        originalWrite(record);
        throw failure;
      });
      const workingClose = spyOn(runtime.workingJournal, "close");
      const actionClose = spyOn(runtime.journal, "close");
      const stateClose = spyOn(runtime.stateJournal, "close");
      const downloadClose = spyOn(runtime.downloadStore, "close");
      const interrupt = spyOn(runtime.downloadStore, "interruptInProgress");
      const dispatch = spyOn(runtime.driver, "dispatch");
      try {
        const rejected = await supervisor
          .endSession(options, { removeState: true })
          .catch((error) => error);
        expect(rejected).toBe(failure);
        expect(closes).toBe(0);
        expect(
          [workingClose, actionClose, stateClose, downloadClose, interrupt].map(
            (spy) => spy.mock.calls.length,
          ),
        ).toEqual([0, 0, 0, 0, 0]);
        expect(sessions.get(options.browserSessionId)).toBe(runtime);
        expect(runtime.lifecycle).toBe("ending");
        expect(runtime.workingReceipt).toBe(originalReceipt);
        expect(supervisor.isIdle()).toBe(false);
        const retained = await stat(runtime.sessionDirectory);
        expect([retained.dev, retained.ino]).toEqual([directory.dev, directory.ino]);
        const partial = runtime.workingJournal.latest()!;
        expect(partial.intent).toBe("retire");
        expect(partial.state).toBe("prepared");
        await expect(supervisor.action({ ...action, operationId: randomUUID() })).rejects.toThrow();
        expect(dispatch).not.toHaveBeenCalled();
        expect(runtime.workingJournal.latest()).toEqual(partial);
        await supervisor.endSession(options, { removeState: true });
        expect(closes).toBe(1);
        expect(runtime.workingReceipt.intent).toBe("retire");
        expect(runtime.workingReceipt.state).toBe("completed");
        expect(sessions.has(options.browserSessionId)).toBe(false);
        expect(await exists(runtime.sessionDirectory)).toBe(false);
      } finally {
        for (const spy of [
          write,
          workingClose,
          actionClose,
          stateClose,
          downloadClose,
          interrupt,
          dispatch,
        ])
          spy.mockRestore();
        await supervisor.close();
      }
    });
  });

  test("retirement persistence failure settles other stores and preserves exact cleanup retry", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          async close() {
            closes++;
          },
        }),
      });
      await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
      const sessions = (
        supervisor as unknown as {
          sessions: Map<
            string,
            {
              sessionDirectory: string;
              workingJournal: SqliteBrowserWorkingRuntimeJournal;
              workingReceipt: BrowserWorkingRuntimeReceipt | null;
              journal: SqliteBrowserOperationJournal;
              stateJournal: SqliteBrowserStateTransferJournal;
              downloadStore: BrowserDownloadStore | null;
            }
          >;
        }
      ).sessions;
      const runtime = sessions.get(options.browserSessionId)!;
      const directoryIdentity = await stat(runtime.sessionDirectory);
      const failure = new Error("synthetic retirement persistence failure");
      const complete = spyOn(runtime.workingJournal, "complete").mockImplementationOnce(() => {
        expect(closes).toBe(1);
        throw failure;
      });
      const workingClose = spyOn(runtime.workingJournal, "close");
      const actionClose = spyOn(runtime.journal, "close");
      const stateClose = spyOn(runtime.stateJournal, "close");
      const downloadClose = spyOn(runtime.downloadStore!, "close");
      try {
        const rejected = await supervisor
          .endSession(options, { removeState: true })
          .catch((error) => error);
        expect({
          action: actionClose.mock.calls.length,
          state: stateClose.mock.calls.length,
          download: downloadClose.mock.calls.length,
        }).toEqual({ action: 1, state: 1, download: 1 });
        expect(rejected).toBeInstanceOf(AggregateError);
        expect((rejected as AggregateError).errors).toEqual([failure]);
        expect(workingClose).not.toHaveBeenCalled();
        expect(runtime.downloadStore).toBeNull();
        expect(sessions.get(options.browserSessionId)).toBe(runtime);
        expect(supervisor.isIdle()).toBe(false);
        const retainedDirectory = await stat(runtime.sessionDirectory);
        expect([retainedDirectory.dev, retainedDirectory.ino]).toEqual([
          directoryIdentity.dev,
          directoryIdentity.ino,
        ]);
        const retirement = runtime.workingJournal.latest()!;
        expect(retirement.intent).toBe("retire");
        expect(retirement.state).toBe("dispatched");
        expect(runtime.workingReceipt?.operationId).toBe(retirement.operationId);

        await supervisor.endSession(options, { removeState: true });
        expect(closes).toBe(2);
        expect(complete).toHaveBeenCalledTimes(2);
        expect(runtime.workingReceipt?.operationId).toBe(retirement.operationId);
        expect(runtime.workingReceipt?.state).toBe("completed");
        expect(workingClose).toHaveBeenCalledTimes(1);
        expect(sessions.has(options.browserSessionId)).toBe(false);
        expect(supervisor.isIdle()).toBe(true);
        expect(await exists(runtime.sessionDirectory)).toBe(false);
      } finally {
        for (const spy of [complete, workingClose, actionClose, stateClose, downloadClose])
          spy.mockRestore();
        await supervisor.close();
      }
    });
  });

  test("an unconfirmed explicit close keeps retirement dispatched; exact retry alone may complete it", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "live",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          async close() {
            closes++;
            if (closes === 1) throw new Error("synthetic unconfirmed close");
          },
        }),
      });
      const latest = async () => {
        const reader = await SqliteBrowserWorkingRuntimeJournal.open(
          {
            ...options,
            sessionDirectory: join(rootDirectory, "sessions", options.browserSessionId),
          },
          true,
        );
        try {
          const receipt = reader.latest()!;
          return { operationId: receipt.operationId, intent: receipt.intent, state: receipt.state };
        } finally {
          reader.close();
        }
      };
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        await expect(supervisor.endSession(options)).rejects.toThrow("cleanup");
        const before = await latest();
        expect(before.intent).toBe("retire");
        expect(before.state).toBe("dispatched");
        expect(closes).toBe(1);
        await supervisor.endSession(options);
        const after = await latest();
        expect(after.operationId === before.operationId).toBe(true);
        expect(after.intent).toBe("retire");
        expect(after.state).toBe("completed");
        expect(closes).toBe(2);
        await expect(supervisor.endSession(options)).rejects.toThrow("preserved");
        expect(closes).toBe(2);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("graceful shutdown keeps the live browser running and the successor adopts it", async () => {
    await withWorkingCrashFixture(async ({ options, action, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        dispatches = 0;
      const contexts: BrowserSupervisorDriverContext[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "live",
          createDriver: async (context) => {
            contexts.push(context);
            return {
              ...fakeDriver(context, {
                dispatch: () => {
                  dispatches++;
                },
              }),
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
              close: async () => {
                closes++;
              },
              detach: async () => {
                detaches++;
              },
            };
          },
        });
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      await first.close();
      expect({ closes, detaches }).toEqual({ closes: 0, detaches: 1 });
      const second = await open();
      try {
        const result = await second.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        expect(result.browserSessionId).toBe(options.browserSessionId);
        expect(contexts).toHaveLength(2);
        expect(contexts[1]!.recoverOwnedProcess?.profileDirectory).toBe(
          contexts[0]!.profileDirectory,
        );
        expect(contexts[1]!.restoredProfile).toBe(false);
        // An action the old controller never confirmed is not replayed.
        expect((await second.action(action)).state).toBe("outcome_unknown");
        expect(dispatches).toBe(0);
      } finally {
        await second.close();
      }
      // The successor also shut down gracefully, so it kept the browser too.
      expect({ closes, detaches }).toEqual({ closes: 0, detaches: 2 });
    });
  });

  test("an idle browser is closed with its profile kept and relaunches on its next use", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const contexts: BrowserSupervisorDriverContext[] = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => {
          contexts.push(context);
          return {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              closes++;
              processState = "exited";
            },
            detach: async () => {
              detaches++;
            },
          };
        },
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const session = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        clock += 59_000;
        await supervisor.listTargets(session);
        clock += 59_000;
        // Used 59 s ago: still within the idle time.
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        clock += 2_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
        // Closed, not detached: the browser process stopped.
        expect({ closes, detaches }).toEqual({ closes: 1, detaches: 0 });
        await expect(supervisor.listTargets(session)).rejects.toMatchObject({
          code: "resource_not_found",
        });
        // The control plane's recovery relaunches the same profile.
        const recovered = await supervisor.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        expect(recovered.browserSessionId).toBe(options.browserSessionId);
        expect(contexts).toHaveLength(2);
        expect(contexts[1]!.profileDirectory).toBe(contexts[0]!.profileDirectory);
        // Its recorded browser has exited, so the runner launches a new one on
        // the same profile (with --restore-last-session) instead of reattaching.
        expect(contexts[1]!.allowOwnedProcessLaunch).toBe(true);
      } finally {
        await supervisor.close();
      }
    });
  });

  const RELAUNCH_FIXTURE_URL = "https://page.example.test/";

  test("an agent's deliberate wait keeps its idle browser until the wait's deadline, capped from its last use", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 10 * 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          close: async () => {
            closes++;
            processState = "exited";
          },
          detach: async () => undefined,
        }),
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const session = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        await supervisor.listTargets(session);
        const lastUse = clock;
        // A hold for another generation, or one already past, holds nothing.
        expect(
          await supervisor.holdForWait(
            { ...session, controllerGeneration: "other" },
            { until: clock + 60_000 },
          ),
        ).toBe(false);
        expect(await supervisor.holdForWait(session, { until: clock - 1 })).toBe(false);
        // The agent waits 25 minutes, well past the 10 idle minutes.
        expect(await supervisor.holdForWait(session, { until: lastUse + 25 * 60_000 })).toBe(true);
        clock = lastUse + 24 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        expect(closes).toBe(0);
        // The wait timed out: the turn it resumes gets the normal idle time
        // from then to use the browser again, and an unused browser then stops.
        clock = lastUse + 35 * 60_000 - 1;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        clock = lastUse + 35 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
        expect(closes).toBe(1);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("renewed holds keep a browser while they last, never shorten each other, and then the idle time counts", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 10 * 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          close: async () => {
            processState = "exited";
          },
          detach: async () => undefined,
        }),
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const session = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        await supervisor.listTargets(session);
        const lastUse = clock;
        // The session works on without the browser: the control plane renews
        // a short hold every few minutes.
        for (let minute = 0; minute <= 20; minute += 2) {
          clock = lastUse + minute * 60_000;
          expect(await supervisor.holdForWait(session, { until: clock + 5 * 60_000 })).toBe(true);
          expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        }
        // A late renewal from another API process, with an earlier time,
        // does not shorten the hold.
        expect(await supervisor.holdForWait(session, { until: lastUse + 10 * 60_000 })).toBe(true);
        // The session stopped after minute 20: no more renewals. The last hold
        // runs out at minute 25 and the normal idle time counts from then.
        clock = lastUse + 35 * 60_000 - 1;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        clock = lastUse + 35 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("repeated waits cannot keep a browser longer than the hold cap after its last use", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 10 * 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          close: async () => {
            processState = "exited";
          },
          detach: async () => undefined,
        }),
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const session = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        await supervisor.listTargets(session);
        const lastUse = clock;
        // Two 40-minute waits back to back; neither hold is a use.
        expect(await supervisor.holdForWait(session, { until: clock + 40 * 60_000 })).toBe(true);
        clock += 39 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        clock += 60_000;
        expect(await supervisor.holdForWait(session, { until: clock + 40 * 60_000 })).toBe(true);
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        // The hold ends at the cap; the normal idle time follows it.
        clock = lastUse + BROWSER_WAIT_HOLD_MAX_MS + 10 * 60_000 - 1;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        clock = lastUse + BROWSER_WAIT_HOLD_MAX_MS + 10 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
      } finally {
        await supervisor.close();
      }
    });
  });

  /** A supervisor whose drivers each have their own tab IDs and report what a
   * relaunch tells them about the tabs of the browser before. */
  const relaunchFixture = async (rootDirectory: string, clock: () => number) => {
    const state = {
      processState: "live" as "live" | "exited",
      drivers: 0,
      noted: [] as Array<{ instance: number; relaunched: BrowserRelaunchedTabs }>,
      /** Launches still to fail as their browser starts. */
      failingStarts: 0,
    };
    const open = () =>
      BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 60_000,
        now: clock,
        inspectOwnedProcess: async () => state.processState,
        assertProfileUnused: async () => undefined,
        stopEndedProcess: async () => {
          state.processState = "exited";
        },
        createDriver: async (context) => {
          state.drivers += 1;
          return {
            ...fakeDriver(
              context,
              {
                noteRelaunchedTabs: (instance, relaunched) =>
                  state.noted.push({ instance, relaunched }),
                tabUrl: RELAUNCH_FIXTURE_URL,
                start: () => {
                  if (state.failingStarts === 0) return;
                  state.failingStarts -= 1;
                  throw new Error("browser failed to start");
                },
              },
              state.drivers,
            ),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              state.processState = "exited";
            },
            detach: async () => undefined,
          };
        },
      });
    return { state, open };
  };

  test("a launch that fails leaves the stopped-tabs record for its retry", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      const { state, open } = await relaunchFixture(rootDirectory, () => clock);
      const supervisor = await open();
      try {
        const created = await supervisor.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        const oldTab = created.observation!.target.id;
        clock += 61_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
        const record = join(
          rootDirectory,
          "sessions",
          options.browserSessionId,
          "stopped-browser-tabs.json",
        );
        state.failingStarts = 1;
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow();
        // Still there for the retry, which explains the old tab.
        expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
          reason: "idle_release",
          tabs: [{ targetId: oldTab }],
        });
        expect(state.noted).toEqual([]);
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [replacement] = await supervisor.listTargets(options);
        expect(state.noted).toEqual([
          {
            instance: state.drivers,
            relaunched: {
              reason: "idle_release",
              idleReleaseMinutes: 1,
              tabs: [{ targetId: oldTab, replacementId: replacement!.id }],
              restoredTargetIds: [replacement!.id],
            },
          },
        ]);
        await expect(readFile(record)).rejects.toThrow();
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a browser relaunched after its idle release learns which tab replaced each old one", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      const { state, open } = await relaunchFixture(rootDirectory, () => clock);
      const supervisor = await open();
      try {
        const created = await supervisor.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        const oldTab = created.observation!.target.id;
        clock += 61_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
        const record = join(
          rootDirectory,
          "sessions",
          options.browserSessionId,
          "stopped-browser-tabs.json",
        );
        expect(JSON.parse(await readFile(record, "utf8"))).toMatchObject({
          version: 2,
          reason: "idle_release",
          idleReleaseMinutes: 1,
          tabs: [{ targetId: oldTab, urlHash: tabUrlHash(RELAUNCH_FIXTURE_URL), selected: true }],
        });
        expect(state.noted).toEqual([]);
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [replacement] = await supervisor.listTargets(options);
        expect(replacement!.id).not.toBe(oldTab);
        expect(state.noted).toEqual([
          {
            instance: 2,
            relaunched: {
              reason: "idle_release",
              idleReleaseMinutes: 1,
              tabs: [{ targetId: oldTab, replacementId: replacement!.id }],
              restoredTargetIds: [replacement!.id],
            },
          },
        ]);
        // Used once: the record describes only that relaunch.
        await expect(readFile(record)).rejects.toThrow();
      } finally {
        await supervisor.close();
      }
    });
  });

  test("every successful launch takes the stopped-tabs record, and only a relaunch applies it", async () => {
    const writeRecord = async (sessionDirectory: string) => {
      await mkdir(sessionDirectory, { recursive: true });
      await writeFile(
        join(sessionDirectory, "stopped-browser-tabs.json"),
        JSON.stringify({
          version: 2,
          reason: "idle_release",
          stoppedAt: "2026-01-02T03:04:05.000Z",
          tabs: [{ targetId: "old", urlHash: tabUrlHash(RELAUNCH_FIXTURE_URL), selected: true }],
        }),
      );
    };
    // A fresh launch relaunches no profile: the record is removed unapplied,
    // so no later launch can misuse it.
    const directory = await mkdtemp("/tmp/ogw-");
    try {
      const options = { ...reference(96), headed: false };
      const sessionDirectory = join(directory, "sessions", options.browserSessionId);
      await writeRecord(sessionDirectory);
      const { state, open } = await relaunchFixture(directory, () => 1_000_000);
      const supervisor = await open();
      try {
        await supervisor.createSession(options);
        await expect(
          readFile(join(sessionDirectory, "stopped-browser-tabs.json")),
        ).rejects.toThrow();
        expect(state.noted).toEqual([]);
      } finally {
        await supervisor.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    // A recovered launch that reattaches the live browser takes it too.
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      await writeRecord(sessionDirectory);
      const { state, open } = await relaunchFixture(rootDirectory, () => 1_000_000);
      const supervisor = await open();
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(state.processState).toBe("live");
        await expect(
          readFile(join(sessionDirectory, "stopped-browser-tabs.json")),
        ).rejects.toThrow();
        expect(state.noted).toEqual([]);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a browser relaunched after a controller restart says so, and a reattached one keeps its tabs", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      const { state, open } = await relaunchFixture(rootDirectory, () => clock);
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      // Handed off live at shutdown, then reattached by the successor: the
      // same browser with the same tabs, so there is nothing to explain.
      await first.close();
      const second = await open();
      let oldTab: string;
      try {
        await second.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(state.processState).toBe("live");
        expect(state.noted).toEqual([]);
        oldTab = (await second.listTargets(options))[0]!.id;
      } finally {
        await second.close();
      }
      // Handed off again; this time the browser is gone before its session
      // returns, so a new one reopens its tabs.
      const third = await open();
      try {
        clock += 61_000;
        expect(await third.releaseDetachedBrowsers()).toEqual([options.browserSessionId]);
        expect(state.processState).toBe("exited");
        await third.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [replacement] = await third.listTargets(options);
        expect(state.noted).toEqual([
          {
            instance: 3,
            relaunched: {
              reason: "controller_restart",
              tabs: [{ targetId: oldTab, replacementId: replacement!.id }],
              restoredTargetIds: [replacement!.id],
            },
          },
        ]);
      } finally {
        await third.close();
      }
    });
  });

  test("a browser that ended together with its controller explains its blank tab at the next launch", async () => {
    // The crash fixture's controller exited without stopping anything, as when
    // the sandbox it ran in is discarded; its browser is gone too.
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const oldTab = `target-${options.browserSessionId}-1`;
      const { state, open } = await relaunchFixture(rootDirectory, () => 1_000_000);
      state.processState = "exited";
      // The relaunched browser's own tab IDs differ from the lost one's.
      state.drivers = 1;
      const supervisor = await open();
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [replacement] = await supervisor.listTargets(options);
        expect(replacement!.id).not.toBe(oldTab);
        // A blank tab never matches a reopened one, so it is explained as replaced.
        expect(state.noted).toEqual([
          {
            instance: 2,
            relaunched: {
              reason: "browser_lost",
              tabs: [{ targetId: oldTab, replacementId: null }],
              restoredTargetIds: [replacement!.id],
            },
          },
        ]);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a browser that ended together with its controller reopens its pages under their IDs", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const { state, open } = await relaunchFixture(rootDirectory, () => 1_000_000);
      const first = await open();
      const second = await open();
      try {
        await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [oldTab] = await first.listTargets(options);
        expect(oldTab!.url).toBe(RELAUNCH_FIXTURE_URL);
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        expect(
          JSON.parse(await readFile(join(sessionDirectory, "live-browser-tabs.json"), "utf8")),
        ).toEqual({
          version: 1,
          tabs: [
            { targetId: oldTab!.id, urlHash: tabUrlHash(RELAUNCH_FIXTURE_URL), selected: true },
          ],
        });
        // The sandbox is discarded: browser and controller end at once and
        // nothing records a stop. The first controller is never used again.
        state.processState = "exited";
        await second.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const [replacement] = await second.listTargets(options);
        expect(state.noted).toEqual([
          {
            instance: 2,
            relaunched: {
              reason: "browser_lost",
              tabs: [{ targetId: oldTab!.id, replacementId: replacement!.id }],
              restoredTargetIds: [replacement!.id],
            },
          },
        ]);
        // The new browser's record replaces the old one.
        expect(
          JSON.parse(await readFile(join(sessionDirectory, "live-browser-tabs.json"), "utf8")),
        ).toMatchObject({ version: 1, tabs: [{ selected: true }] });
      } finally {
        await second.close();
      }
    });
  });

  describe("removing a finished session's files", () => {
    async function withStored(
      hooks: Pick<
        Parameters<typeof BrowserSupervisor.open>[0],
        "stopEndedProcess" | "assertProfileUnused"
      >,
      fn: (stored: {
        supervisor: BrowserSupervisor;
        id: string;
        directory: string;
        kept: () => Promise<boolean>;
      }) => Promise<void>,
    ) {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "live",
          createDriver: async (context) => fakeDriver(context),
          ...hooks,
        });
        await supervisor.releaseDetachedBrowsers();
        await supervisor.releaseAttachedLeftovers();
        const directory = join(rootDirectory, "sessions", options.browserSessionId);
        const kept = async () =>
          await stat(join(directory, "profile")).then(
            () => true,
            () => false,
          );
        try {
          expect(await kept()).toBe(true);
          await fn({ supervisor, id: options.browserSessionId, directory, kept });
        } finally {
          await supervisor.close();
        }
      });
    }

    test("stops the browser it recorded before its files go", async () => {
      const events: unknown[] = [];
      let profileKept: () => Promise<boolean> = async () => false;
      await withStored(
        {
          stopEndedProcess: async (profileDirectory, recorded) => {
            events.push({ profileDirectory, pid: recorded?.pid, kept: await profileKept() });
          },
          assertProfileUnused: async () => {
            events.push({ checked: true, kept: await profileKept() });
          },
        },
        async ({ supervisor, id, directory, kept }) => {
          profileKept = kept;
          expect(await supervisor.removeStoredSession(id, () => true)).toBe(true);
          expect(events).toEqual([
            { profileDirectory: join(directory, "profile"), pid: 2001, kept: true },
            { checked: true, kept: true },
          ]);
          expect(await kept()).toBe(false);
        },
      );
    });

    test.each(["the browser cannot be stopped", "a process still uses the profile"])(
      "keeps the files while %s",
      async (reason) => {
        const refuse = async () => {
          throw new Error(reason);
        };
        const stopFails = reason === "the browser cannot be stopped";
        await withStored(
          {
            stopEndedProcess: stopFails ? refuse : async () => undefined,
            assertProfileUnused: stopFails ? async () => undefined : refuse,
          },
          async ({ supervisor, id, kept }) => {
            // Without an inventory the profile counts as possibly in use.
            for (const usesProfile of [() => true, null]) {
              await expect(supervisor.removeStoredSession(id, usesProfile)).rejects.toThrow(reason);
              expect(await kept()).toBe(true);
            }
          },
        );
      },
    );

    test.each([
      ["stops the newest process it recorded", null, 2002],
      ["never stops a process recorded for another profile", "/synthetic/other/profile", null],
    ] as const)("%s", async (_name, otherProfile, expectedPid) => {
      const stopped: (number | null)[] = [];
      await withStored(
        {
          stopEndedProcess: async (_profileDirectory, recorded) => {
            stopped.push(recorded?.pid ?? null);
          },
          assertProfileUnused: async () => undefined,
        },
        async ({ supervisor, id, directory, kept }) => {
          const database = openSqliteFile(join(directory, "working-runtime.sqlite"), {
            strict: true,
          });
          try {
            const row = database
              .query<{ receipt_json: string }, []>(
                `SELECT receipt_json FROM interaction_operation_journal
                  WHERE receipt_json LIKE '%"pid":2001%' ORDER BY sequence DESC LIMIT 1`,
              )
              .get()!;
            const receipt = JSON.parse(row.receipt_json) as BrowserWorkingRuntimeReceipt;
            // A later browser, then a retirement that names no process.
            for (const process of [
              {
                ...receipt.process!,
                pid: 2002,
                ...(otherProfile ? { profileDirectory: otherProfile } : {}),
              },
              null,
            ]) {
              const operationId = randomUUID();
              const json = JSON.stringify({ ...receipt, operationId, process });
              database
                .query(
                  `INSERT INTO interaction_operation_journal
                    (resource_kind, resource_id, controller_generation, operation_id,
                     command_digest, state, receipt_json, receipt_bytes, updated_at)
                   VALUES ('browser_session', ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  id,
                  receipt.controllerGeneration,
                  operationId,
                  "a".repeat(64),
                  receipt.state,
                  json,
                  Buffer.byteLength(json),
                  new Date().toISOString(),
                );
            }
          } finally {
            database.close();
          }
          expect(await supervisor.removeStoredSession(id, () => true)).toBe(true);
          expect(stopped).toEqual([expectedPid]);
          expect(await kept()).toBe(false);
        },
      );
    });

    test("leaves a session alone that is held, starting, ending or being adopted", async () => {
      await withStored({}, async ({ supervisor, id, kept }) => {
        const internals = supervisor as unknown as Record<
          "sessions" | "creating" | "ending" | "adopting" | "releasingDetached",
          { delete(key: string): boolean } & (Map<string, unknown> | Set<string>)
        >;
        const claim = (name: keyof typeof internals) => {
          const claims = internals[name];
          if (claims instanceof Map) claims.set(id, Promise.resolve());
          else claims.add(id);
        };
        for (const name of [
          "sessions",
          "creating",
          "ending",
          "adopting",
          "releasingDetached",
        ] as const) {
          claim(name);
          try {
            expect([name, await supervisor.removeStoredSession(id, () => false)]).toEqual([
              name,
              false,
            ]);
            expect(await supervisor.storedSessions()).toEqual([]);
            expect(await kept()).toBe(true);
          } finally {
            internals[name].delete(id);
          }
        }

        // Taken while the removal waited for the adoption lock.
        const locked = supervisor as unknown as {
          withOwnedWorkingDirectory(
            purpose: string,
            input: unknown,
            body: () => Promise<void>,
          ): Promise<void>;
        };
        const original = locked.withOwnedWorkingDirectory.bind(supervisor);
        for (const name of ["sessions", "creating"] as const) {
          const spy = spyOn(locked, "withOwnedWorkingDirectory").mockImplementation(
            async (purpose, input, body) =>
              await original(purpose, input, async () => {
                claim(name);
                await body();
              }),
          );
          try {
            expect([name, await supervisor.removeStoredSession(id, () => false)]).toEqual([
              name,
              false,
            ]);
            expect(await kept()).toBe(true);
          } finally {
            spy.mockRestore();
            internals[name].delete(id);
          }
        }
        expect(await supervisor.removeStoredSession(id, () => false)).toBe(true);
        expect(await kept()).toBe(false);
      });
    });

    test("keeps the record of tabs still open in the person's own browser", async () => {
      await withStored({}, async ({ supervisor, id, directory, kept }) => {
        // Another live process on this machine still owns those tabs.
        writeAttachedTabLedger(directory, {
          version: 1,
          browserSessionId: id,
          deviceId: "22222222-2222-4222-8222-222222222222",
          connectionGeneration: "33333333-3333-4333-8333-333333333333",
          settled: false,
          ownerPid: process.ppid,
          createdTabs: ["1"],
          attachedTabs: ["1"],
          selectedTab: "1",
          closedBlankTabs: [],
          updatedAt: Date.now(),
        });
        expect(await supervisor.removeStoredSession(id, () => false)).toBe(false);
        expect(await kept()).toBe(true);
      });
    });
  });

  test("a browser handed off at shutdown whose session never returns is stopped by the successor once idle", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const stopped: { profileDirectory: string; pid: number | null }[] = [];
      const contexts: BrowserSupervisorDriverContext[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          idleReleaseMs: 60_000,
          now: () => clock,
          inspectOwnedProcess: async () => processState,
          assertProfileUnused: async () => undefined,
          stopEndedProcess: async (profileDirectory, recorded) => {
            stopped.push({ profileDirectory, pid: recorded?.pid ?? null });
            processState = "exited";
          },
          createDriver: async (context) => {
            contexts.push(context);
            return {
              ...fakeDriver(context),
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
              close: async () => {
                closes++;
                processState = "exited";
              },
              detach: async () => {
                detaches++;
              },
            };
          },
        });
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      clock += 30_000;
      await first.close();
      // Used 30 s ago: handed off with its page state, and recorded.
      expect({ closes, detaches }).toEqual({ closes: 0, detaches: 1 });
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const record = JSON.parse(
        await readFile(join(sessionDirectory, "detached-browser.json"), "utf8"),
      );
      expect(record).toMatchObject({
        browserSessionId: options.browserSessionId,
        lastUsedAt: 1_000_000,
      });

      const second = await open();
      try {
        // Still within its idle time: kept, and the controller is not empty.
        expect(await second.releaseDetachedBrowsers()).toEqual([]);
        expect(second.isEmpty()).toBe(false);
        expect(stopped).toEqual([]);
        clock += 31_000;
        expect(await second.releaseDetachedBrowsers()).toEqual([options.browserSessionId]);
        expect(stopped).toEqual([
          { profileDirectory: join(sessionDirectory, "profile"), pid: 2001 },
        ]);
        expect(second.isEmpty()).toBe(true);
        await expect(readFile(join(sessionDirectory, "detached-browser.json"))).rejects.toThrow();
        // The session can still come back: the same profile is relaunched.
        const recovered = await second.createSession({
          ...options,
          recoverExistingWorkingDirectory: true,
        });
        expect(recovered.browserSessionId).toBe(options.browserSessionId);
        expect(contexts.at(-1)!.profileDirectory).toBe(contexts[0]!.profileDirectory);
        expect(contexts.at(-1)!.allowOwnedProcessLaunch).toBe(true);
      } finally {
        await second.close();
      }
    });
  });

  test("a browser held by an agent's wait at shutdown is handed off and kept by the successor until the wait ends", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const stopped: string[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          idleReleaseMs: 60_000,
          now: () => clock,
          inspectOwnedProcess: async () => processState,
          assertProfileUnused: async () => undefined,
          stopEndedProcess: async (profileDirectory) => {
            stopped.push(profileDirectory);
            processState = "exited";
          },
          createDriver: async (context) => ({
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              closes++;
              processState = "exited";
            },
            detach: async () => {
              detaches++;
            },
          }),
        });
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      const session = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
      };
      expect(await first.holdForWait(session, { until: clock + 20 * 60_000 })).toBe(true);
      // Unused for 5 minutes, past its idle time, but its agent is waiting:
      // handed off with its page state rather than stopped.
      clock += 5 * 60_000;
      await first.close();
      expect({ closes, detaches }).toEqual({ closes: 0, detaches: 1 });
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      expect(
        JSON.parse(await readFile(join(sessionDirectory, "detached-browser.json"), "utf8")),
      ).toMatchObject({ lastUsedAt: 1_000_000, waitHoldUntil: 1_000_000 + 20 * 60_000 });

      const second = await open();
      try {
        // Kept through the wait and the idle time after it.
        clock = 1_000_000 + 21 * 60_000 - 1;
        expect(await second.releaseDetachedBrowsers()).toEqual([]);
        expect(stopped).toEqual([]);
        clock += 1;
        expect(await second.releaseDetachedBrowsers()).toEqual([options.browserSessionId]);
        expect(stopped).toEqual([join(sessionDirectory, "profile")]);
      } finally {
        await second.close();
      }
    });
  });

  test("a wait armed after a controller restart keeps the browser the earlier controller handed off", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const stopped: string[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          idleReleaseMs: 10 * 60_000,
          now: () => clock,
          inspectOwnedProcess: async () => processState,
          assertProfileUnused: async () => undefined,
          stopEndedProcess: async (profileDirectory) => {
            stopped.push(profileDirectory);
            processState = "exited";
          },
          createDriver: async (context) => ({
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              processState = "exited";
            },
            detach: async () => undefined,
          }),
        });
      const session = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
      };
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      await first.close();
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const recordPath = join(sessionDirectory, "detached-browser.json");
      const lastUse = clock;
      const deadline = lastUse + 41 * 60_000;

      // An update restarts the controller; the agent then waits 40 minutes.
      const second = await open();
      try {
        clock = lastUse + 60_000;
        expect(await second.holdForWait(session, { until: deadline })).toBe(true);
        expect(JSON.parse(await readFile(recordPath, "utf8"))).toMatchObject({
          waitHoldUntil: deadline,
        });
        // Past its 10 idle minutes, but held.
        clock = lastUse + 11 * 60_000;
        expect(await second.releaseDetachedBrowsers()).toEqual([]);
        expect(stopped).toEqual([]);
      } finally {
        await second.close();
      }

      // Another restart keeps the hold from the record; renewals extend it
      // there too, and once they stop the idle time counts from its end.
      const third = await open();
      try {
        clock = lastUse + 20 * 60_000;
        expect(await third.releaseDetachedBrowsers()).toEqual([]);
        const renewed = lastUse + 45 * 60_000;
        expect(await third.holdForWait(session, { until: renewed })).toBe(true);
        clock = renewed + 10 * 60_000 - 1;
        expect(await third.releaseDetachedBrowsers()).toEqual([]);
        clock = renewed + 10 * 60_000;
        expect(await third.releaseDetachedBrowsers()).toEqual([options.browserSessionId]);
        expect(stopped).toEqual([join(sessionDirectory, "profile")]);
        // Once stopped, nothing is held or launched for a later wait.
        expect(await third.holdForWait(session, { until: clock + 60_000 })).toBe(false);
      } finally {
        await third.close();
      }
    });
  });

  test("a browser still in use at shutdown gets its full idle time from the successor", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let detaches = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const stopped: string[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          idleReleaseMs: 60_000,
          now: () => clock,
          inspectOwnedProcess: async () => processState,
          assertProfileUnused: async () => undefined,
          stopEndedProcess: async (profileDirectory) => {
            stopped.push(profileDirectory);
            processState = "exited";
          },
          createDriver: async (context) => ({
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              processState = "exited";
            },
            detach: async () => {
              detaches++;
            },
            recordFrames: async () => async () => undefined,
          }),
        });
      const first = await open();
      const created = await first.createSession({
        ...options,
        recoverExistingWorkingDirectory: true,
      });
      // A recording runs for longer than the idle release time with no
      // request; it keeps the browser in use (#5410) up to the shutdown.
      await first.startRecording(options, created.observation!.target.id);
      clock += 5 * 60_000;
      expect(await first.releaseIdleBrowsers()).toEqual([]);
      await first.close();
      expect({ detaches, stopped }).toEqual({ detaches: 1, stopped: [] });
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      const record = JSON.parse(
        await readFile(join(sessionDirectory, "detached-browser.json"), "utf8"),
      );
      // Its idle time starts at the shutdown, not when the recording began.
      expect(record.lastUsedAt).toBe(clock);

      clock += 1_000;
      const second = await open();
      try {
        expect(await second.releaseDetachedBrowsers()).toEqual([]);
        expect(stopped).toEqual([]);
        expect(second.isEmpty()).toBe(false);
        clock += 60_000;
        expect(await second.releaseDetachedBrowsers()).toEqual([options.browserSessionId]);
        expect(stopped).toEqual([join(sessionDirectory, "profile")]);
      } finally {
        await second.close();
      }
    });
  });

  test("a handed-off browser its session uses again is adopted and not stopped", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let clock = 1_000_000;
      const stopped: string[] = [];
      const contexts: BrowserSupervisorDriverContext[] = [];
      const open = () =>
        BrowserSupervisor.open({
          rootDirectory,
          idleReleaseMs: 60_000,
          now: () => clock,
          inspectOwnedProcess: async () => "live",
          stopEndedProcess: async (profileDirectory) => {
            stopped.push(profileDirectory);
          },
          createDriver: async (context) => {
            contexts.push(context);
            return {
              ...fakeDriver(context),
              ownedProcessIdentity: async () => syntheticOwnedProcess(context),
              close: async () => undefined,
              detach: async () => undefined,
            };
          },
        });
      const first = await open();
      await first.createSession({ ...options, recoverExistingWorkingDirectory: true });
      await first.close();
      const second = await open();
      try {
        await second.createSession({ ...options, recoverExistingWorkingDirectory: true });
        // Reattached to the live browser rather than relaunching it.
        expect(contexts[1]!.recoverOwnedProcess?.profileDirectory).toBe(
          contexts[0]!.profileDirectory,
        );
        const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
        await expect(readFile(join(sessionDirectory, "detached-browser.json"))).rejects.toThrow();
        clock += 10 * 60_000;
        expect(await second.releaseDetachedBrowsers()).toEqual([]);
        expect(stopped).toEqual([]);
      } finally {
        await second.close();
      }
    });
  });

  test("a browser already idle at shutdown is stopped rather than handed off", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        detaches = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          close: async () => {
            closes++;
            processState = "exited";
          },
          detach: async () => {
            detaches++;
          },
        }),
      });
      await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
      clock += 61_000;
      await supervisor.close();
      expect({ closes, detaches }).toEqual({ closes: 1, detaches: 0 });
      const sessionDirectory = join(rootDirectory, "sessions", options.browserSessionId);
      await expect(readFile(join(sessionDirectory, "detached-browser.json"))).rejects.toThrow();
    });
  });

  test("an idle browser still receiving a download keeps running until the download settles", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      let closes = 0,
        clock = 1_000_000;
      let processState: "live" | "exited" = "live";
      let browserContext: BrowserSupervisorDriverContext | null = null;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        idleReleaseMs: 60_000,
        now: () => clock,
        inspectOwnedProcess: async () => processState,
        assertProfileUnused: async () => undefined,
        createDriver: async (context) => {
          browserContext = context;
          return {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
            close: async () => {
              closes++;
              processState = "exited";
            },
            detach: async () => undefined,
          };
        },
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        const session = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
        };
        // The page starts a download; Chrome reports it without any request.
        await browserContext!.downloadEvents!.begin({
          guid: "idle-download-guid",
          targetId: null,
          suggestedFilename: "large.bin",
        });
        await browserContext!.downloadEvents!.progress({
          guid: "idle-download-guid",
          state: "inProgress",
          receivedBytes: 1024,
          totalBytes: null,
        });
        clock += 20 * 60_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
        expect(closes).toBe(0);
        expect((await supervisor.listDownloads(session)).map((d) => d.status)).toEqual([
          "in_progress",
        ]);
        // Listing was a use; once the download settles and the idle time passes
        // again, the browser is released as before.
        await browserContext!.downloadEvents!.progress({
          guid: "idle-download-guid",
          state: "canceled",
          receivedBytes: 1024,
          totalBytes: null,
        });
        clock += 61_000;
        expect(await supervisor.releaseIdleBrowsers()).toEqual([options.browserSessionId]);
        expect(closes).toBe(1);
      } finally {
        await supervisor.close();
      }
    });
  });
});

function syntheticOwnedProcess(context: BrowserSupervisorDriverContext) {
  return {
    pid: 2001,
    birth: "synthetic-process-birth",
    executablePath: "/synthetic/chrome",
    profileDirectory: context.profileDirectory,
    cdpEndpoint: "ws://127.0.0.1:12345/devtools/browser/11111111-1111-4111-8111-111111111111",
  };
}

async function withWorkingCrashFixture(
  fn: (fixture: {
    options: Parameters<BrowserSupervisor["createSession"]>[0];
    action: BrowserActionCommand;
    rootDirectory: string;
  }) => Promise<void>,
  headlessCookieAdjunct = false,
) {
  const directory = await mkdtemp("/tmp/ogw-");
  const rootDirectory = join(directory, "state");
  const options = { ...reference(95), headed: false, workingRuntimeAuthority: workingAuthority };
  const childPath = join(directory, "synthetic-controller.ts");
  const script = `import {randomUUID} from "node:crypto";
    import {BrowserSupervisor} from ${JSON.stringify(new URL("../src/supervisor.ts", import.meta.url).href)};
    const fakeDriver=${fakeDriver.toString()}; const command=${command.toString()};
    const syntheticOwnedProcess=${syntheticOwnedProcess.toString()};
    let dispatched; const ready=new Promise(resolve=>{dispatched=resolve});
    const supervisor=await BrowserSupervisor.open({rootDirectory:${JSON.stringify(rootDirectory)},
      createDriver:async context=>({...fakeDriver(context,{requiresExplicitProfileRestore:${headlessCookieAdjunct},dispatch:async()=>{dispatched();await new Promise(()=>{})}}),ownedProcessIdentity:async()=>syntheticOwnedProcess(context)})});
    const result=await supervisor.createSession(${JSON.stringify(options)});
    const action=command(result.observation); void supervisor.action(action); await ready;
    console.log(JSON.stringify({created:true,action})); process.exit(0);`;
  await writeFile(childPath, script, { mode: 0o600 });
  try {
    const child = Bun.spawn([process.execPath, childPath], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const result = JSON.parse(stdout) as { created: boolean; action: BrowserActionCommand };
    expect(result.created).toBe(true);
    await fn({ options, action: result.action, rootDirectory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A controller that wrote its launch receipt and then died before the
 * browser launch recorded completion (for example the machine went down). */
async function withInterruptedLaunchFixture(
  fn: (fixture: {
    options: Parameters<BrowserSupervisor["createSession"]>[0];
    rootDirectory: string;
  }) => Promise<void>,
) {
  const directory = await mkdtemp("/tmp/ogi-");
  const rootDirectory = join(directory, "state");
  const options = { ...reference(96), headed: false, workingRuntimeAuthority: workingAuthority };
  const childPath = join(directory, "interrupted-controller.ts");
  const script = `import {BrowserSupervisor} from ${JSON.stringify(new URL("../src/supervisor.ts", import.meta.url).href)};
    const supervisor=await BrowserSupervisor.open({rootDirectory:${JSON.stringify(rootDirectory)},
      createDriver:async()=>{console.log(JSON.stringify({interrupted:true}));process.exit(0)}});
    await supervisor.createSession(${JSON.stringify(options)});
    process.exit(3);`;
  await writeFile(childPath, script, { mode: 0o600 });
  try {
    const child = Bun.spawn([process.execPath, childPath], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ interrupted: true });
    await fn({ options, rootDirectory });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("adopting a verified copy of a preserved working directory", () => {
  /** Replace the preserved directory with a byte-identical copy, as a restore
   * after disk loss does: same path and bytes, new directory identities. */
  async function restoreAsCopy(rootDirectory: string, browserSessionId: string) {
    const live = join(rootDirectory, "sessions", browserSessionId);
    const copy = `${live}.restore`;
    execFileSync("cp", ["-a", live, copy]);
    await rm(live, { recursive: true, force: true });
    await rename(copy, live);
    return live;
  }

  async function latestReceipt(
    rootDirectory: string,
    options: { browserSessionId: string; controllerGeneration: string },
  ) {
    const reader = await SqliteBrowserWorkingRuntimeJournal.open(
      {
        ...options,
        sessionDirectory: join(rootDirectory, "sessions", options.browserSessionId),
      },
      true,
    );
    try {
      return reader.latest();
    } finally {
      reader.close();
    }
  }

  test("a restored copy is refused with its reason, adopted by exact digest and launched from its own directory", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const launched: BrowserSupervisorDriverContext[] = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => {
          launched.push(context);
          return {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => ({ ...syntheticOwnedProcess(context), pid: 3001 }),
          };
        },
      });
      try {
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toMatchObject({ reason: "profile_identity_changed" });
        expect(launched).toHaveLength(0);

        const inspection = await supervisor.inspectWorkingCopy(exact);
        expect(inspection).toMatchObject({
          platformSupported: true,
          refusal: null,
          profileIdentityMatches: false,
          profileInUse: false,
          receipt: { intent: "launch", state: "completed", authorityMatches: true },
        });
        const digest = inspection.manifest!.digest;
        // Another authority cannot adopt it.
        await expect(
          supervisor.adoptWorkingCopy({
            ...exact,
            authority: { ...workingAuthority, tokenGeneration: 2 },
            operationId: "33333333-3333-4333-8333-000000000001",
            manifestDigest: digest,
          }),
        ).rejects.toMatchObject({ reason: "authority_changed" });
        // Bytes that changed after inspection are not adopted.
        await writeFile(join(live, "profile", "Preferences"), "changed after approval");
        await expect(
          supervisor.adoptWorkingCopy({
            ...exact,
            operationId: "33333333-3333-4333-8333-000000000002",
            manifestDigest: digest,
          }),
        ).rejects.toMatchObject({ reason: "digest_mismatch" });
        const approved = (await supervisor.inspectWorkingCopy(exact)).manifest!.digest;
        const adoption = await supervisor.adoptWorkingCopy({
          ...exact,
          operationId: "33333333-3333-4333-8333-000000000003",
          manifestDigest: approved,
        });
        expect(adoption.phase).toBe("adopted");
        expect(adoption.retainedDirectories).toContain(
          `${options.browserSessionId}.preserved-33333333-3333-4333-8333-000000000003`,
        );
        const adopted = await latestReceipt(rootDirectory, options);
        const profile = await stat(join(live, "profile"));
        expect(adopted).toMatchObject({
          intent: "adopt",
          state: "completed",
          directoryLaunchAllowed: true,
          profile: { device: profile.dev, inode: profile.ino },
          adoption: {
            operationId: "33333333-3333-4333-8333-000000000003",
            manifestDigest: approved,
          },
        });

        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(launched).toHaveLength(1);
        // A fresh process in the adopted directory, never a reattach.
        expect(launched[0]!.recoverOwnedProcess).toBeUndefined();
        expect(launched[0]!.restoredProfile).toBe(false);
        expect(launched[0]!.profileDirectory).toBe(join(live, "profile"));
        const running = await latestReceipt(rootDirectory, options);
        expect(running).toMatchObject({
          intent: "launch",
          state: "completed",
          process: { pid: 3001 },
          adoption: { operationId: "33333333-3333-4333-8333-000000000003" },
        });
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a launched adopted copy ends like any running browser while the preserved original stays", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
        }),
      });
      try {
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        const approved = (await supervisor.inspectWorkingCopy(exact)).manifest!.digest;
        const operationId = "33333333-3333-4333-8333-000000000009";
        await supervisor.adoptWorkingCopy({ ...exact, operationId, manifestDigest: approved });
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        // Once launched, the adopted copy is the browser's working state: the
        // control plane removes it only after capturing a newer checkpoint or
        // on an explicit end, as for any running browser.
        await supervisor.endSession(exact, { removeState: true });
        expect(await exists(live)).toBe(false);
        // The bytes it was adopted from are never removed automatically.
        const preserved = join(
          rootDirectory,
          "sessions",
          `${options.browserSessionId}.preserved-${operationId}`,
        );
        expect((await workingCopyManifest(preserved)).digest).toBe(approved);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("a failed launch from an adopted copy keeps that copy as the next launch", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      await restoreAsCopy(rootDirectory, options.browserSessionId);
      let attempts = 0;
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => {
          attempts++;
          const driver = {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          };
          if (attempts === 1)
            return {
              ...driver,
              start: async () => {
                throw new Error("synthetic launch failure");
              },
            };
          return driver;
        },
      });
      try {
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        const { manifest } = await supervisor.inspectWorkingCopy(exact);
        await supervisor.adoptWorkingCopy({
          ...exact,
          operationId: "33333333-3333-4333-8333-000000000004",
          manifestDigest: manifest!.digest,
        });
        await expect(
          supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true }),
        ).rejects.toThrow("synthetic launch failure");
        expect(await latestReceipt(rootDirectory, options)).toMatchObject({
          intent: "adopt",
          state: "completed",
          adoption: { operationId: "33333333-3333-4333-8333-000000000004" },
        });
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(attempts).toBe(2);
        expect(await latestReceipt(rootDirectory, options)).toMatchObject({
          intent: "launch",
          state: "completed",
          adoption: { operationId: "33333333-3333-4333-8333-000000000004" },
        });
      } finally {
        await supervisor.close();
      }
    });
  });

  for (const crash of ["launch_dispatched", "launch_failed", "readopt_prepared"] as const) {
    test(`a controller restart during an adopted copy's launch (${crash}) resumes that copy and never sets it aside`, async () => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        const adopting = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => fakeDriver(context),
        });
        try {
          const { manifest } = await adopting.inspectWorkingCopy(exact);
          await adopting.adoptWorkingCopy({
            ...exact,
            operationId: "33333333-3333-4333-8333-000000000006",
            manifestDigest: manifest!.digest,
          });
        } finally {
          await adopting.close();
        }
        // The launch from the adopted copy was cut short by a restart: its
        // receipt never completed (or settled failed, or its re-adoption
        // never completed) and no process was recorded.
        const writer = await SqliteBrowserWorkingRuntimeJournal.open({
          ...options,
          sessionDirectory: live,
        });
        try {
          const adopted = writer.latest()!;
          const { version: _v, operationId: _o, state: _s, launchAttemptId: _l, ...base } = adopted;
          const launch = writer.begin(
            { ...base, intent: "launch", process: null },
            adopted.operationId,
          );
          if (crash !== "launch_dispatched") {
            const failed = writer.fail(launch, "synthetic_launch_failure");
            if (crash === "readopt_prepared") {
              // The re-adoption stops after its first write, as a crash would.
              const journal = writer as unknown as { write(receipt: unknown): void };
              const write = journal.write.bind(writer);
              let writes = 0;
              journal.write = (receipt) => {
                if (++writes > 1) throw new Error("synthetic crash");
                write(receipt);
              };
              expect(() => writer.readopt(adopted, failed)).toThrow("synthetic crash");
              expect(writer.latest()).toMatchObject({ intent: "adopt", state: "prepared" });
            }
          }
        } finally {
          writer.close();
        }

        const launched: BrowserSupervisorDriverContext[] = [];
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => {
            launched.push(context);
            return {
              ...fakeDriver(context),
              ownedProcessIdentity: async () => ({ ...syntheticOwnedProcess(context), pid: 3002 }),
            };
          },
        });
        try {
          // Cleanup of an expired resume cannot set the adopted copy aside.
          // Neither a plain end nor a set-aside removes or moves the copy.
          await expect(supervisor.endSession(exact, { removeState: true })).rejects.toThrow(
            "preserved",
          );
          await expect(
            supervisor.endSession(exact, { removeState: true, setAsideInterruptedLaunch: true }),
          ).rejects.toThrow("preserved");
          expect((await stat(live)).isDirectory()).toBe(true);
          await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
          expect(launched).toHaveLength(1);
          expect(launched[0]!.recoverOwnedProcess).toBeUndefined();
          expect(launched[0]!.restoredProfile).toBe(false);
          expect(launched[0]!.profileDirectory).toBe(join(live, "profile"));
          expect(await latestReceipt(rootDirectory, options)).toMatchObject({
            intent: "launch",
            state: "completed",
            process: { pid: 3002 },
            adoption: { operationId: "33333333-3333-4333-8333-000000000006" },
          });
        } finally {
          await supervisor.close();
        }
      });
    });
  }

  test("an adoption is refused while the browser runs here or its copy is still identical", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => ({
          ...fakeDriver(context),
          ownedProcessIdentity: async () => syntheticOwnedProcess(context),
        }),
      });
      try {
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        expect((await supervisor.inspectWorkingCopy(exact)).refusal).toBe("adoption_not_needed");
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect((await supervisor.inspectWorkingCopy(exact)).refusal).toBe("browser_running");
        await expect(
          supervisor.adoptWorkingCopy({
            ...exact,
            operationId: "33333333-3333-4333-8333-000000000005",
            manifestDigest: "a".repeat(64),
          }),
        ).rejects.toMatchObject({ reason: "browser_running" });
      } finally {
        await supervisor.close();
      }
    });
  });

  /** Adopt the restored copy with a controller that dies right after the
   * adopt receipt, before anything was moved. */
  async function adoptionCutAfterReceipt(
    rootDirectory: string,
    exact: {
      browserSessionId: string;
      controllerGeneration: string;
      authority: typeof workingAuthority;
    },
    operationId: string,
  ) {
    const crashing = await BrowserSupervisor.open({
      rootDirectory,
      inspectOwnedProcess: async () => "exited",
      createDriver: async (context) => fakeDriver(context),
      afterAdoptionPhase: async (phase) => {
        if (phase === "receipt") throw new Error("synthetic crash after receipt");
      },
    });
    try {
      const { manifest } = await crashing.inspectWorkingCopy(exact);
      await expect(
        crashing.adoptWorkingCopy({ ...exact, operationId, manifestDigest: manifest!.digest }),
      ).rejects.toThrow("synthetic crash");
      return manifest!.digest;
    } finally {
      await crashing.close();
    }
  }

  test("over the control API, a later controller reads and reverts an earlier adoption with the status shape", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const restored = await stat(live);
      const exact = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
        authority: workingAuthority,
      };
      const operationId = "33333333-3333-4333-8333-000000000020";
      await adoptionCutAfterReceipt(rootDirectory, exact, operationId);
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => fakeDriver(context),
      });
      const adminToken = "a".repeat(43);
      const server = BrowserControlServer.start({ supervisor, adminToken, port: 0 });
      const base = `http://127.0.0.1:${server.port}/v1/browser-sessions/${options.browserSessionId}/working-copy/adoptions/${operationId}`;
      const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
        const response = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
        };
      };
      try {
        const before = await call("GET", "");
        expect(before.status).toBe(200);
        expect(before.body.data).toMatchObject({
          inFlight: false,
          adoption: {
            operationId,
            controllerGeneration: options.controllerGeneration,
            phase: "receipt",
          },
        });
        // The browser is now under a later controller generation and new tokens.
        const reverted = await call("POST", "/revert", {
          controllerGeneration: `${options.controllerGeneration}-restarted`,
          tokenGeneration: 2,
          controlToken: "c".repeat(43),
          viewToken: "v".repeat(43),
        });
        expect(reverted.status).toBe(200);
        const after = await call("GET", "");
        // The revert answers with the same shape as a status read of the result.
        expect(reverted.body.data).toEqual(after.body.data);
        expect(after.body.data).toMatchObject({
          inFlight: false,
          adoption: {
            operationId,
            controllerGeneration: options.controllerGeneration,
            phase: "reverted",
          },
        });
        // The browser's own directory is the live one again.
        expect((await stat(live)).ino).toBe(restored.ino);
      } finally {
        await server.stop();
        await supervisor.close();
      }
    });
  });

  test("after a restart, inspection, status and end never settle an interrupted adoption", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const restored = await stat(live);
      const exact = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
        authority: workingAuthority,
      };
      const operationId = "33333333-3333-4333-8333-000000000010";
      await adoptionCutAfterReceipt(rootDirectory, exact, operationId);
      const paths = adoptionPaths(rootDirectory, options.browserSessionId);
      const recorded = await readAdoptionRecord(paths, operationId);
      expect(recorded?.phase).toBe("receipt");
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        for (let read = 0; read < 2; read += 1) {
          expect(await supervisor.inspectWorkingCopy(exact)).toMatchObject({
            refusal: "adoption_unresolved",
            activeAdoption: { operationId, phase: "receipt" },
          });
          expect(
            await supervisor.workingCopyAdoptionStatus({
              browserSessionId: options.browserSessionId,
              operationId,
            }),
          ).toMatchObject({ inFlight: false, adoption: { operationId, phase: "receipt" } });
        }
        // Ending cannot remove or set aside a directory an adoption may move.
        await expect(supervisor.endSession(exact, { removeState: true })).rejects.toThrow(
          "adoption",
        );
        await expect(
          supervisor.endSession(exact, { removeState: true, setAsideInterruptedLaunch: true }),
        ).rejects.toThrow("adoption");
        expect(await readAdoptionRecord(paths, operationId)).toEqual(recorded);
        expect(await readActiveAdoption(paths)).toBe(operationId);
        expect((await stat(live)).ino).toBe(restored.ino);
      } finally {
        await supervisor.close();
      }
    });
  });

  test("after a restart, only a launch under the approving authority finishes an interrupted adoption", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const exact = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
        authority: workingAuthority,
      };
      const operationId = "33333333-3333-4333-8333-000000000011";
      const digest = await adoptionCutAfterReceipt(rootDirectory, exact, operationId);
      const paths = adoptionPaths(rootDirectory, options.browserSessionId);
      const staging = (await readAdoptionRecord(paths, operationId))!.staging!;
      const launched: BrowserSupervisorDriverContext[] = [];
      const supervisor = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => {
          launched.push(context);
          return {
            ...fakeDriver(context),
            ownedProcessIdentity: async () => syntheticOwnedProcess(context),
          };
        },
      });
      try {
        await supervisor.createSession({ ...options, recoverExistingWorkingDirectory: true });
        expect(launched).toHaveLength(1);
        expect(await readAdoptionRecord(paths, operationId)).toMatchObject({ phase: "adopted" });
        const profile = await stat(join(live, "profile"));
        expect({ device: profile.dev, inode: profile.ino }).toEqual(staging.profile);
        expect(launched[0]!.profileDirectory).toBe(join(live, "profile"));
        expect(launched[0]!.restoredProfile).toBe(false);
        expect(
          (
            await workingCopyManifest(
              join(
                rootDirectory,
                "sessions",
                `${options.browserSessionId}.preserved-${operationId}`,
              ),
            )
          ).digest,
        ).toBe(digest);
      } finally {
        await supervisor.close();
      }
    });
  });

  for (const stale of [
    ["token generation", { controllerGeneration: undefined, tokenGeneration: 2 }],
    ["controller generation", { controllerGeneration: "controller-other", tokenGeneration: 1 }],
  ] as const) {
    test(`after a restart, a launch under a changed ${stale[0]} is refused and changes nothing about an interrupted adoption`, async () => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
        const restored = await stat(live);
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        const operationId = "33333333-3333-4333-8333-000000000012";
        await adoptionCutAfterReceipt(rootDirectory, exact, operationId);
        const paths = adoptionPaths(rootDirectory, options.browserSessionId);
        const record = (await readAdoptionRecord(paths, operationId))!;
        const launched: BrowserSupervisorDriverContext[] = [];
        const supervisor = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => {
            launched.push(context);
            return fakeDriver(context);
          },
        });
        try {
          await expect(
            supervisor.createSession({
              ...options,
              controllerGeneration: stale[1].controllerGeneration ?? options.controllerGeneration,
              workingRuntimeAuthority: {
                ...workingAuthority,
                tokenGeneration: stale[1].tokenGeneration,
              },
              recoverExistingWorkingDirectory: true,
            }),
          ).rejects.toThrow();
          expect(launched).toHaveLength(0);
          // A different request alone does not prove the approving authority is
          // gone: the record stays exactly as it was, so that authority can
          // still finish it and any authority can revert it.
          expect(await readAdoptionRecord(paths, operationId)).toEqual(record);
          // The original stays live; the staged copy is kept, never made live.
          expect((await stat(live)).ino).toBe(restored.ino);
          const staged = await stat(join(rootDirectory, "sessions", record.stagingName));
          expect({ device: staged.dev, inode: staged.ino }).toEqual(record.staging!.session);
        } finally {
          await supervisor.close();
        }
      });
    });
  }

  test("an end or launch in this or another controller is refused while an adoption is running", async () => {
    await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
      const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
      const exact = {
        browserSessionId: options.browserSessionId,
        controllerGeneration: options.controllerGeneration,
        authority: workingAuthority,
      };
      let release!: () => void;
      let reached!: () => void;
      const barrier = new Promise<void>((resolve) => (release = resolve));
      const copied = new Promise<void>((resolve) => (reached = resolve));
      const adopting = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => fakeDriver(context),
        afterAdoptionPhase: async (phase) => {
          if (phase !== "copied") return;
          reached();
          await barrier;
        },
      });
      const other = await BrowserSupervisor.open({
        rootDirectory,
        inspectOwnedProcess: async () => "exited",
        createDriver: async (context) => fakeDriver(context),
      });
      try {
        const { manifest } = await adopting.inspectWorkingCopy(exact);
        const operationId = "33333333-3333-4333-8333-000000000013";
        const running = adopting.adoptWorkingCopy({
          ...exact,
          operationId,
          manifestDigest: manifest!.digest,
        });
        await copied;
        for (const controller of [adopting, other]) {
          await expect(controller.endSession(exact, { removeState: true })).rejects.toThrow(
            "adoption",
          );
          await expect(
            controller.endSession(exact, { removeState: true, discardWorkingRuntime: true }),
          ).rejects.toThrow("adoption");
          // Nor can a resume launch from the directory meanwhile.
          await expect(
            controller.createSession({ ...options, recoverExistingWorkingDirectory: true }),
          ).rejects.toThrow("adoption");
        }
        expect(
          await other.workingCopyAdoptionStatus({
            browserSessionId: options.browserSessionId,
            operationId,
          }),
        ).toMatchObject({ inFlight: true, adoption: { phase: "copied" } });
        expect((await other.inspectWorkingCopy(exact)).refusal).toBe("adoption_unresolved");
        release();
        expect((await running).phase).toBe("adopted");
        expect((await stat(live)).isDirectory()).toBe(true);
      } finally {
        release();
        await other.close();
        await adopting.close();
      }
    });
  });

  for (const operation of ["end", "launch"] as const) {
    test(`an adoption in another controller is refused while ${operation === "end" ? "an end" : "a launch"} owns the directory`, async () => {
      await withWorkingCrashFixture(async ({ options, rootDirectory }) => {
        const live = await restoreAsCopy(rootDirectory, options.browserSessionId);
        const original = await stat(live);
        const exact = {
          browserSessionId: options.browserSessionId,
          controllerGeneration: options.controllerGeneration,
          authority: workingAuthority,
        };
        let release!: () => void;
        let reached!: () => void;
        const barrier = new Promise<void>((resolve) => (release = resolve));
        const claimed = new Promise<void>((resolve) => (reached = resolve));
        const owning = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => fakeDriver(context),
          afterWorkingDirectoryClaim: async (claimedOperation) => {
            if (claimedOperation !== operation) return;
            reached();
            await barrier;
          },
        });
        const adopting = await BrowserSupervisor.open({
          rootDirectory,
          inspectOwnedProcess: async () => "exited",
          createDriver: async (context) => fakeDriver(context),
        });
        try {
          const { manifest } = await adopting.inspectWorkingCopy(exact);
          expect(manifest).not.toBeNull();
          // The end or launch has passed its no-adoption check and still holds
          // the directory when the other controller tries to adopt.
          const owner =
            operation === "end"
              ? owning.endSession(exact, { removeState: false, discardWorkingRuntime: true })
              : owning.createSession({ ...options, recoverExistingWorkingDirectory: true });
          await claimed;
          const operationId = "33333333-3333-4333-8333-000000000014";
          await expect(
            adopting.adoptWorkingCopy({
              ...exact,
              operationId,
              manifestDigest: manifest!.digest,
            }),
          ).rejects.toThrow("working directory");
          // Refused before anything was recorded or moved.
          expect(
            await adopting.workingCopyAdoptionStatus({
              browserSessionId: options.browserSessionId,
              operationId,
            }),
          ).toMatchObject({ inFlight: false, adoption: null });
          expect((await stat(live)).ino).toBe(original.ino);
          release();
          // The owner's own outcome on a restored copy (a launch needs an
          // adoption first) is not what this test measures; only that the
          // adoption could not act while it owned the directory.
          await Promise.allSettled([owner]);
          expect((await stat(live)).ino).toBe(original.ino);
        } finally {
          release();
          await adopting.close();
          await owning.close();
        }
      });
    });
  }
});
