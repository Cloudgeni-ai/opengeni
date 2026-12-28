import { expect, test } from "bun:test";
import type { Database } from "@opengeni/db";
import { guardCoreTokenResolver } from "../src/activities/agent-turn/subscription-core-capacity";
import { admitWithSubscriptionCredential } from "../src/activities/agent-turn/subscription-core-placed";
import type {
  SubscriptionCorePlacedFields,
  SubscriptionCoreTurn,
} from "../src/activities/agent-turn/turn-context";

const disconnected = () => new Error("the source was disconnected");
const leaseLost = () => new Error("the lease was lost");

function fixture() {
  const state = {
    loads: 0,
    refreshes: 0,
    fail: null as Error | null,
    hold: null as Promise<void> | null,
    sourceGone: false,
  };
  const lost: string[] = [];
  const core = { identity: {}, connectionId: "connection" } as unknown as SubscriptionCoreTurn;
  const resolver = guardCoreTokenResolver(
    {} as Database,
    {
      isSourceDisconnected: async () => state.sourceGone,
      sourceDisconnectedError: disconnected,
    } as never,
    core,
    {
      assertUsable: () => {
        if (lost.length > 0) throw leaseLost();
      },
      markLost: (reason: string) => lost.push(reason),
    } as never,
    {
      getToken: async () => {
        const load = ++state.loads;
        await state.hold;
        if (state.fail) throw state.fail;
        return `token-${load}`;
      },
      refresh: async () => `refreshed-${++state.refreshes}`,
    },
    (error) => error === state.fail && state.fail?.message === "lease",
  );
  const placed = { claudeSubscriptionCore: core } as unknown as SubscriptionCorePlacedFields;
  return {
    state,
    resolver,
    admit: (check = async () => {}) => admitWithSubscriptionCredential(placed, check),
  };
}

test("a request takes the credential its admission started loading, once", async () => {
  const { state, resolver, admit } = fixture();
  await admit(async () => expect(state.loads).toBe(1));
  expect(await resolver.getToken()).toBe("token-1");
  // Another request, such as the session title's, loads its own.
  expect(await resolver.getToken()).toBe("token-2");
  expect(state.loads).toBe(2);
});

test("a credential no request took is never used by a later one", async () => {
  const { resolver, admit } = fixture();
  await admit();
  await admit();
  expect(await resolver.getToken()).toBe("token-2");
});

test("a failed early load reaches only the request it was loaded for", async () => {
  const { state, resolver, admit } = fixture();
  state.fail = new Error("the database is away");
  await admit();
  state.fail = null;
  await expect(resolver.getToken()).rejects.toThrow("the database is away");
  expect(await resolver.getToken()).toBe("token-2");
});

test("an early load names a disconnected source and a lost lease as a later one does", async () => {
  const gone = fixture();
  gone.state.fail = new Error("scrubbed");
  gone.state.sourceGone = true;
  await gone.admit();
  await expect(gone.resolver.getToken()).rejects.toThrow(disconnected().message);
  expect(gone.state.loads).toBe(1);

  const lost = fixture();
  lost.state.fail = new Error("lease");
  await lost.admit();
  await expect(lost.resolver.getToken()).rejects.toThrow(leaseLost().message);
  expect(lost.state.loads).toBe(1);
  await expect(lost.resolver.getToken()).rejects.toThrow(leaseLost().message);
});

test("a refused request waits for the load it started, whatever became of it", async () => {
  const { state, admit } = fixture();
  for (const fail of [null, new Error("the database is away")]) {
    state.fail = fail;
    const held = Promise.withResolvers<void>();
    state.hold = held.promise;
    const refusal = new Error("a newer message is waiting");
    let refused: unknown = null;
    const admission = admit(async () => {
      throw refusal;
    }).catch((error: unknown) => {
      refused = error;
    });
    await Bun.sleep(5);
    expect(refused).toBeNull();
    held.resolve();
    await admission;
    expect(refused).toBe(refusal);
  }
});

test("an admission without a subscription credential to load is only the admission", async () => {
  let admitted = 0;
  await admitWithSubscriptionCredential({} as SubscriptionCorePlacedFields, async () => {
    admitted++;
  });
  expect(admitted).toBe(1);
});
