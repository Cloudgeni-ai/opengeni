import { describe, expect, jest, test } from "bun:test";
import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import "./app-host";
import {
  AuthApiError,
  checkDeploymentRevision,
  apiErrorFromResponseBody,
  authHeadersForAccessKey,
  configureManagedActorEpoch,
  configureClientAuth,
  createOpenGeniClient,
  fetchClientConfig,
  handleManagedActorPageHide,
  managedActorTrackedResponse,
  managedActorMutationBusySnapshot,
  managedActorFetch,
  managedSignInExpected,
  redeemCodexResetCredit,
  resolveApiBaseUrl,
  signInEmail,
  signUpEmail,
  sendVerificationEmail,
  startManagedSocialSignIn,
  setStoredAccessKey,
  clearStoredAccessKey,
  completeSelfServiceOrganizationSetup,
  shouldReloadForDeploymentRevision,
  shouldReloadForApiContractRevision,
  shouldBoundBrowserSseForProtocol,
  subscribeManagedActorInvalidation,
  subscribeManagedActorMutationBusy,
  subscribeSignInLost,
} from "./api";
import { resetSignupAttributionForTests, retainSignupAttribution } from "./lib/signup-attribution";

describe("web API auth helpers", () => {
  test("deployment checks wait for a foreground read response body before settling", async () => {
    const originalFetch = globalThis.fetch;
    let foregroundBody!: ReadableStreamDefaultController<Uint8Array>;
    let configReads = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith("/v1/config/client")) {
        configReads++;
        return Response.json({
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
          deploymentRevision: "",
        });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            foregroundBody = controller;
          },
        }),
      );
    }) as typeof fetch;
    const controller = new AbortController();
    try {
      configureManagedActorEpoch(null);
      const foreground = await managedActorFetch("https://api.example.test/v1/resource", {
        method: "GET",
      });
      let settled = false;
      const check = checkDeploymentRevision(controller.signal).then(() => {
        settled = true;
      });
      await Bun.sleep(0);
      expect(configReads).toBe(1);
      expect(settled).toBe(false);
      foregroundBody.close();
      await foreground.text();
      await check;
      expect(settled).toBe(true);
    } finally {
      controller.abort();
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("cleanup cancels a deployment check waiting for foreground work", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).endsWith("/v1/config/client"))
        return Response.json({
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
          deploymentRevision: "",
        });
      return new Response(new ReadableStream());
    }) as typeof fetch;
    const controller = new AbortController();
    let foreground: Response | undefined;
    try {
      configureManagedActorEpoch(null);
      foreground = await managedActorFetch("https://api.example.test/v1/resource", {
        method: "GET",
      });
      const check = checkDeploymentRevision(controller.signal);
      await Bun.sleep(0);
      controller.abort(new DOMException("The check was canceled", "AbortError"));
      await expect(check).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      controller.abort();
      await foreground?.body?.cancel();
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test.each(["text", "json"] as const)(
    "managed actor %s preserves decoding and single body consumption",
    async (method) => {
      let cleanups = 0;
      const response = managedActorTrackedResponse(
        new Response('\uFEFF{"label":"café 🌍"}'),
        new AbortController().signal,
        () => cleanups++,
      );
      expect(response instanceof Response).toBe(true);
      expect(response.bodyUsed).toBe(false);
      expect(await response[method]()).toEqual(
        method === "json" ? { label: "café 🌍" } : '{"label":"café 🌍"}',
      );
      expect(response.bodyUsed).toBe(true);
      expect(cleanups).toBe(1);
      await expect(response[method]()).rejects.toBeInstanceOf(TypeError);
    },
  );

  test.each(["text", "json"] as const)(
    "managed actor %s rejects locked and canceled bodies without exposing bytes",
    async (method) => {
      const response = managedActorTrackedResponse(
        new Response('{"secret":"old actor"}'),
        new AbortController().signal,
        () => {},
      );
      const reader = response.body!.getReader();
      await expect(response[method]()).rejects.toBeInstanceOf(TypeError);
      reader.releaseLock();
      await response.body!.cancel();
      await expect(response[method]()).rejects.toBeInstanceOf(TypeError);
    },
  );

  test.each(["text", "json"] as const)(
    "managed actor %s preserves a genuine stream failure",
    async (method) => {
      const failure = new Error("synthetic transport failure");
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(failure);
        },
      });
      let cleanups = 0;
      const response = managedActorTrackedResponse(
        new Response(source),
        new AbortController().signal,
        () => cleanups++,
      );
      await expect(response[method]()).rejects.toBe(failure);
      expect(cleanups).toBe(1);
      expect(source.locked).toBe(false);
    },
  );

  test("managed actor JSON still rejects malformed JSON", async () => {
    const response = managedActorTrackedResponse(
      new Response("not JSON"),
      new AbortController().signal,
      () => {},
    );
    await expect(response.json()).rejects.toBeInstanceOf(SyntaxError);
    expect(response.bodyUsed).toBe(true);
  });

  test.each([
    ["DELETE", 204],
    ["POST", 205],
    ["GET", 304],
    ["HEAD", 200],
  ] as const)(
    "preserves bodyless %s %i responses with native empty streams",
    async (method, status) => {
      const originalFetch = globalThis.fetch;
      const cancel = jest.fn();
      const response = new Response(null, {
        status,
        headers: { "content-type": "application/json", "x-test-response": "preserved" },
      });
      // Model native browser responses that expose a stream despite their HTTP semantics.
      Object.defineProperty(response, "body", {
        value: new ReadableStream({ cancel }),
      });
      globalThis.fetch = (async () => response) as unknown as typeof fetch;
      try {
        configureManagedActorEpoch("bodyless-response-test");
        const result = await managedActorFetch("https://api.example.test/v1/resource", { method });
        expect(result.status).toBe(status);
        expect(result.headers.get("x-test-response")).toBe("preserved");
        expect(result.body).toBeNull();
        // The native stream is read to its end, never cancelled: Chromium
        // reports a cancelled no-content body as an aborted request.
        expect(cancel).not.toHaveBeenCalled();
        expect(managedActorMutationBusySnapshot()).toBe(false);
        configureManagedActorEpoch(null);
        expect(cancel).not.toHaveBeenCalled();
      } finally {
        configureManagedActorEpoch(null);
        globalThis.fetch = originalFetch;
      }
    },
  );

  test("SDK goal deletion accepts a 204 with an empty native stream", async () => {
    const originalFetch = globalThis.fetch;
    const cancel = jest.fn();
    const response = new Response(null, { status: 204 });
    Object.defineProperty(response, "body", { value: new ReadableStream({ cancel }) });
    globalThis.fetch = (async () => response) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("bodyless-goal-test");
      await createOpenGeniClient().deleteGoal("workspace-test", "session-test");
      expect(cancel).not.toHaveBeenCalled();
      expect(managedActorMutationBusySnapshot()).toBe(false);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("a 401 that says the sign-in is gone tells the app, a 403 asks it to check who is signed in", async () => {
    const originalFetch = globalThis.fetch;
    const refusal = (status: number, code: string, reason?: string) =>
      new Response(
        JSON.stringify({
          error: {
            status,
            code,
            message: "refused",
            retryable: false,
            ...(reason ? { details: { code: reason } } : {}),
          },
        }),
        { status, headers: { "content-type": "application/json" } },
      );
    const heard = jest.fn();
    const unsubscribe = subscribeSignInLost(heard);
    const cases = [
      [refusal(401, "unauthenticated", "session_missing"), "signed_out"],
      [refusal(401, "unauthenticated", "session_expired"), "signed_out"],
      [refusal(401, "unauthenticated", "credential_invalid"), null],
      [refusal(401, "unauthenticated"), null],
      // With one sign-in cookie per browser, another tab may have signed in someone else.
      [refusal(403, "forbidden", "missing_permission"), "forbidden"],
      [refusal(404, "not_found"), null],
    ] as const;
    try {
      for (const [response, expected] of cases) {
        heard.mockClear();
        globalThis.fetch = (async () => response) as unknown as typeof fetch;
        await expect(createOpenGeniClient().getAccessContext()).rejects.toThrow();
        await Bun.sleep(0);
        expect(heard.mock.calls).toEqual(expected === null ? [] : [[expected]]);
      }
      unsubscribe();
      heard.mockClear();
      globalThis.fetch = (async () =>
        refusal(401, "unauthenticated", "session_expired")) as unknown as typeof fetch;
      await expect(createOpenGeniClient().getAccessContext()).rejects.toThrow();
      await Bun.sleep(0);
      expect(heard).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      globalThis.fetch = originalFetch;
    }
  });

  test("preserves structured retry and outcome ambiguity from API error envelopes", () => {
    const error = apiErrorFromResponseBody(
      503,
      JSON.stringify({
        error: {
          status: 503,
          code: "service_unavailable",
          message: "Tool settlement is unknown",
          retryable: false,
          outcomeUnknown: true,
          details: { code: "tool_outcome_unknown", operationId: "operation-1" },
        },
      }),
    );
    expect(error).toMatchObject({
      status: 503,
      code: "service_unavailable",
      message: "Tool settlement is unknown",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown", operationId: "operation-1" },
    });
  });

  test("bounds browser event streams until multiplexed HTTP is observed", () => {
    expect(shouldBoundBrowserSseForProtocol("http/1.0")).toBe(true);
    expect(shouldBoundBrowserSseForProtocol("http/1.1")).toBe(true);
    expect(shouldBoundBrowserSseForProtocol("h2")).toBe(false);
    expect(shouldBoundBrowserSseForProtocol("h2c")).toBe(false);
    expect(shouldBoundBrowserSseForProtocol("h3")).toBe(false);
    expect(shouldBoundBrowserSseForProtocol("h3-29")).toBe(false);
    expect(shouldBoundBrowserSseForProtocol(" H2 ")).toBe(false);
    expect(shouldBoundBrowserSseForProtocol(null)).toBe(true);
    expect(shouldBoundBrowserSseForProtocol(undefined)).toBe(true);
    expect(shouldBoundBrowserSseForProtocol("")).toBe(true);
    expect(shouldBoundBrowserSseForProtocol("unknown")).toBe(true);
  });

  test.each(["http1", "masked", "missing"] as const)(
    "holds a new bounded stream until foreground API reads drain with %s timing",
    async (timing) => {
      const originalFetch = globalThis.fetch;
      const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
      const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
      let finiteController!: ReadableStreamDefaultController<Uint8Array>;
      let streamDispatches = 0;
      const streamAccepts: Array<string | null> = [];
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { location: new URL("https://api.example.test/workspaces/current") },
      });
      Object.defineProperty(performance, "getEntriesByType", {
        configurable: true,
        value: (type: string) =>
          timing === "http1" && type === "navigation"
            ? [{ nextHopProtocol: "http/1.1" }]
            : timing === "masked" && type === "resource"
              ? [{ name: "https://api.example.test/v1/workspaces", nextHopProtocol: "" }]
              : [],
      });
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/workspaces") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                finiteController = controller;
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        streamDispatches += 1;
        streamAccepts.push(new Headers(init?.headers).get("accept"));
        return new Response(": connected\n\n", {
          headers: {
            "content-type": "application/vnd.opengeni.sse-batch; charset=utf-8",
            "content-length": "13",
          },
        });
      }) as unknown as typeof fetch;

      try {
        configureManagedActorEpoch("foreground-gate");
        const finite = managedActorFetch("https://api.example.test/v1/workspaces");
        await Promise.resolve();
        const stream = managedActorFetch(
          "https://api.example.test/v1/workspaces/current/live-events/stream",
          { headers: { accept: "text/event-stream" } },
        );
        await Promise.resolve();
        expect(streamDispatches).toBe(0);
        finiteController.enqueue(new TextEncoder().encode("[]"));
        finiteController.close();
        const finiteResponse = await finite;
        const streamResponse = await stream;
        expect(streamDispatches).toBe(1);
        expect(streamAccepts).toEqual(["application/vnd.opengeni.sse-batch"]);
        await finiteResponse.body!.cancel();
        await streamResponse.body!.cancel();
      } finally {
        configureManagedActorEpoch(null);
        globalThis.fetch = originalFetch;
        if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
        else Reflect.deleteProperty(globalThis, "window");
        if (entriesDescriptor) {
          Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
        } else {
          Reflect.deleteProperty(performance, "getEntriesByType");
        }
      }
    },
  );

  test("aborts a bounded stream that never receives response headers", async () => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: new URL("https://api.example.test/workspaces/current") },
    });
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: (type: string) => (type === "navigation" ? [{ nextHopProtocol: "http/1.1" }] : []),
    });
    globalThis.fetch = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      })) as typeof fetch;

    try {
      configureManagedActorEpoch("pre-header-deadline");
      const stream = managedActorFetch(
        "https://api.example.test/v1/workspaces/current/live-events/stream",
        { headers: { accept: "text/event-stream" } },
      );
      await Promise.resolve();
      jest.advanceTimersByTime(11_000);
      await expect(stream).rejects.toMatchObject({
        message: "The bounded HTTP/1 stream did not complete its native response in time",
        name: "AbortError",
      });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (entriesDescriptor) {
        Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
      } else {
        Reflect.deleteProperty(performance, "getEntriesByType");
      }
      jest.useRealTimers();
    }
  });

  test("aborts a bounded stream whose finite native body never drains", async () => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: new URL("https://api.example.test/workspaces/current") },
    });
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: (type: string) => (type === "navigation" ? [{ nextHopProtocol: "http/1.1" }] : []),
    });
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
        {
          headers: {
            "content-type": "application/vnd.opengeni.sse-batch; charset=utf-8",
            "content-length": "13",
          },
        },
      )) as typeof fetch;

    try {
      configureManagedActorEpoch("native-drain-deadline");
      const stream = managedActorFetch(
        "https://api.example.test/v1/workspaces/current/live-events/stream",
        { headers: { accept: "text/event-stream" } },
      );
      await Promise.resolve();
      jest.advanceTimersByTime(11_000);
      await expect(stream).rejects.toMatchObject({
        message: "The bounded HTTP/1 stream did not complete its native response in time",
        name: "AbortError",
      });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (entriesDescriptor) {
        Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
      } else {
        Reflect.deleteProperty(performance, "getEntriesByType");
      }
      jest.useRealTimers();
    }
  });

  test("keeps live events flowing while an attention mutation is pending", async () => {
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
    let mutationController!: ReadableStreamDefaultController<Uint8Array>;
    let streamDispatches = 0;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: new URL("https://api.example.test/workspaces/current"),
      },
    });
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: () => [],
    });
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (new URL(String(input)).pathname.endsWith("/attention")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              mutationController = controller;
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      streamDispatches += 1;
      return new Response(": connected\n\n", {
        headers: {
          "content-type": "application/vnd.opengeni.sse-batch",
          "content-length": "13",
        },
      });
    }) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("pending-attention");
      const mutation = managedActorFetch("https://api.example.test/v1/sessions/current/attention", {
        method: "PUT",
        body: "{}",
      });
      void mutation.catch(() => {});
      await Promise.resolve();
      const stream = managedActorFetch(
        "https://api.example.test/v1/workspaces/current/live-events/stream",
        {
          headers: { accept: "text/event-stream" },
        },
      );
      void stream.catch(() => {});
      await Promise.resolve();
      expect(streamDispatches).toBe(1);
      mutationController.enqueue(new TextEncoder().encode("{}"));
      mutationController.close();
      await (await mutation).body!.cancel();
      await (await stream).body!.cancel();
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (entriesDescriptor)
        Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
      else Reflect.deleteProperty(performance, "getEntriesByType");
    }
  });

  test("bounds a stream while it waits for foreground API reads", async () => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
    let finiteController!: ReadableStreamDefaultController<Uint8Array>;
    let streamDispatches = 0;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: new URL("https://api.example.test/workspaces/current") },
    });
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: (type: string) => (type === "navigation" ? [{ nextHopProtocol: "http/1.1" }] : []),
    });
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/workspaces") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              finiteController = controller;
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      streamDispatches += 1;
      return new Response(": connected\n\n", {
        headers: {
          "content-type": "application/vnd.opengeni.sse-batch; charset=utf-8",
          "content-length": "13",
        },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("foreground-deadline");
      const finite = managedActorFetch("https://api.example.test/v1/workspaces");
      await Promise.resolve();
      const stream = managedActorFetch(
        "https://api.example.test/v1/workspaces/current/live-events/stream",
        { headers: { accept: "text/event-stream" } },
      );
      await Promise.resolve();
      jest.advanceTimersByTime(11_000);
      await expect(stream).rejects.toMatchObject({
        message: "The bounded HTTP/1 stream did not complete its native response in time",
        name: "AbortError",
      });
      expect(streamDispatches).toBe(0);
      finiteController.enqueue(new TextEncoder().encode("[]"));
      finiteController.close();
      const finiteResponse = await finite;
      await finiteResponse.body!.cancel();
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (entriesDescriptor) {
        Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
      } else {
        Reflect.deleteProperty(performance, "getEntriesByType");
      }
      jest.useRealTimers();
    }
  });

  test("holds a clean bounded-stream EOF long enough for finite HTTP/1 reads to run", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    let cleaned = 0;
    const response = managedActorTrackedResponse(
      new Response(source, {
        headers: { "content-type": "text/event-stream" },
      }),
      new AbortController().signal,
      () => {
        cleaned += 1;
      },
      undefined,
      10,
    );
    let settled = false;
    const read = response
      .body!.getReader()
      .read()
      .then((result) => {
        settled = true;
        return result;
      });
    await Bun.sleep(2);
    expect(settled).toBe(false);
    await expect(read).resolves.toEqual({ done: true, value: undefined });
    expect(cleaned).toBe(1);
    expect(source.locked).toBe(false);
  });

  test("forces a clean logical seam when a bounded native HTTP/1 stream outlives the server seam", async () => {
    jest.useFakeTimers();
    let nativeAbort: unknown;
    let sourceCancel: unknown;
    let cleaned = 0;
    let signalNativeAbort!: () => void;
    const nativeAborted = new Promise<void>((resolve) => {
      signalNativeAbort = resolve;
    });
    try {
      const source = new ReadableStream<Uint8Array>({
        cancel(reason) {
          sourceCancel = reason;
        },
      });
      const response = managedActorTrackedResponse(
        new Response(source, {
          headers: { "content-type": "text/event-stream" },
        }),
        new AbortController().signal,
        () => {
          cleaned += 1;
        },
        (reason) => {
          nativeAbort = reason;
          signalNativeAbort();
        },
        10,
        5,
      );
      let settled = false;
      const read = response
        .body!.getReader()
        .read()
        .then((result) => {
          settled = true;
          return result;
        });
      jest.advanceTimersByTime(5);
      await nativeAborted;
      expect(settled).toBe(false);
      expect(nativeAbort).toMatchObject({ name: "AbortError" });
      expect(sourceCancel).toBe(nativeAbort);
      jest.advanceTimersByTime(10);
      await expect(read).resolves.toEqual({ done: true, value: undefined });
      expect(cleaned).toBe(1);
      expect(source.locked).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("keeps actor rotation fail-closed while a native HTTP/1 seam is in grace", async () => {
    jest.useFakeTimers();
    let signalNativeAbort!: () => void;
    const nativeAborted = new Promise<void>((resolve) => {
      signalNativeAbort = resolve;
    });
    try {
      const actor = new AbortController();
      const source = new ReadableStream<Uint8Array>();
      const response = managedActorTrackedResponse(
        new Response(source, {
          headers: { "content-type": "text/event-stream" },
        }),
        actor.signal,
        () => undefined,
        () => signalNativeAbort(),
        30,
        5,
      );
      const read = response.body!.getReader().read();
      jest.advanceTimersByTime(5);
      await nativeAborted;
      actor.abort(new DOMException("account changed during stream seam", "AbortError"));
      await expect(read).rejects.toMatchObject({
        name: "AbortError",
        message: "account changed during stream seam",
      });
      expect(source.locked).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("attaches the accepted actor epoch and rejects a late prior-actor response", async () => {
    const originalFetch = globalThis.fetch;
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const observed: { headers?: Headers; signal?: AbortSignal | null } = {};
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.headers = new Headers(init?.headers);
      observed.signal = init?.signal ?? null;
      return await pending;
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("7");
      const result = managedActorFetch("https://api.example.test/v1/workspaces");
      await Promise.resolve();
      expect(observed.headers?.get("x-opengeni-actor-epoch")).toBe("7");
      configureManagedActorEpoch("8");
      expect(observed.signal?.aborted).toBe(true);
      release(
        Response.json([], {
          headers: { "x-opengeni-actor-epoch": "7" },
        }),
      );
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("owns stale response cleanup rejection after the native body aborts", async () => {
    const originalFetch = globalThis.fetch;
    let release!: (response: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        release = resolve;
      })) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("aborted-body-old");
      const pending = managedActorFetch("https://api.example.test/v1/workspaces");
      configureManagedActorEpoch("aborted-body-new");
      release(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException("BodyStreamBuffer was aborted", "AbortError"));
            },
          }),
          { headers: { "x-opengeni-actor-epoch": "aborted-body-old" } },
        ),
      );
      await expect(pending).rejects.toMatchObject({
        name: "AbortError",
        message: "Ignored a response from the previous browser account",
      });
      // Let the runner observe any unhandled cleanup rejection after the
      // caller has already received the intentional stale-account error.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("aborts every concurrent pre-header request when the actor rotates", async () => {
    const originalFetch = globalThis.fetch;
    const observedSignals: AbortSignal[] = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const signal = init?.signal;
      if (!signal) throw new Error("managed request did not receive an abort signal");
      observedSignals.push(signal);
      return await new Promise<Response>((_resolve, reject) => {
        const rejectAbort = () => reject(signal.reason);
        if (signal.aborted) rejectAbort();
        else signal.addEventListener("abort", rejectAbort, { once: true });
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("concurrent-old");
      const pending = Array.from({ length: 50 }, (_, index) =>
        managedActorFetch(`https://api.example.test/v1/workspaces/${index}`),
      );
      await Promise.resolve();
      expect(observedSignals).toHaveLength(50);
      configureManagedActorEpoch("concurrent-new");
      expect(observedSignals.every((signal) => signal.aborted)).toBe(true);
      const settled = await Promise.allSettled(pending);
      expect(
        settled.every(
          (result) => result.status === "rejected" && result.reason?.name === "AbortError",
        ),
      ).toBe(true);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("rejects mismatched server provenance even before a local rotation hint", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        { ok: true },
        { headers: { "x-opengeni-actor-epoch": "10" } },
      )) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("9");
      await expect(managedActorFetch("https://api.example.test/v1/access")).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("keeps a live response actor-bound and aborts its native transport on rotation", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { cancelledWith?: unknown; signal?: AbortSignal | null } = {};
    const transportCloseOrder: string[] = [];
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    let source!: ReadableStream<Uint8Array>;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      observed.signal?.addEventListener("abort", () => transportCloseOrder.push("native-abort"));
      source = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
        },
        cancel(reason) {
          transportCloseOrder.push("source-cancel");
          observed.cancelledWith = reason;
        },
      });
      return new Response(source, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("12");
      const response = await managedActorFetch("https://api.example.test/v1/sessions/live");
      const reader = response.body!.getReader();
      const read = reader.read();
      bodyController.enqueue(new TextEncoder().encode("event: ready\n\n"));
      await expect(read).resolves.toMatchObject({ done: false });
      const lateRead = reader.read();
      configureManagedActorEpoch("13");
      expect(observed.signal?.aborted).toBe(true);
      expect(observed.cancelledWith).toMatchObject({ name: "AbortError" });
      expect(transportCloseOrder).toEqual(["native-abort", "source-cancel"]);
      await Promise.resolve();
      await expect(lateRead).rejects.toMatchObject({ name: "AbortError" });
      await Promise.resolve();
      expect(source.locked).toBe(false);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("aborts a live native transport when its consumer closes the wrapper", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { cancelledWith?: unknown; signal?: AbortSignal | null } = {};
    const transportCloseOrder: string[] = [];
    let source!: ReadableStream<Uint8Array>;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      observed.signal?.addEventListener("abort", () => transportCloseOrder.push("native-abort"));
      source = new ReadableStream<Uint8Array>({
        cancel(reason) {
          transportCloseOrder.push("source-cancel");
          observed.cancelledWith = reason;
        },
      });
      return new Response(source, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("consumer-close");
      const response = await managedActorFetch("https://api.example.test/v1/sessions/live");
      const reason = new DOMException("consumer finished", "AbortError");
      const cancel = response.body!.cancel(reason);
      expect(observed.signal?.aborted).toBe(true);
      await cancel;
      await Promise.resolve();
      expect(observed.signal?.reason).toBe(reason);
      expect(observed.cancelledWith).toBe(reason);
      expect(transportCloseOrder).toEqual(["native-abort", "source-cancel"]);
      expect(source.locked).toBe(false);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("aborts live native transports before a document is replaced", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { cancelledWith?: unknown; signal?: AbortSignal | null } = {};
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
        },
        cancel(reason) {
          observed.cancelledWith = reason;
        },
      });
      return new Response(source, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("document-old");
      const response = await managedActorFetch("https://api.example.test/v1/sessions/live");
      const read = response.body!.getReader().read();
      handleManagedActorPageHide(false);
      expect(observed.signal?.aborted).toBe(true);
      expect(observed.cancelledWith).toMatchObject({ name: "AbortError" });
      await expect(read).rejects.toMatchObject({ name: "AbortError" });
      // The old response must not retain a native body controller that can
      // continue publishing after document teardown.
      expect(() => bodyController.enqueue(new Uint8Array([1]))).toThrow();
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("lets a request that outlives its page finish when the document is replaced", async () => {
    const originalFetch = globalThis.fetch;
    const signals: (AbortSignal | null | undefined)[] = [];
    globalThis.fetch = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("document-keepalive");
      const save = { method: "PUT", body: "{}" };
      const url = "https://api.example.test/v1/draft";
      const ordinary = managedActorFetch(url, save).catch((error: unknown) => error);
      const outliving = managedActorFetch(url, { ...save, keepalive: true }).catch(
        (error: unknown) => error,
      );
      await Promise.resolve();
      expect(signals).toHaveLength(2);

      handleManagedActorPageHide(false);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
      expect(await ordinary).toMatchObject({ name: "AbortError" });

      // Another account taking over still stops it.
      configureManagedActorEpoch("someone-else");
      expect(signals[1]?.aborted).toBe(true);
      expect(await outliving).toMatchObject({ name: "AbortError" });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("keeps live transports intact when the document enters the back-forward cache", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { signal?: AbortSignal | null } = {};
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
        },
      });
      return new Response(source, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("document-persisted");
      const response = await managedActorFetch("https://api.example.test/v1/sessions/live");
      const reader = response.body!.getReader();
      const read = reader.read();
      handleManagedActorPageHide(true);
      await Promise.resolve();
      expect(observed.signal?.aborted).toBe(false);
      bodyController.enqueue(new Uint8Array([1]));
      await expect(read).resolves.toEqual({
        done: false,
        value: new Uint8Array([1]),
      });
      await reader.cancel();
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("fully consumes finite JSON before exposing detached bytes", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { signal?: AbortSignal | null } = {};
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    let source!: ReadableStream<Uint8Array>;
    let nativeResponse!: Response;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      source = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
        },
      });
      nativeResponse = new Response(source, {
        headers: { "content-type": "application/json" },
      });
      return nativeResponse;
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("13");
      let exposed = false;
      const pending = managedActorFetch("https://api.example.test/v1/workspaces").then(
        (response) => {
          exposed = true;
          return response;
        },
      );
      await Promise.resolve();
      bodyController.enqueue(new TextEncoder().encode('{"ok":'));
      await Promise.resolve();
      expect(exposed).toBe(false);
      bodyController.enqueue(new TextEncoder().encode("true}"));
      bodyController.close();
      const response = await pending;
      expect(observed.signal?.aborted).toBe(false);
      expect(nativeResponse.bodyUsed).toBe(true);
      await expect(response.json()).resolves.toEqual({ ok: true });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("drains current and rolling-legacy HTTP/1 SSE batches before exposing them", async () => {
    jest.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const entriesDescriptor = Object.getOwnPropertyDescriptor(performance, "getEntriesByType");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: new URL("https://api.example.test/workspaces/current") },
    });
    Object.defineProperty(performance, "getEntriesByType", {
      configurable: true,
      value: (type: string) => (type === "navigation" ? [{ nextHopProtocol: "http/1.1" }] : []),
    });

    try {
      configureManagedActorEpoch("finite-sse");
      for (const [contentType, retiresNativeFetch] of [
        ["application/vnd.opengeni.sse-batch; charset=utf-8", false],
        ["text/event-stream; charset=utf-8", true],
      ] as const) {
        const observed: {
          accept?: string | null;
          input?: string;
          signal?: AbortSignal | null;
        } = {};
        let bodyController!: ReadableStreamDefaultController<Uint8Array>;
        let source!: ReadableStream<Uint8Array>;
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          observed.accept = new Headers(init?.headers).get("accept");
          observed.input = String(input);
          observed.signal = init?.signal ?? null;
          source = new ReadableStream<Uint8Array>({
            start(controller) {
              bodyController = controller;
            },
          });
          return new Response(source, {
            headers: {
              "content-type": contentType,
              "content-length": "13",
            },
          });
        }) as unknown as typeof fetch;

        let exposed = false;
        const pending = managedActorFetch("https://api.example.test/v1/sessions/live", {
          headers: { accept: "text/event-stream" },
        }).then((response) => {
          exposed = true;
          return response;
        });
        await Promise.resolve();
        expect(observed.accept).toBe("application/vnd.opengeni.sse-batch");
        expect(new URL(observed.input!).searchParams.get("transport")).toBe("http1-bounded");
        bodyController.enqueue(new TextEncoder().encode(": connected\n\n"));
        await Promise.resolve();
        expect(exposed).toBe(false);
        expect(observed.signal?.aborted).toBe(false);
        bodyController.close();
        const response = await pending;
        expect(observed.signal?.aborted).toBe(retiresNativeFetch);
        if (retiresNativeFetch) {
          expect(observed.signal?.reason).toMatchObject({ name: "AbortError" });
        }
        expect(source.locked).toBe(false);
        const reader = response.body!.getReader();
        const payload = await reader.read();
        expect(new TextDecoder().decode(payload.value)).toBe(": connected\n\n");
        const terminal = reader.read();
        for (let microtask = 0; microtask < 5; microtask += 1) await Promise.resolve();
        jest.advanceTimersByTime(4_000);
        await expect(terminal).resolves.toEqual({ done: true, value: undefined });
      }
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
      if (entriesDescriptor) {
        Object.defineProperty(performance, "getEntriesByType", entriesDescriptor);
      } else {
        Reflect.deleteProperty(performance, "getEntriesByType");
      }
      jest.useRealTimers();
    }
  });

  test("reconnects an HTTP/1 batch that carried events sooner than an empty one", async () => {
    jest.useFakeTimers();
    try {
      const settles = async (body: string, advanceMs: number) => {
        const response = managedActorTrackedResponse(
          new Response(body),
          new AbortController().signal,
          () => {},
          undefined,
          4_000,
        );
        const reader = response.body!.getReader();
        if (body.length > 0) expect((await reader.read()).done).toBe(false);
        let done = false;
        const terminal = reader.read().then((result) => {
          done = result.done;
        });
        for (let microtask = 0; microtask < 5; microtask += 1) await Promise.resolve();
        jest.advanceTimersByTime(advanceMs);
        for (let microtask = 0; microtask < 5; microtask += 1) await Promise.resolve();
        const settled = done;
        jest.advanceTimersByTime(4_000);
        await terminal;
        return settled;
      };
      // A streaming answer keeps arriving: the next poll follows at once.
      expect(await settles('id: 7\ndata: {"sequence":7}\n\n', 250)).toBe(true);
      // Nothing new: keep the idle grace so queued reads win the slot.
      expect(await settles("", 250)).toBe(false);
      expect(await settles("", 4_000)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test("does not buffer an SSE response whose claimed length exceeds the batch bound", async () => {
    const originalFetch = globalThis.fetch;
    let source!: ReadableStream<Uint8Array>;
    globalThis.fetch = (async () => {
      source = new ReadableStream<Uint8Array>();
      return new Response(source, {
        headers: {
          "content-type": "application/vnd.opengeni.sse-batch; charset=utf-8",
          "content-length": String(512 * 1024 + 1),
        },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("oversized-sse");
      const response = await managedActorFetch("https://api.example.test/v1/sessions/live");
      await response.body!.cancel();
      expect(source.locked).toBe(false);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("does not detach an unrelated finite SSE response outside the bounded request seam", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { input?: string; signal?: AbortSignal | null } = {};
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.input = String(input);
      observed.signal = init?.signal ?? null;
      return new Response(": connected\n\n", {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "content-length": "13",
        },
      });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("unrelated-finite-sse");
      const response = await managedActorFetch("https://api.example.test/v1/unrelated/finite-sse");
      expect(new URL(observed.input!).searchParams.has("transport")).toBe(false);
      expect(observed.signal?.aborted).toBe(false);
      await response.body!.cancel();
      expect(observed.signal?.aborted).toBe(true);
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test.each(["actor", "caller", "document"] as const)(
    "aborts a partial finite JSON drain on %s retirement",
    async (retirement) => {
      const originalFetch = globalThis.fetch;
      const observed: { signal?: AbortSignal | null } = {};
      const caller = new AbortController();
      let source!: ReadableStream<Uint8Array>;
      globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        observed.signal = init?.signal ?? null;
        source = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
              once: true,
            });
            controller.enqueue(new TextEncoder().encode('{"partial":'));
          },
        });
        return new Response(source, {
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      try {
        configureManagedActorEpoch("14");
        const pending = managedActorFetch("https://api.example.test/v1/workspaces", {
          method: "PUT",
          signal: caller.signal,
        });
        await Promise.resolve();
        expect(managedActorMutationBusySnapshot()).toBe(true);
        if (retirement === "actor") configureManagedActorEpoch("15");
        else if (retirement === "caller")
          caller.abort(new DOMException("caller stopped", "AbortError"));
        else handleManagedActorPageHide(false);
        expect(observed.signal?.aborted).toBe(true);
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(managedActorMutationBusySnapshot()).toBe(false);
      } finally {
        configureManagedActorEpoch(null);
        globalThis.fetch = originalFetch;
      }
    },
  );

  test("keeps detached JSON actor-bound and retargets caller aborts after the native drain", async () => {
    const originalFetch = globalThis.fetch;
    const observed: { signal?: AbortSignal | null } = {};
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      observed.signal = init?.signal ?? null;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("15");
      const actorResponse = await managedActorFetch("https://api.example.test/v1/workspaces");
      configureManagedActorEpoch("16");
      expect(observed.signal?.aborted).toBe(false);
      await expect(actorResponse.json()).rejects.toMatchObject({
        name: "AbortError",
      });

      const caller = new AbortController();
      const callerResponse = await managedActorFetch("https://api.example.test/v1/workspaces", {
        signal: caller.signal,
      });
      caller.abort(new DOMException("caller stopped", "AbortError"));
      expect(observed.signal?.aborted).toBe(false);
      await expect(callerResponse.json()).rejects.toMatchObject({
        name: "AbortError",
        message: "caller stopped",
      });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("tracks actor-bound mutations through response-body settlement", async () => {
    const originalFetch = globalThis.fetch;
    const snapshots: boolean[] = [];
    const unsubscribe = subscribeManagedActorMutationBusy(() => {
      snapshots.push(managedActorMutationBusySnapshot());
    });
    globalThis.fetch = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("14");
      const response = await managedActorFetch("https://api.example.test/v1/workspaces", {
        method: "POST",
      });
      expect(managedActorMutationBusySnapshot()).toBe(true);
      await response.json();
      expect(managedActorMutationBusySnapshot()).toBe(false);
      expect(snapshots).toEqual([true, false]);
    } finally {
      unsubscribe();
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("publishes server-signaled actor loss for neutral reconciliation", async () => {
    const originalFetch = globalThis.fetch;
    let invalidations = 0;
    const unsubscribe = subscribeManagedActorInvalidation(() => {
      invalidations += 1;
    });
    globalThis.fetch = (async () =>
      Response.json(
        { error: { details: { managedAuthCode: "actor_change_required" } } },
        { status: 409, headers: { "x-opengeni-actor-state": "changed" } },
      )) as unknown as typeof fetch;
    try {
      configureManagedActorEpoch("15");
      const response = await managedActorFetch("https://api.example.test/v1/access");
      expect(response.status).toBe(409);
      expect(invalidations).toBe(1);
      await response.json();
    } finally {
      unsubscribe();
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
    }
  });

  test("builds access key headers only for configured key modes", () => {
    expect(authHeadersForAccessKey(null)).toEqual({});
    expect(authHeadersForAccessKey("secret")).toEqual({});
    expect(
      authHeadersForAccessKey("secret", {
        mode: "configuredToken",
        headerName: "authorization",
        scheme: "bearer",
      }),
    ).toEqual({ authorization: "Bearer secret" });
    expect(
      authHeadersForAccessKey("secret", {
        mode: "deploymentKey",
        headerName: "x-opengeni-access-key",
      }),
    ).toEqual({ "x-opengeni-access-key": "secret" });
    expect(
      authHeadersForAccessKey("secret", {
        mode: "managedSession",
        session: "cookie",
      }),
    ).toEqual({});
  });

  test("defaults to same-origin API paths for deployed web builds", () => {
    expect(resolveApiBaseUrl(undefined)).toBe("");
    expect(resolveApiBaseUrl("https://opengeni.example.com/")).toBe("https://opengeni.example.com");
  });

  test("matching source-SHA deployment identities never request a reload or write its guard", () => {
    const sourceSha = "a".repeat(40);
    const fakeStorage = {
      getItem: jest.fn(() => null),
      setItem: jest.fn(),
    };
    for (let read = 0; read < 2; read += 1) {
      expect(
        shouldReloadForDeploymentRevision(
          { deploymentRevision: sourceSha },
          sourceSha,
          fakeStorage,
        ),
      ).toBe(false);
    }
    expect(fakeStorage.getItem).not.toHaveBeenCalled();
    expect(fakeStorage.setItem).not.toHaveBeenCalled();
  });

  test("genuinely stale source-SHA bundles still reload once for each API revision", () => {
    const apiSha = "a".repeat(40);
    const staleBundleSha = "b".repeat(40);
    const nextApiSha = "c".repeat(40);
    const storage = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
    };
    expect(
      shouldReloadForDeploymentRevision(
        { deploymentRevision: apiSha },
        staleBundleSha,
        fakeStorage,
      ),
    ).toBe(true);
    expect(storage.get(`opengeni.reloadForRevision:${apiSha}`)).toBe(staleBundleSha);
    expect(
      shouldReloadForDeploymentRevision(
        { deploymentRevision: apiSha },
        staleBundleSha,
        fakeStorage,
      ),
    ).toBe(false);
    expect(
      shouldReloadForDeploymentRevision({ deploymentRevision: apiSha }, apiSha, fakeStorage),
    ).toBe(false);
    expect(shouldReloadForDeploymentRevision({ deploymentRevision: apiSha }, "", fakeStorage)).toBe(
      false,
    );
    expect(storage.size).toBe(1);
    expect(
      shouldReloadForDeploymentRevision({ deploymentRevision: nextApiSha }, apiSha, fakeStorage),
    ).toBe(true);
    expect(storage.get(`opengeni.reloadForRevision:${nextApiSha}`)).toBe(apiSha);
    expect(
      shouldReloadForDeploymentRevision({ deploymentRevision: nextApiSha }, apiSha, fakeStorage),
    ).toBe(false);
  });

  test("reloads once when the API protocol differs from the compiled client", () => {
    const storage = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
    };
    expect(
      shouldReloadForApiContractRevision(
        { apiContractRevision: "next-contract" },
        "current-contract",
        fakeStorage,
      ),
    ).toBe(true);
    expect(
      shouldReloadForApiContractRevision(
        { apiContractRevision: "next-contract" },
        "current-contract",
        fakeStorage,
      ),
    ).toBe(false);
    expect(
      shouldReloadForApiContractRevision(
        { apiContractRevision: "current-contract" },
        "current-contract",
        fakeStorage,
      ),
    ).toBe(false);
  });

  test("sends managed verification resend requests through Better Auth", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{
      input: Parameters<typeof fetch>[0];
      init?: RequestInit;
    }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ input, init });
      return Response.json({ status: true });
    }) as unknown as typeof fetch;

    try {
      await expect(sendVerificationEmail({ email: "user@example.com" })).resolves.toEqual({
        status: true,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const request = requests[0];
    expect(request).toBeDefined();
    expect(String(request!.input)).toBe("/v1/auth/send-verification-email");
    expect(request!.init?.method).toBe("POST");
    expect(request!.init?.credentials).toBe("include");
    expect(JSON.parse(String(request!.init?.body))).toEqual({
      email: "user@example.com",
      callbackURL: "/?auth_event=email_verified",
    });
    expect(new Headers(request!.init?.headers).get("x-opengeni-api-contract")).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );
  });

  test("carries first-touch attribution through email and social sign-up without storage", async () => {
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const assigned: string[] = [];
    const replaced: string[] = [];
    const landing = new URL(
      "https://app.example.test/?mode=signup&utm_source=producthunt&utm_campaign=launch&ref=producthunt&utm_content=bad%3Cscript%3E",
    );
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: Object.assign(landing, { assign: (url: string) => assigned.push(url) }),
        history: {
          state: null,
          replaceState: (_: unknown, __: string, url: string) => replaced.push(url),
        },
      },
    });
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=s" });
    }) as unknown as typeof fetch;
    try {
      resetSignupAttributionForTests();
      retainSignupAttribution(window);
      // Only one-shot markers are consumed from the URL; campaign values stay.
      expect(replaced).toEqual([]);
      await signUpEmail({ name: "Human", email: "human@example.test", password: "secret-123" });
      await startManagedSocialSignIn("google");
    } finally {
      resetSignupAttributionForTests();
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
    }
    const attribution = { utmSource: "producthunt", utmCampaign: "launch", ref: "producthunt" };
    const returnQuery = "utm_source=producthunt&utm_campaign=launch&ref=producthunt";
    expect(bodies[0]).toEqual({
      name: "Human",
      email: "human@example.test",
      password: "secret-123",
      callbackURL: `/?${returnQuery}&auth_event=email_verified`,
      opengeniAttribution: attribution,
    });
    expect(bodies[1]).toEqual({
      provider: "google",
      callbackURL: `https://app.example.test/?${returnQuery}&auth_event=google_signin`,
      errorCallbackURL: `https://app.example.test/?${returnQuery}`,
      newUserCallbackURL: `https://app.example.test/?${returnQuery}&auth_event=google_signup`,
      disableRedirect: true,
      additionalData: { opengeniAttribution: attribution },
    });
    expect(assigned).toEqual(["https://accounts.google.com/o/oauth2/v2/auth?state=s"]);
  });

  test("signing in from the agent sign-in page returns there, keeping the pending sign-in", async () => {
    const originalFetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const authorize = "/oauth/authorize?client_id=c&state=s";
    const page = new URL(
      `https://app.example.test/connect-agent?authorize=${encodeURIComponent(authorize)}`,
    );
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: Object.assign(page, { assign: () => undefined }),
        history: { state: null, replaceState: () => undefined },
      },
    });
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ url: "https://github.com/login/oauth/authorize?state=s" });
    }) as unknown as typeof fetch;
    try {
      resetSignupAttributionForTests();
      await signUpEmail({ name: "Human", email: "human@example.test", password: "secret-123" });
      await startManagedSocialSignIn("github");
    } finally {
      resetSignupAttributionForTests();
      globalThis.fetch = originalFetch;
      if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
    }
    for (const value of [
      bodies[0]!.callbackURL,
      bodies[1]!.callbackURL,
      bodies[1]!.errorCallbackURL,
      bodies[1]!.newUserCallbackURL,
    ]) {
      const url = new URL(String(value), "https://app.example.test");
      expect(url.pathname).toBe("/connect-agent");
      expect(url.searchParams.get("authorize")).toBe(authorize);
    }
  });

  test("sends the exact API contract revision on product-owned auth mutations", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{
      input: Parameters<typeof fetch>[0];
      init?: RequestInit;
    }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ input, init });
      return Response.json({
        status: "complete",
        organizationId: crypto.randomUUID(),
        personalWorkspaceId: crypto.randomUUID(),
      });
    }) as unknown as typeof fetch;

    try {
      await completeSelfServiceOrganizationSetup({
        organizationName: "Northwind Research",
        operationId: crypto.randomUUID(),
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(String(requests[0]!.input)).toBe("/v1/auth/organization-onboarding");
    expect(new Headers(requests[0]!.init?.headers).get("x-opengeni-api-contract")).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );
  });

  test("preserves signup verification codes and messages from API admission envelopes", async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const [status, code, message] of [
        [403, "SIGNUP_CHALLENGE_REQUIRED", "Complete the signup verification."],
        [503, "SIGNUP_CHALLENGE_UNAVAILABLE", "Verification is unavailable. Please try again."],
      ] as const) {
        globalThis.fetch = (async () =>
          Response.json(
            {
              error: {
                status,
                code: status === 503 ? "upstream_unavailable" : "forbidden",
                message,
                retryable: status === 503,
                details: { managedAuthCode: code },
              },
            },
            { status },
          )) as unknown as typeof fetch;
        await expect(
          signUpEmail({
            name: "Human",
            email: "human@example.test",
            password: "long-password-123",
          }),
        ).rejects.toMatchObject({ status, code, message, field: null });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("parses Better Auth failures into structured errors without raw JSON prefixes", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json(
        {
          message: "[body.email] Invalid email address",
          code: "VALIDATION_ERROR",
        },
        { status: 400 },
      )) as unknown as typeof fetch;

    try {
      await signInEmail({ email: "invalid", password: "password" });
      throw new Error("Expected sign-in to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(AuthApiError);
      expect(error).toMatchObject({
        status: 400,
        code: "VALIDATION_ERROR",
        field: "email",
        message: "Invalid email address",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("sends the API contract header on managed-session mutations", async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{
      input: Parameters<typeof fetch>[0];
      init?: RequestInit;
    }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ input, init });
      return Response.json({
        status: "completed",
        attemptId: "attempt-id",
        outcome: "reset",
        overview: null,
      });
    }) as unknown as typeof fetch;

    try {
      await expect(
        redeemCodexResetCredit("workspace-id", "account-id", {
          attemptId: "attempt-id",
          creditId: "credit-id",
          confirmationToken: "confirmation-token",
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      ).resolves.toMatchObject({ status: "completed", outcome: "reset" });
    } finally {
      globalThis.fetch = originalFetch;
    }

    const request = requests[0];
    expect(request).toBeDefined();
    expect(String(request!.input)).toBe(
      "/v1/workspaces/workspace-id/codex/accounts/account-id/reset-credits/redeem",
    );
    expect(request!.init?.credentials).toBe("include");
    expect(new Headers(request!.init?.headers).get("x-opengeni-api-contract")).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );
    expect(new Headers(request!.init?.headers).get("authorization")).toBeNull();
    expect(new Headers(request!.init?.headers).get("x-opengeni-access-key")).toBeNull();
  });
});

// The streaming/reconnect/replay logic itself lives in @opengeni/sdk and is
// tested there; here we pin the console-specific wiring (auth headers +
// cookies on every SDK request, canonical workspace routes).
describe("createOpenGeniClient", () => {
  function installTestLocalStorage(): () => void {
    const store = new Map<string, string>();
    const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
    });
    return () => {
      if (original) {
        Object.defineProperty(globalThis, "localStorage", original);
      } else {
        delete (globalThis as Record<string, unknown>)["localStorage"];
      }
    };
  }

  test("remembers whether the last configuration used managed sign-in", async () => {
    const restoreLocalStorage = installTestLocalStorage();
    const originalFetch = globalThis.fetch;
    let mode = "managedSession";
    globalThis.fetch = (async () =>
      Response.json({
        apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        deploymentRevision: "",
        auth: { mode },
      })) as unknown as typeof fetch;
    try {
      expect(managedSignInExpected()).toBe(false);
      await fetchClientConfig();
      expect(managedSignInExpected()).toBe(true);
      mode = "none";
      await fetchClientConfig();
      expect(managedSignInExpected()).toBe(false);

      // Full or refused storage only costs the head start.
      localStorage.setItem = () => {
        throw new DOMException("Full", "QuotaExceededError");
      };
      mode = "managedSession";
      expect((await fetchClientConfig()).auth.mode).toBe("managedSession");
      expect(managedSignInExpected()).toBe(false);
    } finally {
      restoreLocalStorage();
      globalThis.fetch = originalFetch;
      configureClientAuth({ mode: "none" });
    }
  });

  test("routes SDK calls through canonical workspace paths with cookies and access-key headers", async () => {
    const restoreLocalStorage = installTestLocalStorage();
    const originalFetch = globalThis.fetch;
    const requests: Array<{
      input: Parameters<typeof fetch>[0];
      init?: RequestInit;
    }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ input, init });
      return Response.json([]);
    }) as unknown as typeof fetch;
    configureClientAuth({
      mode: "deploymentKey",
      headerName: "x-opengeni-access-key",
    });
    setStoredAccessKey("secret-key");

    try {
      const client = createOpenGeniClient();
      await expect(client.listSessions("workspace-id", { limit: 25 })).resolves.toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      clearStoredAccessKey();
      configureClientAuth({ mode: "none" });
      restoreLocalStorage();
    }

    const request = requests[0];
    expect(request).toBeDefined();
    expect(String(request!.input)).toBe("/v1/workspaces/workspace-id/sessions?limit=25");
    expect(request!.init?.credentials).toBe("include");
    expect(new Headers(request!.init?.headers).get("x-opengeni-access-key")).toBe("secret-key");
    expect(new Headers(request!.init?.headers).get("x-opengeni-api-contract")).toBe(
      OPENGENI_API_CONTRACT_REVISION,
    );
  });

  test("reads the access key at request time, not at client construction", async () => {
    const restoreLocalStorage = installTestLocalStorage();
    const originalFetch = globalThis.fetch;
    const seenKeys: Array<string | null> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seenKeys.push(new Headers(init?.headers).get("x-opengeni-access-key"));
      return Response.json([]);
    }) as unknown as typeof fetch;
    configureClientAuth({
      mode: "deploymentKey",
      headerName: "x-opengeni-access-key",
    });

    try {
      const client = createOpenGeniClient();
      setStoredAccessKey("first-key");
      await client.listSessions("workspace-id");
      setStoredAccessKey("second-key");
      await client.listSessions("workspace-id");
    } finally {
      globalThis.fetch = originalFetch;
      clearStoredAccessKey();
      configureClientAuth({ mode: "none" });
      restoreLocalStorage();
    }

    expect(seenKeys).toEqual(["first-key", "second-key"]);
  });

  test("permanently invalidates an old actor client before another native request", async () => {
    const restoreLocalStorage = installTestLocalStorage();
    const originalFetch = globalThis.fetch;
    const actorEpochs: Array<string | null> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      actorEpochs.push(new Headers(init?.headers).get("x-opengeni-actor-epoch"));
      return Response.json([]);
    }) as unknown as typeof fetch;
    configureClientAuth({ mode: "managedSession", session: "cookie" });

    try {
      configureManagedActorEpoch("same-human-binding-a");
      const oldClient = createOpenGeniClient();
      await expect(oldClient.listSessions("workspace-id")).resolves.toEqual([]);

      configureManagedActorEpoch("same-human-binding-b");
      await expect(oldClient.listSessions("workspace-id")).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(actorEpochs).toEqual(["same-human-binding-a"]);

      const nextClient = createOpenGeniClient();
      await expect(nextClient.listSessions("workspace-id")).resolves.toEqual([]);
      expect(actorEpochs).toEqual(["same-human-binding-a", "same-human-binding-b"]);
    } finally {
      configureManagedActorEpoch(null);
      configureClientAuth({ mode: "none" });
      globalThis.fetch = originalFetch;
      restoreLocalStorage();
    }
  });

  test("preserves credential-free signed object-storage uploads", async () => {
    const restoreLocalStorage = installTestLocalStorage();
    const originalFetch = globalThis.fetch;
    const requests: Array<{
      input: Parameters<typeof fetch>[0];
      init?: RequestInit;
    }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ input, init });
      const url = String(input);
      if (url.endsWith("/files/uploads")) {
        return Response.json(
          {
            fileId: "55555555-5555-4555-8555-555555555555",
            uploadId: "66666666-6666-4666-8666-666666666666",
            putUrl: "https://storage.example.test/container/file.txt?sig=opaque",
            requiredHeaders: { "content-type": "text/plain" },
            expiresAt: "2026-08-01T12:00:00.000Z",
            maxSizeBytes: 1024,
          },
          { status: 201 },
        );
      }
      if (url.startsWith("https://storage.example.test/")) {
        return new Response(null, { status: 201 });
      }
      if (url.endsWith("/files/uploads/66666666-6666-4666-8666-666666666666/complete")) {
        return Response.json({
          file: {
            id: "55555555-5555-4555-8555-555555555555",
            status: "ready",
            filename: "file.txt",
          },
        });
      }
      throw new Error(`unexpected request: ${url}`);
    }) as unknown as typeof fetch;

    try {
      configureManagedActorEpoch("11");
      const client = createOpenGeniClient();
      await client.uploadFile("workspace-id", {
        filename: "file.txt",
        contentType: "text/plain",
        data: "hello",
      });
    } finally {
      configureManagedActorEpoch(null);
      globalThis.fetch = originalFetch;
      restoreLocalStorage();
    }

    expect(requests).toHaveLength(3);
    expect(requests[0]!.init?.credentials).toBe("include");
    expect(requests[1]!.init?.credentials).toBe("omit");
    expect(requests[2]!.init?.credentials).toBe("include");
    expect(new Headers(requests[0]!.init?.headers).get("x-opengeni-actor-epoch")).toBe("11");
    expect(new Headers(requests[1]!.init?.headers).has("x-opengeni-actor-epoch")).toBe(false);
    expect(new Headers(requests[2]!.init?.headers).get("x-opengeni-actor-epoch")).toBe("11");
  });
});
