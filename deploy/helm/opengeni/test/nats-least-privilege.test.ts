import { describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { nkeys } from "@opengeni/events";

// The chart half of NATS least privilege: one NATS user per component, $SYS for
// the auth-callout responder only, and the two-step rollout an existing
// deployment goes through (docs/deployment.md, NATS least privilege). The first
// upgrade keeps the shared login (restricted) beside the component users while
// older pods still run; the next one, after that rollout finished, drops it and
// turns on xkey and control-signature enforcement.

type Env = { name: string; value?: string; valueFrom?: { secretKeyRef?: Record<string, unknown> } };
type Manifest = {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  spec?: {
    template?: {
      metadata?: { annotations?: Record<string, string> };
      spec?: { containers?: { name: string; env?: Env[] }[] };
    };
  };
};

const CHART = resolve(import.meta.dir, "..");
const helm = Bun.which("helm");
const selfHost = [
  "-f",
  resolve(CHART, "values.single-node.example.yaml"),
  "-f",
  resolve(CHART, "values.self-host.yaml"),
  "--set",
  "publicUrl=https://opengeni.example.com/",
  "--set",
  "config.OPENGENI_ALLOWED_USER_EMAILS=admin@example.com",
  "--set",
  "artifactOutboxDispatcher.enabled=true",
];
const CLIENTS = ["api", "worker-control", "worker-turns", "artifact-outbox-dispatcher"];

function replaceDefine(helpers: string, name: string, body: string): string {
  const start = helpers.indexOf(`{{- define "${name}" -}}`);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = helpers.indexOf("\n{{/*", start);
  return `${helpers.slice(0, start)}{{- define "${name}" -}}\n${body}\n{{- end -}}\n${helpers.slice(next)}`;
}

interface Live {
  workloads?: Record<string, unknown>[];
  secretKeys?: string[];
}

async function helmTemplate(args: string[], live: Live = {}) {
  if (!helm) throw new Error("helm is required for chart render tests");
  const root = await mkdtemp(join(tmpdir(), "opengeni-nats-lp-"));
  try {
    // `helm template` has no cluster: substitute the two live lookups the NATS
    // rollout reads with fixtures taken from values.
    const chart = join(root, "chart");
    const tests = join(CHART, "test");
    await cp(CHART, chart, {
      recursive: true,
      filter: (path) => path !== tests && !path.startsWith(`${tests}/`),
    });
    const helpersPath = join(chart, "templates/_helpers.tpl");
    let helpers = await readFile(helpersPath, "utf8");
    helpers = replaceDefine(
      helpers,
      "opengeni.natsLiveWorkloads",
      "{{- .Values.testNatsLiveWorkloads | default list | toJson -}}",
    );
    helpers = replaceDefine(
      helpers,
      "opengeni.runtimeSecretLiveKeys",
      "{{- .Values.testRuntimeSecretKeys | default list | toJson -}}",
    );
    await writeFile(helpersPath, helpers);
    const valuesPath = join(root, "live.json");
    await Bun.write(
      valuesPath,
      JSON.stringify({
        testNatsLiveWorkloads: live.workloads ?? [],
        testRuntimeSecretKeys: live.secretKeys ?? [],
      }),
    );
    const process = Bun.spawn([helm, "template", "t", chart, ...args, "-f", valuesPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function render(args: string[], live?: Live): Promise<Manifest[]> {
  const { stdout, stderr, exitCode } = await helmTemplate([...selfHost, ...args], live);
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

function env(manifest: Manifest): Env[] {
  return manifest.spec!.template!.spec!.containers!.flatMap((container) => container.env ?? []);
}

/** A live client Deployment as the API server returns it. */
function workload(
  name: string,
  options: { annotated?: boolean; enforced?: boolean; rolledOut?: boolean } = {},
) {
  const { annotated = true, enforced = false, rolledOut = true } = options;
  return {
    metadata: { name: `t-opengeni-${name}`, generation: 4 },
    spec: {
      template: {
        metadata: {
          annotations: {
            ...(annotated ? { "opengeni.ai/nats-component-users": "true" } : {}),
            ...(enforced ? { "opengeni.ai/nats-least-privilege": "true" } : {}),
          },
        },
      },
    },
    status: rolledOut
      ? { observedGeneration: 4, replicas: 2, updatedReplicas: 2, availableReplicas: 2 }
      : { observedGeneration: 4, replicas: 3, updatedReplicas: 1, unavailableReplicas: 1 },
  };
}

function natsState(manifests: Manifest[]) {
  const conf = find(manifests, "ConfigMap", "t-opengeni-nats-config").data!["nats.conf"]!;
  const natsEnv = env(find(manifests, "Deployment", "t-opengeni-nats")).map((entry) => entry.name);
  const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
  const authUsers = /auth_users: (\[[^\]]*\])/u.exec(conf)?.[1];
  return {
    conf,
    authUsers: authUsers ? (JSON.parse(authUsers) as string[]) : [],
    xkey: conf.includes("xkey: $OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY"),
    legacyEnv: natsEnv.includes("OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD"),
    enforced: config.OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED === "true",
    marked: CLIENTS.map(
      (name) =>
        find(manifests, "Deployment", `t-opengeni-${name}`).spec!.template!.metadata!.annotations![
          "opengeni.ai/nats-least-privilege"
        ] === "true",
    ),
  };
}

const PHASE_ONE = {
  authUsers: ["auth", "api", "worker", "artifact-outbox", "control"],
  xkey: false,
  legacyEnv: true,
  enforced: false,
  marked: [false, false, false, false],
};
const PHASE_TWO = {
  authUsers: ["auth", "api", "worker", "artifact-outbox"],
  xkey: true,
  legacyEnv: false,
  enforced: true,
  marked: [true, true, true, true],
};

describe("NATS least privilege rollout", () => {
  test("a fresh install starts with component users only, xkey and enforcement", async () => {
    expect(natsState(await render([]))).toMatchObject(PHASE_TWO);
  });

  test("the first upgrade keeps a restricted shared login beside the component users", async () => {
    for (const live of [
      CLIENTS.map((name) => workload(name, { annotated: false })),
      [...CLIENTS.slice(1).map((name) => workload(name)), workload("api", { annotated: false })],
    ]) {
      const state = natsState(await render(["--is-upgrade"], { workloads: live }));
      expect(state).toMatchObject(PHASE_ONE);
      // The shared login keeps working for older pods but never reaches $SYS.
      const control = state.conf.split("\n").find((line) => line.includes('user: "control"'))!;
      expect(control).toContain("agent.>");
      expect(control).not.toContain("$SYS");
    }
  });

  test("an upgrade while the component-user pods still roll out stays in the first step", async () => {
    const live = [
      workload("api", { rolledOut: false }),
      ...CLIENTS.slice(1).map((name) => workload(name)),
    ];
    expect(natsState(await render(["--is-upgrade"], { workloads: live }))).toMatchObject(PHASE_ONE);
  });

  test("the next upgrade after that rollout drops the shared login and enforces", async () => {
    const live = CLIENTS.map((name) => workload(name));
    expect(natsState(await render(["--is-upgrade"], { workloads: live }))).toMatchObject(PHASE_TWO);
  });

  test("once enforced, a later upgrade mid-rollout never turns it back off", async () => {
    const live = CLIENTS.map((name) => workload(name, { enforced: true, rolledOut: false }));
    expect(natsState(await render(["--is-upgrade"], { workloads: live }))).toMatchObject(PHASE_TWO);
  });

  test("explicit settings override the automatic step", async () => {
    const state = natsState(
      await render([
        "--set",
        "nats.authCallout.legacyControlUser=true",
        "--set",
        "nats.authCallout.xkey=false",
        "--set",
        "selfhosted.controlSignatures=false",
      ]),
    );
    expect(state).toMatchObject({ xkey: false, legacyEnv: true, enforced: false });
    expect(state.authUsers).toContain("control");
    const { exitCode, stderr } = await helmTemplate([
      ...selfHost,
      "--set",
      "nats.authCallout.xkey=maybe",
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("nats.authCallout.xkey must be auto, true or false");
  });

  test("each static user may use only its own subjects, and only auth reads $SYS", async () => {
    const { conf } = natsState(await render([]));
    const line = (user: string) => conf.split("\n").find((l) => l.includes(`user: "${user}"`))!;
    expect(line("auth")).toContain(
      'publish: { deny: [">"] }, subscribe: { allow: ["$SYS.REQ.USER.AUTH"] }, allow_responses: true',
    );
    expect(line("artifact-outbox")).toContain(
      'publish: { allow: ["editable_artifacts.v1.>"] }, subscribe: { deny: [">"] }',
    );
    for (const user of ["api", "worker", "artifact-outbox"]) {
      expect(line(user)).not.toContain("$SYS");
      expect(line(user)).toContain(`password: $OPENGENI_NATS_`);
    }
    expect(conf).not.toContain("allow: []");
  });

  test("the rendered nats-server config is valid", async () => {
    const server = Bun.which("nats-server") ?? process.env.OPENGENI_NATS_SERVER_BIN;
    if (!server) return;
    const root = await mkdtemp(join(tmpdir(), "opengeni-nats-conf-"));
    try {
      const unannotated = {
        workloads: CLIENTS.map((name) => workload(name, { annotated: false })),
      };
      for (const [args, live] of [
        [[], {}],
        [["--is-upgrade"], unannotated],
      ] as const) {
        const { conf } = natsState(await render([...args], live));
        const path = join(root, "nats.conf");
        await writeFile(path, conf);
        const check = Bun.spawn([server, "-t", "-c", path], {
          stdout: "pipe",
          stderr: "pipe",
          env: {
            OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY:
              "ADVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZW22",
            OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY: nkeys.createCurve().getPublicKey(),
            OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD: "p1",
            OPENGENI_NATS_API_PASSWORD: "p2",
            OPENGENI_NATS_WORKER_PASSWORD: "p3",
            OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD: "p4",
            OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD: "p5",
          },
        });
        const [stderr, exitCode] = await Promise.all([
          new Response(check.stderr).text(),
          check.exited,
        ]);
        expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an existing runtime Secret without the new keys fails the render by name", async () => {
    const { exitCode, stderr } = await helmTemplate(
      [...selfHost, "--set", "generatedSecrets.enabled=false", "--is-upgrade"],
      { secretKeys: ["OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD"] },
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(
      "has no OPENGENI_NATS_API_PASSWORD, OPENGENI_NATS_WORKER_PASSWORD, OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
    );
    const phaseTwo = await helmTemplate([...selfHost, "--set", "generatedSecrets.enabled=false"], {
      secretKeys: [
        "OPENGENI_NATS_API_PASSWORD",
        "OPENGENI_NATS_WORKER_PASSWORD",
        "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      ],
    });
    expect(phaseTwo.exitCode).not.toBe(0);
    expect(phaseTwo.stderr).toContain("OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED");
    expect(phaseTwo.stderr).toContain("OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY");
  });

  test("each pod holds only its own NATS secrets", async () => {
    const masked = (name: string) =>
      env(find(manifests, "Deployment", `t-opengeni-${name}`))
        .filter((entry) => entry.value === "")
        .map((entry) => entry.name)
        .sort();
    const manifests = await render([]);
    expect(masked("api")).toEqual(
      expect.arrayContaining([
        "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
        "OPENGENI_NATS_WORKER_PASSWORD",
        "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
      ]),
    );
    for (const worker of ["worker-control", "worker-turns"]) {
      expect(masked(worker)).toEqual(
        expect.arrayContaining([
          "OPENGENI_NATS_API_PASSWORD",
          "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
          "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
          "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
          "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
          "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
        ]),
      );
    }
    // While the shared login is kept, pods of this release are not blanked of it.
    const upgrading = await render(["--is-upgrade"], {
      workloads: CLIENTS.map((name) => workload(name, { annotated: false })),
    });
    expect(
      env(find(upgrading, "Deployment", "t-opengeni-api")).some(
        (entry) => entry.name === "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
      ),
    ).toBe(false);

    const dispatcher = env(find(manifests, "Deployment", "t-opengeni-artifact-outbox-dispatcher"));
    expect(dispatcher.find((e) => e.name === "OPENGENI_NATS_ARTIFACT_OUTBOX_USER")?.value).toBe(
      "artifact-outbox",
    );
    expect(dispatcher.find((e) => e.name === "OPENGENI_SELFHOSTED_NATS_CONTROL_USER")?.value).toBe(
      "",
    );
    expect(
      dispatcher.find((e) => e.name === "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD")?.valueFrom
        ?.secretKeyRef,
    ).toMatchObject({ key: "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD", optional: false });
    expect(dispatcher.some((e) => e.name === "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD")).toBe(
      false,
    );
  });

  test("the renamed dispatcher password setting fails visibly", async () => {
    const { exitCode, stderr } = await helmTemplate([
      ...selfHost,
      "--set",
      "artifactOutboxDispatcher.natsControlPasswordSecretKey=OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("natsControlPasswordSecretKey was replaced by natsPasswordSecretKey");
  });
});
