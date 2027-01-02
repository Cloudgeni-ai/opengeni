import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "./pool.ts";

const key = randomBytes(32).toString("hex");
const roots: string[] = [];
const open: { close(): void }[] = [];
afterEach(() => {
  for (const app of open.splice(0)) app.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
// Stands in for start.ts: says which process answered, and streams until the
// caller hangs up.
const member = `
const { createServer } = require("node:http");
let stopped = 0;
const server = createServer(async (req, res) => {
  if (req.url === "/healthz") return res.end();
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url === "/stopped") return res.end(String(stopped));
  if (body.includes("crash")) process.exit(1);
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Root": process.env.LOCAL_CHAT_ROOT });
  res.write("data: " + process.pid + "\\n\\n");
  if (!body.includes("hold")) return res.end();
  res.on("close", () => { stopped++; });
});
server.listen(0, "127.0.0.1", () => process.send(server.address().port));
process.on("disconnect", () => process.exit(0));
`;
async function started(count: number) {
  const root = mkdtempSync(join(tmpdir(), "pool-"));
  roots.push(root);
  const script = join(root, "member.cjs");
  writeFileSync(script, member);
  const app = pool(key, root, count, script, 10);
  open.push(app);
  const url = (await app.listen(0)).replace("/v1", "");
  const ask = (body: unknown, init: RequestInit = {}, path = "/v1/chat/completions") =>
    fetch(url + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      ...init,
    });
  return { app, url, ask };
}
const chat = (id: string, text = "hi") => ({ prompt_cache_key: id, tools: [{}], messages: [text] });
const pid = async (answer: Response) => Number((await answer.text()).slice(6));

test("keeps each chat on one process and spreads the chats", async () => {
  const { ask, app } = await started(3);
  const first = await Promise.all(
    Array.from({ length: 40 }, (_, i) => ask(chat(`c${i}`)).then(pid)),
  );
  const again = await Promise.all(
    Array.from({ length: 40 }, (_, i) => ask(chat(`c${i}`)).then(pid)),
  );
  expect(again).toEqual(first);
  expect(new Set(first)).toEqual(new Set(app.processes() as number[]));
  const claude = { Authorization: "Bearer account", "x-engine-key": key };
  const session = (id: string) =>
    ask({}, { headers: { ...claude, "x-claude-code-session-id": id } }, "/v1/messages").then(pid);
  expect(await session("one")).toBe(await session("one"));
});

test("a request that keeps nothing open goes to the process with the least to do", async () => {
  const { ask } = await started(2);
  const held = await ask({ messages: ["hold"] });
  const busy = Number(
    new TextDecoder().decode((await held.body!.getReader().read()).value).slice(6),
  );
  for (let i = 0; i < 4; i++) expect(await ask({ messages: [] }).then(pid)).not.toBe(busy);
});

test("hanging up reaches the chat's process", async () => {
  const { ask } = await started(1);
  const stop = new AbortController();
  const held = await ask(chat("a", "hold"), { signal: stop.signal });
  await held.body!.getReader().read();
  stop.abort();
  for (let i = 0; i < 100; i++) {
    if ((await ask({}, {}, "/stopped").then((r) => r.text())) === "1") return;
    await Bun.sleep(20);
  }
  throw new Error("The process never heard that the caller hung up");
});

test("a process that ends is started again, and the others carry on", async () => {
  const { ask, app, url } = await started(2);
  const before = app.processes();
  const lost = await ask(chat("a", "crash"));
  expect(lost.status).toBe(502);
  for (let i = 0; i < 200 && !(await fetch(`${url}/healthz`)).ok; i++) await Bun.sleep(20);
  expect((await fetch(`${url}/healthz`)).status).toBe(200);
  expect(app.processes().filter((id) => before.includes(id))).toHaveLength(1);
  expect((await ask(chat("a"))).status).toBe(200);
});

test("refuses a request without the key before it reaches a process", async () => {
  const { ask } = await started(1);
  expect((await ask(chat("a"), { headers: { Authorization: "Bearer no" } })).status).toBe(401);
});
