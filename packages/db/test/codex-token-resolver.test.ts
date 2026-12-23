import { describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import {
  buildCodexTokenResolver,
  type CodexAuthDeps,
  type CodexCredentialForRun,
  type CodexTokenDeadlineClock,
  withCodexTokenDeadline,
} from "../src/codex-token-resolver";
import type { Database } from "../src/database";
import { settleSubscriptionRefreshes } from "../src/subscription-core/background-refresh";
import { errorMessage } from "@opengeni/contracts/values";

type PendingTimer = { callback: () => void; dueAt: number };

class FakeClock implements CodexTokenDeadlineClock {
  private nextHandle = 1;
  private now = 0;
  private readonly timers = new Map<number, PendingTimer>();
  clearCount = 0;

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof globalThis.setTimeout> {
    const handle = this.nextHandle++;
    this.timers.set(handle, { callback, dueAt: this.now + delayMs });
    return handle as unknown as ReturnType<typeof globalThis.setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof globalThis.setTimeout>): void {
    this.clearCount += 1;
    this.timers.delete(handle as unknown as number);
  }

  advanceBy(delayMs: number): void {
    this.now += delayMs;
    const due = [...this.timers.entries()]
      .filter(([, timer]) => timer.dueAt <= this.now)
      .sort(([, left], [, right]) => left.dueAt - right.dueAt);
    for (const [handle, timer] of due) {
      this.timers.delete(handle);
      timer.callback();
    }
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function expectNoUnhandledRejection(run: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    await run();
    await flushMicrotasks();
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", listener);
  }
}

function staleCredential(): CodexCredentialForRun {
  return {
    id: "credential-shared",
    version: 1,
    workspaceId: "workspace-shared",
    tokens: { accessToken: "old-access", refreshToken: "refresh-1", idToken: "id" },
    chatgptAccountId: null,
    scopes: null,
    planType: null,
    isFedramp: false,
    expiresAt: new Date(0),
    lastRefreshAt: null,
    status: "active",
    lastError: null,
    exhaustedUntil: null,
    exhaustedKind: null,
    exhaustedRevision: 0,
  };
}

function fakeAuthDeps(overrides: Partial<CodexAuthDeps>): CodexAuthDeps {
  return {
    loadCredential: async () => staleCredential(),
    refresh: async () => ({ accessToken: "fresh-access", refreshToken: "refresh-2" }),
    encrypt: () => "encrypted",
    keyBytes: () => Buffer.alloc(32, 1),
    withRefreshLease: async (_db, _credential, work) => {
      const exchanged = await work.exchange({
        signal: new AbortController().signal,
        beforeSend: () => undefined,
      });
      const settle = { persist: async () => true, fail: async () => true };
      return {
        status: "completed",
        recorded: await work.record(settle, exchanged),
        exchanged,
      };
    },
    ...overrides,
  };
}

describe("buildCodexTokenResolver refresh single-flight", () => {
  test("SUB-APPS-01: resolvers with different refresh key scopes never adopt each other's in-flight outcome", async () => {
    const db = {} as Database;
    const settings = {} as Settings;
    const appsLock = deferred<void>();
    let appsLoads = 0;
    const apps = buildCodexTokenResolver(
      db,
      settings,
      "workspace-shared",
      "credential-shared",
      fakeAuthDeps({
        refreshKeyScope: "codex_apps",
        // The designation disappears while the Apps refresh waits for the lease.
        loadCredential: async () => {
          appsLoads += 1;
          if (appsLoads > 1) throw new Error("designated Apps credential unavailable");
          return staleCredential();
        },
        withRefreshLease: async () => {
          await appsLock.promise;
          return { status: "refused", reason: "changed" };
        },
      }),
    );
    const inference = buildCodexTokenResolver(
      db,
      settings,
      "workspace-shared",
      "credential-shared",
      fakeAuthDeps({}),
    );

    const appsToken = apps.getToken();
    const appsOutcome = appsToken.then(
      () => "resolved",
      (error: unknown) => errorMessage(error),
    );
    await flushMicrotasks();
    const first = await Promise.race([
      inference.getToken().then((token) => token.accessToken),
      new Promise<string>((resolve) => setTimeout(() => resolve("blocked-on-apps-refresh"), 100)),
    ]);
    expect(first).toBe("fresh-access");

    appsLock.resolve();
    expect(await appsOutcome).toBe("designated Apps credential unavailable");
  });
});

describe("buildCodexTokenResolver with a token that still works", () => {
  const settings = {} as Settings;
  const build = (expiresInMs: number, overrides: Partial<CodexAuthDeps>, id: string) =>
    buildCodexTokenResolver(
      {} as Database,
      settings,
      "workspace-shared",
      id,
      fakeAuthDeps({
        loadCredential: async () => ({
          ...staleCredential(),
          id,
          expiresAt: new Date(Date.now() + expiresInMs),
        }),
        ...overrides,
      }),
    );

  test("goes on with it while the refresh runs or fails; an expired or refused one waits and fails", async () => {
    const waits: boolean[] = [];
    const failing: Partial<CodexAuthDeps> = {
      withRefreshLease: async (_db, _credential, _work, { wait }) => {
        waits.push(wait);
        throw new Error("not refreshed");
      },
    };
    expect((await build(240_000, failing, "works").getToken()).accessToken).toBe("old-access");
    await settleSubscriptionRefreshes();
    await expect(build(-1_000, failing, "expired").getToken()).rejects.toThrow("not refreshed");
    await expect(build(240_000, failing, "works").refresh()).rejects.toThrow("not refreshed");
    expect(waits).toEqual([false, true, true]);
  });

  test("doesn't wait for a provider that hasn't answered, and the refresh is stored afterwards", async () => {
    const answer = deferred<void>();
    let stored = 0;
    const slow: Partial<CodexAuthDeps> = {
      withRefreshLease: async (_db, _credential, work) => {
        const exchanged = await work.exchange({
          signal: new AbortController().signal,
          beforeSend: () => undefined,
        });
        await answer.promise;
        const persist = async () => ((stored += 1), true);
        const recorded = await work.record({ persist, fail: async () => true }, exchanged);
        return { status: "completed", recorded, exchanged };
      },
    };
    expect((await build(240_000, slow, "slow").getToken()).accessToken).toBe("old-access");
    expect(stored).toBe(0);
    answer.resolve();
    await settleSubscriptionRefreshes();
    expect(stored).toBe(1);
  });

  test("doesn't wait for a refresh this process already has under way", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const slow: Partial<CodexAuthDeps> = {
      withRefreshLease: async () => {
        calls += 1;
        await gate.promise;
        return { status: "refused", reason: "changed" };
      },
    };
    const forced = build(240_000, slow, "busy").refresh();
    await flushMicrotasks();
    expect((await build(240_000, slow, "busy").getToken()).accessToken).toBe("old-access");
    expect(calls).toBe(1);
    gate.resolve();
    await forced;
  });
});

describe("withCodexTokenDeadline", () => {
  test("deadline-first consumes a late provider rejection", async () => {
    await expectNoUnhandledRejection(async () => {
      const clock = new FakeClock();
      const provider = deferred<string>();
      const result = withCodexTokenDeadline(provider.promise, { timeoutMs: 10, clock });

      clock.advanceBy(10);
      await expect(result).rejects.toThrow("Codex token refresh timed out");

      provider.reject(new Error("late provider failure"));
      await flushMicrotasks();
      expect(clock.clearCount).toBe(1);
    });
  });

  test("deadline-first consumes a late provider resolution", async () => {
    const clock = new FakeClock();
    const provider = deferred<string>();
    const result = withCodexTokenDeadline(provider.promise, { timeoutMs: 10, clock });

    clock.advanceBy(10);
    await expect(result).rejects.toThrow("Codex token refresh timed out");

    provider.resolve("late value");
    await flushMicrotasks();
    expect(clock.clearCount).toBe(1);
  });

  test("provider-first fulfillment remains authoritative", async () => {
    const clock = new FakeClock();
    const provider = deferred<string>();
    const result = withCodexTokenDeadline(provider.promise, { timeoutMs: 10, clock });

    provider.resolve("provider value");
    await expect(result).resolves.toBe("provider value");
    clock.advanceBy(10);
    expect(clock.clearCount).toBe(1);
  });

  test("provider-first rejection remains authoritative", async () => {
    const clock = new FakeClock();
    const provider = deferred<string>();
    const providerError = new Error("provider failure");
    const result = withCodexTokenDeadline(provider.promise, { timeoutMs: 10, clock });

    provider.reject(providerError);
    await expect(result).rejects.toBe(providerError);
    clock.advanceBy(10);
    expect(clock.clearCount).toBe(1);
  });

  test("cancellation wins the race and late provider rejection stays observed", async () => {
    await expectNoUnhandledRejection(async () => {
      const clock = new FakeClock();
      const controller = new AbortController();
      const provider = deferred<string>();
      const result = withCodexTokenDeadline(provider.promise, {
        timeoutMs: 10,
        clock,
        signal: controller.signal,
      });
      const cancellation = new Error("turn cancelled");

      controller.abort(cancellation);
      await expect(result).rejects.toBe(cancellation);
      clock.advanceBy(10);
      provider.reject(new Error("late provider failure"));
      await flushMicrotasks();
      expect(clock.clearCount).toBe(1);
    });
  });

  test("settles once when provider fulfillment is followed by cancellation and deadline", async () => {
    const clock = new FakeClock();
    const controller = new AbortController();
    const provider = deferred<string>();
    const result = withCodexTokenDeadline(provider.promise, {
      timeoutMs: 10,
      clock,
      signal: controller.signal,
    });

    provider.resolve("provider value");
    await expect(result).resolves.toBe("provider value");
    controller.abort(new Error("late cancellation"));
    clock.advanceBy(10);
    expect(clock.clearCount).toBe(1);
  });
});
