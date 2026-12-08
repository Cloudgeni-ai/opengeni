import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nkeys } from "@opengeni/events";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("development NATS auth-callout config", () => {
  test("renders one seed-matched boundary with per-component users and xkey", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-dev-nats-"));
    roots.push(root);
    const output = join(root, "nats.conf");
    const account = nkeys.createAccount();
    const seed = new TextDecoder().decode(account.getSeed());
    const curve = nkeys.createCurve();
    const xkeySeed = new TextDecoder().decode(curve.getSeed());
    const process = Bun.spawn(
      [
        "bun",
        new URL("./prepare-development-nats-config.ts", import.meta.url).pathname,
        "--output",
        output,
      ],
      {
        env: {
          ...Bun.env,
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED: seed,
          OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY: account.getPublicKey(),
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_NAME: "APP",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_USER: "auth",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD: "callout-secret",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED: xkeySeed,
          OPENGENI_SELFHOSTED_NATS_CONTROL_USER: "",
          OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD: "",
          OPENGENI_NATS_API_PASSWORD: "api-secret",
          OPENGENI_NATS_WORKER_PASSWORD: "worker-secret",
          OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "outbox-secret",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [status, stderr] = await Promise.all([
      process.exited,
      new Response(process.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const config = await readFile(output, "utf8");
    expect(config).toContain(`issuer: ${account.getPublicKey()}`);
    expect(config).toContain(`xkey: ${curve.getPublicKey()}`);
    expect(config).toContain('auth_users: ["auth", "api", "worker", "artifact-outbox"]');
    expect(config).toContain('account: "APP"');
    expect(config).toContain('password: "callout-secret"');
    expect(config).toContain('password: "api-secret"');
    expect(config).not.toContain('"control"');
    expect(config).not.toContain('"$SYS.>"');
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  test("keeps an earlier worktree's shared login, limited to component subjects", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-dev-nats-"));
    roots.push(root);
    const output = join(root, "nats.conf");
    const account = nkeys.createAccount();
    const process = Bun.spawn(
      [
        "bun",
        new URL("./prepare-development-nats-config.ts", import.meta.url).pathname,
        "--output",
        output,
      ],
      {
        env: {
          ...Bun.env,
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED: new TextDecoder().decode(
            account.getSeed(),
          ),
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_NAME: "APP",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_USER: "auth",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD: "callout-secret",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED: "",
          OPENGENI_SELFHOSTED_NATS_CONTROL_USER: "control",
          OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD: "control-secret",
          OPENGENI_NATS_API_PASSWORD: "",
          OPENGENI_NATS_WORKER_PASSWORD: "",
          OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await process.exited).toBe(0);
    const config = await readFile(output, "utf8");
    expect(config).toContain('auth_users: ["auth", "control"]');
    expect(config).not.toContain("xkey:");
    expect(config).toContain("permissions:");
  });

  test("rejects a public key that is not derived from the configured seed", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-dev-nats-"));
    roots.push(root);
    const account = nkeys.createAccount();
    const other = nkeys.createAccount();
    const process = Bun.spawn(
      [
        "bun",
        new URL("./prepare-development-nats-config.ts", import.meta.url).pathname,
        "--output",
        join(root, "nats.conf"),
      ],
      {
        env: {
          ...Bun.env,
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED: new TextDecoder().decode(
            account.getSeed(),
          ),
          OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY: other.getPublicKey(),
          OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_NAME: "APP",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_USER: "auth",
          OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD: "callout-secret",
          OPENGENI_SELFHOSTED_NATS_CONTROL_USER: "control",
          OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD: "control-secret",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [status, stderr] = await Promise.all([
      process.exited,
      new Response(process.stderr).text(),
    ]);
    expect(status).not.toBe(0);
    expect(stderr).toContain("public key does not match its account seed");
  });
});
