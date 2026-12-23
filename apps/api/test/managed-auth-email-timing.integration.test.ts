import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type {
  ManagedEmailDeliveryResult,
  ManagedEmailMessage,
  ManagedEmailTransport,
} from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { BETTER_AUTH_RESET_USER_NOT_FOUND, createManagedAuth } from "../src/auth/managed-auth";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { MANAGED_AUTH_EMAIL_THROTTLES } from "../src/auth/managed-auth-rate-limits";
import { apiRequestBindingsForTransportPeer } from "../src/http/request-source";

// Signed-out password reset, verification resend and email sign-up must not
// reveal whether an account exists. Their answer used to wait for the
// account's token and the email provider, so its timing did: these tests hold
// the provider (an infinitely slow provider) and require the same answer,
// without waiting, for an unverified account, a verified one and an address
// without an account.

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let clientAddress = 10;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("managed-auth-email-timing");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("managed auth email timing tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

afterEach(async () => {
  openProvider();
  await settleDeferredManagedAuthEmails();
});

const SECRET = "managed-auth-email-timing-test-secret-32-bytes!";
const SENT: ManagedEmailDeliveryResult = { status: "sent", providerMessageId: null };

const attempts: ManagedEmailMessage[] = [];
let answer: ManagedEmailDeliveryResult | "throw" = SENT;
// While held, the provider does not answer until openProvider().
let held: Promise<void> | null = null;
let release: () => void = () => undefined;
function holdProvider(): void {
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
}
function openProvider(): void {
  held = null;
  release();
}
const transport: ManagedEmailTransport = {
  sender: "auth@example.test",
  idempotency: { scope: "test:email-timing", retentionSeconds: 86_400 },
  send: async (message) => {
    attempts.push(message);
    if (held) await held;
    if (answer === "throw") throw new Error("transport exploded");
    return answer;
  },
};

function requestHeaders(cookie?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    origin: "http://opengeni.test",
    "sec-fetch-site": "same-origin",
    ...(cookie ? { cookie } : {}),
  };
}

function fromNewClient() {
  clientAddress += 1;
  return fromClient(clientAddress);
}

function fromClient(n: number) {
  return apiRequestBindingsForTransportPeer(`198.51.${Math.floor(n / 250) % 250}.${n % 250}`);
}

let addressCounter = 0;
function freshAddress(label: string): string {
  addressCounter += 1;
  return `${label}-${addressCounter}-${Date.now()}@people.opengeni.ai`;
}

type Endpoint = "/v1/auth/request-password-reset" | "/v1/auth/send-verification-email";

function harness(options: { allowedHosts?: string } = {}) {
  const settings = testSettings({
    databaseUrl: shared!.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: SECRET,
    managedAuthRequireEmailVerification: true,
    managedAuthSessionSetMode: "legacy",
    ...(options.allowedHosts ? { betterAuthAllowedHosts: options.allowedHosts } : {}),
  });
  const auth = createManagedAuth(settings, client!.db, transport)!;
  const app = createApp({
    settings,
    db: client!.db,
    managedAuth: auth,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  const signUpRequest = (email: string, password = "a-long-unique-pass-1234") =>
    app.request(
      "/v1/auth/sign-up/email",
      {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({ name: "Person", email, password, callbackURL: "/welcome" }),
      },
      fromNewClient(),
    );
  const signUp = async (email: string) => {
    const response = await signUpRequest(email);
    expect(response.status).toBe(200);
  };
  /** An unverified account, a verified one and an address without one. */
  const accounts = async () => {
    const unverified = freshAddress("unverified");
    const verified = freshAddress("verified");
    await signUp(unverified);
    await signUp(verified);
    // Sign-up creates the account after its answer.
    await settleDeferredManagedAuthEmails();
    await shared!.admin`
      update auth_users set email_verified = true where lower(email) = lower(${verified})`;
    return { unverified, verified, missing: freshAddress("no-account") };
  };
  const post = async (
    endpoint: Endpoint | `http://${string}`,
    body: Record<string, unknown>,
    bindings = fromNewClient(),
  ) => {
    const response = await app.request(
      endpoint,
      { method: "POST", headers: requestHeaders(), body: JSON.stringify(body) },
      bindings,
    );
    return { response, body: await response.text() };
  };
  return { auth, accounts, post, signUpRequest };
}

const ESCAPE_MS = 10_000;

/**
 * The answer, or "waited for the provider" when it had not come ESCAPE_MS
 * after the held provider was called: the old code answered only once the
 * provider did. The deadline only unblocks a failing run; a passing one
 * answers without waiting for the provider at all.
 */
async function answeredWhileProviderHeld<T>(request: Promise<T>): Promise<T | "waited"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    request,
    new Promise<"waited">((resolve) => {
      timer = setTimeout(() => resolve("waited"), ESCAPE_MS);
    }),
  ]);
  clearTimeout(timer);
  return result;
}

const ENDPOINTS: Array<{
  endpoint: Endpoint;
  body: (email: string) => Record<string, unknown>;
  /** Which of the three addresses get an email. */
  sentTo: Array<"unverified" | "verified">;
}> = [
  {
    endpoint: "/v1/auth/request-password-reset",
    body: (email) => ({ email, redirectTo: "/reset-password" }),
    sentTo: ["unverified", "verified"],
  },
  {
    endpoint: "/v1/auth/send-verification-email",
    body: (email) => ({ email }),
    sentTo: ["unverified"],
  },
];

for (const { endpoint, body, sentTo } of ENDPOINTS) {
  describe(`signed-out ${endpoint}`, () => {
    test("answers alike without waiting for the account's email", async () => {
      if (!shared) return;
      const { accounts, post } = harness();
      const addresses = await accounts();
      answer = SENT;
      holdProvider();
      const before = attempts.length;
      const answers: Record<string, Awaited<ReturnType<typeof post>> | "waited"> = {};
      for (const kind of ["unverified", "verified", "missing"] as const) {
        answers[kind] = await answeredWhileProviderHeld(post(endpoint, body(addresses[kind])));
      }
      const missing = answers.missing;
      expect(missing).not.toBe("waited");
      if (missing === "waited") return;
      for (const kind of ["unverified", "verified"] as const) {
        const existing = answers[kind]!;
        expect({
          kind,
          answer: existing === "waited" ? "waited" : "answered",
        }).toEqual({
          kind,
          answer: "answered",
        });
        if (existing === "waited") continue;
        expect(existing.response.status).toBe(missing.response.status);
        expect(existing.body).toBe(missing.body);
        expect([...existing.response.headers.keys()].sort()).toEqual(
          [...missing.response.headers.keys()].sort(),
        );
        expect(existing.response.headers.get("content-type")).toBe(
          missing.response.headers.get("content-type"),
        );
        expect(existing.response.headers.getSetCookie()).toEqual(
          missing.response.headers.getSetCookie(),
        );
      }
      expect(missing.response.status).toBe(200);

      // The emails still go out, after the answers, and only to accounts.
      openProvider();
      await settleDeferredManagedAuthEmails();
      expect(
        attempts
          .slice(before)
          .map((message) => message.to)
          .sort(),
      ).toEqual(sentTo.map((kind) => addresses[kind]).sort());
    }, 60_000);

    test("a failing or throwing provider changes nothing in the answer", async () => {
      if (!shared) return;
      const { accounts, post } = harness();
      const addresses = await accounts();
      const missing = await post(endpoint, body(addresses.missing));
      for (const outcome of [
        { status: "failed", errorClass: "recipient_refused" },
        { status: "outcome_unknown", errorClass: "provider_ambiguous" },
        "throw",
      ] as const) {
        answer = outcome as ManagedEmailDeliveryResult | "throw";
        const before = attempts.length;
        const existing = await post(endpoint, body(addresses.unverified));
        await settleDeferredManagedAuthEmails();
        expect(attempts.slice(before).map((message) => message.to)).toEqual([addresses.unverified]);
        expect({
          outcome,
          status: existing.response.status,
          body: existing.body,
        }).toEqual({
          outcome,
          status: missing.response.status,
          body: missing.body,
        });
      }
      answer = SENT;
    }, 60_000);

    test("an invalid address is refused as before and sends nothing", async () => {
      if (!shared) return;
      const { accounts, post } = harness();
      const addresses = await accounts();
      const before = attempts.length;
      const invalid = await post(endpoint, {
        ...body(addresses.unverified),
        email: "not-an-email",
      });
      expect(invalid.response.status).toBe(400);
      // Better Auth skips its origin checks under test, so untrusted link
      // targets are checked end to end; any answer that is not a success
      // sends nothing (managed-auth-deferred-email.test.ts).
      await settleDeferredManagedAuthEmails();
      expect(attempts.length).toBe(before);
    }, 60_000);

    test("the per-email throttle counts each request once, account or not", async () => {
      if (!shared) return;
      const { accounts, post } = harness();
      const addresses = await accounts();
      const throttle =
        MANAGED_AUTH_EMAIL_THROTTLES[
          endpoint.slice("/v1/auth".length) as keyof typeof MANAGED_AUTH_EMAIL_THROTTLES
        ];
      for (const kind of ["unverified", "missing"] as const) {
        // One address per request, so only the shared per-email window counts.
        for (let attempt = 0; attempt < throttle.perEmailMax; attempt += 1) {
          const admitted = await post(endpoint, body(addresses[kind]));
          expect({ kind, attempt, status: admitted.response.status }).toEqual({
            kind,
            attempt,
            status: 200,
          });
          // Each background send finishes before the next request.
          await settleDeferredManagedAuthEmails();
        }
        const refused = await post(endpoint, body(addresses[kind]));
        expect({ kind, status: refused.response.status }).toEqual({
          kind,
          status: 429,
        });
      }
    }, 120_000);
  });
}

test("the stand-in lookup of a deferred reset logs no missing account", async () => {
  if (!shared) return;
  const { accounts, post } = harness();
  const addresses = await accounts();
  const warn = spyOn(console, "warn");
  try {
    warn.mockClear();
    await post("/v1/auth/request-password-reset", {
      email: addresses.unverified,
    });
    await settleDeferredManagedAuthEmails();
    // The log line redacts "User"; match what is left of Better Auth's text.
    const [prefix, suffix] = BETTER_AUTH_RESET_USER_NOT_FOUND.split("User");
    const logged = () =>
      warn.mock.calls.filter(
        (call) => String(call[0]).includes(prefix!) && String(call[0]).includes(suffix!),
      );
    expect(logged()).toHaveLength(0);
    // A reset for an address without an account still logs it, once.
    await post("/v1/auth/request-password-reset", { email: addresses.missing });
    await settleDeferredManagedAuthEmails();
    expect(logged()).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
}, 60_000);

test("a signed-out resend reaches Better Auth in the background only for an unverified account", async () => {
  if (!shared) return;
  const { auth, accounts, post } = harness();
  const addresses = await accounts();
  // Better Auth holds a signed-out resend to 500 ms whatever happens, which in
  // the background would only keep an in-flight place taken.
  const replayed = spyOn(auth.api, "sendVerificationEmail");
  try {
    for (const kind of ["verified", "missing", "unverified"] as const) {
      const answered = await post("/v1/auth/send-verification-email", {
        email: addresses[kind],
      });
      expect({ kind, status: answered.response.status }).toEqual({ kind, status: 200 });
    }
    await settleDeferredManagedAuthEmails();
    expect(
      replayed.mock.calls.map(([input]) => (input as { body: { email: string } }).body.email),
    ).toEqual([addresses.unverified]);
  } finally {
    replayed.mockRestore();
  }
}, 60_000);

test("links in the background emails keep the request's host, scheme and callback", async () => {
  if (!shared) return;
  // An allowed host over plain HTTP with no proxy headers: Better Auth takes
  // the link's host and scheme from the request, which the replay no longer has.
  const { accounts, post } = harness({ allowedHosts: "console.lan:8080" });
  const addresses = await accounts();
  const before = attempts.length;
  const origin = "http://console.lan:8080";
  for (const [endpoint, body] of [
    ["/v1/auth/request-password-reset", { email: addresses.verified, redirectTo: "/after-reset" }],
    [
      "/v1/auth/send-verification-email",
      { email: addresses.unverified, callbackURL: "/after-verify" },
    ],
    // A repeated sign-up builds its link from the request's headers (here no
    // Host header, so the public base URL, as before); a new one from Better
    // Auth's base URL for the request.
    [
      "/v1/auth/sign-up/email",
      {
        name: "Person",
        email: addresses.unverified,
        password: "a-new-long-unique-pass-5678",
        callbackURL: "/after-repeat",
      },
    ],
    [
      "/v1/auth/sign-up/email",
      {
        name: "Person",
        email: addresses.missing,
        password: "a-new-long-unique-pass-5678",
        callbackURL: "/after-sign-up",
      },
    ],
  ] as const) {
    expect((await post(`${origin}${endpoint}`, body)).response.status).toBe(200);
    await settleDeferredManagedAuthEmails();
  }
  const links = attempts.slice(before).map((message) => {
    const link = new URL(message.text.match(/https?:\/\/\S+/u)![0]);
    return {
      kind: message.kind,
      to: message.to,
      origin: link.origin,
      path: link.pathname.replace(/[^/]+$/u, "<token>"),
      callbackURL: link.searchParams.get("callbackURL"),
    };
  });
  expect(links).toEqual([
    {
      kind: "password_reset",
      to: addresses.verified,
      origin,
      path: "/v1/auth/reset-password/<token>",
      callbackURL: "/after-reset",
    },
    {
      kind: "email_verification",
      to: addresses.unverified,
      origin,
      path: "/v1/auth/<token>",
      callbackURL: "/after-verify",
    },
    {
      kind: "email_verification",
      to: addresses.unverified,
      origin: "http://opengeni.test",
      path: "/v1/auth/<token>",
      callbackURL: "/after-repeat",
    },
    {
      kind: "email_verification",
      to: addresses.missing,
      origin,
      path: "/v1/auth/<token>",
      callbackURL: "/after-sign-up",
    },
  ]);
}, 60_000);

describe("email sign-up", () => {
  const PASSWORD = "another-long-unique-pass-5678";

  /** The answer's body with what differs per request (id, times) set aside. */
  function normalized(body: string) {
    const parsed = JSON.parse(body) as {
      token: unknown;
      user: Record<string, unknown>;
    };
    const { id, createdAt, updatedAt, ...user } = parsed.user;
    expect(String(id)).toMatch(/^[0-9a-f-]{36}$/u);
    expect(Number.isNaN(Date.parse(String(createdAt)))).toBe(false);
    expect(Number.isNaN(Date.parse(String(updatedAt)))).toBe(false);
    return { token: parsed.token, keys: Object.keys(parsed.user), user };
  }

  test("answers alike without creating the account or waiting for its email", async () => {
    if (!shared) return;
    const { accounts, signUpRequest } = harness();
    const addresses = await accounts();
    answer = SENT;
    holdProvider();
    const before = attempts.length;
    const answers: Record<string, { response: Response; body: string } | "waited"> = {};
    for (const kind of ["unverified", "verified", "missing"] as const) {
      answers[kind] = await answeredWhileProviderHeld(
        signUpRequest(addresses[kind], PASSWORD).then(async (response) => ({
          response,
          body: await response.text(),
        })),
      );
    }
    expect(
      Object.fromEntries(
        Object.entries(answers).map(([kind, value]) => [
          kind,
          value === "waited" ? "waited" : "answered",
        ]),
      ),
    ).toEqual({ unverified: "answered", verified: "answered", missing: "answered" });
    const missing = answers.missing as { response: Response; body: string };
    expect(missing.response.status).toBe(200);
    for (const kind of ["unverified", "verified", "missing"] as const) {
      const answered = answers[kind] as { response: Response; body: string };
      const { user, ...rest } = normalized(answered.body);
      // Every answer names the address it was for, as before.
      expect(user.email).toBe(addresses[kind].toLowerCase());
      expect({ kind, ...rest, user: { ...user, email: "<address>" } }).toEqual({
        kind,
        ...normalized(missing.body),
        user: { ...normalized(missing.body).user, email: "<address>" },
      });
      expect(answered.response.status).toBe(missing.response.status);
      expect([...answered.response.headers.keys()].sort()).toEqual(
        [...missing.response.headers.keys()].sort(),
      );
      expect(answered.response.headers.getSetCookie()).toEqual(
        missing.response.headers.getSetCookie(),
      );
    }

    // The account and the emails follow the answer: a new account with its
    // link, a new link for the unverified one, nothing for the verified one.
    openProvider();
    await settleDeferredManagedAuthEmails();
    expect(
      attempts
        .slice(before)
        .map((message) => message.to)
        .sort(),
    ).toEqual([addresses.unverified, addresses.missing].sort());
    const created = await shared.admin<{ email: string }[]>`
      select email from auth_users where lower(email) = lower(${addresses.missing})`;
    expect(created).toHaveLength(1);
    // The stand-in never becomes an account.
    const standIns = await shared.admin<{ count: string }[]>`
      select count(*)::text as count from auth_users where email like '%@account-lookup.invalid'`;
    expect(standIns[0]!.count).toBe("0");
  }, 60_000);

  test("an invalid address or password is refused in the request as before", async () => {
    if (!shared) return;
    const { signUpRequest } = harness();
    const before = attempts.length;
    const invalidAddress = await signUpRequest("not-an-email", PASSWORD);
    expect(invalidAddress.status).toBe(400);
    expect(((await invalidAddress.json()) as { code?: string }).code).toBe("VALIDATION_ERROR");
    const shortPassword = await signUpRequest(freshAddress("short"), "short");
    expect(shortPassword.status).toBe(400);
    expect(((await shortPassword.json()) as { code?: string }).code).toBe("PASSWORD_TOO_SHORT");
    // A reserved `.invalid` address reaches no one and is refused as before.
    const reserved = await signUpRequest(
      `reserved-${crypto.randomUUID()}@people.invalid`,
      PASSWORD,
    );
    expect(reserved.status).toBe(400);
    expect(((await reserved.json()) as { code?: string }).code).toBe("FAILED_TO_CREATE_USER");
    await settleDeferredManagedAuthEmails();
    expect(attempts.length).toBe(before);
  }, 60_000);

  test("the per-email throttle counts each sign-up once, account or not", async () => {
    if (!shared) return;
    const { accounts, signUpRequest } = harness();
    const addresses = await accounts();
    const throttle = MANAGED_AUTH_EMAIL_THROTTLES["/sign-up/email"];
    for (const kind of ["unverified", "missing"] as const) {
      // Each request comes from a new client address, so only the shared
      // per-email window counts; the unverified account's own sign-up is one.
      const earlier = kind === "unverified" ? 1 : 0;
      for (let attempt = earlier; attempt < throttle.perEmailMax; attempt += 1) {
        const admitted = await signUpRequest(addresses[kind], PASSWORD);
        expect({ kind, attempt, status: admitted.status }).toEqual({ kind, attempt, status: 200 });
        await settleDeferredManagedAuthEmails();
      }
      const refused = await signUpRequest(addresses[kind], PASSWORD);
      expect({ kind, status: refused.status }).toEqual({ kind, status: 429 });
    }
  }, 180_000);

  test("two sign-ups for one new address at once each send their own link", async () => {
    if (!shared) return;
    const { signUpRequest } = harness();
    answer = SENT;
    const address = freshAddress("together");
    const before = attempts.length;
    // Both replays may miss the lookup and race to create the account; the
    // one that loses goes again as a repeated sign-up.
    const answers = await Promise.all([
      signUpRequest(address, "first-long-unique-pass-1"),
      signUpRequest(address, "second-long-unique-pass-2"),
    ]);
    expect(answers.map((response) => response.status)).toEqual([200, 200]);
    await settleDeferredManagedAuthEmails();
    expect(attempts.slice(before).map((message) => message.to.toLowerCase())).toEqual([
      address.toLowerCase(),
      address.toLowerCase(),
    ]);
    const created = await shared.admin<{ email: string }[]>`
      select email from auth_users where lower(email) = lower(${address})`;
    expect(created).toHaveLength(1);
  }, 60_000);
});
