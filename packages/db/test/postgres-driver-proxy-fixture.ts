import { mkdtemp, readFile, rm } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

export type Transport = "plain" | "tls" | "direct tls";
export type Credentials = { key: Buffer; cert: Buffer };

const sslRequest = 80877103;
const cancelRequest = 80877102;

/** A certificate that lives as long as the test run. */
export async function createCredentials(): Promise<Credentials> {
  const directory = await mkdtemp(join(tmpdir(), "opengeni-postgres-driver-"));
  try {
    const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")];
    const generated = Bun.spawnSync(
      ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"].concat(
        ["-subj", "/CN=localhost", "-keyout", key],
        ["-out", cert],
      ),
      { stdout: "ignore", stderr: "ignore" },
    );
    if (generated.exitCode !== 0) throw new Error("Could not generate a test certificate");
    return { key: await readFile(key), cert: await readFile(cert) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Stands between the driver and a real PostgreSQL server, so that a test
 * chooses the transport and what becomes of each cancel request.
 */
export async function startDriverProxy(
  target: string,
  transport: Transport,
  credentials: Credentials,
) {
  const { hostname, port } = new URL(target);
  const secureContext = tls.createSecureContext(credentials);
  const sockets = new Set<net.Socket>();
  const proxy = {
    port: 0,
    /** Handles a cancel request that arrived; `deliver` passes it on. */
    onCancel: (_client: net.Socket, deliver: () => void) => deliver(),
    /** Returns true when it took the new connection over. */
    onConnection: (_client: net.Socket): boolean => false,
    /** Sees what a driver connection sends to the server, after any TLS. */
    onClientData: (_data: Buffer) => {},
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };

  function track(socket: net.Socket) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  }

  function serve(client: net.Socket) {
    client.once("data", (first: Buffer) => {
      if (transport === "plain" && first.length === 8 && first.readInt32BE(4) === sslRequest) {
        client.write("N");
        return serve(client);
      }
      client.pause();
      const deliver = () => {
        const upstream = net.connect(Number(port), hostname);
        track(upstream);
        upstream.on("close", () => client.end());
        client.on("close", () => upstream.destroy());
        upstream.write(first);
        client.on("data", (data: Buffer) => proxy.onClientData(data));
        client.pipe(upstream).pipe(client);
      };
      if (first.length === 16 && first.readInt32BE(4) === cancelRequest) {
        proxy.onCancel(client, deliver);
      } else {
        deliver();
      }
    });
  }

  const direct = { ...credentials, ALPNProtocols: ["postgresql"] };
  const server =
    transport === "direct tls"
      ? tls.createServer(direct, (client) => {
          track(client);
          serve(client);
        })
      : net.createServer((client) => {
          track(client);
          if (proxy.onConnection(client)) return;
          if (transport === "plain") return serve(client);
          client.once("data", () => {
            client.write("S");
            const secure = new tls.TLSSocket(client, { isServer: true, secureContext });
            track(secure);
            serve(secure);
          });
        });
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxy.port = (server.address() as AddressInfo).port;
  return proxy;
}
