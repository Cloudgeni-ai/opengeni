import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const servers: Server[] = [];
let edge: ReturnType<typeof Bun.spawn>;
let edgePort = 0;
let otherPort = 0;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

function upstream(name: string): Server {
  return createServer((incoming, outgoing) => {
    outgoing.end(JSON.stringify({ name, url: incoming.url, host: incoming.headers.host }));
  });
}

// `path` goes out exactly as written; `fetch` would normalize it first.
function get(path: string): Promise<{ name: string; url: string; host: string }> {
  return new Promise((resolve, reject) => {
    request(
      { host: "127.0.0.1", port: edgePort, path, headers: { host: "edge.example" } },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve(JSON.parse(body)));
      },
    )
      .on("error", reject)
      .end();
  });
}

beforeAll(async () => {
  const api = await listen(upstream("api"));
  const objects = await listen(upstream("objects"));
  otherPort = await listen(upstream("other"));
  const reserved = createServer();
  edgePort = await listen(reserved);
  await new Promise((resolve) => reserved.close(resolve));
  edge = Bun.spawn([process.execPath, join(import.meta.dir, "dev-sandbox-edge.ts")], {
    env: {
      ...process.env,
      OPENGENI_SANDBOX_EDGE_PORT: String(edgePort),
      OPENGENI_SANDBOX_EDGE_API_ORIGIN: `http://127.0.0.1:${api}`,
      OPENGENI_SANDBOX_EDGE_OBJECT_ORIGIN: `http://127.0.0.1:${objects}`,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  // The first line says that it is listening.
  await (edge.stdout as ReadableStream<Uint8Array>).getReader().read();
});

afterAll(async () => {
  edge?.kill();
  await edge?.exited;
  for (const server of servers) server.close();
});

describe("sandbox development edge", () => {
  test("sends /v1 to the API and everything else to object storage, unchanged", async () => {
    expect(await get("/v1/files?a=1&b=%2F")).toEqual({
      name: "api",
      url: "/v1/files?a=1&b=%2F",
      host: "edge.example",
    });
    expect(await get("/bucket/a%20b?X-Amz-Signature=abc")).toEqual({
      name: "objects",
      url: "/bucket/a%20b?X-Amz-Signature=abc",
      host: "edge.example",
    });
  });

  test("keeps a path with repeated slashes on the configured upstream", async () => {
    expect(await get(`/.//127.0.0.1:${otherPort}/file`)).toEqual({
      name: "objects",
      url: `//127.0.0.1:${otherPort}/file`,
      host: "edge.example",
    });
  });
});
