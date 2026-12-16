import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";

/**
 * The HTTP/1.1 client every Google Antigravity request goes through. It writes
 * requests the way Go's net/http client (the official CLI) does: request line,
 * Host, User-Agent, Content-Length, the remaining headers in canonical form and
 * sorted order, then Accept-Encoding: gzip, which it adds itself and therefore
 * decodes transparently. No ALPN is offered, so the exchange stays HTTP/1.1, and
 * idle connections are reused per host like Go's default transport.
 */
export type WireRequest = {
  method: "GET" | "POST";
  url: string;
  /** Header names in any case; Host, Content-Length and Accept-Encoding are added here. */
  headers: Record<string, string>;
  body?: Uint8Array;
  signal?: AbortSignal;
};

export type WireConnect = (target: { host: string; port: number }) => Duplex | Promise<Duplex>;

export const GO_HTTP_USER_AGENT = "Go-http-client/1.1";
const MAX_IDLE_PER_HOST = 2;
const IDLE_TIMEOUT_MS = 90_000;
const MAX_HEAD_BYTES = 64 * 1024;

/** Go's textproto.CanonicalMIMEHeaderKey for ordinary token header names. */
export function canonicalHeaderName(name: string): string {
  return name
    .toLowerCase()
    .split("-")
    .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join("-");
}

const FIRST = new Set(["host", "user-agent", "content-length", "transfer-encoding", "trailer"]);

/** The header block Go writes for a client request, in its order. */
export function wireHeaderLines(
  host: string,
  headers: Record<string, string>,
  contentLength: number | null,
): [string, string][] {
  const rest = new Map<string, string>();
  let userAgent = GO_HTTP_USER_AGENT;
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/u.test(name) || /[\r\n]/u.test(value)) throw new Error("Invalid header");
    const lower = name.toLowerCase();
    if (lower === "user-agent") userAgent = value;
    else if (lower === "accept-encoding" || FIRST.has(lower)) continue;
    else rest.set(canonicalHeaderName(name), value);
  }
  const lines: [string, string][] = [
    ["Host", host],
    ["User-Agent", userAgent],
  ];
  if (contentLength !== null) lines.push(["Content-Length", String(contentLength)]);
  for (const name of [...rest.keys()].sort()) lines.push([name, rest.get(name)!]);
  lines.push(["Accept-Encoding", "gzip"]);
  return lines;
}

/** gzip as Go's compress/gzip writes its header: no mtime, XFL 0, OS unknown (255). */
export function goGzip(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(gzipSync(data));
  out[4] = 0;
  out[5] = 0;
  out[6] = 0;
  out[7] = 0;
  out[8] = 0;
  out[9] = 255;
  return out;
}

class Reader {
  private chunks: Buffer[] = [];
  private size = 0;
  private done = false;
  received = false;
  private failure: unknown;
  private wake: (() => void) | undefined;
  private readonly onData = (chunk: Buffer) => {
    this.received = true;
    this.chunks.push(chunk);
    this.size += chunk.length;
    if (this.size > 1 << 20) this.socket.pause();
    this.notify();
  };
  private readonly onEnd = () => {
    this.done = true;
    this.notify();
  };
  private readonly onError = (error: unknown) => {
    this.failure ??= error;
    this.done = true;
    this.notify();
  };
  constructor(readonly socket: Duplex) {
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
  }
  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
  private async more() {
    if (this.failure) throw this.failure;
    if (this.done) throw new Error("Connection closed before the response completed");
    this.socket.resume();
    await new Promise<void>((resolve) => (this.wake = resolve));
    if (this.failure) throw this.failure;
  }
  private take(count: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    const head = all.subarray(0, count);
    const tail = all.subarray(count);
    this.chunks = tail.length ? [tail] : [];
    this.size = tail.length;
    if (this.size <= 1 << 20) this.socket.resume();
    return head;
  }
  async line(limit = MAX_HEAD_BYTES): Promise<string> {
    for (;;) {
      const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      this.chunks = all.length ? [all] : [];
      const end = all.indexOf("\r\n");
      if (end >= 0) {
        const text = all.subarray(0, end).toString("latin1");
        this.take(end + 2);
        return text;
      }
      if (all.length > limit) throw new Error("Response header too large");
      await this.more();
    }
  }
  async exactly(count: number): Promise<Buffer> {
    while (this.size < count) await this.more();
    return this.take(count);
  }
  /** Up to `max` bytes, or null at a clean end of stream. */
  async some(max: number): Promise<Buffer | null> {
    while (!this.size) {
      if (this.done && !this.failure) return null;
      await this.more();
    }
    return this.take(Math.min(max, this.size));
  }
  get buffered() {
    return this.size;
  }
  get closed() {
    return this.done;
  }
  detach() {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    this.socket.off("error", this.onError);
  }
}

type Idle = { socket: Duplex; timer: ReturnType<typeof setTimeout>; unwatch: () => void };

export class WireClient {
  private readonly idle = new Map<string, Idle[]>();
  constructor(private readonly connectTo: WireConnect = defaultConnect) {}

  private take(key: string): Duplex | undefined {
    const list = this.idle.get(key);
    for (let entry = list?.pop(); entry; entry = list?.pop()) {
      clearTimeout(entry.timer);
      entry.unwatch();
      if (!entry.socket.destroyed && entry.socket.readable && entry.socket.writable)
        return entry.socket;
      entry.socket.destroy();
    }
    return undefined;
  }

  private release(key: string, socket: Duplex) {
    const list = this.idle.get(key) ?? [];
    if (list.length >= MAX_IDLE_PER_HOST || socket.destroyed) {
      socket.destroy();
      return;
    }
    // An idle connection the server closes (or writes to) is dropped, never handed out.
    const drop = () => {
      const index = list.indexOf(entry);
      if (index >= 0) list.splice(index, 1);
      clearTimeout(entry.timer);
      entry.unwatch();
      socket.destroy();
    };
    const entry: Idle = {
      socket,
      timer: setTimeout(drop, IDLE_TIMEOUT_MS),
      unwatch: () => {
        socket.off("close", drop);
        socket.off("end", drop);
        socket.off("error", drop);
        socket.off("data", drop);
      },
    };
    entry.timer.unref?.();
    socket.on("close", drop);
    socket.on("end", drop);
    socket.on("error", drop);
    socket.on("data", drop);
    list.push(entry);
    this.idle.set(key, list);
  }

  async request(request: WireRequest): Promise<Response> {
    const url = new URL(request.url);
    const key = `${url.hostname}:${url.port || 443}`;
    const reused = this.take(key);
    if (!reused) return await this.exchange(request, undefined);
    try {
      return await this.exchange(request, reused);
    } catch (error) {
      // A pooled connection the server had already closed: nothing was answered,
      // so the request is sent once on a new connection, as Go's transport does.
      if (error instanceof StaleConnection && !request.signal?.aborted)
        return await this.exchange(request, undefined);
      throw error instanceof StaleConnection ? error.cause : error;
    }
  }

  private async exchange(request: WireRequest, reused: Duplex | undefined): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      throw new Error("Unexpected Antigravity URL");
    const port = url.port ? Number(url.port) : 443;
    const host = url.host;
    const key = `${url.hostname}:${port}`;
    const signal = request.signal;
    signal?.throwIfAborted();
    const body = request.body;
    const length = body ? body.length : request.method === "POST" ? 0 : null;
    const head =
      `${request.method} ${url.pathname}${url.search} HTTP/1.1\r\n` +
      wireHeaderLines(host, request.headers, length)
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join("") +
      "\r\n";
    const socket = reused ?? (await this.connectTo({ host: url.hostname, port }));
    const reader = new Reader(socket);
    const abort = () => socket.destroy(signal?.reason ?? new Error("Aborted"));
    signal?.addEventListener("abort", abort, { once: true });
    const fail = (error: unknown): never => {
      signal?.removeEventListener("abort", abort);
      reader.detach();
      socket.destroy();
      if (reused && !reader.received && !signal?.aborted) throw new StaleConnection(error);
      throw signal?.aborted ? (signal.reason ?? error) : error;
    };
    let status: number;
    const headers = new Headers();
    let close = false;
    try {
      socket.write(body?.length ? Buffer.concat([Buffer.from(head, "latin1"), body]) : head);
      for (;;) {
        const statusLine = await reader.line();
        const match = /^HTTP\/1\.([01]) (\d{3})(?: .*)?$/u.exec(statusLine);
        if (!match) throw new Error("Malformed HTTP response");
        status = Number(match[2]);
        close = match[1] === "0";
        headers.forEach((_value, name) => headers.delete(name));
        let total = 0;
        for (;;) {
          const line = await reader.line();
          if (!line) break;
          total += line.length;
          if (total > MAX_HEAD_BYTES) throw new Error("Response header too large");
          const colon = line.indexOf(":");
          if (colon <= 0) throw new Error("Malformed HTTP response header");
          headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
        }
        if (status >= 100 && status < 200) continue;
        break;
      }
    } catch (error) {
      return fail(error);
    }
    if (/\bclose\b/iu.test(headers.get("connection") ?? "")) close = true;
    const chunked = /\bchunked\b/iu.test(headers.get("transfer-encoding") ?? "");
    const declared = headers.get("content-length");
    let remaining = chunked ? null : declared != null ? Number(declared) : null;
    if (remaining !== null && (!Number.isSafeInteger(remaining) || remaining < 0))
      return fail(new Error("Malformed Content-Length"));
    const empty = status === 204 || status === 304 || (remaining === 0 && !chunked);
    if (!chunked && remaining === null) close = true;
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      reader.detach();
      if (close || reader.buffered || reader.closed) socket.destroy();
      else this.release(key, socket);
    };
    let chunkLeft = 0;
    let trailers = false;
    const pull = async (): Promise<Buffer | null> => {
      if (chunked) {
        if (trailers) return null;
        if (!chunkLeft) {
          const sizeLine = await reader.line();
          const size = Number.parseInt(sizeLine.split(";")[0]!.trim(), 16);
          if (!Number.isSafeInteger(size) || size < 0) throw new Error("Malformed chunk");
          if (size === 0) {
            while (await reader.line()) {
              // Trailers are not used.
            }
            trailers = true;
            return null;
          }
          chunkLeft = size;
        }
        const data = await reader.some(chunkLeft);
        if (!data) throw new Error("Connection closed inside a chunk");
        chunkLeft -= data.length;
        if (!chunkLeft) await reader.exactly(2);
        return data;
      }
      if (remaining === null) return await reader.some(64 * 1024);
      if (!remaining) return null;
      const data = await reader.some(remaining);
      if (!data) throw new Error("Connection closed before the body completed");
      remaining -= data.length;
      return data;
    };
    let raw: ReadableStream<Uint8Array> | null = null;
    if (empty) finish();
    else {
      raw = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const data = await pull();
            if (data) controller.enqueue(new Uint8Array(data));
            else {
              finish();
              controller.close();
            }
          } catch (error) {
            signal?.removeEventListener("abort", abort);
            reader.detach();
            socket.destroy();
            controller.error(signal?.aborted ? (signal.reason ?? error) : error);
          }
        },
        cancel() {
          signal?.removeEventListener("abort", abort);
          reader.detach();
          socket.destroy();
        },
      });
    }
    let stream = raw;
    if (raw && /^\s*gzip\s*$/iu.test(headers.get("content-encoding") ?? "")) {
      stream = raw.pipeThrough(
        new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      );
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
    return new Response(stream, { status: status!, headers });
  }
}

class StaleConnection extends Error {
  constructor(override readonly cause: unknown) {
    super("Stale connection");
  }
}

/** Go's ProxyFromEnvironment for an https request: HTTPS_PROXY unless NO_PROXY matches. */
export function wireProxyFor(
  host: string,
  port: number,
  env: Record<string, string | undefined> = process.env,
): URL | undefined {
  const raw = env.HTTPS_PROXY || env.https_proxy;
  if (!raw) return undefined;
  const exclusions = (env.NO_PROXY || env.no_proxy || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const name = host.toLowerCase();
  for (const item of exclusions) {
    if (item === "*") return undefined;
    const [pattern, only] = item.split(/:(?=\d+$)/u);
    if (only && Number(only) !== port) continue;
    const bare = pattern!.replace(/^\*?\./u, "");
    if (name === bare || name.endsWith(`.${bare}`)) return undefined;
  }
  const proxy = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `http://${raw}`);
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:")
    throw new Error("Unsupported HTTPS proxy");
  return proxy;
}

function settle<T extends Duplex>(socket: T, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/** A CONNECT tunnel as Go's transport opens it. */
async function tunnel(proxy: URL, host: string, port: number): Promise<Duplex> {
  const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
  const socket =
    proxy.protocol === "https:"
      ? await settle(
          tlsConnect({ host: proxy.hostname, port: proxyPort, servername: proxy.hostname }),
          "secureConnect",
        )
      : await settle(netConnect({ host: proxy.hostname, port: proxyPort }), "connect");
  const target = `${host}:${port}`;
  const auth =
    proxy.username || proxy.password
      ? `Proxy-Authorization: Basic ${Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString("base64")}\r\n`
      : "";
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nUser-Agent: ${GO_HTTP_USER_AGENT}\r\n${auth}\r\n`,
  );
  const reader = new Reader(socket);
  try {
    const status = await reader.line();
    while (await reader.line()) {
      // Proxy reply headers are not used.
    }
    if (!/^HTTP\/1\.[01] 200(?: |$)/u.test(status))
      throw new Error("HTTPS proxy refused the tunnel");
    if (reader.buffered) throw new Error("HTTPS proxy sent data before the tunnel opened");
  } catch (error) {
    reader.detach();
    socket.destroy();
    throw error;
  }
  reader.detach();
  return socket;
}

async function defaultConnect({ host, port }: { host: string; port: number }): Promise<Duplex> {
  const proxy = wireProxyFor(host, port);
  if (!proxy) return await settle(tlsConnect({ host, port, servername: host }), "secureConnect");
  const raw = await tunnel(proxy, host, port);
  try {
    return await settle(tlsConnect({ socket: raw, servername: host }), "secureConnect");
  } catch (error) {
    raw.destroy();
    throw error;
  }
}

/** The process-wide client. Tests replace `request` to observe what would be sent. */
export const antigravityWire: { request: (request: WireRequest) => Promise<Response> } = (() => {
  const client = new WireClient();
  return { request: (request) => client.request(request) };
})();

/** The headers a caller may set on a Google Antigravity request; the client adds the rest. */
const FORWARDED = [
  "user-agent",
  "authorization",
  "content-encoding",
  "content-type",
  "x-aicode-account-track",
] as const;

/**
 * `fetch` over the wire client, for the runtime's instrumented model path. A
 * body marked `Content-Encoding: gzip` is the JSON the runtime inspected and is
 * compressed only here, after every check has seen it.
 */
export const antigravityWireFetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") throw new Error("Unexpected Antigravity method");
  const given = new Headers(init?.headers);
  const headers: Record<string, string> = {};
  for (const name of FORWARDED) {
    const value = given.get(name);
    if (value !== null) headers[name] = value;
  }
  let body: Uint8Array | undefined =
    init?.body == null ? undefined : new Uint8Array(await new Response(init.body).arrayBuffer());
  if (body && /^gzip$/iu.test(headers["content-encoding"] ?? "")) body = goGzip(body);
  return await antigravityWire.request({
    method,
    url,
    headers,
    ...(body ? { body } : {}),
    ...(init?.signal ? { signal: init.signal } : {}),
  });
}) as typeof fetch;
