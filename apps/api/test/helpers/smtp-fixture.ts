import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

export type SmtpFixtureCredentials = { key: Buffer; cert: Buffer };

/**
 * A throwaway self-signed certificate, by default for `localhost` and
 * `127.0.0.1`, made at test time so no private key is ever committed.
 */
export async function generateSmtpFixtureCredentials(
  subjectAltName = "DNS:localhost,IP:127.0.0.1",
): Promise<SmtpFixtureCredentials> {
  const directory = await mkdtemp(join(tmpdir(), "opengeni-smtp-fixture-"));
  try {
    const keyPath = join(directory, "key.pem");
    const certPath = join(directory, "cert.pem");
    const generated = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        `subjectAltName=${subjectAltName}`,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    if (generated.exitCode !== 0) throw new Error("Could not generate test-only TLS certificate");
    return { key: await readFile(keyPath), cert: await readFile(certPath) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export type SmtpFixtureOptions = {
  /** `implicit` speaks TLS from the first byte; `plain` starts unencrypted. */
  transport?: "plain" | "implicit";
  /** Needed for `implicit` and for STARTTLS. */
  credentials?: SmtpFixtureCredentials;
  /** Advertise and accept STARTTLS on a plain connection. */
  startTls?: boolean;
  /** Advertise PIPELINING, as common relays do: the envelope and DATA arrive together. */
  pipelining?: boolean;
  /** Advertise AUTH and accept exactly these credentials. */
  auth?: { username: string; password: string };
  /** Reply to a command instead of accepting it. */
  replies?: {
    greeting?: string;
    mailFrom?: string;
    rcptTo?: string;
    data?: string;
    /** The reply to the complete message. */
    endOfData?: string;
  };
  /** After the complete message arrives: drop the connection, or never reply. */
  afterMessage?: "reply" | "drop" | "stall";
  /** On the DATA command, before any message byte: drop the connection. */
  dropOnData?: boolean;
  /**
   * Runs when a client connects, before the server says anything: the moment
   * provider I/O begins. Options are read on every use, so a test can also
   * change the script between deliveries.
   */
  onConnection?: () => void | Promise<void>;
};

export type SmtpFixtureMessage = {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  secure: boolean;
};

/**
 * A scripted loopback SMTP server on the real wire protocol. It records the
 * commands it saw and the messages it accepted, and can refuse, drop or stall
 * at each point where a delivery outcome is decided.
 */
export async function startSmtpFixture(options: SmtpFixtureOptions = {}) {
  const transport = options.transport ?? "plain";
  const secureContext = options.credentials
    ? tls.createSecureContext(options.credentials)
    : undefined;
  const peers = new Set<net.Socket>();
  /** Every command line, with whether it travelled encrypted. */
  const commands: Array<{ line: string; secure: boolean }> = [];
  /** Messages whose end-of-data the server received, whatever it answered. */
  const received: SmtpFixtureMessage[] = [];
  /** Messages the server answered with 2xx. */
  const accepted: SmtpFixtureMessage[] = [];
  let connections = 0;

  function track(peer: net.Socket): void {
    peers.add(peer);
    peer.on("error", () => {});
    peer.once("close", () => peers.delete(peer));
  }

  function serve(stream: net.Socket, secure: boolean, greet: boolean): void {
    let pending = "";
    let inData = false;
    let mailFrom = "";
    let rcptTo: string[] = [];
    let authenticated = !options.auth;
    let upgraded = false;
    const reply = (line: string) => stream.write(`${line}\r\n`);

    const ehlo = () => {
      const extensions = ["fixture.test", "8BITMIME"];
      if (options.pipelining) extensions.push("PIPELINING");
      if (!secure && options.startTls) extensions.push("STARTTLS");
      if (options.auth) extensions.push("AUTH PLAIN");
      reply(
        extensions
          .map(
            (extension, index) => `250${index === extensions.length - 1 ? " " : "-"}${extension}`,
          )
          .join("\r\n"),
      );
    };

    const onData = (chunk: Buffer) => {
      if (upgraded) return;
      pending += chunk.toString("latin1");
      for (;;) {
        if (inData) {
          const end = pending.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const raw = pending.slice(0, end + 2);
          pending = pending.slice(end + 5);
          inData = false;
          const message = { mailFrom, rcptTo, raw, secure };
          received.push(message);
          const mode = options.afterMessage ?? "reply";
          if (mode === "drop") return void stream.destroy();
          if (mode === "stall") return;
          const answer = options.replies?.endOfData ?? "250 2.0.0 queued as fixture";
          if (answer.startsWith("2")) accepted.push(message);
          reply(answer);
          continue;
        }
        const newline = pending.indexOf("\r\n");
        if (newline < 0) return;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 2);
        commands.push({ line, secure });
        const verb = line.toUpperCase();
        if (verb.startsWith("EHLO")) {
          ehlo();
        } else if (verb === "STARTTLS") {
          if (secure || !options.startTls || !secureContext) {
            reply("502 5.5.1 STARTTLS not available");
            continue;
          }
          upgraded = true;
          stream.removeListener("data", onData);
          stream.write("220 2.0.0 ready to start TLS\r\n");
          const upgradedStream = new tls.TLSSocket(stream, { isServer: true, secureContext });
          track(upgradedStream);
          serve(upgradedStream, true, false);
          return;
        } else if (verb.startsWith("AUTH PLAIN")) {
          const decoded = Buffer.from(line.slice("AUTH PLAIN ".length), "base64").toString("utf8");
          const [, username, password] = decoded.split("\0");
          if (
            options.auth &&
            username === options.auth.username &&
            password === options.auth.password
          ) {
            authenticated = true;
            reply("235 2.7.0 authenticated");
          } else {
            reply("535 5.7.8 authentication credentials invalid");
          }
        } else if (verb.startsWith("MAIL FROM:")) {
          if (!authenticated) {
            reply("530 5.7.0 authentication required");
            continue;
          }
          if (options.replies?.mailFrom) {
            reply(options.replies.mailFrom);
            continue;
          }
          mailFrom = /<([^>]*)>/.exec(line)?.[1] ?? "";
          rcptTo = [];
          reply("250 2.1.0 sender ok");
        } else if (verb.startsWith("RCPT TO:")) {
          if (options.replies?.rcptTo) {
            reply(options.replies.rcptTo);
            continue;
          }
          rcptTo.push(/<([^>]*)>/.exec(line)?.[1] ?? "");
          reply("250 2.1.5 recipient ok");
        } else if (verb === "DATA") {
          if (options.dropOnData) return void stream.destroy();
          if (options.replies?.data) {
            reply(options.replies.data);
            continue;
          }
          if (rcptTo.length === 0) {
            reply("554 5.5.1 no valid recipients");
            continue;
          }
          inData = true;
          reply("354 end data with <CR><LF>.<CR><LF>");
        } else if (verb === "QUIT") {
          reply("221 2.0.0 bye");
          stream.end();
          return;
        } else if (verb === "RSET" || verb === "NOOP") {
          reply("250 2.0.0 ok");
        } else {
          reply("500 5.5.2 command not recognized");
        }
      }
    };
    stream.on("data", onData);
    if (greet) {
      void Promise.resolve(options.onConnection?.())
        .catch(() => undefined)
        .then(() => reply(options.replies?.greeting ?? "220 fixture.test ESMTP"));
    }
  }

  const server =
    transport === "implicit"
      ? tls.createServer(options.credentials ?? {}, (secure) => {
          track(secure);
          serve(secure, true, true);
        })
      : net.createServer((raw) => serve(raw, false, true));
  server.on("connection", (raw: net.Socket) => {
    connections += 1;
    track(raw);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("SMTP fixture has no port");

  return {
    port: address.port,
    commands,
    received,
    accepted,
    connectionCount: () => connections,
    /** The transcript as one string, for asserting what never appeared. */
    transcript: () => commands.map((command) => command.line).join("\n"),
    async stop(): Promise<void> {
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type SmtpFixture = Awaited<ReturnType<typeof startSmtpFixture>>;
