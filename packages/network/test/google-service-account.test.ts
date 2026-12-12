import { beforeEach, describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import {
  GOOGLE_CLOUD_PLATFORM_SCOPE,
  GOOGLE_OAUTH_TOKEN_URL,
  GoogleServiceAccountTokenError,
  createGoogleServiceAccountAccessTokenSource,
  googleAccessTokenBearerFetch,
  resetSharedGoogleServiceAccountAccessTokenSources,
  sharedGoogleServiceAccountAccessTokenSource,
} from "../src/google-service-account";

// Generated for this run; no real key material lives in the repository.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const ACCOUNT = {
  clientEmail: "opengeni-test@example-project.iam.gserviceaccount.com",
  privateKey,
  privateKeyId: "test-key-id",
};

type Call = { url: string; body: URLSearchParams; redirect: RequestInit["redirect"] };

function tokenEndpoint(
  responses: Array<() => Response | Promise<Response>>,
  calls: Call[] = [],
): (input: string, init: RequestInit) => Promise<Response> {
  return async (input, init) => {
    calls.push({
      url: input,
      body: new URLSearchParams(String(init.body)),
      redirect: init.redirect,
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected token request");
    return await next();
  };
}

const issued =
  (token: string, expiresIn = 3_600) =>
  () =>
    Response.json({ token_type: "Bearer", access_token: token, expires_in: expiresIn });

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

describe("Google service account access tokens", () => {
  beforeEach(() => resetSharedGoogleServiceAccountAccessTokenSources());

  test("the key signs an assertion that Google's token endpoint exchanges for a token", async () => {
    const calls: Call[] = [];
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([issued("token-1")], calls),
      now: () => 1_700_000_000_000,
    });
    expect(await source()).toBe("token-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(GOOGLE_OAUTH_TOKEN_URL);
    expect(calls[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0]!.redirect).toBe("error");
    expect(calls[0]!.body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = calls[0]!.body.get("assertion")!.split(".") as [
      string,
      string,
      string,
    ];
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT", kid: "test-key-id" });
    expect(decode(claims)).toEqual({
      iss: ACCOUNT.clientEmail,
      scope: GOOGLE_CLOUD_PLATFORM_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
    expect(GOOGLE_CLOUD_PLATFORM_SCOPE).toBe("https://www.googleapis.com/auth/cloud-platform");
    expect(
      createVerify("RSA-SHA256")
        .update(`${header}.${claims}`)
        .verify(publicKey, Buffer.from(signature, "base64url")),
    ).toBe(true);
    // The private key itself is never part of the request.
    expect(calls[0]!.body.toString()).not.toContain("PRIVATE KEY");
  });

  test("a token is reused until five minutes before it expires, then renewed", async () => {
    const calls: Call[] = [];
    let clock = 0;
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([issued("token-1"), issued("token-2")], calls),
      now: () => clock,
    });
    expect(await source()).toBe("token-1");
    clock = 54 * 60_000;
    expect(await source()).toBe("token-1");
    expect(calls).toHaveLength(1);
    clock = 55 * 60_000;
    expect(await source()).toBe("token-2");
    expect(calls).toHaveLength(2);
  });

  test("concurrent callers share one token request", async () => {
    const calls: Call[] = [];
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([issued("token-1")], calls),
    });
    expect(await Promise.all([source(), source(), source()])).toEqual([
      "token-1",
      "token-1",
      "token-1",
    ]);
    expect(calls).toHaveLength(1);
  });

  test("a failed renewal keeps a still-valid token and backs off before trying again", async () => {
    const calls: Call[] = [];
    let clock = 0;
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint(
        [issued("token-1"), () => new Response("unavailable", { status: 503 }), issued("token-2")],
        calls,
      ),
      now: () => clock,
    });
    expect(await source()).toBe("token-1");
    clock = 56 * 60_000;
    expect(await source()).toBe("token-1");
    expect(calls).toHaveLength(2);
    // Inside the backoff the cached token is returned without another request.
    clock += 10_000;
    expect(await source()).toBe("token-1");
    expect(calls).toHaveLength(2);
    clock += 30_000;
    expect(await source()).toBe("token-2");
    expect(calls).toHaveLength(3);
  });

  test("a refused token is discarded so the next call signs in again", async () => {
    const calls: Call[] = [];
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([issued("token-1"), issued("token-2")], calls),
    });
    expect(await source()).toBe("token-1");
    // A stale token's refusal cannot evict the current one.
    source.discard("some-older-token");
    expect(await source()).toBe("token-1");
    source.discard("token-1");
    expect(await source()).toBe("token-2");
    expect(calls).toHaveLength(2);
  });

  test("a key Google refuses is a permanent error that names only Google's code", async () => {
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([
        () =>
          Response.json(
            {
              error: "invalid_grant",
              error_description: "Invalid JWT Signature. secret-detail-must-not-leak",
            },
            { status: 400 },
          ),
      ]),
    });
    const error = await source().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GoogleServiceAccountTokenError);
    expect(error).toMatchObject({ reason: "rejected", retryable: false, code: "invalid_grant" });
    expect((error as Error).message).toBe("Google refused a token (invalid_grant)");
    expect((error as Error).message).not.toContain("secret-detail");
  });

  test("an outage, a rate limit and a network failure are retryable", async () => {
    for (const respond of [
      () => new Response("down", { status: 503 }),
      () => Response.json({ error: "rate_limit_exceeded" }, { status: 429 }),
      () => Response.json({ token_type: "Bearer" }),
    ]) {
      const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
        fetch: tokenEndpoint([respond]),
      });
      expect(await source().catch((caught: unknown) => caught)).toMatchObject({
        reason: "unavailable",
        retryable: true,
      });
    }
    const offline = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await offline().catch((caught: unknown) => caught)).toMatchObject({
      reason: "network",
      retryable: true,
    });
  });

  test("a private key that cannot be read fails before any request", async () => {
    const calls: Call[] = [];
    const source = createGoogleServiceAccountAccessTokenSource(
      {
        ...ACCOUNT,
        privateKey: "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----",
      },
      { fetch: tokenEndpoint([issued("token-1")], calls) },
    );
    expect(await source().catch((caught: unknown) => caught)).toMatchObject({
      reason: "invalid_key",
      retryable: false,
    });
    expect(calls).toHaveLength(0);
  });

  test("the shared source is one per exact key", () => {
    const first = sharedGoogleServiceAccountAccessTokenSource(ACCOUNT);
    expect(sharedGoogleServiceAccountAccessTokenSource({ ...ACCOUNT })).toBe(first);
    const other = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    expect(
      sharedGoogleServiceAccountAccessTokenSource({ ...ACCOUNT, privateKey: other.privateKey }),
    ).not.toBe(first);
    expect(
      sharedGoogleServiceAccountAccessTokenSource({
        ...ACCOUNT,
        clientEmail: "other@example-project.iam.gserviceaccount.com",
      }),
    ).not.toBe(first);
  });
});

describe("requests signed with a Google access token", () => {
  test("every request carries the current token and never the caller's own credential", async () => {
    const seen: Array<string | null> = [];
    const source = createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
      fetch: tokenEndpoint([issued("token-1"), issued("token-2")]),
    });
    let status = 200;
    const signed = googleAccessTokenBearerFetch(
      (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push(headers.get("authorization"));
        expect(headers.get("x-goog-api-key")).toBeNull();
        expect(headers.get("content-type")).toBe("application/json");
        return new Response("{}", { status });
      }) as typeof fetch,
      source,
    );
    const init = {
      method: "POST",
      headers: {
        authorization: "Bearer the-sdk-placeholder",
        "x-goog-api-key": "must-not-be-sent",
        "content-type": "application/json",
      },
      body: "{}",
    };
    await signed("https://aiplatform.googleapis.com/v1/x", init);
    // A token Google refuses is dropped; the refusal itself is returned as is.
    status = 401;
    expect((await signed("https://aiplatform.googleapis.com/v1/x", init)).status).toBe(401);
    status = 200;
    await signed("https://aiplatform.googleapis.com/v1/x", init);
    expect(seen).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
  });

  test("a refused key answers with the caller's response; a transient failure throws", async () => {
    let requests = 0;
    const inner = (async () => {
      requests++;
      return new Response("{}");
    }) as typeof fetch;
    const refusedKey = googleAccessTokenBearerFetch(
      inner,
      createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
        fetch: tokenEndpoint([() => Response.json({ error: "invalid_grant" }, { status: 400 })]),
      }),
      () => new Response("refused", { status: 401 }),
    );
    const response = await refusedKey("https://aiplatform.googleapis.com/v1/x");
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("refused");

    const outage = googleAccessTokenBearerFetch(
      inner,
      createGoogleServiceAccountAccessTokenSource(ACCOUNT, {
        fetch: tokenEndpoint([() => new Response("down", { status: 503 })]),
      }),
      () => new Response("refused", { status: 401 }),
    );
    expect(
      await outage("https://aiplatform.googleapis.com/v1/x").catch((caught: unknown) => caught),
    ).toBeInstanceOf(GoogleServiceAccountTokenError);
    // Neither request reached the endpoint without a token.
    expect(requests).toBe(0);
  });
});
