import { beforeEach, describe, expect, test } from "bun:test";
import {
  type AccessGrant,
  BrowserPasskeyCredential,
  type BrowserPasskeyEvent,
  type BrowserPasskeySyncRequest,
  type BrowserPasskeySyncResponse,
  parseSecretReference,
  parseTotpInput,
  referenceKey,
  totpCodeSync,
} from "@opengeni/contracts";
// F1 stub resolver; apps/api gains the @opengeni/vaults dependency with F2.
import { createStaticSecretResolver } from "../../../packages/vaults/src/testing/static-resolver";
import { ApiHttpError } from "../src/http/api-error";
import { BrowserPasskeyManager } from "../../../packages/browserd/src/passkeys";
import {
  attemptSecretPrincipal,
  collectStringsDeep,
  type InteractionPasskeyStore,
  type InteractionSecretsPort,
  resetPasskeySessionCacheForTests,
  releaseBrowserPasskeys,
  resolveInteractionSecretValues,
  syncBrowserPasskeys,
  usesSecretValues,
} from "../src/interaction-secrets";

const PASSWORD = "Fake-Login-Totp-Password-2";
const SEED = "JBSWY3DPEHPK3PXP";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const SESSION = "33333333-3333-4333-8333-333333333333";
const BROWSER = "44444444-4444-4444-8444-444444444444";

const agentGrant: AccessGrant = {
  accountId: ACCOUNT,
  workspaceId: WORKSPACE,
  subjectId: "worker:first-party-mcp",
  permissions: [],
  principalKind: "agent_attempt",
  metadata: {
    sessionId: SESSION,
    turnId: "55555555-5555-4555-8555-555555555555",
    attemptId: "66666666-6666-4666-8666-666666666666",
    executionGeneration: 3,
  },
};
const humanGrant: AccessGrant = {
  accountId: ACCOUNT,
  workspaceId: WORKSPACE,
  subjectId: "user:alice",
  permissions: [],
  principalKind: "human_session",
};

function port(
  values: Record<string, string>,
  options: {
    enabled?: boolean;
    passkeys?: InteractionPasskeyStore | null;
    now?: () => number;
    sleeps?: number[];
  } = {},
): InteractionSecretsPort & { principals: unknown[] } {
  const principals: unknown[] = [];
  let clockMs = options.now?.() ?? Date.parse("2026-10-12T20:00:10.000Z");
  return {
    principals,
    async resolverFor(principal) {
      principals.push(principal);
      return createStaticSecretResolver(values, {
        principal,
        ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
      });
    },
    passkeys: options.passkeys ?? null,
    clock: {
      now: () => clockMs,
      sleep: async (ms) => {
        options.sleeps?.push(ms);
        clockMs += ms;
      },
    },
  };
}

const use = { surface: "browser" as const, toolName: "browser_act", operationId: "op" };

async function httpError(promise: Promise<unknown>): Promise<ApiHttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiHttpError) return error;
    throw error;
  }
  throw new Error("expected an ApiHttpError");
}

describe("attemptSecretPrincipal", () => {
  test("takes the attempt principal from the grant metadata", () => {
    expect(attemptSecretPrincipal(agentGrant)).toEqual({
      kind: "attempt",
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      turnId: "55555555-5555-4555-8555-555555555555",
      attemptId: "66666666-6666-4666-8666-666666666666",
      executionGeneration: 3,
    });
  });

  test("human, service and incomplete agent grants have none", () => {
    expect(attemptSecretPrincipal(humanGrant)).toBeNull();
    expect(attemptSecretPrincipal({ ...humanGrant, principalKind: "service" })).toBeNull();
    expect(attemptSecretPrincipal({ ...agentGrant, metadata: { sessionId: SESSION } })).toBeNull();
  });
});

describe("resolveInteractionSecretValues", () => {
  test("agent references resolve to a side map keyed by referenceKey", async () => {
    const secrets = port({ "Fake TOTP/password": PASSWORD });
    const values = await resolveInteractionSecretValues({
      port: secrets,
      grant: agentGrant,
      texts: ["{{secret:Fake TOTP/password}}", "plain"],
      use,
    });
    expect(values).toEqual({
      [referenceKey(parseSecretReference("{{secret:Fake TOTP/password}}"))]: PASSWORD,
    });
    expect(secrets.principals).toEqual([attemptSecretPrincipal(agentGrant)]);
  });

  test("human callers' text is never resolved", async () => {
    const secrets = port({ "Fake TOTP/password": PASSWORD });
    expect(
      await resolveInteractionSecretValues({
        port: secrets,
        grant: humanGrant,
        texts: ["{{secret:Fake TOTP/password}}"],
        use,
      }),
    ).toBeUndefined();
    expect(secrets.principals).toEqual([]);
  });

  test("text without a marker, a missing port or secrets switched off pass through literally", async () => {
    expect(
      await resolveInteractionSecretValues({
        port: port({}),
        grant: agentGrant,
        texts: ["hello"],
        use,
      }),
    ).toBeUndefined();
    expect(
      await resolveInteractionSecretValues({
        port: null,
        grant: agentGrant,
        texts: ["{{secret:X}}"],
        use,
      }),
    ).toBeUndefined();
    expect(
      await resolveInteractionSecretValues({
        port: port({ X: "v" }, { enabled: false }),
        grant: agentGrant,
        texts: ["{{secret:X}}"],
        use,
      }),
    ).toBeUndefined();
  });

  test("an escaped reference yields an empty map so the controller unescapes it", async () => {
    expect(
      await resolveInteractionSecretValues({
        port: port({}),
        grant: agentGrant,
        texts: ["\\{{secret:X}}"],
        use,
      }),
    ).toEqual({});
  });

  test("TOTP codes are computed at dispatch and wait out a closing window", async () => {
    // 20:00:58.5 leaves 1.5 s in the window: the code is taken from the next one.
    const at = Date.parse("2026-10-12T20:00:58.500Z");
    const sleeps: number[] = [];
    const values = await resolveInteractionSecretValues({
      port: port({ "Fake TOTP": SEED }, { now: () => at, sleeps }),
      grant: agentGrant,
      texts: ["{{secret:Fake TOTP/otp}}"],
      use,
    });
    expect(sleeps.length).toBe(1);
    const code = totpCodeSync(parseTotpInput(SEED), at + sleeps[0]!);
    expect(values).toEqual({
      [referenceKey(parseSecretReference("{{secret:Fake TOTP/otp}}"))]: code,
    });
    expect(code).not.toBe(totpCodeSync(parseTotpInput(SEED), at));
  });

  test("failures stop before dispatch with a model-ready payload and no values", async () => {
    const missing = await httpError(
      resolveInteractionSecretValues({
        port: port({ "Fake TOTP/password": PASSWORD }),
        grant: agentGrant,
        texts: ["{{secret:Fake TOTP/password}} {{secret:Unknown Site/password}}"],
        use,
      }),
    );
    expect(missing.status).toBe(422);
    expect(missing.code).toBe("validation_failed");
    const details = missing.details as {
      reason: string;
      secretReference: { error: string; failures: Array<{ code: string }>; askCard: unknown };
    };
    expect(details.reason).toBe("secret_reference_error");
    expect(details.secretReference.error).toBe("secret_reference_error");
    expect(details.secretReference.failures.map((failure) => failure.code)).toEqual(["not_found"]);
    expect(details.secretReference.askCard).not.toBeNull();
    expect(JSON.stringify({ message: missing.message, details })).not.toContain(PASSWORD);

    const invalid = await httpError(
      resolveInteractionSecretValues({
        port: port({}),
        grant: agentGrant,
        texts: ["{{secret:}}"],
        use,
      }),
    );
    expect(
      (invalid.details as { secretReference: { failures: Array<{ code: string }> } })
        .secretReference.failures[0]!.code,
    ).toBe("invalid_reference");

    const file = await httpError(
      resolveInteractionSecretValues({
        port: port({ Key: "x" }),
        grant: agentGrant,
        texts: ["{{secretfile:Key}}"],
        use,
      }),
    );
    expect(
      (file.details as { secretReference: { failures: Array<{ code: string }> } }).secretReference
        .failures[0]!.code,
    ).toBe("secretfile_not_allowed");
  });

  test("native desktop arguments are scanned deeply", () => {
    expect(collectStringsDeep({ text: "a", nested: [{ b: "c" }, 1, null] })).toEqual(["a", "c"]);
  });

  test("a controller guard refuses before any reference is used", async () => {
    const reference = "{".repeat(2) + "secret:Email code/password}}";
    const base = port({ "Email code/password": "424242" });
    const resolved: string[] = [];
    const spied: InteractionSecretsPort = {
      ...base,
      async resolverFor(principal) {
        const resolver = await base.resolverFor(principal);
        if (!resolver) return resolver;
        return {
          ...resolver,
          enabled: resolver.enabled,
          resolve: async (references, context) => {
            resolved.push(...references.map((entry) => entry.raw));
            return await resolver.resolve(references, context);
          },
        };
      },
    };
    const refusal = new ApiHttpError(422, {
      code: "validation_failed",
      message: "controller cannot accept secret values",
    });
    let guardCalls = 0;
    const guard = async () => {
      guardCalls += 1;
      throw refusal;
    };
    const refused = await httpError(
      resolveInteractionSecretValues({
        port: spied,
        grant: agentGrant,
        texts: [reference],
        use,
        beforeResolve: guard,
      }),
    );
    expect(refused).toBe(refusal);
    expect(guardCalls).toBe(1);
    expect(resolved).toEqual([]);

    // Literal text and human callers never consult the controller.
    for (const call of [
      { grant: agentGrant, texts: ["no reference here"] },
      { grant: humanGrant, texts: [reference] },
    ]) {
      expect(
        await resolveInteractionSecretValues({ port: spied, use, beforeResolve: guard, ...call }),
      ).toBeUndefined();
    }
    expect(guardCalls).toBe(1);

    // A guard that accepts lets resolution proceed as before.
    const values = await resolveInteractionSecretValues({
      port: spied,
      grant: agentGrant,
      texts: [reference],
      use,
      beforeResolve: async () => undefined,
    });
    expect(Object.values(values ?? {})).toEqual(["424242"]);
  });
});

test("only an action that types a saved secret uses one", () => {
  expect([undefined, {}, { "secret:Shop/password": "synthetic" }].map(usesSecretValues)).toEqual([
    false,
    false,
    true,
  ]);
});

describe("syncBrowserPasskeys", () => {
  const stored: BrowserPasskeyCredential = {
    itemId: "77777777-7777-4777-8777-777777777777",
    rpId: "localhost",
    credentialId: "Y3JlZC0x",
    userHandle: "dXNlcg==",
    userName: "alice",
    userDisplayName: null,
    privateKey: "cHJpdmF0ZQ==",
    signCount: 4,
  };

  beforeEach(() => resetPasskeySessionCacheForTests());

  function fakeStore() {
    const calls: string[] = [];
    const items: BrowserPasskeyCredential[] = [stored];
    const store: InteractionPasskeyStore = {
      async lease(_principal, holder, ttl) {
        calls.push(`lease:${holder}:${ttl}`);
        return items.map((item) => ({ ...item }));
      },
      async saveRegistered(_principal, input) {
        calls.push(`save:${input.credential.rpId}:${input.origin}`);
        const itemId = "88888888-8888-4888-8888-888888888888";
        items.push({ ...input.credential, itemId });
        return { itemId };
      },
      async updateSignCount(_principal, itemId, signCount) {
        calls.push(`count:${itemId}:${signCount}`);
      },
      async release(holder) {
        calls.push(`release:${holder}`);
      },
    };
    return { store, calls };
  }

  function fakeClient(pending: BrowserPasskeyEvent[]) {
    const requests: BrowserPasskeySyncRequest[] = [];
    return {
      requests,
      async passkeySync(request: BrowserPasskeySyncRequest): Promise<BrowserPasskeySyncResponse> {
        requests.push(structuredClone(request));
        for (const id of request.acknowledgeEventIds) {
          const index = pending.findIndex((event) => event.eventId === id);
          if (index >= 0) pending.splice(index, 1);
        }
        return {
          browserSessionId: BROWSER,
          controllerGeneration: "controller-1",
          authenticators: 1,
          events: [...pending],
          // A current controller stamps registrations for a caller that names its owner.
          ...(request.owner !== undefined ? { supportsOwners: true as const } : {}),
        };
      },
    };
  }

  test("device-bound hosted credentials keep the legacy shape without a probe", async () => {
    const { store } = fakeStore();
    store.lease = async () => [{ ...stored, backupEligibility: false, backupState: false }];
    const client = fakeClient([]);
    await syncBrowserPasskeys({
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client,
    });
    expect(client.requests).toHaveLength(1);
    expect(client.requests[0]!.credentials).toEqual([stored]);
  });

  for (const supportsBackupFlags of [false, true]) {
    test(`negotiates backup flags without breaking legacy sync (${supportsBackupFlags})`, async () => {
      const legacyCredential = BrowserPasskeyCredential.omit({
        backupEligibility: true,
        backupState: true,
      }).strict();
      const credentials = [
        stored,
        { ...stored, credentialId: "ZmFsc2U=", backupEligibility: false, backupState: false },
        { ...stored, credentialId: "dHJ1ZQ==", backupEligibility: true, backupState: true },
      ];
      // Reproduce the previous rollout regression against the old strict shape.
      expect(legacyCredential.safeParse(credentials[1]).success).toBe(false);
      const { store } = fakeStore();
      store.lease = async () => credentials;
      const client = fakeClient([]);
      const sync = client.passkeySync.bind(client);
      client.passkeySync = async (request) => {
        if (!supportsBackupFlags) {
          for (const credential of request.credentials ?? []) {
            expect(legacyCredential.safeParse(credential).success).toBe(true);
          }
        }
        return {
          ...(await sync(request)),
          ...(supportsBackupFlags ? { supportsBackupFlags: true as const } : {}),
        };
      };
      const input = {
        port: { ...port({}), passkeys: store },
        grant: agentGrant,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        client,
        refresh: true,
      };
      expect(await syncBrowserPasskeys(input)).toEqual({ saved: 0, asserted: 0 });
      expect(client.requests.map((request) => request.credentials?.length ?? null)).toEqual([
        null,
        3,
      ]);
      const sent = client.requests[1]!.credentials!;
      expect(sent[1]).not.toHaveProperty("backupEligibility");
      expect(sent[1]).not.toHaveProperty("backupState");
      expect(sent[2]).toEqual({
        ...stored,
        credentialId: "dHJ1ZQ==",
        ...(supportsBackupFlags ? { backupEligibility: true, backupState: true } : {}),
      });
      await syncBrowserPasskeys(input);
      expect(client.requests).toHaveLength(3); // cached negotiation survives lease refresh
      await syncBrowserPasskeys({
        ...input,
        grant: {
          ...agentGrant,
          metadata: { ...agentGrant.metadata, attemptId: "77777777-7777-4777-8777-777777777778" },
        },
      });
      expect(client.requests).toHaveLength(4); // and a new attempt, without sharing its lease
      expect(client.requests[3]!.credentials).toEqual(sent);
      await syncBrowserPasskeys({ ...input, controllerGeneration: "controller-2" });
      expect(client.requests).toHaveLength(6);
      expect(client.requests[4]!.credentials).toBeNull();
      await releaseBrowserPasskeys(input.port, BROWSER);
      await syncBrowserPasskeys(input);
      expect(client.requests).toHaveLength(8);
      expect(client.requests[6]!.credentials).toBeNull();
      expect(credentials[2]!.backupEligibility).toBe(true); // never alter vault material
    });
  }

  test("a pending assertion crosses attempts without a destructive capability probe", async () => {
    const { store, calls } = fakeStore();
    store.lease = async () => [{ ...stored, backupEligibility: true, backupState: true }];
    const pending: BrowserPasskeyEvent[] = [];
    const client = fakeClient(pending);
    const sync = client.passkeySync.bind(client);
    client.passkeySync = async (request) => ({
      ...(await sync(request)),
      supportsBackupFlags: true,
    });
    const input = {
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client,
    };
    await syncBrowserPasskeys(input);
    pending.push({
      type: "asserted",
      eventId: "99999999-9999-4999-8999-999999999992",
      occurredAt: "2026-10-29T08:00:00.000Z",
      targetId: "target-1",
      rpId: stored.rpId,
      credentialId: stored.credentialId,
      itemId: stored.itemId,
      signCount: 9,
    });
    const next = {
      ...agentGrant,
      metadata: { ...agentGrant.metadata, attemptId: "77777777-7777-4777-8777-777777777779" },
    };
    expect(await syncBrowserPasskeys({ ...input, grant: next })).toEqual({ saved: 0, asserted: 1 });
    expect(client.requests.map((request) => request.credentials?.length ?? null)).toEqual([
      null,
      1,
      1,
      null,
    ]);
    expect(client.requests[2]!.credentials![0]!.signCount).toBe(4); // stale vault is reconciled by browserd
    expect(calls).toContain(`count:${stored.itemId}:9`);
    expect(pending).toEqual([]);
  });

  test("a used passkey is reported before its event is gone, and again when that failed", async () => {
    const { store } = fakeStore();
    const pending: BrowserPasskeyEvent[] = [];
    let used = 0;
    const input = {
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client: fakeClient(pending),
      onUsed: async () => {
        used += 1;
        if (used === 1) throw new Error("not stored");
      },
    };
    expect(await syncBrowserPasskeys(input)).toEqual({ saved: 0, asserted: 0 });
    expect(used).toBe(0);
    pending.push({
      type: "asserted",
      eventId: "99999999-9999-4999-8999-999999999993",
      occurredAt: "2026-10-29T08:00:00.000Z",
      targetId: "target-1",
      rpId: stored.rpId,
      credentialId: stored.credentialId,
      itemId: stored.itemId,
      signCount: 9,
    });
    expect(await syncBrowserPasskeys(input)).toBeNull();
    expect(pending).toHaveLength(1);
    expect(await syncBrowserPasskeys(input)).toEqual({ saved: 0, asserted: 1 });
    expect({ used, pending }).toEqual({ used: 2, pending: [] });
  });

  test("a failed load after discovery has not cleared the browser's existing credentials", async () => {
    const { store } = fakeStore();
    store.lease = async () => [{ ...stored, backupEligibility: true, backupState: true }];
    let loaded = [{ ...stored, signCount: 9 }];
    let calls = 0;
    const result = await syncBrowserPasskeys({
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client: {
        async passkeySync(request) {
          if (++calls === 2) throw new Error("synthetic load failure before dispatch");
          if (request.credentials !== null) loaded = request.credentials;
          return {
            browserSessionId: BROWSER,
            controllerGeneration: "controller-1",
            authenticators: 1,
            events: [],
            supportsBackupFlags: true,
          };
        },
      },
    });
    expect(result).toBeNull();
    expect(loaded).toEqual([{ ...stored, signCount: 9 }]);
  });

  test("loads leased passkeys, saves registrations and writes sign counts back", async () => {
    const { store, calls } = fakeStore();
    const registered: BrowserPasskeyEvent = {
      type: "registered",
      eventId: "99999999-9999-4999-8999-999999999991",
      occurredAt: "2026-10-12T20:00:00.000Z",
      targetId: "target-1",
      origin: "http://localhost:47420",
      credential: {
        rpId: "localhost",
        credentialId: "bmV3LWNyZWQ=",
        userHandle: "bmV3",
        userName: "new-user",
        userDisplayName: null,
        privateKey: "cHJpdmF0ZTI=",
        signCount: 0,
      },
      owner: "66666666-6666-4666-8666-666666666666",
    };
    const assertedNew: BrowserPasskeyEvent = {
      type: "asserted",
      eventId: "99999999-9999-4999-8999-999999999992",
      occurredAt: "2026-10-12T20:00:01.000Z",
      targetId: "target-1",
      rpId: "localhost",
      credentialId: "bmV3LWNyZWQ=",
      itemId: null,
      signCount: 1,
    };
    const assertedStored: BrowserPasskeyEvent = {
      type: "asserted",
      eventId: "99999999-9999-4999-8999-999999999993",
      occurredAt: "2026-10-12T20:00:02.000Z",
      targetId: "target-2",
      rpId: "localhost",
      credentialId: stored.credentialId,
      itemId: stored.itemId,
      signCount: 5,
    };
    const client = fakeClient([registered, assertedNew, assertedStored]);
    let now = 1_000_000;
    const result = await syncBrowserPasskeys({
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client,
      now: () => now,
    });
    expect(result).toEqual({ saved: 1, asserted: 2 });
    expect(calls).toEqual([
      `lease:${BROWSER}:600`,
      "save:localhost:http://localhost:47420",
      "count:88888888-8888-4888-8888-888888888888:1",
      `count:${stored.itemId}:5`,
      `lease:${BROWSER}:600`,
    ]);
    expect(client.requests[0]!.credentials).toEqual([stored]);
    expect(client.requests[1]!.acknowledgeEventIds).toEqual([
      registered.eventId,
      assertedNew.eventId,
      assertedStored.eventId,
    ]);
    // The refreshed set carries the new item so later assertions write back.
    expect(client.requests[1]!.credentials?.map((credential) => credential.itemId)).toEqual([
      stored.itemId,
      "88888888-8888-4888-8888-888888888888",
    ]);

    // Within a minute the lease is reused (credentials null keeps the set).
    now += 30_000;
    await syncBrowserPasskeys({
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client,
      now: () => now,
    });
    expect(client.requests.at(-1)!.credentials).toBeNull();
    now += 60_000;
    await syncBrowserPasskeys({
      port: { ...port({}), passkeys: store },
      grant: agentGrant,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      client,
      now: () => now,
    });
    expect(client.requests.at(-1)!.credentials).not.toBeNull();
  });

  describe("a passkey saved elsewhere than in the chosen vault", () => {
    const registered: BrowserPasskeyEvent = {
      type: "registered",
      eventId: "99999999-9999-4999-8999-999999999994",
      occurredAt: "2026-10-12T20:00:00.000Z",
      targetId: "target-1",
      origin: "http://localhost:47420",
      credential: {
        rpId: "localhost",
        credentialId: "bmV3L-NyZ_Q=",
        userHandle: "bmV3",
        userName: "new-user",
        userDisplayName: null,
        privateKey: "cHJpdmF0ZTI=",
        signCount: 0,
      },
      owner: "66666666-6666-4666-8666-666666666666",
    };
    const syncWith = (store: InteractionPasskeyStore, client: ReturnType<typeof fakeClient>) => {
      return (told?: string[]) =>
        syncBrowserPasskeys({
          port: { ...port({}), passkeys: store },
          grant: agentGrant,
          browserSessionId: BROWSER,
          controllerGeneration: "controller-1",
          client,
          refresh: true,
          ...(told ? { told } : {}),
        });
    };

    test("is told again until the agent has it, and saved once", async () => {
      const { store, calls } = fakeStore();
      store.keptHereNotice = async (_principal, itemId) => `kept on ${itemId}`;
      const client = fakeClient([registered]);
      const sync = syncWith(store, client);
      const text = "kept on 88888888-8888-4888-8888-888888888888";
      const notices = [{ eventId: registered.eventId, text }];
      expect(await sync()).toEqual({ saved: 1, asserted: 0, notices });
      // Another process, as after a restart, finds the saved item too.
      resetPasskeySessionCacheForTests();
      expect(await sync()).toEqual({ saved: 0, asserted: 0, notices });
      expect(await sync([registered.eventId])).toEqual({ saved: 0, asserted: 0 });
      expect(client.requests.at(-1)!.acknowledgeEventIds).toEqual([registered.eventId]);
      expect(await sync()).toEqual({ saved: 0, asserted: 0 });
      expect(calls.filter((call) => call.startsWith("save:"))).toHaveLength(1);
    });

    test("is found in either base64 spelling once a vault lists it", async () => {
      const { store, calls } = fakeStore();
      const { lease, saveRegistered } = store;
      let listed = false;
      store.saveRegistered = async (principal, input) => {
        await saveRegistered(principal, input);
        return { itemId: null };
      };
      store.lease = async (...args) =>
        (await lease(...args))
          .filter(({ itemId }) => listed || itemId === stored.itemId)
          .map((entry) => ({
            ...entry,
            credentialId: entry.credentialId
              .replace(/\+/gu, "-")
              .replace(/\//gu, "_")
              .replace(/=+$/u, ""),
          }));
      const client = fakeClient([
        {
          ...registered,
          credential: { ...registered.credential, credentialId: "bmV3L+NyZ/Q=" },
        },
      ]);
      const sync = syncWith(store, client);
      expect(await sync()).toEqual({ saved: 1, asserted: 0 });
      // The browser is the only one that can use it, so its event stays.
      expect(client.requests.flatMap((request) => request.acknowledgeEventIds)).toEqual([]);
      listed = true;
      expect(await sync()).toEqual({ saved: 0, asserted: 0 });
      expect(client.requests.at(-1)!.acknowledgeEventIds).toEqual([registered.eventId]);
      expect(calls.filter((call) => call.startsWith("save:"))).toHaveLength(1);
    });

    test("is finished by the next sync when its save was cut short", async () => {
      const { store, calls } = fakeStore();
      const { credential } = registered;
      // Saved, but the API restarted before the event was acknowledged.
      await store.saveRegistered(
        { kind: "attempt" } as Parameters<typeof store.saveRegistered>[0],
        { credential, origin: registered.origin },
      );
      const finished: string[] = [];
      store.finishRegistered = async (_principal, { itemId }) => {
        finished.push(itemId);
        return { itemId: "88888888-8888-4888-8888-888888888889" };
      };
      store.keptHereNotice = async (_principal, itemId) => `on ${itemId}`;
      const sync = syncWith(store, fakeClient([registered]));
      expect(await sync()).toEqual({
        saved: 1,
        asserted: 0,
        notices: [{ eventId: registered.eventId, text: "on 88888888-8888-4888-8888-888888888889" }],
      });
      expect(finished).toEqual(["88888888-8888-4888-8888-888888888888"]);
      expect(calls.filter((call) => call.startsWith("save:"))).toHaveLength(1);
    });
  });

  test("a refresh before an action leases again even within the renewal minute", async () => {
    const { store, calls } = fakeStore();
    const client = fakeClient([]);
    const now = 2_000_000;
    const sync = (refresh?: boolean) =>
      syncBrowserPasskeys({
        port: { ...port({}), passkeys: store },
        grant: agentGrant,
        browserSessionId: `${BROWSER}-refresh`,
        controllerGeneration: "controller-1",
        client,
        now: () => now,
        ...(refresh === undefined ? {} : { refresh }),
      });
    await sync();
    await sync(false);
    expect(client.requests.at(-1)!.credentials).toBeNull();
    // Another browser may have taken the lease over; this one takes it back
    // and reloads the current credentials before acting.
    await sync(true);
    expect(client.requests.at(-1)!.credentials).toEqual([stored]);
    expect(calls.filter((call) => call.startsWith("lease:"))).toHaveLength(2);
  });

  test("a write-back after an action logs held passkeys that were not used", async () => {
    const { store } = fakeStore();
    const client = fakeClient([]);
    const logs: Array<[string, Record<string, unknown>]> = [];
    const sync = (refresh: boolean, passkeys: InteractionPasskeyStore = store) =>
      syncBrowserPasskeys({
        port: { ...port({}), passkeys },
        grant: agentGrant,
        browserSessionId: `${BROWSER}-unused`,
        controllerGeneration: "controller-1",
        client,
        now: () => 3_000_000,
        refresh,
        log: (event, fields) => logs.push([event, fields]),
      });
    // The takeover before an action stays quiet; the write-back after it says
    // the browser held a passkey for the site and nothing asserted it.
    expect(await sync(true)).toEqual({ saved: 0, asserted: 0 });
    expect(logs).toEqual([]);
    expect(await sync(false)).toEqual({ saved: 0, asserted: 0 });
    expect(logs).toEqual([
      ["browser.passkey.synced", { saved: 0, asserted: 0, loadedRpIds: ["localhost"] }],
    ]);

    // With no passkey loaded there is nothing to report.
    resetPasskeySessionCacheForTests();
    logs.length = 0;
    const empty: InteractionPasskeyStore = { ...store, lease: async () => [] };
    await sync(true, empty);
    await sync(false, empty);
    expect(logs).toEqual([]);
  });

  test("syncs for one browser run in call order, so a write-back need not be awaited", async () => {
    const { store, calls } = fakeStore();
    const assertion: BrowserPasskeyEvent = {
      type: "asserted",
      eventId: "99999999-9999-4999-8999-999999999994",
      occurredAt: "2026-10-12T20:00:03.000Z",
      targetId: "target-1",
      rpId: "localhost",
      credentialId: stored.credentialId,
      itemId: stored.itemId,
      signCount: 7,
    };
    const pending = [assertion];
    const client = fakeClient(pending);
    const order: string[] = [];
    const slow = {
      async passkeySync(request: BrowserPasskeySyncRequest) {
        order.push(`start:${request.credentials === null ? "keep" : "load"}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const response = await client.passkeySync(request);
        order.push("end");
        return response;
      },
    };
    const sync = (refresh: boolean) =>
      syncBrowserPasskeys({
        port: { ...port({}), passkeys: store },
        grant: agentGrant,
        browserSessionId: `${BROWSER}-ordered`,
        controllerGeneration: "controller-1",
        client: slow,
        now: () => 3_000_000,
        refresh,
      });
    // The write-back after one action is left running; the next action's
    // takeover starts immediately but waits for it.
    const writeBack = sync(false);
    const takeover = sync(true);
    expect(await takeover).toEqual({ saved: 0, asserted: 0 });
    expect(await writeBack).toEqual({ saved: 0, asserted: 1 });
    // The assertion was written back once, by the first sync only.
    expect(calls.filter((call) => call.startsWith("count:"))).toEqual([`count:${stored.itemId}:7`]);
    expect(order.slice(0, 4)).toEqual(["start:load", "end", "start:keep", "end"]);
    expect(pending).toEqual([]);
  });

  test("humans never load passkeys and old controllers are skipped quietly", async () => {
    const { store, calls } = fakeStore();
    expect(
      await syncBrowserPasskeys({
        port: { ...port({}), passkeys: store },
        grant: humanGrant,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        client: fakeClient([]),
      }),
    ).toBeNull();
    expect(calls).toEqual([]);
    let syncs = 0;
    const old = {
      async passkeySync(): Promise<BrowserPasskeySyncResponse> {
        syncs += 1;
        throw Object.assign(new Error("not found"), { status: 404 });
      },
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(
        await syncBrowserPasskeys({
          port: { ...port({}), passkeys: store },
          grant: agentGrant,
          browserSessionId: BROWSER,
          controllerGeneration: "controller-1",
          client: old,
        }),
      ).toBeNull();
    }
    expect(syncs).toBe(1);
    expect(calls).toEqual([`lease:${BROWSER}:600`, `release:${BROWSER}`]);
  });
});

describe("passkeys belong to the attempt that loaded them", () => {
  const ALICE_ATTEMPT = "66666666-6666-4666-8666-66666666aaaa";
  const BOB_ATTEMPT = "66666666-6666-4666-8666-66666666bbbb";
  const aliceGrant: AccessGrant = {
    ...agentGrant,
    metadata: { ...agentGrant.metadata, attemptId: ALICE_ATTEMPT },
  };
  const bobGrant: AccessGrant = {
    ...agentGrant,
    metadata: {
      ...agentGrant.metadata,
      turnId: "55555555-5555-4555-8555-55555555bbbb",
      attemptId: BOB_ATTEMPT,
    },
  };
  const memberGrant: AccessGrant = { ...humanGrant, subjectId: "user:bob" };
  const alicePasskey: BrowserPasskeyCredential = {
    itemId: "77777777-7777-4777-8777-77777777aaaa",
    rpId: "bank.example.test",
    credentialId: "YWxpY2UtYmFuaw",
    userHandle: "YQ",
    userName: "alice",
    userDisplayName: null,
    privateKey: "ZHVtbXktYWxpY2UtYmFuaw",
    signCount: 3,
  };

  const bobPasskey: BrowserPasskeyCredential = {
    ...alicePasskey,
    itemId: "77777777-7777-4777-8777-77777777bbbb",
    credentialId: "Ym9iLWJhbms",
    userName: "bob",
  };
  // As the browser spells the two credential ids.
  const ALICE_HELD = "YWxpY2UtYmFuaw==";
  const BOB_HELD = "Ym9iLWJhbms=";

  beforeEach(() => resetPasskeySessionCacheForTests());

  /** The real browserd manager behind a fake CDP peer, and a vault that, like
   *  the database, serves only the exact live attempt. */
  function browser() {
    const installed = new Map<string, Set<string>>();
    const listeners = new Map<string, (event: { params: Record<string, unknown> }) => void>();
    const cdp = {
      async send<T>(
        method: string,
        params: Readonly<Record<string, unknown>> = {},
        options: { sessionId?: string } = {},
      ): Promise<T> {
        const tab = options.sessionId ?? "";
        if (method === "WebAuthn.addVirtualAuthenticator") {
          installed.set(tab, new Set());
          return { authenticatorId: `authenticator-${tab}` } as T;
        }
        const credential = params["credential"] as { credentialId?: string } | undefined;
        if (method === "WebAuthn.addCredential") installed.get(tab)!.add(credential!.credentialId!);
        if (method === "WebAuthn.removeCredential") {
          installed.get(tab)!.delete(params["credentialId"] as string);
        }
        if (method === "Target.getTargetInfo") {
          return { targetInfo: { url: "https://rp.example.test/account" } } as T;
        }
        return {} as T;
      },
      on(
        method: string,
        listener: (event: { params: Record<string, unknown> }) => void,
        sessionId?: string,
      ) {
        listeners.set(`${sessionId}:${method}`, listener);
        return () => listeners.delete(`${sessionId}:${method}`);
      },
    };
    const manager = new BrowserPasskeyManager({
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
    });
    const live = new Set<string>();
    const saved: Array<{ attemptId: string; credentialId: string }> = [];
    const store: InteractionPasskeyStore = {
      async lease(principal) {
        if (!live.has(principal.attemptId)) throw new Error("not the current attempt");
        return principal.attemptId === ALICE_ATTEMPT ? [alicePasskey] : [];
      },
      async saveRegistered(principal, input) {
        if (!live.has(principal.attemptId)) throw new Error("not the current attempt");
        saved.push({
          attemptId: principal.attemptId,
          credentialId: input.credential.credentialId,
        });
        return { itemId: "88888888-8888-4888-8888-88888888aaaa" };
      },
      async updateSignCount() {},
      async release() {},
    };
    const sync = (grant: AccessGrant, refresh: boolean) =>
      syncBrowserPasskeys({
        port: { ...port({}), passkeys: store },
        grant,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        client: { passkeySync: async (request) => await manager.sync(request) },
        refresh,
      });
    const attach = (tab: string) =>
      manager.attachTarget(cdp, { targetId: `target-${tab}`, sessionId: tab });
    const register = async (tab: string, credentialId: string) => {
      listeners.get(`${tab}:WebAuthn.credentialAdded`)?.({
        params: {
          authenticatorId: `authenticator-${tab}`,
          credential: {
            credentialId,
            rpId: "rp.example.test",
            privateKey: "ZHVtbXktbmV3LWtleQ==",
            userHandle: "YQ==",
            signCount: 0,
          },
        },
      });
      await manager.sync({
        protocolVersion: 1,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        credentials: null,
        acknowledgeEventIds: [],
      });
    };
    const holding = (tab: string) => [...(installed.get(tab) ?? [])].sort();
    return { cdp, listeners, store, manager, live, saved, sync, attach, register, holding };
  }

  /** The same browser with a vault that says when a set is unchanged. */
  function taggedBrowser() {
    const { cdp, listeners, store, manager, holding } = browser();
    const controller = { manager, tags: true };
    const vault = {
      passkeys: new Map([
        [ALICE_ATTEMPT, [alicePasskey]],
        [BOB_ATTEMPT, [bobPasskey]],
      ]),
      revision: 1,
      /** What each lease was asked to compare with, and whether it loaded. */
      leases: [] as Array<{ held: string | null; loaded: boolean }>,
      counts: [] as number[],
      reachable: true,
    };
    const passkeys: InteractionPasskeyStore = {
      ...store,
      async updateSignCount(_principal, _itemId, signCount) {
        if (!vault.reachable) throw new Error("the vault did not answer");
        vault.counts.push(signCount);
        vault.revision += 1;
      },
      async leaseUnlessHeld(principal, _holder, _ttl, held) {
        const tag = `${principal.attemptId}.${vault.revision}`;
        const loaded = held !== tag;
        vault.leases.push({ held, loaded });
        return { credentials: loaded ? vault.passkeys.get(principal.attemptId)! : null, tag };
      },
    };
    const sent: Array<{ kind: "load" | "keep"; tag: string | undefined }> = [];
    const act = async (grant: AccessGrant, refresh = true) => {
      sent.length = 0;
      vault.leases.length = 0;
      await syncBrowserPasskeys({
        port: { ...port({}), passkeys },
        grant,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        client: {
          passkeySync: async (request) => {
            sent.push({
              kind: request.credentials === null ? "keep" : "load",
              tag: request.credentialsTag,
            });
            const { credentialsTag = null, ...response } = await controller.manager.sync(request);
            return controller.tags ? { ...response, credentialsTag } : response;
          },
        },
        refresh,
      });
      return sent.map(({ kind }) => kind);
    };
    const restart = async () => {
      controller.manager = new BrowserPasskeyManager({
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
      });
      await controller.manager.attachTarget(cdp, { targetId: "target-a", sessionId: "a" });
    };
    const signIn = (signCount: number) =>
      listeners.get("a:WebAuthn.credentialAsserted")?.({
        params: {
          authenticatorId: "authenticator-a",
          credential: {
            credentialId: ALICE_HELD,
            rpId: alicePasskey.rpId,
            signCount,
          },
        },
      });
    return { vault, controller, sent, act, restart, signIn, holding: () => holding("a") };
  }

  test("an unchanged set is checked at every action and sent to the browser once", async () => {
    const { vault, sent, act, restart, holding } = taggedBrowser();
    await restart();
    // The first answer says that the controller keeps tags; the next load has one.
    expect(await act(aliceGrant)).toEqual(["load"]);
    expect(sent[0]!.tag).toBeUndefined();
    expect(await act(aliceGrant)).toEqual(["load"]);
    expect(sent[0]!.tag).toBe(`${ALICE_ATTEMPT}.1`);
    for (let action = 0; action < 3; action += 1) {
      expect(await act(aliceGrant)).toEqual(["keep"]);
      expect(vault.leases).toEqual([{ held: `${ALICE_ATTEMPT}.1`, loaded: false }]);
      expect(await act(aliceGrant, false)).toEqual(["keep"]);
      expect(vault.leases).toEqual([]);
    }
    expect(holding()).toEqual([ALICE_HELD]);

    // Withdrawn: gone from the browser before the next action runs.
    vault.passkeys.set(ALICE_ATTEMPT, []);
    vault.revision += 1;
    expect(await act(aliceGrant)).toEqual(["load"]);
    expect(holding()).toEqual([]);
    expect(await act(aliceGrant)).toEqual(["keep"]);
  });

  test("attempts of two people taking turns each act with their own passkeys", async () => {
    const { vault, act, restart, holding } = taggedBrowser();
    await restart();
    for (let round = 0; round < 3; round += 1) {
      for (const [grant, own] of [
        [aliceGrant, ALICE_HELD],
        [bobGrant, BOB_HELD],
      ] as const) {
        const steps = await act(grant);
        // Unchanged in the vault, but the browser holds the other one's set.
        if (round > 1) expect(steps).toEqual(["keep", "load"]);
        expect(holding()).toEqual([own]);
        expect(await act(grant, false)).toEqual(["keep"]);
        expect(holding()).toEqual([own]);
      }
    }
    // An action for nobody empties the browser; Alice's next one fills it.
    await act(memberGrant);
    expect(holding()).toEqual([]);
    expect(await act(aliceGrant)).toEqual(["keep", "load"]);
    expect(vault.leases.map(({ loaded }) => loaded)).toEqual([false, true]);
    expect(holding()).toEqual([ALICE_HELD]);
  });

  test("a restarted controller, a used passkey or one that keeps no tags loads in full", async () => {
    const { vault, controller, sent, act, restart, signIn, holding } = taggedBrowser();
    await restart();
    await act(aliceGrant);
    await act(aliceGrant);
    expect(await act(aliceGrant)).toEqual(["keep"]);

    await restart();
    expect(holding()).toEqual([]);
    expect(await act(aliceGrant)).toEqual(["keep", "load"]);
    expect(holding()).toEqual([ALICE_HELD]);
    expect(await act(aliceGrant)).toEqual(["keep"]);

    // Used, while the vault cannot store the count: nothing changed there.
    vault.reachable = false;
    signIn(8);
    expect(await act(aliceGrant, false)).toEqual(["keep", "keep"]);
    expect(vault.revision).toBe(1);
    expect(await act(aliceGrant)).toEqual(["keep", "load", "keep"]);
    vault.reachable = true;
    await act(aliceGrant, false);
    expect(vault.counts).toEqual([8]);
    expect((await act(aliceGrant))[0]).toBe("load");
    expect(await act(aliceGrant)).toEqual(["keep"]);

    controller.tags = false;
    resetPasskeySessionCacheForTests();
    for (let action = 0; action < 3; action += 1) {
      expect(await act(aliceGrant)).toEqual(["load"]);
      expect(sent[0]!.tag).toBeUndefined();
    }
  });

  test("an action no attempt owns runs with nobody's passkeys loaded", async () => {
    const { live, sync, attach, holding } = browser();
    await attach("a");
    live.add(ALICE_ATTEMPT);
    await sync(aliceGrant, true);
    await sync(aliceGrant, false);
    expect(holding("a")).toEqual(["YWxpY2UtYmFuaw=="]);

    // Another member drives the same browser through the actions route.
    expect(await sync(memberGrant, true)).toBeNull();
    expect(holding("a")).toEqual([]);
    await attach("b");
    expect(holding("b")).toEqual([]);
    expect(await sync(memberGrant, false)).toBeNull();
    expect(holding("b")).toEqual([]);

    // Alice's attempt acting again loads her passkeys again.
    await sync(aliceGrant, true);
    expect(holding("a")).toEqual(["YWxpY2UtYmFuaw=="]);
    expect(holding("b")).toEqual(["YWxpY2UtYmFuaw=="]);
  });

  test("a registration is saved only for the attempt whose passkeys were loaded", async () => {
    const { manager, live, saved, sync, attach, register, holding } = browser();
    await attach("a");
    live.add(ALICE_ATTEMPT);
    await sync(aliceGrant, true);
    await register("a", "YWxpY2UtbmV3");
    // Alice's attempt saves its own registration.
    expect(await sync(aliceGrant, false)).toEqual({ saved: 1, asserted: 0 });
    expect(saved).toEqual([{ attemptId: ALICE_ATTEMPT, credentialId: "YWxpY2UtbmV3" }]);

    // A second one whose write-back fails once her attempt is over.
    await register("a", "bmV3LWNyZWQ=");
    live.delete(ALICE_ATTEMPT);
    expect(await sync(aliceGrant, false)).toEqual({ saved: 0, asserted: 0 });

    // Bob's attempt syncs next: the pending registration is dropped, not
    // saved into his vault, and Alice's passkeys leave the browser.
    live.add(BOB_ATTEMPT);
    expect(await sync(bobGrant, true)).toEqual({ saved: 0, asserted: 0 });
    expect(saved).toHaveLength(1);
    expect(holding("a")).toEqual([]);
    const pending = await manager.sync({
      protocolVersion: 1,
      browserSessionId: BROWSER,
      controllerGeneration: "controller-1",
      credentials: null,
      acknowledgeEventIds: [],
    });
    expect(pending.events).toEqual([]);
  });

  test("a controller that cannot say whose set made a registration never has it saved", async () => {
    const saves: string[] = [];
    const vault: InteractionPasskeyStore = {
      lease: async () => [],
      saveRegistered: async () => {
        saves.push("save");
        return { itemId: "88888888-8888-4888-8888-88888888bbbb" };
      },
      updateSignCount: async () => undefined,
      release: async () => undefined,
    };
    const acknowledged: string[] = [];
    const event: BrowserPasskeyEvent = {
      type: "registered",
      eventId: "99999999-9999-4999-8999-99999999aaaa",
      occurredAt: "2026-10-12T20:00:00.000Z",
      targetId: "target-1",
      origin: null,
      credential: {
        rpId: "rp.example.test",
        credentialId: "bmV3LWNyZWQ=",
        userHandle: null,
        userName: null,
        userDisplayName: null,
        privateKey: "ZHVtbXk=",
        signCount: 0,
      },
    };
    expect(
      await syncBrowserPasskeys({
        port: { ...port({}), passkeys: vault },
        grant: aliceGrant,
        browserSessionId: BROWSER,
        controllerGeneration: "controller-1",
        client: {
          async passkeySync(request) {
            acknowledged.push(...request.acknowledgeEventIds);
            return {
              browserSessionId: BROWSER,
              controllerGeneration: "controller-1",
              authenticators: 1,
              events: acknowledged.includes(event.eventId) ? [] : [event],
            };
          },
        },
        refresh: true,
      }),
    ).toEqual({ saved: 0, asserted: 0 });
    expect(saves).toEqual([]);
    expect(acknowledged).toEqual([event.eventId]);
  });
});
