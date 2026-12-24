import { createHash } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";

/**
 * A stand-in for the one property of a transaction pooler that prepared
 * statements depend on (PgBouncer's `max_prepared_statements`): a server
 * connection outlives the clients that use it, and holds one prepared
 * statement per statement TEXT. Every client's own statement name is mapped to
 * it, so parsing a text the server connection already holds prepares nothing.
 * A client's next transaction may get another server connection
 * (`moveToAnotherServerConnection`). The pooler prepares what that one lacks by
 * itself, and tells the client nothing.
 *
 * One server connection, one client at a time. The first client logs in
 * through the proxy; later clients are handed the logged-in connection.
 */
export async function startPooledStatementsProxy(
  databaseUrl: string,
  /** What of a text tells it apart from others; everything, for PgBouncer. */
  identity: (text: string) => string = (text) => text,
) {
  const target = new URL(databaseUrl);
  const parsed = new Set<string>();
  let client: Socket | undefined;
  const clients = new Set<Socket>();
  let greeting = Buffer.alloc(0);
  let ready = false;
  let inbound = Buffer.alloc(0);
  // Statements whose Parse the server has not answered yet, oldest first, and
  // SYNC for everything the server answers with ReadyForQuery. A refused Parse,
  // and every one behind it up to the next Sync, prepared nothing.
  const SYNC = "sync";
  /** A Parse of the pooler's own: the client never sees its answer. */
  const OWN = "own:";
  let serverConnection = 0;
  const parsing: string[] = [];

  const upstream = createConnection({ host: target.hostname, port: Number(target.port || 5432) });
  upstream.on("error", () => client?.destroy());
  upstream.on("data", (chunk: Buffer) => {
    inbound = Buffer.concat([inbound, chunk]);
    while (inbound.length >= 5 && inbound.length > inbound.readInt32BE(1)) {
      const message = inbound.subarray(0, inbound.readInt32BE(1) + 1);
      inbound = inbound.subarray(message.length);
      const type = String.fromCharCode(message[0]!);
      const answered = type === "1" ? parsing.shift() : undefined;
      if (!answered?.startsWith(OWN)) client?.write(message);
      if (type === "E") {
        const synced = parsing.indexOf(SYNC);
        for (const name of parsing.splice(0, synced < 0 ? parsing.length : synced))
          parsed.delete(name.replace(OWN, ""));
      }
      if (type === "Z" && parsing[0] === SYNC) parsing.shift();
      if (ready) continue;
      // A later client is told it is logged in: AuthenticationOk, then the
      // same parameters, key data and ReadyForQuery the first client got.
      if (type !== "R" || message.readInt32BE(5) === 0)
        greeting = Buffer.concat([greeting, message]);
      if (type === "Z") ready = true;
    }
  });

  const cString = (body: Buffer, from: number) => {
    const end = body.indexOf(0, from);
    return { text: body.toString("utf8", from, end), next: end + 1 };
  };
  const frame = (type: string, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const header = Buffer.alloc(5);
    header.write(type, 0);
    header.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([header, body]);
  };
  const named = (name: string) => Buffer.from(`${name}\0`);

  const server = createServer((socket) => {
    client = socket;
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    const texts = new Map<string, Buffer>();
    const sharedName = (text: Buffer) =>
      `shared_${serverConnection}_${createHash("sha256")
        .update(identity(text.toString("latin1")))
        .digest("hex")
        .slice(0, 32)}`;
    /** What the server calls the client's statement, prepared there by now. */
    const prepared = (name: string) => {
      const text = texts.get(name);
      if (!text) return name;
      const shared = sharedName(text);
      if (!parsed.has(shared)) {
        parsed.add(shared);
        parsing.push(OWN + shared);
        upstream.write(frame("P", named(shared), text));
      }
      return shared;
    };
    let buffered = Buffer.alloc(0);
    let started = false;
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!started) {
        if (buffered.length < 4 || buffered.length < buffered.readInt32BE(0)) return;
        const startup = buffered.subarray(0, buffered.readInt32BE(0));
        buffered = buffered.subarray(startup.length);
        started = true;
        if (ready) socket.write(greeting);
        else upstream.write(startup);
      }
      while (buffered.length >= 5 && buffered.length > buffered.readInt32BE(1)) {
        const message = buffered.subarray(0, buffered.readInt32BE(1) + 1);
        buffered = buffered.subarray(message.length);
        const type = String.fromCharCode(message[0]!);
        const body = message.subarray(5);
        if (type === "X") continue; // The server connection outlives the client.
        if (type === "P") {
          const name = cString(body, 0);
          if (name.text) {
            const text = Buffer.from(body.subarray(name.next));
            const shared = sharedName(text);
            texts.set(name.text, text);
            if (parsed.has(shared)) continue;
            parsed.add(shared);
            parsing.push(shared);
            upstream.write(frame("P", named(shared), text));
            continue;
          }
        }
        if (type === "P") parsing.push(""); // Unnamed: only its answer is counted.
        if (type === "S" || type === "Q") parsing.push(SYNC);
        if (type === "B") {
          const portal = cString(body, 0);
          const name = cString(body, portal.next);
          upstream.write(
            frame("B", named(portal.text), named(prepared(name.text)), body.subarray(name.next)),
          );
          continue;
        }
        if (type === "D" && body[0] === "S".charCodeAt(0)) {
          const name = cString(body, 1);
          upstream.write(frame("D", Buffer.from("S"), named(prepared(name.text))));
          continue;
        }
        upstream.write(message);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("proxy did not bind");
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  return {
    url: url.toString(),
    /** Another one than any before: it holds none of the statements. */
    moveToAnotherServerConnection: () => void (serverConnection += 1),
    close: async () => {
      for (const open of clients) open.destroy();
      upstream.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
