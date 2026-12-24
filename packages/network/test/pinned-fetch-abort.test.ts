import { expect, test } from "bun:test";
import { Agent } from "undici/index.js";

import { pinnedFetch, type DispatcherLifecycle, type OutboundNetworkSettings } from "../src";

const testEscape: OutboundNetworkSettings = {
  environment: "test",
  integrationsAllowPrivateNetworkTargets: false,
};

// A destination whose TCP connect never completes, as for an unreachable host
// that drops packets: undici's connector is called and never answers.
function hangingConnectDispatcher(events: string[]): DispatcherLifecycle {
  const agent = new Agent({
    connect: (() => {
      events.push("connect");
    }) as never,
  });
  return {
    dispatcher: agent,
    close: async () => {
      events.push("close");
      await agent.close();
    },
    destroy: async (error) => {
      events.push("destroy");
      await agent.destroy(error instanceof Error ? error : null);
    },
  };
}

test("an abort ends a request whose connect has not completed", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  const startedAt = performance.now();
  const request = pinnedFetch(
    "http://unreachable.example.test/mcp",
    { method: "POST", body: "{}", signal: controller.signal },
    testEscape,
    {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      agentFactory: () => hangingConnectDispatcher(events),
    },
  );
  setTimeout(() => controller.abort(), 50);
  const outcome = await Promise.race([
    request.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.name : "rejected"),
    ),
    Bun.sleep(2_000).then(() => "still running"),
  ]);
  expect(outcome).toBe("AbortError");
  expect(performance.now() - startedAt).toBeLessThan(1_000);
  expect(events).toEqual(["connect", "destroy"]);
});

test("an abort during a hanging connect rejects with the abort reason", async () => {
  for (const reason of ["stop-now", new Error("setup deadline")]) {
    const controller = new AbortController();
    const request = pinnedFetch(
      "http://unreachable.example.test/mcp",
      { method: "POST", body: "{}", signal: controller.signal },
      testEscape,
      {
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        agentFactory: () => hangingConnectDispatcher([]),
      },
    );
    setTimeout(() => controller.abort(reason), 20);
    await expect(request).rejects.toBe(reason);
  }
});

test("an already aborted request is not dispatched", async () => {
  let dispatchers = 0;
  const controller = new AbortController();
  controller.abort();
  await expect(
    pinnedFetch("http://unreachable.example.test/mcp", { signal: controller.signal }, testEscape, {
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      agentFactory: () => {
        dispatchers += 1;
        return hangingConnectDispatcher([]);
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(dispatchers).toBe(0);
});

test("an abort after the response arrived leaves the dispatcher to its body", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const events: string[] = [];
  const controller = new AbortController();
  try {
    const response = await pinnedFetch(
      `http://127.0.0.1:${server.port}/`,
      { signal: controller.signal },
      testEscape,
      {
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
        agentFactory: () => {
          const agent = new Agent();
          return {
            dispatcher: agent,
            close: async () => {
              events.push("close");
              await agent.close();
            },
            destroy: async (error) => {
              events.push("destroy");
              await agent.destroy(error instanceof Error ? error : null);
            },
          };
        },
      },
    );
    expect(await response.text()).toBe("ok");
    controller.abort();
    await Bun.sleep(10);
    expect(events).toEqual(["close"]);
  } finally {
    server.stop(true);
  }
});
