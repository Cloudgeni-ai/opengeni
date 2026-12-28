import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";
import { createManagedAuth, findManagedAuthOAuthState } from "../src/auth/managed-auth";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
let shared: SharedTestDatabase | null;
let client: DbClient | null;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("signup-challenge");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1")
    throw new Error("PostgreSQL required");
  if (shared) client = createDb(shared.appUrl, { max: 8, rlsStrategy: "force" });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

test("email and OAuth creation require a single-use challenge, including direct API and forged state", async () => {
  if (!shared || !client) return;
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "signup-challenge-test-secret-at-least-32-bytes",
    signupChallengeEnabled: true,
    signupChallengeHostnames: "opengeni.test",
    signupChallengeSecretKey: "mock-secret",
    managedAuthGoogleClientId: "google-test",
    managedAuthGoogleClientSecret: "google-secret",
  });
  const transport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:captcha", retentionSeconds: 86400 },
    send: async () => ({ status: "sent" as const, providerMessageId: null }),
  };
  let signupsOpen = true;
  const auth = createManagedAuth(settings, client.db, transport, {
    newSignupsGate: { signupsOpen: async () => signupsOpen },
  })!;
  const app = createApp({
    settings,
    db: client.db,
    managedAuth: auth,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  const headers = { "content-type": "application/json", origin: "http://opengeni.test" };
  const id = crypto.randomUUID();
  const email = `${id}@example.test`;
  const originalFetch = globalThis.fetch;
  const consumed = new Set<string>();
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== "https://challenges.cloudflare.com/turnstile/v0/siteverify")
      return originalFetch(url, init);
    const token = JSON.parse(String(init?.body)).response;
    if (token === "provider-unavailable")
      return Response.json({ success: false, "error-codes": ["internal-error"] });
    const success = !consumed.has(token);
    consumed.add(token);
    return Response.json({
      success,
      action: "signup",
      hostname: "opengeni.test",
      challenge_ts: new Date().toISOString(),
    });
  }) as typeof fetch;
  const post = (path: string, body: unknown) =>
    app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  try {
    for (const [token, status, code, message] of [
      [undefined, 403, "SIGNUP_CHALLENGE_REQUIRED", "Complete the signup verification."],
      [
        "provider-unavailable",
        503,
        "SIGNUP_CHALLENGE_UNAVAILABLE",
        "Verification is unavailable. Please try again.",
      ],
    ] as const) {
      const refused = await post("/v1/auth/sign-up/email", {
        name: "Human",
        email,
        password: "long-password-123",
        signupChallengeToken: token,
      });
      await settleDeferredManagedAuthEmails();
      expect(refused.status).toBe(status);
      expect(await refused.json()).toMatchObject({
        error: {
          status,
          code: status === 503 ? "upstream_unavailable" : "forbidden",
          message,
          retryable: status === 503,
          details: { managedAuthCode: code },
        },
      });
    }
    expect(
      (
        await post("/v1/auth/sign-up/email", {
          name: "Human",
          email,
          password: "long-password-123",
          signupChallengeToken: "first",
        })
      ).status,
    ).toBe(200);
    // The account is created after the answer, with the request's challenge
    // proof (the user-create hook requires it too).
    await settleDeferredManagedAuthEmails();
    expect(
      await shared!.admin`select id from auth_users where email = ${email.toLowerCase()}`,
    ).toHaveLength(1);
    expect(
      (
        await post("/v1/auth/sign-up/email", {
          name: "Human",
          email: `replay-${email}`,
          password: "long-password-123",
          signupChallengeToken: "first",
        })
      ).status,
    ).toBe(403);
    await expect(
      auth.api.signUpEmail({
        body: { name: "Bypass", email: `bypass-${email}`, password: "long-password-123" },
        headers: new Headers(headers),
      }),
    ).rejects.toThrow();
    const google = (await auth.$context).socialProviders.find(
      (provider) => provider.id === "google",
    )!;
    google.validateAuthorizationCode = async () => ({ accessToken: "fake", tokenType: "Bearer" });
    const socialEmail = `social-${email}`;
    google.getUserInfo = async () => ({
      user: { name: "Human", email: socialEmail, emailVerified: true },
      data: { sub: id },
    });
    async function oauth(token?: string) {
      const start = await post("/v1/auth/sign-in/social", {
        provider: "google",
        disableRedirect: true,
        callbackURL: "http://opengeni.test/",
        signupChallengeToken: token,
        additionalData: {
          opengeniSignupChallenge: { provider: "google", expiresAt: Date.now() + 600000 },
        },
      });
      expect(start.status).toBe(200);
      const state = new URL(((await start.json()) as { url: string }).url).searchParams.get(
        "state",
      );
      return await app.request(`/v1/auth/callback/google?state=${state}&code=simulated`, {
        headers: {
          ...headers,
          cookie: start.headers
            .getSetCookie()
            .map((value) => value.split(";")[0])
            .join("; "),
        },
      });
    }
    const count = async () =>
      (
        await shared!.admin<
          { n: number }[]
        >`select count(*)::int n from auth_users where email = ${socialEmail}`
      )[0]!.n;
    const signedIn = (response: Response) => {
      expect(response.headers.get("location")).toBe("http://opengeni.test/");
      expect(
        response.headers.getSetCookie().some((value) => value.includes("session_token=")),
      ).toBe(true);
    };
    // A new person without a verified challenge is refused after the provider
    // login, whether no token, a spent token or an unavailable verifier.
    const refused = await oauth();
    expect(await count()).toBe(0);
    expect(new URL(refused.headers.get("location")!).searchParams.get("error")).toBe(
      "signup_challenge_required",
    );
    // While sign-ups are paused the client skips the challenge; the refusal
    // says sign-ups are paused rather than asking for verification again.
    signupsOpen = false;
    const paused = await oauth();
    expect(await count()).toBe(0);
    expect(new URL(paused.headers.get("location")!).searchParams.get("error")).toBe(
      "signup_disabled",
    );
    signupsOpen = true;
    for (const token of ["first", "provider-unavailable"]) {
      const failedToken = await oauth(token);
      expect(await count()).toBe(0);
      expect(new URL(failedToken.headers.get("location")!).searchParams.get("error")).toBe(
        "signup_challenge_required",
      );
    }
    // The Sign in tab now sends a token too: a new person is created by it.
    signedIn(await oauth("social"));
    expect(await count()).toBe(1);
    // An existing human signs in without a token, and with a fresh, spent or
    // unverifiable one: consuming it on a sign-in changes nothing.
    for (const token of [undefined, "existing-fresh", "existing-fresh", "provider-unavailable"]) {
      signedIn(await oauth(token));
      expect(await count()).toBe(1);
    }
    expect(consumed.has("existing-fresh")).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
}, 120_000);

test("passwordless negative probes cannot create an account or send email when challenge is disabled", async () => {
  if (!shared || !client) return;
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "signup-challenge-disabled-test-secret-32-bytes",
    signupChallengeEnabled: false,
  });
  let delivered = 0;
  const transport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:captcha-disabled", retentionSeconds: 86400 },
    send: async () => {
      delivered += 1;
      return { status: "sent" as const, providerMessageId: null };
    },
  };
  const auth = createManagedAuth(settings, client.db, transport)!;
  const app = createApp({
    settings,
    db: client.db,
    managedAuth: auth,
    managedEmailTransport: transport,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  const email = `turnstile-negative-${crypto.randomUUID()}@example.invalid`;
  for (const signupChallengeToken of [undefined, "invalid-negative-probe"]) {
    const response = await app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://opengeni.test" },
      body: JSON.stringify({ name: "Negative verification probe", email, signupChallengeToken }),
    });
    await settleDeferredManagedAuthEmails();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
  }
  const rows = await shared.admin<
    { n: number }[]
  >`select count(*)::int n from auth_users where email = ${email}`;
  expect(rows[0]!.n).toBe(0);
  expect(delivered).toBe(0);
}, 120_000);

test("broker OAuth persists the pass in server state and replays without consuming CAPTCHA twice", async () => {
  if (!shared || !client) return;
  const {
    MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER,
    MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
  } = await import("@opengeni/contracts/managed-auth-session-sets");
  const { MANAGED_AUTH_ACTOR_EPOCH_HEADER } =
    await import("@opengeni/core/managed-auth-session-sets");
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    managedAuthSessionSetMode: "broker",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "signup-challenge-broker-test-secret-32-bytes",
    signupChallengeEnabled: true,
    signupChallengeHostnames: "opengeni.test",
    signupChallengeSecretKey: "mock-secret",
    managedAuthGoogleClientId: "google-test",
    managedAuthGoogleClientSecret: "google-secret",
  });
  const auth = createManagedAuth(settings, client.db, { send: async () => undefined } as never)!;
  const app = createApp({
    settings,
    db: client.db,
    managedAuth: auth,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  const initialResponse = await app.request("/v1/auth/session-set");
  const initial = (await initialResponse.json()) as {
    generation: string;
    csrfToken: string;
    actorEpoch: string;
  };
  const authorityCookie = cookies(initialResponse);
  const headers = {
    origin: "http://opengeni.test",
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    [MANAGED_AUTH_SESSION_SET_API_CONTRACT_HEADER]: MANAGED_AUTH_SESSION_SET_API_CONTRACT_REVISION,
    "x-opengeni-session-csrf": initial.csrfToken,
    [MANAGED_AUTH_ACTOR_EPOCH_HEADER]: initial.actorEpoch,
    cookie: authorityCookie,
  };
  const begin = await app.request("/v1/auth/session-set/transactions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      operationId: crypto.randomUUID(),
      expectedGeneration: initial.generation,
      kind: "add",
    }),
  });
  expect(begin.status).toBe(200);
  const transaction = (await begin.json()) as { id: string };
  headers.cookie += `; ${cookies(begin)}`;
  const body = JSON.stringify({
    operationId: crypto.randomUUID(),
    expectedGeneration: initial.generation,
    transactionId: transaction.id,
    provider: "google",
    signupChallengeToken: "broker-token",
  });
  const originalFetch = globalThis.fetch;
  let verifications = 0;
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== "https://challenges.cloudflare.com/turnstile/v0/siteverify")
      return originalFetch(url, init);
    verifications++;
    return Response.json({
      success: verifications === 1,
      action: "signup",
      hostname: "opengeni.test",
      challenge_ts: new Date().toISOString(),
    });
  }) as typeof fetch;
  try {
    const start = await app.request("/v1/auth/session-set/transactions/social", {
      method: "POST",
      headers,
      body,
    });
    expect(start.status).toBe(200);
    const started = (await start.json()) as { url: string };
    const replay = await app.request("/v1/auth/session-set/transactions/social", {
      method: "POST",
      headers,
      body,
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(started);
    expect(verifications).toBe(1);
    const state = new URL(started.url).searchParams.get("state")!;
    const stored = await findManagedAuthOAuthState(auth, state);
    const data = JSON.parse(stored!.value);
    expect(data.opengeniSignupChallenge.provider).toBe("google");
    expect(stored!.value).not.toContain("broker-token");
    // A token that fails verification doesn't refuse the start (it may be a
    // sign-in); that login just carries no proof.
    const unverifiedStart = await app.request("/v1/auth/session-set/transactions/social", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...JSON.parse(body),
        operationId: crypto.randomUUID(),
        signupChallengeToken: "spent-token",
      }),
    });
    expect(unverifiedStart.status).toBe(200);
    expect(verifications).toBe(2);
    const unverifiedState = new URL(
      ((await unverifiedStart.json()) as { url: string }).url,
    ).searchParams.get("state")!;
    expect(
      JSON.parse((await findManagedAuthOAuthState(auth, unverifiedState))!.value)
        .opengeniSignupChallenge,
    ).toBeUndefined();
    const google = (await auth.$context).socialProviders.find(
      (provider) => provider.id === "google",
    )!;
    // That login can't create a new person.
    const refusedId = crypto.randomUUID();
    const refusedEmail = `${refusedId}@example.test`;
    google.validateAuthorizationCode = async () => ({ accessToken: "fake", tokenType: "Bearer" });
    google.getUserInfo = async () => ({
      user: { name: "Human", email: refusedEmail, emailVerified: true },
      data: { sub: refusedId },
    });
    await app.request(`/v1/auth/callback/google?state=${unverifiedState}&code=simulated`, {
      headers: { ...headers, cookie: `${headers.cookie}; ${cookies(unverifiedStart)}` },
    });
    expect(
      (
        await shared.admin<
          { n: number }[]
        >`select count(*)::int n from auth_users where email = ${refusedEmail}`
      )[0]!.n,
    ).toBe(0);
    const id = crypto.randomUUID();
    const email = `${id}@example.test`;
    google.validateAuthorizationCode = async () => ({ accessToken: "fake", tokenType: "Bearer" });
    google.getUserInfo = async () => ({
      user: { name: "Human", email, emailVerified: true },
      data: { sub: id },
    });
    await app.request(`/v1/auth/callback/google?state=${state}&code=simulated`, {
      headers: { ...headers, cookie: `${headers.cookie}; ${cookies(start)}` },
    });
    const rows = await shared.admin<
      { n: number }[]
    >`select count(*)::int n from auth_users where email = ${email}`;
    expect(rows[0]!.n).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
}, 120_000);

test("email sign-in requires the challenge when its setting is on, and not when it is off", async () => {
  if (!shared || !client) return;
  const enabled = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "signin-challenge-test-secret-at-least-32-bytes",
    signupChallengeEnabled: true,
    signInChallengeEnabled: true,
    signupChallengeHostnames: "opengeni.test",
    signupChallengeSecretKey: "mock-secret",
  });
  // Sign-up's challenge alone (the default) leaves sign-in as it was, and so
  // does the sign-in setting without sign-up's challenge.
  const signupOnly = { ...enabled, signInChallengeEnabled: false };
  const disabled = { ...enabled, signupChallengeEnabled: false };
  const transport = {
    sender: "auth@example.test",
    idempotency: { scope: "test:signin-captcha", retentionSeconds: 86400 },
    send: async () => ({ status: "sent" as const, providerMessageId: null }),
  };
  const appFor = (settings: typeof enabled) =>
    createApp({
      settings,
      db: client!.db,
      managedAuth: createManagedAuth(settings, client!.db, transport)!,
      managedEmailTransport: transport,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
    });
  const app = appFor(enabled);
  const headers = { "content-type": "application/json", origin: "http://opengeni.test" };
  const post = (target: ReturnType<typeof appFor>, path: string, body: unknown) =>
    target.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const email = `signin-${crypto.randomUUID()}@example.test`;
  const password = "long-password-123";
  const originalFetch = globalThis.fetch;
  const consumed = new Set<string>();
  let verifications = 0;
  globalThis.fetch = (async (url, init) => {
    if (String(url) !== "https://challenges.cloudflare.com/turnstile/v0/siteverify")
      return originalFetch(url, init);
    verifications++;
    const token = JSON.parse(String(init?.body)).response;
    if (token === "provider-unavailable")
      return Response.json({ success: false, "error-codes": ["internal-error"] });
    const success = token !== "invalid" && !consumed.has(token);
    consumed.add(token);
    return Response.json({
      success,
      action: "signup",
      hostname: "opengeni.test",
      challenge_ts: new Date().toISOString(),
    });
  }) as typeof fetch;
  try {
    expect(
      (
        await post(app, "/v1/auth/sign-up/email", {
          name: "Human",
          email,
          password,
          signupChallengeToken: "signup",
        })
      ).status,
    ).toBe(200);
    await settleDeferredManagedAuthEmails();
    await shared.admin`update auth_users set email_verified = true where email = ${email}`;
    // Missing, unsolvable, spent and unverifiable tokens are refused before
    // the password is checked, with sign-up's error shape and codes.
    for (const [token, status, code, message] of [
      [undefined, 403, "SIGNUP_CHALLENGE_REQUIRED", "Complete the verification to sign in."],
      ["", 403, "SIGNUP_CHALLENGE_REQUIRED", "Complete the verification to sign in."],
      [
        "invalid",
        403,
        "SIGNUP_CHALLENGE_FAILED",
        "Verification expired or failed. Please try again.",
      ],
      [
        "signup",
        403,
        "SIGNUP_CHALLENGE_FAILED",
        "Verification expired or failed. Please try again.",
      ],
      [
        "provider-unavailable",
        503,
        "SIGNUP_CHALLENGE_UNAVAILABLE",
        "Verification is unavailable. Please try again.",
      ],
    ] as const) {
      const refused = await post(app, "/v1/auth/sign-in/email", {
        email,
        password,
        signupChallengeToken: token,
      });
      expect(refused.status).toBe(status);
      expect(await refused.json()).toMatchObject({
        error: {
          status,
          code: status === 503 ? "upstream_unavailable" : "forbidden",
          message,
          retryable: status === 503,
          details: { managedAuthCode: code },
        },
      });
      expect(refused.headers.getSetCookie().some((v) => v.includes("session_token="))).toBe(false);
    }
    // A nonexistent email is refused the same way, so guessing reveals nothing.
    const unknown = await post(app, "/v1/auth/sign-in/email", {
      email: `missing-${email}`,
      password,
    });
    expect(unknown.status).toBe(403);
    // A solved challenge signs in; it is then spent.
    const signedIn = await post(app, "/v1/auth/sign-in/email", {
      email,
      password,
      rememberMe: true,
      signupChallengeToken: "signin",
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.getSetCookie().some((v) => v.includes("session_token="))).toBe(true);
    // A solved challenge does not make a wrong password succeed.
    expect(
      (
        await post(app, "/v1/auth/sign-in/email", {
          email,
          password: "wrong-password-123",
          signupChallengeToken: "wrong-password",
        })
      ).status,
    ).toBe(401);
    // With either setting off, sign-in needs no token and never calls Siteverify.
    for (const settings of [signupOnly, disabled]) {
      const before = verifications;
      const plain = await post(appFor(settings), "/v1/auth/sign-in/email", { email, password });
      expect(plain.status).toBe(200);
      expect(plain.headers.getSetCookie().some((v) => v.includes("session_token="))).toBe(true);
      expect(verifications).toBe(before);
    }
    // The client config tells the sign-in form whether to show the widget.
    const configOf = async (settings: typeof enabled) =>
      (
        (await (await appFor(settings).request("/v1/config/client")).json()) as {
          auth: { signInChallengeRequired?: boolean };
        }
      ).auth.signInChallengeRequired;
    expect(await configOf(enabled)).toBe(true);
    expect(await configOf(signupOnly)).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
}, 120_000);
