// A large text body is sent as a stream, because Bun's fetch holds a text body
// in native memory until the response ends. Nothing else may change: not a
// byte on the wire, not a redirect, not an error.
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { withoutHeldText } from "../src/text-body";

const sockets = new Set<Socket>();
/** Records each raw request and answers by its path. */
const requests: string[] = [];
const server = createServer((socket) => {
  sockets.add(socket);
  let seen = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (data) => {
    seen = Buffer.concat([seen, data]);
    const head = seen.indexOf("\r\n\r\n");
    if (head < 0) return;
    const text = seen.subarray(0, head).toString("latin1");
    const size = head + 4 + Number(/content-length: (\d+)/i.exec(text)?.[1] ?? 0);
    if (seen.length < size) return;
    requests.push(seen.toString("latin1", 0, size));
    // A copy: a slice would keep the whole request.
    seen = Buffer.from(seen.subarray(size));
    const path = text.split(" ")[1]!;
    const status = /^\/(3\d\d)/.exec(path)?.[1];
    if (path === "/drop") socket.destroy();
    else if (status)
      socket.write(`HTTP/1.1 ${status} X\r\nlocation: /landed\r\ncontent-length: 0\r\n\r\n`);
    else if (path === "/open")
      socket.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n");
    else socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
  });
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
afterAll(() => {
  for (const socket of sockets) socket.destroy();
  server.close();
});

const plain = (input: string | URL | Request, init?: RequestInit) => fetch(input, init);
const streamed = withoutHeldText(plain);

/** What a caller sees of a request, and the raw requests the server got. */
async function outcome(send: typeof plain, path: string, init: RequestInit) {
  requests.length = 0;
  try {
    const response = await send(`${origin}${path}`, { method: "POST", ...init });
    const { status, redirected, url } = response;
    return { status, redirected, url, text: await response.text(), requests: [...requests] };
  } catch (error) {
    const { name, code, message } = error as Error & { code?: unknown };
    return { name, code, message, requests: [...requests] };
  }
}

const texts: Array<[string, string]> = [
  ["short", "{}"],
  ["ASCII", JSON.stringify({ text: "word ".repeat(100_000) })],
  ["other scripts", "æøå → 語 ".repeat(40_000)],
  // One unit before each cut, so that every cut would fall inside a pair.
  ["surrogate pairs across the cuts", `x${"🧱".repeat(100_000)}`],
  ["lone surrogates", `${"\ud800".repeat(70_000)}x${"\udc00".repeat(70_000)}`],
];
const headers = { "content-type": "application/json", "x-last": "1", accept: "text/event-stream" };

for (const [name, body] of texts) {
  test(`the request is the same bytes: ${name}`, async () => {
    for (const init of [{ body, headers }, { body }, { body, headers: new Headers(headers) }]) {
      const expected = await outcome(plain, "/", init);
      expect(expected).toMatchObject({ status: 200, text: "ok" });
      expect(await outcome(streamed, "/", init)).toEqual(expected);
    }
  });
}

test("a large text reaches fetch as a stream, any other body as it is", async () => {
  const bodies: unknown[] = [];
  const send = withoutHeldText(async (_input, init) => {
    bodies.push(init?.body);
    return new Response("ok");
  });
  const bytes = new Uint8Array(200_000);
  for (const body of ["x".repeat(200_000), "x", bytes, undefined])
    await send(origin, { method: "POST", body });
  expect(bodies[0]).toBeInstanceOf(ReadableStream);
  expect(bodies.slice(1)).toEqual(["x", bytes, undefined]);
});

test("a redirect is followed, refused or handed back as with a text body", async () => {
  const body = "x".repeat(200_000);
  for (const status of [301, 302, 303, 307, 308]) {
    for (const redirect of ["follow", "manual", "error"] as const) {
      const expected = await outcome(plain, `/${status}`, { body, headers, redirect });
      const actual = await outcome(streamed, `/${status}`, { body, headers, redirect });
      // The first hop is asked twice when it redirects a streamed body.
      if (redirect === "follow") actual.requests.shift();
      expect(actual).toEqual(expected);
    }
  }
});

test("failures are those of a text body", async () => {
  const body = "x".repeat(200_000);
  expect(await outcome(streamed, "/drop", { body })).toEqual(
    await outcome(plain, "/drop", { body }),
  );
  const aborted = () => ({ body, signal: AbortSignal.abort(new Error("stop")) });
  expect(await outcome(streamed, "/", aborted())).toEqual(await outcome(plain, "/", aborted()));
  const refused = async (send: typeof plain) =>
    await send("http://127.0.0.1:1/", { method: "POST", body }).catch(
      (error: Error & { code?: unknown }) => [error.name, error.code, error.message],
    );
  expect(await refused(streamed)).toEqual(await refused(plain));
});

test.if(process.platform === "linux")(
  "an answer that is still streaming holds no copy of its request",
  async () => {
    const privateBytes = () =>
      1024 *
      Number(/Private_Dirty:\s+(\d+)/.exec(readFileSync("/proc/self/smaps_rollup", "utf8"))![1]);
    const settled = async () => {
      for (let round = 0; round < 3; round += 1) {
        Bun.gc(true);
        await Bun.sleep(50);
      }
      return privateBytes();
    };
    let sent = 0;
    const open = async () => {
      // As a chat is: a text of its own, with a symbol outside Latin-1.
      const body = Buffer.from(`${sent++} → ${"x".repeat(8_000_000)}`).toString("utf8");
      const response = await streamed(`${origin}/open`, { method: "POST", body });
      const reader = response.body!.getReader();
      await reader.read();
      requests.length = 0;
      return reader;
    };
    await (await open()).cancel();
    const before = await settled();
    const readers = [];
    for (let answer = 0; answer < 12; answer += 1) readers.push(await open());
    const held = (await settled()) - before;
    for (const reader of readers) await reader.cancel();
    // Held as text they would be 96 MB.
    expect(held).toBeLessThan(40_000_000);
  },
);
