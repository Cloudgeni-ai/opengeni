import { describe, expect, test } from "bun:test";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createControlRequestSigner, nkeys } from "@opengeni/events";

import {
  natsAccountKeyPair,
  natsAccountPublicKey,
  natsCurveKeyPair,
  natsCurvePublicKey,
  planSecretWrites,
} from "../files/generate-secrets.mjs";

type Manifest = {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec?: {
    tls?: { hosts: string[]; secretName: string }[];
    rules?: {
      host?: string;
      http: { paths: { path: string; backend: { service: { name: string } } }[] };
    }[];
    template?: {
      spec?: { containers?: { name: string; env?: { name: string; value?: string }[] }[] };
    };
  };
  rules?: { resources?: string[]; verbs?: string[]; resourceNames?: string[] }[];
};

const chart = resolve(import.meta.dir, "..");
const selfHost = [
  "-f",
  resolve(chart, "values.single-node.example.yaml"),
  "-f",
  resolve(chart, "values.self-host.yaml"),
];
const required = [
  "--set",
  "publicUrl=https://opengeni.example.com/",
  "--set",
  "config.OPENGENI_ALLOWED_USER_EMAILS=admin@example.com",
];

async function helmTemplate(args: string[]) {
  const helm = Bun.which("helm");
  if (!helm) throw new Error("helm is required for chart render tests");
  const process = Bun.spawn([helm, "template", "t", chart, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function render(args: string[]): Promise<Manifest[]> {
  const { stdout, stderr, exitCode } = await helmTemplate(args);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return stdout
    .split(/^---\s*$/mu)
    .map((document) => document.trim())
    .filter(Boolean)
    .map((document) => Bun.YAML.parse(document) as Manifest)
    .filter((manifest) => manifest && typeof manifest.kind === "string");
}

function find(manifests: Manifest[], kind: string, name: string): Manifest {
  const manifest = manifests.find((m) => m.kind === kind && m.metadata.name === name);
  if (!manifest) throw new Error(`${kind}/${name} not rendered`);
  return manifest;
}

describe("self-host profile", () => {
  test("publicUrl serves everything from one host with a certificate", async () => {
    const manifests = await render([...selfHost, ...required]);
    const ingress = find(manifests, "Ingress", "t-opengeni");
    expect(ingress.spec?.tls).toEqual([
      { hosts: ["opengeni.example.com"], secretName: "t-opengeni-tls" },
    ]);
    expect(ingress.spec?.rules?.map((rule) => rule.host)).toEqual(["opengeni.example.com"]);
    const routes = Object.fromEntries(
      ingress.spec!.rules![0]!.http.paths.map((path) => [path.path, path.backend.service.name]),
    );
    expect(routes).toMatchObject({
      "/": "t-opengeni-web",
      "/v1": "t-opengeni-api",
      "/install.sh": "t-opengeni-api",
      "/opengeni-files": "t-opengeni-garage",
      "/stream": "t-opengeni-relay",
      "/nats": "t-opengeni-nats",
    });
    expect(ingress.metadata.annotations?.["cert-manager.io/cluster-issuer"]).toBe("letsencrypt");

    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_PUBLIC_BASE_URL).toBe("https://opengeni.example.com");
    expect(config.OPENGENI_SELFHOSTED_NATS_URL).toBe("wss://opengeni.example.com/nats");
    expect(config.OPENGENI_SELFHOSTED_RELAY_URL).toBe("wss://opengeni.example.com");
    expect(config.OPENGENI_MANAGED_EMAIL_DELIVERY).toBe("disabled");
    expect(config.OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS).toBe("false");
    expect(config.OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS).toBe("true");
    expect(config.OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED).toBe("true");
    expect(config.OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED).toBe("true");

    const api = find(manifests, "Deployment", "t-opengeni-api");
    const env = api.spec!.template!.spec!.containers!.flatMap((container) => container.env ?? []);
    expect(env.find((entry) => entry.name === "OPENGENI_OBJECT_STORAGE_ENDPOINT")?.value).toBe(
      "https://opengeni.example.com",
    );
  });

  test("explicit URLs win over the derived ones", async () => {
    const manifests = await render([
      ...selfHost,
      ...required,
      "--set",
      "config.OPENGENI_PUBLIC_BASE_URL=https://console.example.com",
      "--set",
      "config.OPENGENI_SELFHOSTED_NATS_URL=wss://nats.example.com",
    ]);
    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_PUBLIC_BASE_URL).toBe("https://console.example.com");
    expect(config.OPENGENI_SELFHOSTED_NATS_URL).toBe("wss://nats.example.com");
  });

  test("the generated-secrets hook may only touch the profile's Secrets", async () => {
    const manifests = await render([...selfHost, ...required]);
    const job = find(manifests, "Job", "t-opengeni-generated-secrets");
    expect(job.metadata.annotations?.["helm.sh/hook"]).toBe("pre-install,pre-upgrade");
    const role = find(manifests, "Role", "t-opengeni-generated-secrets");
    const named = role.rules!.filter((rule) => rule.resourceNames);
    expect(named.flatMap((rule) => rule.resourceNames!).sort()).toEqual([
      "opengeni-garage",
      "opengeni-migrations",
      "opengeni-postgres",
      "opengeni-runtime",
    ]);
    for (const rule of role.rules!) {
      expect(rule.resources).toEqual(["secrets"]);
      expect(rule.verbs).not.toContain("delete");
      expect(rule.verbs).not.toContain("list");
    }
  });

  test("the smoke test is a Helm test", async () => {
    const manifests = await render([...selfHost, ...required]);
    const pod = find(manifests, "Pod", "t-opengeni-smoke-test");
    expect(pod.metadata.annotations?.["helm.sh/hook"]).toBe("test");
  });

  test("the smoke test signs in from the console origin and probes publicUrl", async () => {
    const smokeEnv = async (args: string[]) => {
      const manifests = await render([...selfHost, ...required, ...args]);
      const pod = find(manifests, "Pod", "t-opengeni-smoke-test") as unknown as {
        spec: { containers: { env: { name: string; value?: string }[] }[] };
      };
      return Object.fromEntries(pod.spec.containers[0]!.env.map((e) => [e.name, e.value]));
    };
    expect(await smokeEnv([])).toMatchObject({
      OPENGENI_SMOKE_PUBLIC_URL: "https://opengeni.example.com",
      OPENGENI_SMOKE_ORIGIN: "https://opengeni.example.com",
    });
    expect(
      await smokeEnv(["--set", "config.OPENGENI_PUBLIC_BASE_URL=https://console.example.com"]),
    ).toMatchObject({
      OPENGENI_SMOKE_PUBLIC_URL: "https://opengeni.example.com",
      OPENGENI_SMOKE_ORIGIN: "https://console.example.com",
    });
  });

  test.each([
    [
      [...selfHost, "--set", "config.OPENGENI_ALLOWED_USER_EMAILS=a@example.com"],
      "publicUrl is not set",
    ],
    [
      [...selfHost, "--set", "publicUrl=https://opengeni.example.com"],
      "OPENGENI_ALLOWED_USER_EMAILS",
    ],
    [[...selfHost, ...required, "--set", "publicUrl=https://example.com/opengeni"], "publicUrl"],
    [[...selfHost, ...required, "--set", "publicUrl=opengeni.example.com"], "publicUrl"],
    [
      [...selfHost, ...required, "--set", "publicUrl=http://opengeni.example.com"],
      "publicUrl must start with https://",
    ],
    [
      [
        ...selfHost,
        "--set",
        "publicUrl=https://opengeni.example.com",
        "--set",
        "config.OPENGENI_ALLOWED_USER_EMAILS=null",
      ],
      "OPENGENI_ALLOWED_USER_EMAILS",
    ],
    [
      [
        ...selfHost,
        ...required,
        "--set",
        "ingress.hosts[0].host=a.example.com",
        "--set",
        "ingress.hosts[0].paths[0].path=/",
        "--set",
        "ingress.hosts[1].host=b.example.com",
        "--set",
        "ingress.hosts[1].paths[0].path=/",
      ],
      "ingress.hosts names 2 hosts",
    ],
    [
      [
        ...selfHost,
        "--set",
        "publicUrl=https://opengeni.example.com",
        "--set",
        "config.OPENGENI_ALLOWED_USER_EMAILS=a@example.com\\, b@example.com",
      ],
      "lists 2 addresses, but email is off",
    ],
    [
      [
        ...selfHost,
        "--set",
        "publicUrl=https://opengeni.example.com",
        "--set",
        "selfHost.openSignup=true",
      ],
      "selfHost.openSignup with email off",
    ],
  ])("a missing or wrong required setting names it", async (args, setting) => {
    const { stderr, exitCode } = await helmTemplate(args);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(setting);
  });

  test.each([
    ["--set-string", "config.OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION=true"],
    ["--set", "selfHost.unverifiedSignUps=true"],
  ])("several addresses need email verification or an explicit opt-in (%p %p)", async (...flag) => {
    const manifests = await render([
      ...selfHost,
      "--set",
      "publicUrl=https://opengeni.example.com",
      "--set",
      "config.OPENGENI_ALLOWED_USER_EMAILS=a@example.com\\,b@example.com",
      ...flag,
    ]);
    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_ALLOWED_USER_EMAILS).toBe("a@example.com,b@example.com");
  });

  test("selfHost.openSignup allows sign-up without an allowlist", async () => {
    const manifests = await render([
      ...selfHost,
      "--set",
      "publicUrl=https://opengeni.example.com",
      "--set",
      "selfHost.openSignup=true",
      "--set-string",
      "config.OPENGENI_MANAGED_AUTH_REQUIRE_EMAIL_VERIFICATION=true",
    ]);
    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_PUBLIC_BASE_URL).toBe("https://opengeni.example.com");
    // The API refuses an empty allowlist, so open sign-up leaves it out.
    expect(config).not.toHaveProperty("OPENGENI_ALLOWED_USER_EMAILS");
  });

  test("a company domain can stand in for the address list", async () => {
    const manifests = await render([
      ...selfHost,
      "--set",
      "publicUrl=https://opengeni.example.com",
      "--set",
      "config.OPENGENI_ALLOWED_USER_EMAIL_DOMAINS=example.com",
      "--set-string",
      "config.OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true",
    ]);
    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_ALLOWED_USER_EMAIL_DOMAINS).toBe("example.com");
    expect(config.OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY).toBe("true");
    // Left out rather than empty: the API refuses an empty address list.
    expect(config).not.toHaveProperty("OPENGENI_ALLOWED_USER_EMAILS");
  });

  test("publicUrl without the Ingress derives no routed service URLs", async () => {
    const manifests = await render([
      "-f",
      resolve(chart, "values.single-node.example.yaml"),
      "--set",
      "publicUrl=https://opengeni.example.com",
    ]);
    const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
    expect(config.OPENGENI_PUBLIC_BASE_URL).toBe("https://opengeni.example.com");
    expect(config.OPENGENI_SELFHOSTED_NATS_URL ?? "").not.toContain("opengeni.example.com");
    expect(config.OPENGENI_SELFHOSTED_RELAY_URL ?? "").not.toContain("opengeni.example.com");
    const api = find(manifests, "Deployment", "t-opengeni-api");
    const env = api.spec!.template!.spec!.containers!.flatMap((container) => container.env ?? []);
    expect(
      env.find((entry) => entry.name === "OPENGENI_OBJECT_STORAGE_ENDPOINT")?.value ?? "",
    ).not.toContain("opengeni.example.com");
  });

  test("the generated-secrets hook never renders an unrestricted Role", async () => {
    const manifests = await render([
      "--set",
      "generatedSecrets.enabled=true",
      "--set",
      "secret.create=true",
      "--set",
      "postgres.enabled=false",
      "--set",
      "garage.enabled=false",
      "--set",
      "migrations.secret.existingSecret=",
    ]);
    expect(manifests.filter((m) => m.metadata.name === "t-opengeni-generated-secrets")).toEqual([]);
  });

  test("the hook's access is removed when it fails", async () => {
    const manifests = await render([...selfHost, ...required]);
    for (const kind of ["ServiceAccount", "Role", "RoleBinding"]) {
      expect(
        find(manifests, kind, "t-opengeni-generated-secrets").metadata.annotations?.[
          "helm.sh/hook-delete-policy"
        ],
      ).toContain("hook-failed");
    }
  });

  test("generated secrets with the built-in Postgres need a migration Secret", async () => {
    const { stderr, exitCode } = await helmTemplate([
      ...selfHost,
      ...required,
      "--set",
      "migrations.secret.existingSecret=",
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("migrations.secret.existingSecret");
  });

  test.each(["true", "1", "yes", "On"])(
    "integrations enabled as %p gets its state secret",
    async (value) => {
      const manifests = await render([
        ...selfHost,
        ...required,
        "--set-string",
        `config.OPENGENI_INTEGRATIONS_ENABLED=${value}`,
      ]);
      const job = find(manifests, "Job", "t-opengeni-generated-secrets");
      const env = job.spec!.template!.spec!.containers!.flatMap((c) => c.env ?? []);
      const plan = JSON.parse(env.find((e) => e.name === "OPENGENI_SECRET_PLAN")!.value!);
      expect(plan.runtime.integrations).toBe(true);
    },
  );

  test("app-runtime uses publicUrl as the console origin", async () => {
    const manifests = await render([
      ...selfHost,
      ...required,
      "--set",
      "appRuntime.enabled=true",
      "--set",
      "appRuntime.sitesDomain=sites.example.com",
    ]);
    expect(JSON.stringify(manifests)).toContain("https://opengeni.example.com");
  });

  test("the API network policy admits the smoke test", async () => {
    const manifests = await render([
      ...selfHost,
      ...required,
      "--set",
      "networkPolicy.enabled=true",
      "--set",
      "networkPolicy.ingressController.podSelector.matchLabels.app=traefik",
    ]);
    const policy = find(manifests, "NetworkPolicy", "t-opengeni-api") as unknown as {
      spec: { ingress: { from: { podSelector?: { matchLabels?: Record<string, string> } }[] }[] };
    };
    const peers = policy.spec.ingress[0]!.from.map((peer) => peer.podSelector?.matchLabels ?? {});
    expect(peers).toContainEqual(
      expect.objectContaining({
        "app.kubernetes.io/instance": "t",
        "app.kubernetes.io/component": "smoke-test",
      }),
    );
    const pod = find(manifests, "Pod", "t-opengeni-smoke-test") as unknown as {
      metadata: { labels: Record<string, string> };
    };
    expect(pod.metadata.labels).toMatchObject({
      "app.kubernetes.io/instance": "t",
      "app.kubernetes.io/component": "smoke-test",
    });
  });

  test("other profiles render no self-host additions", async () => {
    for (const args of [
      [],
      ["-f", resolve(chart, "values.single-node.example.yaml")],
      ["-f", resolve(chart, "values.small.yaml")],
    ]) {
      const manifests = await render(args);
      const names = manifests.map((m) => `${m.kind}/${m.metadata.name}`);
      expect(names.filter((name) => /generated-secrets|smoke-test/u.test(name))).toEqual([]);
      const config = manifests.find(
        (m) => m.kind === "ConfigMap" && m.metadata.name === "t-opengeni-config",
      );
      expect(config?.data?.OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS).toBeUndefined();
      expect(config?.data?.OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED).toBeUndefined();
      expect(config?.data?.OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED).toBeUndefined();
      const ingress = manifests.find(
        (m) => m.kind === "Ingress" && m.metadata.name === "t-opengeni",
      );
      expect(ingress?.spec?.tls ?? []).not.toContainEqual(
        expect.objectContaining({ secretName: "t-opengeni-tls" }),
      );
    }
  });
});

describe("generated secrets", () => {
  const plan = {
    postgres: {
      secret: "pg",
      passwordKey: "postgres-password",
      runtimeSecret: "runtime",
      runtimeUrlKey: "OPENGENI_DATABASE_URL",
      host: "db",
      port: 5432,
      database: "opengeni",
      owner: "opengeni",
      appUser: "opengeni_app",
    },
    garage: {
      secret: "garage",
      accessKeyKey: "access-key-id",
      secretKeyKey: "secret-access-key",
      rpcSecretKey: "rpc-secret",
      apiPort: 3900,
    },
    runtime: { secret: "runtime", managedAuth: true, integrations: true, connectedMachines: true },
    migrations: { secret: "migrations" },
  };

  test("a fresh install gets every key, consistent across Secrets", () => {
    const writes = planSecretWrites(plan, {});
    const ownerPassword = writes.pg!["postgres-password"]!;
    const appPassword = writes.migrations!.OPENGENI_APP_DATABASE_PASSWORD!;
    expect(writes.migrations!.OPENGENI_MIGRATIONS_DATABASE_URL).toBe(
      `postgres://opengeni:${encodeURIComponent(ownerPassword)}@db:5432/opengeni`,
    );
    expect(writes.runtime!.OPENGENI_DATABASE_URL).toBe(
      `postgres://opengeni_app:${encodeURIComponent(appPassword)}@db:5432/opengeni`,
    );
    expect(writes.garage!["garage.toml"]).toContain(
      `rpc_secret = "${writes.garage!["rpc-secret"]}"`,
    );
    expect(writes.runtime!.OPENGENI_SELFHOSTED_RELAY_TOKEN_SECRET).toBe(
      writes.runtime!.OPENGENI_STREAM_TOKEN_SECRET,
    );
    expect(
      natsAccountPublicKey(writes.runtime!.OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED!),
    ).toBe(writes.runtime!.OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY);
    for (const key of [
      "OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
      "OPENGENI_BETTER_AUTH_SECRET",
      "OPENGENI_ENROLLMENT_SIGNING_SECRET",
    ]) {
      expect(writes.runtime![key]?.length).toBeGreaterThanOrEqual(32);
    }
    expect(writes.runtime!.OPENGENI_FIRST_ACCOUNT_SETUP_CODE).toMatch(/^[0-9a-f]{24}$/u);
    // One NATS login per component, a callout xkey pair and the control
    // signing key; never the shared control login of earlier releases.
    const runtime = writes.runtime!;
    const componentPasswords = [
      runtime.OPENGENI_NATS_API_PASSWORD,
      runtime.OPENGENI_NATS_WORKER_PASSWORD,
      runtime.OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD,
      runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD,
    ];
    for (const password of componentPasswords) expect(password?.length).toBeGreaterThanOrEqual(32);
    expect(new Set(componentPasswords).size).toBe(4);
    expect(runtime.OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD).toBeUndefined();
    const curve = nkeys.fromCurveSeed(
      new TextEncoder().encode(runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED!),
    );
    expect(curve.getPublicKey()).toBe(runtime.OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY!);
    expect(
      createControlRequestSigner(runtime.OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY!).verificationKey,
    ).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  test("NATS curve keys match the nkeys encoding", () => {
    for (let index = 0; index < 8; index += 1) {
      const { seed, publicKey } = natsCurveKeyPair();
      expect(nkeys.fromCurveSeed(new TextEncoder().encode(seed)).getPublicKey()).toBe(publicKey);
    }
    const reference = nkeys.createCurve();
    expect(natsCurvePublicKey(new TextDecoder().decode(reference.getSeed()))).toBe(
      reference.getPublicKey(),
    );
    expect(() => natsCurvePublicKey(natsAccountKeyPair().seed)).toThrow("not a NATS curve seed");
  });

  test("an existing deployment's runtime Secret gains the new NATS keys and keeps the rest", () => {
    const old = planSecretWrites(plan, {});
    const runtime = { ...old.runtime!, OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD: "kept control" };
    for (const key of [
      "OPENGENI_NATS_API_PASSWORD",
      "OPENGENI_NATS_WORKER_PASSWORD",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
    ])
      delete runtime[key];
    const writes = planSecretWrites(plan, { ...old, runtime });
    expect(Object.keys(writes.runtime!).sort()).toEqual([
      "OPENGENI_NATS_API_PASSWORD",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      "OPENGENI_NATS_WORKER_PASSWORD",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
    ]);
  });

  test("an xkey public key without its seed is an error", () => {
    expect(() =>
      planSecretWrites(plan, {
        runtime: {
          OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY: natsCurveKeyPair().publicKey,
        },
      }),
    ).toThrow("OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED");
  });

  test("existing values are never replaced, and missing keys reuse them", () => {
    const first = planSecretWrites(plan, {});
    expect(planSecretWrites(plan, first)).toEqual({});

    const partial = {
      pg: { "postgres-password": "kept owner" },
      runtime: { OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY: "kept key" },
    };
    const writes = planSecretWrites(plan, partial);
    expect(writes.pg).toBeUndefined();
    expect(writes.runtime!.OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY).toBeUndefined();
    expect(writes.migrations!.OPENGENI_MIGRATIONS_DATABASE_URL).toBe(
      "postgres://opengeni:kept%20owner@db:5432/opengeni",
    );
  });

  test("a NATS seed without its public key gets the matching key", () => {
    const { seed, publicKey } = natsAccountKeyPair();
    const writes = planSecretWrites(plan, {
      runtime: { OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED: seed },
    });
    expect(writes.runtime!.OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED).toBeUndefined();
    expect(writes.runtime!.OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY).toBe(publicKey);
  });

  test("a NATS public key without its seed is an error, not a silent new pair", () => {
    expect(() =>
      planSecretWrites(plan, {
        runtime: { OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY: natsAccountKeyPair().publicKey },
      }),
    ).toThrow("OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED");
  });

  test("NATS account keys match the nkeys encoding", () => {
    // Reference values from nkeys.js 1.1.0 for a seed of 32 bytes of 7.
    expect(natsAccountKeyPair(Buffer.alloc(32, 7))).toEqual({
      seed: "SAAAOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOB6O4U",
      publicKey: "ADVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZW22",
    });
    expect(() => natsAccountPublicKey("SUAAOBYHA4DQOBYHA4DQ")).toThrow("not a NATS account seed");
  });

  const compute = {
    runtime: { secret: "runtime" },
    compute: {
      database: { secret: "compute-db", key: "COMPUTE_DATABASE_PASSWORD" },
      keys: {
        secret: "compute-keys",
        key: "keys",
        opengeniTeam: "opengeni",
        operatorTeam: "operator",
      },
      link: { secret: "compute-link", key: "link.pem" },
      hostsTls: { secret: "compute-hosts-tls" },
      apiTls: {
        secret: "compute-api-tls",
        host: "t-opengeni-compute-control.ns.svc",
        hostsSecret: "compute-hosts-tls",
      },
    },
  };

  test("compute-control's Secrets are made complete and consistent", () => {
    const writes = planSecretWrites(compute, {});
    expect(writes["compute-db"]!.COMPUTE_DATABASE_PASSWORD).toMatch(/^[0-9a-f]{64}$/u);
    const lines = writes["compute-keys"]!.keys!.split("\n").map((line) => line.split(" "));
    expect(lines.map(([team]) => team)).toEqual(["opengeni", "operator"]);
    expect(writes.runtime!.OPENGENI_COMPUTE_API_KEY).toBe(lines[0]![1]);
    expect(createPrivateKey(writes["compute-link"]!["link.pem"]!).asymmetricKeyType).toBe(
      "ed25519",
    );

    const hosts = new X509Certificate(writes["compute-hosts-tls"]!["ca.crt"]!);
    expect(hosts.ca).toBe(true);
    expect(hosts.subject).toBe("O=Opengeni compute\nCN=Opengeni compute hosts");
    expect(hosts.verify(hosts.publicKey)).toBe(true);
    expect(hosts.checkPrivateKey(createPrivateKey(writes["compute-hosts-tls"]!["ca.key"]!))).toBe(
      true,
    );
    expect(writes["compute-hosts-tls"]!["ca.key"]).toStartWith("-----BEGIN PRIVATE KEY-----");

    const api = writes["compute-api-tls"]!;
    const server = new X509Certificate(api["tls.crt"]!);
    const authority = new X509Certificate(api["ca.crt"]!);
    expect(server.ca).toBe(false);
    expect(server.checkIssued(authority)).toBe(true);
    expect(server.verify(authority.publicKey)).toBe(true);
    expect(server.checkPrivateKey(createPrivateKey(api["tls.key"]!))).toBe(true);
    expect(server.checkHost("t-opengeni-compute-control.ns.svc.cluster.local")).toBeDefined();
    expect(server.checkHost("other.ns.svc")).toBeUndefined();
    expect(new Date(server.validTo).getTime()).toBeGreaterThan(Date.now() + 9 * 365 * 86_400_000);

    expect(planSecretWrites(compute, writes)).toEqual({});
  });

  test("the certificates pass openssl's checks", async () => {
    const openssl = Bun.which("openssl");
    if (!openssl) return;
    const writes = planSecretWrites(compute, {});
    const dir = await mkdtemp(join(tmpdir(), "opengeni-generated-certs-"));
    try {
      const write = async (file: string, text: string) => {
        await Bun.write(join(dir, file), text);
        return join(dir, file);
      };
      const hosts = await write("hosts.pem", writes["compute-hosts-tls"]!["ca.crt"]!);
      const authority = await write("api-ca.pem", writes["compute-api-tls"]!["ca.crt"]!);
      const server = await write("api.pem", writes["compute-api-tls"]!["tls.crt"]!);
      for (const args of [
        ["verify", "-x509_strict", "-CAfile", hosts, hosts],
        ["verify", "-x509_strict", "-purpose", "sslserver", "-CAfile", authority, server],
      ]) {
        const run = Bun.spawnSync([openssl, ...args]);
        expect(run.stdout.toString() + run.stderr.toString()).toContain(": OK");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an existing compute key is reused in the other Secret", () => {
    const fromList = planSecretWrites(compute, {
      "compute-keys": { keys: "operator op1\nopengeni kept" },
    });
    expect(fromList["compute-keys"]).toBeUndefined();
    expect(fromList.runtime!.OPENGENI_COMPUTE_API_KEY).toBe("kept");

    const fromRuntime = planSecretWrites(compute, {
      runtime: { OPENGENI_COMPUTE_API_KEY: "kept" },
    });
    expect(fromRuntime["compute-keys"]!.keys).toStartWith("opengeni kept\noperator ");

    expect(() => planSecretWrites(compute, { "compute-keys": { keys: "operator op1" } })).toThrow(
      "no key of the opengeni team",
    );
    expect(() =>
      planSecretWrites(compute, {
        "compute-keys": { keys: "opengeni one" },
        runtime: { OPENGENI_COMPUTE_API_KEY: "two" },
      }),
    ).toThrow("is not one of the opengeni keys");
    // Mid-rotation: the list holds the old and the new key, the runtime the new.
    const rotating = planSecretWrites(compute, {
      "compute-keys": { keys: "opengeni old\nopengeni new\noperator op" },
      runtime: { OPENGENI_COMPUTE_API_KEY: "new" },
    });
    expect(rotating["compute-keys"]).toBeUndefined();
    expect(rotating.runtime?.OPENGENI_COMPUTE_API_KEY).toBeUndefined();
  });

  test("a runtime Secret outside the chart gets no key it could not deliver", () => {
    const external = { compute: compute.compute };
    expect(() => planSecretWrites(external, {})).toThrow("managed outside the chart");
    const writes = planSecretWrites(external, { "compute-keys": { keys: "opengeni kept" } });
    expect(writes["compute-keys"]).toBeUndefined();
    expect(writes.runtime).toBeUndefined();
  });

  test("half a certificate set is an error, not a silent new set", () => {
    const { "compute-api-tls": api } = planSecretWrites(compute, {});
    expect(() =>
      planSecretWrites(compute, { "compute-api-tls": { "tls.crt": api!["tls.crt"]! } }),
    ).toThrow("Secret compute-api-tls has tls.crt but not tls.key, ca.crt");
  });

  test("the API certificate also names the E2B front door's hosts", () => {
    const withE2b = (e2bDomain: string) => ({
      ...compute,
      compute: { ...compute.compute, apiTls: { ...compute.compute.apiTls, e2bDomain } },
    });
    for (const domain of ["t-opengeni-compute-control.ns.svc", "e2b.example.com"]) {
      const server = new X509Certificate(
        planSecretWrites(withE2b(domain), {})["compute-api-tls"]!["tls.crt"]!,
      );
      expect(server.checkHost(domain)).toBeDefined();
      expect(server.checkHost(`3000-sandbox.${domain}`)).toBeDefined();
      expect(server.checkHost("t-opengeni-compute-control.ns.svc.cluster.local")).toBeDefined();
    }
  });

  test("one Secret for both certificate sets is refused before anything is written", () => {
    const apiTls = { ...compute.compute.apiTls, secret: "compute-tls", hostsSecret: "compute-tls" };
    const shared = {
      ...compute,
      compute: { ...compute.compute, hostsTls: { secret: "compute-tls" }, apiTls },
    };
    // hostIdentity: the hosts' authority comes from the GCP root, not this plan.
    const fromGcp = { ...compute, compute: { ...shared.compute, hostsTls: undefined } };
    const authority = { "ca.crt": "hosts", "ca.key": "hosts" };
    for (const sharing of [shared, fromGcp]) {
      for (const existing of [{}, { "compute-tls": authority }]) {
        expect(() => planSecretWrites(sharing, existing)).toThrow("both name Secret compute-tls");
      }
    }
    // A complete shared Secret the operator made is left alone.
    const complete = { ...authority, "tls.crt": "api", "tls.key": "api" };
    expect(planSecretWrites(shared, { "compute-tls": complete })["compute-tls"]).toBeUndefined();
  });
});

describe("generated compute-control secrets in the chart", () => {
  const computeControl = [
    "--set",
    "computeControl.enabled=true",
    "--set",
    "computeControl.image.tag=sha-0123456789abcdef0123456789abcdef01234567",
    "--set",
    "computeControl.database.existingSecret=compute-db",
    "--set",
    "computeControl.keys.existingSecret=compute-keys",
    "--set",
    "computeControl.link.existingSecret=compute-link",
    "--set",
    "computeControl.hostsTls.secretName=compute-hosts-tls",
    "--set",
    "computeControl.apiTls.secretName=compute-api-tls",
    "--set",
    "computeControl.hostUrl=https://compute-control.example.com:8443",
    "--set",
    "computeControl.archive=gs://example-archive/archive",
  ];
  const planOf = (manifests: Manifest[]) => {
    const job = find(manifests, "Job", "t-opengeni-generated-secrets");
    const env = job.spec!.template!.spec!.containers!.flatMap((c) => c.env ?? []);
    return JSON.parse(env.find((e) => e.name === "OPENGENI_SECRET_PLAN")!.value!);
  };

  test("the hook fills compute-control's five Secrets, and only those", async () => {
    const manifests = await render([...selfHost, ...required, ...computeControl]);
    const plan = planOf(manifests);
    expect(plan.compute).toEqual({
      database: { secret: "compute-db", key: "COMPUTE_DATABASE_PASSWORD" },
      keys: {
        secret: "compute-keys",
        key: "keys",
        opengeniTeam: "opengeni",
        operatorTeam: "operator",
      },
      link: { secret: "compute-link", key: "link.pem" },
      hostsTls: { secret: "compute-hosts-tls" },
      apiTls: {
        secret: "compute-api-tls",
        host: "t-opengeni-compute-control.default.svc",
        hostsSecret: "compute-hosts-tls",
      },
    });
    const role = find(manifests, "Role", "t-opengeni-generated-secrets");
    expect(role.rules!.flatMap((rule) => rule.resourceNames ?? []).sort()).toEqual([
      "compute-api-tls",
      "compute-db",
      "compute-hosts-tls",
      "compute-keys",
      "compute-link",
      "opengeni-garage",
      "opengeni-migrations",
      "opengeni-postgres",
      "opengeni-runtime",
    ]);
  });

  test("the gcp-compute module's host authority is never generated", async () => {
    const manifests = await render([
      ...selfHost,
      ...required,
      ...computeControl,
      "--set",
      "computeControl.hostIdentity.gcpProject=p",
      "--set",
      "computeControl.hostIdentity.gcpAccount=a@p.iam.gserviceaccount.com",
      "--set",
      "computeControl.database.provision=false",
      "--set",
      "computeControl.database.host=db.example.com",
    ]);
    const plan = planOf(manifests);
    expect(Object.keys(plan.compute).sort()).toEqual(["apiTls", "keys", "link"]);
    expect(plan.compute.apiTls.hostsSecret).toBe("compute-hosts-tls");
  });

  test("with the E2B front door on, its domain goes into the API certificate", async () => {
    const e2b = ["--set", "computeControl.e2b.enabled=true"];
    const byDefault = planOf(await render([...selfHost, ...required, ...computeControl, ...e2b]));
    expect(byDefault.compute.apiTls.e2bDomain).toBe("t-opengeni-compute-control.default.svc");
    const own = planOf(
      await render([
        ...selfHost,
        ...required,
        ...computeControl,
        ...e2b,
        "--set",
        "computeControl.e2b.domain=e2b.example.com",
      ]),
    );
    expect(own.compute.apiTls.e2bDomain).toBe("e2b.example.com");
  });
});
