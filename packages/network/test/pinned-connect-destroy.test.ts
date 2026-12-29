import { afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import net from "node:net";

import { pinnedFetch, type OutboundNetworkSettings } from "../src";

const testEscape: OutboundNetworkSettings = {
  environment: "test",
  integrationsAllowPrivateNetworkTargets: false,
};

// A socket whose TCP connect never completes (an unreachable host that drops
// packets), as undici's own connector sees it from `net.connect`.
class HangingSocket extends EventEmitter {
  destroyed = false;
  setKeepAlive() {
    return this;
  }
  setNoDelay() {
    return this;
  }
  destroy(error?: Error) {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => {
      if (error) this.emit("error", error);
      this.emit("close");
    });
    return this;
  }
}

const restore: Array<() => void> = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
});

// Through the real pinned dispatcher and undici's connector: an abort ends the
// connect itself, not only the request, so no socket outlives the deadline.
test("an abort ends the pinned connect still in progress", async () => {
  const sockets: HangingSocket[] = [];
  const connect = spyOn(net, "connect").mockImplementation((() => {
    const socket = new HangingSocket();
    sockets.push(socket);
    return socket;
  }) as never);
  restore.push(() => connect.mockRestore());
  const controller = new AbortController();
  const request = pinnedFetch(
    "http://unreachable.example.test/mcp",
    { method: "POST", body: "{}", signal: controller.signal },
    testEscape,
    { dnsLookup: async () => [{ address: "203.0.113.7", family: 4 }] },
  );
  await Bun.sleep(20);
  expect(sockets).toHaveLength(1);
  const reason = new Error("setup deadline");
  controller.abort(reason);
  await expect(request).rejects.toBe(reason);
  expect(sockets[0]!.destroyed).toBe(true);
});
