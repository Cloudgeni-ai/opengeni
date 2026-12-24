import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, test } from "bun:test";

import {
  deferSignedOutManagedAuthEmail,
  deferredManagedAuthEmailsInFlight,
  handleManagedAuthRequest,
  inManagedAuthDeferredEmailReplay,
  ManagedAuthDeferredEmailBusyError,
  MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT,
  MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN,
  MANAGED_AUTH_DEFERRED_EMAILS_METRIC,
  managedAuthDeferredEmailStandInActive,
  settleDeferredManagedAuthEmails,
  type ManagedAuthDeferredEmailRequest,
} from "../src/auth/managed-auth-deferred-email";

afterEach(async () => {
  await settleDeferredManagedAuthEmails();
});

function recorder() {
  const counters: Array<Record<string, string> | undefined> = [];
  const warnings: Array<{
    message: string;
    attributes?: Record<string, unknown>;
  }> = [];
  return {
    counters,
    warnings,
    observability: {
      incrementCounter: (input: { name: string; labels?: Record<string, string> }) => {
        expect(input.name).toBe(MANAGED_AUTH_DEFERRED_EMAILS_METRIC.name);
        counters.push(input.labels);
      },
      warn: (message: string, attributes?: Record<string, unknown>) => {
        warnings.push({ message, ...(attributes ? { attributes } : {}) });
      },
    },
  };
}

/** A stand-in for Better Auth's handler whose before hook defers the request. */
function handlerDeferring(
  path: string,
  body: Record<string, unknown>,
  status = 200,
  headers: Record<string, string> = {},
) {
  const seen: Array<unknown> = [];
  return {
    seen,
    handler: async () => {
      try {
        seen.push(
          await deferSignedOutManagedAuthEmail({
            path,
            body,
            headers: new Headers(headers),
          }),
        );
      } catch (error) {
        // Better Auth answers a hook's APIError with its status and headers.
        if (!(error instanceof ManagedAuthDeferredEmailBusyError)) throw error;
        return new Response(JSON.stringify(error.body), {
          status: error.statusCode,
          headers: error.headers as Record<string, string>,
        });
      }
      seen.push(managedAuthDeferredEmailStandInActive());
      return new Response(JSON.stringify({ status: true }), { status });
    },
  };
}

describe("deferring a signed-out email request", () => {
  test("answers for the stand-in address and replays the real request after", async () => {
    const { seen, handler } = handlerDeferring(
      "/request-password-reset",
      { email: "Person@People.Opengeni.ai", redirectTo: "/reset" },
      200,
      {
        cookie: "a=b",
        authorization: "Bearer x",
        "x-forwarded-host": "app.opengeni.test",
      },
    );
    const replays: ManagedAuthDeferredEmailRequest[] = [];
    let replayStarted = false;
    const { observability, counters } = recorder();
    const response = await handleManagedAuthRequest(
      new Request("http://opengeni.test/v1/auth/request-password-reset", {
        method: "POST",
      }),
      handler,
      async (deferred) => {
        replayStarted = true;
        expect(inManagedAuthDeferredEmailReplay()).toBe(true);
        expect(managedAuthDeferredEmailStandInActive()).toBe(false);
        replays.push(deferred);
      },
      observability,
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      {
        context: {
          body: {
            email: MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN,
            redirectTo: "/reset",
          },
        },
      },
      true,
    ]);
    // The answer does not wait for the replay.
    expect(replayStarted).toBe(false);
    await settleDeferredManagedAuthEmails();
    expect(replays).toHaveLength(1);
    expect(replays[0]!.path).toBe("/request-password-reset");
    expect(replays[0]!.body).toEqual({
      email: "Person@People.Opengeni.ai",
      redirectTo: "/reset",
    });
    expect(replays[0]!.headers.get("cookie")).toBeNull();
    expect(replays[0]!.headers.get("authorization")).toBeNull();
    expect(replays[0]!.headers.get("x-forwarded-host")).toBe("app.opengeni.test");
    // The request URL's host and scheme travel with it for the links.
    expect(replays[0]!.headers.get("host")).toBe("opengeni.test");
    expect(replays[0]!.headers.get("x-forwarded-proto")).toBe("http");
    expect(counters).toEqual([{ endpoint: "request_password_reset", outcome: "completed" }]);
  });

  test("the replay keeps a host and scheme the request's headers already name", async () => {
    const { handler } = handlerDeferring(
      "/send-verification-email",
      { email: "person@people.opengeni.ai" },
      200,
      { host: "app.opengeni.test", "x-forwarded-proto": "https" },
    );
    const replays: ManagedAuthDeferredEmailRequest[] = [];
    await handleManagedAuthRequest(
      new Request("http://10.0.0.5:8000/v1/auth/send-verification-email", { method: "POST" }),
      handler,
      async (deferred) => {
        replays.push(deferred);
      },
    );
    await settleDeferredManagedAuthEmails();
    expect(replays.map((replay) => Object.fromEntries(replay.headers))).toEqual([
      { host: "app.opengeni.test", "x-forwarded-proto": "https" },
    ]);
  });

  test("the stand-in address can't belong to an account or receive mail", () => {
    expect(MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN).toMatch(
      /^deferred-[0-9a-f-]{36}@account-lookup\.invalid$/u,
    );
  });

  test("an answer that is not a success replays nothing", async () => {
    for (const status of [400, 403, 429, 500]) {
      const { handler } = handlerDeferring("/send-verification-email", { email: "a@b.co" }, status);
      let replayed = false;
      await handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/send-verification-email", {
          method: "POST",
        }),
        handler,
        async () => {
          replayed = true;
        },
      );
      await settleDeferredManagedAuthEmails();
      expect({ status, replayed }).toEqual({ status, replayed: false });
    }
  });

  test("other paths, invalid bodies and calls outside a request are left alone", async () => {
    for (const [path, body] of [
      ["/sign-in/email", { email: "a@b.co", password: "x" }],
      ["/request-password-reset", { email: "not-an-email" }],
      ["/send-verification-email", {}],
    ] as const) {
      const { seen, handler } = handlerDeferring(path, body);
      let replayed = false;
      await handleManagedAuthRequest(
        new Request(`http://opengeni.test/v1/auth${path}`, { method: "POST" }),
        handler,
        async () => {
          replayed = true;
        },
      );
      await settleDeferredManagedAuthEmails();
      expect({ path, seen, replayed }).toEqual({
        path,
        seen: [undefined, false],
        replayed: false,
      });
    }
    // A server-side auth.api call never passes through the request handler.
    expect(
      await deferSignedOutManagedAuthEmail({
        path: "/request-password-reset",
        body: { email: "a@b.co" },
      }),
    ).toBeUndefined();
  });

  test("the replay runs outside the request's async context", async () => {
    const requestContext = new AsyncLocalStorage<string>();
    const { handler } = handlerDeferring("/request-password-reset", {
      email: "a@b.co",
    });
    let seenInReplay: string | undefined = "unset";
    await requestContext.run("request", () =>
      handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/request-password-reset", {
          method: "POST",
        }),
        handler,
        async () => {
          seenInReplay = requestContext.getStore();
        },
      ),
    );
    await settleDeferredManagedAuthEmails();
    expect(seenInReplay).toBeUndefined();
  });

  test("a failed replay is counted and logged without its message", async () => {
    const { handler } = handlerDeferring("/send-verification-email", {
      email: "a@b.co",
    });
    const { observability, counters, warnings } = recorder();
    await handleManagedAuthRequest(
      new Request("http://opengeni.test/v1/auth/send-verification-email", {
        method: "POST",
      }),
      handler,
      async () => {
        throw new TypeError("lookup failed for a@b.co");
      },
      observability,
    );
    await settleDeferredManagedAuthEmails();
    expect(counters).toEqual([{ endpoint: "send_verification_email", outcome: "failed" }]);
    expect(warnings).toEqual([
      {
        message: "Deferred managed auth email request failed",
        attributes: {
          endpoint: "send_verification_email",
          errorClass: "TypeError",
        },
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain("a@b.co");
  });

  test("past the in-flight limit a request is refused with a retryable 503, for any address", async () => {
    let releaseAll: () => void = () => undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const { observability, counters, warnings } = recorder();
    let replays = 0;
    const send = async (email: string) => {
      const { handler } = handlerDeferring("/request-password-reset", {
        email,
      });
      return await handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/request-password-reset", {
          method: "POST",
        }),
        handler,
        async () => {
          replays += 1;
          await blocked;
        },
        observability,
      );
    };
    for (let index = 0; index < MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT; index += 1) {
      expect((await send("a@b.co")).status).toBe(200);
    }
    expect(deferredManagedAuthEmailsInFlight()).toBe(MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT);
    // Refused before any lookup: the same answer whatever the address.
    const refused = await Promise.all(["a@b.co", "nobody@b.co"].map(send));
    for (const response of refused) {
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({
        code: "EMAIL_REQUESTS_BUSY",
        message: "Too many email requests are in progress. Please try again shortly.",
      });
    }
    expect(counters).toEqual([
      { endpoint: "request_password_reset", outcome: "refused" },
      { endpoint: "request_password_reset", outcome: "refused" },
    ]);
    expect(warnings).toEqual([
      {
        message: "Deferred managed auth email request refused: too many in flight",
        attributes: { endpoint: "request_password_reset" },
      },
      {
        message: "Deferred managed auth email request refused: too many in flight",
        attributes: { endpoint: "request_password_reset" },
      },
    ]);
    // Each endpoint has its own limit: a full reset queue doesn't refuse
    // verification emails.
    const { handler: resendHandler } = handlerDeferring("/send-verification-email", {
      email: "a@b.co",
    });
    const resend = await handleManagedAuthRequest(
      new Request("http://opengeni.test/v1/auth/send-verification-email", { method: "POST" }),
      resendHandler,
      async () => {
        replays += 1;
        await blocked;
      },
      observability,
    );
    expect(resend.status).toBe(200);
    releaseAll();
    await settleDeferredManagedAuthEmails();
    expect(replays).toBe(MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT + 1);
    expect(deferredManagedAuthEmailsInFlight()).toBe(0);
    // Room again: the next request is accepted.
    expect((await send("a@b.co")).status).toBe(200);
  });

  test("a request takes its place when deferred, so a burst answered at once can't pass the limit", async () => {
    let releaseReplays: () => void = () => undefined;
    const replaysHeld = new Promise<void>((resolve) => {
      releaseReplays = resolve;
    });
    let releaseAnswers: () => void = () => undefined;
    const answersHeld = new Promise<void>((resolve) => {
      releaseAnswers = resolve;
    });
    const send = (email: string, holdAnswer: boolean) => {
      const { handler } = handlerDeferring("/request-password-reset", { email });
      return handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/request-password-reset", { method: "POST" }),
        async () => {
          const response = await handler();
          // Better Auth still works on the request after the hook (the
          // stand-in's lookup and, for sign-up, its hash).
          if (holdAnswer) await answersHeld;
          return response;
        },
        async () => {
          await replaysHeld;
        },
      );
    };
    for (let index = 0; index < MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT - 1; index += 1) {
      expect((await send("a@b.co", false)).status).toBe(200);
    }
    const burst = Promise.all([send("a@b.co", true), send("nobody@b.co", true)]);
    await new Promise((resolve) => setImmediate(resolve));
    releaseAnswers();
    expect((await burst).map((response) => response.status).sort()).toEqual([200, 503]);
    expect(deferredManagedAuthEmailsInFlight()).toBe(MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT);
    releaseReplays();
    await settleDeferredManagedAuthEmails();
    // A deferred request that isn't answered 200 gives its place back.
    const refusedAfterDeferral = handlerDeferring(
      "/request-password-reset",
      { email: "a@b.co" },
      403,
    );
    for (let index = 0; index < MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT + 1; index += 1) {
      await handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/request-password-reset", { method: "POST" }),
        refusedAfterDeferral.handler,
        async () => undefined,
      );
    }
    expect((await send("a@b.co", false)).status).toBe(200);
    await settleDeferredManagedAuthEmails();
  });

  test("settling waits for replays, including ones started meanwhile, up to its deadline", async () => {
    let releaseFirst: () => void = () => undefined;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const start = (replay: () => Promise<void>) =>
      handleManagedAuthRequest(
        new Request("http://opengeni.test/v1/auth/request-password-reset", {
          method: "POST",
        }),
        handlerDeferring("/request-password-reset", { email: "a@b.co" }).handler,
        replay,
      );
    let secondDone = false;
    await start(async () => {
      await first;
      await start(async () => {
        secondDone = true;
      });
    });
    // A deadline returns while a replay still runs.
    await settleDeferredManagedAuthEmails(10);
    expect(deferredManagedAuthEmailsInFlight()).toBe(1);
    releaseFirst();
    await settleDeferredManagedAuthEmails();
    expect(secondDone).toBe(true);
    expect(deferredManagedAuthEmailsInFlight()).toBe(0);
  });
});
