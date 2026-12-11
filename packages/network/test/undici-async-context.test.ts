import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

import { undiciFetch } from "../src";

// Undici keeps keep-alive sockets pooled after a request finishes. The pooled
// socket and its timers must not keep the async context of the request's caller
// alive, or every caller's per-turn state stays reachable until the socket
// retires.

test("pooled undici sockets do not retain the async context of finished callers", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("ok"),
  });
  const context = new AsyncLocalStorage<{ label: string; payload: Uint8Array }>();
  const finalized = new Set<string>();
  const registry = new FinalizationRegistry<string>((label) => finalized.add(label));
  const labels: string[] = [];
  const asCaller = async (label: string, work: () => Promise<unknown>) => {
    const value = { label, payload: new Uint8Array(1024 * 1024) };
    registry.register(value, label);
    labels.push(label);
    await context.run(value, work);
  };
  try {
    await Promise.all(
      [0, 1, 2].map((index) =>
        asCaller(`fetch-${index}`, async () => {
          const response = await undiciFetch(`http://127.0.0.1:${server.port}/`);
          expect(await response.text()).toBe("ok");
        }),
      ),
    );
    for (let round = 0; round < 10 && finalized.size < labels.length; round += 1) {
      Bun.gc(true);
      await Bun.sleep(50);
    }
    expect(labels.filter((label) => !finalized.has(label))).toEqual([]);
  } finally {
    await server.stop(true);
  }
}, 30_000);
