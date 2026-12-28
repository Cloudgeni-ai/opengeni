import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * A loopback TCP proxy in front of PostgreSQL whose open connections can go
 * silent: they still acknowledge every packet, but nothing is relayed and
 * nothing closes, as behind a frozen proxy or pooler.
 */
export type SilentProxy = {
  /** `databaseUrl` with its host and port replaced by this proxy. */
  url: string;
  /** Every connection open now goes silent; later ones work, unless `all`. */
  silence(all?: boolean): void;
  /** Silent connections go on, and what was sent meanwhile arrives. */
  resume(): void;
  /** The database is gone (every connection drops, new ones are refused) or back. */
  setDown(down: boolean): void;
  /** Client connections open now. */
  open(): number;
  /** Client connections accepted so far. */
  accepted(): number;
  close(): Promise<void>;
};

export async function startSilentProxy(databaseUrl: string): Promise<SilentProxy> {
  const target = new URL(databaseUrl);
  const links = new Set<{
    client: Socket;
    upstream: Socket;
    silent: boolean;
    held: (() => void)[];
  }>();
  let accepted = 0;
  let silenceAll = false;
  let down = false;

  // Half-open: a frozen peer never closes its side when the client closes its own.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    if (down) {
      client.destroy();
      return;
    }
    accepted += 1;
    const upstream = createConnection({
      host: target.hostname,
      port: Number(target.port || 5432),
    });
    const link = { client, upstream, silent: silenceAll, held: [] as (() => void)[] };
    links.add(link);
    client.on("data", (chunk: Buffer) => {
      if (link.silent) link.held.push(() => upstream.write(chunk));
      else upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (link.silent) link.held.push(() => client.write(chunk));
      else client.write(chunk);
    });
    const close = () => {
      links.delete(link);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.on("error", close);
      socket.on("close", close);
    }
    client.on("end", () => {
      if (!link.silent) return close();
      // A socket that is really gone answers the first bytes with a reset, which
      // the next write reports. One that only said goodbye takes them and stays.
      client.write("\0");
      setTimeout(() => client.destroyed || client.write("\0"), 20);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  const dropAll = () => {
    for (const { client } of links) client.destroy();
  };
  return {
    url: url.toString(),
    silence: (all = false) => {
      silenceAll = all;
      for (const link of links) link.silent = true;
    },
    resume: () => {
      silenceAll = false;
      for (const link of links) {
        link.silent = false;
        for (const deliver of link.held.splice(0)) deliver();
      }
    },
    setDown: (value) => {
      down = value;
      if (down) dropAll();
    },
    open: () => links.size,
    accepted: () => accepted,
    close: async () => {
      dropAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
