import { expect, test } from "bun:test";
import { createServer, connect, type Server, type Socket } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  WireClient,
  canonicalHeaderName,
  goGzip,
  wireHeaderLines,
  wireProxyFor,
} from "../src/wire";

/** A local server that records the bytes of each request it receives and answers from a script. */
async function server(replies: (request: Buffer, socket: Socket, index: number) => void) {
  const received: Buffer[] = [];
  const sockets: Socket[] = [];
  const instance: Server = createServer((socket) => {
    sockets.push(socket);
    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString("latin1");
      const length = Number(/^Content-Length: (\d+)$/imu.exec(head)?.[1] ?? 0);
      if (buffer.length < end + 4 + length) return;
      const request = buffer.subarray(0, end + 4 + length);
      buffer = buffer.subarray(end + 4 + length);
      received.push(request);
      replies(request, socket, received.length - 1);
    });
  });
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve));
  const port = (instance.address() as { port: number }).port;
  const client = new WireClient(() => connect({ host: "127.0.0.1", port }));
  return {
    client,
    received,
    sockets,
    close: () => {
      for (const socket of sockets) socket.destroy();
      instance.close();
    },
  };
}

const json = (body: unknown) => Buffer.from(JSON.stringify(body));

test("a JSON POST is written as Go's HTTP client writes it", async () => {
  const s = await server((_request, socket) => {
    socket.write(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
    );
  });
  try {
    const body = json({ project: "p" });
    const response = await s.client.request({
      method: "POST",
      url: "https://service.example.test/v1internal:loadCodeAssist",
      headers: {
        "X-Aicode-Account-Track": "consumer",
        "content-type": "application/json",
        Authorization: "Bearer fixture",
        "User-Agent": "agent/1.0",
        // These are the client's own to write.
        "Accept-Encoding": "identity",
        "Content-Length": "999",
      },
      body,
    });
    expect(await response.json()).toEqual({});
    expect(s.received[0]!.toString("latin1")).toBe(
      "POST /v1internal:loadCodeAssist HTTP/1.1\r\n" +
        "Host: service.example.test\r\n" +
        "User-Agent: agent/1.0\r\n" +
        `Content-Length: ${body.length}\r\n` +
        "Authorization: Bearer fixture\r\n" +
        "Content-Type: application/json\r\n" +
        "X-Aicode-Account-Track: consumer\r\n" +
        "Accept-Encoding: gzip\r\n\r\n" +
        '{"project":"p"}',
    );
  } finally {
    s.close();
  }
});

test("a GET has no length and defaults to Go's own User-Agent", async () => {
  const s = await server((_request, socket) => {
    socket.write("HTTP/1.1 204 No Content\r\n\r\n");
  });
  try {
    const response = await s.client.request({
      method: "GET",
      url: "https://service.example.test/v1alpha:fetchConfig?x=1",
      headers: { authorization: "Bearer fixture" },
    });
    expect(response.status).toBe(204);
    expect(s.received[0]!.toString("latin1")).toBe(
      "GET /v1alpha:fetchConfig?x=1 HTTP/1.1\r\n" +
        "Host: service.example.test\r\n" +
        "User-Agent: Go-http-client/1.1\r\n" +
        "Authorization: Bearer fixture\r\n" +
        "Accept-Encoding: gzip\r\n\r\n",
    );
  } finally {
    s.close();
  }
});

test("gzip and chunked replies are decoded; the connection is reused while idle", async () => {
  const payload = gzipSync(Buffer.from('data: {"ok":true}\n\n'));
  const s = await server((_request, socket, index) => {
    if (index === 0) {
      const half = Math.floor(payload.length / 2);
      const chunk = (bytes: Buffer) => `${bytes.length.toString(16)}\r\n`;
      socket.write(
        "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n",
      );
      socket.write(chunk(payload.subarray(0, half)));
      socket.write(payload.subarray(0, half));
      socket.write("\r\n");
      socket.write(chunk(payload.subarray(half)));
      socket.write(payload.subarray(half));
      socket.write("\r\n0\r\n\r\n");
    } else socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx");
  });
  try {
    const first = await s.client.request({
      method: "GET",
      url: "https://h.example.test/a",
      headers: {},
    });
    expect(first.headers.has("content-encoding")).toBe(false);
    expect(await first.text()).toBe('data: {"ok":true}\n\n');
    const second = await s.client.request({
      method: "GET",
      url: "https://h.example.test/b",
      headers: {},
    });
    expect(await second.text()).toBe("x");
    expect(s.sockets).toHaveLength(1);
  } finally {
    s.close();
  }
});

test("a pooled connection the server closed is replaced once, silently", async () => {
  const s = await server((_request, socket, index) => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n" + (index === 0 ? "a" : "b"));
  });
  try {
    expect(
      await (
        await s.client.request({ method: "GET", url: "https://h.example.test/", headers: {} })
      ).text(),
    ).toBe("a");
    s.sockets[0]!.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await (
        await s.client.request({ method: "GET", url: "https://h.example.test/", headers: {} })
      ).text(),
    ).toBe("b");
    expect(s.sockets).toHaveLength(2);
  } finally {
    s.close();
  }
});

test("header names are canonical and sorted between the fixed first and last lines", () => {
  expect(canonicalHeaderName("x-aicode-account-track")).toBe("X-Aicode-Account-Track");
  expect(
    wireHeaderLines("h", { "x-b": "1", "content-type": "t", authorization: "a" }, 5).map(
      ([name]) => name,
    ),
  ).toEqual([
    "Host",
    "User-Agent",
    "Content-Length",
    "Authorization",
    "Content-Type",
    "X-B",
    "Accept-Encoding",
  ]);
  expect(() => wireHeaderLines("h", { x: "a\r\nb" }, null)).toThrow();
});

test("gzip carries Go's header and round-trips", () => {
  const data = new TextEncoder().encode('{"a":1}'.repeat(50));
  const packed = goGzip(data);
  expect([...packed.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  expect(new Uint8Array(gunzipSync(packed))).toEqual(data);
});

test("HTTPS_PROXY and NO_PROXY follow Go's environment rules", () => {
  expect(wireProxyFor("a.example.test", 443, {})).toBeUndefined();
  expect(wireProxyFor("a.example.test", 443, { HTTPS_PROXY: "127.0.0.1:3128" })?.host).toBe(
    "127.0.0.1:3128",
  );
  expect(
    wireProxyFor("a.example.test", 443, {
      HTTPS_PROXY: "http://proxy.test:8080",
      NO_PROXY: "example.test",
    }),
  ).toBeUndefined();
  expect(
    wireProxyFor("a.other.test", 443, {
      HTTPS_PROXY: "http://proxy.test:8080",
      NO_PROXY: "example.test",
    })?.hostname,
  ).toBe("proxy.test");
});
