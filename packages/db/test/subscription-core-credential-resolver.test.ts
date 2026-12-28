import { describe, expect, test } from "bun:test";
import {
  buildSubscriptionCoreCredentialResolver,
  type SubscriptionCoreCredentialLoadOf,
  type SubscriptionCoreLoadedCredentialBase,
  type SubscriptionCoreRefreshPolicy,
  subscriptionCoreRefreshPolicy,
} from "../src/subscription-core/credential-resolver";
import { settleSubscriptionRefreshes } from "../src/subscription-core/background-refresh";

type Loaded = SubscriptionCoreLoadedCredentialBase & { token: string };

class Relogin extends Error {}

function resolverFor(policy: SubscriptionCoreRefreshPolicy, loaded: Loaded) {
  const refreshed: string[] = [];
  const resolver = buildSubscriptionCoreCredentialResolver({
    flightNamespace: `resolver-test-${crypto.randomUUID()}`,
    connectionId: crypto.randomUUID(),
    holderKey: "holder",
    policy: () => policy,
    load: async () => ({ kind: "loaded", credential: loaded }),
    embeddedExpiry: () => null,
    refresh: async (current) => {
      refreshed.push(current.token);
      return policy === null
        ? { kind: "relogin", message: "sign in again", marked: true }
        : { kind: "refreshed", refreshGeneration: current.refreshGeneration + 1 };
    },
    snapshot: (current) => current.token,
    refreshedSnapshot: () => "rotated",
    errors: {
      relogin: (message) => new Relogin(message ?? "relogin"),
      leaseLost: () => new Error("lease lost"),
      accessLost: () => new Error("access lost"),
    },
  });
  return { resolver, refreshed };
}

function credential(expiresAt: Date | null, lastRefreshAt: Date | null = null): Loaded {
  return { token: "current", refreshGeneration: 1, planType: null, expiresAt, lastRefreshAt };
}

describe("shared credential resolver refresh policy", () => {
  test("a working credential never waits for a refresh, nor fails with one; an expired or refused one does", async () => {
    const waits: boolean[] = [];
    const flight = Promise.withResolvers<void>();
    const connectionId = crypto.randomUUID();
    const build = (loaded: Loaded, gate: Promise<void> = Promise.resolve()) =>
      buildSubscriptionCoreCredentialResolver({
        flightNamespace: "never-waits",
        connectionId,
        holderKey: "holder",
        policy: () => ({ windowMs: 300_000, fallbackMs: 3_600_000 }),
        load: async () => ({ kind: "loaded", credential: loaded }),
        embeddedExpiry: () => null,
        refresh: async (_loaded, wait) => {
          waits.push(wait);
          await gate;
          return { kind: "error", error: new Error("provider down") };
        },
        snapshot: (current: Loaded) => current.token,
        refreshedSnapshot: () => "rotated",
        errors: {
          relogin: () => new Relogin(),
          leaseLost: () => new Error("lease lost"),
          accessLost: () => new Error("access lost"),
        },
      });
    const works = credential(new Date(Date.now() + 240_000));
    const expired = credential(new Date(Date.now() - 1_000));
    // Its own attempt fails.
    expect(await build(works).getToken()).toBe("current");
    await settleSubscriptionRefreshes();
    // Somebody's refresh in this process is under way.
    const refused = build(works, flight.promise).refresh();
    void refused.catch(() => undefined);
    await Bun.sleep(1);
    expect(await build(works).getToken()).toBe("current");
    expect(waits).toEqual([false, true]);
    flight.resolve();
    await expect(refused).rejects.toThrow("provider down");
    await expect(build(expired).getToken()).rejects.toThrow("provider down");
    // An unknown expiry is no proof that the credential still works.
    await expect(build(credential(null)).getToken()).rejects.toThrow("provider down");
    expect(waits).toEqual([false, true, true, true]);
  });

  test("a request goes on before the provider answers; a new plan is noted when it does", async () => {
    const answer = Promise.withResolvers<void>();
    let plans = 0;
    const loaded = { ...credential(new Date(Date.now() + 240_000)), planType: "plus" };
    const resolver = buildSubscriptionCoreCredentialResolver({
      flightNamespace: "background",
      connectionId: crypto.randomUUID(),
      holderKey: "holder",
      policy: () => ({ windowMs: 300_000, fallbackMs: 3_600_000 }),
      load: async () => ({ kind: "loaded", credential: loaded }),
      embeddedExpiry: () => null,
      refresh: async () => {
        await answer.promise;
        return { kind: "refreshed", refreshGeneration: 2, planType: "pro" };
      },
      snapshot: (current: Loaded) => current.token,
      refreshedSnapshot: () => "rotated",
      onPlanChanged: () => (plans += 1),
      errors: {
        relogin: () => new Relogin(),
        leaseLost: () => new Error("lease lost"),
        accessLost: () => new Error("access lost"),
      },
    });
    expect(await resolver.getToken()).toBe("current");
    expect(plans).toBe(0);
    answer.resolve();
    await settleSubscriptionRefreshes();
    expect(plans).toBe(1);
  });

  test("a refresh that must happen doesn't join one that gives up instead of waiting", async () => {
    const waits: boolean[] = [];
    const ahead = Promise.withResolvers<void>();
    const loaded = credential(new Date(Date.now() + 240_000));
    const resolver = buildSubscriptionCoreCredentialResolver({
      flightNamespace: "separate-flights",
      connectionId: crypto.randomUUID(),
      holderKey: "holder",
      policy: () => ({ windowMs: 300_000, fallbackMs: 3_600_000 }),
      load: async () => ({ kind: "loaded", credential: loaded }),
      embeddedExpiry: () => null,
      refresh: async (_loaded, wait) => {
        waits.push(wait);
        if (wait) return { kind: "refreshed", refreshGeneration: 2 };
        await ahead.promise;
        return { kind: "error", error: new Error("gave up") };
      },
      snapshot: (current: Loaded) => current.token,
      refreshedSnapshot: () => "rotated",
      errors: {
        relogin: () => new Relogin(),
        leaseLost: () => new Error("lease lost"),
        accessLost: () => new Error("access lost"),
      },
    });
    expect(await resolver.getToken()).toBe("current");
    await Bun.sleep(1);
    expect(await resolver.refresh()).toBe("rotated");
    ahead.resolve();
    await settleSubscriptionRefreshes();
    expect(waits).toEqual([false, true]);
  });

  test("fresh-only reads share the normal expiry policy without renewing or degrading credentials", async () => {
    const policy = { windowMs: 60_000, fallbackMs: 3_600_000 };
    for (const [loaded, expected] of [
      [credential(new Date(Date.now() + 30_000)), null],
      [credential(new Date(Date.now() + 600_000)), "current"],
      [credential(new Date(Date.now() - 1_000)), null],
      [credential(null), null],
      [credential(null, new Date(Date.now() - 7_200_000)), null],
      [credential(null, new Date()), "current"],
    ] as const) {
      const { resolver, refreshed } = resolverFor(policy, loaded);
      expect(await resolver.getFreshToken()).toBe(expected);
      expect(refreshed).toEqual([]);
    }
    const expired = resolverFor(null, credential(new Date(Date.now() - 1_000)));
    expect(await expired.resolver.getFreshToken()).toBeNull();
    expect(expired.refreshed).toEqual([]);
    await expect(expired.resolver.getToken()).rejects.toBeInstanceOf(Relogin);
  });

  test("the policy follows the adapter: none for a credential that never renews", () => {
    const capabilities = (autoRenews: boolean) => ({
      autoRenews,
      resetCredits: false,
      extraCredits: false,
      modelEntitlements: false,
      realtime: false,
      fundsMedia: false,
      apps: false,
      remoteCompaction: false,
      quotaWindows: true,
    });
    const refresher = {
      windowMs: 5,
      fallbackMs: 7,
      rotate: async () => ({}) as never,
      reloginMessage: () => null,
    };
    // Renewal is decided per credential format (OAuth renews, a setup token
    // does not), through the codec's format of the decoded credential.
    const adapter = (refresh: typeof refresher | null) => ({
      capabilitiesFor: (format: string) => capabilities(format === "oauth_v1"),
      credential: {
        decode: (plaintext: string) => plaintext,
        encode: (value: string) => value,
        expiry: () => null,
        format: (value: string) => value,
      },
      refresh,
    });
    expect(subscriptionCoreRefreshPolicy(adapter(null), "oauth_v1")).toBeNull();
    expect(subscriptionCoreRefreshPolicy(adapter(refresher), "oauth_v1")).toEqual({
      windowMs: 5,
      fallbackMs: 7,
    });
    expect(subscriptionCoreRefreshPolicy(adapter(refresher), "setup_token_v1")).toBeNull();
  });

  test("a renewing credential refreshes inside its window or when its age is unknown", async () => {
    const policy = { windowMs: 60_000, fallbackMs: 3_600_000 };
    for (const [loaded, expected, refreshes] of [
      // Still works: this request goes on with it while the refresh runs.
      [credential(new Date(Date.now() + 30_000)), "current", 1],
      [credential(new Date(Date.now() + 600_000)), "current", 0],
      [credential(new Date(Date.now() - 1_000)), "rotated", 1],
      [credential(null), "rotated", 1],
      [credential(null, new Date()), "current", 0],
    ] as const) {
      const { resolver, refreshed } = resolverFor(policy, loaded);
      expect(await resolver.getToken()).toBe(expected);
      await settleSubscriptionRefreshes();
      expect(refreshed).toHaveLength(refreshes);
    }
  });

  test("a credential that never renews is used until its known expiry, then needs sign-in", async () => {
    for (const loaded of [credential(null), credential(new Date(Date.now() + 30_000))]) {
      const { resolver, refreshed } = resolverFor(null, loaded);
      expect(await resolver.getToken()).toBe("current");
      expect(refreshed).toEqual([]);
    }
    const expired = resolverFor(null, credential(new Date(Date.now() - 1_000)));
    await expect(expired.resolver.getToken()).rejects.toBeInstanceOf(Relogin);
    expect(expired.refreshed).toEqual(["current"]);
    // A forced refresh after the provider refused the credential also ends in sign-in.
    const forced = resolverFor(null, credential(null));
    await expect(forced.resolver.refresh()).rejects.toThrow("sign in again");
  });
});

describe("shared credential resolver forced refresh", () => {
  test("concurrent forced refreshes rotate once even when one reads after the rotation (EP-N14)", async () => {
    const store = { generation: 1 };
    const rotations: number[] = [];
    let loads = 0;
    let rotated!: () => void;
    const firstRotation = new Promise<void>((done) => (rotated = done));
    const resolver = buildSubscriptionCoreCredentialResolver({
      flightNamespace: `resolver-test-${crypto.randomUUID()}`,
      connectionId: crypto.randomUUID(),
      holderKey: "holder",
      policy: () => ({ windowMs: 60_000, fallbackMs: 3_600_000 }),
      load: async () => {
        loads += 1;
        // The second concurrent caller's credential read lands only after the
        // first caller's rotation committed (a slow pool connection or runner).
        if (loads === 3) await firstRotation;
        return {
          kind: "loaded",
          credential: {
            token: `token-${store.generation}`,
            refreshGeneration: store.generation,
            planType: null,
            expiresAt: new Date(Date.now() + 3_600_000),
            lastRefreshAt: null,
          } satisfies Loaded,
        };
      },
      embeddedExpiry: () => null,
      // The store's generation-fenced rotation: a stale observation is superseded.
      refresh: async (current) => {
        rotations.push(current.refreshGeneration);
        if (current.refreshGeneration !== store.generation) return { kind: "superseded" };
        store.generation += 1;
        rotated();
        return { kind: "refreshed", refreshGeneration: store.generation };
      },
      snapshot: (current) => current.refreshGeneration,
      refreshedSnapshot: (outcome) => outcome.refreshGeneration,
      errors: {
        relogin: (message) => new Relogin(message ?? "relogin"),
        leaseLost: () => new Error("lease lost"),
        accessLost: () => new Error("access lost"),
      },
    });
    expect(await resolver.getToken()).toBe(1);
    const [a, b] = await Promise.all([resolver.refresh(), resolver.refresh()]);
    expect(rotations).toEqual([1]);
    expect([a, b]).toEqual([2, 2]);
    // A caller already holding the newest credential still forces a rotation.
    expect(await resolver.refresh()).toBe(3);
    expect(rotations).toEqual([1, 2]);
  });

  test("a forced refresh reuses another holder's newer rotation unless it is already stale", async () => {
    const connectionId = crypto.randomUUID();
    const store = { generation: 1, expiresAt: new Date(Date.now() + 3_600_000) };
    const rotations: string[] = [];
    const holderResolver = (holderKey: string) =>
      buildSubscriptionCoreCredentialResolver({
        flightNamespace: `resolver-test-${connectionId}`,
        connectionId,
        holderKey,
        policy: () => ({ windowMs: 60_000, fallbackMs: 3_600_000 }),
        load: async () => ({
          kind: "loaded",
          credential: {
            token: `token-${store.generation}`,
            refreshGeneration: store.generation,
            planType: null,
            expiresAt: store.expiresAt,
            lastRefreshAt: null,
          } satisfies Loaded,
        }),
        embeddedExpiry: () => null,
        refresh: async (current) => {
          rotations.push(`${holderKey}@${current.refreshGeneration}`);
          if (current.refreshGeneration !== store.generation) return { kind: "superseded" };
          store.generation += 1;
          store.expiresAt = new Date(Date.now() + 3_600_000);
          return { kind: "refreshed", refreshGeneration: store.generation };
        },
        snapshot: (current) => current.refreshGeneration,
        refreshedSnapshot: (outcome) => outcome.refreshGeneration,
        errors: {
          relogin: (message) => new Relogin(message ?? "relogin"),
          leaseLost: () => new Error("lease lost"),
          accessLost: () => new Error("access lost"),
        },
      });
    const mine = holderResolver("mine");
    const other = holderResolver("other");
    expect(await mine.getToken()).toBe(1);
    // Another holder (turn, operation or replica) rotates after mine was issued.
    expect(await other.refresh()).toBe(2);
    expect(await mine.refresh()).toBe(2);
    expect(rotations).toEqual(["other@1"]);
    // Another rotation lands, but the stored credential is already expired:
    // the newer generation is still renewed, not reused.
    expect(await other.refresh()).toBe(3);
    store.expiresAt = new Date(Date.now() - 1_000);
    expect(await mine.refresh()).toBe(4);
    expect(rotations).toEqual(["other@1", "other@2", "mine@3"]);
  });
});

describe("shared credential resolver load outcomes", () => {
  class AccessLost extends Error {}
  class SourceUnavailable extends Error {}
  function quarantinedResolver(withSourceUnavailable: boolean) {
    return buildSubscriptionCoreCredentialResolver({
      flightNamespace: `resolver-test-${crypto.randomUUID()}`,
      connectionId: crypto.randomUUID(),
      holderKey: "holder",
      policy: () => ({ windowMs: 60_000, fallbackMs: 3_600_000 }),
      load: async (): Promise<SubscriptionCoreCredentialLoadOf<Loaded>> => ({
        kind: "source_unavailable",
      }),
      embeddedExpiry: () => null,
      refresh: async () => ({ kind: "relogin", message: "sign in again", marked: true }),
      snapshot: (current) => current.token,
      refreshedSnapshot: () => "rotated",
      errors: {
        relogin: (message) => new Relogin(message ?? "relogin"),
        leaseLost: () => new Error("lease lost"),
        accessLost: () => new AccessLost("access lost"),
        ...(withSourceUnavailable
          ? { sourceUnavailable: () => new SourceUnavailable("quarantined") }
          : {}),
      },
    });
  }

  test("a quarantined source is reported as unavailable, not as lost access, to a caller that can re-place", async () => {
    await expect(quarantinedResolver(true).getToken()).rejects.toBeInstanceOf(SourceUnavailable);
  });

  test("a caller without a re-placement path keeps reading a quarantine as lost access", async () => {
    await expect(quarantinedResolver(false).getToken()).rejects.toBeInstanceOf(AccessLost);
  });
});
