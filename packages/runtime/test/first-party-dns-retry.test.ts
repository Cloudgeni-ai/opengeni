import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as realDns from "node:dns/promises";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";

// The internal tools address (OPENGENI_MCP_INTERNAL_URL) is a service name the
// worker resolves on every connect. One failed lookup of it (a cluster DNS
// restart, a dropped UDP answer) must not fail the turn: the required
// first-party server is retried with backoff, and only a persistent failure
// fails the turn after the bound.
const INTERNAL_HOST = "opengeni-mcp-dns-retry.internal.test";
const realLookup = realDns.lookup;
const lookups: string[] = [];
let failuresLeft = 0;
let failureCode = "EAI_AGAIN";

mock.module("node:dns/promises", () => {
  const lookup = (async (hostname: string, options?: unknown) => {
    if (hostname !== INTERNAL_HOST) return await (realLookup as any)(hostname, options);
    lookups.push(hostname);
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw Object.assign(new Error(`getaddrinfo ${failureCode} ${hostname}`), {
        code: failureCode,
      });
    }
    return [{ address: "127.0.0.1", family: 4 }];
  }) as typeof realDns.lookup;
  return { ...realDns, default: { ...realDns, lookup }, lookup };
});

const { prepareAgentTools } = await import("../src/index");

const accessKey = "local-mcp-access-key";
const mcp = startTestMcpServer({ requiredHeaders: { "x-opengeni-access-key": accessKey } });
const internalUrl = (() => {
  const url = new URL(mcp.url);
  url.hostname = INTERNAL_HOST;
  return url.toString();
})();

afterAll(() => {
  mcp.close();
  mock.restore();
});

beforeEach(() => {
  lookups.length = 0;
  failuresLeft = 0;
  failureCode = "EAI_AGAIN";
});

async function prepareFirstParty() {
  return await prepareAgentTools(
    testSettings({
      authRequired: true,
      accessKey,
      opengeniMcpInternalUrl: internalUrl,
      mcpServers: [
        {
          id: "opengeni",
          name: "Opengeni",
          url: internalUrl,
          allowedTools: ["search_documents"],
          cacheToolsList: false,
        },
      ],
    }),
    [{ kind: "mcp", id: "opengeni" }],
  );
}

for (const code of ["EAI_AGAIN", "ENOTFOUND"]) {
  test(`one failed ${code} lookup of the internal tools address does not fail the turn`, async () => {
    failuresLeft = 1;
    failureCode = code;
    const prepared = await prepareFirstParty();
    try {
      const tools = await prepared.mcpServers[0]!.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["opengeni__search_documents"]);
      // The failed lookup was retried, not served from a stale answer.
      expect(lookups.length).toBeGreaterThanOrEqual(2);
      expect(failuresLeft).toBe(0);
    } finally {
      await prepared.close();
    }
  }, 20_000);
}

test("a persistent lookup failure of the internal tools address still fails after the bound", async () => {
  failuresLeft = Number.POSITIVE_INFINITY;
  const startedAt = Date.now();
  const outcome = await prepareFirstParty().then(
    async (prepared) => {
      try {
        await prepared.mcpServers[0]!.listTools();
        return null;
      } catch (error) {
        return error;
      } finally {
        await prepared.close();
      }
    },
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  // Bounded: a few lookups with backoff, never an endless loop.
  expect(lookups.length).toBeGreaterThan(1);
  expect(lookups.length).toBeLessThanOrEqual(8);
  expect(Date.now() - startedAt).toBeLessThan(15_000);
}, 20_000);
