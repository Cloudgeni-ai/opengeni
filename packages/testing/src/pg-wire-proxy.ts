import { createConnection, createServer, type Server, type Socket } from "node:net";

/**
 * A loopback TCP proxy in front of PostgreSQL for tests that count what a code
 * path sends to the database, or that add a fixed delay to every message the
 * client sends (a stand-in for network latency between an application and its
 * database).
 *
 * It reads only frontend message framing. A round trip is one `Sync` (the end
 * of an extended-protocol batch) or one simple `Query`; a statement is one
 * `Execute` or simple `Query`. Statement texts and answers are kept only while
 * `trace` is on, so ordinary counting holds no SQL and no rows.
 *
 * A pipelined client sends several `Sync` batches without waiting for their
 * replies, so `roundTrips` counts them separately. `flights` counts the times
 * the client wrote to the socket instead: statements submitted together
 * (postgres.js coalesces the writes of one tick) arrive as one flight, while
 * each wait for a reply starts a new one. It is the number of serial waits a
 * code path pays under network latency.
 *
 * Where reads run at the same time on several connections, `serialWaits` is
 * that number instead: the longest chain of writes in which each was sent only
 * after a reply to the one before it had arrived. It needs a `delayMs` well
 * above the client's own work between two statements, so that writes that do
 * not wait for each other overlap.
 */
export type PgWireCounts = { roundTrips: number; statements: number };

export type PgWireProxy = {
  /** `databaseUrl` with its host and port replaced by this proxy. */
  url: string;
  /** Totals since the last `reset`. */
  counts(): PgWireCounts;
  /** Client socket writes since the last `reset` (see above). */
  flights(): number;
  /** The longest chain of client writes that waited for each other since the last `reset`. */
  serialWaits(): number;
  /** Statement texts since the last `reset`, in order (only while tracing). */
  statements(): string[];
  /** The bytes the server answered with since the last `reset` (only while tracing). */
  answered(): Buffer;
  reset(): void;
  /**
   * The server refuses the statement at `position` from now (0 is the next one),
   * once, with the error it gives a prepared statement whose result type changed.
   */
  refuseStatement(position: number): void;
  /**
   * The connection that next sends a statement matching `statement` is cut once
   * the server has carried it out, outside a transaction: the client never
   * hears of it, nor of anything it sent just before (only while tracing).
   */
  cutAfter(statement: RegExp): void;
  setDelayMs(delayMs: number): void;
  setTrace(trace: boolean): void;
  close(): Promise<void>;
};

const SSL_REQUEST_CODE = 80877103;
const GSSENC_REQUEST_CODE = 80877104;

const REFUSED_STATEMENT = Buffer.from(
  "do $$begin raise exception using errcode = '0A000', message = 'cached plan must not change result type'; end$$\0",
);

function simpleQuery(text: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write("Q", 0);
  header.writeInt32BE(text.length + 4, 1);
  return Buffer.concat([header, text]);
}

export async function startPgWireProxy(
  databaseUrl: string,
  options: { delayMs?: number; trace?: boolean } = {},
): Promise<PgWireProxy> {
  const target = new URL(databaseUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port || 5432);
  let delayMs = options.delayMs ?? 0;
  let trace = options.trace ?? false;
  let counts: PgWireCounts = { roundTrips: 0, statements: 0 };
  let flights = 0;
  let texts: string[] = [];
  let answers: Buffer[] = [];
  let answeredDepth = 0;
  let depth = 0;
  let epoch = 0;
  let refuseAfter: number | undefined;
  let cutAfter: RegExp | undefined;
  /** `chunk` with the statement to refuse, if it is in there, replaced. */
  const refusing = (chunk: Buffer): Buffer => {
    const messages: Buffer[] = [];
    let dropSync = false;
    for (let at = 0; at < chunk.length;) {
      const end = at + 5 > chunk.length ? Infinity : at + 1 + chunk.readInt32BE(at + 1);
      if (end > chunk.length) throw new Error("a client message was split over two writes");
      const message = chunk.subarray(at, end);
      at = end;
      const type = String.fromCharCode(message[0]!);
      if (dropSync && type === "S") {
        dropSync = false;
        continue;
      }
      if (refuseAfter !== undefined && (type === "E" || type === "Q")) {
        if (refuseAfter === 0) {
          refuseAfter = undefined;
          // A simple query answers like Bind, Execute and Sync together.
          if (type === "E") {
            messages.pop();
            dropSync = true;
          }
          messages.push(simpleQuery(REFUSED_STATEMENT));
          continue;
        }
        refuseAfter -= 1;
      }
      messages.push(message);
    }
    return Buffer.concat(messages);
  };
  const sockets = new Set<Socket>();

  const server: Server = createServer((client) => {
    sockets.add(client);
    const upstream = createConnection({ host: targetHost, port: targetPort });
    sockets.add(upstream);
    let buffered = Buffer.alloc(0);
    let started = false;
    // Writes on this connection whose reply has not arrived.
    const unanswered: Array<{ depth: number; epoch: number }> = [];
    let forwarded = 0;
    const prepared = new Map<string, string>();
    let cutting = false;
    const sentStatement = (text: string) => {
      texts.push(text);
      if (!cutAfter?.test(text)) return;
      cutAfter = undefined;
      cutting = true;
    };
    // Messages leave in order: each chunk waits for the one before it.
    let sendChain = Promise.resolve();
    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    const observe = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (!started) {
          if (buffered.length < 8) return;
          const length = buffered.readInt32BE(0);
          if (buffered.length < length) return;
          const code = buffered.readInt32BE(4);
          buffered = buffered.subarray(length);
          if (code !== SSL_REQUEST_CODE && code !== GSSENC_REQUEST_CODE) started = true;
          continue;
        }
        if (buffered.length < 5) return;
        const type = String.fromCharCode(buffered[0]!);
        const length = buffered.readInt32BE(1);
        if (buffered.length < length + 1) return;
        const body = buffered.subarray(5, length + 1);
        buffered = buffered.subarray(length + 1);
        if (type === "S") counts.roundTrips += 1;
        if (type === "Q") {
          counts.roundTrips += 1;
          counts.statements += 1;
          if (trace) sentStatement(body.toString("utf8", 0, Math.max(0, body.length - 1)));
        }
        if (type === "E") counts.statements += 1;
        if (trace && type === "P") {
          const nameEnd = body.indexOf(0);
          const queryEnd = body.indexOf(0, nameEnd + 1);
          const name = body.toString("utf8", 0, nameEnd);
          const text = body.toString("utf8", nameEnd + 1, queryEnd);
          prepared.set(name, text);
        }
        if (trace && type === "B") {
          const portalEnd = body.indexOf(0);
          const statementEnd = body.indexOf(0, portalEnd + 1);
          const name = body.toString("utf8", portalEnd + 1, statementEnd);
          sentStatement(prepared.get(name) ?? `<prepared ${name}>`);
        }
      }
    };
    client.on("data", (chunk: Buffer) => {
      flights += 1;
      unanswered.push({ depth: answeredDepth + 1, epoch });
      depth = Math.max(depth, answeredDepth + 1);
      observe(chunk);
      const forward = refuseAfter === undefined ? chunk : refusing(chunk);
      // Latency, not bandwidth: writes sent together also arrive together.
      const due = performance.now() + delayMs;
      sendChain = sendChain.then(async () => {
        const wait = due - performance.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        forwarded += 1;
        if (!upstream.destroyed) upstream.write(forward);
      });
    });
    upstream.on("data", (chunk: Buffer) => {
      for (const write of unanswered.splice(0, forwarded)) {
        if (write.epoch === epoch) answeredDepth = Math.max(answeredDepth, write.depth);
      }
      forwarded = 0;
      if (trace) answers.push(chunk);
      if (cutting) {
        // ReadyForQuery, and no transaction is open.
        if (chunk.at(-6) === 0x5a && chunk.at(-1) === 0x49) close();
        return;
      }
      if (!client.destroyed) client.write(chunk);
    });
    client.on("close", close);
    upstream.on("close", close);
    client.on("error", close);
    upstream.on("error", close);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("proxy did not bind");
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    counts: () => ({ ...counts }),
    flights: () => flights,
    serialWaits: () => depth,
    statements: () => [...texts],
    answered: () => Buffer.concat(answers),
    reset: () => {
      counts = { roundTrips: 0, statements: 0 };
      flights = 0;
      texts = [];
      answers = [];
      answeredDepth = 0;
      depth = 0;
      epoch += 1;
    },
    refuseStatement: (position) => {
      refuseAfter = position;
    },
    cutAfter: (statement) => {
      cutAfter = statement;
    },
    setDelayMs: (value) => {
      delayMs = value;
    },
    setTrace: (value) => {
      trace = value;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
