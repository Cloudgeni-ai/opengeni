import { afterAll, beforeAll, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http2 from "node:http2";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import {
  HTTP2_CONNECTION_LOST_CODES,
  configureModelProviderConnections,
  createModelProviderConnectionPool,
  modelProviderFetch,
  type ModelProviderConnectionPool,
} from "../src";

// Local TLS servers stand in for providers: one speaks only HTTP/2, one only
// HTTP/1.1 over TLS. The certificate is generated for this run and trusted
// through the pool's session options, so nothing global changes.

type Seen = {
  protocol: string;
  method: string;
  path: string;
  body: Buffer;
  headers: Record<string, string>;
};

let dir: string;
let cert: Buffer;
let key: Buffer;
let h2Server: http2.Http2SecureServer;
let h1Server: https.Server;
let h2Origin: string;
let h1Origin: string;
const seen: Seen[] = [];
let h2Connections = 0;
let h2ClosedConnections = 0;
const h2Sessions: http2.ServerHttp2Session[] = [];
let cancelledStreams = 0;

const LONG_SSE = Array.from({ length: 20 }, (_, index) => `data: ${index}\n\n`).join("");

function plainHeaders(headers: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => !name.startsWith(":"))
      .map(([name, value]) => [name, String(value)]),
  );
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "provider-connections-"));
  const generated = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stderr: "pipe" },
  );
  if (generated.exitCode !== 0) throw new Error(`openssl failed: ${generated.stderr.toString()}`);
  cert = readFileSync(join(dir, "cert.pem"));
  key = readFileSync(join(dir, "key.pem"));

  h2Server = http2.createSecureServer({ key, cert, allowHTTP1: false });
  h2Server.on("secureConnection", () => (h2Connections += 1));
  h2Server.on("session", (session) => {
    h2Sessions.push(session);
    session.on("close", () => (h2ClosedConnections += 1));
  });
  h2Server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      const path = String(headers[":path"]);
      seen.push({
        protocol: "h2",
        method: String(headers[":method"]),
        path,
        body: Buffer.concat(chunks),
        headers: plainHeaders(headers),
      });
      if (path === "/sse") {
        stream.respond({ ":status": 200, "content-type": "text/event-stream" });
        let index = 0;
        const timer = setInterval(() => {
          if (stream.destroyed) return clearInterval(timer);
          stream.write(`data: ${index}\n\n`);
          index += 1;
          if (index === 4) {
            clearInterval(timer);
            stream.end();
          }
        }, 20);
        stream.on("close", () => {
          clearInterval(timer);
          // The provider sees a cancelled stream and can stop generating.
          if (index < 4) cancelledStreams += 1;
        });
        return;
      }
      if (path === "/sse-long") {
        stream.respond({ ":status": 200, "content-type": "text/event-stream" });
        let index = 0;
        const timer = setInterval(() => {
          if (stream.destroyed) return clearInterval(timer);
          stream.write(`data: ${index}\n\n`);
          index += 1;
          if (index === 20) {
            clearInterval(timer);
            stream.end();
          }
        }, 25);
        stream.on("close", () => clearInterval(timer));
        return;
      }
      if (path === "/slow") {
        const timer = setTimeout(() => {
          if (!stream.destroyed) {
            stream.respond({ ":status": 200 });
            stream.end("late");
          }
        }, 2_000);
        stream.on("close", () => clearTimeout(timer));
        return;
      }
      const status = path === "/rate-limited" ? 429 : headers[":method"] === "HEAD" ? 404 : 200;
      stream.respond({ ":status": status, "content-type": "application/json", "retry-after": "1" });
      stream.end(
        headers[":method"] === "HEAD"
          ? undefined
          : JSON.stringify({ bytes: Buffer.concat(chunks).length }),
      );
    });
  });
  await new Promise<void>((resolve) => h2Server.listen(0, "127.0.0.1", resolve));
  h2Origin = `https://localhost:${(h2Server.address() as AddressInfo).port}`;

  h1Server = https.createServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({
        protocol: `h${request.httpVersion}`,
        method: request.method ?? "",
        path: request.url ?? "",
        body: Buffer.concat(chunks),
        headers: plainHeaders(request.headers),
      });
      response.end(JSON.stringify({ bytes: Buffer.concat(chunks).length }));
    });
  });
  await new Promise<void>((resolve) => h1Server.listen(0, "127.0.0.1", resolve));
  h1Origin = `https://localhost:${(h1Server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  h2Server?.close();
  h1Server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function pool(options: Parameters<typeof createModelProviderConnectionPool>[0] = {}) {
  return createModelProviderConnectionPool({ ...options, sessionOptions: { tls: { ca: cert } } });
}

async function withPool<T>(
  options: Parameters<typeof createModelProviderConnectionPool>[0],
  run: (pool: ModelProviderConnectionPool) => Promise<T>,
): Promise<T> {
  const created = pool(options);
  try {
    return await run(created);
  } finally {
    created.close();
  }
}

function replayableStream(text: string, chunkSize = 7_000): () => ReadableStream<Uint8Array> {
  return () => {
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
        offset += chunkSize;
      },
    });
  };
}

const FACTORY = Symbol.for("opengeni.replayable-request-body-factory");

test("sends string and streamed bodies byte for byte over one HTTP/2 connection", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const before = h2Connections;
    const text = JSON.stringify({ input: "é😀".repeat(20_000), n: 1 });
    const factory = replayableStream(text);
    const stringResponse = await connections.fetch(`${h2Origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test" },
      body: text,
    });
    expect(await stringResponse.json()).toEqual({ bytes: Buffer.byteLength(text) });
    const streamResponse = await connections.fetch(`${h2Origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: factory(),
      duplex: "half",
      [FACTORY]: factory,
    } as RequestInit);
    expect(await streamResponse.json()).toEqual({ bytes: Buffer.byteLength(text) });
    const [first, second] = seen.slice(-2);
    expect(first?.protocol).toBe("h2");
    expect(first?.body.equals(Buffer.from(text))).toBe(true);
    expect(second?.body.equals(Buffer.from(text))).toBe(true);
    expect(first?.headers.authorization).toBe("Bearer test");
    await Promise.all(
      Array.from({ length: 32 }, () =>
        connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" }).then((r) => r.text()),
      ),
    );
    expect(h2Connections - before).toBe(1);
    expect(connections.origins()).toEqual([
      { origin: h2Origin, protocol: "h2", keepWarmRequests: 0, http1Fallbacks: 0 },
    ]);
  });
});

test("streams server-sent events chunk by chunk", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const response = await connections.fetch(`${h2Origin}/sse`, { method: "POST", body: "{}" });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value));
    }
    expect(chunks.join("")).toBe("data: 0\n\ndata: 1\n\ndata: 2\n\ndata: 3\n\n");
    expect(chunks.length).toBeGreaterThan(1);
  });
});

test("passes provider error responses through unchanged", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const response = await connections.fetch(`${h2Origin}/rate-limited`, {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(await response.json()).toEqual({ bytes: 2 });
  });
});

test("honours caller aborts, before and during a response, and timeouts", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}", signal: aborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });

    const midStream = new AbortController();
    const response = await connections.fetch(`${h2Origin}/sse`, {
      method: "POST",
      body: "{}",
      signal: midStream.signal,
    });
    const reader = response.body!.getReader();
    await reader.read();
    midStream.abort(new Error("caller went away"));
    await expect(reader.read()).rejects.toThrow("caller went away");
    const cancelled = () => cancelledStreams;
    for (let wait = 0; wait < 20 && cancelled() === 0; wait += 1) await Bun.sleep(10);
    expect(cancelledStreams).toBe(1);

    const startedAt = performance.now();
    await expect(
      connections.fetch(`${h2Origin}/slow`, {
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(100),
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(performance.now() - startedAt).toBeLessThan(1_500);

    // The connection still serves later calls.
    const after = await connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
    expect(after.status).toBe(200);
    await after.text();
  });
});

test("falls back to HTTP/1.1 before sending when an origin refuses HTTP/2", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const before = seen.length;
    const text = JSON.stringify({ input: "x".repeat(50_000) });
    const factory = replayableStream(text);
    const first = await connections.fetch(`${h1Origin}/v1/responses`, {
      method: "POST",
      body: factory(),
      duplex: "half",
      [FACTORY]: factory,
    } as RequestInit);
    expect(await first.json()).toEqual({ bytes: text.length });
    const second = await connections.fetch(`${h1Origin}/v1/responses`, {
      method: "POST",
      body: text,
    });
    expect(await second.json()).toEqual({ bytes: text.length });
    const requests = seen.slice(before);
    // Exactly the two requests arrive, each once and whole, over HTTP/1.1.
    expect(requests.map((r) => [r.protocol, r.path, r.body.length])).toEqual([
      ["h1.1", "/v1/responses", text.length],
      ["h1.1", "/v1/responses", text.length],
    ]);
    expect(connections.origins()).toEqual([
      { origin: h1Origin, protocol: "h1", keepWarmRequests: 0, http1Fallbacks: 1 },
    ]);
  });
});

test("sends a one-shot stream to an unknown origin over HTTP/1.1 instead of risking it", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const before = seen.length;
    const response = await connections.fetch(`${h1Origin}/once`, {
      method: "POST",
      body: replayableStream("abc")(),
      duplex: "half",
    } as RequestInit);
    expect(await response.json()).toEqual({ bytes: 3 });
    expect(seen.slice(before).map((r) => r.protocol)).toEqual(["h1.1"]);
    expect(connections.origins()[0]?.protocol).toBe("unknown");
  });
});

test("keeps an HTTP/2 origin warm while recently used, then lets it go", async () => {
  let clock = 1_000_000;
  await withPool(
    { keepWarmIntervalMs: 40, keepWarmWindowMs: 10_000, now: () => clock },
    async (connections) => {
      const before = h2Connections;
      const response = await connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
      await response.text();
      const heads = () => seen.filter((r) => r.method === "HEAD").length;
      const headsBefore = heads();
      clock += 50;
      await Bun.sleep(120);
      expect(heads()).toBeGreaterThanOrEqual(headsBefore + 1);
      const warmHead = seen.findLast((r) => r.method === "HEAD");
      expect(warmHead?.path).toBe("/");
      expect(warmHead?.headers.authorization).toBeUndefined();
      expect(connections.origins()[0]?.keepWarmRequests).toBeGreaterThanOrEqual(1);
      // Past the window, warm-ups stop.
      clock += 20_000;
      await Bun.sleep(100);
      const settled = heads();
      clock += 50;
      await Bun.sleep(150);
      expect(heads()).toBe(settled);
      expect(h2Connections - before).toBe(1);
    },
  );
});

test("forgets an HTTP/2 origin after its keep-warm window and reopens it cleanly", async () => {
  let clock = 2_000_000;
  await withPool(
    { keepWarmIntervalMs: 40, keepWarmWindowMs: 10_000, now: () => clock },
    async (connections) => {
      const before = h2Connections;
      const first = await connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
      await first.text();
      const serverSession = h2Sessions.at(-1)!;
      expect(connections.origins().map((state) => state.origin)).toEqual([h2Origin]);
      // Past the window the warm-up timer forgets the origin and closes its session.
      clock += 20_000;
      for (let wait = 0; wait < 50 && connections.origins().length > 0; wait += 1) {
        await Bun.sleep(20);
      }
      expect(connections.origins()).toEqual([]);
      for (let wait = 0; wait < 50 && !serverSession.destroyed; wait += 1) await Bun.sleep(20);
      expect(serverSession.destroyed).toBe(true);
      // A later call opens a new session and connection.
      const again = await connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
      expect(await again.json()).toEqual({ bytes: 2 });
      expect(connections.origins()).toEqual([
        { origin: h2Origin, protocol: "h2", keepWarmRequests: 0, http1Fallbacks: 0 },
      ]);
      expect(h2Connections - before).toBe(2);
    },
  );
});

test("forgets idle origins lazily on a later call, never one waiting for a response", async () => {
  let clock = 3_000_000;
  await withPool(
    { keepWarmIntervalMs: 0, keepWarmWindowMs: 10_000, now: () => clock },
    async (connections) => {
      const h1 = await connections.fetch(`${h1Origin}/v1/x`, { method: "POST", body: "{}" });
      await h1.text();
      // The slow response arrives after 2 s; until then the request is in flight.
      const slow = connections.fetch(`${h2Origin}/slow`, { method: "POST", body: "{}" });
      await Bun.sleep(50);
      clock += 20_000;
      const again = await connections.fetch(`${h1Origin}/v1/x`, { method: "POST", body: "{}" });
      await again.text();
      // The idle HTTP/1.1 origin was forgotten and reopened (so it is now listed
      // after the other origin); the origin with a request in flight was kept.
      expect(connections.origins().map((state) => state.origin)).toEqual([h2Origin, h1Origin]);
      expect(await (await slow).text()).toBe("late");
      clock += 20_000;
      const last = await connections.fetch(`${h1Origin}/v1/x`, { method: "POST", body: "{}" });
      await last.text();
      expect(connections.origins().map((state) => state.origin)).toEqual([h1Origin]);
    },
  );
});

test("lets in-flight streams finish byte for byte when the provider sends a graceful GOAWAY", async () => {
  await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
    const before = h2Connections;
    const responses = await Promise.all(
      [0, 1, 2].map(() =>
        connections.fetch(`${h2Origin}/sse-long`, { method: "POST", body: "{}" }),
      ),
    );
    const readers = responses.map((response) => response.body!.getReader());
    const decoder = new TextDecoder();
    const texts = (await Promise.all(readers.map((reader) => reader.read()))).map((chunk) =>
      decoder.decode(chunk.value),
    );
    expect(h2Connections - before).toBe(1);
    // Like a load balancer rotating connections: GOAWAY with NO_ERROR and a
    // last-stream-id that covers the three open streams.
    const serverSession = h2Sessions.at(-1)!;
    serverSession.close();
    await Bun.sleep(30);
    const fresh = await connections.fetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
    expect(await fresh.json()).toEqual({ bytes: 2 });
    // The new call went to a new connection while the old one still serves its streams.
    expect(h2Connections - before).toBe(2);
    expect(serverSession.destroyed).toBe(false);
    const bodies = await Promise.all(
      readers.map(async (reader, index) => {
        let text = texts[index]!;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return text;
          text += decoder.decode(value);
        }
      }),
    );
    expect(bodies).toEqual([LONG_SSE, LONG_SSE, LONG_SSE]);
  });
});

test("goes through an egress proxy over HTTP/1.1, and uses HTTP/2 for NO_PROXY origins", async () => {
  const versions: string[] = [];
  const dual = http2.createSecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      versions.push(request.httpVersion);
      response.end(JSON.stringify({ bytes: Buffer.concat(chunks).length }));
    });
  });
  await new Promise<void>((resolve) => dual.listen(0, "127.0.0.1", resolve));
  const dualOrigin = `https://localhost:${(dual.address() as AddressInfo).port}`;
  const tunnels: string[] = [];
  const proxy = http.createServer((_request, response) => {
    response.writeHead(405);
    response.end();
  });
  proxy.on("connect", (request, socket, head) => {
    tunnels.push(request.url ?? "");
    const [host, port] = (request.url ?? "").split(":");
    const upstream = net.connect(Number(port), host === "localhost" ? "127.0.0.1" : host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const saved = { HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: process.env.NO_PROXY };
  const text = JSON.stringify({ input: "p".repeat(10_000) });
  const call = async (connections: ModelProviderConnectionPool) => {
    const response = await connections.fetch(`${dualOrigin}/v1/responses`, {
      method: "POST",
      body: text,
    });
    expect(await response.json()).toEqual({ bytes: text.length });
  };
  try {
    process.env.HTTPS_PROXY = proxyUrl;
    await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
      await call(connections);
      await call(connections);
      // Bun refuses HTTP/2 through the proxy before opening a tunnel, so each
      // request is sent once, over HTTP/1.1 through the proxy.
      expect(versions).toEqual(["1.1", "1.1"]);
      expect(tunnels.length).toBeGreaterThanOrEqual(1);
      expect(connections.origins()).toEqual([
        { origin: dualOrigin, protocol: "h1", keepWarmRequests: 0, http1Fallbacks: 1 },
      ]);
    });
    process.env.NO_PROXY = "localhost";
    const tunnelsBefore = tunnels.length;
    await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
      await call(connections);
      expect(versions.at(-1)).toBe("2.0");
      expect(tunnels.length).toBe(tunnelsBefore);
      expect(connections.origins()[0]?.protocol).toBe("h2");
    });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    dual.close();
    proxy.close();
  }
});

test("passes plain HTTP and Request objects through untouched", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("plain") });
  try {
    await withPool({}, async (connections) => {
      const plain = await connections.fetch(`http://127.0.0.1:${server.port}/`);
      expect(await plain.text()).toBe("plain");
      const request = await connections.fetch(new Request(`http://127.0.0.1:${server.port}/`));
      expect(await request.text()).toBe("plain");
      expect(connections.origins()).toEqual([]);
    });
  } finally {
    await server.stop(true);
  }
});

test("uses pooled HTTP/1.1 everywhere when HTTP/2 is turned off", async () => {
  await withPool({ http2: false }, async (connections) => {
    const before = seen.length;
    const response = await connections.fetch(`${h1Origin}/off`, { method: "POST", body: "{}" });
    expect(await response.json()).toEqual({ bytes: 2 });
    expect(seen.slice(before).map((r) => r.protocol)).toEqual(["h1.1"]);
    expect(connections.origins()[0]).toMatchObject({ protocol: "h1", http1Fallbacks: 0 });
  });
});

test("warm connections do not retain the async context of finished callers", async () => {
  const context = new AsyncLocalStorage<{ label: string; payload: Uint8Array }>();
  const finalized = new Set<string>();
  const registry = new FinalizationRegistry<string>((label) => finalized.add(label));
  const labels: string[] = [];
  await withPool({ keepWarmIntervalMs: 60_000 }, async (connections) => {
    await Promise.all(
      [0, 1, 2].map(async (index) => {
        const label = `caller-${index}`;
        const value = { label, payload: new Uint8Array(1024 * 1024) };
        registry.register(value, label);
        labels.push(label);
        await context.run(value, async () => {
          const response = await connections.fetch(`${h2Origin}/v1/x`, {
            method: "POST",
            body: "{}",
          });
          await response.text();
        });
      }),
    );
    for (let round = 0; round < 10 && finalized.size < labels.length; round += 1) {
      Bun.gc(true);
      await Bun.sleep(50);
    }
    expect(labels.filter((label) => !finalized.has(label))).toEqual([]);
  });
}, 30_000);

test("reconfiguring with the same settings keeps the process-wide warm connection", async () => {
  const sessionOptions = { tls: { ca: cert } };
  const call = async () => {
    const response = await modelProviderFetch(`${h2Origin}/v1/x`, { method: "POST", body: "{}" });
    await response.text();
  };
  try {
    configureModelProviderConnections({ keepWarmIntervalMs: 0, sessionOptions });
    const before = h2Connections;
    await call();
    configureModelProviderConnections({ keepWarmIntervalMs: 0, sessionOptions });
    await call();
    expect(h2Connections - before).toBe(1);
    configureModelProviderConnections({ keepWarmIntervalMs: 0, sessionOptions, http2: true });
    await call();
    expect(h2Connections - before).toBe(2);
  } finally {
    configureModelProviderConnections({});
  }
});

// node:http2 cannot send every frame a provider can (an error GOAWAY while the
// socket stays up, a refused stream), so these tests write the frames.
function http2Frame(type: number, flags: number, streamId: number, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header.writeUIntBE(payload.length, 0, 3);
  header[3] = type;
  header[4] = flags;
  header.writeUInt32BE(streamId, 5);
  return Buffer.concat([header, payload]);
}
function uint32(...values: number[]) {
  const buffer = Buffer.alloc(4 * values.length);
  values.forEach((value, index) => buffer.writeUInt32BE(value, 4 * index));
  return buffer;
}
const NO_ERROR = 0;
const INTERNAL_ERROR = 2;
const REFUSED_STREAM = 7;
const CANCEL = 8;
const resetStream = (id: number, code: number) => http2Frame(3, 0, id, uint32(code));
const goAway = (lastId: number, code: number) => http2Frame(7, 0, 0, uint32(lastId, code));
/** `:status: 200`, from the HPACK static table. */
const okHeaders = (id: number) => http2Frame(1, 4, id, Buffer.from([0x88]));
const bodyData = (id: number, text: string, end: boolean) =>
  http2Frame(0, end ? 1 : 0, id, Buffer.from(text));

/** A TLS server that hands each complete HTTP/2 request to `onRequest`. */
async function withFrameServer(
  onRequest: (socket: tls.TLSSocket, streamId: number, requestNumber: number) => void,
  run: (origin: string, state: { connections: number; requests: number }) => Promise<void>,
) {
  const state = { connections: 0, requests: 0 };
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer({ key, cert, ALPNProtocols: ["h2"] }, (socket) => {
    state.connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.write(http2Frame(4, 0, 0));
    let pending = Buffer.alloc(0);
    let prefaceRead = false;
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      if (!prefaceRead) {
        if (pending.length < 24) return;
        pending = pending.subarray(24);
        prefaceRead = true;
      }
      while (pending.length >= 9) {
        const length = pending.readUIntBE(0, 3);
        if (pending.length < 9 + length) return;
        const type = pending[3]!;
        const flags = pending[4]!;
        const streamId = pending.readUInt32BE(5) & 0x7fffffff;
        const payload = Buffer.from(pending.subarray(9, 9 + length));
        pending = pending.subarray(9 + length);
        if (type === 4 && !(flags & 1)) socket.write(http2Frame(4, 1, 0));
        if (type === 6 && !(flags & 1)) socket.write(http2Frame(6, 1, 0, payload));
        // The end of a request: HEADERS or DATA with END_STREAM.
        if ((type === 0 || type === 1) && flags & 1) {
          state.requests += 1;
          onRequest(socket, streamId, state.requests);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`https://localhost:${(server.address() as AddressInfo).port}`, state);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}

async function until(condition: () => boolean) {
  for (let wait = 0; wait < 200 && !condition(); wait += 1) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

/** The body text, or the code of the error that ended the call. */
async function bodyOrCode(connections: ModelProviderConnectionPool, url: string) {
  try {
    return await (await connections.fetch(url, { method: "POST", body: "{}" })).text();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // Consumers recognize a lost call by this list, so it must match Bun.
    expect(HTTP2_CONNECTION_LOST_CODES as readonly unknown[]).toContain(code);
    return code;
  }
}

for (const midResponse of [false, true]) {
  const when = midResponse ? "midway through the response" : "before the response starts";

  for (const [name, code] of [
    ["NO_ERROR", NO_ERROR],
    ["INTERNAL_ERROR", INTERNAL_ERROR],
    ["CANCEL", CANCEL],
  ] as const) {
    test(`a stream reset with ${name} ${when} ends that call once and spares its sibling`, async () => {
      let first = 0;
      await withFrameServer(
        (socket, id, request) => {
          if (request === 1) {
            first = id;
            return;
          }
          if (midResponse) socket.write(okHeaders(first));
          if (midResponse) socket.write(bodyData(first, "partial", false));
          setTimeout(() => {
            socket.write(resetStream(first, code));
            socket.write(Buffer.concat([okHeaders(id), bodyData(id, "whole", true)]));
          }, 20);
        },
        async (origin, state) => {
          await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
            const reset = bodyOrCode(connections, `${origin}/reset`);
            await until(() => state.requests === 1);
            const sibling = bodyOrCode(connections, `${origin}/sibling`);
            expect(await Promise.all([reset, sibling])).toEqual(["HTTP2StreamReset", "whole"]);
            // The provider may have processed it, so the transport never resends.
            expect(state).toEqual({ connections: 1, requests: 2 });
          });
        },
      );
    });
  }

  test(`an error GOAWAY ${when} ends every call on the connection, each sent once`, async () => {
    const open: number[] = [];
    await withFrameServer(
      (socket, id) => {
        open.push(id);
        if (open.length < 2) return;
        if (midResponse) {
          for (const stream of open) {
            socket.write(Buffer.concat([okHeaders(stream), bodyData(stream, "partial", false)]));
          }
        }
        setTimeout(() => socket.write(goAway(id, INTERNAL_ERROR)), 20);
      },
      async (origin, state) => {
        await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
          const first = bodyOrCode(connections, `${origin}/a`);
          await until(() => state.requests === 1);
          const second = bodyOrCode(connections, `${origin}/b`);
          expect(await Promise.all([first, second])).toEqual(["HTTP2GoAway", "HTTP2GoAway"]);
          expect(state).toEqual({ connections: 1, requests: 2 });
        });
      },
    );
  });
}

test("a stream refused before the response is resent by the runtime, one refused midway is not", async () => {
  await withFrameServer(
    (socket, id, request) => {
      if (request === 1) {
        socket.write(resetStream(id, REFUSED_STREAM));
      } else if (request === 2) {
        socket.write(Buffer.concat([okHeaders(id), bodyData(id, "resent", true)]));
      } else {
        socket.write(Buffer.concat([okHeaders(id), bodyData(id, "partial", false)]));
        setTimeout(() => socket.write(resetStream(id, REFUSED_STREAM)), 20);
      }
    },
    async (origin, state) => {
      await withPool({ keepWarmIntervalMs: 0 }, async (connections) => {
        expect(await bodyOrCode(connections, `${origin}/refused`)).toBe("resent");
        expect(state.requests).toBe(2);
        expect(await bodyOrCode(connections, `${origin}/midway`)).toBe("HTTP2RefusedStream");
        expect(state.requests).toBe(3);
      });
    },
  );
});
