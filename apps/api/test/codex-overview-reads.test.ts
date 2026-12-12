import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { signDelegatedAccessToken, type Permission } from "@opengeni/contracts";
import { stampDelegatedHumanAuthorization } from "@opengeni/core";
import * as opengeniDb from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

// Codex overviews: a stored read never touches the provider, accounts never
// wait for each other, and one caller's concurrent reads of an account join.

const DELEGATION_SECRET = "codex-overview-reads-delegation-secret";
const WS = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNT = "00000000-0000-4000-8000-0000000000c3";
const PROVIDER_DELAY_MS = 150;

const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: DELEGATION_SECRET,
  environmentsEncryptionKey: Buffer.alloc(32, 17).toString("base64"),
  codexSubscriptionEnabled: true,
  codexConnectedAppsEnabled: true,
});

const poisonDb = new Proxy(
  {},
  {
    get() {
      throw new Error("db must not be touched on these route paths");
    },
  },
);

function app() {
  return createApp({
    settings,
    db: poisonDb as never,
    bus: { publish: async () => undefined } as never,
    workflowClient: {} as never,
    managedAuth: null,
    githubStateSecret: "codex-overview-reads-state-secret",
  } as never);
}

async function bearer(permissions: Permission[]): Promise<string> {
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: ACCOUNT,
    workspaceId: WS,
    subjectId: "tester",
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return `Bearer ${token}`;
}

/** An agent acting as the organization administrator. */
function organizationAdminRequest(path: string): Request {
  const request = new Request(`http://opengeni.test${path}`);
  stampDelegatedHumanAuthorization(request, {
    organizationId: ACCOUNT,
    subjectId: "user:org-admin",
    permissions: ["account:read", "account:admin"] as never,
    workspaceScope: { kind: "all" },
  });
  return request;
}

function connection(index: number): opengeniDb.CodexAccountStatus {
  return {
    id: `11111111-0000-4000-8000-${String(index).padStart(12, "0")}`,
    source: "organization",
    chatgptAccountId: `chatgpt-${index}`,
    label: `Account ${index}`,
    accountEmail: `account-${index}@example.test`,
    planType: "pro",
    planCheckedAt: null,
    planPreviousType: null,
    planChangedAt: null,
    planEntitlementExclusion: null,
    status: "active",
    allocatorEnabled: true,
    allocatorVersion: 1,
    allocatorUpdatedBySubjectId: null,
    allocatorUpdatedAt: null,
    resetCreditAvailableCount: index % 2 === 0 ? 2 : null,
    resetCreditsCheckedAt: index % 2 === 0 ? new Date(Date.now() - 60_000) : null,
    connectedBySubjectId: null,
    isActive: index === 1,
    expiresAt: null,
    lastRefreshAt: null,
    lastError: null,
    primaryUsedPercent: 10 + index,
    primaryResetAt: new Date(Date.now() + 3_600_000),
    secondaryUsedPercent: 40 + index,
    secondaryResetAt: new Date(Date.now() + 86_400_000),
    usageCheckedAt: new Date(Date.now() - 120_000),
    exhaustedUntil: null,
    exhaustedKind: null,
  };
}

const accounts = [1, 2, 3, 4, 5, 6].map(connection);

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

function mock<K extends keyof typeof opengeniDb>(name: K, impl: (...args: never[]) => unknown) {
  const spy = spyOn(opengeniDb, name as never).mockImplementation(impl as never);
  restores.push(() => (spy as { mockRestore(): void }).mockRestore());
  return spy as unknown as { mock: { calls: unknown[][] } };
}

/** Counts provider reads, and the most that ever ran at the same time. */
function providerMeter() {
  let running = 0;
  const meter = { calls: 0, peak: 0 };
  const slow = async <T>(value: () => T): Promise<T> => {
    meter.calls += 1;
    running += 1;
    meter.peak = Math.max(meter.peak, running);
    try {
      await Bun.sleep(PROVIDER_DELAY_MS);
      return value();
    } finally {
      running -= 1;
    }
  };
  return { meter, slow };
}

const liveUsage = () => ({
  status: "ok" as const,
  planType: "pro",
  fiveHour: null,
  weekly: null,
  limitReached: false,
  fetchedAt: new Date().toISOString(),
  rateLimitResetCredits: null,
});

function workspaceRoutes(slow: ReturnType<typeof providerMeter>["slow"]) {
  mock("buildCodexTokenResolver", async () => {
    throw new Error("legacy Codex token resolver must not run");
  });
  mock("deliverSubscriptionCoreCodexWake", async () => undefined);
  mock("getSubscriptionCoreCodexWorkspaceProjection", async () => ({
    accounts,
    rotation: { activeCredentialId: accounts[0]!.id, rotationEnabled: false },
  }));
  mock("fetchSubscriptionCoreCodexUsage", () =>
    slow(() => ({ usage: liveUsage(), recovered: false })),
  );
  mock("buildSubscriptionCoreCodexConnectionTokenResolver", () => ({
    getToken: () =>
      slow(() => {
        throw new Error("reset details unavailable in this fixture");
      }),
    refresh: async () => {
      throw new Error("reset details unavailable in this fixture");
    },
  }));
}

function organizationRoutes(slow: ReturnType<typeof providerMeter>["slow"]) {
  mock("buildCodexTokenResolver", async () => {
    throw new Error("legacy Codex token resolver must not run");
  });
  mock("assertOrganizationCodexAdministrator", async () => undefined);
  mock("findOrganizationCodexConnectionForAdministrator", async (_db: never, _s: never, input) => ({
    credentialId: (input as { credentialId: string }).credentialId,
    status: "active",
  }));
  mock("getSubscriptionCoreOrganizationCodexProjection", async () => ({
    accounts,
    rotation: { activeCredentialId: accounts[0]!.id, rotationEnabled: false },
  }));
  mock("resolveOrganizationCodexRedemptionWorkspace", async () => null);
  mock("fetchOrganizationCodexUsageForAccount", () => slow(liveUsage));
  mock("buildOrganizationCodexAdministratorTokenResolver", () => ({
    getToken: () =>
      slow(() => {
        throw new Error("reset details unavailable in this fixture");
      }),
  }));
}

type Overview = {
  usage: { source: string; stale: boolean; error: string | null; value: any };
  resetCredits: { source: string; detailState: string; availableCount: number | null };
};

describe("a stored Codex overview", () => {
  test("answers every account from its saved reading with no provider read", async () => {
    const { meter, slow } = providerMeter();
    workspaceRoutes(slow);
    const response = await app().request(`/v1/workspaces/${WS}/codex/overview?source=stored`, {
      headers: { authorization: await bearer(["workspace:read"]) },
    });
    expect(response.status).toBe(200);
    expect(meter.calls).toBe(0);
    const body = (await response.json()) as { accounts: Record<string, Overview> };
    expect(Object.keys(body.accounts).sort()).toEqual(accounts.map((row) => row.id).sort());
    expect(body.accounts[accounts[0]!.id]).toMatchObject({
      usage: {
        source: "cache",
        stale: false,
        error: null,
        value: { fiveHour: { percent: 11 }, weekly: { percent: 41 } },
      },
      resetCredits: { source: "none", detailState: "unknown", availableCount: null },
    });
    expect(body.accounts[accounts[1]!.id]!.resetCredits).toMatchObject({
      source: "cache",
      detailState: "count_only",
      availableCount: 2,
    });
  });

  test("answers one organization account with no provider read", async () => {
    const { meter, slow } = providerMeter();
    organizationRoutes(slow);
    const response = await app().fetch(
      organizationAdminRequest(
        `/v1/organizations/${ACCOUNT}/codex/accounts/${accounts[2]!.id}/overview?source=stored`,
      ),
    );
    expect(response.status).toBe(200);
    expect(meter.calls).toBe(0);
    const body = (await response.json()) as Overview;
    expect(body.usage).toMatchObject({ source: "cache", value: { fiveHour: { percent: 13 } } });
  });

  test("refuses an unknown source", async () => {
    const response = await app().request(`/v1/workspaces/${WS}/codex/overview?source=cached`, {
      headers: { authorization: await bearer(["workspace:read"]) },
    });
    expect(response.status).toBe(400);
  });
});

describe("live Codex overviews", () => {
  test("a workspace overview reads every account at once", async () => {
    const { meter, slow } = providerMeter();
    workspaceRoutes(slow);
    const api = app();
    const headers = { authorization: await bearer(["workspace:read"]) };
    // Warm the app once (stored: no provider read), then time the live read.
    expect(
      (await api.request(`/v1/workspaces/${WS}/codex/overview?source=stored`, { headers })).status,
    ).toBe(200);
    const began = performance.now();
    const response = await api.request(`/v1/workspaces/${WS}/codex/overview`, { headers });
    expect(response.status).toBe(200);
    const elapsed = performance.now() - began;
    // Usage and reset detail of all six accounts, side by side.
    expect(meter.calls).toBe(12);
    expect(meter.peak).toBe(12);
    expect(elapsed).toBeLessThan(PROVIDER_DELAY_MS * 3);
    const body = (await response.json()) as { accounts: Record<string, Overview> };
    expect(body.accounts[accounts[0]!.id]!.usage.source).toBe("provider");
  });

  test("one organization's account overviews never wait for each other", async () => {
    const { meter, slow } = providerMeter();
    organizationRoutes(slow);
    const api = app();
    const stored = `/v1/organizations/${ACCOUNT}/codex/accounts/${accounts[0]!.id}/overview?source=stored`;
    expect((await api.fetch(organizationAdminRequest(stored))).status).toBe(200);
    const began = performance.now();
    const responses = await Promise.all(
      accounts.map((row) =>
        api.fetch(
          organizationAdminRequest(
            `/v1/organizations/${ACCOUNT}/codex/accounts/${row.id}/overview`,
          ),
        ),
      ),
    );
    const elapsed = performance.now() - began;
    expect(responses.map((response) => response.status)).toEqual(accounts.map(() => 200));
    expect(meter.calls).toBe(12);
    expect(meter.peak).toBe(12);
    expect(elapsed).toBeLessThan(PROVIDER_DELAY_MS * 3);
  });

  test("one caller's concurrent reads of an account share one provider read", async () => {
    const { meter, slow } = providerMeter();
    organizationRoutes(slow);
    const path = `/v1/organizations/${ACCOUNT}/codex/accounts/${accounts[0]!.id}/overview`;
    const api = app();
    const responses = await Promise.all(
      [1, 2, 3].map(() => api.fetch(organizationAdminRequest(path))),
    );
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    // One usage read and one reset-detail read for all three requests.
    expect(meter.calls).toBe(2);
    // Nothing is kept once it settles: the next request reads again.
    expect((await api.fetch(organizationAdminRequest(path))).status).toBe(200);
    expect(meter.calls).toBe(4);
  });
});
