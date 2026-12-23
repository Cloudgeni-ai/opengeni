// The refresh lease's deadline reaches every request of every provider's token
// refresh, so a process that was frozen never sends a refresh token another
// process may have used meanwhile.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { CLAUDE_OAUTH_PROFILE_URL } from "@opengeni/config";
import { fetchWithinRotation, type RotationCall } from "@opengeni/subscriptions";
import { exchangeCodexTokens } from "../src/codex-token-resolver";
import { refreshCodexToken } from "@opengeni/codex";
import {
  REFRESH_EXCHANGE_DEADLINE_MS,
  REFRESH_LEASE_MS,
  runRefreshLease,
} from "../src/refresh-lease";
import { subscriptionCoreAntigravityProvider } from "../src/subscription-core-antigravity-adapter";
import { subscriptionCoreClaudeProvider } from "../src/subscription-core-claude-adapter";
import { subscriptionCoreCodexProvider } from "../src/subscription-core-codex-adapter";
import { subscriptionCoreXaiProvider } from "../src/subscription-core-xai-adapter";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Send = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
const antigravitySettings = {
  antigravitySubscriptionEnabled: true,
  antigravitySubscriptionModels: ["gemini-3-pro"],
  antigravityOAuthClientId: "operator-client",
  antigravityOAuthClientSecret: "operator-secret",
  antigravityOAuthRedirectUri: "https://auth.example.test/oauth-callback",
  antigravityClientVersion: "1.2.3",
  antigravityClientBuild: "1000000001",
};
const codexTokens = { accessToken: "access", refreshToken: "refresh", idToken: "id" };
const claudeCredential = {
  version: 1 as const,
  token: "access",
  identity: { accountUuid: "8b0f8a46-6a55-4c49-8c3e-3d3c6bdb2f31", deviceId: "a".repeat(64) },
  oauth: {
    refreshToken: "refresh",
    expiresAt: "2026-10-11T10:00:00.000Z",
    scopes: ["user:inference", "user:profile"],
  },
};

/** Each provider's token refresh, over the process's own fetch as in production. */
const rotations: Record<string, (send: Send, call: RotationCall) => Promise<unknown>> = {
  codex: (send, call) => {
    globalThis.fetch = send as typeof fetch;
    return subscriptionCoreCodexProvider().adapter.refresh!.rotate(codexTokens, call);
  },
  "codex, apps and usage": (send, call) => {
    globalThis.fetch = send as typeof fetch;
    return exchangeCodexTokens(codexTokens, call, {
      refresh: refreshCodexToken,
      encrypt: (plaintext) => plaintext,
    });
  },
  claude: (send, call) => {
    globalThis.fetch = send as typeof fetch;
    return subscriptionCoreClaudeProvider().adapter.refresh!.rotate(claudeCredential, call);
  },
  xai: (send, call) => {
    globalThis.fetch = send as typeof fetch;
    return subscriptionCoreXaiProvider().adapter.refresh!.rotate(
      { accessToken: "access", refreshToken: "refresh" },
      call,
    );
  },
  antigravity: (send, call) =>
    subscriptionCoreAntigravityProvider(antigravitySettings, send).adapter.refresh!.rotate(
      { accessToken: "access", refreshToken: "refresh", projectId: "project" },
      call,
    ),
};

describe("a token refresh keeps to its lease's deadline", () => {
  for (const [name, rotate] of Object.entries(rotations)) {
    test(`${name}: nothing is sent after the deadline`, async () => {
      let sent = 0;
      const outcome = rotate(
        async () => {
          sent += 1;
          return Response.json({});
        },
        {
          signal: new AbortController().signal,
          beforeSend: () => {
            throw new DOMException("too late", "TimeoutError");
          },
        },
      );
      await expect(outcome).rejects.toThrow();
      expect(sent).toBe(0);
    });

    test(`${name}: the deadline ends a request under way`, async () => {
      const deadline = new AbortController();
      const asked = Promise.withResolvers<void>();
      let ended = false;
      const outcome = rotate(
        async (url, init) => {
          if (String(url) === CLAUDE_OAUTH_PROFILE_URL) return Response.json({}, { status: 503 });
          asked.resolve();
          return await new Promise<Response>((_resolve, reject) =>
            init!.signal!.addEventListener("abort", () => {
              ended = true;
              reject(init!.signal!.reason);
            }),
          );
        },
        { signal: deadline.signal, beforeSend: () => undefined },
      );
      void outcome.catch(() => undefined);
      await asked.promise;
      deadline.abort(new DOMException("too late", "TimeoutError"));
      await expect(outcome).rejects.toThrow();
      expect(ended).toBe(true);
    });
  }

  test("a process frozen between Claude's profile read and its token request doesn't send the token", async () => {
    const clock = spyOn(performance, "now");
    try {
      const sent: string[] = [];
      let released: string | undefined;
      const outcome = runRefreshLease<string, never, unknown>({
        claim: async () => ({ status: "claimed", lease: "mine" }),
        renew: async () => true,
        exchange: (_lease, signal, beforeSend) =>
          rotations.claude!(
            async (url) => {
              sent.push(String(url));
              // Woken after the deadline, before any timer could abort.
              const frozen = performance.now() + REFRESH_EXCHANGE_DEADLINE_MS + 1;
              clock.mockImplementation(() => frozen);
              expect(signal.aborted).toBe(false);
              return Response.json({}, { status: 503 });
            },
            { signal, beforeSend },
          ),
        record: async () => true,
        release: async (_lease, how) => (released = how),
      });
      await expect(outcome).rejects.toThrow();
      expect(sent).toEqual([CLAUDE_OAUTH_PROFILE_URL]);
      expect(released).toBe("failed");
    } finally {
      clock.mockRestore();
    }
  });

  test("a request keeps its own signal too", async () => {
    const own = new AbortController();
    const send = fetchWithinRotation(async (_url: string, init: RequestInit) => init.signal!, {
      signal: new AbortController().signal,
      beforeSend: () => undefined,
    });
    const signal = await send("https://provider.example.test", { signal: own.signal });
    expect(signal.aborted).toBe(false);
    own.abort();
    expect(signal.aborted).toBe(true);
  });
});

test("an answer that can't be stored is tried again until shortly before the lease ends", async () => {
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  // Each pause between two attempts passes at once and moves the clock.
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    done: () => void,
    ms: number,
  ) => {
    now += ms;
    queueMicrotask(done);
  }) as unknown as typeof setTimeout);
  const attempts: number[] = [];
  let asked = 0;
  let failure: unknown;
  try {
    await runRefreshLease<string, never, string>({
      claim: async () => ({ status: "claimed", lease: "mine" }),
      renew: async () => true,
      exchange: async () => {
        asked += 1;
        return "new token";
      },
      record: async () => {
        attempts.push(now);
        throw new Error("database away");
      },
      release: async () => undefined,
    }).catch((error: unknown) => (failure = error));
  } finally {
    timers.mockRestore();
    clock.mockRestore();
  }
  expect(failure).toEqual(new Error("database away"));
  expect(asked).toBe(1);
  // Nobody else can claim while the holder still tries, and it doesn't give up early.
  expect(attempts.at(-1)!).toBeLessThan(REFRESH_LEASE_MS - 5_000);
  expect(attempts.at(-1)!).toBeGreaterThan(REFRESH_LEASE_MS - 10_000);
});
