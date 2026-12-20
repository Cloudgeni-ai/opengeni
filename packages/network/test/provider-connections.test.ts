import { afterAll, beforeAll, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http2 from "node:http2";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import {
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
let cancelledStreams = 0;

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
