import { expect, test } from "bun:test";
import type { ManagedAuth } from "@opengeni/core";
import type { Database } from "@opengeni/db";
import { checkEntraSsoUser } from "./entra-sso-recheck";
import type { MicrosoftCredentials } from "./microsoft-sign-in";

const tenantId = "017dcee4-abab-4d45-9546-a26f65d15431";
const credentials: MicrosoftCredentials = {
  clientId: "client",
  auth: { kind: "secret", clientSecret: "secret" },
};
const user = { authUserId: "u1", accountId: "a1", tenantId, generation: 1 };

function fakeAuth(
  accounts: Array<{
    id: string;
    providerId: string;
    accountId: string;
    refreshToken?: string | null;
  }>,
) {
  const updates: Array<{ id: string; refreshToken: string }> = [];
  const auth = {
    $context: Promise.resolve({
      options: { account: { encryptOAuthTokens: false } },
      internalAdapter: {
        findAccounts: async () => accounts,
        updateAccount: async (id: string, data: { refreshToken: string }) => {
          updates.push({ id, ...data });
        },
      },
    }),
  } as unknown as ManagedAuth;
  return { auth, updates };
}

const linked = [
  { id: "acc", providerId: "microsoft", accountId: `${tenantId}:oid`, refreshToken: "r1" },
];

function respond(status: number, body: object) {
  const requests: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    requests.push(`${url} ${String(init?.body)}`);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

const db = {} as Database;

test("Microsoft accepting the refresh token keeps access and stores the rotated token", async () => {
  const { auth, updates } = fakeAuth(linked);
  const { fetchImpl, requests } = respond(200, { access_token: "a", refresh_token: "r2" });
  expect(await checkEntraSsoUser(db, auth, credentials, user, fetchImpl)).toBe("allowed");
  expect(requests[0]).toContain(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`);
  expect(requests[0]).toContain("refresh_token=r1");
  expect(updates).toEqual([{ id: "acc", refreshToken: "r2" }]);
});

test("only Microsoft refusing the person pauses them; Conditional Access counts as active; outages and odd errors retry", async () => {
  for (const body of [
    { error: "invalid_grant" },
    { error: "consent_required" },
    // Disabled in Entra, whatever the OAuth error says.
    { error: "interaction_required", error_codes: [50057] },
    // The tenant deleted or disabled the app.
    { error: "unauthorized_client", error_codes: [700016] },
    { error: "unauthorized_client", error_codes: [7000112] },
  ]) {
    const { fetchImpl } = respond(400, body);
    expect(await checkEntraSsoUser(db, fakeAuth(linked).auth, credentials, user, fetchImpl)).toBe(
      "refused",
    );
  }
  for (const [status, body] of [
    [400, { error: "interaction_required" }],
    [500, { error: "server_error" }],
    [503, {}],
    [200, {}],
  ] as const) {
    const { fetchImpl } = respond(status, body);
    expect(await checkEntraSsoUser(db, fakeAuth(linked).auth, credentials, user, fetchImpl)).toBe(
      "retry",
    );
  }
  // Opengeni's own credentials refused: not the person's fault.
  for (const body of [
    { error: "invalid_client", error_codes: [7000215] },
    { error: "invalid_client", error_codes: [7000222] },
    { error: "invalid_client" },
    { error: "unauthorized_client" },
  ]) {
    const { fetchImpl } = respond(401, body);
    expect(await checkEntraSsoUser(db, fakeAuth(linked).auth, credentials, user, fetchImpl)).toBe(
      "service_failure",
    );
  }
  // Conditional Access asking for the person: the account is active.
  for (const code of [50076, 53000, 53003]) {
    const { fetchImpl } = respond(400, { error: "interaction_required", error_codes: [code] });
    expect(await checkEntraSsoUser(db, fakeAuth(linked).auth, credentials, user, fetchImpl)).toBe(
      "allowed",
    );
  }
  const throwing = (async () => {
    throw new Error("network");
  }) as unknown as typeof fetch;
  expect(await checkEntraSsoUser(db, fakeAuth(linked).auth, credentials, user, throwing)).toBe(
    "retry",
  );
});

test("a person without the tenant's Microsoft account is no longer checked; one without a refresh token is refused", async () => {
  const other = [
    { id: "acc", providerId: "microsoft", accountId: "other-tenant:oid", refreshToken: "r" },
  ];
  const { fetchImpl } = respond(200, { access_token: "a" });
  expect(await checkEntraSsoUser(db, fakeAuth(other).auth, credentials, user, fetchImpl)).toBe(
    "not_linked",
  );
  expect(
    await checkEntraSsoUser(
      db,
      fakeAuth([{ ...linked[0]!, refreshToken: null }]).auth,
      credentials,
      user,
      fetchImpl,
    ),
  ).toBe("refused");
});
