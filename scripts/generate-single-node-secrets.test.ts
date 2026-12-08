import { describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nkeys } from "@opengeni/events";
import {
  generateSingleNodeSecretFiles,
  writeSingleNodeKustomization,
} from "./generate-single-node-secrets";

type Kustomization = {
  generatorOptions?: { disableNameSuffixHash?: boolean };
  namespace?: string;
  secretGenerator?: Array<{ name: string; envs?: string[]; files?: string[] }>;
};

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
      expect(
        nkeys
          .fromCurveSeed(Buffer.from(runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED ?? ""))
          .getPublicKey(),
      ).toBe(runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY);
      const componentPasswords = [
        runtime.OPENGENI_NATS_API_PASSWORD,
        runtime.OPENGENI_NATS_WORKER_PASSWORD,
        runtime.OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD,
        runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD,
      ];
      expect(new Set(componentPasswords).size).toBe(4);
      for (const password of componentPasswords) {
        expect(password?.length).toBeGreaterThanOrEqual(32);
      }
      expect(runtime.OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD).toBeUndefined();
      expect(
        createPrivateKey({
          key: Buffer.from(runtime.OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY ?? "", "base64"),
          format: "der",
          type: "pkcs8",
        }).asymmetricKeyType,
      ).toBe("ed25519");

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
      const parsed = Bun.YAML.parse(await readFile(files.kustomization, "utf8")) as Kustomization;
      // The release namespace comes from `kubectl -n`, and the chart reads
      // these exact names, so no namespace and no name hash.
      expect(parsed.namespace).toBeUndefined();
      expect(parsed.generatorOptions?.disableNameSuffixHash).toBe(true);
      expect(parsed.secretGenerator).toEqual([
        { name: "opengeni-postgres", envs: ["postgres.env"] },
        { name: "opengeni-garage", envs: ["garage.env"], files: ["garage.toml"] },
        { name: "opengeni-runtime", envs: ["runtime.env"] },
        { name: "opengeni-migrations", envs: ["migrations.env"] },
      ]);
      for (const generator of parsed.secretGenerator ?? []) {
        for (const file of [...(generator.envs ?? []), ...(generator.files ?? [])]) {
          expect(existsSync(join(files.directory, file))).toBe(true);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("adds the kustomization to a folder generated before it, keeping its credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "opengeni-single-node-test-"));
    try {
      const files = await generateSingleNodeSecretFiles({ outDir: join(root, "secrets") });
      await rm(files.kustomization);
      const runtime = await readFile(files.runtime, "utf8");
      expect(await writeSingleNodeKustomization(files.directory)).toBe(files.kustomization);
      expect((await stat(files.kustomization)).mode & 0o777).toBe(0o600);
      expect(await readFile(files.runtime, "utf8")).toBe(runtime);
      await expect(writeSingleNodeKustomization(files.directory)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the deployment guide's bootstrap never mixes --from-env-file with --from-file", async () => {
    // kubectl rejects that combination ("from-env-file cannot be combined
    // with from-file or from-literal"), which left Garage without its Secret.
    const guide = await readFile(resolve(import.meta.dir, "../docs/deployment.md"), "utf8");
    const commands = guide.replaceAll("\\\n", " ").split("\n");
    for (const command of commands.filter((line) => line.includes("--from-env-file"))) {
      expect(command).not.toMatch(/--from-file|--from-literal/);
    }
    expect(guide).toContain("kubectl -n opengeni apply -k .agent/generated/single-node/secrets");
  });
});
