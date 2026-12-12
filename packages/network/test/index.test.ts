import { describe, expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import {
  DestinationPolicyError,
  isNonPublicAddress,
  pinnedFetch,
  readResponseBodyBounded,
  readResponseJsonBounded,
  RequestDeadlineError,
  resolvePinnedDestination,
  ResponseBodyLimitError,
  validateHttpUrl,
  type DispatcherLifecycle,
  type DnsAddress,
  type OutboundNetworkSettings,
} from "../src";

const production: OutboundNetworkSettings = {
  environment: "production",
  integrationsAllowPrivateNetworkTargets: false,
};

const testEscape: OutboundNetworkSettings = {
  environment: "test",
  integrationsAllowPrivateNetworkTargets: false,
};

describe("DNS-pinned outbound transport", () => {
  test.each([
    ["ENOTFOUND", "dns_not_found"],
    ["EAI_AGAIN", "dns_failed"],
  ] as const)(
    "separates DNS lookup result %s without leaking its message",
    async (code, reason) => {
      await expect(
        resolvePinnedDestination("https://example.test/mcp", production, {
          dnsLookup: async () => {
            throw Object.assign(new Error("private resolver diagnostic"), { code });
          },
        }),
      ).rejects.toMatchObject({ reason });
    },
  );

  test("a destination with DNS retry delays survives a failed or empty lookup", async () => {
    for (const failure of [
      () => {
        throw Object.assign(new Error("resolver timeout"), { code: "EAI_AGAIN" });
      },
      () => {
        throw Object.assign(new Error("record briefly missing"), { code: "ENOTFOUND" });
      },
      () => [] as DnsAddress[],
    ]) {
      let lookups = 0;
      const destination = await resolvePinnedDestination(
        "https://internal.example.test/",
        production,
        {
          dnsRetryDelaysMs: [1, 1],
          dnsLookup: async () => {
            lookups += 1;
            if (lookups === 1) return failure();
            return [{ address: "1.1.1.1", family: 4 }];
          },
        },
      );
      expect(destination.addresses).toEqual([{ address: "1.1.1.1", family: 4 }]);
      expect(lookups).toBe(2);
    }
  });

  test("DNS retries are bounded, opt-in and never retry an invalid answer", async () => {
    let lookups = 0;
    const failing = async (): Promise<DnsAddress[]> => {
      lookups += 1;
      throw Object.assign(new Error("resolver timeout"), { code: "EAI_AGAIN" });
    };
    // A persistent failure still refuses with the same reason after the bound.
    await expect(
      resolvePinnedDestination("https://internal.example.test/", production, {
        dnsRetryDelaysMs: [1, 1, 1],
        dnsLookup: failing,
      }),
    ).rejects.toMatchObject({ reason: "dns_failed" });
    expect(lookups).toBe(4);
    lookups = 0;
    await expect(
      resolvePinnedDestination("https://internal.example.test/", production, {
        dnsRetryDelaysMs: [1],
        dnsLookup: async () => {
          lookups += 1;
          return [];
        },
      }),
    ).rejects.toMatchObject({ reason: "dns_empty" });
    expect(lookups).toBe(2);
    // Without retry delays a destination is looked up exactly once.
    lookups = 0;
    await expect(
      resolvePinnedDestination("https://example.test/", production, { dnsLookup: failing }),
    ).rejects.toMatchObject({ reason: "dns_failed" });
    expect(lookups).toBe(1);
    lookups = 0;
    await expect(
      resolvePinnedDestination("https://internal.example.test/", production, {
        dnsRetryDelaysMs: [1, 1],
        dnsLookup: async () => {
          lookups += 1;
          throw new DestinationPolicyError("invalid_dns_answer", "bad answer");
        },
      }),
    ).rejects.toMatchObject({ reason: "invalid_dns_answer" });
    expect(lookups).toBe(1);
  });

  test("an aborted request stops waiting for a DNS retry", async () => {
    const controller = new AbortController();
    const reason = new Error("request cancelled");
    let lookups = 0;
    const pending = resolvePinnedDestination("https://internal.example.test/", production, {
      dnsRetryDelaysMs: [60_000],
      signal: controller.signal,
      dnsLookup: async () => {
        lookups += 1;
        throw Object.assign(new Error("resolver timeout"), { code: "EAI_AGAIN" });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(lookups).toBe(1);
  });

  test.each([
    ["IPv4 marked as IPv6", { address: "1.1.1.1", family: 6 }],
    ["IPv6 marked as IPv4", { address: "2606:4700:4700::1111", family: 4 }],
    ["malformed address", { address: "not-an-ip", family: 4 }],
    ["unknown numeric family", { address: "1.1.1.1", family: 0 }],
    ["non-numeric family", { address: "1.1.1.1", family: "4" }],
  ] as const)("rejects %s DNS answers without relabeling them", async (_label, answer) => {
    await expect(
      resolvePinnedDestination("https://invalid-answer.example.test/", production, {
        dnsLookup: async () => [answer] as unknown as DnsAddress[],
      }),
    ).rejects.toMatchObject<Partial<DestinationPolicyError>>({
      reason: "invalid_dns_answer",
    });
  });

  test("rejects a malformed runtime answer before any fetch or dispatcher is created", async () => {
    let fetchCalls = 0;
    let agentCalls = 0;
    await expect(
      pinnedFetch("https://invalid-runtime-answer.example.test/", undefined, production, {
        dnsLookup: async () => [{ address: "8.8.8.8", family: 6 }] as unknown as DnsAddress[],
        agentFactory: () => {
          agentCalls += 1;
          return fakeDispatcher();
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("unexpected");
        },
      }),
    ).rejects.toMatchObject<Partial<DestinationPolicyError>>({
      reason: "invalid_dns_answer",
    });
    expect(fetchCalls).toBe(0);
    expect(agentCalls).toBe(0);
  });

  test("rejects a public-then-private DNS answer before the request implementation", async () => {
    let fetchCalls = 0;
    let agentCalls = 0;
    const requestHeaders = new Headers({ authorization: "Bearer secret" });
    const requestBody = "client_secret=secret&refresh_token=refresh";

    await expect(
      pinnedFetch(
        "https://rebind.example.test/token",
        { method: "POST", headers: requestHeaders, body: requestBody },
        production,
        {
          dnsLookup: async () => [
            { address: "1.1.1.1", family: 4 },
            { address: "127.0.0.1", family: 4 },
          ],
          agentFactory: () => {
            agentCalls += 1;
            return fakeDispatcher();
          },
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response("unexpected");
          },
        },
      ),
    ).rejects.toMatchObject<Partial<DestinationPolicyError>>({
      reason: "private_or_special_use",
    });

    expect(fetchCalls).toBe(0);
    expect(agentCalls).toBe(0);
    // The rejected request never reaches a request implementation carrying any
    // Authorization/client_secret/refresh_token material.
    expect(JSON.stringify(requestHeaders) + requestBody).toContain("secret");
  });

  test("classifies IPv4, IPv6, and mapped-address special-use matrices", () => {
    for (const address of [
      "0.0.0.0",
      "10.12.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.31.255.255",
      "192.0.0.9",
      "192.0.2.1",
      "192.31.196.1",
      "192.52.193.1",
      "192.88.99.1",
      "192.168.1.1",
      "192.175.48.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "64:ff9b:1::a00:1",
      "fc00::1",
      "fe80::1",
      "fec0::1",
      "feff::1",
      "ff02::1",
      "2001:1::1",
      "2001:2::1",
      "2001:db8::1",
      "2001::1",
      "2002::1",
      "2620:4f:8000::1",
      "3ffe::1",
      "5f00::1",
      "4000::1",
      "6000::1",
      "64:ff9b::1",
    ]) {
      expect(isNonPublicAddress(address)).toBe(true);
    }
    for (const address of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) {
      expect(isNonPublicAddress(address)).toBe(false);
    }
  });

  test("keeps special-purpose prefix boundaries fail closed without rejecting adjacent public space", () => {
    for (const [inside, outside] of [
      ["192.31.196.255", "192.31.197.0"],
      ["192.52.193.255", "192.52.194.0"],
      ["192.175.48.255", "192.175.49.0"],
      ["2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", "2001:200::"],
      ["2620:4f:8000:ffff:ffff:ffff:ffff:ffff", "2620:4f:8001::"],
      ["3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff", "3ffd::"],
    ] as const) {
      expect(isNonPublicAddress(inside)).toBe(true);
      expect(isNonPublicAddress(outside)).toBe(false);
    }
  });

  test("keeps the local/test escape explicit while still using the supplied address", async () => {
    const addresses: DnsAddress[][] = [];
    let fetchCalls = 0;
    const response = await pinnedFetch("https://local.example.test/mcp", undefined, testEscape, {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      agentFactory: (pinned) => {
        addresses.push([...pinned]);
        return fakeDispatcher();
      },
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("allowed");
      },
    });

    expect(await response.text()).toBe("allowed");
    expect(fetchCalls).toBe(1);
    expect(addresses).toEqual([[{ address: "127.0.0.1", family: 4 }]]);
  });

  test("prefers IPv4 while retaining the complete vetted dual-stack answer", async () => {
    const pinned: DnsAddress[][] = [];
    const response = await pinnedFetch(
      "https://dual-stack.example.test/mcp",
      undefined,
      production,
      {
        dnsLookup: async () => [
          { address: "2606:4700:3032::6815:3c7a", family: 6 },
          { address: "104.21.60.122", family: 4 },
          { address: "2606:4700:3035::ac43:c447", family: 6 },
          { address: "172.67.196.71", family: 4 },
        ],
        agentFactory: (addresses) => {
          pinned.push([...addresses]);
          return fakeDispatcher();
        },
        fetchImpl: async () => new Response("connected"),
      },
    );

    expect(await response.text()).toBe("connected");
    expect(pinned).toEqual([
      [
        { address: "104.21.60.122", family: 4 },
        { address: "172.67.196.71", family: 4 },
        { address: "2606:4700:3032::6815:3c7a", family: 6 },
        { address: "2606:4700:3035::ac43:c447", family: 6 },
      ],
    ]);
  });

  test("re-pins each redirect hop independently", async () => {
    const lookedUp: string[] = [];
    const pinned: string[][] = [];
    const responseFor = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      expect(init?.redirect).toBe("manual");
      return url.hostname === "first.example.test"
        ? new Response(null, { status: 302, headers: { location: "https://second.example.test/" } })
        : new Response("second");
    };
    const dnsLookup = async (hostname: string): Promise<readonly DnsAddress[]> => {
      lookedUp.push(hostname);
      return hostname === "first.example.test"
        ? [{ address: "1.1.1.1", family: 4 }]
        : [{ address: "8.8.8.8", family: 4 }];
    };

    const first = await pinnedFetch(
      "https://first.example.test/",
      { headers: { accept: "application/json" } },
      production,
      {
        dnsLookup,
        agentFactory: (addresses) => {
          pinned.push(addresses.map((entry) => entry.address));
          return fakeDispatcher();
        },
        fetchImpl: responseFor,
      },
    );
    expect(first.status).toBe(302);
    await first.body?.cancel();

    const second = await pinnedFetch(
      "https://second.example.test/",
      { headers: { accept: "application/json" } },
      production,
      {
        dnsLookup,
        agentFactory: (addresses) => {
          pinned.push(addresses.map((entry) => entry.address));
          return fakeDispatcher();
        },
        fetchImpl: responseFor,
      },
    );
    expect(await second.text()).toBe("second");
    expect(lookedUp).toEqual(["first.example.test", "second.example.test"]);
    expect(pinned).toEqual([["1.1.1.1"], ["8.8.8.8"]]);
  });

  test("pins the actual Undici connection and never resolves again after fetch begins", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("pinned"),
    });
    let lookupCalls = 0;
    try {
      const response = await pinnedFetch(
        `http://rebinding.example.test:${server.port}/`,
        undefined,
        testEscape,
        {
          dnsLookup: async () => {
            lookupCalls += 1;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        },
      );
      expect(await response.text()).toBe("pinned");
      expect(lookupCalls).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("identifies the default pinned client and preserves Request and init user agents", async () => {
    const received: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const userAgent = request.headers.get("user-agent");
        received.push(userAgent);
        return new Response("metadata", { status: userAgent ? 200 : 403 });
      },
    });
    const url = `http://identified-client.example.test:${server.port}/metadata`;
    const options = { dnsLookup: async () => [{ address: "127.0.0.1", family: 4 as const }] };
    try {
      const defaultResponse = await pinnedFetch(url, undefined, testEscape, options);
      expect(defaultResponse.status).toBe(200);
      await defaultResponse.body?.cancel();
      const request = new Request(url, { headers: { "User-Agent": "ExampleClient/2" } });
      const requestResponse = await pinnedFetch(request, undefined, testEscape, options);
      await requestResponse.body?.cancel();
      const overrideResponse = await pinnedFetch(
        request,
        { headers: { "User-Agent": "ExampleOverride/3" } },
        testEscape,
        options,
      );
      await overrideResponse.body?.cancel();
      expect(received).toEqual(["Opengeni", "ExampleClient/2", "ExampleOverride/3"]);
    } finally {
      server.stop(true);
    }
  });

  test("reads a chunked response through the pinned Undici request adapter", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"resource":'));
              controller.enqueue(new TextEncoder().encode('"https://example.test/mcp"}'));
              controller.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    try {
      const response = await pinnedFetch(
        `http://chunked.example.test:${server.port}/metadata`,
        undefined,
        testEscape,
        {
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        },
      );
      expect(await readResponseJsonBounded(response, 1024, "chunked metadata")).toEqual({
        resource: "https://example.test/mcp",
      });
    } finally {
      server.stop(true);
    }
  });

  test("preserves method, headers, and body through the pinned request adapter", async () => {
    let received: { method: string; contentType: string | null; body: string } | null = null;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        received = {
          method: request.method,
          contentType: request.headers.get("content-type"),
          body: await request.text(),
        };
        return Response.json({ registered: true });
      },
    });
    try {
      const response = await pinnedFetch(
        `http://registration.example.test:${server.port}/clients`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"client_name":"Opengeni"}',
        },
        testEscape,
        {
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        },
      );
      expect(await readResponseJsonBounded(response, 1024, "registration response")).toEqual({
        registered: true,
      });
      expect(received).toEqual({
        method: "POST",
        contentType: "application/json",
        body: '{"client_name":"Opengeni"}',
      });
    } finally {
      server.stop(true);
    }
  });

  test("omits a non-Fetch-compatible extension header without losing the response", async () => {
    let acceptedSocket: Socket | undefined;
    const server = createServer((socket) => {
      acceptedSocket = socket;
      socket.end(
        Buffer.from(
          "HTTP/1.1 200 OK\r\n" +
            "Content-Type: video/mp4\r\n" +
            "Content-Length: 4\r\n" +
            'X-Tos-Expiration: expiry-date="Sat, 06 Feb 2027 16:00:00 GMT", rule-id="180day\u81ea\u52a8\u6e05\u7406"\r\n' +
            "Connection: close\r\n\r\n" +
            "test",
          "utf8",
        ),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    try {
      const response = await pinnedFetch(
        `http://video-output.example.test:${address.port}/video.mp4`,
        undefined,
        testEscape,
        {
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        },
      );
      expect(response.headers.get("content-type")).toBe("video/mp4");
      expect(response.headers.get("content-length")).toBe("4");
      expect(response.headers.get("x-tos-expiration")).toBeNull();
      expect(await response.text()).toBe("test");
    } finally {
      // Bun 1.4 can retain the accepted half-closed node:net socket after this
      // deliberately non-Fetch-compatible raw header. The response assertions
      // above cover the transport contract; force the fixture socket closed so
      // server.close() does not turn that runtime compatibility quirk into a
      // 30-second unit-test leak.
      acceptedSocket?.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("serializes URLSearchParams with Fetch-compatible form semantics", async () => {
    let received: { contentType: string | null; body: string } | null = null;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        received = {
          contentType: request.headers.get("content-type"),
          body: await request.text(),
        };
        return Response.json({ exchanged: true });
      },
    });
    try {
      const response = await pinnedFetch(
        `http://token.example.test:${server.port}/oauth/token`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: "abc 123",
            grant_type: "authorization_code",
          }),
        },
        testEscape,
        {
          dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        },
      );
      expect(await readResponseJsonBounded(response, 1024, "token response")).toEqual({
        exchanged: true,
      });
      expect(received).toEqual({
        contentType: "application/x-www-form-urlencoded",
        body: "code=abc+123&grant_type=authorization_code",
      });
    } finally {
      server.stop(true);
    }
  });

  test("closes after body completion and destroys after cancel or stream error", async () => {
    const completed = lifecycle();
    const sourceResponse = new Response("complete");
    const completedResponse = await pinnedFetch("https://1.1.1.1/complete", undefined, production, {
      agentFactory: () => completed.dispatcher,
      fetchImpl: async () => sourceResponse,
    });
    expect(await completedResponse.text()).toBe("complete");
    expect(sourceResponse.body?.locked).toBe(false);
    expect(completed.closed).toBe(1);
    expect(completed.destroyed).toBe(0);

    const cancelled = lifecycle();
    const cancelledResponse = await pinnedFetch("https://1.1.1.1/cancel", undefined, production, {
      agentFactory: () => cancelled.dispatcher,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            pull() {
              // Intentionally left pending until the consumer cancels.
            },
          }),
        ),
    });
    await cancelledResponse.body?.cancel("test cancel");
    expect(cancelled.closed).toBe(0);
    expect(cancelled.destroyed).toBe(1);

    const failed = lifecycle();
    const failedResponse = await pinnedFetch("https://1.1.1.1/error", undefined, production, {
      agentFactory: () => failed.dispatcher,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error("stream failed"));
            },
          }),
        ),
    });
    await expect(failedResponse.text()).rejects.toThrow("stream failed");
    expect(failed.closed).toBe(0);
    expect(failed.destroyed).toBe(1);

    const fetchFailed = lifecycle();
    await expect(
      pinnedFetch("https://1.1.1.1/fetch-failure", undefined, production, {
        agentFactory: () => fetchFailed.dispatcher,
        fetchImpl: async () => {
          throw new Error("request failed");
        },
      }),
    ).rejects.toThrow("request failed");
    expect(fetchFailed.closed).toBe(0);
    expect(fetchFailed.destroyed).toBe(1);
  });

  test("body completion bounds a stalled graceful close and destroys the dispatcher", async () => {
    let destroyed = 0;
    const response = await pinnedFetch("https://1.1.1.1/oauth-metadata", undefined, production, {
      agentFactory: () => ({
        close: () => new Promise<void>(() => undefined),
        destroy: () => {
          destroyed += 1;
        },
      }),
      fetchImpl: async () =>
        new Response('{"issuer":"https://issuer.example.test"}', {
          headers: { "content-type": "application/json" },
        }),
    });

    expect(await response.json()).toEqual({ issuer: "https://issuer.example.test" });
    expect(destroyed).toBe(1);
  });
});

describe("bounded response readers", () => {
  test("accepts an exact declared and streamed limit", async () => {
    const response = new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-length": "3" },
    });
    expect([...(await readResponseBodyBounded(response, 3, "OAuth response"))]).toEqual([1, 2, 3]);
  });

  test("rejects a declared body above the limit before consuming it", async () => {
    const response = new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { "content-length": "4" },
    });
    await expect(readResponseBodyBounded(response, 3, "OAuth response")).rejects.toMatchObject<
      Partial<ResponseBodyLimitError>
    >({
      reason: "declared_length",
      actualBytes: 4,
      maxBytes: 3,
    });
  });

  test("rejects the first streamed byte beyond the limit and cleans a pinned dispatcher", async () => {
    const state = lifecycle();
    const response = await pinnedFetch("https://1.1.1.1/oversized", undefined, production, {
      agentFactory: () => state.dispatcher,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.enqueue(new Uint8Array([4]));
              controller.close();
            },
          }),
        ),
    });
    await expect(readResponseBodyBounded(response, 3, "OAuth response")).rejects.toMatchObject<
      Partial<ResponseBodyLimitError>
    >({
      reason: "stream_overflow",
      actualBytes: 4,
      maxBytes: 3,
    });
    expect(state.destroyed).toBe(1);
  });

  test("rejects malformed content-length without exposing response content", async () => {
    const response = new Response("provider secret", {
      headers: { "content-length": "not-a-length" },
    });
    await expect(readResponseBodyBounded(response, 32, "OAuth response")).rejects.toMatchObject<
      Partial<ResponseBodyLimitError>
    >({ reason: "invalid_content_length" });
  });

  test("aborts a chunked body that stays below the byte limit but never completes", async () => {
    let cancelled = false;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);

    await expect(
      readResponseBodyBounded(response, 32, "OAuth response", {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(RequestDeadlineError);
    await Bun.sleep(0);
    expect(cancelled).toBe(true);
  });
});

describe("HTTP endpoint validation", () => {
  test("accepts normal HTTPS URLs and canonicalizes them", () => {
    expect(validateHttpUrl("https://login.example.test/authorize")).toBe(
      "https://login.example.test/authorize",
    );
  });

  test.each([
    "javascript:alert(1)",
    "data:text/plain,owned",
    "file:///tmp/owned",
    "https://user:password@example.test/authorize",
    "https://login.example.test/authorize#fragment",
  ])("rejects unsafe endpoint %s", (value) => {
    expect(() => validateHttpUrl(value)).toThrow(DestinationPolicyError);
  });

  test("rejects HTTP by default and allows only explicit loopback HTTP", () => {
    expect(() => validateHttpUrl("http://127.0.0.1:4312/authorize")).toThrow(/must use https/i);
    expect(validateHttpUrl("http://127.0.0.1:4312/authorize", { allowLoopbackHttp: true })).toBe(
      "http://127.0.0.1:4312/authorize",
    );
    expect(() =>
      validateHttpUrl("http://provider.example.test/authorize", { allowLoopbackHttp: true }),
    ).toThrow(/must use https/i);
  });
});

function fakeDispatcher(): DispatcherLifecycle {
  return { close: () => {}, destroy: () => {} };
}

function lifecycle(): {
  dispatcher: DispatcherLifecycle;
  closed: number;
  destroyed: number;
} {
  const state = { closed: 0, destroyed: 0 };
  return {
    get dispatcher() {
      return {
        close: () => {
          state.closed += 1;
        },
        destroy: () => {
          state.destroyed += 1;
        },
      };
    },
    get closed() {
      return state.closed;
    },
    get destroyed() {
      return state.destroyed;
    },
  };
}
