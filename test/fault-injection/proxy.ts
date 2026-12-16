import { createConnection, createServer, type Server, type Socket } from "node:net";

/**
 * A TCP fault proxy in front of PostgreSQL, one listener ("route") per
 * process under test, so a fault can hit one process or all of them.
 *
 * Faults, all reversible:
 * - latency: every chunk in both directions waits `ms` (order kept);
 * - partition: bytes are held, not forwarded, and connections stay open;
 *   healing delivers the held bytes in order, as TCP retransmission would
 *   after a short network cut (a peer that gave up meanwhile has closed);
 * - refuse: new connections are closed at once (database unreachable);
 * - reset: every open connection of the route is destroyed (RST-like);
 * - dropNotifications: on connections whose startup packet names an
 *   `application_name` ending in `:orchestrator-listen`, NotificationResponse
 *   messages from the server are discarded while the rest of the stream
 *   flows, so LISTEN stays healthy but hints are silently lost.
 *
 * The proxy reads only message framing (startup parameters and server
 * message types), never statement text.
 */

const SSL_REQUEST_CODE = 80877103;
const GSSENC_REQUEST_CODE = 80877104;
/** The orchestrator's LISTEN connection is named `<service>:orchestrator-listen`. */
const LISTEN_APPLICATION_NAME_SUFFIX = ":orchestrator-listen";

export type RouteFaults = {
  latencyMs: number;
  partitioned: boolean;
  refuse: boolean;
  dropNotifications: boolean;
};

export type RouteStats = {
  connections: number;
  open: number;
  listenConnections: number;
  droppedNotifications: number;
  resets: number;
};

export type ProxyRoute = {
  name: string;
  port: number;
  faults: RouteFaults;
  stats: RouteStats;
  set(faults: Partial<RouteFaults>): void;
  /** Destroy open connections (only LISTEN ones with `listenOnly`). */
  reset(options?: { listenOnly?: boolean }): number;
  close(): Promise<void>;
};

type Pipe = {
  client: Socket;
  upstream: Socket;
  listen: boolean;
  held: { up: Buffer[]; down: Buffer[] };
  chainUp: Promise<void>;
  chainDown: Promise<void>;
  destroy: () => void;
};

export async function startProxyRoute(options: {
  name: string;
  listenHost: string;
  port: number;
  targetHost: string;
  targetPort: number;
}): Promise<ProxyRoute> {
  const pipes = new Set<Pipe>();
  const faults: RouteFaults = {
    latencyMs: 0,
    partitioned: false,
    refuse: false,
    dropNotifications: false,
  };
  const stats: RouteStats = {
    connections: 0,
    open: 0,
    listenConnections: 0,
    droppedNotifications: 0,
    resets: 0,
  };

  const deliver = (pipe: Pipe, direction: "up" | "down", chunk: Buffer) => {
    const target = direction === "up" ? pipe.upstream : pipe.client;
    if (faults.partitioned) {
      pipe.held[direction].push(chunk);
      return;
    }
    const delay = faults.latencyMs;
    if (delay <= 0) {
      // Keep order behind any still-delayed chunk.
      const chain = direction === "up" ? pipe.chainUp : pipe.chainDown;
      const next = chain.then(() => {
        if (!target.destroyed) target.write(chunk);
      });
      if (direction === "up") pipe.chainUp = next;
      else pipe.chainDown = next;
      return;
    }
    const ready = Bun.sleep(delay);
    const chain = direction === "up" ? pipe.chainUp : pipe.chainDown;
    const next = Promise.all([chain, ready]).then(() => {
      if (faults.partitioned) {
        pipe.held[direction].push(chunk);
        return;
      }
      if (!target.destroyed) target.write(chunk);
    });
    if (direction === "up") pipe.chainUp = next;
    else pipe.chainDown = next;
  };

  const server: Server = createServer((client) => {
    stats.connections += 1;
    if (faults.refuse) {
      client.destroy();
      return;
    }
    const upstream = createConnection({ host: options.targetHost, port: options.targetPort });
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const pipe: Pipe = {
      client,
      upstream,
      listen: false,
      held: { up: [], down: [] },
      chainUp: Promise.resolve(),
      chainDown: Promise.resolve(),
      destroy: () => {
        client.destroy();
        upstream.destroy();
      },
    };
    pipes.add(pipe);
    stats.open += 1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      pipes.delete(pipe);
      stats.open -= 1;
      pipe.destroy();
    };
    client.on("error", close);
    upstream.on("error", close);
    client.on("close", close);
    upstream.on("close", close);

    // Frontend framing: only the startup packet matters (application_name).
    let startupBuffer = Buffer.alloc(0);
    let startupDone = false;
    let sslPending = false;
    client.on("data", (chunk: Buffer) => {
      if (!startupDone) {
        startupBuffer = Buffer.concat([startupBuffer, chunk]);
        for (;;) {
          if (startupBuffer.length < 8) break;
          const length = startupBuffer.readInt32BE(0);
          if (startupBuffer.length < length) break;
          const code = startupBuffer.readInt32BE(4);
          if (code === SSL_REQUEST_CODE || code === GSSENC_REQUEST_CODE) {
            sslPending = true;
            startupBuffer = startupBuffer.subarray(length);
            continue;
          }
          const params = startupBuffer.subarray(8, length).toString("utf8").split("\0");
          for (let index = 0; index + 1 < params.length; index += 2) {
            if (
              params[index] === "application_name" &&
              params[index + 1]?.endsWith(LISTEN_APPLICATION_NAME_SUFFIX)
            ) {
              pipe.listen = true;
              stats.listenConnections += 1;
            }
          }
          startupDone = true;
          break;
        }
      }
      deliver(pipe, "up", chunk);
    });

    // Backend framing, parsed only on LISTEN connections.
    let downBuffer = Buffer.alloc(0);
    let sslByteSkipped = false;
    upstream.on("data", (chunk: Buffer) => {
      if (!pipe.listen && startupDone) {
        if (downBuffer.length > 0) {
          chunk = Buffer.concat([downBuffer, chunk]);
          downBuffer = Buffer.alloc(0);
        }
        deliver(pipe, "down", chunk);
        return;
      }
      downBuffer = Buffer.concat([downBuffer, chunk]);
      const out: Buffer[] = [];
      if (sslPending && !sslByteSkipped && downBuffer.length > 0) {
        // The single-byte answer to an SSL/GSS request is unframed.
        out.push(downBuffer.subarray(0, 1));
        downBuffer = downBuffer.subarray(1);
        sslByteSkipped = true;
      }
      for (;;) {
        if (downBuffer.length < 5) break;
        const length = downBuffer.readInt32BE(1);
        if (downBuffer.length < length + 1) break;
        const message = downBuffer.subarray(0, length + 1);
        downBuffer = downBuffer.subarray(length + 1);
        if (pipe.listen && faults.dropNotifications && message[0] === 0x41 /* 'A' */) {
          stats.droppedNotifications += 1;
          continue;
        }
        out.push(message);
      }
      if (out.length > 0) deliver(pipe, "down", Buffer.concat(out));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.listenHost, () => resolve());
  });

  const flushHeld = () => {
    for (const pipe of pipes) {
      const up = pipe.held.up.splice(0);
      const down = pipe.held.down.splice(0);
      for (const chunk of up) deliver(pipe, "up", chunk);
      for (const chunk of down) deliver(pipe, "down", chunk);
    }
  };

  return {
    name: options.name,
    port: options.port,
    faults,
    stats,
    set(next) {
      const healing = faults.partitioned && next.partitioned === false;
      Object.assign(faults, next);
      if (healing) flushHeld();
    },
    reset(resetOptions = {}) {
      let count = 0;
      for (const pipe of [...pipes]) {
        if (resetOptions.listenOnly && !pipe.listen) continue;
        pipe.client.resetAndDestroy?.();
        pipe.upstream.resetAndDestroy?.();
        pipe.destroy();
        count += 1;
      }
      stats.resets += count;
      return count;
    },
    close: async () => {
      for (const pipe of [...pipes]) pipe.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
