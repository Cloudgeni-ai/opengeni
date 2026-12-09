import { describe, expect, test } from "bun:test";
import { classifyApiRequest, rateLimitKeys, readBodyCapped } from "../src/api";
import { rateLimitIp } from "../src/client-ip";
import { gatewayConfig, GatewayConfigError } from "../src/env";
import { safeReturnPath } from "../src/return-path";
import { isSameOriginRequest } from "../src/site-context";
import { TEST_SECRET } from "./helpers";

describe("Site API routing", () => {
  test("allows exactly the Site operation allowlist and the tool methods", () => {
    expect(classifyApiRequest("GET", "/_og/api/sessions")).toMatchObject({
      kind: "operation",
      id: "sessions.list",
      suffix: "/sessions",
    });
    expect(classifyApiRequest("GET", "/_og/api")).toMatchObject({
      id: "workspace.get",
      suffix: "",
    });
    expect(classifyApiRequest("GET", "/_og/api/v1/config/client")).toMatchObject({
      id: "config.client",
    });
    expect(classifyApiRequest("GET", "/_og/api/sessions/s_1/events/stream")).toMatchObject({
      stream: true,
    });
    expect(
      classifyApiRequest("POST", "/_og/api/published-artifacts/current/data/write"),
    ).toMatchObject({ id: "data.write" });
    expect(classifyApiRequest("POST", "/_og/api/tools/invoke")).toMatchObject({
      kind: "tool",
      method: "invoke",
    });
  });

  test("refuses everything else before any request is made", () => {
    for (const [method, path] of [
      ["GET", "/_og/api/settings"],
      ["DELETE", "/_og/api/sessions/s_1"],
      ["GET", "/_og/api/tools/catalog"],
      ["POST", "/_og/api/tools/approve"],
      ["GET", "/_og/api/sessions/%2e%2e/x"],
      ["GET", "/_og/api/sessions/../tool-policy"],
      ["GET", "/_og/api/published-artifacts/other-id/data/x"],
      ["GET", "/_og/apix"],
      ["GET", "/_og/api/v1/workspaces/site-host/sessions"],
      ["POST", "/_og/api/sessions/s_1/tool-policy"],
    ] as const)
      expect(classifyApiRequest(method, path)).toBeNull();
  });

  test("rate limits always key the client IP, and the visitor too when known", () => {
    expect(rateLimitKeys({ hostname: "a-site.x.test", visitor: "v", clientIp: "1.2.3.4" })).toEqual(
      ["api:ip:a-site.x.test:1.2.3.4", "api:v:a-site.x.test:v"],
    );
    expect(
      rateLimitKeys({ hostname: "a-site.x.test", visitor: null, clientIp: "1.2.3.4" }, "report"),
    ).toEqual(["report:ip:a-site.x.test:1.2.3.4"]);
  });

  test("IPv6 clients are limited per /64, IPv4 clients per address", () => {
    expect(rateLimitIp("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitIp("")).toBe("unknown");
    for (const ip of [
      "2001:db8:1:2::1",
      "2001:0db8:0001:0002:ffff:ffff:ffff:ffff",
      "2001:DB8:1:2:3:4:5:6",
      "2001:db8:1:2::1%eth0",
    ])
      expect(rateLimitIp(ip)).toBe("2001:db8:1:2::/64");
    expect(rateLimitIp("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(rateLimitIp("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIp("::ffff:198.51.100.9")).toBe("198.51.100.9");
    expect(rateLimitIp("::ffff:c633:6409")).toBe("198.51.100.9");
    expect(rateLimitIp("2001:db8::1:2:3:4:5:6:7")).toBe("2001:db8::1:2:3:4:5:6:7");
    expect(
      rateLimitKeys({ hostname: "a-site.x.test", visitor: null, clientIp: "2001:db8:1:2::9" }),
    ).toEqual(["api:ip:a-site.x.test:2001:db8:1:2::/64"]);
  });

  test("bodies are capped", async () => {
    const small = new Request("https://x.test/", { method: "POST", body: "12345" });
    expect(await readBodyCapped(small, 10)).toEqual(new TextEncoder().encode("12345"));
    const large = new Request("https://x.test/", { method: "POST", body: "x".repeat(11) });
    expect(await readBodyCapped(large, 10)).toBe("too_large");
  });

  test("same-origin proof uses Origin, then Fetch Metadata", () => {
    const origin = "https://a-site.sites.test";
    const make = (headers: Record<string, string>) =>
      new Request(`${origin}/_og/api/sessions`, { headers });
    expect(isSameOriginRequest(make({ origin }), origin)).toBe(true);
    expect(isSameOriginRequest(make({ origin: "null" }), origin)).toBe(false);
    expect(isSameOriginRequest(make({ origin: "https://evil.test" }), origin)).toBe(false);
    expect(isSameOriginRequest(make({ "sec-fetch-site": "same-origin" }), origin)).toBe(true);
    expect(isSameOriginRequest(make({ "sec-fetch-site": "cross-site" }), origin)).toBe(false);
    expect(isSameOriginRequest(make({}), origin)).toBe(false);
  });
});

describe("return paths", () => {
  test("accept same-origin relative paths only", () => {
    expect(safeReturnPath("/")).toBe("/");
    expect(safeReturnPath("/dash?tab=2")).toBe("/dash?tab=2");
    expect(safeReturnPath("/a/../b")).toBe("/b");
    // A Site's own address comes back whole, including its #hash.
    expect(safeReturnPath("/unsubscribe?t=abc#done")).toBe("/unsubscribe?t=abc#done");
    for (const value of [
      null,
      "",
      "dash",
      "//evil.test/x",
      "/\\evil.test",
      "https://evil.test/",
      "/%0d%0aSet-Cookie:x",
      "/x\n",
      "/_og/auth/login",
      "/_og",
      "javascript:alert(1)",
      `/${"a".repeat(3000)}`,
    ])
      expect(safeReturnPath(value)).toBe(value === "/%0d%0aSet-Cookie:x" ? value : null);
  });
});

describe("configuration", () => {
  const base = {
    SITES_DOMAIN: "Sites.Test",
    API_ORIGIN: "https://api.example.test",
    APP_ORIGIN: "https://app.example.test/",
    GATEWAY_SECRET: TEST_SECRET,
  };

  test("normalizes domains and origins and derives the abuse contact", () => {
    const config = gatewayConfig({ ...base });
    expect(config.sitesDomain).toBe("sites.test");
    expect(config.appOrigin).toBe("https://app.example.test");
    expect(config.abuseEmail).toBe("abuse@sites.test");
    expect(config.turnstile).toBeNull();
    expect(config.development).toBe(false);
    expect(gatewayConfig({ ...base, LOGIN_ONLY: "true", FORCE_NOINDEX: "1" })).toMatchObject({
      loginOnly: true,
      forceNoindex: true,
    });
  });

  test("Turnstile turns on only with both values", () => {
    expect(gatewayConfig({ ...base, TURNSTILE_SITE_KEY: "k" }).turnstile).toBeNull();
    expect(
      gatewayConfig({ ...base, TURNSTILE_SITE_KEY: "k", TURNSTILE_SECRET: "s" }).turnstile,
    ).toEqual({ siteKey: "k", secret: "s" });
  });

  test("refuses unsafe configuration", () => {
    for (const env of [
      { ...base, SITES_DOMAIN: "" },
      { ...base, GATEWAY_SECRET: "short" },
      { ...base, API_ORIGIN: "http://api.example.test" },
      { ...base, API_ORIGIN: "https://api.example.test/v1" },
      { ...base, APP_ORIGIN: "not a url" },
    ])
      expect(() => gatewayConfig(env)).toThrow(GatewayConfigError);
    expect(gatewayConfig({ ...base, API_ORIGIN: "http://127.0.0.1:8000" }).apiOrigin).toBe(
      "http://127.0.0.1:8000",
    );
  });

  test("self-hosted, the API may be plain HTTP on its cluster-local Service name only", () => {
    const inCluster = "http://opengeni-api.opengeni.svc:8000";
    expect(() => gatewayConfig({ ...base, API_ORIGIN: inCluster })).toThrow(GatewayConfigError);
    const config = gatewayConfig({ ...base, ENVIRONMENT: "self-hosted", API_ORIGIN: inCluster });
    expect(config).toMatchObject({
      apiOrigin: inCluster,
      selfHosted: true,
      development: false,
      clientIpHeader: "cf-connecting-ip",
    });
    for (const env of [
      { ...base, ENVIRONMENT: "self-hosted", API_ORIGIN: "http://api.example.test" },
      { ...base, ENVIRONMENT: "self-hosted", APP_ORIGIN: "http://web.opengeni.svc" },
      { ...base, ENVIRONMENT: "self-hosted", CLIENT_IP_HEADER: "x real ip" },
    ])
      expect(() => gatewayConfig(env)).toThrow(GatewayConfigError);
    expect(
      gatewayConfig({ ...base, ENVIRONMENT: "self-hosted", CLIENT_IP_HEADER: "X-Real-IP" })
        .clientIpHeader,
    ).toBe("x-real-ip");
    expect(gatewayConfig({ ...base }).selfHosted).toBe(false);
  });
});
