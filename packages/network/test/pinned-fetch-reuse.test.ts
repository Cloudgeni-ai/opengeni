import { afterEach, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import { pinnedFetch, type DnsAddress, type OutboundNetworkSettings } from "../src";

const settings: OutboundNetworkSettings = {
  environment: "test",
  integrationsAllowPrivateNetworkTargets: false,
};
const LOOPBACK: DnsAddress[] = [{ address: "127.0.0.1", family: 4 }];
const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function serve(
  handler: (request: IncomingMessage, response: ServerResponse) => void = (request, response) =>
    response.end(request.url),
) {
  const sockets: Socket[] = [];
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    handler(request, response);
  });
  server.on("connection", (socket) => sockets.push(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let addresses = LOOPBACK;
  let lookups = 0;
  const read = (path: string, init?: RequestInit, reuseConnections = true) =>
    pinnedFetch(
      `http://vault.example.test:${(server.address() as AddressInfo).port}${path}`,
      init,
      settings,
      {
        reuseConnections,
        dnsLookup: async () => {
          lookups += 1;
          return addresses;
        },
      },
    );
  return {
    sockets,
    requests,
    read,
    lookups: () => lookups,
    answerWith: (next: DnsAddress[]) => {
      addresses = next;
    },
  };
}

test("reads one after another share a connection, and each one checks its destination", async () => {
  const server = await serve();
  for (const path of ["/a", "/b", "/c"]) {
    expect(await (await server.read(path)).text()).toBe(path);
  }
  expect(server.sockets).toHaveLength(1);
  expect(server.lookups()).toBe(3);
});

test("without the option every read has its own connection", async () => {
  const server = await serve();
  for (const path of ["/a", "/b"]) await (await server.read(path, undefined, false)).text();
  expect(server.sockets).toHaveLength(2);
});

test("reads at the same time never share a connection", async () => {
  const server = await serve((request, response) => {
    setTimeout(() => response.end(request.url), 30);
  });
  const paths = ["/a", "/b", "/c"];
  const bodies = await Promise.all(paths.map(async (path) => (await server.read(path)).text()));
  expect(bodies).toEqual(paths);
  expect(server.sockets).toHaveLength(3);
});

test("a write uses a connection of its own", async () => {
  const server = await serve();
  await (await server.read("/a")).text();
  await (await server.read("/b", { method: "POST", body: "{}" })).text();
  await (await server.read("/c")).text();
  expect(server.requests).toEqual(["GET /a", "POST /b", "GET /c"]);
  expect(server.sockets).toHaveLength(2);
});

test("a server that moved to another address is never read over the old connection", async () => {
  const server = await serve();
  await (await server.read("/a")).text();
  server.answerWith([{ address: "127.0.0.2", family: 4 }]);
  // Nothing listens on the new address, and the open connection is not used.
  await expect(server.read("/b")).rejects.toThrow();
  expect(server.requests).toEqual(["GET /a"]);
});

test("a kept connection does not get around a destination that is no longer allowed", async () => {
  const server = await serve();
  await (await server.read("/a")).text();
  await expect(
    pinnedFetch(
      `http://vault.example.test:${(server.sockets[0]!.address() as AddressInfo).port}/b`,
      undefined,
      { environment: "production", integrationsAllowPrivateNetworkTargets: false },
      { reuseConnections: true, dnsLookup: async () => LOOPBACK },
    ),
  ).rejects.toThrow();
  expect(server.requests).toEqual(["GET /a"]);
});

test("a read is sent again when the server had closed the kept connection", async () => {
  let dropNext = false;
  const server = await serve((request, response) => {
    if (dropNext) {
      dropNext = false;
      request.socket.destroy();
      return;
    }
    response.end(request.url);
  });
  await (await server.read("/a")).text();
  dropNext = true;
  expect(await (await server.read("/b")).text()).toBe("/b");
  expect(server.requests).toEqual(["GET /a", "GET /b", "GET /b"]);
  expect(server.sockets).toHaveLength(2);
});

test("a read that fails on a new connection is not sent again", async () => {
  const server = await serve((request) => request.socket.destroy());
  await expect(server.read("/a")).rejects.toThrow();
  expect(server.requests).toEqual(["GET /a"]);
});

test("an aborted or abandoned read ends its connection instead of keeping it", async () => {
  const server = await serve((request, response) => {
    if (request.url === "/hang") return;
    if (request.url === "/long") {
      response.write("x".repeat(1024));
      return;
    }
    response.end(request.url);
  });
  await (await server.read("/a")).text();
  await expect(server.read("/hang", { signal: AbortSignal.timeout(50) })).rejects.toThrow();
  expect(server.sockets).toHaveLength(1);
  const long = await server.read("/long");
  await long.body!.cancel();
  expect(await (await server.read("/b")).text()).toBe("/b");
  expect(server.sockets).toHaveLength(3);
  expect(server.sockets[0]!.destroyed).toBe(true);
  expect(server.sockets[1]!.destroyed).toBe(true);
});

test("a kept connection holds on to nothing from the caller that opened it", async () => {
  const server = await serve();
  const context = new AsyncLocalStorage<{ payload: Uint8Array }>();
  const finalized = new Set<string>();
  const registry = new FinalizationRegistry<string>((label) => finalized.add(label));
  const asCaller = async () => {
    const value = { payload: new Uint8Array(1024 * 1024) };
    registry.register(value, "caller");
    await context.run(value, async () => await (await server.read("/a")).text());
  };
  await asCaller();
  for (let round = 0; round < 20 && finalized.size === 0; round += 1) {
    Bun.gc(true);
    await Bun.sleep(50);
  }
  expect([...finalized]).toEqual(["caller"]);
  await (await server.read("/b")).text();
  expect(server.sockets).toHaveLength(1);
}, 30_000);
