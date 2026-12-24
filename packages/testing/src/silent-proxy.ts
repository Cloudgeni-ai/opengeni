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
  const links = new Set<{ client: Socket; upstream: Socket; silent: boolean }>();
  let accepted = 0;
  let silenceAll = false;
  let down = false;

  const server = createServer((client) => {
    if (down) {
      client.destroy();
      return;
    }
    accepted += 1;
    const upstream = createConnection({
      host: target.hostname,
      port: Number(target.port || 5432),
    });
    const link = { client, upstream, silent: silenceAll };
    links.add(link);
    client.on("data", (chunk: Buffer) => {
      if (!link.silent) upstream.write(chunk);
    });
    upstream.on("data", (chunk: Buffer) => {
      if (!link.silent) client.write(chunk);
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
