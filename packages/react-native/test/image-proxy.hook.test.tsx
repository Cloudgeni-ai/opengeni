import { afterEach, describe, expect, mock, test } from "bun:test";
import { configureContentHosting, contentHosting } from "../../react/src/lib/content-hosting";
import { registerDom, renderHook } from "../../react/test/render-hook";

registerDom();

// Bun cannot parse react-native's Flow sources; the logo lookup needs none of it.
mock.module("react-native", () => ({
  Image: () => null,
  Platform: {
    OS: "ios",
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
  Text: () => null,
  View: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1, scale: 3 }),
}));
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
mock.module("react-native-svg", () => ({}));

const { useNativeImageProxy, nativeImageSource } = await import("../src/image-proxy");
const { nativeConnectionLogos } = await import("../src/timeline/connection-mark");

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function ticketServer(answer: { ok: boolean; ticket?: unknown }) {
  const calls: { url: string; authorization: string | undefined }[] = [];
  const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, authorization: init.headers.authorization });
    return { ok: answer.ok, json: async () => ({ ticket: answer.ticket }) };
  };
  return { calls, fetchImpl };
}

afterEach(() => configureContentHosting({}));

describe("native image proxy", () => {
  test("asks the account's API for a ticket and proxies third-party images with it", async () => {
    const server = ticketServer({ ok: true, ticket: "t.sig" });
    const hook = await renderHook(useNativeImageProxy, {
      baseUrl: "https://api.test/",
      token: "secret-token",
      fetchImpl: server.fetchImpl,
    });
    await flush();
    expect(server.calls).toEqual([
      { url: "https://api.test/v1/image-proxy/ticket", authorization: "Bearer secret-token" },
    ]);
    expect(contentHosting().imageProxy).toEqual({
      url: "https://api.test/v1/image-proxy",
      directOrigins: ["https://api.test"],
      ticket: "t.sig",
    });
    expect(nativeImageSource("https://opengeni.ai/favicon.ico", "https://api.test")).toBe(
      "https://api.test/v1/image-proxy?url=https%3A%2F%2Fopengeni.ai%2Ffavicon.ico&ticket=t.sig",
    );
    // The API's own images and bundled marks load as they are.
    expect(nativeImageSource("https://api.test/v1/catalog-assets/a.png", "https://api.test")).toBe(
      "https://api.test/v1/catalog-assets/a.png",
    );
    expect(nativeImageSource("data:image/png;base64,AA", "https://api.test")).toBe(
      "data:image/png;base64,AA",
    );
    // Signing out (unmounting) forgets the ticket.
    await hook.unmount();
    expect(contentHosting().imageProxy).toBeUndefined();
  });

  test("without a ticket, no third-party image is loaded", async () => {
    for (const props of [
      { baseUrl: "https://api.test", token: null },
      { baseUrl: "https://api.test", token: "t", enabled: false },
      // A plain-http API never gets the bearer token.
      { baseUrl: "http://api.test", token: "t" },
    ]) {
      const server = ticketServer({ ok: true, ticket: "t.sig" });
      const hook = await renderHook(useNativeImageProxy, { ...props, fetchImpl: server.fetchImpl });
      await flush();
      expect(server.calls).toEqual([]);
      expect(nativeImageSource("https://opengeni.ai/favicon.ico", "https://api.test")).toBeNull();
      await hook.unmount();
    }
    const refused = ticketServer({ ok: false });
    const hook = await renderHook(useNativeImageProxy, {
      baseUrl: "https://api.test",
      token: "t",
      fetchImpl: refused.fetchImpl,
    });
    await flush();
    expect(refused.calls).toHaveLength(1);
    expect(contentHosting().imageProxy).toBeUndefined();
    await hook.unmount();
  });

  test("switching account or turning images off drops the ticket, and a late answer can't restore it", async () => {
    const server = ticketServer({ ok: true, ticket: "t.sig" });
    const props = { baseUrl: "https://api.test", token: "a", fetchImpl: server.fetchImpl };
    const hook = await renderHook(useNativeImageProxy, props);
    await flush();
    expect(contentHosting().imageProxy?.ticket).toBe("t.sig");
    await hook.rerender({ ...props, enabled: false } as typeof props);
    expect(contentHosting().imageProxy).toBeUndefined();

    // A ticket request still in flight when the account changes is aborted,
    // and its answer never sets the proxy.
    let answer: (value: unknown) => void = () => {};
    const signals: AbortSignal[] = [];
    const slow = async (_url: string, init: { signal: AbortSignal }) => {
      signals.push(init.signal);
      await new Promise((resolve) => (answer = resolve));
      return { ok: true, json: async () => ({ ticket: "old.sig" }) };
    };
    await hook.rerender({ baseUrl: "https://api.test", token: "a", fetchImpl: slow } as never);
    await hook.rerender({ baseUrl: "https://api.test", token: null, fetchImpl: slow } as never);
    expect(signals[0]?.aborted).toBe(true);
    answer(undefined);
    await flush();
    expect(contentHosting().imageProxy).toBeUndefined();
    await hook.unmount();
  });

  test("a workspace's own MCP and an upstream logo show through the proxy", async () => {
    const server = ticketServer({ ok: true, ticket: "t.sig" });
    const hook = await renderHook(useNativeImageProxy, {
      baseUrl: "https://api.test",
      token: "t",
      fetchImpl: server.fetchImpl,
    });
    await flush();
    const logos = nativeConnectionLogos(
      [
        {
          id: "mcp:opengeni-production",
          kind: "mcp",
          source: "manual",
          logoAssetPath: null,
          metadata: {},
          endpointUrl: "https://app.opengeni.ai/v1/workspaces/ws-1/mcp",
        },
        {
          id: "mcp:vendor",
          kind: "mcp",
          source: "built_in",
          logoAssetPath: null,
          providerDomain: "vendor.io",
          metadata: { originalLogoUrl: "https://logos.vendor.io/mark.svg" },
        },
      ] as never,
      { catalogAssetUrl: (path) => (path ? `https://api.test/v1/${path}` : null) },
      contentHosting().imageProxy ?? null,
    );
    expect(logos.forServer("mcp:opengeni-production")).toBe(
      "https://api.test/v1/image-proxy?url=https%3A%2F%2Fopengeni.ai%2Ffavicon.ico&ticket=t.sig",
    );
    expect(logos.forServer("mcp:vendor")).toBe(
      "https://api.test/v1/image-proxy?url=https%3A%2F%2Flogos.vendor.io%2Fmark.svg&ticket=t.sig",
    );
    await hook.unmount();
  });
});
