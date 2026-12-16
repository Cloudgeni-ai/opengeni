import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { nkeys } from "@opengeni/events";

import { CHART, helmTemplate, type Live, parseManifests } from "./live-render";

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

async function render(args: string[], live?: Live): Promise<Manifest[]> {
  const { stdout, stderr, exitCode } = await helmTemplate([...selfHost, ...args], live);
  if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
  return parseManifests<Manifest>(stdout);
}

function find(manifests: Manifest[], kind: string, name: string): Manifest {
  const manifest = manifests.find((m) => m.kind === kind && m.metadata.name === name);
  if (!manifest) throw new Error(`${kind}/${name} not rendered`);
  return manifest;
}

function env(manifest: Manifest): Env[] {
  return manifest.spec!.template!.spec!.containers!.flatMap((container) => container.env ?? []);
}

/**
 * A live client Deployment as the API server returns it. This chart stamps
 * nats-control-signing beside nats-control-keys whenever the signing key exists.
 */
function workload(
  name: string,
  options: {
    annotated?: boolean;
    keys?: boolean;
    signing?: boolean;
    enforced?: boolean;
    rolledOut?: boolean;
  } = {},
) {
  const {
    annotated = true,
    keys = annotated,
    signing = keys,
    enforced = false,
    rolledOut = true,
  } = options;
  return {
    metadata: { name: `t-opengeni-${name}`, generation: 4 },
    spec: {
      template: {
        metadata: {
          annotations: {
            ...(annotated ? { "opengeni.ai/nats-component-users": "true" } : {}),
            ...(keys ? { "opengeni.ai/nats-control-keys": "true" } : {}),
            ...(signing ? { "opengeni.ai/nats-control-signing": "true" } : {}),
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

  test("stays in the first step while a pod of an older template still drains", async () => {
    const workloads = CLIENTS.map((name) => workload(name));
    const pod = (annotations: Record<string, string>, phase = "Running") => ({
      metadata: { name: "t-opengeni-worker-turns-old", annotations },
      status: { phase },
    });
    // Replica counts leave out terminating pods: an older pod may still hold the shared login.
    for (const pods of [
      [pod({})],
      [pod({}, "Pending")],
      [pod({}, "Unknown")],
      [pod({ "opengeni.ai/nats-component-users": "true" })],
    ]) {
      expect(natsState(await render(["--is-upgrade"], { workloads, pods }))).toMatchObject(
        PHASE_ONE,
      );
    }
    // Stopped pods (evicted, ended by a node shutdown) hold no NATS login and never block the switch.
    expect(
      natsState(
        await render(["--is-upgrade"], {
          workloads,
          pods: [pod({}, "Failed"), pod({}, "Succeeded")],
        }),
      ),
    ).toMatchObject(PHASE_TWO);
    // Pods rendered before nats-control-keys (#8639's first step) may lack the xkey seed and signing key.
    expect(
      natsState(
        await render(["--is-upgrade"], {
          workloads: CLIENTS.map((name) => workload(name, { keys: false })),
        }),
      ),
    ).toMatchObject(PHASE_ONE);
    // Once switched, a draining pod never turns it back: a release that
    // switched tells agents in its ConfigMap to refuse unsigned requests.
    expect(
      natsState(
        await render(["--is-upgrade"], {
          workloads: CLIENTS.map((name) => workload(name, { enforced: true })),
          pods: [pod({})],
          controlSignaturesEnforced: true,
        }),
      ),
    ).toMatchObject(PHASE_TWO);
    // Until agents enforce, a draining pod that may not sign holds enforcement back.
    expect(
      natsState(
        await render(["--is-upgrade"], {
          workloads: CLIENTS.map((name) => workload(name, { enforced: true })),
          pods: [pod({ "opengeni.ai/nats-component-users": "true" })],
        }),
      ),
    ).toMatchObject({ ...PHASE_TWO, enforced: false });
  });

  test("once enforced, a later upgrade mid-rollout never turns it back off", async () => {
    const live = CLIENTS.map((name) => workload(name, { enforced: true, rolledOut: false }));
    expect(
      natsState(
        await render(["--is-upgrade"], { workloads: live, controlSignaturesEnforced: true }),
      ),
    ).toMatchObject(PHASE_TWO);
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
      // An existing release whose runtime Secret has only the keys of earlier releases.
      const keysMissing = {
        ...unannotated,
        secretKeys: [
          "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
          "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
          "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
        ],
      };
      for (const [args, live] of [
        [[], {}],
        [["--is-upgrade"], unannotated],
        [["--is-upgrade", "--set", "generatedSecrets.enabled=false"], keysMissing],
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

  describe("a runtime Secret without the least-privilege keys", () => {
    const LEGACY_KEYS = [
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
    ];
    const NEW_KEYS = [
      "OPENGENI_NATS_API_PASSWORD",
      "OPENGENI_NATS_WORKER_PASSWORD",
      "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
      "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
      "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY",
    ];
    const existing = [...selfHost, "--set", "generatedSecrets.enabled=false", "--is-upgrade"];
    const legacyPods = CLIENTS.map((name) => workload(name, { annotated: false }));
    const STAY_AS_BEFORE = {
      authUsers: ["auth", "control"],
      xkey: false,
      legacyEnv: true,
      enforced: false,
      marked: [false, false, false, false],
    };

    test("keeps running as before, on the restricted shared login", async () => {
      // Any component login missing holds the whole switch, also from an older release's pods.
      for (const secretKeys of [LEGACY_KEYS, [...LEGACY_KEYS, ...NEW_KEYS.slice(1)]]) {
        for (const workloads of [legacyPods, []]) {
          const manifests = await render(existing.slice(selfHost.length), {
            secretKeys,
            workloads,
          });
          const state = natsState(manifests);
          expect(state).toMatchObject(STAY_AS_BEFORE);
          const control = state.conf.split("\n").find((l) => l.includes('user: "control"'))!;
          expect(control).not.toContain("$SYS");
          // nats-server reads only the keys that exist.
          const natsEnv = env(find(manifests, "Deployment", "t-opengeni-nats")).map((e) => e.name);
          for (const key of NEW_KEYS) expect(natsEnv).not.toContain(key);
          // Pods keep the shared login: no component user, and not counted as switched.
          const config = find(manifests, "ConfigMap", "t-opengeni-config").data!;
          expect(config.OPENGENI_NATS_API_USER).toBeUndefined();
          expect(config.OPENGENI_NATS_WORKER_USER).toBeUndefined();
          for (const name of CLIENTS) {
            const annotations = find(manifests, "Deployment", `t-opengeni-${name}`).spec!.template!
              .metadata!.annotations!;
            expect(annotations["opengeni.ai/nats-component-users"]).toBeUndefined();
          }
          const dispatcher = env(
            find(manifests, "Deployment", "t-opengeni-artifact-outbox-dispatcher"),
          );
          expect(dispatcher.some((e) => e.name === "OPENGENI_NATS_ARTIFACT_OUTBOX_USER")).toBe(
            false,
          );
          expect(dispatcher.some((e) => e.name === "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD")).toBe(
            false,
          );
          expect(
            dispatcher.find((e) => e.name === "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD")
              ?.valueFrom?.secretKeyRef,
          ).toMatchObject({ key: "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD", optional: true });
        }
      }
    });

    test("uses the component logins once they exist, and waits for the control keys", async () => {
      const secretKeys = [...LEGACY_KEYS, ...NEW_KEYS.slice(0, 3)];
      for (const workloads of [
        legacyPods,
        CLIENTS.map((name) => workload(name, { keys: false })),
      ]) {
        const manifests = await render(existing.slice(selfHost.length), { secretKeys, workloads });
        expect(natsState(manifests)).toMatchObject(PHASE_ONE);
        for (const name of CLIENTS) {
          const annotations = find(manifests, "Deployment", `t-opengeni-${name}`).spec!.template!
            .metadata!.annotations!;
          expect(annotations["opengeni.ai/nats-component-users"]).toBe("true");
          expect(annotations["opengeni.ai/nats-control-keys"]).toBeUndefined();
        }
      }
      // An explicitly disabled feature needs no key.
      const off = [
        "--set",
        "nats.authCallout.xkey=false",
        "--set",
        "selfhosted.controlSignatures=false",
      ];
      const state = natsState(
        await render([...existing.slice(selfHost.length), ...off], {
          secretKeys,
          workloads: CLIENTS.map((name) => workload(name)),
        }),
      );
      expect(state.authUsers).toEqual(["auth", "api", "worker", "artifact-outbox"]);
      expect(state).toMatchObject({ xkey: false, enforced: false, legacyEnv: false });
    });

    test("switches step by step once the keys exist", async () => {
      const secretKeys = [...LEGACY_KEYS, ...NEW_KEYS];
      const first = natsState(
        await render(existing.slice(selfHost.length), { secretKeys, workloads: legacyPods }),
      );
      expect(first).toMatchObject(PHASE_ONE);
      const second = natsState(
        await render(existing.slice(selfHost.length), {
          secretKeys,
          workloads: CLIENTS.map((name) => workload(name)),
        }),
      );
      expect(second).toMatchObject(PHASE_TWO);
    });

    test("fails by name when waiting is not possible", async () => {
      const passwords = "has no OPENGENI_NATS_API_PASSWORD, OPENGENI_NATS_WORKER_PASSWORD";
      const cases: [string[], Live, string, string][] = [
        [
          [],
          {
            secretKeys: LEGACY_KEYS,
            workloads: CLIENTS.map((n) => workload(n, { enforced: true })),
          },
          passwords,
          "already runs with NATS least privilege",
        ],
        [
          [],
          {
            secretKeys: [...LEGACY_KEYS, ...NEW_KEYS.slice(0, 3)],
            workloads: CLIENTS.map((n) => workload(n, { enforced: true })),
          },
          "has no OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
          "already runs with NATS least privilege",
        ],
        [
          [],
          { secretKeys: LEGACY_KEYS, workloads: CLIENTS.map((n) => workload(n, { keys: false })) },
          passwords,
          "already sign in to NATS as their own component users",
        ],
        [
          ["--is-install"],
          { secretKeys: LEGACY_KEYS },
          passwords,
          "a fresh install has no earlier release",
        ],
        [
          ["--set", "nats.authCallout.legacyControlUser=false"],
          { secretKeys: LEGACY_KEYS, workloads: legacyPods },
          passwords,
          "legacyControlUser is false",
        ],
        [
          ["--set", "nats.authCallout.xkey=true"],
          { secretKeys: [...LEGACY_KEYS, ...NEW_KEYS.slice(0, 3)], workloads: legacyPods },
          "has no OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED, OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY, and",
          "xkey is true",
        ],
        [
          ["--set", "selfhosted.controlSignatures=true"],
          { secretKeys: [...LEGACY_KEYS, ...NEW_KEYS.slice(0, 5)], workloads: legacyPods },
          "has no OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY, and",
          "controlSignatures is true",
        ],
        [
          [],
          {
            secretKeys: LEGACY_KEYS.filter((k) => !k.endsWith("CONTROL_PASSWORD")),
            workloads: legacyPods,
          },
          passwords,
          "has no OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD (the shared login of earlier releases)",
        ],
      ];
      for (const [args, live, keys, reason] of cases) {
        const install = args[0] === "--is-install";
        const { exitCode, stderr } = await helmTemplate(
          install
            ? [...selfHost, "--set", "generatedSecrets.enabled=false"]
            : [...existing, ...args],
          live,
        );
        expect(exitCode).not.toBe(0);
        expect(stderr).toContain(keys);
        expect(stderr).toContain(reason);
      }
    });
  });

  // Charts before nats-control-keys marked every client nats-least-privilege
  // without looking at the keys, and checked them only for the chart's own
  // NATS. On NATS a deployment runs itself such pods may never have signed.
  // Charts before nats-control-signing stamped nats-control-keys without the
  // signing key while selfhosted.controlSignatures was false. Only a release
  // whose ConfigMap enforces signatures proves its pods held the key.
  describe("an upgrade from a chart whose marks don't prove the signing key", () => {
    const markedUnchecked = (rolledOut = true) =>
      CLIENTS.map((name) => workload(name, { keys: false, enforced: true, rolledOut }));
    // What a chart before nats-control-signing stamped with controlSignatures=false and no key.
    const markedWithoutSigning = (rolledOut = true) =>
      CLIENTS.map((name) => workload(name, { signing: false, enforced: true, rolledOut }));
    const SIGNING_KEY = "OPENGENI_SELFHOSTED_CONTROL_SIGNING_KEY";
    const externalNats = [
      "--set",
      "nats.enabled=false",
      "--set",
      "config.OPENGENI_NATS_URL=nats://nats.example.com:4222",
      "--set",
      "selfhosted.enabled=true",
      "--set",
      "selfhosted.natsUrl=wss://nats.example.com",
      "--set",
      "selfhosted.controlSignatures=auto",
      "--set",
      "artifactOutboxDispatcher.enabled=true",
      "--is-upgrade",
    ];
    const externalState = async (live: Live) => {
      const { stdout, stderr, exitCode } = await helmTemplate(externalNats, live);
      if (exitCode !== 0) throw new Error(`helm template failed: ${stderr}`);
      const manifests = parseManifests<Manifest>(stdout);
      const annotations = (name: string) =>
        find(manifests, "Deployment", `t-opengeni-${name}`).spec!.template!.metadata!.annotations!;
      return {
        enforced:
          find(manifests, "ConfigMap", "t-opengeni-config").data!
            .OPENGENI_SELFHOSTED_CONTROL_SIGNATURES_ENFORCED === "true",
        keys: CLIENTS.map((name) => annotations(name)["opengeni.ai/nats-control-keys"] === "true"),
        signing: CLIENTS.map(
          (name) => annotations(name)["opengeni.ai/nats-control-signing"] === "true",
        ),
        marked: CLIENTS.map(
          (name) => annotations(name)["opengeni.ai/nats-least-privilege"] === "true",
        ),
      };
    };
    const ALL = [true, true, true, true];
    const NONE = [false, false, false, false];
    const RUNTIME = ["OPENGENI_ARTIFACT_OUTBOX_DATABASE_URL", "OPENGENI_DATABASE_URL"];

    test("on NATS you run yourself, upgrades without the signing key and keeps not signing", async () => {
      for (const workloads of [markedUnchecked(), markedUnchecked(false)]) {
        // An old enforcing ConfigMap proves nothing for these pods either.
        for (const controlSignaturesEnforced of [false, true]) {
          expect(
            await externalState({ secretKeys: RUNTIME, workloads, controlSignaturesEnforced }),
          ).toEqual({ enforced: false, keys: ALL, signing: NONE, marked: NONE });
        }
      }
    });

    test("on NATS you run yourself, enforces only after every pod holds the signing key", async () => {
      const secretKeys = [...RUNTIME, SIGNING_KEY];
      // The old pods may not sign: hand agents no verification key yet.
      expect(await externalState({ secretKeys, workloads: markedUnchecked() })).toEqual({
        enforced: false,
        keys: ALL,
        signing: ALL,
        marked: NONE,
      });
      const signing = CLIENTS.map((name) => workload(name));
      expect(await externalState({ secretKeys, workloads: signing })).toEqual({
        enforced: true,
        keys: ALL,
        signing: ALL,
        marked: ALL,
      });
    });

    // The documented way past the check above: one release with
    // controlSignatures=false, then back to auto (or the default) without the key.
    test("a release marked while controlSignatures was false upgrades to auto without the key", async () => {
      for (const workloads of [markedWithoutSigning(), markedWithoutSigning(false)]) {
        expect(await externalState({ secretKeys: RUNTIME, workloads })).toEqual({
          enforced: false,
          keys: ALL,
          signing: NONE,
          marked: ALL,
        });
      }
      // A later key takes the two steps: pods that hold it, then enforcement.
      const secretKeys = [...RUNTIME, SIGNING_KEY];
      expect(await externalState({ secretKeys, workloads: markedWithoutSigning() })).toEqual({
        enforced: false,
        keys: ALL,
        signing: ALL,
        marked: ALL,
      });
      expect(
        await externalState({
          secretKeys,
          workloads: CLIENTS.map((name) => workload(name, { enforced: true, rolledOut: false })),
        }),
      ).toMatchObject({ enforced: false, signing: ALL });
      expect(
        await externalState({
          secretKeys,
          workloads: CLIENTS.map((name) => workload(name, { enforced: true })),
        }),
      ).toEqual({ enforced: true, keys: ALL, signing: ALL, marked: ALL });
    });

    test("on the chart's NATS, a release marked while controlSignatures was false stays on", async () => {
      const existing = ["--set", "generatedSecrets.enabled=false", "--is-upgrade"];
      const withoutSigning = [
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
        "OPENGENI_NATS_API_PASSWORD",
        "OPENGENI_NATS_WORKER_PASSWORD",
        "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
      ];
      // The shared login stays dropped and xkey on; only signatures wait for the key.
      for (const workloads of [markedWithoutSigning(), markedWithoutSigning(false)]) {
        expect(
          natsState(await render(existing, { secretKeys: withoutSigning, workloads })),
        ).toMatchObject({ ...PHASE_TWO, enforced: false });
      }
    });

    test("a release that enforced with the signing key never steps back", async () => {
      // Pods of this chart, and of charts that marked control-keys only with the key while enforcing.
      for (const signing of [true, false]) {
        const enforced = CLIENTS.map((name) =>
          workload(name, { signing, enforced: true, rolledOut: false }),
        );
        const live = { workloads: enforced, controlSignaturesEnforced: true };
        expect(
          (await externalState({ ...live, secretKeys: [...RUNTIME, SIGNING_KEY] })).enforced,
        ).toBe(true);
        const { exitCode, stderr } = await helmTemplate(externalNats, {
          ...live,
          secretKeys: RUNTIME,
        });
        expect(exitCode).not.toBe(0);
        expect(stderr).toContain(`has no ${SIGNING_KEY}`);
        expect(stderr).toContain("already refuse unsigned control requests");
        // Turning signatures off is the way back (docs/deployment.md, rolling back).
        const off = await helmTemplate(
          [...externalNats, "--set", "selfhosted.controlSignatures=false"],
          { ...live, secretKeys: RUNTIME },
        );
        expect(off.exitCode).toBe(0);
      }
    });

    test("on the chart's NATS, which checked the keys, the mark still holds", async () => {
      const existing = ["--set", "generatedSecrets.enabled=false", "--is-upgrade"];
      const all = [
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_ACCOUNT_SEED",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_PASSWORD",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_PUBLIC_KEY",
        "OPENGENI_SELFHOSTED_NATS_CONTROL_PASSWORD",
        "OPENGENI_NATS_API_PASSWORD",
        "OPENGENI_NATS_WORKER_PASSWORD",
        "OPENGENI_NATS_ARTIFACT_OUTBOX_PASSWORD",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_SEED",
        "OPENGENI_SELFHOSTED_NATS_CALLOUT_XKEY_PUBLIC_KEY",
        SIGNING_KEY,
      ];
      // Mid-rollout too: xkey, enforcement and the dropped shared login stay.
      expect(
        natsState(
          await render(existing, {
            secretKeys: all,
            workloads: markedUnchecked(false),
            controlSignaturesEnforced: true,
          }),
        ),
      ).toMatchObject(PHASE_TWO);
      const { exitCode, stderr } = await helmTemplate([...selfHost, ...existing], {
        secretKeys: all.filter((key) => key !== SIGNING_KEY),
        workloads: markedUnchecked(),
        controlSignaturesEnforced: true,
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain(`has no ${SIGNING_KEY}`);
      expect(stderr).toContain("already refuse unsigned control requests");
    });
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
