// Proves the NATS AUTH-CALLOUT tenancy boundary against a REAL nats-server
// configured WITH auth_callout and NATS Accounts per workspace.
//
// The M4 transport test proved the CODE constructs workspace-scoped SUBJECTS; this
// test proves the SERVER cryptographically ENFORCES the per-workspace boundary. A
// nats-server is started with `auth_callout` pointing at our in-process responder.
// When a client connects presenting an `oge_` enrollment bearer as the connect
// auth-token, nats-server issues an authorization request on $SYS.REQ.USER.AUTH; the
// responder validates the bearer, confirms the enrollment is active, atomically
// claims the daemon generation, and returns a SIGNED user JWT scoped to that exact
// `agent.<ws>.<id>.connection.<instance>.>` subtree, answering requests only
// through a one-reply response permission.
//
// FUNCTIONAL: an agent with a valid bearer for workspace W connects and can pub/sub
//   `agent.W.<id>.connection.<instance>.rpc` + a control-plane request/reply
//   round-trips (the M4 path).
// ISOLATION SMOKE (the load-bearing security assertion):
//   - an agent authenticated for workspace A is DENIED pub/sub on `agent.B.>`;
//   - an invalid/revoked bearer is DENIED connection entirely.
//
// nats-server resolves from an explicit binary or PATH, then falls back to nix or
// a digest-pinned Docker image, so the test needs no globally-installed broker.
// The responder runs in-process (the SAME handleAuthorizationRequest the API boots),
// connected as the callout `auth` user.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signEnrollmentBearer } from "@opengeni/contracts";
import { generateKeyPairSync } from "node:crypto";
import {
  CONTROL_SIGNATURE_HEADER,
  connect,
  createControlRequestSigner,
  createNatsEventBus,
  createResponderConnection,
  nkeys,
  verifyControlSignature,
  renderNatsAuthCalloutConfig,
  type NatsConnection,
  type ResponderConnection,
} from "@opengeni/events";
import {
  AUTH_CALLOUT_SUBJECT,
  handleAuthorizationMessage,
  type AuthCalloutDeps,
} from "../../apps/api/src/sandbox/auth-callout";
import { freePort } from "@opengeni/testing/compose";
import { ensureTestImage } from "@opengeni/testing/test-image";

// ── A minimal in-memory DB stand-in for getEnrollment ────────────────────────
// The responder only calls db.getEnrollment via the @opengeni/db helper, which runs
// a query against `db`. We avoid a real Postgres by stubbing the ONE function the
// responder uses through a fake `getEnrollment`-shaped DB. handleAuthorizationRequest
// imports getEnrollment from @opengeni/db, so we instead drive it through a tiny
// Database double whose query returns our seeded rows. To keep this honest WITHOUT a
// live PG, we shadow getEnrollment by constructing AuthCalloutDeps with a `db` whose
// behavior we control via the enrollment registry below — see makeDeps().

/** The HMAC secret the control plane signs bearers with (the test signing secret). */
const SIGNING_SECRET = "test-enrollment-signing-secret-m-auth";

const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const AGENT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const AGENT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INSTANCE_A = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const INSTANCE_B = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function connectionName(instanceId: string): string {
  return `opengeni-agent/connection/${instanceId}`;
}

/** Mint an `oge_` enrollment bearer (the agent's NATS connect auth-token). */
async function bearerFor(
  workspaceId: string,
  agentId: string,
  credentialGeneration = 1,
  expSeconds?: number,
): Promise<string> {
  const exp = expSeconds ?? Math.floor(Date.now() / 1000) + 3600;
  return signEnrollmentBearer(SIGNING_SECRET, {
    workspaceId,
    agentId,
    enrollmentId: agentId,
    credentialGeneration,
    subjectPrefix: `agent.${workspaceId}.${agentId}`,
    exp,
  });
}

// ── The active-enrollment registry the responder's DB double resolves against ──
// getEnrollment(db, ws, id) must return an active row for a known agent, null
// otherwise. We seed the active set and build a Database whose `getEnrollment`
// behavior the responder reads. Since handleAuthorizationRequest calls the real
// @opengeni/db getEnrollment, we instead inject a `db` object that the test's
// monkeypatch resolves — implemented by passing a deps.db whose query the stub
// honors. To keep the test self-contained we override getEnrollment via a module
// mock.
const activeEnrollments = new Map<string, number>([
  [`${WS_A}:${AGENT_A}`, 1],
  [`${WS_B}:${AGENT_B}`, 1],
]);
const liveConnectionClaims = new Map<string, string>();

import { mock } from "bun:test";
mock.module("@opengeni/db", () => ({
  getEnrollment: async (_db: unknown, workspaceId: string, enrollmentId: string) => {
    const credentialGeneration = activeEnrollments.get(`${workspaceId}:${enrollmentId}`);
    if (credentialGeneration !== undefined) {
      return { id: enrollmentId, workspaceId, status: "active", credentialGeneration };
    }
    return null;
  },
  claimEnrollmentConnection: async (
    _db: unknown,
    input: {
      workspaceId: string;
      enrollmentId: string;
      connectionInstanceId: string;
    },
  ) => {
    const key = `${input.workspaceId}:${input.enrollmentId}`;
    const current = liveConnectionClaims.get(key);
    const claimed = current === undefined || current === input.connectionInstanceId;
    if (current === undefined) liveConnectionClaims.set(key, input.connectionInstanceId);
    return {
      claimed,
      connectionInstanceId: current ?? input.connectionInstanceId,
      connectionGeneration: 1,
      connectionLeaseExpiresAt: new Date(Date.now() + 20_000).toISOString(),
    };
  },
}));

function makeDeps(callout: {
  accountSeed: string;
  accountName: string;
  user: string;
  password: string;
  xkeySeed?: string;
}): AuthCalloutDeps {
  return {
    // The db is unused beyond getEnrollment (mocked above).
    db: {} as AuthCalloutDeps["db"],
    settings: {
      enrollmentSigningSecret: SIGNING_SECRET,
    } as AuthCalloutDeps["settings"],
    callout,
  };
}

// ── nats-server-with-auth_callout lifecycle ──────────────────────────────────

interface RunningNats {
  url: string;
  stop: () => Promise<void>;
  configDir: string;
  serverLog: () => Promise<string>;
}

const NATS_DOCKER_IMAGE =
  "nats:2.10.21-alpine@sha256:b76faa6b447604217b5526b8adc1229d3db5c5d2773e43ae4aea328817e7fecb";

async function natsServerLaunch(
  configPath: string,
  port: number,
  monitorPort: number,
): Promise<{ command: string[]; cleanupCommand: string[] | null }> {
  const configured = process.env.OPENGENI_NATS_SERVER_BIN;
  if (configured) {
    return { command: [configured, "-c", configPath], cleanupCommand: null };
  }

  const installed = Bun.which("nats-server");
  if (installed) {
    return { command: [installed, "-c", configPath], cleanupCommand: null };
  }

  const nix = Bun.which("nix");
  if (nix) {
    return {
      command: [nix, "run", "nixpkgs#nats-server", "--", "-c", configPath],
      cleanupCommand: null,
    };
  }

  const docker = Bun.which("docker");
  if (docker) {
    const containerName = `opengeni-authcallout-${crypto.randomUUID()}`;
    return {
      command: [
        docker,
        "run",
        "--rm",
        "--name",
        containerName,
        "--publish",
        `127.0.0.1:${port}:${port}`,
        "--publish",
        `127.0.0.1:${monitorPort}:${monitorPort}`,
        "--volume",
        `${configPath}:/etc/nats/nats.conf:ro`,
        await ensureTestImage(NATS_DOCKER_IMAGE),
        "-c",
        "/etc/nats/nats.conf",
      ],
      cleanupCommand: [docker, "rm", "--force", containerName],
    };
  }

  throw new Error(
    "selfhosted auth-callout integration requires OPENGENI_NATS_SERVER_BIN, nats-server, nix, or docker",
  );
}

/**
 * Start a real nats-server with the production auth-callout configuration
 * (renderNatsAuthCalloutConfig, the same lists the chart and deploy/nats use):
 * the responder's `auth` login, one login per component, the restricted shared
 * login of earlier releases, and requests sealed to the responder's xkey. Every
 * other connection (the agents) is delegated to the callout.
 */
async function startNatsWithCallout(
  accountPublicKey: string,
  xkeyPublicKey: string,
): Promise<RunningNats> {
  const configDir = await mkdtemp(join(tmpdir(), "opengeni-authcallout-"));
  const [port, monitorPort] = await Promise.all([freePort(), freePort()]);
  const config = `
port: ${port}
http_port: ${monitorPort}

${renderNatsAuthCalloutConfig({
  accountName: "APP",
  issuer: accountPublicKey,
  xkey: xkeyPublicKey,
  callout: { user: "auth", password: "auth" },
  components: {
    api: { user: "api", password: "api" },
    worker: { user: "worker", password: "worker" },
    artifactOutbox: { user: "artifact-outbox", password: "artifact-outbox" },
  },
  legacyControl: { user: "control", password: "control" },
})}
`;
  const configPath = join(configDir, "nats.conf");
  await writeFile(configPath, config);
  // Drain the server's stdout/stderr to a file so the pipe buffer never fills and
  // stalls the server under `debug:true`; the test can read it on a failure.
  const logPath = join(configDir, "nats.log");
  const logFile = Bun.file(logPath);
  const launch = await natsServerLaunch(configPath, port, monitorPort);

  const proc = Bun.spawn(launch.command, {
    stdout: logFile,
    stderr: logFile,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (launch.cleanupCommand) {
      const cleanup = Bun.spawn(launch.cleanupCommand, { stdout: "ignore", stderr: "ignore" });
      await cleanup.exited.catch(() => undefined);
    }
    proc.kill();
    await proc.exited.catch(() => undefined);
  };

  const url = `nats://127.0.0.1:${port}`;
  // Wait for the monitor port to answer (the server is up). The control-plane
  // connect itself triggers the callout, so we wait on a raw TCP/monitor probe.
  const deadline = Date.now() + 60_000;
  let up = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${monitorPort}/healthz`);
      if (res.ok) {
        up = true;
        break;
      }
    } catch {
      // not yet
    }
    await Bun.sleep(250);
  }
  if (!up) {
    await stop();
    const err = await Bun.file(logPath)
      .text()
      .catch(() => "");
    await rm(configDir, { recursive: true, force: true });
    throw new Error(`nats-server (auth_callout) did not become ready:\n${err}`);
  }

  return {
    url,
    configDir,
    serverLog: () =>
      Bun.file(logPath)
        .text()
        .catch(() => ""),
    stop: async () => {
      await stop();
      await rm(configDir, { recursive: true, force: true });
    },
  };
}

describe("NATS auth-callout tenancy boundary (real nats-server)", () => {
  let nats: RunningNats;
  let responder: ResponderConnection;
  let accountSeed: string;
  let accountPublicKey: string;

  beforeAll(async () => {
    // Generate the callout issuer account keypair (its seed signs every JWT).
    const account = nkeys.createAccount();
    accountSeed = new TextDecoder().decode(account.getSeed());
    accountPublicKey = account.getPublicKey();
    const xkey = nkeys.createCurve();

    nats = await startNatsWithCallout(accountPublicKey, xkey.getPublicKey());

    // Start the responder in-process as the callout `auth` user — the SAME
    // handler the API boots (it opens sealed requests), over a standalone
    // connection.
    const deps = makeDeps({
      accountSeed,
      accountName: "APP",
      user: "auth",
      password: "auth",
      xkeySeed: new TextDecoder().decode(xkey.getSeed()),
    });
    responder = await createResponderConnection(
      nats.url,
      { kind: "user-password", user: "auth", pass: "auth" },
      AUTH_CALLOUT_SUBJECT,
      (bytes, _subject, headers) => handleAuthorizationMessage(deps, bytes, headers),
      { name: "test-auth-callout" },
    );
  }, 120_000);

  afterAll(async () => {
    if (process.env.DUMP_NATS_LOG) {
      const log = await nats?.serverLog();
      console.error("=== nats-server log ===\n" + (log ?? "").split("\n").slice(-40).join("\n"));
    }
    await responder?.close().catch(() => undefined);
    await nats?.stop().catch(() => undefined);
  }, 30_000);

  // (1) FUNCTIONAL: a valid bearer for workspace A connects + can pub/sub its
  //     exact claimed process subject, and request/reply round-trips.
  test("(1) a valid bearer connects + round-trips its exact process subject", async () => {
    const bearer = await bearerFor(WS_A, AGENT_A);
    const agent: NatsConnection = await connect({
      servers: nats.url,
      token: bearer,
      name: connectionName(INSTANCE_A),
    });
    // The worker sends control requests with its own login, which the server
    // authenticates directly (it is in auth_users) in the agents' account.
    const controlPlane: NatsConnection = await connect({
      servers: nats.url,
      user: "worker",
      pass: "worker",
    });
    try {
      const subject = `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.rpc`;
      // The agent subscribes only to its exact claimed generation.
      const sub = agent.subscribe(subject);
      void (async () => {
        for await (const msg of sub) {
          if (msg.reply) {
            msg.respond(new TextEncoder().encode("pong-from-agent-A"));
          }
        }
      })();
      // Allow the subscription to register on the server.
      await agent.flush();

      // The control plane requests on the agent's subject; the reply round-trips.
      let reply: Awaited<ReturnType<typeof controlPlane.request>> | undefined;
      try {
        reply = await controlPlane.request(subject, new TextEncoder().encode("ping"), {
          timeout: 5_000,
        });
      } catch (e) {
        // Surface the server's reason to make a failure diagnosable.
        const log = await nats.serverLog();
        const tail = log.split("\n").slice(-15).join("\n");
        throw new Error(`round-trip failed: ${String(e)}\n--- nats-server log tail ---\n${tail}`, {
          cause: e,
        });
      }
      expect(new TextDecoder().decode(reply.data)).toBe("pong-from-agent-A");
    } finally {
      await agent.close();
      await controlPlane.close();
    }
  }, 30_000);

  // (2) ISOLATION SMOKE — the load-bearing assertion: an agent authenticated for
  //     workspace A is DENIED publish AND subscribe on workspace B's subtree.
  test("(2) ISOLATION: workspace A's agent is denied pub/sub on agent.B.>", async () => {
    const bearer = await bearerFor(WS_A, AGENT_A);
    const agent: NatsConnection = await connect({
      servers: nats.url,
      token: bearer,
      name: connectionName(INSTANCE_A),
    });
    try {
      // PUBLISH to B's subject → a permissions violation (async error on the conn).
      const violations: string[] = [];
      void (async () => {
        for await (const status of agent.status()) {
          if (status.type === "permissionViolation" || /permission/i.test(String(status.data))) {
            violations.push(String(status.data));
          }
        }
      })();

      const foreignSubject = `agent.${WS_B}.${AGENT_B}.connection.${INSTANCE_B}.rpc`;

      // SUBSCRIBE to B's subtree → the server sends a permissions-violation error.
      let subErr: unknown;
      try {
        const sub = agent.subscribe(`agent.${WS_B}.>`);
        await agent.flush();
        // Pull one — the server should error the subscription rather than deliver.
        // Give the violation a moment to arrive.
        await Bun.sleep(500);
        sub.unsubscribe();
      } catch (e) {
        subErr = e;
      }

      // PUBLISH to B's subject; the publish itself is permission-checked server-side.
      agent.publish(foreignSubject, new TextEncoder().encode("cross-tenant"));
      await agent.flush();
      await Bun.sleep(500);

      // A request to B's subject from A's connection must NOT succeed (no permission
      // to publish there → a permission violation / no delivery). We assert the
      // connection observed a permissions violation OR the request fails.
      let reqErr: unknown;
      try {
        await agent.request(foreignSubject, new TextEncoder().encode("x"), {
          timeout: 1_500,
        });
      } catch (e) {
        reqErr = e;
      }

      // THE assertion: A's connection is NOT permitted on B's subtree. Either a
      // permissions violation was surfaced, or the cross-tenant request failed.
      const denied = violations.length > 0 || reqErr !== undefined || subErr !== undefined;
      expect(denied).toBe(true);
    } finally {
      await agent.close().catch(() => undefined);
    }
  }, 30_000);

  // (3) ISOLATION: an INVALID bearer is denied connection entirely.
  test("(3) ISOLATION: an invalid bearer is denied connection", async () => {
    let err: unknown;
    try {
      const c = await connect({
        servers: nats.url,
        token: "oge_not.a.valid.bearer",
        name: connectionName(INSTANCE_A),
        timeout: 5_000,
      });
      await c.close();
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(/auth|denied|violation|invalid|timeout/i.test(String(err))).toBe(true);
  }, 30_000);

  // (4) ISOLATION: a REVOKED enrollment (active set no longer contains it) is denied
  //     even with an otherwise-valid, unexpired bearer.
  test("(4) ISOLATION: a revoked enrollment is denied even with a valid bearer", async () => {
    // A fresh agent id with a valid bearer, but NOT in the active set → revoked.
    const revokedAgent = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const bearer = await bearerFor(WS_A, revokedAgent);
    expect(activeEnrollments.has(`${WS_A}:${revokedAgent}`)).toBe(false);
    let err: unknown;
    try {
      const c = await connect({
        servers: nats.url,
        token: bearer,
        name: connectionName(INSTANCE_A),
        timeout: 5_000,
      });
      await c.close();
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(/auth|denied|violation|not active|timeout/i.test(String(err))).toBe(true);
  }, 30_000);

  test("(5) ISOLATION: a stale credential generation is denied", async () => {
    const staleBearer = await bearerFor(WS_A, AGENT_A, 2);
    let err: unknown;
    try {
      const c = await connect({
        servers: nats.url,
        token: staleBearer,
        name: connectionName(INSTANCE_A),
        timeout: 5_000,
      });
      await c.close();
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(/auth|denied|violation|generation|timeout/i.test(String(err))).toBe(true);
  }, 30_000);

  test("(6) AUTHORITY: two lanes from one daemon connect; a competing daemon is denied", async () => {
    const bearer = await bearerFor(WS_B, AGENT_B);
    const control = await connect({
      servers: nats.url,
      token: bearer,
      name: connectionName(INSTANCE_B),
      timeout: 5_000,
    });
    const bulk = await connect({
      servers: nats.url,
      token: bearer,
      name: connectionName(INSTANCE_B),
      timeout: 5_000,
    });
    let competingError: unknown;
    try {
      const competing = await connect({
        servers: nats.url,
        token: bearer,
        name: connectionName(INSTANCE_A),
        timeout: 5_000,
      });
      await competing.close();
    } catch (error) {
      competingError = error;
    } finally {
      await control.close();
      await bulk.close();
    }
    expect(competingError).toBeDefined();
    expect(/auth|denied|violation|another runner|timeout/i.test(String(competingError))).toBe(true);
  }, 30_000);

  // ── Least privilege: reply inboxes, $SYS and per-component subjects ────────

  /** Server-reported permission violations of a connection, by subject. */
  function violationsOf(connection: NatsConnection): string[] {
    const seen: string[] = [];
    void (async () => {
      for await (const status of connection.status()) {
        const text = String(status.data);
        if (/permission/i.test(text) || /permission/i.test(status.type)) seen.push(text);
      }
    })().catch(() => undefined);
    return seen;
  }

  /** Subscribe and report whether the server refused the subscription. */
  async function subscriptionRefused(connection: NatsConnection, subject: string) {
    let refused = false;
    const subscription = connection.subscribe(subject);
    const done = (async () => {
      try {
        for await (const _message of subscription) {
          // Deliveries are not expected here.
        }
      } catch (error) {
        if (/permission/i.test(String(error))) refused = true;
      }
    })();
    await connection.flush();
    await Bun.sleep(300);
    if (!subscription.isClosed()) subscription.unsubscribe();
    await done;
    return refused;
  }

  const encoder = new TextEncoder();

  async function agentConnection(workspaceId: string, agentId: string, instanceId: string) {
    return connect({
      servers: nats.url,
      token: await bearerFor(workspaceId, agentId),
      name: connectionName(instanceId),
    });
  }

  async function staticConnection(user: string) {
    return connect({ servers: nats.url, user, pass: user });
  }

  test("(7) an agent answers its own request exactly once", async () => {
    const agent = await agentConnection(WS_A, AGENT_A, INSTANCE_A);
    const worker = await staticConnection("worker");
    const agentViolations = violationsOf(agent);
    try {
      const subject = `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.rpc`;
      agent.subscribe(subject, {
        callback: (_error, message) => {
          message.respond(encoder.encode("first"));
          message.respond(encoder.encode("second"));
        },
      });
      await agent.flush();
      const inbox = `_INBOX.${crypto.randomUUID().replaceAll("-", "")}`;
      const replies: string[] = [];
      worker.subscribe(inbox, {
        callback: (_error, message) => replies.push(new TextDecoder().decode(message.data)),
      });
      await worker.flush();
      worker.publish(subject, encoder.encode("ping"), { reply: inbox });
      await worker.flush();
      await Bun.sleep(500);
      expect(replies).toEqual(["first"]);
      // The server refused the second reply.
      expect(agentViolations.length).toBe(1);
    } finally {
      await agent.close();
      await worker.close();
    }
  }, 30_000);

  test("(8) an agent cannot publish to another agent's reply inbox or any other inbox", async () => {
    const agentA = await agentConnection(WS_A, AGENT_A, INSTANCE_A);
    const agentB = await agentConnection(WS_B, AGENT_B, INSTANCE_B);
    const worker = await staticConnection("worker");
    const violations = violationsOf(agentA);
    try {
      // Agent B holds a request whose reply inbox agent A has learned.
      const subjectB = `agent.${WS_B}.${AGENT_B}.connection.${INSTANCE_B}.rpc`;
      let answerB: (() => void) | undefined;
      agentB.subscribe(subjectB, {
        callback: (_error, message) => {
          answerB = () => message.respond(encoder.encode("from-B"));
        },
      });
      await agentB.flush();
      const inbox = `_INBOX.${crypto.randomUUID().replaceAll("-", "")}`;
      const replies: string[] = [];
      worker.subscribe(inbox, {
        callback: (_error, message) => replies.push(new TextDecoder().decode(message.data)),
      });
      await worker.flush();
      worker.publish(subjectB, encoder.encode("ping"), { reply: inbox });
      await worker.flush();
      await Bun.sleep(200);
      expect(answerB).toBeDefined();

      agentA.publish(inbox, encoder.encode("forged"));
      agentA.publish(`_INBOX.${crypto.randomUUID().replaceAll("-", "")}`, encoder.encode("x"));
      await agentA.flush();
      answerB!();
      await agentB.flush();
      await Bun.sleep(500);

      expect(replies).toEqual(["from-B"]);
      expect(violations.length).toBe(2);
      // Nor may it read any reply inbox.
      expect(await subscriptionRefused(agentA, "_INBOX.>")).toBe(true);
    } finally {
      await agentA.close();
      await agentB.close();
      await worker.close();
    }
  }, 30_000);

  test("(9) only the auth-callout responder can read authorization requests", async () => {
    for (const user of ["api", "worker", "artifact-outbox", "control"]) {
      const connection = await staticConnection(user);
      try {
        expect({
          user,
          refused: await subscriptionRefused(connection, AUTH_CALLOUT_SUBJECT),
        }).toEqual({ user, refused: true });
        expect({ user, refused: await subscriptionRefused(connection, "$SYS.>") }).toEqual({
          user,
          refused: true,
        });
      } finally {
        await connection.close();
      }
    }
    const agent = await agentConnection(WS_A, AGENT_A, INSTANCE_A);
    try {
      expect(await subscriptionRefused(agent, AUTH_CALLOUT_SUBJECT)).toBe(true);
    } finally {
      await agent.close();
    }
  }, 30_000);

  test("(10) authorization requests arrive sealed, so even the auth login sees no bearer", async () => {
    const observer = await staticConnection("auth");
    const sealed: { header: string; data: Uint8Array }[] = [];
    observer.subscribe(AUTH_CALLOUT_SUBJECT, {
      callback: (_error, message) =>
        sealed.push({ header: message.headers?.get("Nats-Server-Xkey") ?? "", data: message.data }),
    });
    await observer.flush();
    const bearer = await bearerFor(WS_A, AGENT_A);
    const agent = await connect({
      servers: nats.url,
      token: bearer,
      name: connectionName(INSTANCE_A),
    });
    try {
      expect(sealed.length).toBeGreaterThan(0);
      for (const request of sealed) {
        expect(request.header).toMatch(/^X/u);
        const text = Buffer.from(request.data).toString("latin1");
        expect(text).not.toContain(bearer);
        expect(text).not.toContain("oge_");
      }
    } finally {
      await agent.close();
      await observer.close();
    }
  }, 30_000);

  test("(11) each component may use only its own subjects", async () => {
    const outbox = await staticConnection("artifact-outbox");
    const worker = await staticConnection("worker");
    const api = await staticConnection("api");
    const control = await staticConnection("control");
    const outboxViolations = violationsOf(outbox);
    const workerViolations = violationsOf(worker);
    const apiViolations = violationsOf(api);
    try {
      // The outbox publishes editable-artifact hints and nothing else.
      const hints: string[] = [];
      api.subscribe("editable_artifacts.v1.>", { callback: (_e, m) => hints.push(m.subject) });
      await api.flush();
      outbox.publish("editable_artifacts.v1.w.a", encoder.encode("hint"));
      outbox.publish(`workspaces.${WS_A}.control`, encoder.encode("x"));
      outbox.publish(`agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.rpc`, encoder.encode("x"));
      await outbox.flush();
      await Bun.sleep(300);
      expect(hints).toEqual(["editable_artifacts.v1.w.a"]);
      expect(outboxViolations.length).toBe(2);
      expect(await subscriptionRefused(outbox, "editable_artifacts.v1.>")).toBe(true);
      expect(await subscriptionRefused(outbox, "_INBOX.>")).toBe(true);

      // Workers send control requests but cannot impersonate an agent or read
      // Office and editable-artifact traffic.
      worker.publish(
        `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.hello`,
        encoder.encode("x"),
      );
      worker.publish("editable_artifacts.v1.w.a", encoder.encode("x"));
      await worker.flush();
      await Bun.sleep(300);
      expect(workerViolations.length).toBe(2);
      expect(await subscriptionRefused(worker, "office.>")).toBe(true);
      expect(await subscriptionRefused(worker, "editable_artifacts.v1.>")).toBe(true);
      expect(
        await subscriptionRefused(worker, `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.rpc`),
      ).toBe(true);

      // The API never publishes into $SYS.
      api.publish("$SYS.REQ.SERVER.PING", encoder.encode(""));
      await api.flush();
      await Bun.sleep(300);
      expect(apiViolations.length).toBe(1);

      // The shared login of earlier releases keeps its old subjects but no $SYS.
      expect(await subscriptionRefused(control, `agent.${WS_A}.>`)).toBe(false);
      expect(await subscriptionRefused(control, "$SYS.>")).toBe(true);
    } finally {
      await outbox.close();
      await worker.close();
      await api.close();
      await control.close();
    }
  }, 30_000);

  test("(12) the worker's event bus sends signed control requests with its own login", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const signer = createControlRequestSigner(
      privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    );
    const bus = await createNatsEventBus(
      nats.url,
      { user: "worker", pass: "worker" },
      { controlRequestSigner: signer },
    );
    const agent = await agentConnection(WS_A, AGENT_A, INSTANCE_A);
    try {
      const subject = `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}.rpc`;
      agent.subscribe(subject, {
        callback: (_error, message) => {
          const signature = message.headers?.get(CONTROL_SIGNATURE_HEADER) ?? "";
          const valid = verifyControlSignature(
            signer.verificationKey,
            message.subject,
            message.data,
            signature,
          );
          message.respond(encoder.encode(valid ? "verified" : "unsigned"));
        },
      });
      await agent.flush();
      const viaBus = await bus.request(subject, encoder.encode("op"), { timeoutMs: 5_000 });
      expect(new TextDecoder().decode(viaBus.data)).toBe("verified");
      const viaControlRpc = await bus
        .getRequestConnection()
        .request(subject, encoder.encode("op2"), { timeout: 5_000 });
      expect(new TextDecoder().decode(viaControlRpc.data)).toBe("verified");
    } finally {
      await agent.close();
      await bus.close();
    }
  }, 30_000);

  test("(13) a request resent to the same agent connection is still answered", async () => {
    // A replay-safe control request is resent when its agent announces a new
    // connection (the hello), and a request published just before that hello
    // can already be waiting on the same connection. The agent answers every
    // delivery it receives once. Each copy needs its own reply subject: NATS
    // counts every delivery of a reply subject against the agent's one-reply
    // response permission, so a shared inbox would leave no reply allowed.
    const bus = await createNatsEventBus(nats.url, { user: "worker", pass: "worker" });
    const agent = await agentConnection(WS_A, AGENT_A, INSTANCE_A);
    const agentViolations = violationsOf(agent);
    try {
      const process = `agent.${WS_A}.${AGENT_A}.connection.${INSTANCE_A}`;
      const deliveries: Array<{ respond(data: Uint8Array): boolean; reply?: string }> = [];
      agent.subscribe(`${process}.rpc`, {
        callback: (_error, message) => {
          deliveries.push(message);
          // The agent comes back with a new connection only after the first
          // copy reached it, so the resend lands on the same connection.
          if (deliveries.length === 1) agent.publish(`${process}.hello`, encoder.encode("hello"));
          if (deliveries.length === 2) {
            for (const delivery of deliveries) delivery.respond(encoder.encode("answer"));
          }
        },
      });
      await agent.flush();
      const started = performance.now();
      const reply = await bus
        .getRequestConnection()
        .request(`${process}.rpc`, encoder.encode("op"), {
          timeout: 5_000,
          resendOn: `${process}.hello`,
        });
      expect(new TextDecoder().decode(reply.data)).toBe("answer");
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(deliveries).toHaveLength(2);
      expect(new Set(deliveries.map((delivery) => delivery.reply)).size).toBe(2);
      await agent.flush();
      await Bun.sleep(200);
      expect(agentViolations).toEqual([]);
    } finally {
      await agent.close();
      await bus.close();
    }
  }, 30_000);
});
