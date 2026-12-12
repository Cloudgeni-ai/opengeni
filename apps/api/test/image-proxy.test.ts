import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import {
  IMAGE_PROXY_MAX_BYTES,
  IMAGE_PROXY_RESPONSE_CSP,
  IMAGE_PROXY_SVG_RESPONSE_CSP,
  createImageProxyTicket,
  readImageProxyTicket,
  registerImageProxyRoutes,
  sniffImage,
  sniffRasterImage,
} from "../src/routes/image-proxy";
import { PublicSetupRateLimiter } from "../src/routes/managed-onboarding";

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
const HTML = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

type Upstream = (url: string, init: RequestInit) => Response | Promise<Response>;

/** Hosts resolve to whatever the test says; the real policy decides which addresses may be used. */
function proxy(
  upstream: Upstream,
  dns: Record<string, string> = {},
  options: {
    limiter?: PublicSetupRateLimiter;
    timeoutMs?: number;
    ticketSecret?: string | null;
    now?: () => number;
  } = {},
) {
  const fetched: Array<{ url: string; headers: Headers }> = [];
  const app = new Hono();
  registerImageProxyRoutes(app, {} as never, {
    subject: async () => "person-1",
    dnsLookup: async (hostname) => {
      const address = dns[hostname] ?? "93.184.216.34";
      return [{ address, family: address.includes(":") ? 6 : 4 }];
    },
    agentFactory: () => ({ close() {}, destroy() {} }) as never,
    fetchImpl: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push({ url, headers: new Headers(init?.headers) });
      return upstream(url, init ?? {});
    },
    ...options,
  });
  const get = (target: string, headers: HeadersInit = {}) =>
    app.request(`http://console.test/v1/image-proxy?url=${encodeURIComponent(target)}`, {
      headers,
    });
  return { app, get, fetched };
}

describe("image proxy", () => {
  test("serves a raster image inert, sniffed by its bytes, without forwarding credentials", async () => {
    const { get, fetched } = proxy(
      () => new Response(PNG, { headers: { "content-type": "text/html", "set-cookie": "a=b" } }),
    );
    const response = await get("https://images.example.com/a.png", { cookie: "session=secret" });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe(IMAGE_PROXY_RESPONSE_CSP);
    expect(IMAGE_PROXY_RESPONSE_CSP).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="image.png"');
    expect(response.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.headers.get("cookie")).toBeNull();
    expect(fetched[0]!.headers.get("authorization")).toBeNull();
    expect(fetched[0]!.headers.get("referer")).toBeNull();
  });

  test("refuses non-https, credentialed and malformed upstream URLs before any request", async () => {
    const { get, fetched } = proxy(() => new Response(PNG));
    for (const target of [
      "http://images.example.com/a.png",
      "ftp://images.example.com/a.png",
      "https://user:pass@images.example.com/a.png",
      "data:image/png;base64,AAAA",
      "javascript:alert(1)",
      "not a url",
      "",
    ]) {
      expect({ target, status: (await get(target)).status }).toEqual({ target, status: 400 });
    }
    expect(fetched).toHaveLength(0);
  });

  test("never reaches private, loopback, link-local, metadata, CGNAT or IPv6 internal addresses", async () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.5",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fd00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
    ]) {
      const { get, fetched } = proxy(() => new Response(PNG), { "internal.example.com": address });
      const response = await get("https://internal.example.com/a.png");
      expect({ address, status: response.status }).toEqual({ address, status: 403 });
      expect(fetched).toHaveLength(0);
    }
    // A literal address in the URL is checked the same way.
    const literal = proxy(() => new Response(PNG));
    expect((await literal.get("https://169.254.169.254/latest/meta-data")).status).not.toBe(200);
    expect(literal.fetched).toHaveLength(0);
  });

  test("re-checks every redirect hop and caps the number of redirects", async () => {
    const toPrivate = proxy(
      (url) =>
        url.startsWith("https://public.example.com")
          ? new Response(null, {
              status: 302,
              headers: { location: "https://internal.example.com/a.png" },
            })
          : new Response(PNG),
      { "internal.example.com": "10.0.0.7" },
    );
    expect((await toPrivate.get("https://public.example.com/a.png")).status).toBe(403);
    expect(toPrivate.fetched.map((entry) => entry.url)).toEqual([
      "https://public.example.com/a.png",
    ]);

    const toHttp = proxy((url) =>
      url.endsWith("/start")
        ? new Response(null, { status: 301, headers: { location: "http://public.example.com/a" } })
        : new Response(PNG),
    );
    expect((await toHttp.get("https://public.example.com/start")).status).toBe(400);
    expect(toHttp.fetched).toHaveLength(1);

    let hops = 0;
    const loop = proxy(() => {
      hops += 1;
      return new Response(null, {
        status: 307,
        headers: { location: `https://public.example.com/${hops}` },
      });
    });
    expect((await loop.get("https://public.example.com/0")).status).toBe(502);
    expect(loop.fetched).toHaveLength(4);

    const followed = proxy((url) =>
      url.endsWith("/start")
        ? new Response(null, { status: 308, headers: { location: "/final.jpg" } })
        : new Response(JPEG),
    );
    const final = await followed.get("https://public.example.com/start");
    expect(final.status).toBe(200);
    expect(final.headers.get("content-type")).toBe("image/jpeg");
  });

  test("refuses HTML and other non-image bodies whatever their Content-Type says", async () => {
    for (const body of [
      HTML,
      new TextEncoder().encode("GIF"),
      new TextEncoder().encode("<html><svg></svg></html>"),
      new TextEncoder().encode("<!doctype html><svg></svg>"),
    ]) {
      const { get } = proxy(
        () => new Response(body, { headers: { "content-type": "image/svg+xml" } }),
      );
      const response = await get("https://images.example.com/x.svg");
      expect(response.status).toBe(415);
      expect(response.headers.get("content-type") ?? "").not.toContain("image/");
    }
    expect(sniffRasterImage(SVG)).toBeNull();
    expect(sniffRasterImage(PNG)?.contentType).toBe("image/png");
  });

  test("serves SVG logos under a policy that blocks their scripts", async () => {
    const svg = new TextEncoder().encode(
      '\uFEFF<?xml version="1.0"?>\n<!-- logo --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect(sniffImage(svg)?.contentType).toBe("image/svg+xml");
    const { get } = proxy(() => new Response(svg, { headers: { "content-type": "text/plain" } }));
    const response = await get("https://images.example.com/logo.svg");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("content-security-policy")).toBe(IMAGE_PROXY_SVG_RESPONSE_CSP);
    expect(IMAGE_PROXY_SVG_RESPONSE_CSP).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="image.svg"');
  });

  test("caps the size, the time and upstream failures", async () => {
    const huge = new Uint8Array(IMAGE_PROXY_MAX_BYTES + 1);
    huge.set(PNG);
    expect((await proxy(() => new Response(huge)).get("https://images.example.com/a")).status).toBe(
      413,
    );
    expect(
      (await proxy(() => new Response("gone", { status: 404 })).get("https://images.example.com/a"))
        .status,
    ).toBe(502);
    const slow = proxy(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
      {},
      { timeoutMs: 50 },
    );
    expect((await slow.get("https://images.example.com/a")).status).toBe(504);
  });

  test("refuses Authorization headers and rate limits each person", async () => {
    const { get, fetched } = proxy(
      () => new Response(PNG),
      {},
      {
        limiter: new PublicSetupRateLimiter({
          globalCapacity: 100,
          globalRefillPerSecond: 0,
          clientCapacity: 2,
          clientRefillPerSecond: 0,
          maxClientKeys: 10,
        }),
      },
    );
    expect((await get("https://images.example.com/a", { authorization: "Bearer k" })).status).toBe(
      403,
    );
    expect(
      (await get("https://images.example.com/a", { "x-opengeni-access-key": "k" })).status,
    ).toBe(403);
    expect((await get("https://images.example.com/a")).status).toBe(200);
    expect((await get("https://images.example.com/a")).status).toBe(200);
    expect((await get("https://images.example.com/a")).status).toBe(429);
    expect(fetched).toHaveLength(2);
  });

  test("a ticket stands in for the sign-in cookie, only while valid", async () => {
    let now = 1_800_000_000_000;
    const { app } = proxy(() => new Response(PNG), {}, { ticketSecret: "s3cret", now: () => now });
    const issued = await app.request("http://console.test/v1/image-proxy/ticket");
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const { ticket, expiresAt } = (await issued.json()) as { ticket: string; expiresAt: string };
    // At least 12 hours, ending on a 6-hour boundary, so refreshes within a
    // window return the same ticket and image URLs stay cacheable.
    const expiresMs = Date.parse(expiresAt);
    expect(expiresMs).toBeGreaterThanOrEqual(now + 12 * 60 * 60 * 1000);
    expect(expiresMs).toBeLessThan(now + 18 * 60 * 60 * 1000);
    expect(expiresMs % (6 * 60 * 60 * 1000)).toBe(0);
    expect(readImageProxyTicket("s3cret", ticket, now / 1000)).toBe("person-1");
    const later = now;
    now += 60 * 60 * 1000;
    const again = (await (
      await app.request("http://console.test/v1/image-proxy/ticket")
    ).json()) as { ticket: string };
    expect(again.ticket).toBe(ticket);
    now = later;
    const withTicket = (value: string) =>
      app.request(
        `http://console.test/v1/image-proxy?url=${encodeURIComponent("https://images.example.com/a.png")}&ticket=${encodeURIComponent(value)}`,
      );
    expect((await withTicket(ticket)).status).toBe(200);
    for (const bad of [
      createImageProxyTicket("other-secret", "person-1", now / 1000 + 60),
      createImageProxyTicket("s3cret", "person-1", now / 1000 - 1),
      `${ticket}x`,
      `${ticket}.extra`,
      "",
    ]) {
      expect({ bad, status: (await withTicket(bad)).status }).toEqual({ bad, status: 401 });
    }
    // Without a secret there are no tickets.
    const off = proxy(() => new Response(PNG), {}, { ticketSecret: null });
    expect((await off.app.request("http://console.test/v1/image-proxy/ticket")).status).toBe(404);
    expect((await off.get("https://images.example.com/a.png")).status).toBe(200);
  });

  test("turned off, it answers 404 and fetches nothing", async () => {
    const fetched: string[] = [];
    const record = async (input: Parameters<typeof fetch>[0]) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return new Response(PNG);
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = record as unknown as typeof fetch;
    try {
      // With the injected transport every request would be recorded. Without
      // it the transport is undici (the global recorder would not see it), so
      // the 404 there must come before any transport is reached.
      for (const injected of [true, false]) {
        const app = new Hono();
        registerImageProxyRoutes(
          app,
          { settings: testSettings({ remoteImageFetchEnabled: false }) } as never,
          {
            subject: async () => "person-1",
            ticketSecret: "s3cret",
            dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
            agentFactory: () => ({ close() {}, destroy() {} }) as never,
            ...(injected ? { fetchImpl: record } : {}),
          },
        );
        const target = encodeURIComponent("https://images.example.com/a.png");
        const response = await app.request(`http://console.test/v1/image-proxy?url=${target}`, {
          headers: { cookie: "session=secret" },
        });
        expect(response.status).toBe(404);
        expect(await response.text()).toContain("turned off on this deployment");
        // A ticket changes nothing, and neither does a malformed address.
        const issued = await app.request("http://console.test/v1/image-proxy/ticket");
        const { ticket } = (await issued.json()) as { ticket: string };
        expect(
          (
            await app.request(
              `http://console.test/v1/image-proxy?url=${target}&ticket=${encodeURIComponent(ticket)}`,
            )
          ).status,
        ).toBe(404);
        expect((await app.request("http://console.test/v1/image-proxy?url=x")).status).toBe(404);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetched).toEqual([]);
  });

  test("requires a signed-in session in the real app", async () => {
    const app = createApp({
      settings: testSettings({ productAccessMode: "managed" }),
      db: {} as never,
      bus: {} as never,
      workflowClient: {} as never,
      managedAuth: null,
    });
    const response = await app.request(
      `http://localhost/v1/image-proxy?url=${encodeURIComponent("https://images.example.com/a.png")}`,
    );
    expect(response.status).toBe(401);
    // GET only.
    expect([404, 405]).toContain(
      (await app.request("http://localhost/v1/image-proxy?url=x", { method: "POST" })).status,
    );
  });
});
