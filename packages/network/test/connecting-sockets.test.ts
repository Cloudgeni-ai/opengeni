import { expect, test } from "bun:test";

import { trackConnectingSockets } from "../src/connecting-sockets";

type Callback = (error: Error | null, socket?: unknown) => void;

function fakeConnector() {
  const sockets: Array<{ id: number; destroyedWith?: Error; settle: Callback }> = [];
  const connector = (_options: Record<string, unknown>, callback: Callback) => {
    const socket = {
      id: sockets.length,
      destroyedWith: undefined as Error | undefined,
      settle: callback,
      destroy(error?: Error) {
        socket.destroyedWith = error;
        // A destroyed socket fails its connect, as net and tls sockets do.
        queueMicrotask(() => callback(error ?? new Error("destroyed")));
      },
    };
    sockets.push(socket);
    return socket;
  };
  return { connector, sockets };
}

test("abandon ends the connects still in progress, and only those", async () => {
  const { connector, sockets } = fakeConnector();
  const tracked = trackConnectingSockets(connector);
  const outcomes: string[] = [];
  tracked.connect({}, (error) => outcomes.push(error ? `0:${error.message}` : "0:connected"));
  tracked.connect({}, (error) => outcomes.push(error ? `1:${error.message}` : "1:connected"));
  sockets[0]!.settle(null, sockets[0]);

  const reason = new Error("deadline");
  tracked.abandon(reason);
  await Bun.sleep(0);

  expect(sockets[0]!.destroyedWith).toBeUndefined();
  expect(sockets[1]!.destroyedWith).toBe(reason);
  expect(outcomes).toEqual(["0:connected", "1:deadline"]);
  // Nothing is left to end a second time.
  tracked.abandon(new Error("again"));
  expect(sockets[1]!.destroyedWith).toBe(reason);
});

test("a connect that settles at once is never tracked", () => {
  const settled: Array<{ destroyed: boolean }> = [];
  const tracked = trackConnectingSockets((_options, callback) => {
    const socket = {
      destroyed: false,
      destroy() {
        socket.destroyed = true;
      },
    };
    settled.push(socket);
    callback(new Error("refused"));
    return socket;
  });
  tracked.connect({}, () => undefined);
  tracked.abandon(new Error("deadline"));
  expect(settled[0]!.destroyed).toBe(false);
});
