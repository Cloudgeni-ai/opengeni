// Work in progress, run by hand: commands that run on connected agents keep running,
// and deliver their output and exit code, while each agent renews its sign-in.
// Needs a built `agent/target/debug/opengeni-agent` and OPENGENI_NATS_SERVER_BIN.
// N sets the number of agents. Takes about ten minutes.
import { expect, mock, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { blake3 } from "@noble/hashes/blake3.js";
const claims = new Map<string, string>();
mock.module("@opengeni/db", () => ({
  getEnrollment: async (_: unknown, workspaceId: string, id: string) => ({
    id,
    workspaceId,
    status: "active",
    credentialGeneration: 1,
  }),
  recordEnrollmentExpiredCredentials: async () => {},
  claimEnrollmentConnection: async (_: unknown, i: any) => {
    claims.set(i.enrollmentId, i.connectionInstanceId);
    lastGrant.set(i.enrollmentId, Date.now());
    if (renewed.has(i.enrollmentId) && !back.has(i.enrollmentId))
      back.set(i.enrollmentId, Date.now());
    return {
      claimed: true,
      connectionInstanceId: i.connectionInstanceId,
      connectionGeneration: 1,
      connectionLeaseExpiresAt: new Date(Date.now() + 20000).toISOString(),
    };
  },
}));
const lastGrant = new Map<string, number>();
const back = new Map<string, number>();
const renewed = new Map<string, number>();
const { signEnrollmentBearer } = await import("@opengeni/contracts");
const { createNatsEventBus, createResponderConnection, nkeys, renderNatsAuthCalloutConfig } =
  await import("@opengeni/events");
const { AUTH_CALLOUT_SUBJECT, handleAuthorizationMessage } =
  await import("../../apps/api/src/sandbox/auth-callout");
const { NatsControlRpc, NatsOpStreamTransport, runWithToolCallCorrelation, SelfhostedSession } =
  await import("@opengeni/runtime/sandbox");
const ROOT = resolve(import.meta.dir, "../..");
const N = Number(process.env.N ?? 16);
const WS = "11111111-1111-4111-8111-111111111111";
const OLD = "old-secret-for-test-0123456789abcdef",
  NEW = "new-secret-for-test-0123456789abcdef";
const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1);
const port = () => {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
};
const bearer = (secret: string, id: string) =>
  signEnrollmentBearer(secret, {
    workspaceId: WS,
    agentId: id,
    enrollmentId: id,
    credentialGeneration: 1,
    subjectPrefix: `agent.${WS}.${id}`,
    exp: Math.floor(Date.now() / 1000) + 30 * 86400,
  } as any);
test.skipIf(!process.env.OPENGENI_NATS_SERVER_BIN)(
  "running commands survive a renewed sign-in",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-credentials-"));
    const account = nkeys.createAccount();
    const curve = nkeys.createCurve();
    const dec = (b: Uint8Array) => new TextDecoder().decode(b);
    const np = port();
    await writeFile(
      join(dir, "nats.conf"),
      `port: ${np}\nhost: 127.0.0.1\n` +
        renderNatsAuthCalloutConfig({
          accountName: "APP",
          issuer: account.getPublicKey(),
          xkey: curve.getPublicKey(),
          callout: { user: "auth", password: "auth" },
          components: {
            api: { user: "api", password: "api" },
            worker: { user: "worker", password: "worker" },
            artifactOutbox: { user: "ao", password: "ao" },
          },
        } as any),
    );
    const nats = Bun.spawn([process.env.OPENGENI_NATS_SERVER_BIN!, "-c", join(dir, "nats.conf")], {
      stdout: Bun.file(join(dir, "nats.log")),
      stderr: Bun.file(join(dir, "nats.log")),
    });
    await Bun.sleep(1500);
    const settings: any = { enrollmentSigningSecret: OLD };
    const deps: any = {
      db: {},
      settings,
      callout: {
        accountSeed: dec(account.getSeed()),
        accountName: "APP",
        user: "auth",
        password: "auth",
        xkeySeed: dec(curve.getSeed()),
      },
    };
    const responder = await createResponderConnection(
      `nats://127.0.0.1:${np}`,
      { kind: "user-password", user: "auth", pass: "auth" },
      AUTH_CALLOUT_SUBJECT,
      (b, _s, h) => handleAuthorizationMessage(deps, b, h),
    );

    const ids = Array.from({ length: N }, () => crypto.randomUUID());
    const creds = (id: string, b: string) => ({ agentId: id, workspaceId: WS, natsBearer: b });
    const byBearer = new Map<string, string>();
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body: any = await req.json().catch(() => ({}));
        const id = byBearer.get(body.bearer);
        if (new URL(req.url).pathname !== "/v1/enrollments/renew" || !id)
          return new Response("{}", { status: 404 });
        const b = await bearer(NEW, id);
        byBearer.set(b, id);
        renewed.set(id, Date.now());
        return Response.json({
          credentials: {
            agentId: id,
            workspaceId: WS,
            bearer: b,
            natsUrls: [`nats://127.0.0.1:${np}`],
            relayUrl: "http://127.0.0.1:9",
            relayToken: "",
            updatePublicKey: "",
            updatePubkey: "",
            controlVerificationKeys: [],
            consentedWholeMachine: true,
            consentedScreenControl: false,
            resumeToken: "",
          },
        });
      },
    });
    const api = `http://127.0.0.1:${http.port}`;
    const runners: any[] = [];
    for (const id of ids) {
      const c = join(dir, id),
        w = join(c, "work");
      await mkdir(join(c, "connections"), { recursive: true });
      await mkdir(w);
      await writeFile(join(c, "machine-identity.ed25519"), randomBytes(32), { mode: 0o600 });
      const cid = Buffer.from(blake3(new TextEncoder().encode(`${api}\0${WS}`)))
        .toString("hex")
        .slice(0, 20);
      const b = await bearer(OLD, id);
      byBearer.set(b, id);
      await writeFile(
        join(c, "connections", `${cid}.json`),
        JSON.stringify({
          schema_version: 1,
          connection_id: cid,
          api_url: api,
          credentials: {
            agent_id: id,
            workspace_id: WS,
            nats_bearer: b,
            nats_urls: [`nats://127.0.0.1:${np}`],
            relay_url: "http://127.0.0.1:9",
            update_pubkey: "",
            consented_whole_machine: true,
            consented_screen_control: false,
          },
        }),
        { mode: 0o600 },
      );
      runners.push(
        Bun.spawn([join(ROOT, "agent/target/debug/opengeni-agent"), "run"], {
          cwd: w,
          env: {
            PATH: process.env.PATH,
            HOME: c,
            XDG_RUNTIME_DIR: c,
            OPENGENI_CONFIG_DIR: c,
            OPENGENI_STATE_DIR: c,
            RUST_LOG: "info",
            SHELL: "/bin/sh",
          },
          stdout: Bun.file(join(c, "log")),
          stderr: Bun.file(join(c, "log")),
        }),
      );
      await Bun.sleep(150);
    }
    const bus = await createNatsEventBus(`nats://127.0.0.1:${np}`, {
      user: "worker",
      pass: "worker",
    });
    const session = (id: string) =>
      new SelfhostedSession({
        workspaceId: WS,
        workspaceRoot: join(dir, id, "work"),
        agentId: id,
        connectionInstanceId: claims.get(id)!,
        controlRpc: new NatsControlRpc(async () => bus.getRequestConnection()),
        relay: { host: "relay.test" },
        timeoutMs: 5000,
        execTimeoutMs: 1_200_000,
        opStream: {
          transport: new NatsOpStreamTransport(async () => bus.getOpStreamConnection?.() ?? null),
          journal: { attachGeneration: () => "1", persistSettled: () => {} },
        },
      } as any);
    const deadline = Date.now() + 60000;
    for (const id of ids)
      for (;;) {
        if (
          claims.has(id) &&
          (await session(id)
            .ping()
            .catch(() => false))
        )
          break;
        if (Date.now() > deadline)
          throw new Error("not up " + (await readFile(join(dir, id, "log"), "utf8")).slice(-1500));
        await Bun.sleep(250);
      }
    console.log(at(), "all up");
    settings.enrollmentSigningSecret = NEW;
    const granted = new Map(lastGrant);
    console.log(at(), "old bearer refused for connecting");
    const run = async (id: string, label: string, seconds: number, code: number) => {
      const marker = join(dir, id, `${label}.ran`);
      const s = Date.now();
      try {
        const r: any = await runWithToolCallCorrelation(`${label}_${id.slice(0, 8)}`, () =>
          session(id).exec({
            cmd: `echo ran >> ${marker}; i=0; while [ $i -lt ${seconds} ]; do i=$((i+1)); echo line $i; sleep 1; done; exit ${code}`,
          }),
        );
        const exact =
          r.stdout === Array.from({ length: seconds }, (_, i) => `line ${i + 1}\n`).join("");
        return {
          ok: exact && r.exitCode === code && (await readFile(marker, "utf8")) === "ran\n",
          exact,
          exit: r.exitCode,
          took: (Date.now() - s) / 1000,
        };
      } catch (e: any) {
        return {
          ok: false,
          error: String(e?.message ?? e).slice(0, 160),
          took: (Date.now() - s) / 1000,
        };
      }
    };
    const rows = await Promise.all(
      ids.map(async (id) => {
        const dropAt = granted.get(id)! + 300_000;
        const until = Math.round((dropAt - Date.now()) / 1000);
        const [long, during] = await Promise.all([
          run(id, "long", until + 200, 0),
          run(id, "during", until + 25, 7),
        ]);
        return {
          id: id.slice(0, 8),
          dropToRenewed: ((renewed.get(id) ?? NaN) - dropAt) / 1000,
          dropToBack: (back.get(id)! - dropAt) / 1000,
          long,
          during,
        };
      }),
    );
    for (const r of rows.sort((a, b) => a.dropToRenewed - b.dropToRenewed))
      console.log(JSON.stringify(r));
    console.log(
      at(),
      "long ok",
      rows.filter((r) => r.long.ok).length,
      "during ok",
      rows.filter((r) => r.during.ok).length,
      "of",
      N,
    );
    for (const r of runners) r.kill(9);
    await responder.close().catch(() => {});
    nats.kill(9);
    http.stop(true);
    await rm(dir, { recursive: true, force: true });
    expect(rows.filter((r) => !r.long.ok || !r.during.ok)).toEqual([]);
  },
  1_800_000,
);
