import { describe, expect, test } from "bun:test";
import {
  McpToolListCache,
  McpToolListCredentialRecorder,
  mcpRequestCredentialDigest,
  mcpToolListCacheKey,
  type McpToolListCacheKeyParts,
} from "../src/mcp-tool-list-cache";

const base: McpToolListCacheKeyParts = {
  workspaceId: "workspace-a",
  subjectId: "user:a",
  serverId: "linear",
  url: "https://mcp.example.test/mcp",
  configDigest: "config-1",
  connectionId: "connection-1",
  credentialDigest: mcpRequestCredentialDigest({ authorization: "Bearer a" }),
};

describe("mcpToolListCacheKey", () => {
  test("every key part separates entries", () => {
    const variants: Partial<McpToolListCacheKeyParts>[] = [
      { workspaceId: "workspace-b" },
      { subjectId: "user:b" },
      { subjectId: null },
      { serverId: "linear-2" },
      { url: "https://mcp.example.test/other" },
      { configDigest: "config-2" },
      { connectionId: "connection-2" },
      { connectionId: null },
      { credentialDigest: mcpRequestCredentialDigest({ authorization: "Bearer b" }) },
    ];
    const keys = new Set([mcpToolListCacheKey(base)]);
    for (const variant of variants) keys.add(mcpToolListCacheKey({ ...base, ...variant }));
    expect(keys.size).toBe(variants.length + 1);
    expect(mcpToolListCacheKey({ ...base })).toBe(mcpToolListCacheKey(base));
  });

  test("a list stored under one key is never served under another", () => {
    const cache = new McpToolListCache();
    cache.set(mcpToolListCacheKey(base), [{ name: "secret_tool" }]);
    for (const variant of [
      { workspaceId: "workspace-b" },
      { subjectId: "user:b" },
      { connectionId: "connection-2" },
      { configDigest: "config-2" },
      { credentialDigest: mcpRequestCredentialDigest({ authorization: "Bearer b" }) },
    ]) {
      expect(cache.get(mcpToolListCacheKey({ ...base, ...variant }))).toBeNull();
    }
    expect(cache.get(mcpToolListCacheKey(base))?.tools).toEqual([{ name: "secret_tool" }]);
  });
});

describe("mcpRequestCredentialDigest", () => {
  test("covers credentials and ignores per-request and per-session headers", () => {
    const digest = mcpRequestCredentialDigest({
      authorization: "Bearer a",
      "x-api-key": "k",
    });
    expect(
      mcpRequestCredentialDigest({
        "X-Api-Key": "k",
        Authorization: "Bearer a",
        "mcp-session-id": "s-1",
        "mcp-protocol-version": "2025-06-18",
        traceparent: "00-abc-def-01",
        // Protocol 2026-07-28 mirrors the request body into these.
        "Mcp-Method": "tools/list",
        "Mcp-Name": "search",
        "Mcp-Param-Region": "eu",
      }),
    ).toBe(digest);
    expect(mcpRequestCredentialDigest({ authorization: "Bearer a", "x-api-key": "j" })).not.toBe(
      digest,
    );
    expect(mcpRequestCredentialDigest({ authorization: "Bearer a" })).not.toBe(digest);
    // A credential header that merely starts with "mcp-" still counts.
    expect(
      mcpRequestCredentialDigest({
        authorization: "Bearer a",
        "x-api-key": "k",
        "mcp-api-key": "z",
      }),
    ).not.toBe(digest);
  });
});

describe("McpToolListCache", () => {
  test("a reader cannot change what another reads, nor can whoever stored it", () => {
    const cache = new McpToolListCache();
    const tools = [{ name: "a", inputSchema: { type: "object", properties: { id: {} } } }];
    const stored = structuredClone(tools);
    cache.set("k", tools);
    tools[0]!.name = "changed";
    const first = cache.get("k")!.tools as typeof tools;
    expect(() => (first[0]!.name = "mutated")).toThrow(TypeError);
    expect(() => delete (first[0]!.inputSchema.properties as { id?: object }).id).toThrow(
      TypeError,
    );
    expect(() => first.push(tools[0]!)).toThrow(TypeError);
    expect(cache.get("k")!.tools).toEqual(stored);
  });

  test("is fresh, then due for refresh, then gone", () => {
    let now = 0;
    const cache = new McpToolListCache({ refreshAfterMs: 100, maxAgeMs: 1_000, now: () => now });
    cache.set("k", [{ name: "a" }]);
    expect(cache.get("k")!.refreshDue).toBe(false);
    now = 100;
    expect(cache.get("k")!.refreshDue).toBe(true);
    now = 1_000;
    expect(cache.get("k")).toBeNull();
    expect(cache.size).toBe(0);
  });

  test("a clock that went backwards drops the entry", () => {
    let now = 1_000;
    const cache = new McpToolListCache({ now: () => now });
    cache.set("k", [{ name: "a" }]);
    now = 999;
    expect(cache.get("k")).toBeNull();
  });

  test("one background refresh per key; a failed refresh keeps the entry's expiry", () => {
    let now = 0;
    const cache = new McpToolListCache({ refreshAfterMs: 100, maxAgeMs: 1_000, now: () => now });
    cache.set("k", [{ name: "a" }]);
    now = 200;
    expect(cache.beginRefresh("k")).toBe(true);
    expect(cache.beginRefresh("k")).toBe(false);
    expect(cache.get("k")!.refreshDue).toBe(false);
    cache.endRefresh("k");
    expect(cache.get("k")!.refreshDue).toBe(true);
    expect(cache.beginRefresh("missing")).toBe(false);
    // A successful refresh stores a new list, which is fresh again.
    expect(cache.beginRefresh("k")).toBe(true);
    cache.set("k", [{ name: "a" }, { name: "b" }]);
    expect(cache.get("k")).toEqual({ tools: [{ name: "a" }, { name: "b" }], refreshDue: false });
  });

  test("evicts the least recently used past its entry and byte limits", () => {
    const cache = new McpToolListCache({ maxEntries: 2, maxTotalBytes: 1_000_000 });
    cache.set("a", [1]);
    cache.set("b", [2]);
    cache.get("a");
    cache.set("c", [3]);
    expect(cache.get("b")).toBeNull();
    expect(cache.get("a")?.tools).toEqual([1]);
    expect(cache.get("c")?.tools).toEqual([3]);

    const bounded = new McpToolListCache({ maxEntryBytes: 50, maxTotalBytes: 60 });
    bounded.set("big", ["x".repeat(100)]);
    expect(bounded.get("big")).toBeNull();
    bounded.set("one", ["x".repeat(30)]);
    bounded.set("two", ["y".repeat(30)]);
    expect(bounded.get("one")).toBeNull();
    expect(bounded.get("two")?.tools).toEqual(["y".repeat(30)]);
  });

  test("a list that cannot be copied is not kept, and replaces nothing stale", () => {
    const cache = new McpToolListCache();
    cache.set("k", [{ name: "a" }]);
    cache.set("k", [{ name: "a", run: () => undefined }]);
    expect(cache.get("k")).toBeNull();
  });

  test("delete and clear remove entries", () => {
    const cache = new McpToolListCache();
    cache.set("a", [1]);
    cache.set("b", [2]);
    cache.delete("a");
    expect(cache.get("a")).toBeNull();
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe("McpToolListCredentialRecorder", () => {
  test("keys a listing only by the one credential all its pages used", async () => {
    const recorder = new McpToolListCredentialRecorder();
    recorder.record("initialize", "setup");
    recorder.record("tools/list", "ignored-outside-a-listing");
    expect(recorder.setupCredentialDigest).toBe("setup");
    const single = await recorder.track(async () => {
      recorder.record("tools/list", "a");
      recorder.record("tools/list", "a");
      return ["tools"];
    });
    expect(single).toEqual({ value: ["tools"], credentialDigest: "a" });
    const mixed = await recorder.track(async () => {
      recorder.record("tools/list", "a");
      recorder.record("tools/list", "b");
      return [];
    });
    expect(mixed.credentialDigest).toBeNull();
    const none = await recorder.track(async () => []);
    expect(none.credentialDigest).toBeNull();
    recorder.record("server/discover", "stateless");
    expect(recorder.setupCredentialDigest).toBe("stateless");
  });
});
