import { describe, expect, test } from "bun:test";
import type * as dbApi from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { refreshCoreCodexModelEntitlements } from "../src/codex-model-availability";

// Before a Codex turn is placed, every shared account's model list is read
// when it is due. A turn waits for that only when the answer could change where
// it goes: not when each account named the turn's model within the last hour.

const MINUTE = 60_000;
const db = {} as dbApi.Database;
const settings = testSettings({ codexSubscriptionEnabled: true });
type Deps = NonNullable<Parameters<typeof refreshCoreCodexModelEntitlements>[3]>;

function account(slugs: string[], minutesAgo: number) {
  const observedAt = Date.now() - minutesAgo * MINUTE;
  return {
    connectionId: crypto.randomUUID(),
    ownership: "shared",
    planType: "pro",
    allowedModelIds: null,
    excludedModelIds: [],
    assignments: null,
    pools: ["organization"],
    cooledDownModelIds: [],
    modelCatalog: { slugs, observedAt, expiresAt: observedAt + MINUTE },
  } as dbApi.SubscriptionCoreCodexServingConnection;
}

function harness(connections: dbApi.SubscriptionCoreCodexServingConnection[]) {
  const provider = Promise.withResolvers<void>();
  const recorded: string[] = [];
  let lists = 0;
  const deps = {
    listServing: async () => {
      lists += 1;
      return connections;
    },
    getCoreToken: async () => ({
      accessToken: "token",
      chatgptAccountId: null,
      isFedramp: false,
      credentialVersion: 1,
    }),
    fetchModels: async () => {
      await provider.promise;
      return { ok: true, status: 200, slugs: ["model"] };
    },
    recordModels: async (_db: unknown, _scope: unknown, connectionId: string) => {
      recorded.push(connectionId);
      return true;
    },
  } as unknown as Deps;
  const scope = { accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() };
  const refresh = (options: Parameters<typeof refreshCoreCodexModelEntitlements>[4]) =>
    refreshCoreCodexModelEntitlements(db, settings, { ...scope, subjectId: null }, deps, options);
  /** Whether `refresh` returns while the provider has not answered. */
  const waits = async (options: Parameters<typeof refreshCoreCodexModelEntitlements>[4]) => {
    const refreshed = refresh(options);
    const first = await Promise.race([refreshed.then(() => false), Bun.sleep(50).then(() => true)]);
    provider.resolve();
    await refreshed;
    for (let tries = 0; tries < 50; tries++) await Bun.sleep(1);
    return first;
  };
  return { waits, recorded, lists: () => lists };
}

describe("a turn and its accounts' model lists", () => {
  test("goes on when every list named the model within the hour, and reads the due ones beside it", async () => {
    const [due, current] = [account(["model"], 59), account(["model", "other"], 0)];
    const { waits, recorded } = harness([due, current]);
    expect(await waits({ wanted: ["model"] })).toBe(false);
    expect(recorded).toEqual([due.connectionId]);
  });

  test("does not wait for a refresh that is already running then", async () => {
    const { waits } = harness([account(["model"], 2)]);
    expect(await waits({ wanted: ["model"], running: new Promise(() => {}) })).toBe(false);
  });

  test("waits when a due list lacks the model: it may be new there", async () => {
    const lacks = account(["other"], 2);
    const { waits, recorded } = harness([account(["model"], 0), lacks]);
    expect(await waits({ wanted: ["model"] })).toBe(true);
    expect(recorded).toEqual([lacks.connectionId]);
  });

  test("waits when the list lacks the tier the turn asks for", async () => {
    const { waits } = harness([account(["model"], 2)]);
    expect(await waits({ wanted: ["model", "model@ultrafast"] })).toBe(true);
  });

  test("waits when the list is over an hour old, and when there is none", async () => {
    expect(await harness([account(["model"], 61)]).waits({ wanted: ["model"] })).toBe(true);
    const unknown = { ...account([], 0), modelCatalog: null };
    expect(await harness([unknown]).waits({ wanted: ["model"] })).toBe(true);
  });

  test("waits for a running refresh and reads its result", async () => {
    const { waits, lists } = harness([account(["other"], 2)]);
    const running = Promise.withResolvers<void>();
    setTimeout(running.resolve, 5);
    expect(await waits({ wanted: ["model"], running: running.promise })).toBe(true);
    expect(lists()).toBe(2);
  });

  test("without a named model every due list is waited for", async () => {
    expect(await harness([account(["model"], 2)]).waits({})).toBe(true);
  });
});
