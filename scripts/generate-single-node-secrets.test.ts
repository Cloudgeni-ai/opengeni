import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nkeys } from "@opengeni/events";
import { generateSingleNodeSecretFiles } from "./generate-single-node-secrets";

function parseEnv(source: string): Record<string, string> {
  return Object.fromEntries(
    source
      .trim()
      .split("\n")
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

describe("single-node secret bootstrap", () => {
  test("generates matched, separated credentials without overwriting an existing directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-single-node-test-"));
    const outDir = join(root, "secrets");
    try {
      const files = await generateSingleNodeSecretFiles({ outDir });
      const [postgres, minio, garage, garageToml, runtime, migrations] = await Promise.all([
        readFile(files.postgres, "utf8").then(parseEnv),
        readFile(files.minio, "utf8").then(parseEnv),
        readFile(files.garage, "utf8").then(parseEnv),
        readFile(files.garageToml, "utf8"),
        readFile(files.runtime, "utf8").then(parseEnv),
        readFile(files.migrations, "utf8").then(parseEnv),
      ]);

      expect(runtime.OPENGENI_DATABASE_URL).toContain("postgres://opengeni_app:");
      expect(
        Buffer.from(runtime.OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY ?? "", "base64"),
      ).toHaveLength(32);
      expect(runtime.OPENGENI_DELEGATION_SECRET?.length).toBeGreaterThanOrEqual(32);
      expect(migrations.OPENGENI_MIGRATIONS_DATABASE_URL).toContain("postgres://opengeni:");
      expect(migrations.OPENGENI_MIGRATIONS_DATABASE_URL).toContain(
        encodeURIComponent(postgres.POSTGRES_PASSWORD ?? ""),
      );
      expect(migrations.OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES).toBe("opengeni_app");
      expect(minio.MINIO_ROOT_PASSWORD?.length).toBeGreaterThanOrEqual(32);
      expect(garage.GARAGE_ACCESS_KEY_ID).toMatch(/^GK[0-9a-f]{32}$/);
      expect(garage.GARAGE_SECRET_ACCESS_KEY).toMatch(/^[0-9a-f]{64}$/);
      expect(garage.GARAGE_RPC_SECRET).toMatch(/^[0-9a-f]{64}$/);
      expect(garageToml).toContain(`rpc_secret = "${garage.GARAGE_RPC_SECRET}"`);
      expect(garageToml).toContain('s3_region = "us-east-1"');
      expect(garageToml).toContain('api_bind_addr = "[::]:3900"');

      const accountSeed = runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED;
      expect(accountSeed).toBeDefined();
      expect(nkeys.fromSeed(Buffer.from(accountSeed ?? "")).getPublicKey()).toBe(
        runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY,
      );

      expect((await stat(files.directory)).mode & 0o777).toBe(0o700);
      for (const path of [
        files.postgres,
        files.minio,
        files.garage,
        files.garageToml,
        files.runtime,
        files.migrations,
        files.kustomization,
      ]) {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
      }

      await expect(generateSingleNodeSecretFiles({ outDir })).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writes a kustomization that builds every Secret the chart reads, Garage's config included", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-single-node-test-"));
    try {
      const files = await generateSingleNodeSecretFiles({ outDir: join(root, "secrets") });
      const source = await readFile(files.kustomization, "utf8");
      const generators = new Map<string, { envs: string[]; files: string[] }>();
      let current: { envs: string[]; files: string[] } | undefined;
      for (const line of source.split("\n")) {
        const name = line.match(/^ {2}- name: (\S+)$/)?.[1];
        if (name) generators.set(name, (current = { envs: [], files: [] }));
        const list = line.match(/^ {4}(envs|files): \[(.*)\]$/);
        if (list && current) current[list[1] as "envs" | "files"].push(...list[2]!.split(", "));
      }
      expect(source).toContain("disableNameSuffixHash: true");
      expect(Object.fromEntries(generators)).toEqual({
        "opengeni-postgres": { envs: ["postgres.env"], files: [] },
        "opengeni-garage": { envs: ["garage.env"], files: ["garage.toml"] },
        "opengeni-runtime": { envs: ["runtime.env"], files: [] },
        "opengeni-migrations": { envs: ["migrations.env"], files: [] },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the deployment guide's bootstrap never mixes --from-env-file with --from-file", async () => {
    // kubectl 1.32 rejects that combination ("from-env-file cannot be combined
    // with from-file or from-literal"), which left Garage without its Secret.
    const guide = await readFile(resolve(import.meta.dir, "../docs/deployment.md"), "utf8");
    const commands = guide.replaceAll("\\\n", " ").split("\n");
    for (const command of commands.filter((line) => line.includes("--from-env-file"))) {
      expect(command).not.toMatch(/--from-file|--from-literal/);
    }
    expect(guide).toContain("kubectl -n opengeni apply -k .agent/generated/single-node/secrets");
  });
});
