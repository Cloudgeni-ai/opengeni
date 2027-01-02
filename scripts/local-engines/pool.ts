import { createHash, timingSafeEqual } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer, request as send, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";

/** What a request belongs to. The same chat must always reach the same process,
 * because its open conversation lives in that process's memory. */
function chatOf(req: IncomingMessage, body: Buffer): string | undefined {
  const session = req.headers["x-claude-code-session-id"];
  if (typeof session === "string") return session;
  try {
    const { prompt_cache_key: key, tools, tool_choice: choice } = JSON.parse(body.toString("utf8"));
    // A request without tools, such as a title or a summary, keeps nothing open.
    return typeof key === "string" && tools?.length && choice !== "none" ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The headers that describe the message, not the connection it came on. */
function forwarded({ headers }: IncomingMessage) {
  const { "transfer-encoding": _encoding, connection: _connection, ...rest } = headers;
  return rest;
}

type Member = {
  child?: ChildProcess;
  port: Promise<number>;
  ready: boolean;
  active: number;
};

/** Runs the same service in several processes and passes each chat to its own.
 * One process can use one processor core, which many busy chats fill. */
export function pool(
  key: string,
  root: string,
  count: number,
  script: string,
  /** Waits before a process that ended is started again. */
  restartMs = 1_000,
) {
  let closed = false;
  const start = (index: number, member: Member) => {
    // Each process prunes its own folder, so they must not share one.
    const folder = join(root, `p${index}`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const child = fork(script, [], {
      env: {
        ...process.env,
        LOCAL_CHAT_PROCESSES: "1",
        LOCAL_CHAT_HOST: "127.0.0.1",
        LOCAL_CHAT_PORT: "0",
        LOCAL_CHAT_ROOT: folder,
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    member.child = child;
    member.port = new Promise<number>((resolve, reject) => {
      child.once("message", (port) => {
        member.ready = true;
        resolve(Number(port));
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("A local engine process ended")));
    });
    member.port.catch(() => {});
    child.once("exit", (code, signal) => {
      member.ready = false;
      if (closed) return;
      console.error(`Local engine process ${index} ended (${signal ?? code}). Starting it again.`);
      setTimeout(() => {
        if (!closed) start(index, member);
      }, restartMs);
    });
  };
  const members = Array.from({ length: count }, (_, index) => {
    const member: Member = {
      port: Promise.reject(new Error("Not started")),
      ready: false,
      active: 0,
    };
    member.port.catch(() => {});
    start(index, member);
    return member;
  });
  const choose = (chat: string | undefined) =>
    chat === undefined
      ? // One that ended has nothing to do either, but can't answer yet.
        members.reduce((best, member) =>
          member.ready === best.ready
            ? member.active < best.active
              ? member
              : best
            : member.ready
              ? member
              : best,
        )
      : members[createHash("sha256").update(chat).digest().readUInt32BE(0) % count]!;
  const wanted = Buffer.from(key);
  const allowed = (req: IncomingMessage) =>
    [req.headers["x-engine-key"], req.headers.authorization?.replace(/^Bearer /u, "")].some(
      (given) => {
        const supplied = Buffer.from(String(given ?? ""));
        return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
      },
    );
  const healthy = async (member: Member) => {
    const port = await member.port;
    return await new Promise<boolean>((resolve) => {
      const check = send({ host: "127.0.0.1", port, path: "/healthz", agent: false }, (answer) => {
        answer.resume();
        resolve(answer.statusCode === 200);
      });
      check.once("error", () => resolve(false));
      check.end();
    });
  };
  const server = createServer(async (req, res) => {
    let member: Member | undefined;
    try {
      if (req.url === "/healthz" && req.method === "GET") {
        const all = await Promise.all(members.map(healthy));
        res.writeHead(all.every(Boolean) ? 200 : 503).end();
        return;
      }
      // The chosen process checks the request again. This keeps others from
      // filling this one with text.
      if (!allowed(req)) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      // A sign-in is started and collected in two requests, in one process.
      member = req.url?.startsWith("/v1/cursor/") ? members[0]! : choose(chatOf(req, body));
      member.active++;
      const port = await member.port;
      if (res.destroyed) return;
      await new Promise<void>((resolve, reject) => {
        const headers = forwarded(req);
        const inner = send(
          {
            host: "127.0.0.1",
            port,
            path: req.url,
            method: req.method,
            headers: { ...headers, "content-length": body.length },
            agent: false,
          },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, forwarded(answer));
            // Breaking off either side breaks off the other.
            pipeline(answer, res, (error) => (error ? reject(error) : resolve()));
          },
        );
        inner.once("error", reject);
        // A stop or a steer is the caller hanging up.
        res.once("close", () => {
          if (!res.writableFinished) inner.destroy();
          resolve();
        });
        inner.end(body);
      });
    } catch {
      if (res.headersSent) res.destroy();
      else if (!res.destroyed)
        res.writeHead(502, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            error: { message: "The local engine could not complete this request." },
          }),
        );
    } finally {
      if (member) member.active--;
    }
  });
  return {
    async listen(port: number, host = "127.0.0.1") {
      await Promise.all(members.map((member) => member.port));
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(port, host, resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback listener");
      return `http://127.0.0.1:${address.port}/v1`;
    },
    close() {
      closed = true;
      for (const { child } of members) {
        child?.kill("SIGTERM");
        // An open channel would keep both sides running.
        if (child?.connected) child.disconnect();
      }
      server.close();
      server.closeAllConnections();
    },
    /** For tests. */
    processes: () => members.map(({ child }) => child?.pid),
  };
}
